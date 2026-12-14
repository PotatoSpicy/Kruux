// Server-rendered HTML views. Every dynamic value goes through esc().
const { pretty, daysBetween, today } = require('./dates');
const { money } = require('./ai');
const { describeLate } = require('./insights');
const config = require('./config');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
const timeZones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,300..900&family=Source+Serif+4:ital,opsz,wght@0,8..60,400;0,8..60,600;1,8..60,400&display=swap">`;

const STATUS = {
  open: 'Open', paid: 'Paid', draft: 'Waiting for review', sent: 'Sent', skipped: 'Skipped', failed: 'Not sent',
  paused: 'Paused', sending: 'Sending', connected: 'Connected', overdue: 'Overdue', upcoming: 'Not due yet',
};
const status = (s) => `<span class="status s-${esc(s)}">${esc(STATUS[s] || s)}</span>`;
const fig = (amount, cur) => `<span class="fig">${esc(money(amount, cur))}</span>`;

// Delivery errors in words a user can act on; the raw text stays in the tooltip.
function sendError(e) {
  if (!e) return 'delivery failed';
  if (/ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|timed? ?out/i.test(e)) return "couldn't reach the email service. Try again in a few minutes";
  return e;
}

function dayText(d) {
  if (d === 0) return 'On the due date';
  return d < 0 ? `${plural(-d, 'day')} before` : `${plural(d, 'day')} after`;
}

function dueLabel(inv) {
  if (inv.status !== 'open') return esc(inv.closedNote || 'Paid');
  const d = daysBetween(inv.dueDate, today());
  if (d < 0) return `Due in ${plural(-d, 'day')}`;
  if (d === 0) return 'Due today';
  return `<span class="late">${plural(d, 'day')} overdue</span>`;
}

// ---------------------------------------------------------------------------
// The sequence diagram: steps are evenly spaced along the axis (it's a sequence,
// not a calendar); each invoice is plotted by interpolating its days-from-due
// between the neighbouring steps.
// ---------------------------------------------------------------------------
function trailSvg({ sequence, points = [], stepStates = null, interactive = false, label }) {
  const W = 1000, padL = 34, padR = 34, span = W - padL - padR;
  const n = sequence.length;
  const unit = span / (n + 0.8);
  const offs = sequence.map((s) => s.offset);
  const lead = offs[0] - 7, tail = offs[n - 1] + 30;
  const anchors = [[lead, padL], ...offs.map((o, i) => [o, padL + unit * (0.5 + i)]), [tail, padL + span]];
  const xOf = (d) => {
    const v = Math.max(lead, Math.min(tail, d));
    for (let i = 1; i < anchors.length; i++) {
      const [d0, x0] = anchors[i - 1], [d1, x1] = anchors[i];
      if (v <= d1) return d1 === d0 ? x1 : x0 + ((v - d0) / (d1 - d0)) * (x1 - x0);
    }
    return padL + span;
  };

  // Stack points that would overlap into lanes.
  const maxAmt = Math.max(1, ...points.map((p) => p.amount));
  const placed = points.map((p) => ({ ...p, x: xOf(p.days), r: 5 + 7 * Math.sqrt(p.amount / maxAmt) })).sort((a, b) => a.x - b.x);
  const laneEnds = [];
  for (const p of placed) {
    let lane = laneEnds.findIndex((end) => end < p.x - p.r - 3);
    if (lane === -1) { lane = laneEnds.length; laneEnds.push(0); }
    laneEnds[lane] = p.x + p.r;
    p.lane = lane;
  }
  const lanes = Math.max(laneEnds.length, interactive ? 1 : 0);
  const LANE = 28, top = 40;
  const axisY = top + lanes * LANE + (lanes ? 12 : 4);
  const H = axisY + (stepStates ? 82 : 64);

  const dueX = xOf(0);
  let out = `<svg class="trail${interactive ? ' trail-demo' : ''}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label || 'Reminder sequence')}">`;
  out += `<line class="axis" x1="${padL}" x2="${padL + span}" y1="${axisY}" y2="${axisY}"/>`;
  out += `<line class="due" x1="${dueX}" x2="${dueX}" y1="16" y2="${axisY}"/><text class="due-label" x="${dueX + 6}" y="24">Due date</text>`;
  out += `<text class="end-label" x="${padL + span}" y="${axisY + 30}" text-anchor="end">later</text>`;

  sequence.forEach((s, i) => {
    const x = anchors[i + 1][1];
    const st = stepStates ? stepStates[i] : null;
    const cls = `step${st ? ' st-' + st.state : ''}`;
    const name = s.label.length > 26 ? s.label.slice(0, 25) + '…' : s.label;
    const attrs = interactive ? ` tabindex="0" role="button" aria-pressed="${i === 0}" data-step="${i}" aria-label="${esc(s.label)}, ${esc(dayText(s.offset))} the due date"` : '';
    out += `<g class="${cls}" style="--i:${i}"${attrs}>`;
    if (interactive) out += `<rect class="hit" x="${x - unit / 2 + 4}" y="${axisY - 26}" width="${unit - 8}" height="${H - axisY + 22}" rx="8"/>`;
    out += `<circle class="mark" cx="${x}" cy="${axisY}" r="8"/>`;
    out += `<text class="step-name" x="${x}" y="${axisY + 30}" text-anchor="middle">${esc(name)}<title>${esc(s.label)}</title></text>`;
    out += `<text class="step-day" x="${x}" y="${axisY + 48}" text-anchor="middle">${esc(dayText(s.offset))}</text>`;
    if (st && st.note) out += `<text class="step-note" x="${x}" y="${axisY + 66}" text-anchor="middle">${esc(st.note)}</text>`;
    out += `</g>`;
  });

  for (const p of placed) {
    const y = axisY - 20 - p.lane * LANE;
    out += `<a href="${esc(p.href)}" class="pt pt-${esc(p.state)}"><circle cx="${p.x}" cy="${y}" r="${p.r}"/><title>${esc(p.title)}</title></a>`;
  }
  if (interactive) out += `<g class="traveler" style="transform: translateX(${anchors[1][1]}px)"><circle cx="0" cy="${axisY - 20}" r="11"/></g>`;
  return out + '</svg>';
}

const legend = `<ul class="legend">
  <li><i class="k k-draft"></i>Reminder waiting for your review</li>
  <li><i class="k k-overdue"></i>Overdue</li>
  <li><i class="k k-upcoming"></i>Not due yet</li>
  <li><i class="k k-paused"></i>Reminders paused</li>
</ul>`;

// ---------------------------------------------------------------------------
// Layouts
// ---------------------------------------------------------------------------
const NAV = [['dashboard', 'Dashboard'], ['invoices', 'Invoices'], ['clients', 'Clients'], ['outbox', 'Outbox'], ['settings', 'Settings']];

const SITE_DESCRIPTION = 'Payment reminders for freelancers and small agencies. Kruux writes each one in your tone, sends it when you approve, and stops the day they pay.';

function head(title, { description = '', social = false, jsonLd = null, noindex = false, path = '' } = {}) {
  const base = (process.env.BASE_URL || '').replace(/\/$/, '');
  const meta = (description ? `<meta name="description" content="${esc(description)}">` : '')
    + (noindex ? '<meta name="robots" content="noindex">' : '')
    + (base && path && !social ? `<link rel="canonical" href="${esc(base + path)}">` : '');
  const og = social ? `<meta property="og:type" content="website"><meta property="og:site_name" content="Kruux"><meta property="og:title" content="Kruux: ${esc(title)}"><meta property="og:description" content="${esc(description)}">${base ? `<meta property="og:url" content="${esc(base)}/"><link rel="canonical" href="${esc(base)}/">` : ''}${base ? `<meta property="og:image" content="${esc(base)}/static/og.jpg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="Kruux: Stop chasing late invoices.">` : ''}<meta name="twitter:card" content="${base ? 'summary_large_image' : 'summary'}"><meta name="theme-color" content="#1f2ab0">` : '';
  const ld = jsonLd ? `<script type="application/ld+json">${json(jsonLd)}</script>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} | Kruux</title>${meta}${og}${ld}${FONTS}<link rel="icon" href="/static/favicon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/static/brand/apple-touch-icon.png"><link rel="stylesheet" href="/static/style.css"></head>`;
}

