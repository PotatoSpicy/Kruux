// The client's side: a private page per invoice, linked from every reminder.
// The client sees what's owed and how to pay, and can answer in one click:
//   "I've paid"            -> reminders pause and the owner is asked to confirm
//   "I'll pay by <date>"   -> reminders hold until the day after that date
//   "I have a question"    -> the message goes to the owner, and reminders pause
// Every answer is logged as an event, shown on the dashboard and emailed to the owner.
const crypto = require('crypto');
const express = require('express');
const db = require('./db');
const { today, addDays, normalizeDate, pretty, daysBetween } = require('./dates');
const { money } = require('./format');
const { sendSystemEmail } = require('./mailer');
const { limiter } = require('./ratelimit');

const router = express.Router();
const baseUrl = () => (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
const MAX_PROMISE_DAYS = 60;

function tokenFor(invoice) {
  if (invoice.portalToken) return invoice.portalToken;
  const token = crypto.randomBytes(18).toString('base64url');
  db.update('invoices', invoice.id, { portalToken: token });
  invoice.portalToken = token;
  return token;
}
const urlFor = (invoice) => `${baseUrl()}/p/${tokenFor(invoice)}`;

const byToken = (token) => (token && token.length >= 20 ? db.find('invoices', (i) => i.portalToken === token) : null);

function logEvent({ invoice, kind, note = '', date = null }) {
  return db.insert('events', { userId: invoice.userId, invoiceId: invoice.id, clientId: invoice.clientId, kind, note, date, seen: false });
}

async function tellOwner(invoice, subject, line) {
  const user = db.get('users', invoice.userId);
  if (!user) return;
  try {
    await sendSystemEmail({
      to: user.replyTo || user.email,
      userId: user.id,
      subject,
      text: `${line}\n\nOpen the invoice in Kruux: ${baseUrl()}/invoices/${invoice.id}\n\nKruux`,
    });
  } catch (e) { console.error('[portal] owner notice failed:', e.message); }
}

// A reminder that's waiting for review is stale once the client has answered.
function holdDrafts(invoice, why) {
  for (const r of db.all('reminders', (x) => x.invoiceId === invoice.id && x.status === 'draft')) {
    db.update('reminders', r.id, { status: 'skipped', error: why, heldByClient: true });
  }
}

const respondLimit = limiter({ windowMs: 60 * 60 * 1000, max: 20 });

function page(res, invoice, { done = '', err = '' } = {}) {
  const V = require('./views');
  const user = db.get('users', invoice.userId) || {};
  const client = db.get('clients', invoice.clientId) || {};
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');
  res.send(V.clientPage({
    invoice, user, client, done, err,
    from: user.businessName || user.fromName || user.name || 'Your supplier',
    amount: money(invoice.amount, invoice.currency),
    due: pretty(invoice.dueDate),
    daysLate: daysBetween(invoice.dueDate, today()),
    maxPromise: addDays(today(), MAX_PROMISE_DAYS),
    minPromise: today(),
  }));
}

router.get('/p/:token', (req, res) => {
  const inv = byToken(req.params.token);
  if (!inv) return res.status(404).send(require('./views').errorPage(null, 404, 'This invoice link is not valid any more.'));
  if (!inv.portalViewedAt) {
    db.update('invoices', inv.id, { portalViewedAt: new Date().toISOString() });
    logEvent({ invoice: inv, kind: 'viewed' });
  }
  page(res, inv);
});

router.post('/p/:token', async (req, res) => {
  const inv = byToken(req.params.token);
  if (!inv) return res.status(404).send(require('./views').errorPage(null, 404, 'This invoice link is not valid any more.'));
  if (respondLimit(req.ip + inv.id)) return page(res.status(429), inv, { err: 'Too many answers in a short time. Please try again later.' });
  if (inv.status !== 'open') return page(res, inv, { done: 'This invoice is already settled. Thank you!' });
  const client = db.get('clients', inv.clientId) || {};
  const note = String(req.body?.note || '').trim().slice(0, 1000);
  const label = `${client.name || 'Your client'} (invoice ${inv.number}, ${money(inv.amount, inv.currency)})`;

  if (req.body?.action === 'paid') {
    db.update('invoices', inv.id, { clientSaysPaidAt: new Date().toISOString(), paused: true });
    holdDrafts(inv, 'Client says it is paid');
    logEvent({ invoice: inv, kind: 'paid_claim', note });
    await tellOwner(inv, `${client.name || 'A client'} says invoice ${inv.number} is paid`,
      `${label} says they've paid.${note ? `\n\nTheir note: "${note}"` : ''}\n\nReminders for this invoice are paused. Mark it paid once the money arrives, or resume reminders if it doesn't.`);
    return page(res, inv, { done: 'Thanks for letting us know. Reminders about this invoice have stopped.' });
  }

  if (req.body?.action === 'promise') {
    const date = normalizeDate(req.body?.date);
    if (!date || date < today() || date > addDays(today(), MAX_PROMISE_DAYS)) return page(res, inv, { err: `Choose a date between today and ${pretty(addDays(today(), MAX_PROMISE_DAYS))}.` });
    db.update('invoices', inv.id, { promisedDate: date });
    holdDrafts(inv, `Client promised payment by ${date}`);
    logEvent({ invoice: inv, kind: 'promise', date, note });
    await tellOwner(inv, `${client.name || 'A client'} will pay invoice ${inv.number} by ${pretty(date)}`,
      `${label} says they'll pay by ${pretty(date)}.${note ? `\n\nTheir note: "${note}"` : ''}\n\nKruux holds reminders until then, and picks up again the day after if it's still unpaid.`);
    return page(res, inv, { done: `Thanks. We've noted payment by ${pretty(date)}, and won't send reminders before then.` });
  }

  if (req.body?.action === 'question') {
    if (!note) return page(res, inv, { err: 'Type your question or what needs fixing, so it can be sorted out.' });
    db.update('invoices', inv.id, { paused: true });
    holdDrafts(inv, 'Client asked a question');
    logEvent({ invoice: inv, kind: 'question', note });
    await tellOwner(inv, `Question about invoice ${inv.number} from ${client.name || 'a client'}`,
      `${label} wrote:\n\n"${note}"\n\nReminders for this invoice are paused until you resume them. Reply to them directly${client.email ? ` at ${client.email}` : ''}.`);
    return page(res, inv, { done: 'Thanks, your message was sent. Reminders are paused while it gets sorted out.' });
  }

  page(res, inv, { err: 'Choose one of the options below.' });
});

module.exports = { router, tokenFor, urlFor, logEvent };
