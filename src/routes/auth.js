const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { q, q1 } = db;
const { logActivity } = require('../activity');
const { deviceLabel } = require('../device');
const { asyncHandler } = require('../asyncHandler');
const { newSession, revokeSessions, safeNext } = require('../auth');
const { MAX_FAILS, throttleKey, recordAttempt, clearAttempts } = require('../loginThrottle');
const { sendResetEmail, userForToken, consumeToken } = require('../passwordReset');
const { baseUrlFrom } = require('../jobReport');

const router = express.Router();

// A bcrypt hash of no real password, compared against on every login attempt
// for an email that doesn't exist — so failed logins cost the same either
// way and response timing can't be used to enumerate registered emails.
const DUMMY_HASH = bcrypt.hashSync('no-such-account', 10);

router.get('/login', (req, res) => {
  if (res.locals.user) return res.redirect(safeNext(req.query.next) || '/');
  res.render('login', { title: 'Sign in', error: null, next: safeNext(req.query.next), resetDone: req.query.reset === '1' });
});

router.post('/login', asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const normEmail = (email || '').trim().toLowerCase();
  const key = throttleKey(req, normEmail);
  const attemptCount = await recordAttempt(db, key);
  if (attemptCount > MAX_FAILS) {
    return res.status(429).render('login',
      { title: 'Sign in', error: 'Too many attempts. Please wait a few minutes and try again.', next: safeNext(req.body.next) });
  }
  const user = await q1('SELECT * FROM users WHERE email = $1 AND active', [normEmail]);
  // Async compare: bcrypt is deliberately slow, and the sync variant blocks
  // the single Node event loop for that whole duration on every login attempt.
  const passwordOk = await bcrypt.compare(password || '', user ? user.password_hash : DUMMY_HASH);
  if (!user || !passwordOk) {
    return res.status(401).render('login', { title: 'Sign in', error: 'Invalid email or password.', next: safeNext(req.body.next) });
  }
  await clearAttempts(db, key);
  // Rotate session on login to prevent fixation.
  req.session = newSession(user);
  const device = deviceLabel(req.get('user-agent'));
  await q('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
  await logActivity(user.id, 'auth.login', 'user', user.id, `${user.name} signed in (${device})`);
  res.redirect(safeNext(req.body.next) || '/');
}));

// --- Forgot password: email a one-time link (src/passwordReset.js) ---

router.get('/forgot', (req, res) => {
  res.render('forgot', { title: 'Reset password', sent: false, error: null });
});

router.post('/forgot', asyncHandler(async (req, res) => {
  const normEmail = String(req.body.email || '').trim().toLowerCase().slice(0, 254);
  // Same throttle as sign-in, so this can't be used to flood an inbox.
  const attemptCount = await recordAttempt(db, `reset|${throttleKey(req, normEmail)}`);
  if (attemptCount > MAX_FAILS) {
    return res.status(429).render('forgot', { title: 'Reset password', sent: false,
      error: 'Too many requests. Please wait a few minutes and try again.' });
  }
  const user = normEmail ? await q1('SELECT id, name, email FROM users WHERE email = $1 AND active', [normEmail]) : null;
  if (user) {
    const r = await sendResetEmail(user, baseUrlFrom(req));
    await logActivity(user.id, 'auth.reset_requested', 'user', user.id,
      `Password reset link ${r.ok ? 'emailed' : `not emailed (${r.reason || 'email not set up'})`} to ${user.name}`);
  }
  // The same answer either way, so the page can't be used to find out which
  // emails have accounts.
  res.render('forgot', { title: 'Reset password', sent: true, error: null });
}));

router.get('/reset/:token', asyncHandler(async (req, res) => {
  const user = await userForToken(req.params.token);
  res.render('reset', { title: 'Choose a password', valid: !!user, user, token: req.params.token, error: null });
}));

router.post('/reset/:token', asyncHandler(async (req, res) => {
  const { password, password2 } = req.body;
  const user = await userForToken(req.params.token);
  const again = (error) => res.status(400).render('reset',
    { title: 'Choose a password', valid: !!user, user, token: req.params.token, error });
  if (!user) return again(null);
  if (!password || String(password).length < 8) return again('Use at least 8 characters.');
  if (password !== password2) return again('The two passwords don\'t match.');
  const userId = await consumeToken(req.params.token);
  if (!userId) return again(null);
  // A new password signs the user out everywhere else.
  await q('UPDATE users SET password_hash = $1, session_version = session_version + 1 WHERE id = $2',
    [await bcrypt.hash(password, 10), userId]);
  await logActivity(userId, 'auth.password_set', 'user', userId, `${user.name} set a new password with an emailed link`);
  req.session = null;
  res.redirect('/login?reset=1');
}));

router.post('/logout', asyncHandler(async (req, res) => {
  const id = res.locals.user && res.locals.user.id;
  req.session = null;
  if (id) await logActivity(id, 'auth.logout', 'user', id, 'Signed out');
  res.redirect('/login');
}));

// Sign out of every device (e.g. a lost phone): all of this user's sessions,
// including any copied cookie, stop working.
router.post('/logout/all', asyncHandler(async (req, res) => {
  const id = res.locals.user && res.locals.user.id;
  if (!id) return res.redirect('/login');
  await revokeSessions(id);
  req.session = null;
  await logActivity(id, 'auth.logout_all', 'user', id, 'Signed out of all devices');
  res.redirect('/login');
}));

module.exports = router;
