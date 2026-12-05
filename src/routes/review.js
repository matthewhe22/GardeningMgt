/**
 * Job report review for OC managers.
 *
 * An OC manager only ever sees the sites assigned to them on the Properties
 * page (property_managers — a site may have several OC managers, and any of
 * them can approve): the completed jobs awaiting their approval,
 * the ones they've approved (with the invoice that approval generated), and
 * each job's full report. Approving / withdrawing goes through the shared
 * POST /visits/:id/approve|unapprove routes, which re-check the site.
 *
 * Admins can use these pages too, across every site.
 */
const express = require('express');
const { q, q1 } = require('../db');
const { requireRole, canApproveSite, isManager } = require('../auth');
const { asyncHandler } = require('../asyncHandler');
const { loadChecks, isResolved } = require('../scope');

const router = express.Router();
router.use(requireRole('manager'));

// Restrict a query to the signed-in manager's sites (admins see all).
function siteScope(user, args) {
  if (!isManager(user)) return '';
  args.push(user.id);
  return `AND EXISTS (SELECT 1 FROM property_managers pm WHERE pm.property_id = p.id AND pm.user_id = $${args.length})`;
}

const JOB_COLUMNS = `
  v.id, v.scheduled_date, v.status, v.finished_at, v.duration_minutes, v.approved_at,
  p.name AS property_name, p.address, g.name AS gardener_name, ap.name AS approved_by_name,
  (SELECT COUNT(*)::int FROM photos ph WHERE ph.visit_id = v.id) AS photo_count,
  (SELECT COUNT(*)::int FROM visit_scope_checks c WHERE c.visit_id = v.id) AS check_count,
  (SELECT COUNT(*)::int FROM visit_scope_checks c WHERE c.visit_id = v.id AND c.done) AS done_count,
  inv.id AS invoice_id, inv.number AS invoice_number, inv.status AS invoice_status,
  (SELECT j.gardening_fee FROM jobs j WHERE j.id = COALESCE(v.job_id, (SELECT aj.id FROM jobs aj WHERE aj.property_id = v.property_id AND aj.active ORDER BY aj.id DESC LIMIT 1))) AS price_per_visit`;
const JOB_JOINS = `
  FROM visits v
  JOIN properties p ON p.id = v.property_id
  LEFT JOIN users g ON g.id = v.gardener_id
  LEFT JOIN users ap ON ap.id = v.approved_by
  LEFT JOIN LATERAL (
    SELECT id, number, status FROM invoices i WHERE i.visit_id = v.id
    ORDER BY (i.status = 'void'), i.id DESC LIMIT 1) inv ON true`;

router.get('/', asyncHandler(async (req, res) => {
  const awaitingArgs = [];
  const awaitingScope = siteScope(req.user, awaitingArgs);
  const approvedArgs = [];
  const approvedScope = siteScope(req.user, approvedArgs);
  const sitesArgs = [];
  const sitesScope = siteScope(req.user, sitesArgs);
  const [awaiting, approved, sites] = await Promise.all([
    q(`SELECT ${JOB_COLUMNS} ${JOB_JOINS}
       WHERE v.status = 'completed' ${awaitingScope}
       ORDER BY v.finished_at ASC NULLS LAST, v.id`, awaitingArgs),
    q(`SELECT ${JOB_COLUMNS} ${JOB_JOINS}
       WHERE v.status = 'approved' ${approvedScope}
       ORDER BY v.approved_at DESC NULLS LAST LIMIT 30`, approvedArgs),
    q(`SELECT p.id, p.name, p.address,
         (SELECT COUNT(*)::int FROM visits v WHERE v.property_id = p.id AND v.status = 'completed') AS awaiting,
         (SELECT j.gardening_fee FROM jobs j WHERE j.property_id = p.id AND j.active ORDER BY j.id DESC LIMIT 1) AS price
       FROM properties p
       WHERE ${isManager(req.user) ? '' : 'EXISTS (SELECT 1 FROM property_managers pm WHERE pm.property_id = p.id) AND '}true ${sitesScope}
       ORDER BY p.name`, sitesArgs),
  ]);
  res.render('review/index', { title: 'Job reports to review', awaiting, approved, sites });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const args = [Number(req.params.id) || 0];
  const job = await q1(`SELECT ${JOB_COLUMNS},
      ARRAY(SELECT pm.user_id FROM property_managers pm WHERE pm.property_id = p.id) AS manager_ids,
      ARRAY(SELECT m.name FROM property_managers pm JOIN users m ON m.id = pm.user_id AND m.active
            WHERE pm.property_id = p.id ORDER BY m.name) AS manager_names
    ${JOB_JOINS} WHERE v.id = $1`, args);
  // 404 (not 403) for another manager's site, so job ids don't leak.
  if (!job || !canApproveSite(req.user, job.manager_ids)) {
    return res.status(404).render('error', { title: 'Not found', message: 'Job report not found.' });
  }
  // Shown inline rather than framing /visits/:id/report: every page is sent
  // with frame-ancestors 'none' (anti-clickjacking), and that stays.
  const [checks, photos, comments] = await Promise.all([
    loadChecks(job.id),
    q(`SELECT filename, caption, original_name, created_at FROM photos
       WHERE visit_id = $1 AND scope_check_id IS NULL AND visit_comment_id IS NULL ORDER BY created_at`, [job.id]),
    q(`SELECT c.body, c.created_at, u.name AS author_name,
         COALESCE((SELECT array_agg(ph.filename ORDER BY ph.created_at) FROM photos ph WHERE ph.visit_comment_id = c.id), '{}') AS photos
       FROM visit_comments c LEFT JOIN users u ON u.id = c.user_id
       WHERE c.visit_id = $1 ORDER BY c.created_at`, [job.id]),
  ]);
  const unresolved = checks.filter((c) => !isResolved(c)).length;
  res.render('review/show', {
    title: `Review — ${job.property_name} ${job.scheduled_date}`,
    job, checks, unresolved, photos, comments,
    ready: unresolved === 0 && job.photo_count > 0,
    flash: req.query.error || null, approvedNow: req.query.approved === '1',
    withdrawn: req.query.withdrawn === '1', invoicedNow: ['1', 'unsent'].includes(req.query.invoiced) ? req.query.invoiced : null,
  });
}));

module.exports = router;
