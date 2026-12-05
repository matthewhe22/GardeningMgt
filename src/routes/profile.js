const express = require('express');
const bcrypt = require('bcryptjs');
const { q, q1 } = require('../db');
const { newSession } = require('../auth');
const { logActivity } = require('../activity');
const { asyncHandler } = require('../asyncHandler');
const { MAX_FAILS, recordAttempt, clearAttempts } = require('../loginThrottle');

const router = express.Router();

// Account page: who am I, change my password, and an easy sign-out for
// shared field devices.
router.get('/', (req, res) => {
  res.render('profile', { title: 'My profile', pwError: req.query.pwerror || null, pwChanged: req.query.pw === '1' });
});

// Change my own password: needs the current one. Other devices are signed
// out; this one stays signed in.
router.post('/password', asyncHandler(async (req, res) => {
  const { current, password, password2 } = req.body;
  // Guessing the current password here is throttled like sign-in.
  const key = `pwchange|${req.user.id}`;
  if (await recordAttempt({ q, q1 }, key) > MAX_FAILS) return res.redirect('/profile?pwerror=throttled');
  const row = await q1('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!row || !(await bcrypt.compare(String(current || ''), row.password_hash))) {
    return res.redirect('/profile?pwerror=current');
  }
  if (!password || String(password).length < 8) return res.redirect('/profile?pwerror=weak');
  if (password !== password2) return res.redirect('/profile?pwerror=match');
  const u = await q1(`UPDATE users SET password_hash = $1, session_version = session_version + 1
    WHERE id = $2 RETURNING id, session_version`, [await bcrypt.hash(password, 10), req.user.id]);
  await clearAttempts({ q, q1 }, key);
  req.session = newSession(u); // keep this device signed in with the new session version
  await logActivity(req.user.id, 'auth.password_changed', 'user', req.user.id, `${req.user.name} changed their password`);
  res.redirect('/profile?pw=1');
}));

module.exports = router;