function flashes(msg, err) {
  return `${msg ? `<p class="flash flash-ok" role="status">${esc(msg)}</p>` : ''}${err ? `<p class="flash flash-err" role="alert">${esc(err)}</p>` : ''}`;
}

function layout({ title, user, body, msg, err, banner = '', active = '' }) {
  const tabs = NAV.map(([key, name]) => {
    const count = key === 'dashboard' && user.draftCount ? ` <span class="tab-count" aria-label="${plural(user.draftCount, 'reminder')} to review">${user.draftCount}</span>` : '';
    return `<a class="tab${active === key ? ' is-active' : ''}" href="/${key}"${active === key ? ' aria-current="page"' : ''}>${name}${count}</a>`;
  }).join('');
  return `${head(title, { noindex: true })}<body class="app">
<a class="skip" href="#main">Skip to content</a>
<header class="masthead">
  <a class="wordmark" href="/dashboard"><img src="/static/brand/mark.svg" alt="" width="28" height="28">Kruux</a>
  <div class="account"><a href="/billing"${active === 'billing' ? ' aria-current="page"' : ''}>Billing</a>
  <form method="post" action="/logout"><button class="linkish">Log out</button></form></div>
  <nav class="tabs" aria-label="Main">${tabs}</nav>
</header>
<main id="main" class="sheet">${banner}${flashes(msg, err)}${body}</main>
<script src="/static/app.js"></script></body></html>`;
}

function publicLayout({ title, body, msg, err, bodyClass = '', scripts = '', meta = {} }) {
  const nav = config.landingOnly() ? '' : '<nav class="pub-nav" aria-label="Main"><a href="/payment-reminder-email-templates">Email templates</a><a href="/login">Log in</a><a class="btn btn-small" href="/signup">Start free</a></nav>';
  return `${head(title, meta)}<body class="public ${bodyClass}">
<header class="pub-head"><a class="wordmark" href="/"><img src="/static/brand/mark.svg" alt="" width="30" height="30">Kruux</a>${nav}</header>
${flashes(msg, err)}${body}
<footer class="pub-foot"><span>Kruux chases late invoices for freelancers and small agencies.</span><span class="pub-foot-links"><a href="/privacy">Privacy</a><a href="/#join">Join the waitlist</a></span></footer>
<script src="/static/app.js"></script>${scripts}</body></html>`;
}

// ---------------------------------------------------------------------------
// Public pages
// ---------------------------------------------------------------------------
// With `remote` (the static GitHub Pages build) the form posts straight to the Supabase table instead of /waitlist.
function waitlistForm(source, id, remote) {
  const target = remote ? `action="#join" data-endpoint="${esc(remote.endpoint)}" data-key="${esc(remote.key)}"` : 'method="post" action="/waitlist"';
  return `<form class="join" ${target} data-async>
  <input type="hidden" name="source" value="${esc(source)}">
  <label class="hp" aria-hidden="true">Company<input name="company" tabindex="-1" autocomplete="off"></label>
  <label class="sr" for="${id}">Email address</label>
  <div class="join-row">
    <input id="${id}" type="email" name="email" placeholder="you@yourstudio.com" autocomplete="email" required>
    <button class="btn btn-join">Join the waitlist</button>
  </div>
  <p class="join-note" role="status" aria-live="polite">One email when early access opens. Nothing else.</p>
</form>`;
}

// What each plan includes. Used on the landing page and the billing page so they never disagree.
function planLists({ price, limit }) {
  return {
    free: { name: 'Free', price: '$0', per: 'for good', items: [
      `Up to ${limit} open invoices at a time`,
      'CSV upload or add invoices by hand',
      'Reminders in your tone, drafted when you ask',
      'You review and send each one',
      'Stops when you mark an invoice paid',
    ] },
    paid: { name: 'Paid', price, per: 'a month', items: [
      'Unlimited invoices',
      'Syncs with Stripe, QuickBooks and Xero, so paid invoices stop on their own',
      'Reminders drafted on schedule, sent after your OK or automatically',
      'Drafts written by Claude, using your notes on each client',
      'Your own reminder schedule',
      'No “Sent with Kruux” footer',
    ] },
  };
}

function planColumns(lists, headingTag = 'h3') {
  return ['free', 'paid'].map((k) => {
    const p = lists[k];
    return `<div class="plan plan-${k}"><${headingTag} class="plan-name">${p.name}</${headingTag}>
  <p class="plan-price"><span class="fig">${esc(p.price)}</span> ${esc(p.per)}</p>
  <ul>${p.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul></div>`;
  }).join('');
}

function freeBanner({ open, limit, price }) {
  return `<p class="trial">You’re on the free plan: ${open} of ${limit} open invoices tracked, and reminders are drafted only when you ask. <a href="/billing">Upgrade for ${esc(price)} a month</a> to have them drafted and sent on schedule.</p>`;
}

// Schema.org description of the product, built from the same plan list the page shows.
// Only facts visible on the page: no ratings, no availability date.
function softwareJsonLd({ price, freeLimit }) {
  const base = (process.env.BASE_URL || '').replace(/\/$/, '');
  const lists = planLists({ price, limit: freeLimit });
  return {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'Kruux',
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web',
    description: SITE_DESCRIPTION,
    ...(base ? { url: `${base}/` } : {}),
    offers: [
      { '@type': 'Offer', name: lists.free.name, price: '0', priceCurrency: 'USD', description: lists.free.items.join('. ') + '.' },
      { '@type': 'Offer', name: lists.paid.name, price: price.replace(/[^0-9.]/g, ''), priceCurrency: 'USD', description: lists.paid.items.join('. ') + '.',
        priceSpecification: { '@type': 'UnitPriceSpecification', price: price.replace(/[^0-9.]/g, ''), priceCurrency: 'USD', billingDuration: 'P1M' } },
    ],
  };
}

function landing({ demo, price, freeLimit, remote = null }) {
  const first = demo.drafts.warm;
  return publicLayout({
    title: 'Payment reminders for freelancers and small agencies',
    bodyClass: 'landing',
    meta: { description: SITE_DESCRIPTION, social: true, jsonLd: softwareJsonLd({ price, freeLimit }) },
    scripts: '<script type="importmap">{"imports":{"three":"/static/three/three.module.js"}}</script><script type="module" src="/static/landing.js"></script>',
    body: `<section class="field" id="join">
  <canvas class="field-canvas" aria-hidden="true"></canvas>
  <div class="field-copy">
    <h1>Stop chasing late invoices.</h1>
    <p class="lede">For freelancers and small agencies. Kruux writes each payment reminder in the tone you use with that client, sends it when you approve, and stops the day they pay.</p>
    ${waitlistForm('hero', 'email-hero', remote)}
  </div>
</section>
<section class="concept" aria-labelledby="how-title">
  <div class="concept-steps">
    <h2 id="how-title">Three steps, then you’re out of the loop</h2>
    <ol>
      <li><h3>Connect your invoices</h3><p>Keep the invoicing tool you use now. Kruux reads unpaid invoices from Stripe, QuickBooks or Xero, or a CSV from anything else.</p></li>
      <li><h3>Approve the drafts</h3><p>Each reminder is written in your voice: warm for some clients, direct for others.</p></li>
      <li><h3>Get paid</h3><p>Reminders stop the moment an invoice is marked paid. Nobody gets nagged twice.</p></li>
    </ol>
  </div>
  <figure class="sample">
    <div class="letter">
      <dl class="letter-head">
        <dt>To</dt><dd>${esc(demo.to)}</dd>
        <dt>Subject</dt><dd id="sample-subject">${esc(first.subject)}</dd>
      </dl>
      <div class="letter-body" id="sample-body">${esc(first.body)}</div>
    </div>
    <fieldset class="seg" id="sample-tone">
      <legend>A ${esc(demo.amount)} invoice, 7 days late. Pick the tone:</legend>
      ${['warm', 'neutral', 'direct'].map((t, i) => `<label><input type="radio" name="tone" value="${t}"${i === 0 ? ' checked' : ''}><span>${t[0].toUpperCase() + t.slice(1)}</span></label>`).join('')}
    </fieldset>
  </figure>
  <script type="application/json" id="sample-data">${json(demo.drafts)}</script>
</section>
<section class="plans" aria-labelledby="plans-title">
  <h2 id="plans-title">Start free. Pay when you want it to run itself.</h2>
  <div class="plan-cols">${planColumns(planLists({ price, limit: freeLimit }))}</div>
</section>
<section class="closing">
  <p class="closing-line">Kruux is in development. Both plans open together, and you’ll get one email when they do.</p>
  ${waitlistForm('footer', 'email-footer', remote)}
</section>`,
  });
}

