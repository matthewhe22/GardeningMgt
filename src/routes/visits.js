const express = require('express');
const { q, q1, pool, withTransaction } = require('../db');
const { requireRole, isStaff, isManager, canApproveSite } = require('../auth');
const { logActivity } = require('../activity');
const { upload, savePhoto, insertPhotoRow, newFilename, sniffOk, MAX_BYTES, MIME_EXT } = require('../upload');
const storage = require('../storage');
const uploadTicket = require('../uploadTicket');
const { nextOccurrenceAfter, isValidDate, isValidTimeWindow } = require('../recurrence');
const { loadReportData, renderReportHtml, renderReportPdf, archiveToOneDrive } = require('../report');
const { asyncHandler } = require('../asyncHandler');
const { assertCsrf } = require('../csrf');
const { syncChecks, loadChecks, isResolved, needsPhoto, LOCKED } = require('../scope');
const { checkCapture, reasonText, MAX_AGE_HOURS, normalizeMime, isHeic, HEIC_MESSAGE } = require('../photoCapture');
const { emailJobReport, baseUrlFrom } = require('../jobReport');
const { optimizeRouteRoad } = require('../routeOptimizer');
const { runInBackground } = require('../background');
const { autoInvoiceAndEmail, voidInvoice } = require('../invoicing');
const { sendMail } = require('../email');
const propertyiq = require('../propertyiq');
const { today, toDate } = require('../time');
const { pageParam, paginate } = require('../pagination');

const router = express.Router();

const VISIT_STATUSES = ['scheduled', 'in_progress', 'completed', 'approved', 'skipped', 'cancelled'];

// A running timer past this long is much more likely a gardener who forgot to
// tap "Complete job" than a genuinely long visit — nudge them, but only ever
// as a passive UI hint (see the note on the /:id GET handler below).
const LONG_RUNNING_MS = 4 * 60 * 60 * 1000; // 4 hours

function getVisit(id) {
  return q1(`
    SELECT v.*, p.name AS property_name, p.address, p.lat, p.lng, u.name AS gardener_name,
           ap.name AS approved_by_name,
           (SELECT j.gardening_fee FROM jobs j WHERE j.id = COALESCE(v.job_id, (SELECT aj.id FROM jobs aj WHERE aj.property_id = v.property_id AND aj.active ORDER BY aj.id DESC LIMIT 1))) AS price_per_visit,
           -- the site's OC managers (any of them may approve)
           ARRAY(SELECT pm.user_id FROM property_managers pm WHERE pm.property_id = p.id ORDER BY pm.user_id) AS manager_ids,
           (SELECT string_agg(m.name, ', ' ORDER BY m.name) FROM property_managers pm
              JOIN users m ON m.id = pm.user_id AND m.active WHERE pm.property_id = p.id) AS manager_names
    FROM visits v
    JOIN properties p ON p.id = v.property_id
    LEFT JOIN users u ON u.id = v.gardener_id
    LEFT JOIN users ap ON ap.id = v.approved_by
    WHERE v.id = $1`, [Number(id) || 0]);
}

// Gardeners and staff only — an OC manager never uses the working visit
// routes (timer, scope ticks, photos, comments); see the guard below.
function canSeeVisit(user, visit) {
  return isStaff(user) || visit.gardener_id === user.id;
}

// OC managers only review their own sites' jobs, through /review. On this
// router they may only open a job (redirected to its review page), view its
// report, and approve / withdraw approval — each re-checked per site below.
const MANAGER_ALLOWED = [
  ['GET', /^\/$/],
  ['GET', /^\/\d+\/?$/],
  ['GET', /^\/\d+\/report\/?$/],
  ['POST', /^\/\d+\/(approve|unapprove|invoice)\/?$/],
];
router.use((req, res, next) => {
  if (!isManager(req.user)) return next();
  if (MANAGER_ALLOWED.some(([m, re]) => m === req.method && re.test(req.path))) return next();
  res.status(403).render('error', { title: 'Forbidden', message: 'You do not have permission to do that.' });
});

// List (staff see all; gardeners see their own). Three quick scopes:
//   • upcoming (default): today onward, nearest first
//   • today (upto=<today>): on or before today — includes delayed/overdue
//   • all: full history + future
// plus an exact-day picker. All views are ordered nearest → future.
router.get('/', asyncHandler(async (req, res) => {
  if (isManager(req.user)) return res.redirect('/review');
  const staff = isStaff(req.user);
  const todayStr = today();
  const date = isValidDate(req.query.date) ? req.query.date : '';     // exact day (date picker)
  const upto = isValidDate(req.query.upto) ? req.query.upto : '';     // on/before this day (Today + overdue)
  const showAll = req.query.all === '1'; // entire history + future
  // Drill-down filters (used by the Reports "visits by status" links): an
  // exact status and/or a from–to date window.
  const status = VISIT_STATUSES.includes(req.query.status) ? req.query.status : '';
  const from = isValidDate(req.query.from) ? req.query.from : '';
  const to = isValidDate(req.query.to) ? req.query.to : '';
  const gardenerId = staff ? (/^\d{1,9}$/.test(String(req.query.gardener_id || '')) ? String(req.query.gardener_id) : '') : String(req.user.id);
  const search = (req.query.search || '').trim();
  const where = [];
  const args = [];
  if (gardenerId) { args.push(Number(gardenerId)); where.push(`v.gardener_id = $${args.length}`); }
  if (status) { args.push(status); where.push(`v.status = $${args.length}`); }
  if (search) { args.push(`%${search}%`); where.push(`(p.name ILIKE $${args.length} OR p.address ILIKE $${args.length})`); }
  if (from || to) {
    // A from–to window takes precedence over the quick scopes.
    if (from) { args.push(from); where.push(`v.scheduled_date >= $${args.length}`); }
    if (to) { args.push(to); where.push(`v.scheduled_date <= $${args.length}`); }
  } else if (date) {
    args.push(date); where.push(`v.scheduled_date = $${args.length}`);
  } else if (upto) {
    args.push(upto); where.push(`v.scheduled_date <= $${args.length}`);
  } else if (!showAll && !status) {
    // Default view: today onwards. A status filter (e.g. the "Awaiting review"
    // queue) shows every matching visit, whatever its date — the review
    // backlog is mostly jobs from earlier days.
    args.push(todayStr); where.push(`v.scheduled_date >= $${args.length}`);
  }
  const page = pageParam(req);
  const baseWhere = where.length ? 'WHERE ' + where.join(' AND ') : '';
  // Paginate by DAY, not by row: the list groups visits by scheduled_date for
  // display (route order within a day, per-day reorder/optimize controls), so
  // slicing by a fixed row count could split one gardener's day across two
  // pages — silently wrong stop counts and reorder buttons on both halves.
  // Fetching a page of distinct dates first, then every visit on those dates,
  // guarantees a page always contains whole days.
  const DAYS_PER_PAGE = 20;
  const dateSql = `
    SELECT DISTINCT v.scheduled_date
    FROM visits v
    JOIN properties p ON p.id = v.property_id
    LEFT JOIN users u ON u.id = v.gardener_id
    ${baseWhere}
    ORDER BY v.scheduled_date ASC`;
  const totalVisitsSql = `
    SELECT COUNT(*)::int AS c
    FROM visits v
    JOIN properties p ON p.id = v.property_id
    LEFT JOIN users u ON u.id = v.gardener_id
    ${baseWhere}`;
  // The date page, the visit-count summary, and the filter dropdowns are all
  // independent, so fetch them in parallel to cut page latency.
  const [datesPage, totalVisitsRow, gardeners, properties] = await Promise.all([
    paginate(q, dateSql, args, page, DAYS_PER_PAGE),
    q(totalVisitsSql, args),
    q("SELECT id, name FROM users WHERE role = 'gardener' AND active"),
    q('SELECT id, name FROM properties ORDER BY name'),
  ]);
  const dates = datesPage.rows.map((r) => r.scheduled_date);
  const dateArgs = [...args, dates];
  const dateCond = `v.scheduled_date = ANY($${dateArgs.length})`;
  const visits = dates.length ? await q(`
    SELECT v.*, p.name AS property_name, p.address, p.lat, p.lng, u.name AS gardener_name
    FROM visits v
    JOIN properties p ON p.id = v.property_id
    LEFT JOIN users u ON u.id = v.gardener_id
    ${where.length ? `${baseWhere} AND ${dateCond}` : `WHERE ${dateCond}`}
    ORDER BY v.scheduled_date ASC, COALESCE(v.route_order, 999), v.id`, dateArgs) : [];
  const totalVisits = totalVisitsRow[0].c;
  const { total: totalDays, totalPages } = datesPage;
  // Group consecutive visits by day so the list reads as a per-day route in
  // visiting sequence (route_order). Reordering / optimizing is offered per day
  // only when the list is scoped to a single gardener (one route to order).
  const groups = [];
  for (const v of visits) {
    let g = groups[groups.length - 1];
    if (!g || g.date !== v.scheduled_date) { g = { date: v.scheduled_date, items: [] }; groups.push(g); }
    g.items.push(v);
  }
  // Reordering only makes sense for a single gardener's plain day view, not a
  // status / date-range drill-down that can span many days.
  const filtered = !!(status || from || to);
  // Badge for the "Awaiting review & approval" shortcut.
  const { awaiting } = staff
    ? await q1("SELECT COUNT(*)::int AS awaiting FROM visits WHERE status = 'completed'")
    : { awaiting: 0 };
  res.render('visits/index', {
    awaiting,
    title: 'Visits / Jobs', visits, groups, gardeners, properties, staff,
    date, upto, showAll, status, from, to, search, gardenerId, today: todayStr,
    canReorder: !!gardenerId && !filtered, page, totalPages,
    total: totalDays, totalLabel: totalDays === 1 ? 'day' : 'days', totalVisits,
    flash: req.query.error || null, approvedId: Number(req.query.approved) || null,
    bulkSkipped: Number(req.query.n) || null,
  });
}));

