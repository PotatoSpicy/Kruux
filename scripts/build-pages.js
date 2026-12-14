// Builds the landing page as a static site for GitHub Pages, into dist/.
//
//   SUPABASE_URL=https://<ref>.supabase.co SUPABASE_PUBLISHABLE_KEY=sb_publishable_... \
//   SITE_URL=https://<user>.github.io/<repo>/ npm run build:pages
//
// The waitlist form posts straight to the kruux_waitlist table in Supabase (see
// supabase/kruux_waitlist.sql). The publishable key is meant to be public: the table
// only lets visitors insert an email and a form name, never read anything.
// All links are relative, so the site works under a project path like /kruux/.
const fs = require('fs');
const path = require('path');

process.env.LANDING_ONLY = 'true'; // no "Log in" link: there is no app on Pages
const SITE_URL = (process.env.SITE_URL || '').replace(/\/?$/, '/');
process.env.BASE_URL = SITE_URL.replace(/\/$/, ''); // canonical and og:url
const V = require('../src/views');
const { landingDemo } = require('../src/demo');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_PUBLISHABLE_KEY || '';
const missing = [['SUPABASE_URL', SUPABASE_URL], ['SUPABASE_PUBLISHABLE_KEY', KEY], ['SITE_URL', process.env.SITE_URL]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`Set ${missing.join(', ')} first. See the comment at the top of scripts/build-pages.js.`);
  process.exit(1);
}
// Refuse anything but a public key: a secret or service_role key in a public page gives away the whole database.
const jwtRole = KEY.startsWith('eyJ') ? (() => { try { return JSON.parse(Buffer.from(KEY.split('.')[1], 'base64url')).role; } catch { return '?'; } })() : null;
if (KEY.startsWith('sb_secret_') || (jwtRole && jwtRole !== 'anon')) {
  console.error('That is a secret key. Use the publishable (or legacy anon) key: it is the only one safe to put in a public page.');
  process.exit(1);
}

const root = path.join(__dirname, '..');
const out = path.join(root, 'dist');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'static'), { recursive: true });

// Server paths become relative ones that work under https://<user>.github.io/<repo>/.
const relative = (html) => html
  .replaceAll('"/static/', '"./static/')
  .replaceAll('href="/privacy"', 'href="./privacy.html"')
  .replaceAll('href="/#join"', 'href="./#join"')
  .replaceAll('href="/"', 'href="./"');

const remote = { endpoint: `${SUPABASE_URL}/rest/v1/kruux_waitlist`, key: KEY };
const contact = process.env.CONTACT_EMAIL || '';
fs.writeFileSync(path.join(out, 'index.html'), relative(V.landing({ ...landingDemo(), remote })));
fs.writeFileSync(path.join(out, 'privacy.html'), relative(V.privacyPage({ staticSite: true, contact })));
// GitHub Pages serves 404.html for any missing path, however deep, so it uses absolute URLs.
fs.writeFileSync(path.join(out, '404.html'), relative(V.errorPage(null, 404, 'That page does not exist.')).replaceAll('"./', `"${SITE_URL}`));

for (const f of ['style.css', 'app.js', 'favicon.svg', 'og.jpg']) fs.copyFileSync(path.join(root, 'public', f), path.join(out, 'static', f));
fs.cpSync(path.join(root, 'public', 'brand'), path.join(out, 'static', 'brand'), { recursive: true });

// One minified file with only the parts of three.js the background uses (about a third of the full library).
require('esbuild').buildSync({
  entryPoints: [path.join(root, 'public', 'landing.js')],
  outfile: path.join(out, 'static', 'landing.js'),
  bundle: true, minify: true, format: 'esm', target: 'es2020', logLevel: 'warning',
  alias: { three: path.join(root, 'node_modules', 'three', 'build', 'three.module.js') },
});
const indexFile = path.join(out, 'index.html');
fs.writeFileSync(indexFile, fs.readFileSync(indexFile, 'utf8').replace(/<script type="importmap">.*?<\/script>/, ''));

// For search engines and AI assistants: the page list, and a plain-language summary of the facts on the page.
const today = new Date().toISOString().slice(0, 10);
fs.writeFileSync(path.join(out, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${SITE_URL}</loc><lastmod>${today}</lastmod></url>
  <url><loc>${SITE_URL}privacy.html</loc><lastmod>${today}</lastmod></url>
</urlset>
`);
const { price, freeLimit } = landingDemo();
const plans = V.planLists({ price, limit: freeLimit });
// Items read as one sentence here: lowercase each item's first letter, except acronyms like CSV.
const asList = (items) => items.map((t, i) => (i && /^[A-Z][a-z]/.test(t) ? t[0].toLowerCase() + t.slice(1) : t)).join('; ');
fs.writeFileSync(path.join(out, 'llms.txt'), `# Kruux

> ${V.SITE_DESCRIPTION} Kruux is in development; the waitlist is open.

## How it works
- Connect invoices: Kruux reads unpaid invoices from Stripe, QuickBooks or Xero, or a CSV from any other invoicing tool. It works alongside the tool you already use.
- Approve the drafts: each reminder is written in the tone you choose for that client (warm, neutral or direct).
- Get paid: reminders stop when an invoice is marked paid.

## Plans
- ${plans.free.name} (${plans.free.price}): ${asList(plans.free.items)}.
- ${plans.paid.name} (${plans.paid.price} ${plans.paid.per}): ${asList(plans.paid.items)}.

## Status
In development. Both plans open at the same time. People on the waitlist get one email when they do.

## Pages
- Home and waitlist: ${SITE_URL}
- Privacy: ${SITE_URL}privacy.html
`);
fs.writeFileSync(path.join(out, '.nojekyll'), ''); // serve files as they are, no Jekyll processing

// Fail the build if any root-absolute link survived; it would 404 under the project path.
for (const f of ['index.html', 'privacy.html']) {
  const leftovers = fs.readFileSync(path.join(out, f), 'utf8').match(/(?:href|src|action)="\/(?!\/)[^"]*"/g);
  if (leftovers) { console.error(`${f} still has absolute links: ${leftovers.join(', ')}`); process.exit(1); }
}
console.log(`Built dist/ for ${SITE_URL}${contact ? '' : '\nNote: CONTACT_EMAIL is not set, so the privacy page has no way for people to ask to be removed.'}`);
