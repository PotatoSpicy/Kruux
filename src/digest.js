// The Monday summary: one short email with what's owed, what came in, what clients said,
// and what's waiting for the owner. Sent once a week, on Monday in the owner's time zone.
const db = require('./db');
const { today, addDays, pretty } = require('./dates');
const { money, plural } = require('./format');
const insights = require('./insights');
const { sendSystemEmail } = require('./mailer');

const baseUrl = () => (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
const isMonday = (d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 1;

function build(user, on = today()) {
  const weekAgo = addDays(on, -7);
  const clientName = (id) => db.get('clients', id)?.name || 'a client';
  const open = db.all('invoices', (i) => i.userId === user.id && i.status === 'open');
  if (!open.length && !db.count('invoices', (i) => i.userId === user.id)) return null; // nothing to report yet
  const age = insights.aging(user.id, on);
  const overdue = age.rows.filter((r) => r.key !== 'current').reduce((a, r) => a + r.amount, 0);
  const paidWeek = db.all('invoices', (i) => i.userId === user.id && i.status === 'paid' && (i.paidAt || '').slice(0, 10) > weekAgo);
  const sentWeek = db.count('reminders', (r) => r.userId === user.id && r.status === 'sent' && (r.sentAt || '').slice(0, 10) > weekAgo);
  const drafts = db.count('reminders', (r) => r.userId === user.id && r.status === 'draft');
  const events = db.all('events', (e) => e.userId === user.id && e.kind !== 'viewed' && (e.createdAt || '').slice(0, 10) > weekAgo);
  const exp = insights.expected(user.id, 7, on);
  const cur = age.cur;

  const lines = [];
  lines.push(open.length ? `You're owed ${money(age.total, cur)} across ${plural(open.length, 'invoice')}, and ${money(overdue, cur)} of it is overdue.` : 'Nothing is outstanding. Nice.');
  if (paidWeek.length) lines.push(`Paid this week: ${money(paidWeek.reduce((a, i) => a + i.amount, 0), paidWeek[0].currency)} from ${plural(paidWeek.length, 'invoice')}.`);
  if (sentWeek) lines.push(`Kruux sent ${plural(sentWeek, 'reminder')} this week.`);
  if (exp.promisedN + exp.dueN > 0) lines.push(`Expected in the next 7 days: ${money(exp.promisedN + exp.dueN, exp.cur)}${exp.promised.length ? ` (${money(exp.promisedN, exp.cur)} of it promised by clients)` : ''}.`);
  const said = events.map((e) => `- ${clientName(e.clientId)}: ${{ paid_claim: 'says they paid', promise: `will pay by ${pretty(e.date)}`, question: `asked "${(e.note || '').slice(0, 80)}"`, bounce: 'email address bounced' }[e.kind] || e.kind}`);
  if (said.length) lines.push(`What clients said:\n${said.join('\n')}`);
  const oldest = age.rows.find((r) => r.key === 'd90' && r.count) || age.rows.find((r) => r.key === 'd61_90' && r.count);
  if (oldest) lines.push(`${plural(oldest.count, 'invoice')} ${oldest.count === 1 ? 'is' : 'are'} ${oldest.label.toLowerCase()}. Those may need a phone call rather than another email.`);
  if (drafts) lines.push(`${plural(drafts, 'reminder')} ${drafts === 1 ? 'is' : 'are'} waiting for your review.`);

  return {
    subject: drafts ? `Your week in Kruux: ${plural(drafts, 'reminder')} to review` : `Your week in Kruux: ${money(age.total, cur)} outstanding`,
    text: `Hi${user.name ? ' ' + user.name.split(' ')[0] : ''},\n\n${lines.join('\n\n')}\n\nOpen your dashboard: ${baseUrl()}/dashboard\n\nYou get this every Monday. Switch it off under Settings.\n\nKruux`,
  };
}

async function maybeSend(user, on = today()) {
  if (user.weeklyDigest === false || !isMonday(on) || (user.lastDigestOn && user.lastDigestOn >= addDays(on, -6))) return false;
  const msg = build(user, on);
  db.update('users', user.id, { lastDigestOn: on }); // mark first, so a failure doesn't send twice
  if (!msg) return false;
  await sendSystemEmail({ to: user.email, userId: user.id, ...msg });
  return true;
}

module.exports = { build, maybeSend, isMonday };