// --- Per-day route ordering, available right on the Jobs page ---------------
// Scoped to one gardener + one day (a single route). Staff can order any
// gardener's day; a gardener can order their own.

function loadDayOrder(gardenerId, date) {
  return q(`
    SELECT v.id, v.status, v.route_order, p.lat, p.lng
    FROM visits v JOIN properties p ON p.id = v.property_id
    WHERE v.gardener_id = $1 AND v.scheduled_date = $2 AND v.status <> 'cancelled'
    ORDER BY COALESCE(v.route_order, 999), v.id`, [gardenerId, date]);
}

async function applyRouteOrder(orderedIds, startAt = 1) {
  await withTransaction(async (tx) => {
    for (let i = 0; i < orderedIds.length; i++) {
      await tx.q('UPDATE visits SET route_order = $1 WHERE id = $2', [startAt + i, orderedIds[i]]);
    }
  });
}

// Stops already in progress or completed (or otherwise no longer plain
// "scheduled") reflect real-world order and shouldn't be reshuffled by a
// later re-optimize (e.g. re-running this after lunch) — only the
// still-scheduled remainder of the day is up for reordering. Pinned stops
// keep their existing route_order; the reorderable ones are numbered to
// continue on right after them.
function splitDayForReorder(day) {
  const pinned = day.filter((v) => v.status !== 'scheduled');
  const reorderable = day.filter((v) => v.status === 'scheduled');
  const startAt = pinned.reduce((m, v) => (v.route_order != null ? Math.max(m, v.route_order) : m), 0) + 1;
  return { pinned, reorderable, startAt };
}

function backToList(date, gardenerId) {
  const qs = new URLSearchParams();
  if (date) qs.set('date', date);
  if (gardenerId) qs.set('gardener_id', String(gardenerId));
  return `/visits${qs.toString() ? '?' + qs.toString() : ''}`;
}

// Optimize one gardener's day with the routing function (nearest-neighbour + 2-opt).
router.post('/optimize', asyncHandler(async (req, res) => {
  const date = req.body.date;
  const gardenerId = isStaff(req.user) ? Number(req.body.gardener_id) : req.user.id;
  if (!gardenerId || !isValidDate(date)) return res.redirect('/visits');
  const day = await loadDayOrder(gardenerId, date);
  const { pinned, reorderable, startAt } = splitDayForReorder(day);
  if (reorderable.length) {
    const { orderedIds, lengthKm, mode } = await optimizeRouteRoad(reorderable.map((v) => ({ id: v.id, lat: v.lat, lng: v.lng })));
    await applyRouteOrder(orderedIds, startAt);
    await logActivity(req.user.id, 'route.optimize', 'visit', null,
      `Optimized route (${mode === 'road' ? 'road distance' : 'straight-line'}) for gardener #${gardenerId} on ${date}: ` +
      `${orderedIds.length} stops, ~${lengthKm.toFixed(1)} km` +
      (pinned.length ? ` (${pinned.length} already in-progress/completed stop(s) left in place)` : ''));
  }
  res.redirect(backToList(date, gardenerId));
}));

// Bulk reassign / reschedule from the Jobs list: a lightweight alternative to
// editing each visit's detail page one at a time — e.g. a gardener calls in
// sick and today's remaining visits all need a new gardener in one action.
// Not a calendar view; just applies one of two actions to a checked set of
// visit ids and logs a single summarizing activity entry (not one per visit).
router.post('/bulk', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const ids = [].concat(req.body.visit_ids || []).map(Number).filter(Number.isInteger);
  if (!ids.length) return res.redirect('/visits?error=invalid');

  if (req.body.bulk_action === 'reassign') {
    // Same active-gardener check as the single-visit create/update routes above.
    let gardener = null;
    if (req.body.gardener_id) {
      const g = await q1("SELECT id, name FROM users WHERE id = $1 AND role = 'gardener' AND active", [Number(req.body.gardener_id)]);
      if (!g) return res.redirect('/visits?error=gardener');
      gardener = g;
    }
    // Only visits not yet worked: completed/approved work keeps who did it.
    // A stop number belongs to a gardener's day: it doesn't carry over to someone else's.
    const updated = await q(`UPDATE visits SET gardener_id = $1,
        route_order = CASE WHEN gardener_id IS DISTINCT FROM $1 THEN NULL ELSE route_order END,
        reminder_sent_at = CASE WHEN gardener_id IS DISTINCT FROM $1 THEN NULL ELSE reminder_sent_at END
      WHERE id = ANY($2::int[]) AND status = 'scheduled' RETURNING id`,
      [gardener ? gardener.id : null, ids]);
    await logActivity(req.user.id, 'visit.bulk_reassign', 'visit', null,
      `Reassigned ${updated.length} visit(s) to ${gardener ? gardener.name : 'Unassigned'}`);
    if (updated.length < ids.length) return res.redirect(`/visits?error=bulkskipped&n=${ids.length - updated.length}`);
  } else if (req.body.bulk_action === 'reschedule') {
    const date = req.body.scheduled_date;
    if (!isValidDate(date)) return res.redirect('/visits?error=invalid');
    let updated;
    try {
      updated = await withTransaction((tx) => tx.q(`UPDATE visits SET scheduled_date = $1, route_order = NULL, reminder_sent_at = NULL
        WHERE id = ANY($2::int[]) AND status = 'scheduled' RETURNING id`, [date, ids]));
    } catch (e) {
      // Two visits of one contract can't be booked on the same day.
      if (e.code === '23505') return res.redirect('/visits?error=dateclash');
      throw e;
    }
    await logActivity(req.user.id, 'visit.bulk_reschedule', 'visit', null,
      `Moved ${updated.length} visit(s) to ${date}`);
    if (updated.length < ids.length) return res.redirect(`/visits?error=bulkskipped&n=${ids.length - updated.length}`);
  } else {
    return res.redirect('/visits?error=invalid');
  }
  res.redirect('/visits');
}));

// Manually nudge a visit up/down within its day's visiting sequence.
router.post('/:id/move', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit) || !visit.gardener_id) return res.redirect('/visits');
  const day = await loadDayOrder(visit.gardener_id, visit.scheduled_date);
  const ids = day.map((d) => d.id);
  const idx = ids.indexOf(visit.id);
  const swap = idx + (req.body.dir === 'up' ? -1 : 1);
  if (idx >= 0 && swap >= 0 && swap < ids.length) {
    [ids[idx], ids[swap]] = [ids[swap], ids[idx]];
    await applyRouteOrder(ids);
    await logActivity(req.user.id, 'route.reorder', 'visit', visit.id,
      `Moved visit #${visit.id} ${req.body.dir === 'up' ? 'earlier' : 'later'} in the ${visit.scheduled_date} route`);
  }
  res.redirect(backToList(visit.scheduled_date, visit.gardener_id) + `#v${visit.id}`);
}));

// Create (staff only)
router.post('/', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const { property_id, gardener_id, scheduled_date, time_window, notes } = req.body;
  if (!Number(property_id) || !isValidDate(scheduled_date) ||
    (time_window && !isValidTimeWindow(time_window))) {
    return res.redirect('/visits?error=invalid');
  }
  // The assigned user must actually be an active gardener, not just any
  // existing user id — mirrors the same check on jobs.js's default-gardener
  // assignment (routes/jobs.js, "role = 'gardener'").
  let gardener = null;
  if (gardener_id) {
    const g = await q1("SELECT id FROM users WHERE id = $1 AND role = 'gardener' AND active", [Number(gardener_id)]);
    if (!g) return res.redirect('/visits?error=gardener');
    gardener = g.id;
  }
  const { id } = await q1(`
    INSERT INTO visits (property_id, gardener_id, scheduled_date, time_window, notes, created_by)
    VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [Number(property_id), gardener, scheduled_date, time_window || null, notes || null, req.user.id]);
  await logActivity(req.user.id, 'visit.create', 'visit', id, `Scheduled visit #${id} for ${scheduled_date}`);
  res.redirect(`/visits/${id}`);
}));

/**
 * Minutes worked when a job is completed now. A job that was reopened keeps
 * the minutes already recorded and adds only the time since it resumed.
 */
const WORKED_MINUTES_SQL = `GREATEST(0, CASE WHEN resumed_at IS NOT NULL
    THEN COALESCE(duration_minutes, 0) + ROUND(EXTRACT(EPOCH FROM (now() - resumed_at)) / 60)
    ELSE ROUND(EXTRACT(EPOCH FROM (now() - started_at)) / 60) END)::int`;

/** Photos that count as job evidence (comment attachments don't). */
const EVIDENCE_PHOTOS_SQL = 'SELECT COUNT(*)::int AS pc FROM photos WHERE visit_id = $1 AND visit_comment_id IS NULL';

/**
 * What still stops this job being completed, in words (empty when complete):
 * the same rules the gardener's "Complete job" button enforces.
 */
async function completionGaps(visit) {
  await syncChecks(visit);
  const [checks, { pc }, taskGaps] = await Promise.all([
    loadChecks(visit.id), q1(EVIDENCE_PHOTOS_SQL, [visit.id]), tasksMissingPhotos(visit.id)]);
  const gaps = [];
  if (!pc) gaps.push('no photos');
  const unresolved = checks.filter((c) => !isResolved(c)).length;
  if (unresolved) gaps.push(`${unresolved} checklist item(s) not ticked or explained`);
  const noPhoto = checks.filter(needsPhoto).length;
  if (noPhoto) gaps.push(`${noPhoto} checklist item(s) without a photo`);
  if (taskGaps.length) gaps.push(`${taskGaps.length} task(s) without a photo`);
  return gaps;
}

