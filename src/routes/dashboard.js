const express = require('express');
const { q } = require('../db');
const { isStaff, isManager } = require('../auth');
const { asyncHandler } = require('../asyncHandler');
const { today: businessToday } = require('../time');

const router = express.Router();

router.get('/', asyncHandler(async (req, res) => {
  // An OC manager's home is their list of job reports to review.
  if (isManager(req.user)) return res.redirect('/review');
  const today = businessToday();
  const me = req.user;
  const staff = isStaff(me);

  // These four are independent — run them concurrently rather than waiting
  // for each round-trip in turn.
  const [todayVisits, overdueVisits, myTasks, openIssues, overdueCount] = await Promise.all([
    q(`
    SELECT v.*, p.name AS property_name, p.address, u.name AS gardener_name
    FROM visits v
    JOIN properties p ON p.id = v.property_id
    LEFT JOIN users u ON u.id = v.gardener_id
    WHERE v.scheduled_date = $1 ${staff ? '' : 'AND v.gardener_id = $2'}
    -- Work still to do first (a running job on top), finished ones last;
    -- within each, the route order.
    ORDER BY CASE v.status WHEN 'in_progress' THEN 0 WHEN 'scheduled' THEN 1
      WHEN 'completed' THEN 2 WHEN 'approved' THEN 2 ELSE 3 END,
      COALESCE(v.route_order, 999), v.time_window, v.id`,
      staff ? [today] : [today, me.id]),
    // Visits from before today that never got completed — these used to be
    // invisible from the landing page (only findable via the "Today &
    // overdue" chip on /visits), so both staff monitoring the crew and a
    // gardener planning their day would miss slipped work entirely.
    q(`
    SELECT v.*, p.name AS property_name, p.address, u.name AS gardener_name
    FROM visits v
    JOIN properties p ON p.id = v.property_id
    LEFT JOIN users u ON u.id = v.gardener_id
    WHERE v.scheduled_date < $1 AND v.status = 'scheduled' ${staff ? '' : 'AND v.gardener_id = $2'}
    ORDER BY v.scheduled_date ASC
    LIMIT 10`,
      staff ? [today] : [today, me.id]),
    q(`
    SELECT t.*, v.scheduled_date, p.name AS property_name
    FROM tasks t
    LEFT JOIN visits v ON v.id = t.visit_id
    LEFT JOIN properties p ON p.id = v.property_id
    WHERE t.status IN ('pending','in_progress')
      ${staff ? '' : 'AND (t.assignee_id = $1 OR v.gardener_id = $1)'}
    ORDER BY COALESCE(t.due_date, v.scheduled_date, '9999-12-31')
    LIMIT 15`,
      staff ? [] : [me.id]),
    q(`
    SELECT i.*, p.name AS property_name, u.name AS assignee_name
    FROM issues i
    LEFT JOIN properties p ON p.id = i.property_id
    LEFT JOIN users u ON u.id = i.assigned_to
    WHERE i.status IN ('open','in_progress')
      ${staff ? '' : 'AND (i.assigned_to = $1 OR i.reported_by = $1)'}
    ORDER BY CASE i.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END
    LIMIT 10`,
      staff ? [] : [me.id]),
    // The real number of overdue visits (the list above shows only the oldest few).
    q(`SELECT COUNT(*)::int AS n FROM visits v
       WHERE v.scheduled_date < $1 AND v.status = 'scheduled' ${staff ? '' : 'AND v.gardener_id = $2'}`,
      staff ? [today] : [today, me.id]).then((r) => r[0].n),
  ]);

  res.render('dashboard', { title: staff ? 'Dashboard' : 'Today', today, todayVisits, overdueVisits, overdueCount, myTasks, openIssues, staff });
}));

module.exports = router;
