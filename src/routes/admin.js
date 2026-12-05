const express = require('express');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const { parseSiteUpload } = require('../siteImport');
const { q, q1, withTransaction } = require('../db');
const { requireRole, ROLES } = require('../auth');
const { logActivity } = require('../activity');
const { sendRemindersForDate } = require('../reminders');
const { asyncHandler } = require('../asyncHandler');
const { today: businessToday } = require('../time');
const { assertCsrf } = require('../csrf');
const { geocodeAddress, geocodeMissingBatch } = require('../geocode');
const { pageParam, paginate } = require('../pagination');
const storage = require('../storage');

// Per-click cap on the backfill so the request stays under the serverless
// time limit (Nominatim wants ~1 req/sec). Click again to continue.
const GEOCODE_BATCH = Number(process.env.GEOCODE_BATCH || 5);

const router = express.Router();

// --- Activity log & bulk reminders: supervisors and admins ---

// Every action logged so far is "<category>.<verb>" (e.g. 'auth.login',
// 'visit.timer.stop') — group the filter dropdown by that category prefix
// rather than hardcoding the full list, so it stays in sync with whatever
// logActivity() calls actually exist across the codebase.
const ACTIVITY_CATEGORY_LABELS = {
  auth: 'Login/logout', visit: 'Visits', job: 'Contracts', invoice: 'Invoicing',
  issue: 'Issues', property: 'Sites', task: 'Tasks', user: 'Users',
  route: 'Routing', settings: 'Settings', photo: 'Photos', report: 'Reports',
};

router.get('/activity', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const page = pageParam(req);
  const search = (req.query.search || '').trim();
  const actingUserId = Number(req.query.user_id) || '';
  const category = (req.query.category || '').trim();
  const where = [];
  const args = [];
  if (search) { args.push(`%${search}%`); where.push(`a.details ILIKE $${args.length}`); }
  if (actingUserId) { args.push(actingUserId); where.push(`a.user_id = $${args.length}`); }
  if (category) { args.push(`${category}.%`); where.push(`a.action LIKE $${args.length}`); }
  const baseWhere = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const activitySql = `
    SELECT a.*, u.name AS user_name FROM activity_log a
    LEFT JOIN users u ON u.id = a.user_id
    ${baseWhere}
    ORDER BY a.created_at DESC, a.id DESC`;
  const [{ rows: entries, total, totalPages }, users, categoryRows] = await Promise.all([
    paginate(q, activitySql, args, page),
    q('SELECT id, name FROM users ORDER BY name'),
    q(`SELECT DISTINCT split_part(action, '.', 1) AS cat FROM activity_log ORDER BY cat`),
  ]);
  const categories = categoryRows.map((r) => ({ value: r.cat, label: ACTIVITY_CATEGORY_LABELS[r.cat] || r.cat }));
  res.render('admin/activity', {
    title: 'Activity log', entries, page, total, totalPages,
    search, actingUserId, category, users, categories,
  });
}));

router.post('/reminders/bulk', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const date = req.body.date || businessToday();
  const sent = await sendRemindersForDate(date, { actorId: req.user.id, force: req.body.force === 'on' });
  res.redirect(`/admin/reminders?date=${date}&sent=${sent}`);
}));

router.get('/reminders', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const date = req.query.date || businessToday();
  const pending = await q(`
    SELECT v.*, p.name AS property_name, u.name AS gardener_name
    FROM visits v JOIN properties p ON p.id = v.property_id
    LEFT JOIN users u ON u.id = v.gardener_id
    WHERE v.scheduled_date = $1 AND v.status = 'scheduled'
    ORDER BY u.name, COALESCE(v.route_order, 999)`, [date]);
  res.render('admin/reminders', { title: 'Visit reminders', date, pending, sent: req.query.sent });
}));

// --- Properties / sites: supervisors and admins ---