/**
 * Everything that follows a job being completed, whoever completed it:
 * notify staff, book the next occurrence, archive, invoice, email the report.
 */
async function afterCompletion(req, visit, minutes) {
  const [checks, { pc }, { dc, tc }] = await Promise.all([
    loadChecks(visit.id),
    q1(EVIDENCE_PHOTOS_SQL, [visit.id]),
    q1("SELECT COUNT(*) FILTER (WHERE status = 'done')::int AS dc, COUNT(*)::int AS tc FROM tasks WHERE visit_id = $1",
      [visit.id]),
  ]);
  const doneScopes = checks.filter((c) => c.done).length;
  const summary = `Visit #${visit.id} completed by ${req.user.name} at ${visit.property_name}: ` +
    `${minutes == null ? 'no time recorded' : `${minutes} min`}, ` +
    (checks.length ? `scope ${doneScopes}/${checks.length} done, ` : '') +
    `tasks ${dc}/${tc} done, ${pc} photo(s). Ready for review.`;
  await Promise.all([
    pool.query(`
      INSERT INTO notifications (user_id, visit_id, type, message)
      SELECT id, $1, 'job_summary', $2 FROM users
      WHERE active AND (role IN ('admin','supervisor') OR (role = 'manager' AND id = ANY($3::int[])))`,
      [visit.id, summary, visit.manager_ids || []]),
    advanceRecurringJob(visit, req.user.id, true),
  ]);
  // Archive and report email run after the response (best-effort) so
  // completing a job returns immediately. No invoice yet: it's generated when
  // one of the site's OC managers (or an admin) approves the report.
  runInBackground(() => archiveToOneDrive(visit.id), `onedrive archive #${visit.id}`);
  // Email the job report (scope items + photos) to the admins and this site's OC managers.
  const baseUrl = baseUrlFrom(req);
  runInBackground(() => emailJobReport(visit.id, baseUrl), `report email #${visit.id}`);
}

/**
 * Taking a completed visit to skipped/cancelled: refused when its invoice was
 * already sent or paid (void that first); a draft invoice is voided.
 * Returns an ?error= code, or null when it may proceed.
 */
async function checkCancelInvoice(visit) {
  const inv = await q1("SELECT id, status FROM invoices WHERE visit_id = $1 AND status <> 'void' ORDER BY id DESC LIMIT 1", [visit.id]);
  if (inv && inv.status !== 'draft') return 'invoiced';
  return null;
}
async function voidDraftInvoices(visit, actorId) {
  const voided = await q("UPDATE invoices SET status = 'void' WHERE visit_id = $1 AND status = 'draft' RETURNING id, number", [visit.id]);
  for (const inv of voided) {
    await logActivity(actorId, 'invoice.status', 'invoice', inv.id,
      `Invoice ${inv.number || '#' + inv.id} voided: visit #${visit.id} was cancelled/skipped`);
  }
}

/**
 * The job's ad-hoc tasks that still have no photo. Like scope items, each one
 * needs at least one before the job can be completed. Tasks added after the
 * job was completed (follow-ups for next time) don't count against it.
 */
function tasksMissingPhotos(visitId) {
  return q(`
    SELECT t.id, t.title FROM tasks t JOIN visits v ON v.id = t.visit_id
    WHERE t.visit_id = $1 AND t.created_at <= COALESCE(v.finished_at, now())
      AND NOT EXISTS (SELECT 1 FROM photos ph WHERE ph.task_id = t.id)
    ORDER BY t.id`, [visitId]);
}

// Detail: tasks, photos, comments, invoice, timer, GPS
router.get('/:id', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  // OC managers review on /review/:id (links in notifications and emails
  // point here); it 404s for any site that isn't theirs.
  if (isManager(req.user)) return res.redirect(`/review/${Number(req.params.id) || 0}`);
  if (!visit) return res.status(404).render('error', { title: 'Not found', message: 'Visit not found.' });
  if (!canSeeVisit(req.user, visit)) {
    return res.status(403).render('error', { title: 'Forbidden', message: 'Not your visit.' });
  }
  // All of these are independent of one another — fetch them concurrently so
  // the page costs one round-trip's worth of latency instead of eight.
  // Bring the scope-of-duties checklist in line with the job's scope first.
  await syncChecks(visit);
  const [tasks, photos, comments, commentPhotos, invoice, gardeners, gpsPoints, job, nextVisit, checks, totalPhotosRow, taskPhotos, tasksNoPhoto] = await Promise.all([
    q('SELECT t.*, u.name AS assignee_name FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id WHERE t.visit_id = $1 ORDER BY t.id', [visit.id]),
    q('SELECT ph.id, ph.filename, ph.caption, ph.original_name, ph.created_at, ph.taken_at, ph.taken_source, ph.uploaded_by, u.name AS uploader_name FROM photos ph LEFT JOIN users u ON u.id = ph.uploaded_by WHERE ph.visit_id = $1 AND ph.visit_comment_id IS NULL AND ph.scope_check_id IS NULL AND ph.task_id IS NULL ORDER BY ph.created_at DESC', [visit.id]),
    q('SELECT c.*, u.name AS author_name, u.role AS author_role FROM visit_comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.visit_id = $1 ORDER BY c.created_at', [visit.id]),
    q('SELECT ph.visit_comment_id, ph.filename, ph.created_at FROM photos ph WHERE ph.visit_id = $1 AND ph.visit_comment_id IS NOT NULL ORDER BY ph.created_at', [visit.id]),
    q1('SELECT * FROM invoices WHERE visit_id = $1 ORDER BY id DESC LIMIT 1', [visit.id]),
    q("SELECT id, name FROM users WHERE role = 'gardener' AND active"),
    q('SELECT * FROM gps_points WHERE visit_id = $1 ORDER BY recorded_at', [visit.id]),
    visit.job_id
      ? q1('SELECT j.*, u.name AS default_gardener_name FROM jobs j LEFT JOIN users u ON u.id = j.gardener_id WHERE j.id = $1', [visit.job_id])
      : Promise.resolve(null),
    // Forward-looking handoff for a just-completed job: the same gardener's
    // next still-scheduled stop that day, in route/time order. Only useful
    // once this visit is done, and only when it's actually assigned to someone.
    (visit.finished_at && visit.gardener_id)
      ? q1(`
        SELECT v.id, v.time_window, p.name AS property_name, p.address, p.lat, p.lng
        FROM visits v JOIN properties p ON p.id = v.property_id
        WHERE v.gardener_id = $1 AND v.scheduled_date = $2 AND v.status = 'scheduled' AND v.id <> $3
        ORDER BY COALESCE(v.route_order, 999), v.time_window, v.id
        LIMIT 1`, [visit.gardener_id, visit.scheduled_date, visit.id])
      : Promise.resolve(null),
    loadChecks(visit.id),
    q1('SELECT COUNT(*)::int AS c FROM photos WHERE visit_id = $1', [visit.id]),
    q(`SELECT ph.id, ph.filename, ph.task_id, ph.taken_at, ph.taken_source, ph.created_at, ph.uploaded_by FROM photos ph
       JOIN tasks t ON t.id = ph.task_id WHERE t.visit_id = $1 ORDER BY ph.created_at`, [visit.id]),
    tasksMissingPhotos(visit.id),
  ]);
  const totalPhotos = totalPhotosRow.c;
  const photosByTask = {};
  for (const ph of taskPhotos) (photosByTask[ph.task_id] ||= []).push(ph);
  const photosByComment = {};
  for (const ph of commentPhotos) (photosByComment[ph.visit_comment_id] ||= []).push(ph);
  // Passive nudge only (never auto-stops or blocks completion) — a forgotten
  // timer left running for hours would otherwise inflate hours-worked/payroll
  // unnoticed until someone reviews the report after the fact.
  const longRunning = !!(visit.started_at && !visit.finished_at &&
    (Date.now() - toDate(visit.started_at).getTime()) > LONG_RUNNING_MS);
  res.render('visits/show', {
    title: `Visit #${visit.id} — ${visit.property_name}`,
    visit, tasks, photos, comments, photosByComment, invoice, gardeners, gpsPoints, job, nextVisit,
    checks, totalPhotos, isResolved, needsPhoto, locked: LOCKED.includes(visit.status),
    isAdmin: req.user.role === 'admin',
    canApprove: canApproveSite(req.user, visit.manager_ids),
    openItem: Number(req.query.item) || null,
    staff: isStaff(req.user), flash: req.query.error || null, warning: req.query.warning || null,
    runningId: /^\d{1,9}$/.test(req.query.running || '') ? Number(req.query.running) : null,
    withdrawn: req.query.withdrawn === '1', invoicedNow: ['1', 'unsent'].includes(req.query.invoiced) ? req.query.invoiced : null,
    longRunning, photoMaxAgeHours: MAX_AGE_HOURS, photosByTask, tasksNoPhoto,
    photoDirect: storage.directUploads(),
  });
}));

