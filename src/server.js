require('dotenv').config({ quiet: true });
const path = require('path');
const express = require('express');
const db = require('./db');
const auth = require('./auth');
const V = require('./views');
const billing = require('./billing');
const scheduler = require('./scheduler');
const integrations = require('./integrations');
const { importCsv, upsertInvoice, parseAmount } = require('./importer');
const { sendReminder, emailMode } = require('./mailer');
const { draftReminder, templateDraft, buildContext, money, TONES } = require('./ai');
const { today, addDays, daysBetween, normalizeDate, pretty, withTz, validTz } = require('./dates');
const { consumeState } = require('./integrations/oauth');
const waitlist = require('./waitlist');
const plans = require('./plans');
const config = require('./config');
const { landingDemo } = require('./demo');
const insights = require('./insights');
const portal = require('./portal');
const { toCsv } = require('./export');

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.disable('x-powered-by');
// Hosts like Render, Railway and Fly put one proxy in front of the app. Without this every visitor
// shares the proxy's IP, and the waitlist's per-IP limit would block everyone at once.
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? (config.isProduction() ? 1 : 0)));
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (config.isProduction()) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  next();
});
// Landing-only deployments answer the landing page, waitlist and owner view, and nothing else.
app.use((req, res, next) => {
  if (!config.landingOnly() || config.isLandingPath(req.path)) return next();
  res.status(404).send(V.errorPage(null, 404, 'That page does not exist.'));
});
app.get('/healthz', (req, res) => res.type('text').send('ok'));
app.get('/robots.txt', (req, res) => {
  const base = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const app = ['/admin/', '/waitlist/', ...(config.landingOnly() ? [] : ['/dashboard', '/invoices', '/clients', '/reminders', '/outbox', '/settings', '/billing', '/integrations', '/login'])];
  res.type('text/plain').send(`User-agent: *\n${app.map((p) => `Disallow: ${p}`).join('\n')}\n\nSitemap: ${base}/sitemap.xml\n`);
});
app.post('/billing/webhook', express.raw({ type: 'application/json' }), billing.webhook);
app.post('/webhooks/email', express.raw({ type: '*/*', limit: '1mb' }), require('./email-events').handle);
app.use(express.urlencoded({ extended: false, limit: '5mb' }));
app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: config.isProduction() ? '1d' : 0 }));
// three.js for the landing-page background, served from our own origin (no CDN).
app.use('/static/three', express.static(path.join(__dirname, '..', 'node_modules', 'three', 'build'), { maxAge: '7d' }));