// A site's OC managers (zero or more ticked checkboxes, any of whom can
// approve): each must be an active manager or admin account (an admin can be
// named as a site's OC manager too, e.g. while the team is being set up). A site's current
// managers stay valid even if since disabled, so editing another field
// doesn't silently unassign them (same rule as a visit's gardener).
async function parseManagerIds(raw, currentIds = []) {
  const list = (Array.isArray(raw) ? raw : (raw ? [raw] : [])).map(Number);
  if (list.some((id) => !Number.isInteger(id) || id <= 0)) return { ok: false };
  const ids = [...new Set(list)];
  const toCheck = ids.filter((id) => !currentIds.includes(id));
  if (toCheck.length) {
    const found = await q("SELECT id FROM users WHERE id = ANY($1) AND role IN ('manager', 'admin') AND active", [toCheck]);
    if (found.length !== toCheck.length) return { ok: false };
  }
  return { ok: true, ids };
}

// Replace a site's OC managers with `ids`, inside the caller's transaction.
async function setSiteManagers(tx, propertyId, ids) {
  await tx.q('DELETE FROM property_managers WHERE property_id = $1 AND NOT (user_id = ANY($2::int[]))', [propertyId, ids]);
  if (ids.length) {
    await tx.q(`INSERT INTO property_managers (property_id, user_id)
      SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING`, [propertyId, ids]);
  }
}

router.get('/properties', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const [properties, managers] = await Promise.all([
    q(`SELECT p.*,
         ARRAY(SELECT pm.user_id FROM property_managers pm WHERE pm.property_id = p.id) AS manager_ids,
         COALESCE((SELECT json_agg(json_build_object('id', m.id, 'name', m.name, 'active', m.active) ORDER BY m.name)
           FROM property_managers pm JOIN users m ON m.id = pm.user_id WHERE pm.property_id = p.id), '[]') AS site_managers
       FROM properties p ORDER BY p.name`),
    q("SELECT id, name, email FROM users WHERE role IN ('manager', 'admin') AND active ORDER BY name, email"),
  ]);
  const missingCoords = properties.filter((p) => p.lat == null || p.lng == null).length;
  res.render('admin/properties', {
    title: 'Properties', properties, managers, missingCoords, error: req.query.error || null,
    imported: req.query.imported, importErrors: req.query.errors,
    geocoded: req.query.geocoded, geoFailed: req.query.failed, remaining: req.query.remaining,
  });
}));

/** A typed latitude/longitude, or null when blank or not a real coordinate. */
function coord(v, max) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && Math.abs(n) <= max ? n : null;
}

