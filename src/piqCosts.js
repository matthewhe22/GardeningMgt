/**
 * Gardening price per visit from PropertyIQ invoices (building supplier invoices).
 *
 * For each site with an active contract, find its PIQ building, read the
 * building's invoices for the last few months, keep the ones that are
 * gardening (their supplier / account / description matches the keywords set
 * in Settings, default "garden"), and turn them into a $ per visit figure:
 *
 *   • per transaction (default): each gardening transaction is one visit's
 *     bill, so the price is the most recent one;
 *   • per month: the gardener bills monthly, so the price is the latest
 *     month's gardening total ÷ the jobs completed at the site that month
 *     (counted in this app).
 *
 * The figure is stored on the contract (jobs.piq_fee) and becomes the price
 * per visit unless someone has set the price by hand (see src/prices.js).
 *
 * Source: PIQ's documented "invoices for a building" endpoint
 * (GET /api/buildings/{id}/invoices, PropertyIQ API Summary V3). The vendor
 * docs list endpoints but not record fields, so the path is a setting
 * ({buildingId}; {from}/{to} if a date-filtered path is ever used) and fields
 * are read tolerantly (amount / total / grossAmount …). Dates are filtered
 * here. When an invoice carries only a supplier id, the supplier's name is
 * looked up in GET /api/suppliers (scope "suppliers") so the gardening
 * keywords can match it. The Prices page's "Preview" shows the raw records
 * PIQ returns for one site, to check the setup against real data.
 */
const { q, q1 } = require('./db');
const { getSettings } = require('./settings');
const propertyiq = require('./propertyiq');
const { setPrice } = require('./prices');
const { logActivity } = require('./activity');
const { today: businessToday } = require('./time');

const SETTING_KEYS = ['piq_cost_path', 'piq_cost_match', 'piq_cost_months', 'piq_cost_mode', 'piq_cost_auto'];
const DEFAULTS = {
  piq_cost_path: '/api/buildings/{buildingId}/invoices',
  piq_cost_match: 'garden',
  piq_cost_months: '6',
  piq_cost_mode: 'transaction',
};

async function getCostConfig() {
  const s = await getSettings(SETTING_KEYS);
  const months = Math.min(24, Math.max(1, Math.round(Number(s.piq_cost_months) || Number(DEFAULTS.piq_cost_months))));
  return {
    path: (s.piq_cost_path || DEFAULTS.piq_cost_path).trim(),
    keywords: (s.piq_cost_match || DEFAULTS.piq_cost_match).split(',').map((k) => k.trim().toLowerCase()).filter(Boolean),
    months,
    mode: s.piq_cost_mode === 'month' ? 'month' : 'transaction',
    auto: s.piq_cost_auto === '1',
  };
}

// ---- Reading PIQ records (pure, unit-tested) ----

const AMOUNT_FIELDS = ['amount', 'total', 'totalAmount', 'grossAmount', 'amountIncGst', 'amountInclGst',
  'amount_inc_gst', 'gross', 'value', 'debit', 'netAmount'];
const DATE_FIELDS = ['date', 'transactionDate', 'transaction_date', 'invoiceDate', 'invoice_date', 'paidDate',
  'paymentDate', 'dueDate', 'createdAt', 'created_at'];

/** A money value from a number or a string like "$1,234.50" / "(85.00)", or null. */
function toAmount(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const neg = /^\s*\(.*\)\s*$/.test(v) || /^\s*-/.test(v);
  const n = Number(v.replace(/[^0-9.]/g, ''));
  if (!v.match(/\d/) || !Number.isFinite(n)) return null;
  return neg ? -n : n;
}

/** The transaction's amount: the first money-looking field (absolute value), or null. */
function pickAmount(rec) {
  for (const f of AMOUNT_FIELDS) {
    if (rec[f] == null) continue;
    const n = toAmount(typeof rec[f] === 'object' ? rec[f].amount ?? rec[f].value : rec[f]);
    if (n != null && n !== 0) return Math.round(Math.abs(n) * 100) / 100;
  }
  return null;
}

/** The transaction's date as 'YYYY-MM-DD', or null. */
function pickDate(rec) {
  for (const f of DATE_FIELDS) {
    const v = rec[f];
    if (!v) continue;
    const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    const au = String(v).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); // 05/11/2026 (d/m/y, as PIQ shows dates)
    if (au) return `${au[3]}-${au[2].padStart(2, '0')}-${au[1].padStart(2, '0')}`;
  }
  return null;
}

