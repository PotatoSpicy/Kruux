// Waitlist: collect emails from the landing page to validate demand before launch.
// Double opt-in: an address only counts once its owner clicks the link we email them.
// Confirming and leaving are POSTs behind a button, so link scanners that prefetch URLs can't do either.
const crypto = require('crypto');
const express = require('express');
const db = require('./db');
const V = require('./views');
const { sendSystemEmail } = require('./mailer');

const router = express.Router();
const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]+\.[a-z]{2,}$/i;
const RESEND_AFTER_MS = 2 * 60 * 1000;
const baseUrl = () => (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');

// Per-IP limit on new submissions: 6 per 10 minutes. In memory, which is enough for one server.
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v[v.length - 1] > 10 * 60 * 1000) hits.delete(k);
  return recent.length > 6;
}

const wantsJson = (req) => (req.get('accept') || '').includes('application/json');
function reply(req, res, status, { ok, message }) {
  if (wantsJson(req)) return res.status(status).json({ ok, message });
  return res.status(status).send(V.waitlistNotice({ title: ok ? 'Check your inbox' : 'That didn’t go through', message, ok }));
}

function confirmEmail(entry) {
  const link = `${baseUrl()}/waitlist/confirm/${entry.token}`;
  return sendSystemEmail({
    to: entry.email,
    subject: 'Confirm your spot on the Kruux waitlist',
    text: `Hi,

Click the link below to confirm your email and hold your spot on the Kruux waitlist:

${link}

Kruux chases late invoices for you. It drafts each reminder in the tone you use with that client and stops the day they pay. We'll email you once when early access opens.

If you didn't ask to join, ignore this email and you won't hear from us again.

To leave the waitlist at any time: ${baseUrl()}/waitlist/leave/${entry.token}

Kruux`,
  });
}

router.post('/waitlist', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  // Honeypot: real people never see or fill the "company" field.
  if (req.body.company) return reply(req, res, 200, { ok: true, message: 'Check your inbox for a link to confirm your email.' });
  if (!EMAIL_RE.test(email) || email.length > 254) {
    return reply(req, res, 400, { ok: false, message: 'Enter a full email address, like you@yourstudio.com.' });
  }
  if (limited(req.ip)) return reply(req, res, 429, { ok: false, message: 'Too many tries from this connection. Wait a few minutes, then try again.' });

  let entry = db.find('waitlist', (w) => w.email === email);
  if (!entry) {
    entry = db.insert('waitlist', {
      email,
      token: crypto.randomBytes(24).toString('base64url'),
      confirmed: false,
      confirmedAt: null,
      source: String(req.body.source || '').slice(0, 40),
      referrer: String(req.get('referer') || '').slice(0, 300),
      lastSentAt: null,
    });
  }
  // Same answer whether or not the address was already on the list, so the form can't be used to look people up.
  const message = 'Check your inbox for a link to confirm your email.';
  if (entry.confirmed) return reply(req, res, 200, { ok: true, message });
  if (entry.lastSentAt && Date.now() - Date.parse(entry.lastSentAt) < RESEND_AFTER_MS) return reply(req, res, 200, { ok: true, message });
  try {
    await confirmEmail(entry);
    db.update('waitlist', entry.id, { lastSentAt: new Date().toISOString() });
  } catch (e) {
    console.error('[waitlist] confirmation email failed:', e.message);
    return reply(req, res, 502, { ok: false, message: 'We couldn’t send the confirmation email just now. Try again in a minute.' });
  }
  return reply(req, res, 200, { ok: true, message });
});

const byToken = (token) => (typeof token === 'string' && token.length >= 20 ? db.find('waitlist', (w) => w.token === token) : null);
const gone = (res) => res.status(404).send(V.waitlistNotice({
  title: 'This link has expired',
  message: 'The address may have left the waitlist already. You can join again from the home page.',
  ok: false,
}));

router.get('/waitlist/confirm/:token', (req, res) => {
  const entry = byToken(req.params.token);
  if (!entry) return gone(res);
  if (entry.confirmed) return res.send(V.waitlistNotice({ title: 'You’re on the list', message: `${entry.email} is confirmed. We’ll email you once when early access opens.`, ok: true }));
  res.send(V.waitlistAction({ kind: 'confirm', email: entry.email, token: entry.token }));
});

router.post('/waitlist/confirm/:token', async (req, res) => {
  const entry = byToken(req.params.token);
  if (!entry) return gone(res);
  if (!entry.confirmed) {
    db.update('waitlist', entry.id, { confirmed: true, confirmedAt: new Date().toISOString() });
    const notify = process.env.WAITLIST_NOTIFY;
    if (notify) {
      const n = db.all('waitlist', (w) => w.confirmed).length;
      sendSystemEmail({ to: notify, subject: `Waitlist: ${entry.email} confirmed (${n} total)`, text: `${entry.email} confirmed their spot.\nSource: ${entry.source || 'unknown'}\nConfirmed sign-ups so far: ${n}\n\n${baseUrl()}/admin/waitlist` })
        .catch((e) => console.error('[waitlist] owner notice failed:', e.message));
    }
  }
  res.send(V.waitlistNotice({ title: 'You’re on the list', message: `${entry.email} is confirmed. We’ll email you once when early access opens.`, ok: true }));
});

router.get('/waitlist/leave/:token', (req, res) => {
  const entry = byToken(req.params.token);
  if (!entry) return gone(res);
  res.send(V.waitlistAction({ kind: 'leave', email: entry.email, token: entry.token }));
});

router.post('/waitlist/leave/:token', (req, res) => {
  const entry = byToken(req.params.token);
  if (!entry) return gone(res);
  db.remove('waitlist', (w) => w.id === entry.id);
  res.send(V.waitlistNotice({ title: 'You’ve left the waitlist', message: `We deleted ${entry.email}. You won’t hear from us.`, ok: true }));
});

// ---------------- Owner view ----------------
// HTTP Basic auth with ADMIN_PASSWORD (any username). Without ADMIN_PASSWORD these pages don't exist.
function requireAdmin(req, res, next) {
  const pass = process.env.ADMIN_PASSWORD;
  if (!pass) return res.status(404).send(V.errorPage(null, 404, 'Page not found'));
  const [scheme, encoded] = String(req.get('authorization') || '').split(' ');
  const given = scheme === 'Basic' && encoded ? Buffer.from(encoded, 'base64').toString().split(':').slice(1).join(':') : '';
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(pass).digest();
  if (given && crypto.timingSafeEqual(a, b)) return next();
  res.set('WWW-Authenticate', 'Basic realm="Kruux admin", charset="UTF-8"').status(401).send('Sign in to see the waitlist.');
}

const sorted = () => db.all('waitlist').sort((x, y) => y.createdAt.localeCompare(x.createdAt));

router.get('/admin/waitlist', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store').send(V.waitlistAdmin({ entries: sorted() }));
});

router.get('/admin/waitlist.csv', requireAdmin, (req, res) => {
  const cell = (v) => {
    const s = String(v ?? '');
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // stop spreadsheet formula injection
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const rows = [['email', 'confirmed', 'joined_at', 'confirmed_at', 'source', 'referrer']]
    .concat(sorted().map((w) => [w.email, w.confirmed ? 'yes' : 'no', w.createdAt, w.confirmedAt || '', w.source, w.referrer]));
  res.set('Content-Type', 'text/csv; charset=utf-8')
    .set('Content-Disposition', 'attachment; filename="kruux-waitlist.csv"')
    .set('Cache-Control', 'no-store')
    .send(rows.map((r) => r.map(cell).join(',')).join('\n') + '\n');
});

module.exports = router;