router.post('/properties', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const { name, address, contact_name, contact_phone, contact_email, lat, lng, lots, notes,
    billing_name, billing_address, billing_email } = req.body;
  if (!(name || '').trim() || !(address || '').trim()) return res.redirect('/admin/properties');
  const managers = await parseManagerIds(req.body.manager_ids);
  if (!managers.ok) return res.redirect('/admin/properties?error=manager');
  // Coordinates power route optimization. If they weren't entered, derive them
  // from the address automatically (best-effort — a save never fails on this).
  let latN = coord(lat, 90);
  let lngN = coord(lng, 180);
  if ((latN == null || lngN == null)) {
    try {
      const geo = await geocodeAddress(address.trim());
      if (geo) { latN = geo.lat; lngN = geo.lng; }
    } catch (e) { console.error('[geocode] create lookup failed:', e.message); }
  }
  // gst_applicable defaults true (the common case); unchecked checkboxes
  // aren't sent by the browser at all, so its absence means "off".
  const gstApplicable = req.body.gst_applicable === 'on';
  const id = await withTransaction(async (tx) => {
    const row = await tx.q1(`
      INSERT INTO properties (name, address, contact_name, contact_phone, contact_email, lat, lng, lots, notes,
        billing_name, billing_address, billing_email, gst_applicable)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
    [name.trim(), address.trim(), contact_name || null, contact_phone || null, contact_email || null,
      latN, lngN, lots ? Math.round(Number(lots)) : null, notes || null,
      billing_name || null, billing_address || null, billing_email || null, gstApplicable]);
    await setSiteManagers(tx, row.id, managers.ids);
    return row.id;
  });
  await logActivity(req.user.id, 'property.create', 'property', id, `Added site "${name.trim()}"`);
  res.redirect('/admin/properties');
}));

// Backfill coordinates for sites that don't have them yet, from their address.
// Processes a small batch per click (Nominatim ~1 req/sec) and reports how many
// still remain so the button can be clicked again until it's done.
// geocodeMissingBatch itself lives in ../geocode.js — shared by this button,
// the daily cron pass (server.js's /cron/reminders), and (previously) the
// spreadsheet import below, which no longer calls it inline.
router.post('/properties/geocode', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const { done, failed, remaining } = await geocodeMissingBatch(GEOCODE_BATCH);
  if (done) {
    await logActivity(req.user.id, 'property.geocode', 'property', null,
      `Geocoded ${done} site(s) from address`);
  }
  const params = new URLSearchParams({ geocoded: String(done), failed: String(failed), remaining: String(remaining) });
  res.redirect(`/admin/properties?${params}`);
}));

// Bulk import sites from an Excel (.xlsx) or CSV upload.
// Expected columns (flexible spelling): Site Name, Address, # of Lots,
// Lat, Lng, Contact, Phone, Notes.
const spreadsheetUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    cb(null, /\.(xlsx|csv)$/i.test(file.originalname || '')),
});

router.post('/properties/import', requireRole('supervisor'),
  spreadsheetUpload.single('file'), asyncHandler(async (req, res) => {
    assertCsrf(req);
    if (!req.file) {
      return res.redirect('/admin/properties?errors=' +
        encodeURIComponent('No file received — upload a .xlsx or .csv file'));
    }
    const { sites, errors } = await parseSiteUpload(req.file);
    // One transaction; skip rows that duplicate an existing (name, address)
    // so re-uploading the same sheet doesn't create duplicates.
    let imported = 0;
    let skipped = 0;
    await withTransaction(async (tx) => {
      for (const s of sites) {
        const exists = await tx.q1(
          'SELECT 1 FROM properties WHERE lower(name) = lower($1) AND lower(address) = lower($2)',
          [s.name, s.address]);
        if (exists) { skipped++; continue; }
        await tx.q(`
          INSERT INTO properties (name, address, contact_name, contact_phone, lat, lng, lots, notes)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [s.name, s.address, s.contact_name, s.contact_phone, s.lat, s.lng, s.lots, s.notes]);
        imported++;
      }
    });
    if (skipped) errors.push(`${skipped} row(s) skipped as duplicates`);
    if (imported) {
      await logActivity(req.user.id, 'property.import', 'property', null,
        `Imported ${imported} site(s) from ${req.file.originalname}`);
    }
    const params = new URLSearchParams({ imported: String(imported) });
    if (errors.length) params.set('errors', errors.slice(0, 10).join(' · '));
    // Imported rows with no Lat/Lng are left with NULL coordinates (the
    // properties list already flags "missing coordinates" sites) rather than
    // geocoding them inline here: geocoding is rate-limited to ~1 req/sec and
    // each lookup can take up to 8s, so doing it inside this request/response
    // cycle risked a serverless timeout on anything but a tiny sheet. The
    // daily cron pass (server.js's /cron/reminders) and the "Find missing
    // coordinates" button both pick up any property still missing coordinates.
    res.redirect(`/admin/properties?${params}`);
  }));