/** All the text in a record (and its nested supplier/account objects), lower-cased, for keyword matching. */
// Deep enough for invoice → lineItems → [i] → account → name, where PIQ puts the
// account (e.g. "Garden Maintenance") of each invoice line.
function recordText(rec, depth = 0) {
  if (rec == null || depth > 6) return '';
  if (typeof rec === 'string') return rec.toLowerCase();
  if (typeof rec !== 'object') return '';
  return Object.values(rec).map((v) => recordText(v, depth + 1)).filter(Boolean).join(' ');
}

/** The record list in a PIQ response ({ data: [...] }, a bare array, or { transactions: [...] }). */
function recordsOf(resp) {
  if (Array.isArray(resp)) return resp;
  if (resp && Array.isArray(resp.data)) return resp.data;
  if (resp && resp.data && Array.isArray(resp.data.data)) return resp.data.data;
  if (resp && Array.isArray(resp.transactions)) return resp.transactions;
  return [];
}

/** The supplier id on an invoice record (supplierId / supplier_id / supplier: 12 / supplier: { id }), or null. */
function supplierIdOf(r) {
  const v = r.supplierId ?? r.supplier_id ?? r.supplierNumber ?? r.creditorId
    ?? (r.supplier && typeof r.supplier === 'object' ? (r.supplier.id ?? r.supplier.supplierId) : r.supplier);
  return v == null || typeof v === 'object' || v === '' ? null : String(v);
}

/** { id → name } from PIQ supplier records. */
function supplierNameMap(suppliers) {
  const map = new Map();
  for (const s of suppliers || []) {
    const id = s.id ?? s.supplierId ?? s.supplier_id;
    const name = [s.name, s.companyName, s.company_name, s.tradingName, s.businessName]
      .find((x) => typeof x === 'string' && x.trim());
    if (id != null && name) map.set(String(id), name.trim());
  }
  return map;
}

/**
 * The gardening transactions in `records`: matching a keyword (in the record,
 * or in its supplier's name from `supplierNames`), with an amount and a date
 * on/after `from`. Each → { date, amount, label }.
 */
function gardeningTransactions(records, { keywords, from, supplierNames = null }) {
  const out = [];
  for (const r of records) {
    const sid = supplierIdOf(r);
    const supplierName = sid && supplierNames ? supplierNames.get(sid) || '' : '';
    const text = `${recordText(r)} ${supplierName.toLowerCase()}`;
    if (!keywords.some((k) => text.includes(k))) continue;
    const amount = pickAmount(r);
    const date = pickDate(r);
    if (amount == null || !date || (from && date < from)) continue;
    const label = [r.supplierName, supplierName, r.supplier && (r.supplier.name || r.supplier.companyName), r.payee, r.creditor && r.creditor.name,
      r.description, r.memo, r.reference].find((x) => typeof x === 'string' && x.trim()) || '';
    out.push({ date, amount, label: label.trim().slice(0, 80) });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

const money = (n) => `$${n.toFixed(2)}`;

/**
 * Price per visit from gardening transactions (newest first). `visitsByMonth`
 * ({ 'YYYY-MM': n }) is only used in 'month' mode. Returns
 * { price, note } or { price: null, note } when there's nothing to go on.
 */
function perVisitPrice(txns, { mode = 'transaction', visitsByMonth = {} } = {}) {
  if (!txns.length) return { price: null, note: 'no gardening invoices found in PIQ for this period' };
  if (mode === 'month') {
    const byMonth = new Map();
    for (const t of txns) byMonth.set(t.date.slice(0, 7), (byMonth.get(t.date.slice(0, 7)) || 0) + t.amount);
    for (const [month, total] of [...byMonth.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1))) {
      const visits = visitsByMonth[month] || 0;
      if (!visits) continue;
      const price = Math.round((total / visits) * 100) / 100;
      return { price, note: `${month}: ${money(total)} of gardening ÷ ${visits} visit(s)` };
    }
    return { price: null, note: 'gardening invoices found, but no completed visits in those months to divide by' };
  }
  const latest = txns[0];
  const amounts = txns.map((t) => t.amount).sort((a, b) => a - b);
  const median = amounts[Math.floor((amounts.length - 1) / 2)];
  return {
    price: latest.amount,
    note: `latest of ${txns.length} gardening invoice(s): ${money(latest.amount)} on ${latest.date}` +
      `${latest.label ? ` (${latest.label})` : ''}${txns.length > 1 ? `; median ${money(median)}` : ''}`,
  };
}

// ---- Talking to PIQ ----

function monthsAgo(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 - months, d)).toISOString().slice(0, 10);
}

/** All transaction records for a building in [from, to] (paged like PIQ's other list endpoints). */
async function fetchTransactions(cfg, cost, buildingId, from, to) {
  let path = cost.path.replace(/\{buildingId\}/g, encodeURIComponent(buildingId))
    .replace(/\{from\}/g, from).replace(/\{to\}/g, to);
  if (!path.startsWith('/')) path = `/${path}`;
  return { records: await fetchAll(cfg, path, 20), path };
}