// Update core fields (staff) — the "Manage job" form.
router.post('/:id/update', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit) return res.redirect('/visits');
  const { gardener_id, scheduled_date, time_window, notes, duration_minutes } = req.body;
  const requested = req.body.status;
  if (!VISIT_STATUSES.includes(requested) || !isValidDate(scheduled_date) ||
    (time_window && !isValidTimeWindow(time_window))) {
    return res.redirect(`/visits/${visit.id}?error=invalid`);
  }
  // Payment approval only goes through the admin "Approve" action. An
  // approved visit is locked: withdraw the approval first to change it.
  if (visit.status === 'approved' || requested === 'approved') return res.redirect(`/visits/${visit.id}?error=approval`);
  // The form always re-submits the status it was drawn with. Treat that as
  // "no change" (so editing the notes on a page opened before the gardener
  // completed the job can't put it back in progress), and refuse a deliberate
  // change made on a page that is out of date.
  const statusWas = VISIT_STATUSES.includes(req.body.status_was) ? req.body.status_was : visit.status;
  if (requested !== statusWas && statusWas !== visit.status) return res.redirect(`/visits/${visit.id}?error=stale`);
  const status = requested === statusWas ? visit.status : requested;
  // Same active-gardener check as the create route above / jobs.js — but the
  // visit's current gardener stays valid even if since disabled, so editing
  // another field doesn't silently unassign them.
  let gardener = null;
  if (gardener_id) {
    const g = Number(gardener_id) === visit.gardener_id
      ? { id: visit.gardener_id }
      : await q1("SELECT id FROM users WHERE id = $1 AND role = 'gardener' AND active", [Number(gardener_id)]);
    if (!g) return res.redirect(`/visits/${visit.id}?error=gardener`);
    gardener = g.id;
  }
  const completing = status === 'completed' && visit.status !== 'completed';
  const leavingCompleted = visit.status === 'completed' && status !== 'completed';
  // Staff completing a job here face the same rules as the gardener's
  // "Complete job" button, unless they explicitly override (which is logged).
  let overrideNote = '';
  if (completing) {
    const gaps = await completionGaps(visit);
    if (gaps.length && req.body.force_complete !== '1') return res.redirect(`/visits/${visit.id}?error=staffgaps`);
    if (gaps.length) overrideNote = ` — completed anyway, missing: ${gaps.join(', ')}`;
  }
  if (leavingCompleted && ['skipped', 'cancelled'].includes(status)) {
    const blocked = await checkCancelInvoice(visit);
    if (blocked) return res.redirect(`/visits/${visit.id}?error=${blocked}`);
  }
  // The form re-sends the recorded minutes; only a value the supervisor
  // actually changed overrides the minutes worked out from the timer.
  const typed = duration_minutes !== undefined && String(duration_minutes).trim() !== ''
    ? Math.max(0, Math.round(Number(duration_minutes)) || 0) : null;
  const minutes = typed !== null && typed !== visit.duration_minutes ? typed : null;
  let updated;
  try {
    // status = the status we read, so a change that raced this request (the
    // gardener completing, an approval) is never overwritten.
    updated = await q1(`
      UPDATE visits SET gardener_id = $1, scheduled_date = $2, time_window = $3, status = $4, notes = $5,
        route_order = CASE WHEN gardener_id IS DISTINCT FROM $1 OR scheduled_date IS DISTINCT FROM $2::date THEN NULL ELSE route_order END,
        -- the reminder went to the old gardener / for the old day: send a new one
        reminder_sent_at = CASE WHEN gardener_id IS DISTINCT FROM $1 OR scheduled_date IS DISTINCT FROM $2::date THEN NULL ELSE reminder_sent_at END,
        duration_minutes = CASE WHEN $6::int IS NOT NULL THEN $6::int
          WHEN $8 AND started_at IS NOT NULL THEN ${WORKED_MINUTES_SQL}
          ELSE duration_minutes END,
        finished_at = CASE WHEN $8 THEN now() WHEN $9 THEN NULL ELSE finished_at END,
        resumed_at = CASE WHEN $8 THEN NULL WHEN $9 AND $4 = 'in_progress' THEN now() ELSE resumed_at END
      WHERE id = $7 AND status = $10
      RETURNING id, duration_minutes`,
      [gardener, scheduled_date, time_window || null, status, notes || null, minutes, visit.id,
        completing, leavingCompleted, visit.status]);
  } catch (e) {
    if (e.code === '23505') return res.redirect(`/visits/${visit.id}?error=dateclash`);
    throw e;
  }
  if (!updated) return res.redirect(`/visits/${visit.id}?error=stale`);
  await logActivity(req.user.id, 'visit.update', 'visit', visit.id,
    `Updated visit #${visit.id} (status: ${visit.status} -> ${status})${overrideNote}`);
  if (leavingCompleted && ['skipped', 'cancelled'].includes(status)) await voidDraftInvoices(visit, req.user.id);
  if (completing) {
    await afterCompletion(req, visit, updated.duration_minutes);
  } else if (['skipped', 'cancelled'].includes(status) && status !== visit.status) {
    // Advance the recurring contract when this occurrence reaches a terminal state.
    await advanceRecurringJob(visit, req.user.id, false);
  }
  const busy = status === 'scheduled'
    ? await dayConflicts(gardener, scheduled_date, visit.id) : 0;
  res.redirect(`/visits/${visit.id}${busy ? '?warning=busy' : ''}`);
}));

// Staff-only correction of a completed visit's recorded worked time. A timer
// that's skipped entirely records 0 minutes; one left running unnoticed can
// run for hours; once a visit is completed neither can be fixed by anyone —
// and this feeds invoicing and the hours-worked report directly. Scoped to
// just duration_minutes (rather than reusing the broader "Manage job" form)
// so a supervisor can't accidentally change gardener/status/date while
// fixing hours, and so the audit trail below records the actual correction.
router.post('/:id/duration', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit) return res.redirect('/visits');
  if (visit.status === 'approved') return res.redirect(`/visits/${visit.id}?error=approval`);
  const minutes = Math.round(Number(req.body.duration_minutes));
  if (!Number.isFinite(minutes) || minutes < 0) return res.redirect(`/visits/${visit.id}?error=invalid`);
  const before = visit.duration_minutes;
  const upd = await q1(`UPDATE visits SET duration_minutes = $1 WHERE id = $2 AND status <> 'approved' RETURNING id`, [minutes, visit.id]);
  if (!upd) return res.redirect(`/visits/${visit.id}?error=approval`);
  await logActivity(req.user.id, 'visit.duration_correct', 'visit', visit.id,
    `Corrected worked time for visit #${visit.id}: ${before == null ? 'none recorded' : before + ' min'} -> ${minutes} min`);
  res.redirect(`/visits/${visit.id}`);
}));

// How many *other* scheduled visits a gardener already has on a day — used to
// warn (not block) about double-booking when reassigning or rescheduling.
async function dayConflicts(gardenerId, date, exceptVisitId) {
  if (!gardenerId || !date) return 0;
  const { c } = await q1(
    `SELECT COUNT(*)::int AS c FROM visits
     WHERE gardener_id = $1 AND scheduled_date = $2 AND status = 'scheduled' AND id <> $3`,
    [gardenerId, date, exceptVisitId]);
  return c;
}

// Reschedule: the assigned gardener (or staff) can set the date of a visit.
router.post('/:id/reschedule', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.redirect('/visits');
  if (LOCKED.includes(visit.status)) return res.redirect(`/visits/${visit.id}?error=${visit.status === 'approved' ? 'approval' : 'locked'}`);
  const date = req.body.scheduled_date;
  if (isValidDate(date) && !isStaff(req.user) && date < today()) {
    return res.redirect(`/visits/${visit.id}?error=invalid`);
  }
  let busy = 0;
  if (isValidDate(date)) {
    try {
      await q(`UPDATE visits SET scheduled_date = $1, route_order = NULL, reminder_sent_at = NULL WHERE id = $2 AND status NOT IN ('completed','approved')`, [date, visit.id]);
    } catch (e) {
      if (e.code === '23505') return res.redirect(`/visits/${visit.id}?error=dateclash`);
      throw e;
    }
    await logActivity(req.user.id, 'visit.reschedule', 'visit', visit.id,
      `Moved visit #${visit.id} from ${visit.scheduled_date} to ${date}`);
    busy = await dayConflicts(visit.gardener_id, date, visit.id);
  }
  res.redirect(`/visits/${visit.id}${busy ? '?warning=busy' : ''}`);
}));

// Status shortcut (gardeners: skip; staff: any). Advances the contract on a
// terminal status so a skipped/cancelled occurrence still schedules the next one.
router.post('/:id/status', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.redirect('/visits');
  const status = req.body.status;
  // Staff may set any status; a gardener may only skip their own visit
  // (cancelling/rescheduling contract work is a supervisor decision).
  const allowed = isStaff(req.user)
    ? ['scheduled', 'in_progress', 'skipped', 'cancelled']
    : ['skipped'];
  if (!allowed.includes(status)) {
    return res.redirect(`/visits/${visit.id}`);
  }
  if (LOCKED.includes(visit.status) && !isStaff(req.user)) return res.redirect(`/visits/${visit.id}`);
  if (visit.status === 'approved') return res.redirect(`/visits/${visit.id}?error=approval`);
  if (status === visit.status) return res.redirect(`/visits/${visit.id}`);
  const leavingCompleted = visit.status === 'completed';
  if (leavingCompleted && ['skipped', 'cancelled'].includes(status)) {
    const blocked = await checkCancelInvoice(visit);
    if (blocked) return res.redirect(`/visits/${visit.id}?error=${blocked}`);
  }
  // Taking a job out of "completed" reopens it properly: it can take photos
  // again, and re-completing adds only the new time to the minutes recorded.
  const changed = await q1(`
    UPDATE visits SET status = $1,
      finished_at = CASE WHEN $3 THEN NULL ELSE finished_at END,
      resumed_at = CASE WHEN $3 AND $1 = 'in_progress' THEN now() ELSE resumed_at END
    WHERE id = $2 AND status = $4 RETURNING id`, [status, visit.id, leavingCompleted, visit.status]);
  if (!changed) return res.redirect(`/visits/${visit.id}?error=stale`);
  await logActivity(req.user.id, 'visit.status', 'visit', visit.id, `Visit #${visit.id}: ${visit.status} -> ${status}`);
  if (leavingCompleted && ['skipped', 'cancelled'].includes(status)) await voidDraftInvoices(visit, req.user.id);
  if (['skipped', 'cancelled'].includes(status)) await advanceRecurringJob(visit, req.user.id, false);
  res.redirect(`/visits/${visit.id}`);
}));