function privacyPage({ staticSite = false, contact = process.env.EMAIL_REPLY_TO || process.env.EMAIL_FROM || '' } = {}) {
  if (staticSite) {
    return publicLayout({
      title: 'Privacy',
      bodyClass: 'notice',
      meta: { description: 'What Kruux keeps when you join the waitlist.' },
      body: `<main class="auth-sheet prose" id="main">
<h1>Privacy</h1>
<p>When you join the waitlist, Kruux keeps your email address, when you joined, and which of the two forms you used.</p>
<p>We use it for one thing: a single email when early access opens. We don’t sell it or share it, and we don’t add you to other lists.</p>
<p>Addresses are stored with our database provider, Supabase. This site is hosted on GitHub Pages and uses no analytics or tracking cookies. Fonts load from Google Fonts, which sees your IP address when it serves them.</p>
${contact ? `<p>To leave the waitlist, write to <a href="mailto:${esc(contact)}">${esc(contact)}</a> and we’ll delete your address.</p>` : ''}
</main>`,
    });
  }
  return publicLayout({
    title: 'Privacy',
    bodyClass: 'notice',
    meta: { description: 'What Kruux keeps when you join the waitlist.' },
    body: `<main class="auth-sheet prose" id="main">
<h1>Privacy</h1>
<p>When you join the waitlist, Kruux keeps your email address, when you joined and confirmed, which of the two forms you used, and the address of the page you signed up on.</p>
<p>We use it for two things: the email asking you to confirm, and one email when early access opens. We don’t sell it or share it, and we don’t add you to other lists.</p>
<p>The confirmation email is sent through our email provider. The site uses no analytics or tracking cookies. Fonts load from Google Fonts, which sees your IP address when it serves them.</p>
<p>To leave the waitlist, use the “leave the waitlist” link in your confirmation email, and we delete your address.${contact ? ` Or write to <a href="mailto:${esc(contact)}">${esc(contact)}</a>.` : ''}</p>
</main>`,
  });
}

function waitlistNotice({ title, message, ok }) {
  return publicLayout({
    title,
    bodyClass: 'notice',
    body: `<main class="auth-sheet" id="main"><h1>${esc(title)}</h1><p${ok ? '' : ' role="alert"'}>${esc(message)}</p><p><a href="/">Back to Kruux</a></p></main>`,
  });
}

function waitlistAction({ kind, email, token }) {
  const confirm = kind === 'confirm';
  return publicLayout({
    title: confirm ? 'Confirm your email' : 'Leave the waitlist',
    bodyClass: 'notice',
    body: `<main class="auth-sheet" id="main">
<h1>${confirm ? 'Confirm your email' : 'Leave the waitlist'}</h1>
<p>${confirm ? `Confirm <strong>${esc(email)}</strong> to hold your spot. We’ll email you once when early access opens.` : `Remove <strong>${esc(email)}</strong> from the Kruux waitlist? We’ll delete the address.`}</p>
<form method="post" action="/waitlist/${confirm ? 'confirm' : 'leave'}/${esc(token)}" class="form"><button class="btn">${confirm ? 'Confirm my email' : 'Leave the waitlist'}</button></form>
${confirm ? `<p class="quiet">Didn’t sign up? <a href="/waitlist/leave/${esc(token)}">Remove this address</a>.</p>` : ''}
</main>`,
  });
}

