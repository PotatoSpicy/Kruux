// The reminder engine: decides which invoices need a reminder today, drafts it, and (optionally) sends it.
const db = require('./db');
const { today, addDays } = require('./dates');
const { draftReminder } = require('./ai');
const { sendReminder } = require('./mailer');
const plans = require('./plans');
const integrations = require('./integrations');

const { DEFAULT_SEQUENCE } = plans;

// Index of the furthest step whose date has arrived, or -1.
function currentStep(sequence, dueDate, on = today()) {
  let idx = -1;
  sequence.forEach((s, i) => { if (addDays(dueDate, s.offset) <= on) idx = i; });
  return idx;
}

function nextStepDate(user, inv) {
  const seq = plans.sequenceFor(user);
  const sent = db.all('reminders', (r) => r.invoiceId === inv.id).map((r) => r.step);
  const maxDone = sent.length ? Math.max(...sent) : -1;
  const next = seq.findIndex((s, i) => i > maxDone && addDays(inv.dueDate, s.offset) > today());
  return next === -1 ? null : { date: addDays(inv.dueDate, seq[next].offset), label: seq[next].label };
}

async function processInvoice(user, inv) {
  if (inv.status !== 'open' || inv.paused) return null;
  const client = db.get('clients', inv.clientId);
  if (!client || client.paused || !client.email) return null;
  const seq = plans.sequenceFor(user);
  const idx = currentStep(seq, inv.dueDate);
  if (idx < 0) return null;

  const existing = db.all('reminders', (r) => r.invoiceId === inv.id);
  if (existing.some((r) => r.step >= idx)) return null;
  // A newer step supersedes any draft that was never approved.
  for (const r of existing.filter((r) => r.status === 'draft')) db.update('reminders', r.id, { status: 'skipped', error: 'Superseded by a later step' });

  const history = existing.filter((r) => r.status === 'sent').sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  const draft = await draftReminder({ user, client, invoice: inv, step: seq[idx], history });
  const reminder = db.insert('reminders', {
    userId: user.id, invoiceId: inv.id, clientId: client.id, step: idx, stepLabel: seq[idx].label,
    status: 'draft', subject: draft.subject, body: draft.body, aiGenerated: draft.aiGenerated, scheduledFor: today(),
  });
  if (user.autoSend && plans.isPaid(user)) return sendReminder(reminder.id);
  return reminder;
}

// Invoices marked paid should never get the remaining drafts.
function cleanupSettled(userId) {
  for (const r of db.all('reminders', (x) => x.userId === userId && x.status === 'draft')) {
    const inv = db.get('invoices', r.invoiceId);
    if (!inv || inv.status !== 'open') db.update('reminders', r.id, { status: 'skipped', error: 'Invoice settled' });
  }
}

// Free accounts only run when the user clicks, and never sync (connections are a paid feature).
async function runForUser(user, { sync = true } = {}) {
  if (sync && plans.isPaid(user)) await integrations.syncAll(user.id);
  cleanupSettled(user.id);
  let created = 0;
  for (const inv of db.all('invoices', (i) => i.userId === user.id && i.status === 'open')) {
    try { if (await processInvoice(user, inv)) created++; }
    catch (e) { console.error(`[engine] invoice ${inv.number}:`, e.message); }
  }
  return created;
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    // The schedule is the paid plan's automatic follow-up; free accounts are skipped.
    for (const user of db.all('users', plans.isPaid)) await runForUser(user);
  } finally {
    running = false;
  }
}

function start() {
  const minutes = Number(process.env.SCHEDULER_MINUTES || 60);
  setTimeout(tick, 5000);
  setInterval(tick, minutes * 60 * 1000);
  console.log(`[engine] running every ${minutes} min`);
}

module.exports = { DEFAULT_SEQUENCE, currentStep, nextStepDate, processInvoice, runForUser, tick, start };
