// Delivery problems reported by the email provider. Resend posts bounces and spam complaints here
// (signed with Svix). A bounced address is flagged on the client, its reminders stop, and the
// owner sees it on the dashboard and in the Monday summary.
//
// Set up: in Resend, add a webhook to {BASE_URL}/webhooks/email for email.bounced and
// email.complained, and put its signing secret in RESEND_WEBHOOK_SECRET.
const crypto = require('crypto');
const db = require('./db');

function verify(req) {
  const secret = process.env.RESEND_WEBHOOK_SECRET || '';
  if (!secret) return false;
  const id = req.get('svix-id');
  const ts = req.get('svix-timestamp');
  const sigs = (req.get('svix-signature') || '').split(' ').map((s) => s.split(',')[1]).filter(Boolean);
  if (!id || !ts || !sigs.length || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.${req.body.toString('utf8')}`).digest();
  return sigs.some((s) => {
    const got = Buffer.from(s, 'base64');
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
}

function handle(req, res) {
  if (!verify(req)) return res.status(400).send('bad signature');
  let event;
  try { event = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).send('bad json'); }
  const kind = { 'email.bounced': 'bounce', 'email.complained': 'complaint' }[event.type];
  if (!kind) return res.json({ ok: true, ignored: event.type });
  const messageId = event.data?.email_id;
  const reminder = messageId && db.find('reminders', (r) => r.messageId === messageId);
  if (!reminder) return res.json({ ok: true, unmatched: true });
  const reason = kind === 'bounce' ? (event.data?.bounce?.message || 'The address bounced') : 'The recipient marked the email as spam';
  db.update('reminders', reminder.id, { delivery: kind, deliveryNote: reason });
  const client = db.get('clients', reminder.clientId);
  if (client && !client.bounced) {
    db.update('clients', client.id, { bounced: true, bounceReason: reason, bouncedEmail: client.email });
    const invoice = db.get('invoices', reminder.invoiceId);
    db.insert('events', { userId: reminder.userId, invoiceId: reminder.invoiceId, clientId: client.id, kind: 'bounce', note: reason, seen: false });
    if (invoice) for (const r of db.all('reminders', (x) => x.clientId === client.id && x.status === 'draft')) db.update('reminders', r.id, { status: 'skipped', error: 'Client email bounced' });
  }
  res.json({ ok: true });
}

module.exports = { handle, verify };
