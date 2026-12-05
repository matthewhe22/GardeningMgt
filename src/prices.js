/**
 * The site's price per visit (jobs.gardening_fee): what each approved job at
 * that site is invoiced. It can come from two places:
 *   • 'piq'    — worked out from the site's PropertyIQ transaction history
 *                (src/piqCosts.js), refreshed by the sync;
 *   • 'manual' — typed in by an admin, or by one of the site's OC managers.
 * A manual price is kept as it is: the sync still records the latest PIQ
 * figure next to it (jobs.piq_fee) so it can be compared and adopted with one
 * click, but never overwrites it. Every change is kept in job_fee_history.
 */
const { q1, withTransaction } = require('./db');
const { logActivity } = require('./activity');

/** A price typed into a form: a non-negative amount (2 dp), '' = no price, or undefined when invalid. */
function parsePrice(raw) {
  const s = String(raw == null ? '' : raw).replace(/[$,\s]/g, '');
  if (s === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return undefined;
  const n = Number(s);
  return n > 100000 ? undefined : Math.round(n * 100) / 100;
}

const same = (a, b) => (a == null ? null : Number(a)) === (b == null ? null : Number(b));

/**
 * Set a contract's price per visit. `source` is 'manual' or 'piq'. Returns
 * true when the price (or its source) changed. The row is locked so two people
 * saving at once can't interleave their history entries.
 */
async function setPrice(jobId, price, { source, userId = null, note = null } = {}) {
  if (!['manual', 'piq'].includes(source)) throw new Error(`bad price source ${source}`);
  return withTransaction(async (tx) => {
    const job = await tx.q1(`SELECT j.id, j.gardening_fee, j.fee_source, p.name AS property_name
      FROM jobs j JOIN properties p ON p.id = j.property_id WHERE j.id = $1 FOR UPDATE OF j`, [jobId]);
    if (!job) return false;
    if (same(job.gardening_fee, price) && job.fee_source === source) return false;
    await tx.q(`UPDATE jobs SET gardening_fee = $1, fee_source = $2, fee_updated_at = now(), fee_updated_by = $3
      WHERE id = $4`, [price, source, userId, jobId]);
    await tx.q(`INSERT INTO job_fee_history (job_id, old_fee, new_fee, source, user_id, note)
      VALUES ($1, $2, $3, $4, $5, $6)`, [jobId, job.gardening_fee, price, source, userId, note]);
    const fmt = (v) => (v == null ? 'none' : `$${Number(v).toFixed(2)}`);
    await logActivity(userId, 'job.price', 'job', jobId,
      `Price per visit for ${job.property_name}: ${fmt(job.gardening_fee)} → ${fmt(price)} (${source === 'piq' ? 'from PropertyIQ' : 'set by hand'})${note ? ` — ${note}` : ''}`);
    return true;
  });
}

/** The site's active contract, if any (one per site, see uq_jobs_property_active). */
function activeJobForProperty(propertyId) {
  return q1('SELECT * FROM jobs WHERE property_id = $1 AND active ORDER BY id DESC LIMIT 1', [propertyId]);
}

module.exports = { parsePrice, setPrice, activeJobForProperty };