// Edit a site. Re-detects coordinates from the address when "Re-detect" is
// ticked, or whenever latitude/longitude are left blank.
router.post('/properties/:id/update', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const existing = await q1(`SELECT id, address, lat, lng,
      ARRAY(SELECT pm.user_id FROM property_managers pm WHERE pm.property_id = properties.id ORDER BY pm.user_id) AS manager_ids
    FROM properties WHERE id = $1`, [id]);
  if (!existing) return res.redirect('/admin/properties');
  const managers = await parseManagerIds(req.body.manager_ids, existing.manager_ids);
  if (!managers.ok) return res.redirect('/admin/properties?error=manager');
  const { name, address, contact_name, contact_phone, contact_email, lat, lng, lots, notes,
    billing_name, billing_address, billing_email } = req.body;
  if (!(name || '').trim() || !(address || '').trim()) return res.redirect('/admin/properties');
  // A new address with the old coordinates still in the form (not typed in
  // afresh) means the map position is out of date: look it up again.
  const same = (a, b) => a != null && b != null && Math.abs(Number(a) - Number(b)) < 1e-4;
  const movedAddress = (existing.address || '').trim() !== (address || '').trim();
  const keptOldCoords = same(coord(lat, 90), existing.lat) && same(coord(lng, 180), existing.lng);
  const redetect = req.body.regeocode === 'on' || (movedAddress && keptOldCoords);
  let latN = !redetect ? coord(lat, 90) : null;
  let lngN = !redetect ? coord(lng, 180) : null;
  if (redetect || latN == null || lngN == null) {
    try {
      const g = await geocodeAddress(address.trim());
      if (g) { latN = g.lat; lngN = g.lng; }
    } catch (e) { console.error('[geocode] update lookup failed:', e.message); }
  }
  const gstApplicable = req.body.gst_applicable === 'on';
  // If the address changed, drop the cached PropertyIQ building match so a
  // stale match can never send a report to the wrong building's owners — the
  // next send re-resolves (and re-confirms) against the new address.
  const addressChanged = (existing.address || '').trim() !== address.trim();
  await withTransaction(async (tx) => {
    await tx.q(`
      UPDATE properties SET name = $1, address = $2, contact_name = $3, contact_phone = $4,
        contact_email = $5, lat = $6, lng = $7, lots = $8, notes = $9,
        billing_name = $10, billing_address = $11, billing_email = $12, gst_applicable = $13,
        piq_building_id = CASE WHEN $14 THEN NULL ELSE piq_building_id END
      WHERE id = $15`,
    [name.trim(), address.trim(), contact_name || null, contact_phone || null, contact_email || null,
      latN, lngN, lots ? Math.round(Number(lots)) : null, notes || null,
      billing_name || null, billing_address || null, billing_email || null, gstApplicable,
      addressChanged, id]);
    await setSiteManagers(tx, id, managers.ids);
  });
  const managersChanged = [...managers.ids].sort((a, b) => a - b).join() !== existing.manager_ids.join();
  await logActivity(req.user.id, 'property.update', 'property', id, `Updated site "${name.trim()}"`
    + (managersChanged ? ' (OC managers changed)' : ''));
  res.redirect('/admin/properties');
}));

// --- User management: admin only ---

router.get('/users', requireRole(), asyncHandler(async (req, res) => {
  const users = await q(
    `SELECT u.id, u.name, u.email, u.role, u.phone, u.active, u.last_login_at, u.created_at, u.receive_job_reports,
       (SELECT COUNT(*)::int FROM property_managers pm WHERE pm.user_id = u.id) AS managed_sites
     FROM users u ORDER BY u.role, u.name`);
  res.render('admin/users', {
    title: 'Users', users,
    error: req.query.error || null,
    created: req.query.created || null, updated: req.query.updated || null, reset: req.query.reset || null,
    linkSent: req.query.linksent || null, invited: req.query.invited || null,
    unassigned: req.query.unassigned != null ? { visits: Number(req.query.unassigned) || 0, contracts: Number(req.query.contracts) || 0 } : null,
  });
}));

router.post('/users', requireRole(), asyncHandler(async (req, res) => {
  const { name, email, password, role, phone } = req.body;
  // Either the admin sets a password, or (the usual way for someone outside
  // the business, e.g. an OC manager) the new user is emailed a link to
  // choose their own and the admin never knows it.
  const invite = req.body.send_invite === 'on' && !password;
  if (!(name || '').trim() || !(email || '').trim() || (!password && !invite) || !ROLES.includes(role)) {
    return res.redirect('/admin/users?error=invalid');
  }
  if (password && String(password).length < 8) return res.redirect('/admin/users?error=weak');
  // An invited user starts with an unguessable random password nobody knows.
  const initial = password || require('crypto').randomBytes(32).toString('base64url');
  let user;
  try {
    user = await q1(`
      INSERT INTO users (name, email, password_hash, role, phone) VALUES ($1, $2, $3, $4, $5) RETURNING id, name, email`,
      [name.trim(), email.trim().toLowerCase(), await bcrypt.hash(initial, 10), role, phone || null]);
    await logActivity(req.user.id, 'user.create', 'user', user.id, `Created ${role} account for ${name.trim()}`);
  } catch (e) {
    if (e.code === '23505') return res.redirect('/admin/users?error=dupemail'); // unique_violation
    throw e; // anything else is a real error
  }
  if (invite) {
    const { sendResetEmail } = require('../passwordReset');
    const { baseUrlFrom } = require('../jobReport');
    const r = await sendResetEmail(user, baseUrlFrom(req), { invite: true });
    await logActivity(req.user.id, 'user.reset_link', 'user', user.id,
      `${r.ok ? 'Emailed' : 'Could not email'} a welcome link to ${user.name}${r.ok ? '' : ` (${r.reason || 'email not set up'})`}`);
    return res.redirect(`/admin/users?${r.ok ? 'invited=1' : 'created=1&error=linkfailed'}`);
  }
  res.redirect('/admin/users?created=1');
}));