/** Every record of a paged PIQ list endpoint (up to `maxPages` × 200). */
async function fetchAll(cfg, path, maxPages) {
  const token = await propertyiq.getAccessToken(cfg);
  const records = [];
  for (let page = 1; page <= maxPages; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const resp = await propertyiq.apiGet(cfg, `${path}${sep}number=200&page=${page}`, token);
    const batch = recordsOf(resp);
    records.push(...batch);
    if (!batch.length || !resp || !resp.links || !resp.links.next) break;
  }
  return records;
}

/**
 * Supplier id → name, from GET /api/suppliers. Best effort: without the
 * "suppliers" scope it returns an empty map (and keyword matching then relies
 * on the text in the invoice records themselves).
 */
async function loadSupplierNames(cfg) {
  try {
    return supplierNameMap(await fetchAll(cfg, '/api/suppliers', 50));
  } catch (e) {
    console.warn(`[piqCosts] supplier list unavailable: ${e.message}`);
    return new Map();
  }
}

/** Completed/approved visits per month at a site since `from`. */
async function visitsByMonth(propertyId, from) {
  const rows = await q(`SELECT to_char(scheduled_date, 'YYYY-MM') AS m, COUNT(*)::int AS n FROM visits
    WHERE property_id = $1 AND status IN ('completed', 'approved') AND scheduled_date >= $2 GROUP BY 1`, [propertyId, from]);
  return Object.fromEntries(rows.map((r) => [r.m, r.n]));
}

/**
 * The PIQ building for a site: its saved piq_building_id, else a complete
 * address match from `buildings` (the caller's one-off list of all PIQ
 * buildings), which is then saved on the site.
 */
async function buildingFor(site, buildings) {
  if (site.piq_building_id) return { id: site.piq_building_id, how: 'saved' };
  let best = null;
  let bestScore = 0;
  for (const b of buildings || []) {
    const { score, strong } = propertyiq.matchQuality(site.address, b);
    if (strong) { best = b; bestScore = Infinity; break; }
    if (score > bestScore) { best = b; bestScore = score; }
  }
  // Only a complete-address match is trusted enough to save automatically.
  if (best && bestScore === Infinity) {
    await q('UPDATE properties SET piq_building_id = $1 WHERE id = $2 AND piq_building_id IS NULL', [String(best.id), site.property_id]);
    return { id: String(best.id), how: 'matched' };
  }
  return null;
}

async function allBuildings(cfg) {
  const token = await propertyiq.getAccessToken(cfg);
  const out = [];
  for (let page = 1; page <= 50; page++) {
    const resp = await propertyiq.apiGet(cfg, `/api/buildings?number=200&page=${page}`, token);
    const batch = recordsOf(resp);
    out.push(...batch);
    if (!batch.length || !resp.links || !resp.links.next) break;
  }
  return out;
}

const SITE_SQL = `
  SELECT j.id AS job_id, j.gardening_fee, j.fee_source, j.piq_fee, p.id AS property_id, p.name, p.address, p.piq_building_id
  FROM jobs j JOIN properties p ON p.id = j.property_id WHERE j.active`;

/**
 * Work out one site's PIQ price and store it. Returns
 * { status: 'updated' | 'suggested' | 'unchanged' | 'nodata' | 'nobuilding', price, note }.
 */
async function syncSite(site, { cfg, cost, buildings, supplierNames = null, userId = null }) {
  const building = await buildingFor(site, buildings);
  if (!building) {
    await q(`UPDATE jobs SET piq_fee_synced_at = now(), piq_fee_note = $1 WHERE id = $2`,
      ['no PIQ building matches this site’s address — set its PIQ building ID', site.job_id]);
    return { status: 'nobuilding' };
  }
  const to = businessToday();
  const from = monthsAgo(to, cost.months);
  const { records } = await fetchTransactions(cfg, cost, building.id, from, to);
  const txns = gardeningTransactions(records, { keywords: cost.keywords, from, supplierNames });
  const { price, note } = perVisitPrice(txns, {
    mode: cost.mode, visitsByMonth: cost.mode === 'month' ? await visitsByMonth(site.property_id, from) : {},
  });
  await q(`UPDATE jobs SET piq_fee = COALESCE($1, piq_fee), piq_fee_synced_at = now(), piq_fee_note = $2 WHERE id = $3`,
    [price, note, site.job_id]);
  if (price == null) return { status: 'nodata', note };
  if (site.fee_source === 'manual') return { status: 'suggested', price, note };
  const changed = await setPrice(site.job_id, price, { source: 'piq', userId, note });
  return { status: changed ? 'updated' : 'unchanged', price, note };
}

