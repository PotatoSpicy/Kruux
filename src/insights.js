// Numbers about getting paid: aging, how late each client usually pays, what's expected soon,
// and the tone a client's own payment history suggests.
const db = require('./db');
const { today, addDays, daysBetween } = require('./dates');

const BUCKETS = [
  { key: 'current', label: 'Not due yet', test: (d) => d <= 0 },
  { key: 'd1_30', label: '1–30 days late', test: (d) => d >= 1 && d <= 30 },
  { key: 'd31_60', label: '31–60 days late', test: (d) => d >= 31 && d <= 60 },
  { key: 'd61_90', label: '61–90 days late', test: (d) => d >= 61 && d <= 90 },
  { key: 'd90', label: 'Over 90 days late', test: (d) => d > 90 },
];

// Open invoices grouped by how late they are. Amounts are summed per currency's main one (the most common).
function aging(userId, on = today()) {
  const open = db.all('invoices', (i) => i.userId === userId && i.status === 'open');
  const cur = mainCurrency(open);
  const rows = BUCKETS.map((b) => ({ key: b.key, label: b.label, count: 0, amount: 0 }));
  for (const inv of open) {
    if ((inv.currency || 'USD') !== cur) continue;
    const d = daysBetween(inv.dueDate, on);
    const i = BUCKETS.findIndex((b) => b.test(d));
    rows[i].count++;
    rows[i].amount += inv.amount;
  }
  return { cur, rows, total: rows.reduce((a, r) => a + r.amount, 0) };
}

function mainCurrency(list) {
  const n = {};
  for (const i of list) n[i.currency || 'USD'] = (n[i.currency || 'USD'] || 0) + 1;
  return Object.entries(n).sort((a, b) => b[1] - a[1])[0]?.[0] || 'USD';
}

// How many days after the due date a client's paid invoices were settled. Needs a paidAt date.
function paymentHistory(clientId) {
  const paid = db.all('invoices', (i) => i.clientId === clientId && i.status === 'paid' && i.paidAt && i.dueDate);
  const lateness = paid.map((i) => daysBetween(i.dueDate, i.paidAt.slice(0, 10)));
  if (!lateness.length) return { paidCount: 0, avgDaysLate: null, onTimeShare: null };
  const avg = lateness.reduce((a, d) => a + d, 0) / lateness.length;
  return { paidCount: lateness.length, avgDaysLate: Math.round(avg), onTimeShare: lateness.filter((d) => d <= 0).length / lateness.length };
}

// "Auto" tone: warm for clients who pay on time, neutral for a little late, direct for habitually late.
// With fewer than two paid invoices there isn't enough to go on, so it stays warm.
function autoTone(clientId) {
  const h = paymentHistory(clientId);
  if (h.paidCount < 2) return { tone: 'warm', reason: 'Not enough payment history yet, so Kruux starts warm.' };
  if (h.avgDaysLate <= 3) return { tone: 'warm', reason: `Usually pays on time (average ${describeLate(h.avgDaysLate)}).` };
  if (h.avgDaysLate <= 14) return { tone: 'neutral', reason: `Usually pays a little late (average ${describeLate(h.avgDaysLate)}).` };
  return { tone: 'direct', reason: `Usually pays late (average ${describeLate(h.avgDaysLate)}).` };
}

const describeLate = (d) => (d <= 0 ? `${-d} day${d === -1 ? '' : 's'} early or on time` : `${d} day${d === 1 ? '' : 's'} late`);

// The tone actually used for a client's next email.
function toneFor(client) {
  if (client.tone === 'auto') return autoTone(client.id).tone;
  return client.tone || 'warm';
}

// Money likely to arrive in the next `days`: invoices due in that window, and dates clients promised.
function expected(userId, days = 7, on = today()) {
  const end = addDays(on, days);
  const open = db.all('invoices', (i) => i.userId === userId && i.status === 'open');
  const cur = mainCurrency(open);
  const promised = open.filter((i) => i.promisedDate && i.promisedDate >= on && i.promisedDate <= end);
  const due = open.filter((i) => !i.promisedDate && i.dueDate >= on && i.dueDate <= end);
  const sum = (l) => l.filter((i) => (i.currency || 'USD') === cur).reduce((a, i) => a + i.amount, 0);
  return { cur, promised, due, promisedN: sum(promised), dueN: sum(due) };
}

// Across all paid invoices: average days late, and the share settled after Kruux sent a reminder.
function overview(userId) {
  const paid = db.all('invoices', (i) => i.userId === userId && i.status === 'paid' && i.paidAt && i.dueDate);
  const late = paid.map((i) => daysBetween(i.dueDate, i.paidAt.slice(0, 10)));
  const reminded = new Set(db.all('reminders', (r) => r.userId === userId && r.status === 'sent').map((r) => r.invoiceId));
  const afterReminder = paid.filter((i) => reminded.has(i.id));
  const cur = mainCurrency(paid);
  return {
    paidCount: paid.length,
    avgDaysLate: late.length ? Math.round(late.reduce((a, d) => a + d, 0) / late.length) : null,
    recoveredCount: afterReminder.length,
    recoveredN: afterReminder.filter((i) => (i.currency || 'USD') === cur).reduce((a, i) => a + i.amount, 0),
    cur,
  };
}

module.exports = { aging, paymentHistory, autoTone, toneFor, expected, overview, describeLate, mainCurrency, BUCKETS };
