const { q1 } = require('./db');

/** A session is valid for this long after sign-in, however often it's used. */
const SESSION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** The session cookie contents for a fresh sign-in. */
function newSession(user, now = Date.now()) {
  return { userId: user.id, sv: user.session_version || 0, iat: now };
}

async function currentUser(req) {
  if (!req.session || !req.session.userId) return null;
  const s = req.session;
  // Signed cookies can't be deleted from the server, so a session also carries
  // when it was issued (absolute expiry) and the user's session version
  // (bumped to revoke every session of that user).
  const now = Date.now();
  if (s.iat != null && !(Number(s.iat) > now - SESSION_MAX_AGE_MS && Number(s.iat) <= now + 60000)) {
    req.session = null;
    return null;
  }
  // Fold the unread-notification count into the user lookup so every request
  // resolves the session in a single round-trip instead of two.
  const user = await q1(
    `SELECT id, name, email, role, phone, session_version,
       (SELECT COUNT(*)::int FROM notifications n WHERE n.user_id = u.id AND n.read_at IS NULL) AS unread_count
     FROM users u WHERE id = $1 AND active`,
    [s.userId]
  );
  if (!user || Number(s.sv || 0) !== Number(user.session_version || 0)) {
    req.session = null;
    return null;
  }
  // Sessions from before issue times were recorded: start their clock now.
  if (s.iat == null) req.session.iat = now;
  return user;
}

/** Sign a user out on every device (their existing session cookies stop working). */
async function revokeSessions(userId) {
  await q1('UPDATE users SET session_version = session_version + 1 WHERE id = $1 RETURNING session_version', [userId]);
}

/** A same-site path that's safe to send the browser back to after sign-in, or null. */
function safeNext(value) {
  const s = String(value || '');
  return /^\/(?![\/\\])[^\s]*$/.test(s) && !s.startsWith('/login') && s.length <= 500 ? s : null;
}

function requireLogin(req, res, next) {
  // res.locals.user is set for every request in server.js
  if (!res.locals.user) {
    // A page opened from a link (e.g. a photo in an emailed report): come back
    // to it after signing in.
    const back = req.method === 'GET' ? safeNext(req.originalUrl) : null;
    return res.redirect(back && back !== '/' ? `/login?next=${encodeURIComponent(back)}` : '/login');
  }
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
  safeNext, currentUser, newSession, revokeSessions, SESSION_MAX_AGE_MS, requireLogin, requireRole,
  isStaff, isManager, canApproveSite, denyManager, hasRole, ROLES,
};