// How many *other* active admins exist besides `id` — used to stop a
// role-change or deactivation from leaving the business with zero admins.
/**
 * Unassign a gardener's upcoming visits and contracts, so the work shows as
 * needing a gardener rather than staying with someone who will never see it
 * (and getting reminders sent to them). Used when a gardener is disabled or
 * moved to another role. Returns { visits, jobs } counts.
 */
async function releaseGardenerWork(userId, actorId, name, why) {
  const { today: businessToday } = require('../time');
  const visits = await q(`UPDATE visits SET gardener_id = NULL, route_order = NULL, reminder_sent_at = NULL WHERE gardener_id = $1 AND status = 'scheduled'
    AND scheduled_date >= $2 RETURNING id`, [userId, businessToday()]);
  const jobs = await q('UPDATE jobs SET gardener_id = NULL WHERE gardener_id = $1 AND active RETURNING id', [userId]);
  if (visits.length || jobs.length) {
    await logActivity(actorId, 'user.toggle', 'user', userId,
      `${why} ${name}: unassigned ${visits.length} upcoming visit(s) and ${jobs.length} contract(s)`);
  }
  return { visits: visits.length, jobs: jobs.length };
}

async function activeAdminCountExcluding(id) {
  const { c } = await q1(
    "SELECT COUNT(*)::int AS c FROM users WHERE role = 'admin' AND active AND id <> $1", [id]);
  return c;
}

// Edit an existing user's name/email/phone/role. Mirrors the create route's
// validation and duplicate-email handling (unique index + 23505 catch, same
// pattern as uq_jobs_property_active elsewhere in this codebase).
router.post('/users/:id/update', requireRole(), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const existing = await q1('SELECT id, role, active FROM users WHERE id = $1', [id]);
  if (!existing) return res.redirect('/admin/users');
  const { name, email, role, phone } = req.body;
  if (!(name || '').trim() || !(email || '').trim() || !ROLES.includes(role)) {
    return res.redirect('/admin/users?error=invalid');
  }
  if (existing.role === 'admin' && existing.active && role !== 'admin' && await activeAdminCountExcluding(id) === 0) {
    return res.redirect('/admin/users?error=lastadmin');
  }
  try {
    await q(`UPDATE users SET name = $1, email = $2, role = $3, phone = $4 WHERE id = $5`,
      [name.trim(), email.trim().toLowerCase(), role, phone || null, id]);
    // No longer a manager or admin: release their sites so they show as
    // unassigned (admins approve those until a new OC manager is set).
    if (['manager', 'admin'].includes(existing.role) && !['manager', 'admin'].includes(role)) {
      await q('DELETE FROM property_managers WHERE user_id = $1', [id]);
    }
  } catch (e) {
    if (e.code === '23505') return res.redirect('/admin/users?error=dupemail'); // unique_violation
    throw e;
  }
  await logActivity(req.user.id, 'user.update', 'user', id, `Updated details for ${name.trim()}`);
  // No longer a gardener: their upcoming visits would sit with someone who
  // never sees them (only gardeners get a day's jobs). Release them.
  if (existing.role === 'gardener' && role !== 'gardener') {
    const r = await releaseGardenerWork(id, req.user.id, name.trim(), 'Moved from gardener');
    if (r.visits || r.jobs) return res.redirect(`/admin/users?updated=1&unassigned=${r.visits}&contracts=${r.jobs}`);
  }
  res.redirect('/admin/users?updated=1');
}));

// Admin-initiated password reset — no email flow, just sets the new hash
// directly (same bcrypt convention as the login route in routes/auth.js).
// The log entry records who reset whose password, never the password itself.
router.post('/users/:id/password', requireRole(), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const target = await q1('SELECT id, name FROM users WHERE id = $1', [id]);
  if (!target) return res.redirect('/admin/users');
  const { password } = req.body;
  if (!password || String(password).length < 8) return res.redirect('/admin/users?error=weak');
  // A new password also signs that user out everywhere (sessions made with the
  // old one stop working).
  await q('UPDATE users SET password_hash = $1, session_version = session_version + 1 WHERE id = $2',
    [await bcrypt.hash(password, 10), id]);
  await logActivity(req.user.id, 'user.password_reset', 'user', id, `Reset password for ${target.name}`);
  res.redirect('/admin/users?reset=1');
}));