async function recordGps(visitId, userId, body, kind) {
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
    await q('INSERT INTO gps_points (visit_id, user_id, lat, lng, kind) VALUES ($1, $2, $3, $4, $5)',
      [visitId, userId, lat, lng, kind]);
    return true;
  }
  return false;
}

// Job timer: start (captures the gardener's GPS position if provided)
router.post('/:id/timer/start', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.redirect('/visits');
  // An approved job is closed for payment — it can't be reopened by the timer.
  if (visit.status === 'approved') return res.redirect(`/visits/${visit.id}?error=approval`);
  // A submitted job waits for review: only staff can reopen it (keeping the
  // original start time, so the recorded duration isn't silently lost).
  if (visit.status === 'completed' && !isStaff(req.user)) return res.redirect(`/visits/${visit.id}?error=locked`);
  // Starting a future visit early would leave its date wrong and double-book
  // the next occurrence; the gardener moves it to today first.
  if (!isStaff(req.user) && visit.scheduled_date > today()) return res.redirect(`/visits/${visit.id}?error=future`);
  // A cancelled or skipped visit is a staff decision: a gardener can't bring it
  // back (completing it would invoice the client for work that was called off).
  if (!isStaff(req.user) && !['scheduled', 'in_progress'].includes(visit.status)) {
    return res.redirect(`/visits/${visit.id}?error=notactive`);
  }
  // One job at a time: a second one started while another is still running
  // would count the same hours twice (and the first is easy to forget).
  if (!isStaff(req.user) && visit.status !== 'in_progress') {
    // (Only one started in the last 12 hours: a job left running days ago is
    // for the office to clean up, and must not stop today's work.)
    const other = await q1(`SELECT id FROM visits WHERE gardener_id = $1 AND status = 'in_progress' AND id <> $2
        AND started_at > now() - interval '12 hours'
      ORDER BY started_at DESC LIMIT 1`, [req.user.id, visit.id]);
    if (other) return res.redirect(`/visits/${visit.id}?error=otherrunning&running=${other.id}`);
  }
  const reopening = visit.status === 'completed';
  // Same rule inside the UPDATE, so a status change racing this request can't slip through.
  const started = await q1(`
    UPDATE visits SET
      started_at = CASE WHEN started_at IS NOT NULL AND ($2 OR status = 'in_progress') THEN started_at ELSE now() END,
      resumed_at = CASE WHEN $2 THEN now() ELSE resumed_at END,
      finished_at = NULL, status = 'in_progress'
    WHERE id = $1 AND status <> 'approved' AND ($3 OR status IN ('scheduled', 'in_progress'))
    RETURNING id`, [visit.id, reopening, isStaff(req.user)]);
  if (!started) return res.redirect(`/visits/${visit.id}?error=${isStaff(req.user) ? 'approval' : 'notactive'}`);
  const gps = await recordGps(visit.id, req.user.id, req.body, 'start');
  await logActivity(req.user.id, 'visit.timer.start', 'visit', visit.id,
    `Started job timer on visit #${visit.id}${gps ? ' (GPS recorded)' : ''}`);
  // Open the first checklist item straight away, so the gardener can start
  // taking photos without hunting for it.
  const first = (await loadChecks(visit.id)).find((c) => !isResolved(c) || needsPhoto(c));
  res.redirect(`/visits/${visit.id}${first ? `?item=${first.id}` : ''}`);
}));

// GPS ping while working (called periodically by the mobile UI)
router.post('/:id/gps', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.status(403).json({ ok: false });
  if (visit.status !== 'in_progress') return res.status(409).json({ ok: false });
  await recordGps(visit.id, req.user.id, req.body, 'ping');
  res.json({ ok: true });
}));

// Job complete (timer stop): requires confirming all photos are uploaded AND
// at least one photo on file, then records completion date/time, notifies
// staff, advances the recurring contract and archives to OneDrive.
// Idempotent: an atomic status gate prevents a double-tap from re-running it.
router.post('/:id/timer/stop', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.redirect('/visits');
  if (!visit.started_at) return res.redirect(`/visits/${visit.id}`);
  if (req.body.confirm_photos !== 'on') {
    return res.redirect(`/visits/${visit.id}?error=confirm`);
  }
  // Enforce the photo requirement server-side (not just the honor checkbox).
  // Comment attachments don't count: they skip the camera and date checks.
  const { pc } = await q1(EVIDENCE_PHOTOS_SQL, [visit.id]);
  if (pc === 0) return res.redirect(`/visits/${visit.id}?error=photos`);
  // Every scope-of-duties item must be ticked, or explained with a comment.
  await syncChecks(visit);
  const checks = await loadChecks(visit.id);
  if (checks.some((c) => !isResolved(c))) return res.redirect(`/visits/${visit.id}?error=scope#scope`);
  // ...and every item needs its own evidence photo.
  const missing = checks.find(needsPhoto);
  if (missing) return res.redirect(`/visits/${visit.id}?error=scopephotos&item=${missing.id}`);
  // ...and so does every ad-hoc task on the job.
  if ((await tasksMissingPhotos(visit.id)).length) return res.redirect(`/visits/${visit.id}?error=taskphotos#tasks`);

  // Atomic gate: only the first request that flips status off 'completed' wins.
  const gate = await q1(`
    UPDATE visits SET finished_at = now(), duration_minutes = ${WORKED_MINUTES_SQL}, resumed_at = NULL,
      status = 'completed'
    WHERE id = $1 AND status = 'in_progress'
    RETURNING id, duration_minutes`, [visit.id]);
  if (!gate) return res.redirect(`/visits/${visit.id}`); // already completed — no double side effects
  await Promise.all([
    recordGps(visit.id, req.user.id, req.body, 'finish'),
    logActivity(req.user.id, 'visit.timer.stop', 'visit', visit.id,
      `Finished visit #${visit.id} in ${gate.duration_minutes} min`),
  ]);
  await afterCompletion(req, visit, gate.duration_minutes);
  res.redirect(`/visits/${visit.id}`);
}));

// Printable completion report for a job (also archived to OneDrive on completion).
// Also viewable by the site's OC manager, who reviews it.
router.get('/:id/report', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !(canSeeVisit(req.user, visit) || canApproveSite(req.user, visit.manager_ids))) {
    return res.status(404).render('error', { title: 'Not found', message: 'Report not found.' });
  }
  const data = await loadReportData(visit.id);
  const slug = String(visit.property_name || 'job')
    .replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'job';
  // ?download=1 returns a PDF file; otherwise the report opens as HTML in the tab.
  if (req.query.download === '1') {
    // Staff copy: each photo links to its full-size original in the app.
    const pdf = await renderReportPdf(data, { photoLinkBase: baseUrlFrom(req) });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition',
      `attachment; filename="completion-report-${slug}-${visit.scheduled_date}.pdf"`);
    return res.send(pdf);
  }
  res.type('html').send(await renderReportHtml(data));
}));

/**
 * Step 1 of sending a completed report to a site's owners: resolve the
 * PropertyIQ building for the site (by cached id, else by address match) and
 * show the supervisor exactly which building and owner emails were found, so
 * they can confirm it's the right building BEFORE anything is emailed. The
 * resolved building id is cached on the property; the confirmation itself
 * happens on the preview page (POST send-to-owners below).
 */
router.post('/:id/report/owners/preview', requireRole('supervisor'), asyncHandler(async (req, res) => {
  assertCsrf(req);
  const visit = await getVisit(req.params.id);
  if (!visit) return res.status(404).render('error', { title: 'Not found', message: 'Job not found.' });
  if (!visit.finished_at) return res.redirect(`/visits/${visit.id}?error=piqnotcomplete`);
  if (req.body.confirm_report !== 'on') return res.redirect(`/visits/${visit.id}?error=piqconfirm`);

  const property = await q1('SELECT id, address, piq_building_id FROM properties WHERE id = $1', [visit.property_id]);

  // External API (token + buildings + lots) — non-fatal per propertyiq.js's
  // contract: a failure gives a friendly redirect + log, never a raw 500.
  let result;
  try {
    result = await propertyiq.resolveOwnersForProperty(property);
  } catch (e) {
    console.error(`[propertyiq] owner lookup for visit #${visit.id} failed:`, e.message);
    await logActivity(req.user.id, 'report.send_owners', 'visit', visit.id,
      `PropertyIQ lookup failed for visit #${visit.id} (see server logs)`).catch(() => {});
    return res.redirect(`/visits/${visit.id}?error=piqerror`);
  }

  if (!result.configured) return res.redirect(`/visits/${visit.id}?error=piqnotconfigured`);
  if (!result.building) return res.redirect(`/visits/${visit.id}?error=piqnomatch`);

  const buildingId = String(result.building.id);
  if (buildingId !== property.piq_building_id) {
    await q('UPDATE properties SET piq_building_id = $1 WHERE id = $2', [buildingId, property.id]);
  }

  res.render('visits/owners-preview', {
    title: `Send report to owners — ${visit.property_name}`,
    visit,
    buildingId,
    buildingName: result.building.buildingName || '',
    buildingAddress: propertyiq.buildingAddress(result.building),
    emails: result.emails,
  });
}));

/**
 * Step 2: the supervisor has reviewed the matched building + owner list on the
 * preview page and confirmed it's correct. Re-fetch the owners for the
 * confirmed (cached) building and email the report PDF to each. The confirmed
 * building id from the preview form must still match the cached one, so a
 * concurrent address change can't silently redirect the send elsewhere.
 */
