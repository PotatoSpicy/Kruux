// Tests for the getting-paid features: client page, promises, bounces, password reset,
// rate limits, exports, the Monday summary, auto tone and late fees.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kruux-features-'));
process.env.DATA_FILE = path.join(tmp, 'kruux.db');
process.env.ENCRYPTION_KEY = 'features-test-key';
process.env.FAKE_TODAY = '2026-12-14'; // a Monday
for (const k of ['ANTHROPIC_API_KEY', 'SMTP_HOST', 'RESEND_API_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_PRICE_ID', 'BASE_URL']) process.env[k] = '';
process.env.RESEND_WEBHOOK_SECRET = 'whsec_' + Buffer.from('resend-test-secret').toString('base64');

const app = require('../src/server');
const db = require('../src/db');
const digest = require('../src/digest');
const insights = require('../src/insights');
const { draftReminder } = require('../src/ai');
const { toCsv } = require('../src/export');

let cookie = '';
let base;
async function req(method, url, form, headers = {}) {
  const res = await fetch(base + url, {
    method, redirect: 'manual',
    headers: { cookie, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...headers },
    body: form ? (typeof form === 'string' ? form : new URLSearchParams(form).toString()) : undefined,
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  return { status: res.status, location: res.headers.get('location'), text: await res.text(), headers: res.headers };
}
const ok = (m) => console.log('  ✓', m);

(async () => {
  const server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.PORT = String(server.address().port);

  await req('POST', '/signup', { name: 'Maya Chen', businessName: 'Chen Studio', email: 'maya@example.com', password: 'password123' });
  const user = db.find('users', (u) => u.email === 'maya@example.com');
  await req('POST', '/invoices/import', { csv: fs.readFileSync(path.join(__dirname, '..', 'public', 'sample.csv'), 'utf8') });
  await req('POST', '/run-now');
  const draft = db.find('reminders', (r) => r.status === 'draft' && db.get('invoices', r.invoiceId).number === 'INV-1001');
  const inv = db.get('invoices', draft.invoiceId);

  // Client page link in every reminder; the direct pay link stays too
  assert.ok(inv.portalToken && inv.portalToken.length >= 20, 'invoice got a client page token');
  assert.ok(draft.body.includes(`/p/${inv.portalToken}`), 'reminder links to the client page');
  assert.ok(draft.body.includes('https://pay.example.com/inv-1001'), 'direct payment link kept');
  const noLink = db.find('invoices', (i) => !i.paymentUrl && i.status === 'open');
  if (noLink) {
    const d = await draftReminder({ user, client: db.get('clients', noLink.clientId), invoice: noLink, step: { offset: 7, label: 'x', firmness: 3 }, history: [] });
    assert.ok(d.body.includes(`/p/${db.get('invoices', noLink.id).portalToken}`), 'invoices without a pay link point at the client page');
  }
  ok('reminders link to the client page and keep the direct payment link');

  // The client page: view, promise a date, and the engine holds until after it
  const saved = cookie; cookie = '';
  let r = await req('GET', `/p/${inv.portalToken}`);
  assert.strictEqual(r.status, 200);
  assert.ok(r.text.includes('Chen Studio') && r.text.includes('INV-1001') && r.text.includes('noindex'));
  assert.strictEqual((await req('GET', '/p/not-a-real-token-at-all-123')).status, 404);
  assert.ok(db.find('events', (e) => e.invoiceId === inv.id && e.kind === 'viewed'));
  r = await req('POST', `/p/${inv.portalToken}`, { action: 'promise', date: '2027-06-01' });
  assert.ok(r.text.includes('Choose a date between'), 'promise more than 60 days out is refused');
  r = await req('POST', `/p/${inv.portalToken}`, { action: 'promise', date: '2026-12-20', note: 'AP runs Fridays' });
  assert.ok(r.text.includes('Dec 20, 2026'));
  assert.strictEqual(db.get('invoices', inv.id).promisedDate, '2026-12-20');
  assert.strictEqual(db.get('reminders', draft.id).status, 'skipped', 'pending draft dropped after a promise');
  assert.ok(db.find('outbox', (o) => o.userId === user.id && /will pay invoice INV-1001 by/.test(o.subject)), 'owner told');
  cookie = saved;
  const scheduler = require('../src/scheduler');
  const before = db.count('reminders', (x) => x.invoiceId === inv.id);
  await scheduler.runForUser(db.get('users', user.id));
  assert.strictEqual(db.count('reminders', (x) => x.invoiceId === inv.id), before, 'no reminder while the promise stands');
  process.env.FAKE_TODAY = '2026-12-21';
  await scheduler.runForUser(db.get('users', user.id));
  assert.strictEqual(db.count('reminders', (x) => x.invoiceId === inv.id && x.status === 'draft'), 1, 'reminders resume the day after the promised date');
  process.env.FAKE_TODAY = '2026-12-14';
  ok('client page: promise a date, owner is told, reminders hold until the day after');

  // "I've paid" pauses; "question" needs a message and pauses
  const inv2 = db.find('invoices', (i) => i.number === 'INV-1002');
  const { urlFor } = require('../src/portal');
  urlFor(inv2);
  cookie = '';
  r = await req('POST', `/p/${db.get('invoices', inv2.id).portalToken}`, { action: 'paid', note: 'Sent by ACH on the 12th' });
  assert.ok(r.text.includes('Reminders about this invoice have stopped'));
  assert.ok(db.get('invoices', inv2.id).paused && db.get('invoices', inv2.id).clientSaysPaidAt);
  r = await req('POST', `/p/${db.get('invoices', inv2.id).portalToken}`, { action: 'question', note: '' });
  assert.ok(r.text.includes('Type your question'));
  cookie = saved;
  r = await req('GET', '/dashboard');
  assert.ok(r.text.includes('Your clients replied') && r.text.includes('Sent by ACH on the 12th'));
  await req('POST', `/invoices/${inv2.id}/paid`, { paidOn: '2026-12-12' });
  const paid2 = db.get('invoices', inv2.id);
  assert.strictEqual(paid2.paidAt.slice(0, 10), '2026-12-12');
  assert.ok(!paid2.clientSaysPaidAt && !paid2.paused);
  await req('POST', '/events/seen');
  assert.ok(!(await req('GET', '/dashboard')).text.includes('Your clients replied'));
  ok("client says it's paid: reminders pause, dashboard shows it, owner confirms with the real date");

  // Bounce webhook: signed by Svix, flags the client, stops their reminders
  db.update('reminders', db.find('reminders', (x) => x.invoiceId === inv.id && x.status === 'draft').id, { status: 'sent', sentAt: new Date().toISOString(), messageId: 'msg_123' });
  const body = JSON.stringify({ type: 'email.bounced', data: { email_id: 'msg_123', bounce: { message: 'Mailbox does not exist' } } });
  const sign = (id, ts, payload) => 'v1,' + crypto.createHmac('sha256', Buffer.from('resend-test-secret')).update(`${id}.${ts}.${payload}`).digest('base64');
  const ts = String(Math.floor(Date.now() / 1000));
  r = await req('POST', '/webhooks/email', body, { 'content-type': 'application/json', 'svix-id': 'evt_1', 'svix-timestamp': ts, 'svix-signature': 'v1,AAAA' });
  assert.strictEqual(r.status, 400, 'bad signature refused');
  r = await req('POST', '/webhooks/email', body, { 'content-type': 'application/json', 'svix-id': 'evt_1', 'svix-timestamp': ts, 'svix-signature': sign('evt_1', ts, body) });
  assert.strictEqual(r.status, 200);
  const bounced = db.get('clients', inv.clientId);
  assert.ok(bounced.bounced && /does not exist/.test(bounced.bounceReason));
  assert.ok((await req('GET', '/clients')).text.includes('bounced'));
  await req('POST', `/clients/${bounced.id}`, { name: bounced.name, email: 'new@client.example', tone: 'warm' });
  assert.ok(!db.get('clients', bounced.id).bounced, 'a new address clears the bounce');
  ok('bounced emails are verified, flag the client, and a new address clears it');

  // Auto tone from payment history, and late fees only when switched on
  const c = db.get('clients', inv.clientId);
  for (const [n, late] of [['H-1', 20], ['H-2', 25]]) {
    db.insert('invoices', { userId: user.id, clientId: c.id, number: n, amount: 100, currency: 'USD', dueDate: '2026-10-01', status: 'paid', paidAt: `2026-10-${String(1 + late).padStart(2, '0')}T12:00:00Z`, source: 'manual' });
  }
  assert.strictEqual(insights.autoTone(c.id).tone, 'direct');
  await req('POST', `/clients/${c.id}`, { name: c.name, email: c.email, tone: 'auto' });
  assert.strictEqual(db.get('clients', c.id).tone, 'auto');
  const step5 = { offset: 30, label: 'Final reminder', firmness: 5 };
  const late = { ...db.get('invoices', inv.id), dueDate: '2026-11-01' };
  let d = await draftReminder({ user: db.get('users', user.id), client: db.get('clients', c.id), invoice: late, step: step5, history: [{}] });
  assert.ok(d.body.startsWith('Hello') || d.body.startsWith('Hi'), 'draft written');
  assert.ok(!/late fee/i.test(d.body), 'no fee unless switched on');
  await req('POST', '/settings/payments', { clientPage: 'on', weeklyDigest: 'on', lateFeeOn: 'on', lateFeeValue: '1.5', lateFeeKind: 'percent', paymentInstructions: 'Bank: 123' });
  d = await draftReminder({ user: db.get('users', user.id), client: db.get('clients', c.id), invoice: late, step: step5, history: [{}] });
  assert.ok(/late fee of 1\.5%/.test(d.body), 'fee mentioned on a firm step once switched on');
  d = await draftReminder({ user: db.get('users', user.id), client: db.get('clients', c.id), invoice: late, step: { offset: 1, label: 'x', firmness: 2 }, history: [{}] });
  assert.ok(!/late fee/i.test(d.body), 'never on a gentle step');
  ok('auto tone follows payment history; late fee only when on, overdue and firm');

  // Exports
  r = await req('GET', '/export/invoices.csv');
  assert.ok(r.headers.get('content-type').includes('text/csv') && r.text.startsWith('invoice_number,client'));
  assert.ok(r.text.includes('INV-1002') && r.text.includes('2026-12-12'));
  assert.strictEqual(toCsv([{ a: '=HYPERLINK("x")', b: '-5' }]), 'a,b\r\n"\'=HYPERLINK(""x"")",-5\r\n', 'formulas defused, negatives kept');
  assert.ok((await req('GET', '/export/reminders.csv')).text.startsWith('invoice_number,client,step'));
  ok('CSV exports of invoices and reminders, safe to open in a spreadsheet');

  // Monday summary: once a week, Monday only
  const m = digest.build(db.get('users', user.id), '2026-12-14');
  assert.ok(m && /outstanding|to review/.test(m.subject) && m.text.includes("You're owed"));
  assert.strictEqual(await digest.maybeSend(db.get('users', user.id), '2026-12-15'), false, 'not on Tuesday');
  assert.strictEqual(await digest.maybeSend(db.get('users', user.id), '2026-12-14'), true);
  assert.strictEqual(await digest.maybeSend(db.get('users', user.id), '2026-12-14'), false, 'not twice');
  assert.ok(db.find('outbox', (o) => o.userId === user.id && /Your week in Kruux/.test(o.subject)));
  ok('the Monday summary goes out once a week');

  // Dashboard cash panel
  r = await req('GET', '/dashboard');
  assert.ok(r.text.includes('How late your unpaid invoices are') && r.text.includes('Expected in the next 7 days'));
  ok('dashboard shows aging, expected cash and recovered totals');

  // Password reset
  cookie = '';
  r = await req('POST', '/forgot', { email: 'maya@example.com' });
  assert.ok(r.text.includes('reset link is on its way'));
  r = await req('POST', '/forgot', { email: 'nobody@example.com' });
  assert.ok(r.text.includes('reset link is on its way'), 'same answer for unknown addresses');
  const mail = db.all('outbox', (o) => o.to === 'maya@example.com' && /Reset your Kruux password/.test(o.subject)).pop();
  const token = mail.text.match(/\/reset\/([\w-]+)/)[1];
  assert.strictEqual((await req('GET', '/reset/wrong-token')).status, 400);
  r = await req('POST', `/reset/${token}`, { password: 'short' });
  assert.ok(r.text.includes('at least 8'));
  r = await req('POST', `/reset/${token}`, { password: 'new-password-1' });
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await req('GET', `/reset/${token}`)).status, 400, 'link works once');
  cookie = '';
  r = await req('POST', '/login', { email: 'maya@example.com', password: 'new-password-1' });
  assert.strictEqual(r.location, '/dashboard');
  ok('password reset: one-time link, same answer for unknown emails');

  // Login rate limit
  cookie = '';
  let last;
  for (let i = 0; i < 11; i++) last = await req('POST', '/login', { email: 'maya@example.com', password: 'wrong-password' });
  assert.strictEqual(last.status, 429);
  ok('login attempts are rate limited');

  server.close();
  console.log('\nAll feature tests passed.');
  process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
