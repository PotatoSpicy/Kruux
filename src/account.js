// Account security: login and signup rate limits, and password reset by email.
const crypto = require('crypto');
const express = require('express');
const db = require('./db');
const auth = require('./auth');
const V = require('./views');
const { sendSystemEmail } = require('./mailer');
const { limiter } = require('./ratelimit');

const router = express.Router();
const RESET_TTL_MS = 60 * 60 * 1000;
const baseUrl = () => (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// 10 login attempts per 15 minutes per address and per IP; 10 sign-ups and 5 reset emails an hour per IP.
const loginByEmail = limiter({ windowMs: 15 * 60 * 1000, max: 10 });
const loginByIp = limiter({ windowMs: 15 * 60 * 1000, max: 30 });
const signupByIp = limiter({ windowMs: 60 * 60 * 1000, max: 10 });
const resetByIp = limiter({ windowMs: 60 * 60 * 1000, max: 5 });
const TOO_MANY = 'Too many attempts. Wait a few minutes and try again.';

router.post('/login', (req, res, next) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (loginByIp(req.ip) || loginByEmail(email)) return res.status(429).send(V.authForm('login', { err: TOO_MANY, email }));
  next();
});
router.post('/signup', (req, res, next) => {
  if (signupByIp(req.ip)) return res.status(429).send(V.authForm('signup', { err: TOO_MANY, email: String(req.body.email || '') }));
  next();
});

router.get('/forgot', (req, res) => res.send(V.forgotForm({})));
router.post('/forgot', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (resetByIp(req.ip)) return res.status(429).send(V.forgotForm({ err: TOO_MANY, email }));
  const user = db.find('users', (u) => u.email === email);
  if (user) {
    const token = crypto.randomBytes(24).toString('base64url');
    db.remove('resets', (r) => r.userId === user.id);
    db.insert('resets', { userId: user.id, tokenHash: sha(token), expiresAt: Date.now() + RESET_TTL_MS });
    try {
      await sendSystemEmail({
        to: user.email,
        subject: 'Reset your Kruux password',
        text: `Hi${user.name ? ' ' + user.name.split(' ')[0] : ''},\n\nUse this link to choose a new password. It works once, for the next hour:\n\n${baseUrl()}/reset/${token}\n\nIf you didn't ask for this, ignore this email and your password stays the same.\n\nKruux`,
      });
    } catch (e) { console.error('[account] reset email failed:', e.message); }
  }
  // Same answer either way, so the form can't be used to find out who has an account.
  res.send(V.forgotForm({ sent: true, email }));
});

function validReset(token) {
  const r = db.find('resets', (x) => x.tokenHash === sha(String(token || '')));
  return r && r.expiresAt > Date.now() ? r : null;
}

router.get('/reset/:token', (req, res) => {
  if (!validReset(req.params.token)) return res.status(400).send(V.resetForm({ invalid: true }));
  res.send(V.resetForm({ token: req.params.token }));
});
router.post('/reset/:token', async (req, res) => {
  const r = validReset(req.params.token);
  if (!r) return res.status(400).send(V.resetForm({ invalid: true }));
  const password = String(req.body.password || '');
  if (password.length < 8) return res.send(V.resetForm({ token: req.params.token, err: 'Use at least 8 characters for your password.' }));
  db.update('users', r.userId, { passHash: await auth.hashPassword(password) });
  db.remove('resets', (x) => x.userId === r.userId);
  db.remove('sessions', (s) => s.userId === r.userId); // sign out everywhere else
  auth.startSession(res, r.userId);
  res.redirect('/dashboard?msg=' + encodeURIComponent('Password changed. You are logged in.'));
});

module.exports = router;
