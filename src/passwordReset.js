/**
 * Password reset links: "Forgot password?" on the sign-in page, and the
 * admin's "Email a set-password link" on the Users page (how a new OC manager
 * gets in without an admin ever choosing or knowing their password).
 *
 * A link carries a random token; only its SHA-256 hash is stored, so a
 * database leak doesn't hand out working links. A link works once, for
 * RESET_TTL_MINUTES, and asking for a new one cancels the user's older links.
 */
const crypto = require('crypto');
const { q, q1 } = require('./db');
const { getSettings, INVOICE_SETTING_KEYS } = require('./settings');

const RESET_TTL_MINUTES = 60;
const INVITE_TTL_MINUTES = 7 * 24 * 60; // a welcome link may sit in an inbox for a while

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/** A fresh single-use token for `userId`; earlier unused ones stop working. */
async function createToken(userId, ttlMinutes = RESET_TTL_MINUTES) {
  const token = crypto.randomBytes(32).toString('base64url');
  await q('UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [userId]);
  await q(`INSERT INTO password_resets (user_id, token_hash, expires_at)
           VALUES ($1, $2, now() + make_interval(mins => $3))`, [userId, hashToken(token), ttlMinutes]);
  // Housekeeping: long-dead rows serve no purpose.
  q("DELETE FROM password_resets WHERE expires_at < now() - interval '30 days'").catch(() => {});
  return token;
}

/** The active user a still-valid token belongs to, or null. Doesn't use it up. */
async function userForToken(token) {
  if (!token || String(token).length > 200) return null;
  return q1(`SELECT u.id, u.name, u.email FROM password_resets r JOIN users u ON u.id = r.user_id
    WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > now() AND u.active`, [hashToken(token)]);
}

/**
 * Use a token up (atomically: of two simultaneous submits only one wins) and
 * return its user id, or null when it's invalid, expired or already used.
 */
async function consumeToken(token) {
  if (!token || String(token).length > 200) return null;
  const row = await q1(`UPDATE password_resets r SET used_at = now()
    FROM users u WHERE u.id = r.user_id AND u.active
      AND r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > now()
    RETURNING r.user_id`, [hashToken(token)]);
  return row ? row.user_id : null;
}

/**
 * Email `user` a link to set their password. `invite` words it as a welcome
 * (sent by an admin) and keeps the link valid for a week. Returns sendMail's
 * { ok, reason }.
 */
async function sendResetEmail(user, baseUrl, { invite = false } = {}) {
  const { sendMail } = require('./email');
  const token = await createToken(user.id, invite ? INVITE_TTL_MINUTES : RESET_TTL_MINUTES);
  const link = `${baseUrl}/reset/${token}`;
  const business = await getSettings(INVOICE_SETTING_KEYS);
  const appName = business.invoice_business_name || 'GardeningMgt';
  const text = invite
    ? `Hello ${user.name},\n\nAn account has been set up for you in ${appName}. ` +
      `Choose your password with this link (valid for 7 days):\n\n${link}\n\n` +
      `Then sign in with this email address (${user.email}).\n\nThank you,\n${appName}`
    : `Hello ${user.name},\n\nSomeone (hopefully you) asked to reset your ${appName} password. ` +
      `Choose a new one with this link (valid for ${RESET_TTL_MINUTES} minutes, once):\n\n${link}\n\n` +
      'If you didn\'t ask for this, you can ignore this email: your password stays the same.\n\n' +
      `Thank you,\n${appName}`;
  return sendMail({
    to: user.email,
    subject: invite ? `Your ${appName} account` : `Reset your ${appName} password`,
    text,
  }).catch((e) => {
    console.error('[passwordReset] email failed:', e.message);
    return { ok: false, reason: 'send failed (see server logs)' };
  });
}

module.exports = {
  createToken, userForToken, consumeToken, sendResetEmail, hashToken,
  RESET_TTL_MINUTES, INVITE_TTL_MINUTES,
};