// ---------------- Search engines ----------------
const PUBLIC_PAGES = ['/', '/payment-reminder-email-templates', '/signup', '/privacy'];
const siteUrl = (req) => (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
app.get('/sitemap.xml', (req, res) => {
  const pages = config.landingOnly() ? ['/', '/privacy'] : PUBLIC_PAGES;
  const urls = pages.map((p) => `<url><loc>${siteUrl(req)}${p}</loc></url>`).join('');
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`);
});
// Signed-in pages, login and errors are never indexed (pages also carry a robots meta tag).
app.use((req, res, next) => {
  if (!PUBLIC_PAGES.includes(req.path)) res.setHeader('X-Robots-Tag', 'noindex');
  next();
});
app.use(auth.loadUser);
// Dates on every page follow the signed-in user's time zone.
app.use((req, res, next) => withTz(req.user?.timezone, next));
app.use((req, res, next) => {
  if (req.user) req.user = { ...req.user, draftCount: db.all('reminders', (r) => r.userId === req.user.id && r.status === 'draft').length };
  next();
});

app.use(waitlist);
app.use(require('./account'));
app.use(require('./portal').router);

const requireUser = (req, res, next) => (req.user ? next() : res.redirect('/login'));
const back = (res, to, msg, isErr = false) => res.redirect(`${to}${to.includes('?') ? '&' : '?'}${isErr ? 'err' : 'msg'}=${encodeURIComponent(msg)}`);
const flash = (req) => ({ msg: req.query.msg, err: req.query.err });

function own(table, req) {
  const row = db.get(table, req.params.id);
  if (!row || row.userId !== req.user.id) {
    const e = new Error('Not found');
    e.status = 404;
    throw e;
  }
  return row;
}

function planBanner(user) {
  if (plans.isPaid(user)) return '';
  return V.freeBanner({ open: plans.openInvoiceCount(user.id), limit: plans.FREE_OPEN_INVOICES, price: plans.PRICE });
}

// What Kruux has done for this account so far: shown on the billing page and dashboard.
function results(user) {
  const sent = db.all('reminders', (r) => r.userId === user.id && r.status === 'sent');
  const remindedIds = new Set(sent.map((r) => r.invoiceId));
  const paid = db.all('invoices', (i) => i.userId === user.id && i.status === 'paid' && remindedIds.has(i.id));
  const waiting = db.all('reminders', (r) => r.userId === user.id && r.status === 'draft').length;
  return { sentCount: sent.length, paidCount: paid.length, paidN: paid.reduce((a, i) => a + i.amount, 0), cur: paid[0]?.currency || 'USD', waiting };
}
// Sends a free user to the billing page with a plain reason.
const paidOnly = (res, what) => back(res, '/billing', `${what} is part of the paid plan.`, true);

// ---------------- Auth ----------------
// The public templates page: the drafting engine's real output, with placeholders a reader can fill in.
function reminderTemplates() {
  const seq = scheduler.DEFAULT_SEQUENCE;
  const timing = (o) => (o < 0 ? `due in ${-o} days` : `${o} day${o === 1 ? '' : 's'} overdue`);
  return seq.map((step, i) => ({
    step,
    drafts: Object.fromEntries(Object.keys(TONES).map((tone) => [tone, templateDraft({
      tone_key: tone, firmness_1_to_5: step.firmness, invoice_number: '[invoice number]', amount: '[amount]',
      due_date: '[due date]', timing: timing(step.offset), client_contact_first_name: '[Name]', client_company: '[client company]',
      previous_reminders_sent: seq.slice(0, i).map((s) => ({ subject: s.label })),
      payment_link: '[payment link]', signature: '[Your name]\n[Business name]',
    })])),
  }));
}

app.get('/', (req, res) => (req.user && !config.landingOnly() ? res.redirect('/dashboard') : res.send(V.landing(landingDemo()))));
app.get('/privacy', (req, res) => res.send(V.privacyPage()));
app.get('/payment-reminder-email-templates', (req, res) => res.send(V.templatesPage({ templates: reminderTemplates() })));
app.get('/signup', (req, res) => res.send(V.authForm('signup')));
app.get('/login', (req, res) => res.send(V.authForm('login')));

app.post('/signup', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (password.length < 8) return res.send(V.authForm('signup', { err: 'Use at least 8 characters for your password.', email }));
  if (db.find('users', (u) => u.email === email)) return res.send(V.authForm('signup', { err: 'That email already has an account. Log in instead.', email }));
  const name = String(req.body.name || '').trim();
  const user = db.insert('users', {
    email, name, passHash: await auth.hashPassword(password),
    businessName: String(req.body.businessName || '').trim(), fromName: '', replyTo: '', signature: '',
    autoSend: false, sequence: scheduler.DEFAULT_SEQUENCE, plan: 'free', timezone: validTz(req.body.timezone) || '',
  });
  auth.startSession(res, user.id);
  back(res, '/invoices', 'Welcome! Add or import your open invoices to get started.');
});

app.post('/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const user = db.find('users', (u) => u.email === email);
  if (!user || !(await auth.checkPassword(String(req.body.password || ''), user.passHash))) {
    return res.send(V.authForm('login', { err: 'Email or password is incorrect.', email }));
  }
  // Accounts created before time zones existed pick theirs up from the browser.
  if (!user.timezone && validTz(req.body.timezone)) db.update('users', user.id, { timezone: req.body.timezone });
  auth.startSession(res, user.id);
  res.redirect('/dashboard');
});

app.post('/logout', (req, res) => { auth.endSession(req, res); res.redirect('/'); });

// ---------------- Dashboard ----------------
app.get('/dashboard', requireUser, (req, res) => {
  const u = req.user;
  const open = db.all('invoices', (i) => i.userId === u.id && i.status === 'open');
  const cur = open[0]?.currency || 'USD';
  const clientName = (id) => db.get('clients', id)?.name || '?';
  const since = addDays(today(), -30);
  const recovered = db.all('invoices', (i) => i.userId === u.id && i.status === 'paid' && (i.paidAt || '').slice(0, 10) >= since
    && db.find('reminders', (r) => r.invoiceId === i.id && r.status === 'sent'));
  const drafts = db.all('reminders', (r) => r.userId === u.id && (r.status === 'draft' || r.status === 'failed')).map((r) => {
    const inv = db.get('invoices', r.invoiceId);
    return { ...r, clientName: clientName(inv.clientId), invoiceNumber: inv.number };
  });
  const upcoming = open.filter((i) => !i.paused).map((i) => ({ ...i, clientName: clientName(i.clientId), ...scheduler.nextStepDate(u, i) }))
    .filter((i) => i.date).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 8);
  const recent = db.all('reminders', (r) => r.userId === u.id && r.status === 'sent').sort((a, b) => b.sentAt.localeCompare(a.sentAt)).slice(0, 8)
    .map((r) => ({ ...r, clientName: clientName(r.clientId) }));
  const total = (list) => list.reduce((a, i) => a + i.amount, 0);
  const draftInvoiceIds = new Set(drafts.map((d) => d.invoiceId));
  const points = open.map((i) => {
    const days = daysBetween(i.dueDate, today());
    const state = i.paused ? 'paused' : draftInvoiceIds.has(i.id) ? 'draft' : days > 0 ? 'overdue' : 'upcoming';
    const when = days > 0 ? `${days} days overdue` : days === 0 ? 'due today' : `due in ${-days} days`;
    return { days, amount: i.amount, state, href: `/invoices/${i.id}`, title: `${clientName(i.clientId)}, ${i.number}: ${money(i.amount, i.currency)}, ${when}` };
  });
  const events = db.all('events', (e) => e.userId === u.id && !e.seen && e.kind !== 'viewed')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10)
    .map((e) => ({ ...e, clientName: clientName(e.clientId), invoiceNumber: db.get('invoices', e.invoiceId)?.number || '' }));
  res.send(V.dashboard({
    paid: plans.isPaid(u), user: u, drafts, upcoming, recent, points, sequence: plans.sequenceFor(u),
    events, aging: insights.aging(u.id), expected: insights.expected(u.id, 7), overview: insights.overview(u.id),
    emailMode: emailMode(), banner: planBanner(u), ...flash(req),
    summary: { cur, outstandingN: total(open), overdueN: total(open.filter((i) => i.dueDate < today())), openCount: open.length, recoveredN: total(recovered) },
  }));
});

app.post('/events/seen', requireUser, (req, res) => {
  for (const e of db.all('events', (x) => x.userId === req.user.id && !x.seen)) db.update('events', e.id, { seen: true });
  back(res, '/dashboard', 'Cleared.');
});

app.post('/run-now', requireUser, async (req, res) => {
  const n = await scheduler.runForUser(req.user);
  const sent = req.user.autoSend && plans.isPaid(req.user);
  back(res, '/dashboard', n ? `${n} new reminder${n === 1 ? '' : 's'} ${sent ? 'sent' : 'drafted'}.` : 'All caught up. Nothing is due right now.');
});

// ---------------- Invoices ----------------
app.get('/invoices', requireUser, (req, res) => {
  const filter = ['open', 'overdue', 'paid', 'all'].includes(req.query.filter) ? req.query.filter : 'open';
  const t = today();
  const mine = db.all('invoices', (i) => i.userId === req.user.id);
  const counts = { open: 0, overdue: 0, paid: 0, all: mine.length };
  for (const i of mine) {
    if (i.status === 'paid') counts.paid++;
    else if (i.status === 'open') { counts.open++; if (i.dueDate < t) counts.overdue++; }
  }
  const invoices = db.all('invoices', (i) => i.userId === req.user.id && (
    filter === 'all' || (filter === 'paid' ? i.status === 'paid' : i.status === 'open' && (filter === 'open' || i.dueDate < t))))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
    .map((i) => {
      const c = db.get('clients', i.clientId) || {};
      const last = db.all('reminders', (r) => r.invoiceId === i.id && r.status === 'sent').sort((a, b) => b.sentAt.localeCompare(a.sentAt))[0];
      return { ...i, clientName: c.name, clientEmail: c.email, lastReminder: last ? `${last.stepLabel}, ${pretty(last.sentAt.slice(0, 10))}` : '' };
    });
  res.send(V.invoicesPage({ user: req.user, invoices, filter, counts, banner: planBanner(req.user), ...flash(req) }));
});

app.post('/invoices', requireUser, (req, res) => {
  const b = req.body;
  const r = upsertInvoice(req.user.id, {
    number: String(b.number || '').trim(), amount: parseAmount(b.amount), currency: String(b.currency || 'USD').toUpperCase().slice(0, 3),
    issueDate: normalizeDate(b.issueDate), dueDate: normalizeDate(b.dueDate), paymentUrl: String(b.paymentUrl || '').trim(), status: 'open',
    client: { name: String(b.clientName || '').trim(), email: String(b.clientEmail || '').trim().toLowerCase(), contactName: String(b.contactName || '').trim() },
  }, 'manual');
  if (r.startsWith('skipped:free plan')) return back(res, '/invoices', plans.LIMIT_MESSAGE, true);
  if (r.startsWith('skipped')) return back(res, '/invoices', `Couldn't add invoice: ${r.slice(8)}`, true);
  back(res, '/invoices', r === 'created' ? 'Invoice added.' : 'Invoice updated.');
});

app.post('/invoices/import', requireUser, (req, res) => {
  const r = importCsv(req.user.id, req.body.csv || '');
  const parts = [`${r.created} added`, `${r.updated} updated`];
  const limited = r.skipped.filter((x) => x.includes('free plan limit')).length;
  const other = r.skipped.filter((x) => !x.includes('free plan limit'));
  if (other.length) parts.push(`${other.length} skipped (${other.slice(0, 3).join('; ')}${other.length > 3 ? '...' : ''})`);
  if (limited) parts.push(`${limited} not added (the free plan tracks up to ${plans.FREE_OPEN_INVOICES} open invoices; upgrade for unlimited)`);
  back(res, '/invoices', `Import finished: ${parts.join(', ')}.`, !r.created && !r.updated);
});

app.get('/invoices/:id', requireUser, (req, res) => {
  const inv = own('invoices', req);
  const sequence = plans.sequenceFor(req.user);
  const reminders = db.all('reminders', (r) => r.invoiceId === inv.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const next = scheduler.nextStepDate(req.user, inv);
  const short = (d) => pretty(d).replace(/, \d{4}$/, '');
  const stepStates = sequence.map((s, i) => {
    const r = reminders.find((x) => !x.manual && scheduler.reminderOffset(x, sequence) === s.offset);
    const date = addDays(inv.dueDate, s.offset);
    if (r?.status === 'sent') return { state: 'sent', note: `Sent ${short(r.sentAt.slice(0, 10))}` };
    if (r) return { state: r.status, note: { draft: 'Waiting for review', skipped: 'Skipped', failed: 'Not sent' }[r.status] };
    if (inv.status !== 'open') return { state: 'later', note: '' };
    if (date <= today()) return { state: 'passed', note: 'Passed' };
    return { state: next && next.date === date ? 'next' : 'later', note: short(date) };
  });
  const days = daysBetween(inv.dueDate, today());
  const point = inv.status === 'open' ? {
    days, amount: 1, href: `/invoices/${inv.id}`, title: `${inv.number} today`,
    state: inv.paused ? 'paused' : reminders.some((r) => r.status === 'draft') ? 'draft' : days > 0 ? 'overdue' : 'upcoming',
  } : null;
  const events = db.all('events', (e) => e.invoiceId === inv.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const clientUrl = inv.status === 'open' && req.user.clientPage !== false ? portal.urlFor(inv) : '';
  res.send(V.invoiceDetail({ user: req.user, inv, client: db.get('clients', inv.clientId), reminders, sequence, stepStates, point, next, events, clientUrl, ...flash(req) }));
});

app.post('/invoices/:id/paid', requireUser, (req, res) => {
  const inv = own('invoices', req);
  const paidOn = normalizeDate(req.body?.paidOn);
  const paidAt = paidOn && paidOn <= today() ? `${paidOn}T12:00:00.000Z` : new Date().toISOString();
  db.update('invoices', inv.id, { status: 'paid', paidAt, closedNote: 'Marked paid', clientSaysPaidAt: null, paused: false });
  for (const r of db.all('reminders', (x) => x.invoiceId === inv.id && x.status === 'draft')) db.update('reminders', r.id, { status: 'skipped', error: 'Invoice paid' });
  back(res, `/invoices/${inv.id}`, 'Marked as paid. Reminders stopped.');
});
app.post('/invoices/:id/reopen', requireUser, (req, res) => {
  const inv = own('invoices', req);
  if (inv.status !== 'open' && !plans.hasRoomForOpenInvoice(req.user.id)) return back(res, `/invoices/${inv.id}`, plans.LIMIT_MESSAGE, true);
  db.update('invoices', inv.id, { status: 'open', paidAt: null, closedNote: null, clientSaysPaidAt: null });
  back(res, `/invoices/${inv.id}`, 'Invoice reopened.');
});
app.post('/invoices/:id/pause', requireUser, (req, res) => {
  const inv = own('invoices', req);
  db.update('invoices', inv.id, { paused: !inv.paused, ...(inv.paused ? { clientSaysPaidAt: null } : {}) });
  back(res, `/invoices/${inv.id}`, inv.paused ? 'Reminders resumed.' : 'Reminders paused for this invoice.');
});
app.post('/invoices/:id/link', requireUser, (req, res) => {
  const inv = own('invoices', req);
  db.update('invoices', inv.id, { paymentUrl: String(req.body.paymentUrl || '').trim() });
  back(res, `/invoices/${inv.id}`, 'Payment link saved.');
});
app.post('/invoices/:id/delete', requireUser, (req, res) => {
  const inv = own('invoices', req);
  db.remove('reminders', (r) => r.invoiceId === inv.id);
  db.remove('events', (e) => e.invoiceId === inv.id);
  db.remove('invoices', (i) => i.id === inv.id);
  back(res, '/invoices', `Invoice ${inv.number} deleted.`);
});
// Manual "write one now", outside the normal schedule.
app.post('/invoices/:id/draft-now', requireUser, async (req, res) => {
  const inv = own('invoices', req);
  const client = db.get('clients', inv.clientId);
  if (!client.email) return back(res, `/invoices/${inv.id}`, 'Add an email address for this client first.', true);
  const seq = plans.sequenceFor(req.user);
  const idx = Math.max(0, scheduler.currentStep(seq, inv.dueDate));
  const history = db.all('reminders', (r) => r.invoiceId === inv.id && r.status === 'sent');
  const d = await draftReminder({ user: req.user, client, invoice: inv, step: seq[idx], history });
  const r = db.insert('reminders', { userId: req.user.id, invoiceId: inv.id, clientId: client.id, step: idx, offset: seq[idx].offset, stepLabel: `${seq[idx].label} (manual)`, status: 'draft', subject: d.subject, body: d.body, aiGenerated: d.aiGenerated, scheduledFor: today(), manual: true });
  res.redirect(`/reminders/${r.id}`);
});

// ---------------- Exports ----------------
app.get('/export/invoices.csv', requireUser, (req, res) => {
  const rows = db.all('invoices', (i) => i.userId === req.user.id).sort((a, b) => a.dueDate.localeCompare(b.dueDate)).map((i) => {
    const c = db.get('clients', i.clientId) || {};
    const sent = db.all('reminders', (r) => r.invoiceId === i.id && r.status === 'sent');
    return {
      invoice_number: i.number, client: c.name, email: c.email, amount: i.amount, currency: i.currency, issue_date: i.issueDate || '', due_date: i.dueDate,
      status: i.status, days_overdue: i.status === 'open' ? Math.max(0, daysBetween(i.dueDate, today())) : '', paid_on: (i.paidAt || '').slice(0, 10),
      days_late_when_paid: i.paidAt ? daysBetween(i.dueDate, i.paidAt.slice(0, 10)) : '', reminders_sent: sent.length,
      client_promised: i.promisedDate || '', source: i.source, payment_link: i.paymentUrl || '',
    };
  });
  res.attachment(`kruux-invoices-${today()}.csv`).type('text/csv').send(toCsv(rows));
});
app.get('/export/reminders.csv', requireUser, (req, res) => {
  const rows = db.all('reminders', (r) => r.userId === req.user.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((r) => {
    const i = db.get('invoices', r.invoiceId) || {};
    return { invoice_number: i.number, client: db.get('clients', r.clientId)?.name || '', step: r.stepLabel, status: r.status, sent_at: r.sentAt || '', subject: r.subject, delivery: r.delivery || '', error: r.error || '' };
  });
  res.attachment(`kruux-reminders-${today()}.csv`).type('text/csv').send(toCsv(rows));
});

// ---------------- Clients ----------------
app.get('/clients', requireUser, (req, res) => {
  const clients = db.all('clients', (c) => c.userId === req.user.id).sort((a, b) => a.name.localeCompare(b.name)).map((c) => {
    const open = db.all('invoices', (i) => i.clientId === c.id && i.status === 'open');
    return { ...c, openCount: open.length, openTotalN: open.reduce((a, i) => a + i.amount, 0), cur: open[0]?.currency || 'USD', history: insights.paymentHistory(c.id), auto: insights.autoTone(c.id) };
  });
  res.send(V.clientsPage({ paid: plans.isPaid(req.user), user: req.user, clients, tones: TONES, ...flash(req) }));
});
app.post('/clients/:id', requireUser, (req, res) => {
  const c = own('clients', req);
  const b = req.body;
  db.update('clients', c.id, {
    name: String(b.name || c.name).trim(), email: String(b.email || '').trim().toLowerCase(), contactName: String(b.contactName || '').trim(),
    tone: TONES[b.tone] || b.tone === 'auto' ? b.tone : 'warm', paused: b.paused === 'on',
    // A new address clears an earlier bounce.
    ...(c.bounced && String(b.email || '').trim().toLowerCase() !== c.bouncedEmail ? { bounced: false, bounceReason: null } : {}),
    // Notes feed the Claude-written drafts, a paid feature; free accounts keep whatever was saved before.
    notes: plans.isPaid(req.user) ? String(b.notes || '').slice(0, 1000) : c.notes,
  });
  back(res, `/clients#c-${c.id}`, `Saved ${c.name}.`);
});

// ---------------- Reminders ----------------
app.post('/reminders/send-all', requireUser, async (req, res) => {
  if (!plans.isPaid(req.user)) return paidOnly(res, 'Sending every draft at once');
  const drafts = db.all('reminders', (r) => r.userId === req.user.id && r.status === 'draft');
  let sent = 0;
  for (const r of drafts) if ((await sendReminder(r.id))?.status === 'sent') sent++;
  back(res, '/dashboard', `${sent} of ${drafts.length} reminders sent.`, sent < drafts.length);
});

app.get('/reminders/:id', requireUser, (req, res) => {
  const r = own('reminders', req);
  const inv = db.get('invoices', r.invoiceId);
  res.send(V.reminderPage({ user: req.user, r, inv, client: db.get('clients', inv.clientId), ...flash(req) }));
});

app.post('/reminders/:id/send', requireUser, async (req, res) => {
  const r = own('reminders', req);
  const out = await sendReminder(r.id);
  back(res, '/dashboard', out.status === 'sent' ? 'Reminder sent.' : `Not sent: ${out.error}`, out.status !== 'sent');
});

app.post('/reminders/:id', requireUser, async (req, res) => {
  const r = own('reminders', req);
  if (!['draft', 'failed'].includes(r.status)) return back(res, `/reminders/${r.id}`, 'This reminder can no longer be edited.', true);
  const action = req.body.action;
  if (action === 'skip') {
    db.update('reminders', r.id, { status: 'skipped', error: 'Skipped by you' });
    return back(res, '/dashboard', 'Skipped. The next step in the sequence still applies.');
  }
  if (action === 'regenerate') {
    const inv = db.get('invoices', r.invoiceId);
    const seq = plans.sequenceFor(req.user);
    const history = db.all('reminders', (x) => x.invoiceId === inv.id && x.status === 'sent');
    const d = await draftReminder({ user: req.user, client: db.get('clients', inv.clientId), invoice: inv, step: seq.find((s) => s.offset === scheduler.reminderOffset(r, seq)) || seq[Math.min(r.step, seq.length - 1)], history });
    db.update('reminders', r.id, { subject: d.subject, body: d.body, aiGenerated: d.aiGenerated, status: 'draft' });
    return back(res, `/reminders/${r.id}`, 'Rewritten.');
  }
  db.update('reminders', r.id, { subject: String(req.body.subject || '').slice(0, 300), body: String(req.body.body || '').slice(0, 10000), status: 'draft' });
  if (action === 'send') {
    const out = await sendReminder(r.id);
    return back(res, '/dashboard', out.status === 'sent' ? 'Reminder sent.' : `Not sent: ${out.error}`, out.status !== 'sent');
  }
  back(res, `/reminders/${r.id}`, 'Draft saved.');
});

// ---------------- Settings ----------------
function integrationCards(user) {
  return Object.keys(integrations.providers).map((key) => {
    const conn = integrations.connectionFor(user.id, key);
    return { key, label: integrations.LABELS[key], connected: !!conn, configured: key === 'stripe' || integrations.providers[key].configured(), ...(conn || {}) };
  });
}

app.get('/settings', requireUser, (req, res) => {
  res.send(V.settingsPage({ paid: plans.isPaid(req.user), price: plans.PRICE, user: req.user, sequence: plans.sequenceFor(req.user), integrations: integrationCards(req.user), emailMode: emailMode(), ...flash(req) }));
});

app.post('/settings', requireUser, (req, res) => {
  const b = req.body;
  const s = (v, n = 200) => String(v || '').trim().slice(0, n);
  db.update('users', req.user.id, {
    name: s(b.name), businessName: s(b.businessName), fromName: s(b.fromName), replyTo: s(b.replyTo).toLowerCase(),
    signature: s(b.signature, 500), autoSend: plans.isPaid(req.user) && b.autoSend === 'on',
    ...(b.timezone !== undefined ? { timezone: validTz(s(b.timezone, 80)) || '' } : {}),
  });
  back(res, '/settings', 'Settings saved.');
});

app.post('/settings/payments', requireUser, (req, res) => {
  const b = req.body;
  const kind = b.lateFeeKind === 'flat' ? 'flat' : 'percent';
  const value = parseAmount(b.lateFeeValue);
  db.update('users', req.user.id, {
    paymentInstructions: String(b.paymentInstructions || '').trim().slice(0, 1000),
    clientPage: b.clientPage === 'on',
    weeklyDigest: b.weeklyDigest === 'on',
    lateFee: b.lateFeeOn === 'on' && value > 0 ? { kind, value: Math.min(value, kind === 'flat' ? 1e6 : 25) } : null,
  });
  back(res, '/settings#payments', 'Saved.');
});

app.post('/settings/sequence', requireUser, (req, res) => {
  if (!plans.isPaid(req.user)) return paidOnly(res, 'Changing the reminder schedule');
  if (req.body.reset) {
    db.update('users', req.user.id, { sequence: scheduler.DEFAULT_SEQUENCE });
    return back(res, '/settings', 'Sequence reset to default.');
  }
  const arr = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
  const offsets = arr(req.body.offset), labels = arr(req.body.label), firm = arr(req.body.firmness);
  const seq = offsets.map((o, i) => ({ offset: parseInt(o, 10), label: String(labels[i] || '').trim().slice(0, 80), firmness: Math.min(5, Math.max(1, parseInt(firm[i], 10) || 3)) }))
    .filter((s) => Number.isFinite(s.offset) && s.label)
    .sort((a, b) => a.offset - b.offset);
  if (!seq.length) return back(res, '/settings', 'Keep at least one step in the sequence.', true);
  if (new Set(seq.map((s) => s.offset)).size !== seq.length) return back(res, '/settings', 'Two steps can\'t be on the same day.', true);
  db.update('users', req.user.id, { sequence: seq });
  back(res, '/settings', 'Sequence saved.');
});

// ---------------- Integrations ----------------
// Connections (and the automatic paid-detection they bring) are a paid feature.
const requirePaid = (req, res, next) => (plans.isPaid(req.user) ? next() : paidOnly(res, 'Syncing with Stripe, QuickBooks and Xero'));

app.post('/integrations/stripe', requireUser, requirePaid, async (req, res) => {
  const apiKey = String(req.body.apiKey || '').trim();
  if (!/^(rk|sk)_(live|test)_/.test(apiKey)) return back(res, '/settings', 'That doesn\'t look like a Stripe key.', true);
  try { await integrations.providers.stripe.verify(apiKey); }
  catch (e) { return back(res, '/settings', e.message, true); }
  db.remove('connections', (c) => c.userId === req.user.id && c.provider === 'stripe');
  const conn = db.insert('connections', { userId: req.user.id, provider: 'stripe', apiKey, accountName: apiKey.includes('_test_') ? 'Test mode' : 'Live' });
  const r = await integrations.syncOne(conn).catch((e) => ({ error: e.message }));
  back(res, '/settings', r.error ? `Connected, but sync failed: ${r.error}` : `Stripe connected: ${r.created} invoices imported.`, !!r.error);
});

for (const key of ['xero', 'quickbooks']) {
  app.get(`/integrations/${key}/connect`, requireUser, requirePaid, (req, res) => {
    if (!integrations.providers[key].configured()) return back(res, '/settings', `${integrations.LABELS[key]} isn't configured on this server yet.`, true);
    res.redirect(integrations.providers[key].authorizeUrl(req.user.id));
  });
  app.get(`/integrations/${key}/callback`, requireUser, requirePaid, async (req, res) => {
    if (req.query.error) return back(res, '/settings', `${integrations.LABELS[key]}: ${req.query.error}`, true);
    if (!consumeState(String(req.query.state || ''), req.user.id, key)) return back(res, '/settings', 'Connection expired. Please try again.', true);
    try {
      const tokens = await integrations.providers[key].exchangeCode(String(req.query.code || ''), req.query.realmId);
      db.remove('connections', (c) => c.userId === req.user.id && c.provider === key);
      const conn = db.insert('connections', { userId: req.user.id, provider: key, ...tokens });
      const r = await integrations.syncOne(conn).catch((e) => ({ error: e.message }));
      back(res, '/settings', r.error ? `Connected, but sync failed: ${r.error}` : `${integrations.LABELS[key]} connected: ${r.created} invoices imported.`, !!r.error);
    } catch (e) {
      back(res, '/settings', e.message, true);
    }
  });
}

app.post('/integrations/:provider/sync', requireUser, requirePaid, async (req, res) => {
  const conn = integrations.connectionFor(req.user.id, req.params.provider);
  if (!conn) return back(res, '/settings', 'Not connected.', true);
  try {
    const r = await integrations.syncOne(conn);
    back(res, '/settings', `Synced: ${r.created} new, ${r.updated} updated, ${r.closed} closed.`);
  } catch (e) {
    db.update('connections', conn.id, { lastError: e.message });
    back(res, '/settings', e.message, true);
  }
});

app.post('/integrations/:provider/disconnect', requireUser, (req, res) => {
  db.remove('connections', (c) => c.userId === req.user.id && c.provider === req.params.provider);
  back(res, '/settings', 'Disconnected. Existing invoices were kept.');
});

// ---------------- Outbox & billing ----------------
app.get('/outbox', requireUser, (req, res) => {
  const emails = db.all('outbox', (e) => e.userId === req.user.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100);
  res.send(V.outboxPage({ user: req.user, emails, emailMode: emailMode() }));
});

app.get('/billing', requireUser, (req, res) => res.send(V.billingPage({
  user: req.user, enabled: billing.enabled(), paid: plans.isPaid(req.user), price: plans.PRICE, limit: plans.FREE_OPEN_INVOICES,
  open: plans.openInvoiceCount(req.user.id), results: results(req.user), ...flash(req),
})));
app.post('/billing/checkout', requireUser, billing.checkout);
app.post('/billing/portal', requireUser, billing.portal);

// ---------------- Errors ----------------
const pageUser = (req) => (config.landingOnly() ? null : req.user);
app.use((req, res) => res.status(404).send(V.errorPage(pageUser(req), 404, 'That page does not exist.')));
app.use((err, req, res, _next) => {
  if (err.status !== 404) console.error(err);
  res.status(err.status || 500).send(V.errorPage(pageUser(req), err.status || 500, err.status === 404 ? 'That page does not exist.' : err.message));
});

if (require.main === module) {
  if (config.isProduction()) {
    const { errors, warnings } = config.productionCheck({ emailMode: emailMode() });
    for (const w of warnings) console.warn(`[config] warning: ${w}`);
    if (errors.length) {
      for (const e of errors) console.error(`[config] ${e}`);
      console.error('[config] Not starting. Fix the settings above (see README, "Deploy the landing page").');
      process.exit(1);
    }
  }
  app.listen(PORT, () => {
    console.log(`Kruux ${config.landingOnly() ? 'landing page (waitlist only)' : 'app'} running on port ${PORT}`);
    console.log(`Email: ${emailMode()} · Data: ${db.file} (${db.kind})${config.landingOnly() ? '' : ` · AI drafting: ${process.env.ANTHROPIC_API_KEY ? 'Claude' : 'templates'} · Billing: ${billing.enabled() ? 'on' : 'off'}`}`);
    // The reminder schedule belongs to the app; a landing-only site has nothing to chase.
    if (!config.landingOnly()) scheduler.start();
  });
}

module.exports = app;