router.post('/:id/report/send-to-owners', requireRole('supervisor'), asyncHandler(async (req, res) => {
  assertCsrf(req);
  const visit = await getVisit(req.params.id);
  if (!visit) return res.status(404).render('error', { title: 'Not found', message: 'Job not found.' });
  if (!visit.finished_at) return res.redirect(`/visits/${visit.id}?error=piqnotcomplete`);
  if (req.body.confirm_send !== 'on') return res.redirect(`/visits/${visit.id}?error=piqconfirm`);

  const property = await q1('SELECT id, address, piq_building_id FROM properties WHERE id = $1', [visit.property_id]);
  const confirmedBuildingId = String(req.body.building_id || '');
  // The cached id was set at preview time; if it's gone or no longer matches
  // what the supervisor confirmed (e.g. the address was edited in between),
  // send nothing and make them review again.
  if (!property.piq_building_id || !confirmedBuildingId || property.piq_building_id !== confirmedBuildingId) {
    return res.redirect(`/visits/${visit.id}?error=piqstale`);
  }

  // Claim the send (a double tap or a resubmitted form must not email the
  // owners twice). A claim older than 10 minutes is a crashed send: retake it.
  const claimed = await q1(`UPDATE visits SET owners_report_sending_at = now()
    WHERE id = $1 AND (owners_report_sending_at IS NULL OR owners_report_sending_at < now() - interval '10 minutes')
    RETURNING id`, [visit.id]);
  if (!claimed) return res.redirect(`/visits/${visit.id}?error=piqbusy`);
  let target;
  try {
    target = await sendOwnersReport(req, visit, property);
  } finally {
    // Release the claim before answering, so a new tap straight after works.
    await q('UPDATE visits SET owners_report_sending_at = NULL WHERE id = $1', [visit.id]).catch(() => {});
  }
  res.redirect(target);
}));

async function sendOwnersReport(req, visit, property) {
  let emails;
  try {
    emails = await propertyiq.getOwnerEmailsForBuilding(property.piq_building_id);
  } catch (e) {
    console.error(`[propertyiq] owner fetch for visit #${visit.id} failed:`, e.message);
    await logActivity(req.user.id, 'report.send_owners', 'visit', visit.id,
      `PropertyIQ lookup failed for visit #${visit.id} (see server logs)`).catch(() => {});
    return `/visits/${visit.id}?error=piqerror`;
  }
  if (!emails.length) return `/visits/${visit.id}?error=piqnoemails`;

  const data = await loadReportData(visit.id);
  const pdf = await renderReportPdf(data);
  const slug = String(visit.property_name || 'job')
    .replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'job';
  const attachments = [{
    filename: `completion-report-${slug}-${visit.scheduled_date}.pdf`,
    content: pdf, contentType: 'application/pdf',
  }];
  const subject = `Job completion report — ${visit.property_name} (${visit.scheduled_date})`;
  const text = `Please find attached the completed job report for ${visit.property_name}, ${visit.address}, ` +
    `dated ${visit.scheduled_date}.`;

  // Send per recipient, each guarded so one bad address / SMTP hiccup can't
  // abort the loop (leaving some owners emailed and no record written) or
  // throw a 500 into the request. sendMail returns {ok:false, skipped} when
  // SMTP isn't configured; a thrown error is counted as a failure too.
  let sent = 0;
  let failed = 0;
  for (const to of emails) {
    try {
      const r = await sendMail({ to, subject, text, attachments });
      if (r.ok) sent++; else failed++;
    } catch (e) {
      failed++;
      console.error(`[propertyiq] sending report for visit #${visit.id} to an owner failed:`, e.message);
    }
  }

  await logActivity(req.user.id, 'report.send_owners', 'visit', visit.id, sent
    ? `Sent job report for visit #${visit.id} to ${sent}/${emails.length} owner(s) via PropertyIQ (building #${property.piq_building_id})${failed ? `; ${failed} failed` : ''}`
    : `Failed to send job report for visit #${visit.id} to any of ${emails.length} owner(s) — SMTP not configured or send failed`);

  return `/visits/${visit.id}?error=${sent ? 'piqsent' : 'piqsendfailed'}`;
}

// Where to send the user back to after approving: OC managers work from
// /review, staff from the visit page.
function reviewBack(req, visit, query = '') {
  return `${isManager(req.user) ? '/review' : '/visits'}/${visit.id}${query}`;
}

// The site's OC manager (or an admin) approves a reviewed job report:
// completed -> approved. Approval is what bills the job: its invoice is
// generated from the site's set price and emailed to the invoice recipient
// in the background.
router.post('/:id/approve', requireRole('manager'), asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canApproveSite(req.user, visit.manager_ids)) {
    return res.status(404).render('error', { title: 'Not found', message: 'Job not found.' });
  }
  if (req.body.force !== '1') {
    await syncChecks(visit);
    const [checks, ph, taskGaps] = await Promise.all([loadChecks(visit.id),
      q1(EVIDENCE_PHOTOS_SQL.replace('AS pc', 'AS c'), [visit.id]), tasksMissingPhotos(visit.id)]);
    if (checks.some((c) => !isResolved(c) || needsPhoto(c)) || ph.c === 0 || taskGaps.length) {
      return res.redirect(reviewBack(req, visit, '?error=notready'));
    }
  }
  const row = await q1(`
    UPDATE visits SET status = 'approved', approved_at = now(), approved_by = $2
    WHERE id = $1 AND status = 'completed' RETURNING id`, [visit.id, req.user.id]);
  if (!row) return res.redirect(reviewBack(req, visit, '?error=notcompleted'));
  await logActivity(req.user.id, 'visit.approve', 'visit', visit.id,
    `Approved job #${visit.id} (${visit.property_name}) for payment`);
  if (visit.gardener_id) {
    await q('INSERT INTO notifications (user_id, visit_id, type, message) VALUES ($1, $2, $3, $4)',
      [visit.gardener_id, visit.id, 'approved',
        `Job #${visit.id} at ${visit.property_name} (${visit.scheduled_date}) was approved for payment.`]);
  }
  runInBackground(() => autoInvoiceAndEmail(visit.id), `auto-invoice #${visit.id}`);
  if (isManager(req.user)) return res.redirect(req.body.next === 'list' ? '/review' : `/review/${visit.id}?approved=1`);
  res.redirect(req.body.next === 'review' ? `/visits?status=completed&approved=${visit.id}` : `/visits/${visit.id}`);
}));

// Bill an approved job that has no invoice yet — e.g. it was approved before
// its site had a price per visit. Same people as approval; runs the same
// create-and-email step as approval, but waits for it.
router.post('/:id/invoice', requireRole('manager'), asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canApproveSite(req.user, visit.manager_ids)) {
    return res.status(404).render('error', { title: 'Not found', message: 'Job not found.' });
  }
  if (visit.status !== 'approved') return res.redirect(reviewBack(req, visit, '?error=notapproved'));
  const result = await autoInvoiceAndEmail(visit.id);
  const status = result && result.status;
  if (status === 'no_price') return res.redirect(reviewBack(req, visit, '?error=noprice'));
  if (status !== 'created' && status !== 'exists') return res.redirect(reviewBack(req, visit, '?error=invoicefailed'));
  // emailed === false: the invoice exists but the email didn't go (email not set up, or the send failed).
  res.redirect(reviewBack(req, visit, result.emailed === false ? '?invoiced=unsent' : '?invoiced=1'));
}));

// Staff re-send the job report email to all admins (e.g. after fixing email setup).
router.post('/:id/report/email', requireRole('supervisor'), asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !visit.finished_at) return res.redirect(visit ? `/visits/${visit.id}` : '/visits');
  const n = await emailJobReport(visit.id, baseUrlFrom(req));
  res.redirect(`/visits/${visit.id}?error=${n ? 'emailsent' : 'emailfailed'}`);
}));

// The site's OC manager (or an admin) withdraws an approval (mistake):
// approved -> completed. Approval already generated and sent the invoice, so
// the office has to void it first — otherwise a withdrawn job would still be
// billed, and re-approving it would leave two invoices in circulation.
router.post('/:id/unapprove', requireRole('manager'), asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canApproveSite(req.user, visit.manager_ids)) {
    return res.status(404).render('error', { title: 'Not found', message: 'Job not found.' });
  }
  const live = await q1("SELECT id, status FROM invoices WHERE visit_id = $1 AND status <> 'void' LIMIT 1", [visit.id]);
  // A sent or paid invoice must be voided by the office first; an unsent
  // draft is simply voided along with the approval.
  if (live && live.status !== 'draft') return res.redirect(reviewBack(req, visit, '?error=invoiced'));
  if (visit.status !== 'approved') return res.redirect(reviewBack(req, visit));
  if (live) await voidInvoice(live.id, { userId: req.user.id, reason: 'approval withdrawn before it was sent' });
  const row = await q1(`UPDATE visits SET status = 'completed', approved_at = NULL, approved_by = NULL
           WHERE id = $1 AND status = 'approved' RETURNING id`, [visit.id]);
  if (row) {
    await logActivity(req.user.id, 'visit.unapprove', 'visit', visit.id, `Withdrew payment approval for job #${visit.id}`);
    if (visit.gardener_id) {
      await q('INSERT INTO notifications (user_id, visit_id, type, message) VALUES ($1, $2, $3, $4)',
        [visit.gardener_id, visit.id, 'approved',
          `Payment approval for job #${visit.id} at ${visit.property_name} was withdrawn for another look.`]);
    }
  }
  res.redirect(reviewBack(req, visit, row ? '?withdrawn=1' : ''));
}));

// Scope standards: the reference photos for every item, for the gardener on site.
router.get('/:id/standards', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) {
    return res.status(404).render('error', { title: 'Not found', message: 'Job not found.' });
  }
  const scopes = visit.job_id ? await require('../scope').loadJobScopes(visit.job_id) : [];
  res.render('visits/standards', { title: `Standards — ${visit.property_name}`, visit, scopes });
}));