/**
 * Sync every active contract, least-recently-synced first, until `maxMs` is
 * used up (a serverless request has a time limit; the rest continue next run).
 * Returns counts.
 */
async function syncAll({ maxMs = 40000, userId = null, onlyJobIds = null } = {}) {
  const started = Date.now();
  const cfg = await propertyiq.getConfig();
  if (!cfg) return { configured: false };
  const cost = await getCostConfig();
  const args = [];
  let where = '';
  if (onlyJobIds) { args.push(onlyJobIds); where = ' AND j.id = ANY($1::int[])'; }
  const sites = await q(`${SITE_SQL}${where} ORDER BY j.piq_fee_synced_at NULLS FIRST, j.id`, args);
  const counts = { configured: true, updated: 0, suggested: 0, unchanged: 0, nodata: 0, nobuilding: 0, failed: 0, remaining: 0 };
  const needsList = sites.some((s) => !s.piq_building_id);
  let buildings = [];
  try {
    if (needsList) buildings = await allBuildings(cfg);
  } catch (e) {
    // PIQ down or the login refused: nothing can be synced this time.
    console.error(`[piqCosts] building list unavailable: ${e.message}`);
    await logActivity(userId, 'job.price_sync', 'job', null, `PropertyIQ price sync failed: ${String(e.message).slice(0, 200)}`);
    return { ...counts, unreachable: true };
  }
  const supplierNames = sites.length ? await loadSupplierNames(cfg) : new Map();
  for (let i = 0; i < sites.length; i++) {
    if (Date.now() - started > maxMs) { counts.remaining = sites.length - i; break; }
    try {
      const r = await syncSite(sites[i], { cfg, cost, buildings, supplierNames, userId });
      counts[r.status]++;
    } catch (e) {
      counts.failed++;
      console.error(`[piqCosts] ${sites[i].name}: ${e.message}`);
      await q(`UPDATE jobs SET piq_fee_synced_at = now(), piq_fee_note = $1 WHERE id = $2`,
        [`sync failed: ${String(e.message).slice(0, 200)}`, sites[i].job_id]).catch(() => {});
    }
  }
  await logActivity(userId, 'job.price_sync', 'job', null,
    `PropertyIQ price sync: ${counts.updated} updated, ${counts.suggested} suggested (manual price kept), ` +
    `${counts.unchanged} unchanged, ${counts.nodata} without gardening transactions, ${counts.nobuilding} without a PIQ building, ` +
    `${counts.failed} failed${counts.remaining ? `, ${counts.remaining} left for the next run` : ''}`);
  return counts;
}

/** Daily cron step: only when automatic sync is switched on. */
async function cronSync() {
  const cost = await getCostConfig();
  if (!cost.auto) return 'off';
  return syncAll({ maxMs: 15000 });
}

/**
 * Diagnostic for the Prices page: what PIQ returns for one site and what the
 * sync would make of it. Never changes a price.
 */
async function preview(propertyId) {
  const cfg = await propertyiq.getConfig();
  if (!cfg) return { ok: false, message: 'PropertyIQ is not set up (Settings → PropertyIQ).' };
  const cost = await getCostConfig();
  const site = await q1(`${SITE_SQL} AND p.id = $1`, [propertyId]);
  if (!site) return { ok: false, message: 'That site has no active contract.' };
  try {
    const buildings = site.piq_building_id ? [] : await allBuildings(cfg);
    const building = await buildingFor(site, buildings);
    if (!building) return { ok: false, site, message: 'No PIQ building matches this site’s address. Enter its PIQ building ID.' };
    const to = businessToday();
    const from = monthsAgo(to, cost.months);
    const { records, path } = await fetchTransactions(cfg, cost, building.id, from, to);
    const supplierNames = await loadSupplierNames(cfg);
    const txns = gardeningTransactions(records, { keywords: cost.keywords, from, supplierNames });
    const result = perVisitPrice(txns, {
      mode: cost.mode, visitsByMonth: cost.mode === 'month' ? await visitsByMonth(site.property_id, from) : {},
    });
    return {
      ok: true, site, buildingId: building.id, path, from, to, cost,
      recordCount: records.length, sample: records.slice(0, 3).map((r) => JSON.stringify(r, null, 1).slice(0, 1500)),
      txns: txns.slice(0, 10), result,
    };
  } catch (e) {
    return { ok: false, site, message: e.message };
  }
}

module.exports = {
  SETTING_KEYS, DEFAULTS, getCostConfig, syncAll, syncSite, cronSync, preview,
  // pure helpers, unit-tested
  toAmount, pickAmount, pickDate, recordText, recordsOf, gardeningTransactions, perVisitPrice, monthsAgo,
  supplierIdOf, supplierNameMap,
};
