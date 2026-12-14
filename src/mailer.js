const db = require('./db');
const plans = require('./plans');

let smtp;
function getSmtp() {
  if (!smtp) {
    const nodemailer = require('nodemailer');
    smtp = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  }
  return smtp;
}

function emailMode() {
  if (process.env.SMTP_HOST) return 'smtp';
  if (process.env.RESEND_API_KEY) return 'resend';
  return 'preview';
}

async function deliver({ userId, from, to, replyTo, subject, text }) {
  const mode = emailMode();
  if (mode === 'smtp') {
    const info = await getSmtp().sendMail({ from, to, replyTo, subject, text });
    return { provider: 'smtp', messageId: info.messageId };
  }
  if (mode === 'resend') {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], reply_to: replyTo, subject, text }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Resend ${res.status}: ${j.message || JSON.stringify(j)}`);
    return { provider: 'resend', messageId: j.id };
  }
  // Preview mode: nothing leaves the machine; the email shows in the in-app Outbox.
  const row = db.insert('outbox', { userId, from, to, replyTo, subject, text });
  return { provider: 'preview', messageId: row.id };
}

// Sends one reminder after re-checking that it should still go out.
async function sendReminder(reminderId) {
  const r = db.get('reminders', reminderId);
  if (!r || r.status === 'sent') return r;
  const inv = db.get('invoices', r.invoiceId);
  const client = inv && db.get('clients', inv.clientId);
  const user = db.get('users', r.userId);
  if (!inv || inv.status !== 'open') return db.update('reminders', r.id, { status: 'skipped', error: 'Invoice no longer open' });
  if (!client?.email) return db.update('reminders', r.id, { status: 'failed', error: 'Client has no email address' });
  const fromName = (user.fromName || user.businessName || user.name || 'Accounts').replace(/[<>"]/g, '');
  const fromAddr = process.env.EMAIL_FROM || 'reminders@example.com';
  try {
    const out = await deliver({
      userId: user.id,
      from: `"${fromName}" <${fromAddr}>`,
      to: client.email,
      replyTo: user.replyTo || user.email,
      subject: r.subject,
      text: plans.isPaid(user) ? r.body : r.body + plans.footer(),
    });
    return db.update('reminders', r.id, { status: 'sent', sentAt: new Date().toISOString(), provider: out.provider, messageId: out.messageId, error: null });
  } catch (e) {
    console.error('[mail] send failed:', e.message);
    return db.update('reminders', r.id, { status: 'failed', error: e.message });
  }
}

// Product email from Kruux itself (waitlist confirmations, owner notices), not from a user's business.
async function sendSystemEmail({ to, subject, text }) {
  const fromAddr = process.env.EMAIL_FROM || 'hello@example.com';
  const out = await deliver({ userId: null, from: `"Kruux" <${fromAddr}>`, to, replyTo: process.env.EMAIL_REPLY_TO || undefined, subject, text });
  if (out.provider === 'preview') console.log(`[mail:preview] to ${to}: ${subject}\n${text}\n`);
  return out;
}

module.exports = { sendReminder, sendSystemEmail, emailMode };