// Gardener fills in one scope item: tick, comment, photos (one form per item).
router.post('/:id/scope/:cid', upload.array('photos', 10), asyncHandler(async (req, res) => {
  assertCsrf(req);
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.redirect('/visits');
  const check = await q1('SELECT * FROM visit_scope_checks WHERE id = $1 AND visit_id = $2',
    [Number(req.params.cid) || 0, visit.id]);
  if (!check) return res.redirect(`/visits/${visit.id}`);
  if (LOCKED.includes(visit.status)) {
    return res.redirect(`/visits/${visit.id}?error=${visit.status === 'approved' ? 'approval' : 'locked'}`);
  }
  if (!visit.started_at) return res.redirect(`/visits/${visit.id}?error=notstarted`);
  const done = req.body.done === 'on' || req.body.done === '1';
  const comment = String(req.body.comment || '').trim().slice(0, 2000) || null;
  // Status condition in the same statement so a save racing the job's
  // completion can't change the submitted record.
  const updated = await q1(`
    UPDATE visit_scope_checks c SET done = $1, comment = $2, checked_by = $3, checked_at = now()
    FROM visits v WHERE c.id = $4 AND v.id = c.visit_id AND v.status NOT IN ('completed','approved')
    RETURNING c.id`, [done, comment, req.user.id, check.id]);
  if (!updated) return res.redirect(`/visits/${visit.id}?error=locked`);
  let n = 0;
  let rejected = 0;
  let stale = null;
  for (const f of req.files || []) {
    // No-JS fallback path: only the photo's own EXIF can vouch for it here
    // (the app's JS uploads through POST /:id/photo with the capture time).
    if (isHeic(f.originalname) || isHeic(f.mimetype)) { rejected++; continue; }
    const cap = checkCapture(f.buffer, { clientTz: req.body.tz, jobStartedAt: jobStart(visit) });
    if (!cap.ok) { rejected++; stale = cap.reason; continue; }
    // Evidence photos stay between the gardener and the office (not the team gallery).
    if (await savePhoto(f, { visitId: visit.id, scopeCheckId: check.id, userId: req.user.id, caption: check.title, shared: false,
      takenAt: cap.takenAt, takenSource: cap.source })) n++;
    else rejected++;
  }
  await logActivity(req.user.id, 'visit.scope', 'visit', visit.id,
    `${done ? 'Ticked' : 'Updated'} "${check.title}" on job #${visit.id}${n ? ` with ${n} photo(s)` : ''}`);
  if (rejected) return res.redirect(`/visits/${visit.id}?error=${stale ? `photo${stale}` : 'badphoto'}&item=${check.id}`);
  // Jump straight to the next unfinished item (it renders open), so the
  // gardener just works down the list. (?item= rather than #fragment: the
  // fetch-based form submit drops fragments from redirects.)
  const next = (await loadChecks(visit.id)).find((c) => !isResolved(c) || needsPhoto(c));
  res.redirect(`/visits/${visit.id}${next ? `?item=${next.id}` : '?item=complete'}`);
}));

// Remove a photo from a scope item (uploader or staff, before completion).
router.post('/:id/scope/:cid/photos/:pid/delete', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.redirect('/visits');
  if (!LOCKED.includes(visit.status)) {
    await q(`DELETE FROM photos ph USING visit_scope_checks c
             WHERE ph.id = $1 AND ph.scope_check_id = c.id AND c.id = $2 AND c.visit_id = $3
               AND (ph.uploaded_by = $4 OR $5)`,
      [Number(req.params.pid) || 0, Number(req.params.cid) || 0, visit.id, req.user.id, isStaff(req.user)]);
  }
  res.redirect(`/visits/${visit.id}?item=${Number(req.params.cid) || 0}`);
}));

/**
 * When an occurrence of a recurring site job reaches a terminal state
 * (completed / skipped / cancelled), schedule the next occurrence so the
 * contract never silently stops. The next date is anchored to the contract
 * start (no monthly drift) and inserted with ON CONFLICT DO NOTHING against
 * the partial unique index, so concurrent calls/double-taps can't double-book.
 * Only `completed` stamps last_completed_at.
 */
async function advanceRecurringJob(visit, actorId, completed) {
  if (!visit.job_id) return;
  const job = await q1('SELECT * FROM jobs WHERE id = $1', [visit.job_id]);
  if (!job) return;
  if (completed) await q('UPDATE jobs SET last_completed_at = now() WHERE id = $1', [job.id]);
  // Schedule the next occurrence only the FIRST time this visit reaches a
  // terminal state: reopening and re-completing (or skip → scheduled → skip)
  // must not book a duplicate visit.
  const claimed = await q1('UPDATE visits SET advanced_at = now() WHERE id = $1 AND advanced_at IS NULL RETURNING id', [visit.id]);
  if (!claimed) return;
  if (!job.active) return;
  // If the contract already has any later visit — booked ahead, moved to
  // another day, skipped in advance, or already worked — the next occurrence
  // exists: booking another would double-book the client (or undo a skip).
  const later = await q1('SELECT 1 FROM visits WHERE job_id = $1 AND scheduled_date > $2 AND id <> $3 LIMIT 1',
    [job.id, visit.scheduled_date, visit.id]);
  if (later) return;
  const next = nextOccurrenceAfter(job.start_date, job.frequency, visit.scheduled_date);
  if (next > job.end_date) {
    // Contract term reached — flag for renewal rather than silently stopping.
    await q('UPDATE jobs SET renewal_acknowledged = false WHERE id = $1', [job.id]);
    return;
  }
  const inserted = await q1(`
    INSERT INTO visits (job_id, property_id, gardener_id, scheduled_date, time_window, created_by)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (job_id, scheduled_date) WHERE status = 'scheduled' AND job_id IS NOT NULL
    DO NOTHING RETURNING id`,
    [job.id, job.property_id, job.gardener_id, next, job.time_window, actorId]);
  if (inserted) {
    await logActivity(null, 'job.roll', 'job', job.id,
      `Scheduled next ${job.frequency} visit for contract #${job.id} on ${next}`);
  }
}

// Comments on a job (supervisors, admins and the assigned gardener).
// Photos can be attached, and the other party is notified: commenting staff
// notify the assigned gardener; a commenting gardener notifies staff.
router.post('/:id/comments', upload.array('photos', 10), asyncHandler(async (req, res) => {
  assertCsrf(req);
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.redirect('/visits');
  const body = (req.body.body || '').trim();
  const files = req.files || [];
  let badPhoto = false;
  if (body || files.length) {
    const comment = await q1(
      'INSERT INTO visit_comments (visit_id, user_id, body) VALUES ($1, $2, $3) RETURNING id',
      [visit.id, req.user.id, body || '(photo)']);
    for (const f of files) {
      const saved = await savePhoto(f, { visitId: visit.id, commentId: comment.id, userId: req.user.id });
      if (!saved) badPhoto = true;
    }
    await logActivity(req.user.id, 'visit.comment', 'visit', visit.id,
      `Commented on visit #${visit.id}${files.length ? ` with ${files.length} photo(s)` : ''}`);

    const message = `${req.user.name} commented on visit #${visit.id} (${visit.property_name}): ` +
      `${body.slice(0, 120)}${files.length ? ` [${files.length} photo(s)]` : ''}`;
    if (req.user.id === visit.gardener_id) {
      await pool.query(`
        INSERT INTO notifications (user_id, visit_id, type, message)
        SELECT id, $1, 'comment', $2 FROM users WHERE role IN ('admin','supervisor') AND active`,
        [visit.id, message]);
    } else if (visit.gardener_id) {
      await q('INSERT INTO notifications (user_id, visit_id, type, message) VALUES ($1, $2, $3, $4)',
        [visit.gardener_id, visit.id, 'comment', message]);
    }
  }
  res.redirect(`/visits/${visit.id}${badPhoto ? '?error=badphoto' : ''}#comments`);
}));

/**
 * Job photos can only be added while the job is running (started, not yet
 * completed). Returns the ?error= code when the window is closed, else null.
 */
function photoWindowError(visit) {
  if (visit.status === 'approved') return 'approval';
  if (LOCKED.includes(visit.status) || visit.finished_at) return 'locked';
  if (!visit.started_at) return 'notstarted';
  return null;
}
const windowMessage = (code) => (code === 'notstarted'
  ? 'Start the job before adding photos.' : 'This job is closed. Photos can only be added while it is running.');

/**
 * What a job photo is evidence for: a scope checklist item, one of the job's
 * ad-hoc tasks, or the job in general. Returns { check } | { task } | {} or
 * { error } when the named item doesn't belong to this job.
 */
async function resolvePhotoTarget(visit, { check_id: checkId, task_id: taskId }) {
  if (checkId) {
    const check = await q1('SELECT id, title FROM visit_scope_checks WHERE id = $1 AND visit_id = $2',
      [Number(checkId) || 0, visit.id]);
    return check ? { check } : { error: 'That checklist item no longer exists.' };
  }
  if (taskId) {
    const task = await q1('SELECT id, title FROM tasks WHERE id = $1 AND visit_id = $2', [Number(taskId) || 0, visit.id]);
    return task ? { task } : { error: 'That task no longer exists.' };
  }
  return {};
}

/** savePhoto()/insertPhotoRow() options for a job photo of the given target. */
function jobPhotoOpts(visit, user, target, body, cap) {
  // Job photos are only visible to the job's gardener, the uploader and staff
  // (see photoAllowed in server.js); there is no team-sharing option any more.
  const taken = { takenAt: cap.takenAt, takenSource: cap.source };
  if (target.check) return { visitId: visit.id, scopeCheckId: target.check.id, userId: user.id, caption: target.check.title, shared: false, ...taken };
  if (target.task) return { visitId: visit.id, taskId: target.task.id, userId: user.id, caption: target.task.title, shared: false, ...taken };
  return { visitId: visit.id, userId: user.id, caption: String(body.caption || '').slice(0, 500) || null,
    shared: false, ...taken };
}

/** When the job started (for the "taken during the job" rule), or null. */
function jobStart(visit) {
  const d = toDate(visit.started_at);
  return d ? d.getTime() : null;
}

