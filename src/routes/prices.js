/**
 * Prices: each site's price per visit — what an approved job there is
 * invoiced. Admins see and edit every site; an OC manager sees and edits only
 * their own sites. Prices can be typed in (one form for the whole list) or
 * taken from PropertyIQ transaction history (src/piqCosts.js); admins run the
 * PIQ sync and its preview here.
 */
const express = require('express');
const { q, q1 } = require('../db');
const { requireRole, isManager } = require('../auth');
const { asyncHandler } = require('../asyncHandler');
const { logActivity } = require('../activity');
const { parsePrice, setPrice } = require('../prices');
const piqCosts = require('../piqCosts');
const propertyiq = require('../propertyiq');

const router = express.Router();
router.use(requireRole('manager'));

const isAdmin = (u) => u.role === 'admin';

// Active contracts the user may price: all for an admin, a manager's own sites.
function scope(user, args) {
  if (!isManager(user)) return '';
  args.push(user.id);
  return `AND EXISTS (SELECT 1 FROM property_managers pm WHERE pm.property_id = p.id AND pm.user_id = $${args.length})`;
}

async function loadSites(user, { search = '', missing = false } = {}) {
  const args = [];
  const own = scope(user, args);
  let filter = '';
  if (search) { args.push(`%${search}%`); filter += ` AND (p.name ILIKE $${args.length} OR p.address ILIKE $${args.length})`; }
  if (missing) filter += ' AND (j.gardening_fee IS NULL OR j.gardening_fee <= 0)';
  return q(`
    SELECT j.id AS job_id, p.id AS property_id, p.name, p.address, p.piq_building_id,
           j.gardening_fee, j.fee_source, j.fee_updated_at, fu.name AS fee_updated_by_name,
           j.piq_fee, j.piq_fee_synced_at, j.piq_fee_note,
           COALESCE((SELECT json_agg(h ORDER BY h.changed_at DESC) FROM (
              SELECT h.old_fee, h.new_fee, h.source, h.note, h.changed_at, u.name AS user_name
              FROM job_fee_history h LEFT JOIN users u ON u.id = h.user_id
              WHERE h.job_id = j.id ORDER BY h.changed_at DESC LIMIT 5) h), '[]') AS history
    FROM jobs j
    JOIN properties p ON p.id = j.property_id
    LEFT JOIN users fu ON fu.id = j.fee_updated_by
    WHERE j.active ${own}${filter}
    ORDER BY (j.gardening_fee IS NULL OR j.gardening_fee <= 0) DESC, p.name`, args);
}

// The sync result travels back in the redirect as ?sync=<base64 JSON>; only
// known numeric counts are read from it.
const SYNC_KEYS = ['updated', 'suggested', 'unchanged', 'nodata', 'nobuilding', 'failed', 'remaining'];
function syncSummary(raw) {
  if (!raw) return null;
  try {
    const o = JSON.parse(Buffer.from(String(raw).slice(0, 500), 'base64url').toString());
    return Object.fromEntries(SYNC_KEYS.map((k) => [k, Math.max(0, Number(o[k]) || 0)]));
  } catch (_) { return null; }
}

async function render(req, res, extra = {}) {
  const search = String(req.query.search || '').trim().slice(0, 100);
  const missing = req.query.missing === '1';
  const [sites, cost, piqConfigured] = await Promise.all([
    loadSites(req.user, { search, missing }),
    piqCosts.getCostConfig(),
    propertyiq.getConfig().then((c) => !!c),
  ]);
  const countArgs = [];
  const countScope = scope(req.user, countArgs);
  const counts = await q1(`SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE j.gardening_fee IS NULL OR j.gardening_fee <= 0)::int AS unpriced
    FROM jobs j JOIN properties p ON p.id = j.property_id WHERE j.active ${countScope}`, countArgs);
  res.render('prices/index', {
    title: 'Prices per visit', sites, cost, piqConfigured, counts, search, missing,
    admin: isAdmin(req.user),
    saved: Number(req.query.saved) || 0, errorRows: req.query.bad ? String(req.query.bad).split(',') : [],
    sync: syncSummary(req.query.sync),
    preview: null, flash: req.query.error || null,
    ...extra,
  });
}