// Admin emails a user a link to choose their own password — the way to
// onboard someone (e.g. an external OC manager) without the admin ever
// choosing or knowing their password. A week-long link for a user who has
// never signed in, otherwise a normal one-hour reset link.
router.post('/users/:id/send-reset', requireRole(), asyncHandler(async (req, res) => {
  const target = await q1('SELECT id, name, email, last_login_at FROM users WHERE id = $1 AND active', [Number(req.params.id) || 0]);
  if (!target) return res.redirect('/admin/users');
  const { sendResetEmail } = require('../passwordReset');
  const { baseUrlFrom } = require('../jobReport');
  const r = await sendResetEmail(target, baseUrlFrom(req), { invite: !target.last_login_at });
  await logActivity(req.user.id, 'user.reset_link', 'user', target.id,
    `${r.ok ? 'Emailed' : 'Could not email'} a set-password link to ${target.name}${r.ok ? '' : ` (${r.reason || 'email not set up'})`}`);
  res.redirect(`/admin/users?${r.ok ? 'linksent=1' : 'error=linkfailed'}`);
}));

// Admin chooses whether an admin user receives the emailed job report.
router.post('/users/:id/reports', requireRole(), asyncHandler(async (req, res) => {
  const on = req.body.receive_job_reports === 'on';
  const u = await q1('UPDATE users SET receive_job_reports = $1 WHERE id = $2 RETURNING name', [on, Number(req.params.id) || 0]);
  if (u) {
    await logActivity(req.user.id, 'user.reports', 'user', Number(req.params.id),
      `${on ? 'Turned on' : 'Turned off'} job report emails for ${u.name}`);
  }
  res.redirect('/admin/users?updated=1');
}));

router.post('/users/:id/toggle', requireRole(), asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (id !== req.user.id) {
    const existing = await q1('SELECT role, active FROM users WHERE id = $1', [id]);
    // Disabling the last active admin would lock the whole business out of
    // admin-only functions (user management, settings, ...) — block it.
    if (existing && existing.role === 'admin' && existing.active && await activeAdminCountExcluding(id) === 0) {
      return res.redirect('/admin/users?error=lastadmin');
    }
    const toggled = await q1('UPDATE users SET active = NOT active WHERE id = $1 RETURNING active, role, name', [id]);
    await logActivity(req.user.id, 'user.toggle', 'user', id, `Toggled active state of user #${id}`);
    // A disabled gardener's upcoming visits and contracts become unassigned,
    // so the work shows up as needing a gardener (rather than staying with
    // someone who will never see it, and getting reminders sent to them).
    if (toggled && !toggled.active && toggled.role === 'gardener') {
      const r = await releaseGardenerWork(id, req.user.id, toggled.name, 'Disabled');
      if (r.visits || r.jobs) return res.redirect(`/admin/users?unassigned=${r.visits}&contracts=${r.jobs}`);
    }
  }
  res.redirect('/admin/users');
}));

// --- App settings (OneDrive archiving, invoice letterhead): admin only ---

const {
  getSettings, setSetting, INVOICE_SETTING_KEYS, INVOICE_RECIPIENT_KEY, DEFAULT_INVOICE_RECIPIENT,
} = require('../settings');
const { testConnection: testOneDrive, SETTING_KEYS: ONEDRIVE_SETTING_KEYS } = require('../onedrive');
const { testConnection: testEmail, SETTING_KEYS: EMAIL_SETTING_KEYS } = require('../email');
const { testConnection: testPiq, SETTING_KEYS: PIQ_SETTING_KEYS } = require('../propertyiq');
const { getBranding, saveLogo, saveFavicon, clearLogo, clearFavicon } = require('../branding');
const photoBackup = require('../photoBackup');
const { upload: imageUpload } = require('../upload');

