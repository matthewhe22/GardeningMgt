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

// Roles, lowest to highest: gardener < supervisor < manager < admin.
// A manager can do everything a supervisor can, plus review and approve
// completed job reports (which is what generates the invoice). Admin can do
// everything, including user management and settings.
const ROLES = ['admin', 'manager', 'supervisor', 'gardener'];
const IMPLIED = { manager: ['supervisor'] };

/** Whether `role` meets any of `roles` (admin always does). */
function hasRole(role, roles) {
  if (role === 'admin') return true;
  return roles.includes(role) || (IMPLIED[role] || []).some((r) => roles.includes(r));
}

/**
 * requireRole('supervisor') — admin always passes, and a manager passes
 * wherever a supervisor would; no args = admin only.
 */
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.redirect('/login');
    if (hasRole(req.user.role, roles)) return next();
    res.status(403).render('error', { title: 'Forbidden', message: 'You do not have permission to do that.' });
  };
}

const isStaff = (user) => hasRole(user.role, ['supervisor']);
/** Admins and managers review job reports and approve them for invoicing. */
const canApprove = (user) => hasRole(user.role, ['manager']);

module.exports = { currentUser, requireLogin, requireRole, isStaff, canApprove, hasRole, ROLES };
