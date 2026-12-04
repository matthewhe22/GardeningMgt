const { q1 } = require('./db');

async function currentUser(req) {
  if (!req.session || !req.session.userId) return null;
  // Fold the unread-notification count into the user lookup so every request
  // resolves the session in a single round-trip instead of two.
  return q1(
    `SELECT id, name, email, role, phone,
       (SELECT COUNT(*)::int FROM notifications n WHERE n.user_id = u.id AND n.read_at IS NULL) AS unread_count
     FROM users u WHERE id = $1 AND active`,
    [req.session.userId]
  );
}

function requireLogin(req, res, next) {
  // res.locals.user is set for every request in server.js
  if (!res.locals.user) return res.redirect('/login');
  req.user = res.locals.user;
  next();
}

// Roles:
//   admin      — everything, including users, prices and settings.
//   supervisor — runs the crew: schedules jobs, manages sites, invoices...
//   gardener   — does the jobs assigned to them.
//   manager    — an OC (owners corporation) manager: a reviewer, not staff.
//                Sees ONLY the job reports for the sites assigned to them
//                (property_managers — a site can have several managers, and
//                any one of them can approve) and approves them, which
//                generates the invoice. No access to the rest of the app.
const ROLES = ['admin', 'manager', 'supervisor', 'gardener'];

/** Whether `role` meets any of `roles` (admin always does). */
function hasRole(role, roles) {
  return role === 'admin' || roles.includes(role);
}

/** requireRole('supervisor') — admin always passes; no args = admin only. */
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.redirect('/login');
    if (hasRole(req.user.role, roles)) return next();
    res.status(403).render('error', { title: 'Forbidden', message: 'You do not have permission to do that.' });
  };
}

const isStaff = (user) => hasRole(user.role, ['supervisor']);
const isManager = (user) => !!user && user.role === 'manager';

/**
 * Whether `user` may review/approve a job at a site whose OC managers are
 * `siteManagerIds` (array of user ids): any admin, or any one of the site's
 * managers.
 */
function canApproveSite(user, siteManagerIds) {
  if (!user) return false;
  return user.role === 'admin'
    || (user.role === 'manager' && Array.isArray(siteManagerIds) && siteManagerIds.includes(user.id));
}

/** Keep managers out of a whole section of the app (they only use /review). */
function denyManager(req, res, next) {
  if (isManager(req.user)) {
    return res.status(403).render('error', { title: 'Forbidden', message: 'You do not have permission to do that.' });
  }
  next();
}

module.exports = {
  currentUser, requireLogin, requireRole, isStaff, isManager, canApproveSite, denyManager, hasRole, ROLES,
};