const targetLabel = (t) => (t.check ? ` for "${t.check.title}"` : t.task ? ` for task "${t.task.title}"` : '');

// Photo upload for a job — the no-JS fallback (the app's JS uses the
// one-photo endpoints below). Optional task_id attaches them to a task.
router.post('/:id/photos', upload.array('photos', 10), asyncHandler(async (req, res) => {
  assertCsrf(req);
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.redirect('/visits');
  const closed = photoWindowError(visit);
  if (closed) return res.redirect(`/visits/${visit.id}?error=${closed}`);
  const target = await resolvePhotoTarget(visit, { task_id: req.body.task_id });
  if (target.error) return res.redirect(`/visits/${visit.id}#tasks`);
  let saved = 0;
  let badPhoto = false;
  let stale = null;
  for (const f of req.files || []) {
    // Only the photo's own EXIF can vouch for its capture time on this path.
    if (isHeic(f.originalname) || isHeic(f.mimetype)) { badPhoto = true; continue; }
    const cap = checkCapture(f.buffer, { clientTz: req.body.tz, jobStartedAt: jobStart(visit) });
    if (!cap.ok) { stale = cap.reason; continue; }
    const filename = await savePhoto(f, jobPhotoOpts(visit, req.user, target, req.body, cap));
    if (filename) saved++; else badPhoto = true;
  }
  if (saved) {
    await logActivity(req.user.id, 'photo.upload', 'visit', visit.id,
      `Uploaded ${saved} photo(s)${targetLabel(target)} to visit #${visit.id}`);
  }
  const err = stale ? `photo${stale}` : badPhoto ? 'badphoto' : '';
  res.redirect(`/visits/${visit.id}${err ? `?error=${err}` : ''}${target.task ? '#tasks' : '#photos'}`);
}));

// One live job photo per request, through the app (used when the bucket isn't
// set up for direct uploads). One photo per request keeps every body far below
// the host's ~4.5 MB cap however many photos are taken.
// Body: photo (file), check_id | task_id (optional), taken_at (epoch ms the
// browser read from EXIF before compressing), tz (getTimezoneOffset()),
// caption, shared. Responds with JSON.
router.post('/:id/photo', upload.single('photo'), asyncHandler(async (req, res) => {
  assertCsrf(req);
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.status(403).json({ ok: false, error: 'Not your job.' });
  const closed = photoWindowError(visit);
  if (closed) return res.status(409).json({ ok: false, error: windowMessage(closed) });
  if (!req.file) return res.status(400).json({ ok: false, error: 'No photo received.' });
  const target = await resolvePhotoTarget(visit, req.body);
  if (target.error) return res.status(404).json({ ok: false, error: target.error });
  if (isHeic(req.file.originalname) || isHeic(req.file.mimetype)) return res.status(415).json({ ok: false, error: HEIC_MESSAGE });
  const cap = checkCapture(req.file.buffer, { clientTakenAt: req.body.taken_at, clientTz: req.body.tz, jobStartedAt: jobStart(visit) });
  if (!cap.ok) return res.status(422).json({ ok: false, reason: cap.reason, error: reasonText(cap.reason) });
  const filename = await savePhoto(req.file, jobPhotoOpts(visit, req.user, target, req.body, cap));
  if (!filename) return res.status(415).json({ ok: false, error: 'That file is not a supported photo.' });
  await logActivity(req.user.id, 'photo.upload', 'visit', visit.id,
    `Uploaded a photo${targetLabel(target)} to job #${visit.id}`);
  res.json({ ok: true, filename });
}));

// --- Direct-to-bucket uploads ---------------------------------------------
// Step 1 (presign): check the job/target and the browser's capture time up
// front, then hand back a short-lived presigned PUT URL for a "pending" key
// plus a signed ticket. Step 2: the browser PUTs the photo straight to the
// bucket (no bytes through this app, no body-size cap). Step 3 (complete):
// verify the uploaded object — size, real image bytes, EXIF capture time —
// make the thumbnail and store those checked bytes at the final key. Anything
// rejected is deleted.
// Answers { direct: false } when object storage isn't configured for this,
// and the browser falls back to POST /:id/photo.
router.post('/:id/photo/presign', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.status(403).json({ ok: false, error: 'Not your job.' });
  if (!storage.directUploads()) return res.json({ ok: true, direct: false });
  const closed = photoWindowError(visit);
  if (closed) return res.status(409).json({ ok: false, error: windowMessage(closed) });
  const body = req.body || {};
  const target = await resolvePhotoTarget(visit, body);
  if (target.error) return res.status(404).json({ ok: false, error: target.error });
  const mime = normalizeMime(body.content_type);
  if (isHeic(mime)) return res.status(415).json({ ok: false, error: HEIC_MESSAGE });
  const ext = MIME_EXT.get(mime);
  if (!ext) return res.status(415).json({ ok: false, error: 'Use a JPG, PNG or WEBP photo.' });
  const size = Number(body.size);
  if (!(size > 0)) return res.status(400).json({ ok: false, error: 'No photo received.' });
  if (size > MAX_BYTES) return res.status(413).json({ ok: false, error: 'That photo is too large.' });
  // Early, advisory check on the browser's reading so a stale photo is turned
  // away before it's uploaded; the stored file's own EXIF is checked at step 3.
  if (body.taken_at) {
    const early = checkCapture(Buffer.alloc(0), { clientTakenAt: body.taken_at, jobStartedAt: jobStart(visit) });
    if (!early.ok && early.reason !== 'nodate') {
      return res.status(422).json({ ok: false, reason: early.reason, error: reasonText(early.reason) });
    }
  }
  const filename = newFilename(ext);
  const url = await storage.presignPendingPut(filename, mime);
  const ticket = uploadTicket.issue({
    f: filename, m: mime, v: visit.id, u: req.user.id,
    c: target.check ? target.check.id : null, t: target.task ? target.task.id : null,
  });
  res.json({ ok: true, direct: true, url, headers: { 'Content-Type': mime }, ticket });
}));

router.post('/:id/photo/complete', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const tk = uploadTicket.verify(body.ticket);
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.status(403).json({ ok: false, error: 'Not your job.' });
  if (!tk || tk.v !== visit.id || tk.u !== req.user.id || !storage.enabled()) {
    return res.status(400).json({ ok: false, error: 'Upload expired. Please take the photo again.' });
  }
  const reject = async (status, payload) => { await storage.deletePending(tk.f); return res.status(status).json({ ok: false, ...payload }); };
  // Repeat call for a photo already finalized (e.g. a retried request).
  if (await q1('SELECT 1 FROM photos WHERE filename = $1', [tk.f])) return res.json({ ok: true, filename: tk.f });
  const closed = photoWindowError(visit);
  if (closed) return reject(409, { error: windowMessage(closed) });
  const target = await resolvePhotoTarget(visit, { check_id: tk.c, task_id: tk.t });
  if (target.error) return reject(404, { error: target.error });
  // Read at most MAX_BYTES + 1 (a ranged GET): what is checked below is
  // exactly what gets stored, so swapping the object after the checks (the
  // signed link stays valid for 10 minutes) can't slip anything through, and
  // a huge object can't exhaust memory.
  const buffer = await storage.getPendingBuffer(tk.f, { maxBytes: MAX_BYTES + 1 });
  if (!buffer) {
    // Already finalised by a concurrent retry of this same upload?
    if (await q1('SELECT 1 FROM photos WHERE filename = $1', [tk.f])) return res.json({ ok: true, filename: tk.f });
    return res.status(404).json({ ok: false, error: 'The photo did not reach storage. Please try again.' });
  }
  if (buffer.length > MAX_BYTES) return reject(413, { error: 'That photo is too large.' });
  if (!sniffOk(buffer, MIME_EXT.get(tk.m))) return reject(415, { error: 'That file is not a supported photo.' });
  const cap = checkCapture(buffer, { clientTakenAt: body.taken_at, clientTz: body.tz, jobStartedAt: jobStart(visit) });
  if (!cap.ok) return reject(422, { reason: cap.reason, error: reasonText(cap.reason) });
  // Store the verified bytes at the final key, then record the row; if the
  // row can't be written, remove the object again so nothing is stranded.
  await storage.putObject(tk.f, buffer, tk.m);
  try {
    await insertPhotoRow({
      ...jobPhotoOpts(visit, req.user, target, body, cap),
      filename: tk.f, originalName: String(body.name || tk.f).slice(0, 200), mime: tk.m, buffer, inline: false,
    });
  } catch (e) {
    try { await storage.deleteObject(tk.f); } catch (_) { /* best-effort */ }
    throw e;
  }
  await storage.deletePending(tk.f);
  await logActivity(req.user.id, 'photo.upload', 'visit', visit.id,
    `Uploaded a photo${targetLabel(target)} to job #${visit.id}`);
  res.json({ ok: true, filename: tk.f });
}));

// Add a task to a visit
router.post('/:id/tasks', asyncHandler(async (req, res) => {
  const visit = await getVisit(req.params.id);
  if (!visit || !canSeeVisit(req.user, visit)) return res.redirect('/visits');
  if (visit.status === 'approved') return res.redirect(`/visits/${visit.id}?error=approval`);
  // A gardener's job is closed once completed; staff may still add follow-ups
  // (tasks added after completion don't count towards its photo rule).
  if (visit.status === 'completed' && !isStaff(req.user)) return res.redirect(`/visits/${visit.id}?error=locked`);
  const title = (req.body.title || '').trim();
  if (title) {
    const { id } = await q1(`
      INSERT INTO tasks (visit_id, assignee_id, title, description, created_by)
      VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [visit.id, visit.gardener_id, title, req.body.description || null, req.user.id]);
    await logActivity(req.user.id, 'task.create', 'task', id, `Added task "${title}" to visit #${visit.id}`);
  }
  res.redirect(`/visits/${visit.id}#tasks`);
}));

module.exports = router;