function waitlistAdmin({ entries }) {
  const confirmed = entries.filter((e) => e.confirmed);
  const week = new Date(Date.now() - 7 * 864e5).toISOString();
  const rows = entries.map((e) => `<tr><td>${esc(e.email)}</td><td><span class="status s-${e.confirmed ? 'paid' : 'draft'}">${e.confirmed ? 'Confirmed' : 'Not confirmed yet'}</span></td><td>${esc(pretty(e.createdAt.slice(0, 10)))}</td><td>${esc(e.source || '')}</td></tr>`).join('');
  return publicLayout({
    title: 'Waitlist',
    bodyClass: 'admin',
    body: `<main class="sheet admin-sheet" id="main">
<h1>Waitlist</h1>
<p class="summary"><span class="fig">${confirmed.length}</span> confirmed of <span class="fig">${entries.length}</span> ${entries.length === 1 ? 'sign-up' : 'sign-ups'}. ${plural(confirmed.filter((e) => e.confirmedAt >= week).length, 'confirmation')} in the last 7 days.</p>
<p><a class="btn btn-quiet btn-small" href="/admin/waitlist.csv">Download CSV</a></p>
${entries.length ? `<div class="table-wrap"><table><thead><tr><th>Email</th><th>Status</th><th>Joined</th><th>Form</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="quiet">No sign-ups yet. Share the home page to start collecting emails.</p>'}
</main>`,
  });
}

// The free templates page: the drafting engine's own output, for the "payment reminder email template" searches.
const STEP_TIPS = [
  "A heads-up before the due date isn't chasing. It gives your client's accounts team time to schedule the payment, and catches a lost invoice while there's still time.",
  'Assume it slipped. In the first few days, a late invoice is usually sitting in someone\'s inbox, so keep it light and make it easy to reply.',
  'Ask a question. "When can I expect payment?" asks for a reply, which a statement that the invoice is overdue doesn\'t.',
  "Mention that you've written before, and ask for a date. If the person you're emailing doesn't pay invoices themselves, ask who does.",
  'Be clear, not threatening. Ask for payment or a firm date, and only mention late fees if your contract includes them.',
];

function templatesPage({ templates }) {
  const sequence = templates.map((t) => t.step);
  const when = (o) => (o === 0 ? 'on the due date' : o < 0 ? `${plural(-o, 'day')} before the due date` : `${plural(o, 'day')} after the due date`);
  const steps = templates.map(({ step, drafts }, i) => `<section class="tpl-step" aria-labelledby="tpl-${i}">
  <h2 id="tpl-${i}">${esc(step.label)}, ${esc(when(step.offset))}</h2>
  <p class="tpl-tip">${esc(STEP_TIPS[i] || '')}</p>
  ${Object.entries(drafts).map(([tone, d]) => `<article class="letter tpl-letter" data-tone="${tone}">
    <dl class="letter-head"><dt>Subject</dt><dd class="tpl-subject">${esc(d.subject)}</dd></dl>
    <div class="letter-body tpl-body">${esc(d.body)}</div>
    <div class="letter-actions"><button type="button" class="btn btn-small btn-quiet" data-copy>Copy email</button></div>
  </article>`).join('')}
</section>`).join('');
  return publicLayout({
    title: 'Payment reminder email templates',
    bodyClass: 'templates',
    meta: {
      path: '/payment-reminder-email-templates',
      description: 'Free payment reminder email templates for every stage of a late invoice, from a friendly heads-up to a final reminder. Warm, neutral and direct versions.',
    },
    body: `<div class="tpl" data-tone="warm">
<header class="tpl-head">
  <h1>Payment reminder email templates for late invoices</h1>
  <p class="lede">Five polite emails to send when a client hasn't paid an invoice, from a heads-up before the due date to a final reminder a month later. Each one comes in three tones. Copy one, fill in the brackets, and send it.</p>
  <fieldset class="seg" id="tpl-tone">
    <legend>Tone</legend>
    ${['warm', 'neutral', 'direct'].map((t, i) => `<label><input type="radio" name="tpl-tone" value="${t}"${i === 0 ? ' checked' : ''}><span>${t[0].toUpperCase() + t.slice(1)}</span></label>`).join('')}
  </fieldset>
</header>
<figure class="trail-band tpl-trail">
  <figcaption>When to send each reminder, counted from the invoice's due date.</figcaption>
  ${trailSvg({ sequence, label: 'When to send each payment reminder' })}
</figure>
${steps}
<section class="tpl-step tpl-how" aria-labelledby="tpl-how">
  <h2 id="tpl-how">How to ask a client for payment politely</h2>
  <ul>
    <li><strong>Put the invoice number in the subject line</strong>, so the email is easy to find and forward to whoever pays.</li>
    <li><strong>Include the amount, the due date and a way to pay</strong>, every time. Each email should work on its own.</li>
    <li><strong>Get firmer one step at a time.</strong> A first email should never read like a final notice.</li>
    <li><strong>Stop as soon as they pay.</strong> A reminder after payment is the fastest way to sour a good client.</li>
  </ul>
</section>
<section class="tpl-cta">
  <h2>Let Kruux send these for you</h2>
  <p>Kruux watches your unpaid invoices in Stripe, QuickBooks, Xero or a CSV. It writes each reminder in the tone you use with that client and sends it on the right day. It stops the day they pay.</p>
  <a class="btn" href="/signup">Start free, no card needed</a>
</section>
</div>`,
  });
}

function authForm(kind, { err, email = '' } = {}) {
  const signup = kind === 'signup';
  return publicLayout({
    title: signup ? 'Create your account' : 'Log in',
    bodyClass: 'auth',
    meta: signup ? { path: '/signup', description: 'Create a free Kruux account. Import invoices from Stripe, QuickBooks, Xero or a CSV and let Kruux draft polite payment reminders. No card needed.' } : { noindex: true },
    err,
    body: `<section class="auth-sheet">
<h1>${signup ? 'Create your account' : 'Log in to Kruux'}</h1>
<p class="quiet">${signup ? 'Free for up to 5 open invoices. No card needed.' : 'Pick up where your reminders left off.'}</p>
<form method="post" action="/${kind}" class="form">
  ${signup ? '<label>Your name<input name="name" autocomplete="name" required></label><label><span>Business name <span class="opt">optional</span></span><input name="businessName" autocomplete="organization"></label>' : ''}
  <label>Email<input type="email" name="email" value="${esc(email)}" autocomplete="email" required></label>
  <label><span>Password${signup ? ' <span class="opt">8 characters or more</span></span>' : ''}<input type="password" name="password" minlength="8" autocomplete="${signup ? 'new-password' : 'current-password'}" required></label>
  <input type="hidden" name="timezone" data-detect-tz>
  <button class="btn">${signup ? 'Create account' : 'Log in'}</button>
</form>
${signup ? '' : '<p class="quiet"><a href="/forgot">Forgot your password?</a></p>'}
<p class="quiet">${signup ? 'Already have an account? <a href="/login">Log in</a>' : 'New to Kruux? <a href="/signup">Create an account</a>'}</p>
</section>`,
  });
}

// ---------------------------------------------------------------------------
// App pages
// ---------------------------------------------------------------------------
function eventText(e) {
  switch (e.kind) {
    case 'paid_claim': return `Says it's paid${e.note ? `: "${e.note}"` : ''}. Reminders paused until you confirm.`;
    case 'promise': return `Will pay by ${pretty(e.date)}${e.note ? `: "${e.note}"` : ''}. Reminders wait until then.`;
    case 'question': return `Asked: "${e.note}". Reminders paused.`;
    case 'bounce': return `Email bounced (${e.note}). Update their address on the Clients page.`;
    case 'viewed': return 'Opened the invoice page.';
    default: return e.kind;
  }
}

// Aging bar, money expected this week, and how reminders are paying off.
function cashPanel({ aging, expected, overview }) {
  const max = Math.max(...aging.rows.map((r) => r.amount), 1);
  const bars = aging.rows.map((r) => `<li class="age age-${r.key}"><span class="age-label">${esc(r.label)}</span>
    <span class="age-bar" aria-hidden="true"><span style="width:${Math.max(r.amount ? 3 : 0, Math.round((r.amount / max) * 100))}%"></span></span>
    <span class="age-n">${fig(r.amount, aging.cur)} <span class="quiet">${r.count}</span></span></li>`).join('');
  const exp = expected.promisedN + expected.dueN;
  return `<section class="cash" aria-labelledby="cash-h">
  <h2 id="cash-h">Cash</h2>
  <div class="cash-cols">
    <div><h3>How late your unpaid invoices are</h3><ul class="ages">${bars}</ul></div>
    <dl class="tally cash-tally">
      <div><dt>Expected in the next 7 days</dt><dd class="fig">${esc(money(exp, expected.cur))}</dd>${expected.promisedN ? `<dd class="quiet small">${esc(money(expected.promisedN, expected.cur))} promised by clients</dd>` : ''}</div>
      <div><dt>Paid after a Kruux reminder</dt><dd class="fig">${esc(money(overview.recoveredN, overview.cur))}</dd><dd class="quiet small">${plural(overview.recoveredCount, 'invoice')}</dd></div>
      <div><dt>Average days late when paid</dt><dd class="fig">${overview.avgDaysLate == null ? '–' : overview.avgDaysLate}</dd><dd class="quiet small"><a href="/export/invoices.csv">Export invoices (CSV)</a></dd></div>
    </dl>
  </div>
</section>`;
}

function dashboard({ paid, user, summary, sequence, points, drafts: allDrafts, upcoming, recent, emailMode, banner, events = [], aging, expected, overview, msg, err }) {
  const firstName = (user.name || '').split(' ')[0];
  const sentence = summary.openCount
    ? `You're owed ${fig(summary.outstandingN, summary.cur)} across ${plural(summary.openCount, 'invoice')}.${summary.overdueN > 0 ? ` ${fig(summary.overdueN, summary.cur)} of that is overdue.` : ' None of it is overdue yet.'}`
    : 'No unpaid invoices right now.';
  const failed = allDrafts.filter((r) => r.status === 'failed');
  const drafts = allDrafts.filter((r) => r.status !== 'failed');
  const draftRows = [...failed, ...drafts].map((r) => `<li class="draft${r.status === 'failed' ? ' draft-failed' : ''}">
    <a class="draft-main" href="/reminders/${r.id}"><span class="draft-who">${esc(r.clientName)}, ${esc(r.invoiceNumber)}</span><span class="draft-subj">${esc(r.subject)}</span></a>
    <span class="draft-step"${r.status === 'failed' ? ` title="${esc(r.error || '')}"` : ''}>${r.status === 'failed' ? `Not sent: ${esc(sendError(r.error))}` : esc(r.stepLabel)}</span>
    <form method="post" action="/reminders/${r.id}/send"><button class="btn btn-small">${r.status === 'failed' ? 'Try again' : 'Send'}</button></form></li>`).join('');
  return layout({
    title: 'Dashboard', user, banner, msg, err, active: 'dashboard',
    body: `<div class="page-head">
  <div><h1>${firstName ? `Hi ${esc(firstName)}.` : 'Dashboard'}</h1><p class="summary">${sentence}</p>${summary.recoveredN > 0 ? `<p class="quiet">${fig(summary.recoveredN, summary.cur)} paid in the last 30 days after a reminder.</p>` : ''}</div>
  <form method="post" action="/run-now"><button class="btn btn-quiet">${paid ? 'Sync and check now' : 'Draft due reminders'}</button></form>
</div>
${points.length ? `<figure class="trail-fig">${trailSvg({ sequence, points, label: 'Where each unpaid invoice sits in your reminder sequence' })}
  <figcaption>Where each unpaid invoice sits in your reminder sequence. Larger dots are larger amounts; select one to open it.</figcaption>${legend}</figure>`
    : `<div class="empty"><p>Add your unpaid invoices and they'll appear here on your reminder sequence.</p><a class="btn" href="/invoices">Add invoices</a></div>`}
${events.length ? `<section class="said" aria-labelledby="said-h">
  <div class="said-head"><h2 id="said-h">Your clients replied</h2><form method="post" action="/events/seen"><button class="btn btn-quiet btn-small">Clear</button></form></div>
  <ul class="rows">${events.map((e) => `<li><a href="/invoices/${e.invoiceId}">${esc(e.clientName)}, ${esc(e.invoiceNumber)}</a><span>${esc(eventText(e))}</span></li>`).join('')}</ul>
</section>` : ''}
<section class="review">
  <h2>Waiting for your review</h2>
  ${failed.length || drafts.length ? `<ul class="drafts">${draftRows}</ul>${paid && drafts.length ? `<form method="post" action="/reminders/send-all"><button class="btn">Send all ${drafts.length}</button></form>` : ''}`
    : `<p class="quiet">${!paid ? 'Nothing to review. Choose “Draft due reminders” to write any that are due today.' : user.autoSend ? 'Auto-send is on, so reminders go out as soon as they are written.' : 'Nothing to review. New drafts show up here on the day a reminder is due.'}</p>`}
</section>
<div class="cols">
  <section><h2>Coming up</h2>${upcoming.length ? `<ul class="rows">${upcoming.map((u) => `<li><a href="/invoices/${u.id}">${esc(u.clientName)}, ${esc(u.number)}</a><span class="quiet">${esc(pretty(u.date))}: ${esc(u.label)}</span></li>`).join('')}</ul>` : '<p class="quiet">No reminders scheduled.</p>'}</section>
  <section><h2>Recently sent</h2>${recent.length ? `<ul class="rows">${recent.map((r) => `<li><a href="/reminders/${r.id}">${esc(r.subject)}</a><span class="quiet">To ${esc(r.clientName)}, ${esc(pretty(r.sentAt.slice(0, 10)))}</span></li>`).join('')}</ul>` : '<p class="quiet">Nothing sent yet.</p>'}</section>
</div>
${aging && aging.total > 0 ? cashPanel({ aging, expected, overview }) : ''}
${emailMode === 'preview' ? '<p class="note">Email is in preview mode: sent reminders go to your Outbox, not to clients, until email sending is set up.</p>' : ''}`,
  });
}

function invoicesPage({ user, invoices, filter, counts, msg, err, banner }) {
  const rows = invoices.map((i) => `<tr class="${i.paused ? 'is-paused' : ''}">
    <td><a href="/invoices/${i.id}">${esc(i.number)}</a></td>
    <td>${esc(i.clientName)}${i.clientEmail ? '' : ' <span class="warn">No email</span>'}</td>
    <td class="num">${fig(i.amount, i.currency)}</td>
    <td>${esc(pretty(i.dueDate))}</td><td>${dueLabel(i)}</td>
    <td>${i.paused ? status('paused') : status(i.status)}</td>
    <td class="quiet">${i.lastReminder ? esc(i.lastReminder) : 'None yet'}</td></tr>`).join('');
  const tab = (f, name) => `<a class="filter${filter === f ? ' is-on' : ''}" href="/invoices?filter=${f}"${filter === f ? ' aria-current="true"' : ''}>${name} <span>${counts[f]}</span></a>`;
  return layout({
    title: 'Invoices', user, msg, err, banner, active: 'invoices',
    body: `<div class="page-head"><h1>Invoices</h1><a class="btn btn-quiet btn-small" href="/export/invoices.csv">Export CSV</a></div>
<nav class="filters" aria-label="Filter invoices">${tab('open', 'Unpaid')}${tab('overdue', 'Overdue')}${tab('paid', 'Paid')}${tab('all', 'All')}</nav>
${invoices.length ? `<div class="table-wrap"><table><thead><tr><th>Invoice</th><th>Client</th><th class="num">Amount due</th><th>Due</th><th>Timing</th><th>Status</th><th>Last reminder</th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<div class="empty"><p>${filter === 'paid' ? 'No paid invoices yet.' : 'No invoices here yet. Import a CSV or add one below.'}</p></div>`}
<div class="cols cols-forms">
<section class="panel"><h2>Import a CSV</h2>
  <p class="quiet">Exports from FreshBooks, Wave, Harvest or a spreadsheet usually work as they are. We look for columns like invoice number, client, email, amount and due date. Importing the same file again updates what's there.</p>
  <form method="post" action="/invoices/import" class="form">
    <label class="file">Choose a CSV file<input type="file" accept=".csv,text/csv" data-csv-target="csvText"></label>
    <label>Or paste the CSV<textarea name="csv" id="csvText" rows="5" required></textarea></label>
    <button class="btn">Import invoices</button>
  </form>
  <p class="quiet"><a href="/static/sample.csv" download>Download a sample CSV</a></p>
</section>
<section class="panel"><h2>Add an invoice</h2>
  <form method="post" action="/invoices" class="form">
    <div class="fields"><label>Invoice number<input name="number" required></label><label>Amount due<input name="amount" type="number" step="0.01" min="0" inputmode="decimal" required></label><label class="narrow">Currency<input name="currency" value="USD" maxlength="3"></label></div>
    <div class="fields"><label>Client or company<input name="clientName" required></label><label>Client email<input name="clientEmail" type="email" required></label></div>
    <div class="fields"><label><span>Contact name <span class="opt">optional</span></span><input name="contactName"></label><label>Issue date<input name="issueDate" type="date"></label><label>Due date<input name="dueDate" type="date" required></label></div>
    <label><span>Payment link <span class="opt">optional</span></span><input name="paymentUrl" type="url" placeholder="https://"></label>
    <button class="btn">Add invoice</button>
  </form>
</section></div>`,
  });
}

function invoiceDetail({ user, inv, client, reminders, sequence, stepStates, point, next, events = [], clientUrl = '', msg, err }) {
  const history = reminders.map((r) => `<li><a href="/reminders/${r.id}">${esc(r.subject)}</a> ${status(r.status)}
    <span class="quiet">${esc(r.stepLabel)}, ${esc(pretty((r.sentAt || r.createdAt).slice(0, 10)))}${r.error ? `. ${esc(r.error)}` : ''}</span></li>`).join('');
  return layout({
    title: `Invoice ${inv.number}`, user, msg, err, active: 'invoices',
    body: `<p class="crumb"><a href="/invoices">All invoices</a></p>
<div class="page-head">
  <div><h1>${esc(client.name)}, ${esc(inv.number)}</h1>
  <p class="invoice-amount">${fig(inv.amount, inv.currency)} <span class="invoice-state">${inv.paused ? status('paused') : status(inv.status)} ${dueLabel(inv)}</span></p></div>
  <div class="actions">
  ${inv.status === 'open' ? `<form method="post" action="/invoices/${inv.id}/paid" class="paid-form"><label class="sr" for="paidOn">Paid on</label><input id="paidOn" type="date" name="paidOn" value="${esc(today())}" max="${esc(today())}"><button class="btn">Mark as paid</button></form>
  <form method="post" action="/invoices/${inv.id}/pause"><button class="btn btn-quiet">${inv.paused ? 'Resume reminders' : 'Pause reminders'}</button></form>` : `<form method="post" action="/invoices/${inv.id}/reopen"><button class="btn btn-quiet">Reopen invoice</button></form>`}
  <form method="post" action="/invoices/${inv.id}/delete" data-confirm="Delete this invoice and its reminder history? This can't be undone."><button class="btn btn-quiet btn-danger">Delete</button></form>
  </div>
</div>
<figure class="trail-fig">${trailSvg({ sequence, stepStates, points: point ? [point] : [], label: `Reminder sequence for invoice ${inv.number}` })}
<figcaption>${inv.status !== 'open' ? 'This invoice is closed, so no more reminders will go out.' : inv.clientSaysPaidAt ? 'The client says this is paid, so reminders are paused. Mark it paid when the money arrives, or resume reminders.' : inv.paused ? 'Reminders are paused for this invoice.' : inv.promisedDate && inv.promisedDate >= today() ? `The client promised payment by ${esc(pretty(inv.promisedDate))}. Reminders wait until the day after.` : next ? `Next reminder: ${esc(next.label)}, ${esc(pretty(next.date))}.` : 'Every step in the sequence has been reached.'}</figcaption></figure>
<div class="cols">
<section><h2>Details</h2><dl class="facts">
  <dt>Client</dt><dd><a href="/clients#c-${client.id}">${esc(client.name)}</a><br>${client.email ? esc(client.email) : '<span class="warn">No email address. Add one on the Clients page.</span>'}</dd>
  <dt>Issued</dt><dd>${esc(pretty(inv.issueDate)) || 'Not recorded'}</dd>
  <dt>Due</dt><dd>${esc(pretty(inv.dueDate))}</dd>
  <dt>From</dt><dd>${esc({ csv: 'CSV import', manual: 'Added by hand', stripe: 'Stripe', xero: 'Xero', quickbooks: 'QuickBooks' }[inv.source] || inv.source)}</dd>
  ${inv.paidAt ? `<dt>Paid</dt><dd>${esc(pretty(inv.paidAt.slice(0, 10)))}</dd>` : ''}
  ${clientUrl ? `<dt>Client page</dt><dd><a href="${esc(clientUrl)}" target="_blank" rel="noopener">Open what your client sees</a><br><span class="quiet small">Every reminder links here. Your client can pay, say it's paid, or promise a date.${inv.portalViewedAt ? ` First opened ${esc(pretty(inv.portalViewedAt.slice(0, 10)))}.` : ' Not opened yet.'}</span></dd>` : ''}
</dl>
<form method="post" action="/invoices/${inv.id}/link" class="inline-form"><label>Payment link<input name="paymentUrl" type="url" value="${esc(inv.paymentUrl)}" placeholder="https://"></label><button class="btn btn-quiet btn-small">Save link</button></form>
</section>
<section>${events.length ? `<h2>Client activity</h2><ul class="rows">${events.map((e) => `<li><span>${esc(eventText(e))}</span><span class="quiet">${esc(pretty(e.createdAt.slice(0, 10)))}</span></li>`).join('')}</ul>` : ''}<h2>Reminders</h2>${reminders.length ? `<ul class="rows">${history}</ul>` : '<p class="quiet">No reminders yet.</p>'}
${inv.status === 'open' ? `<form method="post" action="/invoices/${inv.id}/draft-now"><button class="btn btn-quiet btn-small">Write a reminder now</button></form>` : ''}</section>
</div>`,
  });
}

function clientsPage({ paid, user, clients, tones, msg }) {
  const rows = clients.map((c) => `<form method="post" action="/clients/${c.id}" class="client" id="c-${c.id}">
  <div class="client-head"><h2>${esc(c.name)}</h2><p class="quiet">${c.openCount ? `${plural(c.openCount, 'unpaid invoice')}, ${fig(c.openTotalN, c.cur)}` : 'Nothing unpaid'}${c.history && c.history.paidCount ? `. Pays ${esc(describeLate(c.history.avgDaysLate))} on average (${plural(c.history.paidCount, 'paid invoice')})` : ''}</p>
  <label class="check"><input type="checkbox" name="paused" ${c.paused ? 'checked' : ''}> Pause all reminders</label></div>
  <div class="fields"><label>Company<input name="name" value="${esc(c.name)}" required></label><label>Billing email<input type="email" name="email" value="${esc(c.email)}"></label><label>Contact name<input name="contactName" value="${esc(c.contactName)}"></label></div>
  ${c.bounced ? `<p class="flash flash-err">Emails to ${esc(c.bouncedEmail || c.email)} bounced: ${esc(c.bounceReason || '')}. Reminders to this client are stopped until you change the address.</p>` : ''}
  <fieldset class="seg"><legend>Tone</legend><label><input type="radio" name="tone" value="auto" ${c.tone === 'auto' ? 'checked' : ''}><span>Auto</span></label>${Object.keys(tones).map((t) => `<label><input type="radio" name="tone" value="${t}" ${c.tone === t ? 'checked' : ''}><span>${t[0].toUpperCase() + t.slice(1)}</span></label>`).join('')}</fieldset>
  ${c.auto ? `<p class="quiet small">Auto would use <strong>${esc(c.auto.tone)}</strong>. ${esc(c.auto.reason)}</p>` : ''}
  ${paid ? `<label><span>Notes for drafting <span class="opt">for example: "AP pays on the 15th" or "always pays, just slowly"</span></span><textarea name="notes" rows="2">${esc(c.notes)}</textarea></label>`
    : '<p class="quiet locked">Notes for drafting, like “AP pays on the 15th”, shape Claude-written reminders on the <a href="/billing">paid plan</a>.</p>'}
  <button class="btn btn-small">Save ${esc(c.name)}</button></form>`).join('');
  return layout({
    title: 'Clients', user, msg, active: 'clients',
    body: `<div class="page-head"><div><h1>Clients</h1><p class="quiet">${paid ? 'Tone and notes shape every reminder written to that client.' : 'Tone shapes every reminder written to that client.'}</p></div></div>
${rows || '<div class="empty"><p>Clients appear here when you add or import invoices.</p><a class="btn" href="/invoices">Add invoices</a></div>'}`,
  });
}

function reminderPage({ user, r, inv, client, msg, err }) {
  const editable = ['draft', 'failed'].includes(r.status);
  const fromName = user.fromName || user.businessName || user.name;
  return layout({
    title: r.subject, user, msg, err, active: 'dashboard',
    body: `<p class="crumb"><a href="/invoices/${inv.id}">${esc(client.name)}, ${esc(inv.number)}</a></p>
<div class="page-head"><div><h1>${editable ? 'Review this reminder' : 'Reminder'}</h1>
<p class="quiet">${esc(r.stepLabel)}. ${r.aiGenerated ? 'Drafted with AI.' : 'Drafted from a template.'} ${status(r.status)}${r.error ? ` ${esc(r.error)}` : ''}</p></div></div>
<form method="post" action="/reminders/${r.id}" class="letter letter-edit">
  <dl class="letter-head">
    <dt>To</dt><dd>${esc(client.contactName || client.name)} &lt;${esc(client.email)}&gt;</dd>
    <dt>From</dt><dd>${esc(fromName)}, replies to ${esc(user.replyTo || user.email)}</dd>
    <dt><label for="subj">Subject</label></dt><dd><input id="subj" name="subject" value="${esc(r.subject)}" ${editable ? '' : 'readonly'}></dd>
  </dl>
  <label class="sr" for="body">Message</label>
  <textarea id="body" class="letter-body" name="body" rows="14" ${editable ? '' : 'readonly'}>${esc(r.body)}</textarea>
  ${editable ? `<div class="letter-actions"><button class="btn" name="action" value="send">Send reminder</button><button class="btn btn-quiet" name="action" value="save">Save draft</button>
  <button class="btn btn-quiet" name="action" value="regenerate">Write a new version</button><button class="btn btn-quiet btn-danger" name="action" value="skip">Skip this step</button></div>` : ''}
</form>`,
  });
}

function settingsPage({ paid, price, user, sequence, integrations, emailMode, msg, err }) {
  const seqRows = [...sequence, {}].map((s, i) => `<tr>
    <td><label class="sr" for="off${i}">Days from due date</label><input id="off${i}" type="number" name="offset" value="${s.offset ?? ''}"></td>
    <td><label class="sr" for="lab${i}">Step name</label><input id="lab${i}" name="label" value="${esc(s.label || '')}" placeholder="${i >= sequence.length ? 'Add a step' : ''}"></td>
    <td><label class="sr" for="fir${i}">Firmness</label><select id="fir${i}" name="firmness">${[1, 2, 3, 4, 5].map((f) => `<option ${Number(s.firmness || 3) === f ? 'selected' : ''}>${f}</option>`).join('')}</select></td></tr>`).join('');
  const conn = integrations.map((g) => `<li class="conn">
    <div><h3>${esc(g.label)} ${g.connected ? status('connected') : ''}</h3>
    ${g.connected ? `<p class="quiet">${esc(g.accountName || '')}${g.lastSyncAt ? `. Last synced ${esc(pretty(g.lastSyncAt.slice(0, 10)))}` : ''}</p>${g.lastError ? `<p class="flash flash-err">${esc(g.lastError)}</p>` : ''}`
      : g.key === 'stripe' ? '<p class="quiet">Paste a restricted key from Stripe with read access to Invoices and Customers.</p>'
      : g.configured ? '<p class="quiet">Sign in to give Kruux read-only access to your invoices.</p>'
      : `<p class="quiet">Not available yet: the app owner needs to add ${g.key === 'xero' ? 'Xero' : 'QuickBooks'} app keys to the server settings.</p>`}</div>
    <div class="conn-actions">${g.connected ? `<form method="post" action="/integrations/${g.key}/sync"><button class="btn btn-small">Sync now</button></form>
      <form method="post" action="/integrations/${g.key}/disconnect"><button class="btn btn-small btn-quiet">Disconnect</button></form>`
      : g.key === 'stripe' ? `<form method="post" action="/integrations/stripe" class="inline-form"><label class="sr" for="rk">Stripe restricted key</label><input id="rk" name="apiKey" placeholder="rk_live_..." required><button class="btn btn-small">Connect Stripe</button></form>`
      : g.configured ? `<a class="btn btn-small" href="/integrations/${g.key}/connect">Connect ${esc(g.label)}</a>` : ''}</div></li>`).join('');
  return layout({
    title: 'Settings', user, msg, err, active: 'settings',
    body: `<div class="page-head"><h1>Settings</h1></div>
<section class="setting"><div class="setting-intro"><h2>Connections</h2><p class="quiet">Unpaid invoices sync every hour. Anything paid or voided there is closed here.</p></div>
${paid ? `<ul class="conns">${conn}</ul>` : `<div class="locked-panel"><p>Connect Stripe, QuickBooks or Xero on the paid plan, and invoices paid there stop getting reminders on their own. On the free plan, upload a CSV or add invoices by hand, and mark them paid yourself.</p><a class="btn btn-small" href="/billing">Upgrade for ${esc(price)} a month</a></div>`}</section>
<section class="setting"><div class="setting-intro"><h2>Reminder sequence</h2><p class="quiet">${paid ? 'Days are counted from the due date; use a negative number for before it. Firmness runs from 1, a gentle heads-up, to 5, a final request. Clear a row\'s name to remove it.' : 'The free plan uses this five-step schedule. Change the steps and timing on the paid plan.'}</p></div>
${!paid ? `<div class="form">${trailSvg({ sequence, label: 'Your reminder sequence' })}<p><a href="/billing">Upgrade to edit the schedule</a></p></div>` : `<form method="post" action="/settings/sequence" class="form">
  ${trailSvg({ sequence, label: 'Your current reminder sequence' })}
  <table class="seq"><thead><tr><th>Days from due date</th><th>Step name</th><th>Firmness</th></tr></thead><tbody>${seqRows}</tbody></table>
  <div class="row-actions"><button class="btn">Save sequence</button><button class="btn btn-quiet" name="reset" value="1">Reset to the default</button></div></form>`}</section>
<section class="setting"><div class="setting-intro"><h2>How your emails are signed</h2><p class="quiet">Clients see your name, and replies go to your own inbox.</p></div>
<form method="post" action="/settings" class="form">
  <div class="fields"><label>Your name<input name="name" value="${esc(user.name)}"></label><label>Business name<input name="businessName" value="${esc(user.businessName)}"></label></div>
  <div class="fields"><label>Name shown on emails<input name="fromName" value="${esc(user.fromName)}" placeholder="${esc(user.name)}"></label><label>Replies go to<input type="email" name="replyTo" value="${esc(user.replyTo)}" placeholder="${esc(user.email)}"></label></div>
  <label>Signature<textarea name="signature" rows="3" placeholder="${esc(user.name)}">${esc(user.signature)}</textarea></label>
  <label><span>Time zone <span class="opt">reminders are written on your calendar day</span></span><select name="timezone">
    <option value="">UTC</option>${timeZones.map((z) => `<option${z === user.timezone ? ' selected' : ''}>${esc(z)}</option>`).join('')}</select></label>
  ${paid ? `<label class="check"><input type="checkbox" name="autoSend" ${user.autoSend ? 'checked' : ''}> Send reminders automatically, without waiting for my review</label>`
    : '<p class="quiet locked">Automatic sending is part of the <a href="/billing">paid plan</a>. On the free plan you review and send each reminder.</p>'}
  <p class="quiet">${emailMode === 'preview' ? 'Email is in preview mode: reminders go to your Outbox only.' : `Email is sent through ${esc(emailMode === 'smtp' ? 'your SMTP server' : 'Resend')}.`}</p>
  <button class="btn">Save settings</button></form></section>
<section class="setting" id="payments"><div class="setting-intro"><h2>Getting paid</h2><p class="quiet">What your client sees when they open a reminder, and the extras that help invoices get paid.</p></div>
<form method="post" action="/settings/payments" class="form">
  <label class="check"><input type="checkbox" name="clientPage" ${user.clientPage !== false ? 'checked' : ''}> Link each reminder to a page where the client can pay, say it’s paid, or promise a date</label>
  <label><span>How to pay you <span class="opt">shown on that page when an invoice has no payment link: bank details, a PayPal.me or Stripe payment link</span></span><textarea name="paymentInstructions" rows="3">${esc(user.paymentInstructions)}</textarea></label>
  <fieldset class="fee"><legend>Late fee</legend>
    <label class="check"><input type="checkbox" name="lateFeeOn" ${user.lateFee ? 'checked' : ''}> My invoices or contract include a late fee. Mention it in firm reminders (steps with firmness 4 and 5).</label>
    <div class="fields"><label>Amount<input name="lateFeeValue" inputmode="decimal" value="${esc(user.lateFee?.value ?? '')}" placeholder="1.5"></label>
    <label>Type<select name="lateFeeKind"><option value="percent" ${user.lateFee?.kind !== 'flat' ? 'selected' : ''}>% of the invoice</option><option value="flat" ${user.lateFee?.kind === 'flat' ? 'selected' : ''}>Flat amount</option></select></label></div>
    <p class="quiet small">Only turn this on if your terms really include a fee. Kruux never mentions one otherwise.</p>
  </fieldset>
  <label class="check"><input type="checkbox" name="weeklyDigest" ${user.weeklyDigest !== false ? 'checked' : ''}> Email me a summary every Monday: what’s owed, what came in, and what clients said</label>
  <p class="quiet small">Your data: <a href="/export/invoices.csv">export invoices</a> or <a href="/export/reminders.csv">export reminders</a> as CSV.</p>
  <button class="btn">Save</button></form></section>`,
  });
}

function outboxPage({ user, emails, emailMode }) {
  return layout({
    title: 'Outbox', user, active: 'outbox',
    body: `<div class="page-head"><div><h1>Outbox</h1><p class="quiet">${emailMode === 'preview' ? 'Email is in preview mode, so these reminders were not delivered. Set up Resend or SMTP to send them to clients.' : 'Reminders sent before email delivery was set up.'}</p></div></div>
${emails.map((e) => `<article class="letter letter-sent"><dl class="letter-head"><dt>To</dt><dd>${esc(e.to)}</dd><dt>From</dt><dd>${esc(e.from)}, replies to ${esc(e.replyTo)}</dd><dt>Subject</dt><dd>${esc(e.subject)}</dd><dt>Written</dt><dd>${esc(pretty(e.createdAt.slice(0, 10)))}</dd></dl><div class="letter-body">${esc(e.text)}</div></article>`).join('')
  || '<div class="empty"><p>No emails yet. Reminders you send in preview mode will appear here.</p></div>'}`,
  });
}

function billingPage({ user, enabled, paid, price, limit, open, results: r, msg, err }) {
  const tally = r && r.sentCount ? `<dl class="tally">
  <div><dt>Reminders sent</dt><dd class="fig">${r.sentCount}</dd></div>
  <div><dt>Invoices paid after a reminder</dt><dd class="fig">${r.paidCount}</dd></div>
  <div><dt>Paid on those invoices</dt><dd class="fig">${esc(money(r.paidN, r.cur))}</dd></div>
</dl>` : '';
  const lists = planLists({ price, limit });
  const body = !enabled ? '<section class="panel panel-narrow"><p>Billing isn\'t set up on this server, so every account has the paid plan’s features.</p></section>'
    : paid ? `<section class="panel panel-narrow"><p>You’re on the paid plan, <span class="fig">${esc(price)}</span> a month. Reminders are drafted on schedule${user.autoSend ? ' and sent automatically' : ''}.</p>${tally}<form method="post" action="/billing/portal"><button class="btn btn-quiet">Manage subscription</button></form></section>`
    : `<p class="summary">You’re on the free plan, tracking ${open} of ${limit} open invoices.</p>${tally}
<div class="plan-cols plan-cols-app">${planColumns(lists, 'h2')}</div>
<form method="post" action="/billing/checkout"><button class="btn">Upgrade for ${esc(price)} a month</button></form>
<p class="quiet">Cancel any time. If you do, you keep your invoices and reminder history on the free plan.</p>`;
  return layout({ title: 'Billing', user, msg, err, active: 'billing', body: `<div class="page-head"><h1>Billing</h1></div>${body}` });
}

function errorPage(user, statusCode, message) {
  const body = `<section class="empty"><h1>${statusCode === 404 ? "This page doesn't exist" : 'Something went wrong'}</h1><p>${esc(message)}</p><a class="btn" href="/">Go to the start</a></section>`;
  return user ? layout({ title: 'Error', user, body }) : publicLayout({ title: 'Error', meta: { noindex: true }, body: `<div class="auth-sheet">${body}</div>` });
}

// What the client sees: their invoice, how to pay, and three one-click answers.
function clientPage({ invoice, user, client, from, amount, due, daysLate, minPromise, maxPromise, done, err }) {
  const open = invoice.status === 'open';
  const pay = invoice.paymentUrl ? `<p><a class="btn btn-pay" href="${esc(invoice.paymentUrl)}" rel="noopener">Pay ${esc(amount)} now</a></p>`
    : user.paymentInstructions ? `<div class="pay-how"><h2>How to pay</h2><p>${esc(user.paymentInstructions).replace(/\n/g, '<br>')}</p></div>` : '';
  const status = !open ? 'This invoice is settled. Thank you!'
    : invoice.clientSaysPaidAt ? 'You told us this is paid. Thank you! Reminders have stopped.'
    : invoice.promisedDate && invoice.promisedDate >= today() ? `You said you'd pay by ${pretty(invoice.promisedDate)}. No reminders until then.`
    : daysLate > 0 ? `${daysLate} day${daysLate === 1 ? '' : 's'} past due` : daysLate === 0 ? 'Due today' : `Due in ${-daysLate} day${daysLate === -1 ? '' : 's'}`;
  return `${head(`Invoice ${invoice.number} from ${from}`, { noindex: true })}<body class="public client-page">
<main class="auth-sheet client-sheet" id="main">
  <p class="quiet">Invoice from <strong>${esc(from)}</strong></p>
  <h1>${esc(amount)}</h1>
  <dl class="facts"><dt>Invoice</dt><dd>${esc(invoice.number)}</dd><dt>For</dt><dd>${esc(client.name || '')}</dd><dt>Due</dt><dd>${esc(due)}</dd><dt>Status</dt><dd>${esc(status)}</dd></dl>
  ${done ? `<p class="flash flash-ok" role="status">${esc(done)}</p>` : ''}${err ? `<p class="flash flash-err" role="alert">${esc(err)}</p>` : ''}
  ${open && !done ? `${pay}
  <div class="answers">
    <h2>${pay ? 'Or let' : 'Let'} ${esc(from)} know</h2>
    <form method="post" class="answer"><input type="hidden" name="action" value="paid"><button class="btn btn-quiet">I’ve already paid</button></form>
    <form method="post" class="answer answer-date"><input type="hidden" name="action" value="promise"><label>I’ll pay by<input type="date" name="date" min="${esc(minPromise)}" max="${esc(maxPromise)}" required></label><button class="btn btn-quiet">Confirm date</button></form>
    <form method="post" class="answer answer-q"><input type="hidden" name="action" value="question"><label>Something’s wrong, or I need a copy<textarea name="note" rows="2" maxlength="1000" placeholder="For example: please send it to accounts@…"></textarea></label><button class="btn btn-quiet">Send message</button></form>
  </div>` : ''}
  <p class="quiet small powered">Payment reminders by <a href="/">Kruux</a></p>
</main></body></html>`;
}

function forgotForm({ err, sent, email = '' }) {
  return publicLayout({
    title: 'Reset your password', bodyClass: 'auth', meta: { noindex: true }, err,
    body: `<section class="auth-sheet">
<h1>Reset your password</h1>
${sent ? `<p>If <strong>${esc(email)}</strong> has a Kruux account, a reset link is on its way. It works for one hour.</p><p class="quiet"><a href="/login">Back to log in</a></p>`
  : `<p class="quiet">Enter the email you signed up with and we’ll send you a link to choose a new password.</p>
<form method="post" action="/forgot" class="form">
  <label>Email<input type="email" name="email" value="${esc(email)}" autocomplete="email" required></label>
  <button class="btn">Send reset link</button>
</form>
<p class="quiet"><a href="/login">Back to log in</a></p>`}
</section>`,
  });
}

function resetForm({ token, err, invalid }) {
  return publicLayout({
    title: 'Choose a new password', bodyClass: 'auth', meta: { noindex: true }, err,
    body: `<section class="auth-sheet">
<h1>Choose a new password</h1>
${invalid ? '<p>This reset link has expired or was already used.</p><p><a class="btn" href="/forgot">Send a new link</a></p>'
  : `<form method="post" action="/reset/${esc(token)}" class="form">
  <label><span>New password <span class="opt">8 characters or more</span></span><input type="password" name="password" minlength="8" autocomplete="new-password" required></label>
  <button class="btn">Save and log in</button>
</form>`}
</section>`,
  });
}

module.exports = { esc, layout, landing, authForm, dashboard, invoicesPage, invoiceDetail, clientsPage, reminderPage, settingsPage, outboxPage, billingPage, templatesPage, forgotForm, resetForm, clientPage, errorPage, trailSvg, freeBanner, waitlistNotice, waitlistAction, waitlistAdmin, privacyPage, planLists, SITE_DESCRIPTION };