router.get('/', asyncHandler((req, res) => render(req, res)));

// Save the whole list: only rows whose price actually changed are touched.
router.post('/', asyncHandler(async (req, res) => {
  const prices = req.body.price && typeof req.body.price === 'object' ? req.body.price : {};
  const buildings = isAdmin(req.user) && req.body.building && typeof req.body.building === 'object' ? req.body.building : {};
  const allowed = new Map((await loadSites(req.user)).map((s) => [String(s.job_id), s]));
  let saved = 0;
  const bad = [];
  // Keys are prefixed (price[j12], building[p7]): a bare small number would be
  // read as an array index by the body parser and lose the id.
  const idOf = (key, prefix) => (String(key).startsWith(prefix) ? String(key).slice(prefix.length) : null);
  for (const [key, raw] of Object.entries(prices)) {
    const site = allowed.get(idOf(key, 'j'));
    if (!site) continue; // not one of this user's sites — ignore silently
    const price = parsePrice(raw);
    if (price === undefined) { bad.push(site.name); continue; }
    const current = site.gardening_fee == null ? null : Number(site.gardening_fee);
    if (price === current) continue;
    if (await setPrice(site.job_id, price, { source: 'manual', userId: req.user.id })) saved++;
  }
  // Admins can link a site to its PIQ building by hand (when the address
  // doesn't match closely enough for the sync to do it).
  const byProperty = new Map([...allowed.values()].map((s) => [String(s.property_id), s]));
  for (const [key, raw] of Object.entries(buildings)) {
    const site = byProperty.get(idOf(key, 'p'));
    if (!site) continue;
    const id = String(raw || '').trim().slice(0, 64) || null;
    if (id && !/^[A-Za-z0-9_-]+$/.test(id)) { bad.push(`${site.name} (PIQ building ID)`); continue; }
    if (id === (site.piq_building_id || null)) continue;
    await q('UPDATE properties SET piq_building_id = $1 WHERE id = $2', [id, site.property_id]);
    await logActivity(req.user.id, 'property.piq_building', 'property', site.property_id,
      `PIQ building for ${site.name} set to ${id || 'none'}`);
    saved++;
  }
  const qs = new URLSearchParams({ saved: String(saved) });
  if (bad.length) qs.set('bad', bad.slice(0, 20).join(','));
  res.redirect(`/prices?${qs}`);
}));

// Adopt the PIQ figure (and let future syncs keep it up to date).
router.post('/:jobId/use-piq', asyncHandler(async (req, res) => {
  const site = (await loadSites(req.user)).find((s) => s.job_id === Number(req.params.jobId));
  if (!site) return res.status(404).render('error', { title: 'Not found', message: 'Site not found.' });
  if (site.piq_fee == null) return res.redirect('/prices?error=nopiq');
  await setPrice(site.job_id, Number(site.piq_fee), { source: 'piq', userId: req.user.id, note: site.piq_fee_note });
  res.redirect('/prices?saved=1');
}));

// Admin: sync prices from PropertyIQ now (time-boxed; a second press continues).
router.post('/sync', requireRole(), asyncHandler(async (req, res) => {
  const counts = await piqCosts.syncAll({ maxMs: 40000, userId: req.user.id });
  if (!counts.configured) return res.redirect('/prices?error=piqoff');
  if (counts.unreachable) return res.redirect('/prices?error=piqfail');
  res.redirect(`/prices?sync=${Buffer.from(JSON.stringify(counts)).toString('base64url')}`);
}));

// Admin: show what PIQ returns for one site, without changing anything.
router.post('/preview', requireRole(), asyncHandler(async (req, res) => {
  const preview = await piqCosts.preview(Number(req.body.property_id) || 0);
  await render(req, res, { preview });
}));

module.exports = router;
