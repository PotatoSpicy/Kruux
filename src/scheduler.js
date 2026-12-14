// The reminder engine: decides which invoices need a reminder today, drafts it, and (optionally) sends it.
const db = require('./db');
const { today, addDays, withTz } = require('./dates');
const { draftReminder } = require('./ai');
const { sendReminder, MAX_ATTEMPTS } = require('./mailer');
const plans = require('./plans');
const integrations = require('./integrations');
const digest = require('./digest');

const { DEFAULT_SEQUENCE } = plans;

// Index of the furthest step whose date has arrived, or -1.
function currentStep(sequence, dueDate, on = today()) {
  let idx = -1;
  sequence.forEach((s, i) => { if (addDays(dueDate, s.offset) <= on) idx = i; });
  return idx;
}

// Reminders are matched to steps by timing (days from the due date), not by position,
// so adding, removing or reordering steps never stalls or repeats a reminder.
// Older reminders saved before `offset` existed are matched by label, then by position.
function reminderOffset(r, seq) {
  if (Number.isFinite(r.offset)) return r.offset;
  const label = String(r.stepLabel || '').replace(/ \(manual\)$/, '');
  const byLabel = seq.find((s) => s.label === label);
  if (byLabel) return byLabel.offset;
  return seq[r.step]?.offset ?? -Infinity;
}

// Failed sends don't count as done: they are retried, or superseded by a later step.
// Drafts dropped because the client answered (promised a date, said it's paid) don't count either:
// once the hold ends, that step is written again.
const counts = (r) => r.status !== 'failed' && !r.heldByClient;

function nextStepDate(user, inv) {
  const seq = plans.sequenceFor(user);
  const done = db.all('reminders', (r) => r.invoiceId === inv.id && counts(r)).map((r) => reminderOffset(r, seq));
  const maxDone = done.length ? Math.max(...done) : -Infinity;
  const next = seq.find((s) => s.offset > maxDone && addDays(inv.dueDate, s.offset) > today());
  if (!next) return null;
  let date = addDays(inv.dueDate, next.offset);
  // A promised payment date pushes the next reminder to the day after it.
  if (inv.promisedDate && inv.promisedDate >= date) date = addDays(inv.promisedDate, 1);
  return { date, label: next.label };
}

async function processInvoice(user, inv) {
  if (inv.status !== 'open' || inv.paused) return null;
  // The client promised a date on their invoice page: hold until the day after it.
  if (inv.promisedDate && inv.promisedDate >= today()) return null;
  const client = db.get('clients', inv.clientId);
  if (!client || client.paused || !client.email || client.bounced) return null;
  const seq = plans.sequenceFor(user);
  const idx = currentStep(seq, inv.dueDate);
  if (idx < 0) return null;
  const due = seq[idx].offset;

  const existing = db.all('reminders', (r) => r.invoiceId === inv.id);
  if (existing.some((r) => counts(r) && reminderOffset(r, seq) >= due)) return null;

  // The step that's due already failed to send: retry it rather than writing a second one.
  const failed = existing.find((r) => r.status === 'failed' && reminderOffset(r, seq) === due);
  if (failed) {
    if (!user.autoSend || !plans.isPaid(user) || (failed.attempts || 0) >= MAX_ATTEMPTS) return null;
    const out = await sendReminder(failed.id);
    return out?.status === 'sent' ? out : null;
  }

  // A newer step supersedes any draft that was never approved, and any older failed send.
  for (const r of existing.filter((r) => r.status === 'draft' || r.status === 'failed')) {
    db.update('reminders', r.id, { status: 'skipped', error: 'Superseded by a later step' });
  }

  const history = existing.filter((r) => r.status === 'sent').sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  const draft = await draftReminder({ user, client, invoice: inv, step: seq[idx], history });
  const reminder = db.insert('reminders', {
    userId: user.id, invoiceId: inv.id, clientId: client.id, step: idx, offset: due, stepLabel: seq[idx].label,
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

// One run per user at a time: the hourly tick and "Sync and check now" can overlap,
// and two runs would each draft (and auto-send) the same step.
const inFlight = new Set();
async function runForUser(user, opts) {
  if (inFlight.has(user.id)) return 0;
  inFlight.add(user.id);
  try { return await withTz(user.timezone, () => runUnlocked(user, opts)); } finally { inFlight.delete(user.id); }
}

// Free accounts only run when the user clicks, and never sync (connections are a paid feature).
async function runUnlocked(user, { sync = true } = {}) {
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
    // The Monday summary goes to everyone who hasn't switched it off, free plan included.
    for (const user of db.all('users', (u) => u.weeklyDigest !== false)) {
      try { await withTz(user.timezone, () => digest.maybeSend(user)); } catch (e) { console.error('[digest]', e.message); }
    }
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

module.exports = { DEFAULT_SEQUENCE, currentStep, nextStepDate, reminderOffset, processInvoice, runForUser, tick, start };