// Settings whose masked placeholder ('********') means "leave as-is, don't
// overwrite the stored secret" — mirrors the onedrive_client_secret pattern.
const MASKED_SETTING_KEYS = new Set(['onedrive_client_secret', 'invoice_payment_details', 'smtp_password', 'piq_client_secret',
  'smtp2go_api_key', 'photo_backup_secret_access_key']);
const ALL_SETTING_KEYS = [...ONEDRIVE_SETTING_KEYS, ...INVOICE_SETTING_KEYS, INVOICE_RECIPIENT_KEY, ...EMAIL_SETTING_KEYS,
  ...PIQ_SETTING_KEYS, ...require('../piqCosts').SETTING_KEYS, ...photoBackup.SETTING_KEYS];

// Every Settings render shows the photo-storage configuration (no secrets),
// and the "Send invoices to" default until an admin saves another address.
router.use('/settings', asyncHandler(async (req, res, next) => {
  res.locals.defaultInvoiceRecipient = DEFAULT_INVOICE_RECIPIENT;
  res.locals.piqCostDefaults = require('../piqCosts').DEFAULTS;
  res.locals.storageInfo = storage.configReport();
  res.locals.businessTz = require('../time').TZ;
  const [cfg, counts] = await Promise.all([photoBackup.getConfig(),
    q1('SELECT count(*)::int AS total, count(backed_up_at)::int AS done FROM photos')]);
  res.locals.backupStatus = { on: cfg.on, complete: cfg.complete, total: counts.total, done: counts.done };
  next();
}));

router.get('/settings', requireRole(), asyncHandler(async (req, res) => {
  const [settings, branding] = await Promise.all([getSettings(ALL_SETTING_KEYS), getBranding()]);
  res.render('admin/settings', {
    title: 'Settings', settings, branding, settingsError: req.query.error || null,
    saved: req.query.saved, brandingError: req.query.brandingError || null, test: null, emailTest: null, piqTest: null,
    secretNeeded: { piq_base_url: 'PropertyIQ client secret', smtp_host: 'SMTP password',
      photo_backup_endpoint: 'backup secret access key' }[req.query.secretneeded] || null,
  });
}));

// A saved secret is only ever sent to the server it was entered for: changing
// that server's address means typing the secret again (otherwise anyone with
// admin access could point the app at their own server and collect it).
const SECRET_FOR_HOST = { piq_base_url: 'piq_client_secret', smtp_host: 'smtp_password',
  photo_backup_endpoint: 'photo_backup_secret_access_key' };

router.post('/settings', requireRole(), asyncHandler(async (req, res) => {
  const recipient = String(req.body[INVOICE_RECIPIENT_KEY] || '').trim();
  if (recipient && !/^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/.test(recipient)) {
    return res.redirect('/admin/settings?error=recipient');
  }
  const current = await getSettings(ALL_SETTING_KEYS);
  for (const [hostKey, secretKey] of Object.entries(SECRET_FOR_HOST)) {
    if (!Object.prototype.hasOwnProperty.call(req.body, hostKey)) continue;
    const next = String(req.body[hostKey] || '').trim();
    // Clearing the address sends the secret nowhere, so that's fine.
    const changed = next !== '' && next !== String(current[hostKey] || '').trim();
    const secretKept = String(req.body[secretKey] || '').trim() === '********';
    if (changed && secretKept && current[secretKey]) {
      return res.redirect(`/admin/settings?secretneeded=${hostKey}`);
    }
  }
  // The page has a separate form per section, all posting here: only save
  // the fields this form actually sent, so saving one section never clears
  // another (absent ≠ emptied).
  for (const key of ALL_SETTING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(req.body, key)) continue;
    // A switch posts a hidden "0" then the checkbox's "1" when ticked: the last one wins.
    const raw = Array.isArray(req.body[key]) ? req.body[key][req.body[key].length - 1] : req.body[key];
    const value = String(raw || '').trim();
    // Leave the stored secret untouched when the masked placeholder comes back.
    if (MASKED_SETTING_KEYS.has(key) && value === '********') continue;
    await setSetting(key, value || null);
  }
  await logActivity(req.user.id, 'settings.update', 'settings', null, 'Updated settings');
  res.redirect('/admin/settings?saved=1');
}));

router.post('/settings/test', requireRole(), asyncHandler(async (req, res) => {
  const [settings, branding] = await Promise.all([getSettings(ALL_SETTING_KEYS), getBranding()]);
  const test = await testOneDrive();
  // Log only pass/fail — the message can contain Graph error detail.
  await logActivity(req.user.id, 'settings.test', 'settings', null,
    `OneDrive connection test: ${test.ok ? 'OK' : 'failed'}`);
  res.render('admin/settings', { title: 'Settings', settings, branding, saved: null, brandingError: null, test, emailTest: null, piqTest: null });
}));

router.post('/settings/test-email', requireRole(), asyncHandler(async (req, res) => {
  const [settings, branding] = await Promise.all([getSettings(ALL_SETTING_KEYS), getBranding()]);
  const emailTest = await testEmail(req.user.email);
  await logActivity(req.user.id, 'settings.test', 'settings', null,
    `Email (SMTP) connection test: ${emailTest.ok ? 'OK' : 'failed'}`);
  res.render('admin/settings', { title: 'Settings', settings, branding, saved: null, brandingError: null, test: null, emailTest, piqTest: null });
}));

router.post('/settings/test-piq', requireRole(), asyncHandler(async (req, res) => {
  const [settings, branding] = await Promise.all([getSettings(ALL_SETTING_KEYS), getBranding()]);
  const piqTest = await testPiq();
  await logActivity(req.user.id, 'settings.test', 'settings', null,
    `PropertyIQ connection test: ${piqTest.ok ? 'OK' : 'failed'}`);
  res.render('admin/settings', { title: 'Settings', settings, branding, saved: null, brandingError: null, test: null, emailTest: null, piqTest });
}));

// "Test photo storage": runs every call photo uploads make, from this server,
// with the settings it is actually running with, and explains any failure.
router.post('/settings/test-storage', requireRole(), asyncHandler(async (req, res) => {
  const [settings, branding] = await Promise.all([getSettings(ALL_SETTING_KEYS), getBranding()]);
  const storageTest = await storage.selfTest();
  await logActivity(req.user.id, 'settings.test', 'settings', null,
    `Photo storage test: ${storageTest.ok ? 'OK' : 'failed'}`);
  res.render('admin/settings', {
    title: 'Settings', settings, branding, saved: null, brandingError: null, test: null, emailTest: null, piqTest: null, storageTest,
  });
}));

// "Test backup": write, read and delete a small file in the off-site backup bucket.
router.post('/settings/test-backup', requireRole(), asyncHandler(async (req, res) => {
  const [settings, branding] = await Promise.all([getSettings(ALL_SETTING_KEYS), getBranding()]);
  const backupTest = await photoBackup.selfTest();
  await logActivity(req.user.id, 'settings.test', 'settings', null,
    `Photo backup test: ${backupTest.ok ? 'OK' : 'failed'}`);
  res.render('admin/settings', {
    title: 'Settings', settings, branding, saved: null, brandingError: null, test: null, emailTest: null, piqTest: null, backupTest,
  });
}));

// Logo (shown in the sidebar/topbar) and favicon (browser tab icon) — each
// re-encoded and resized server-side (src/branding.js) so any reasonable
// image works regardless of its original size/format.
router.post('/settings/branding', requireRole(),
  imageUpload.fields([{ name: 'logo', maxCount: 1 }, { name: 'favicon', maxCount: 1 }]),
  asyncHandler(async (req, res) => {
    assertCsrf(req); // defence in depth — see csrf.js's comment on multipart bodies
    const logoFile = req.files?.logo?.[0];
    const faviconFile = req.files?.favicon?.[0];
    let error = null;

    if (req.body.remove_logo === 'on') await clearLogo();
    else if (logoFile) {
      const r = await saveLogo(logoFile);
      if (!r.ok) error = r.message;
    }
    if (req.body.remove_favicon === 'on') await clearFavicon();
    else if (faviconFile) {
      const r = await saveFavicon(faviconFile);
      if (!r.ok) error = error || r.message;
    }

    await logActivity(req.user.id, 'settings.update', 'settings', null, 'Updated branding (logo/favicon)');
    res.redirect(error ? `/admin/settings?brandingError=${encodeURIComponent(error)}` : '/admin/settings?saved=1');
  }));

// Bulk clean-up of overdue and stuck jobs (admin only).
router.use('/cleanup', require('./cleanup'));

module.exports = router;
