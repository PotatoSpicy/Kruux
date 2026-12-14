# Kruux: invoice chaser for freelancers and small agencies

Kruux sends polite, AI-drafted payment reminders for invoices from Stripe, QuickBooks Online, Xero or a CSV. Each client gets its own tone. Reminders stop as soon as an invoice is paid. There are two plans: Free and Paid ($24.99/month).

Check trademarks for "Kruux" in your market before you launch under it.

## Run it locally (Windows, Mac or Linux)

You need **Node.js 20 or newer** (https://nodejs.org). Then, in this folder:

```bash
npm install
copy .env.example .env      # on Mac/Linux: cp .env.example .env
npm start
```

Open http://localhost:3000, create an account and import `public/sample.csv` (there's a download link on the Invoices page). Then click **Sync & check now** on the dashboard.

Out of the box, without any keys, the app works like this:
- **AI drafting** uses built-in templates. Add `ANTHROPIC_API_KEY` to get Claude-written drafts that follow each client's tone, notes and reminder history.
- **Email** runs in *preview mode*. "Sent" emails land in the in-app **Outbox** and nothing leaves your machine.
- **Billing** is off, so every account gets the Paid features (see Plans below).

`npm test` runs an end-to-end smoke test (signup, import, drafting, sending, paid detection, permissions, Stripe webhook).

## Landing page on GitHub Pages (static, emails in Supabase)

GitHub Pages can't run the Node server, so this version of the landing page is static and its waitlist form writes straight to a Supabase table. There is **no confirmation email** and no per-visitor rate limit in this setup; for double opt-in, use the Node deployment below instead.

1. **Database.** Run `supabase/kruux_waitlist.sql` in your Supabase project (SQL editor). Visitors can only add an email and the form name; nobody can read the table without your dashboard login.
2. **Build.** With your project's URL and *publishable* key (Project Settings → API Keys):
   ```bash
   SUPABASE_URL=https://<ref>.supabase.co SUPABASE_PUBLISHABLE_KEY=sb_publishable_... SITE_URL=https://<user>.github.io/<repo>/ CONTACT_EMAIL=you@yourdomain.com npm run build:pages
   ```
   The build refuses secret keys. `CONTACT_EMAIL` goes on the privacy page so people can ask to be removed.
3. **Publish.** Push the contents of `dist/` to the `gh-pages` branch, then in GitHub: Settings → Pages → Deploy from a branch → `gh-pages` / root.
4. **Read sign-ups** in Supabase: Table Editor → `kruux_waitlist` (export to CSV from there).

## Deploy the landing page

`LANDING_ONLY=true` makes the server answer only the landing page, the waitlist, `/privacy`, `/healthz`, `/robots.txt` and your `/admin/waitlist` view. Logins, the invoice app, billing and the reminder schedule are all switched off (their URLs return 404). The `Dockerfile` sets this for you.

**1. Email.** Create a [Resend](https://resend.com) account (or use any SMTP provider), add your domain and finish its SPF/DKIM records until it shows as verified. Without this, confirmation emails won't arrive.

**2. Host.** Any host that builds a Dockerfile and offers a persistent disk works (Render, Railway, Fly.io, a VPS). On Render, for example: New → Web Service → this repo → Docker, then add a Disk mounted at `/data`. The health check path is `/healthz`.

**3. Settings.** Set these on the host:

| Setting | Value |
|---|---|
| `BASE_URL` | Your public address, e.g. `https://kruux.com` (required) |
| `RESEND_API_KEY` | From Resend (required, or set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`) |
| `EMAIL_FROM` | An address on your verified domain, e.g. `hello@kruux.com` (required) |
| `ADMIN_PASSWORD` | A long password for `/admin/waitlist` |
| `WAITLIST_NOTIFY` | Your own email, to hear about each confirmed sign-up |
| `EMAIL_REPLY_TO` | Optional: where replies to the confirmation email go |

The Dockerfile already sets `NODE_ENV=production`, `LANDING_ONLY=true` and `DATA_FILE=/data/kruux.db`. Without Docker, set those three yourself and run `npm ci --omit=dev && npm start`.

In production the server **refuses to start** if `BASE_URL` isn't https, no email provider is set, or `EMAIL_FROM` is missing, and the log says which. It also warns about a missing `ADMIN_PASSWORD`, `DATA_FILE` or `WAITLIST_NOTIFY`.

**4. Check it.** After the first deploy: sign up with your own address, click the link in the email, press **Confirm my email**, then open `/admin/waitlist` and download the CSV.

Notes:
- The app expects one proxy in front of it (true on Render, Railway and Fly) so it can rate-limit by visitor. If you put another proxy or CDN in front, set `TRUST_PROXY` to the number of proxies.
- Sign-ups are stored in one JSON file. That's fine for a waitlist on a single server; don't run more than one instance against the same disk.
- Back up `/data/kruux.db` now and then, or download the CSV.
- Read `/privacy` before launch and adjust it if your setup differs (for example, if you add analytics).

## Waitlist (validating demand before launch)

The landing page at `/` collects emails instead of account sign-ups. Each address gets a confirmation email, and only addresses whose owner clicks **Confirm my email** count as confirmed. The confirm link opens a page with a button rather than confirming on load, so corporate link scanners can't confirm addresses by themselves.

- **See sign-ups**: set `ADMIN_PASSWORD`, then open `/admin/waitlist` (any username, that password). It shows confirmed vs. total sign-ups, which form they used (top or bottom of the page), and a CSV download. Without `ADMIN_PASSWORD` those pages return 404.
- **Get told about each one**: set `WAITLIST_NOTIFY` to your own address to get an email whenever someone confirms.
- **Locally**, with no email provider set, confirmation emails are printed in the server console, so you can click the link from there.
- **Abuse protection**: a hidden honeypot field, 6 submissions per IP per 10 minutes, and at most one confirmation email per address every 2 minutes.
- People can remove themselves from `/waitlist/leave/<token>` (linked from the confirm page).
- `BASE_URL` must be your public `https://` address, or the links in the emails will point at localhost.

The app itself (dashboard, invoices, reminders) still works at `/signup` and `/login`.

## Plans

Every rule lives in `src/plans.js`, and the landing and billing pages read their feature lists from the same place in `src/views.js` (`planLists`).

| | Free | Paid ($24.99/mo) |
|---|---|---|
| Open invoices | Up to 5 at a time (paid ones don't count) | Unlimited |
| Getting invoices in | CSV and manual entry | Plus Stripe, QuickBooks and Xero sync |
| When reminders are drafted | Only when the user clicks **Draft due reminders** | On schedule, every `SCHEDULER_MINUTES` |
| Sending | One at a time, by the user | After approval, **Send all**, or auto-send |
| Drafts | Templates | Claude-written (with `ANTHROPIC_API_KEY`), using client notes |
| Reminder schedule | The default five steps | Editable |
| Email footer | "Sent with Kruux" | None |
| Tone per client, pause, stop when paid, replies to your inbox | Yes | Yes |

- New accounts start on Free. There is no trial.
- When the 5-invoice limit is reached, CSV rows and manual invoices past it are refused with a message, and so is reopening a paid invoice. Downgrading never deletes anything; it just stops new invoices until the user is under 5 again.
- **If billing isn't set up** (no `STRIPE_SECRET_KEY` / `STRIPE_PRICE_ID`), every account gets the Paid features. That keeps local use simple, but it means you need billing configured to see the free plan.

## How the reminder engine works

The default sequence is: 3 days before due, then 1, 7, 14 and 30 days after. Users can edit it under Settings.

- The engine runs every `SCHEDULER_MINUTES` (default 60) for paid accounts. It also runs when someone clicks **Sync and check now** (paid) or **Draft due reminders** (free).
- On each run it syncs any connected accounts. Invoices that are no longer open there are marked paid and their pending drafts are skipped.
- Each open invoice gets **one** reminder for the latest step whose date has arrived. Steps are never duplicated, and older unsent drafts are superseded.
- If an invoice's first reminder falls on a late step, firmness is capped at 3. Nobody gets "final notice" as a first email.
- Drafts wait on the dashboard for approval unless the user turns on **Auto-send**.
- Replies go to the user's own email (Reply-To), not to the app.
- Users can pause reminders per invoice or per client.
- Only one engine run per user happens at a time, and each reminder is claimed before it's sent, so a client never gets the same email twice.
- A failed send is retried on the next run when auto-send is on, up to 3 attempts. Failed reminders also show on the dashboard with **Try again**.
- Reminders are matched to steps by their timing (days from due), so editing the sequence never stalls or repeats a reminder.
- "Today" is the user's own calendar day. The time zone is taken from the browser at sign-up and can be changed under Settings.

## Getting paid faster

- **Client page.** Each reminder links to a private page for that invoice (`/p/<token>`). The client sees the amount and how to pay (the invoice's payment link, or the payment instructions from Settings). They can answer in one click: **I've already paid** (reminders pause and you're asked to confirm), **I'll pay by…** (reminders hold until the day after that date, up to 60 days out), or **send a message** (reminders pause). You get an email for each answer and it shows on the dashboard. Invoices that already have a payment link keep the direct link in the email too.
- **Cash panel** on the dashboard: unpaid amounts by how late they are, money expected in the next 7 days (including promised dates), totals paid after a Kruux reminder, and average days late.
- **Auto tone.** New clients start on *Auto*: warm until there's history, then warm, neutral or direct depending on how late that client usually pays. The Clients page shows each client's average and what Auto would pick.
- **Late fees.** Off by default. Turn it on under Settings only if your terms include one; it's mentioned only on firm steps (4 and 5) of overdue invoices.
- **Monday summary.** A weekly email with what's owed, what came in, what clients said, and what's waiting for review. On by default; switch it off under Settings.
- **CSV export** of invoices (with days late and paid dates) and of reminders.
- **Bounces.** With `RESEND_WEBHOOK_SECRET` set and a Resend webhook pointed at `{BASE_URL}/webhooks/email`, a bounced or spam-flagged address is flagged on the client and its reminders stop until the address changes.

## Data and security

- Data lives in SQLite (`data/kruux.db`, using Node's built-in `node:sqlite`, so nothing native to install). Each change is written straight away. An existing `data/db.json` is moved in automatically on first start. On Node versions without `node:sqlite`, or with a `DATA_FILE` ending in `.json`, the original JSON file store is used.
- Stripe keys and OAuth tokens are encrypted on disk with AES-256-GCM. Set `ENCRYPTION_KEY` in production; locally a key is generated into `data/.encryption-key`. Keep it backed up: without it, stored keys can't be read and users have to reconnect.
- Password reset by email (one-time link, valid one hour), and rate limits on log-in, sign-up and reset requests.

## Steps that need a human

1. **Email domain**: sign up at Resend (or any SMTP provider) and verify your sending domain (SPF/DKIM/DMARC). Then set `RESEND_API_KEY` (or `SMTP_*`) and `EMAIL_FROM`.
2. **Xero**: create an app at developer.xero.com. Use the redirect URI `{BASE_URL}/integrations/xero/callback`, then set `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET`. Xero apps created after March 2026 may need *granular* scopes (for example `accounting.invoices.read` instead of `accounting.transactions.read`), so set `XERO_SCOPES` to match your app's scope list. Going past 25 connected organisations requires Xero app certification.
3. **QuickBooks**: create an app at developer.intuit.com. Use the redirect URI `{BASE_URL}/integrations/quickbooks/callback`, then set `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET`. Test with `QBO_ENV=sandbox`. Switching to production requires Intuit's app assessment.
4. **Stripe (customer invoices)**: no app registration is needed. Each user pastes a *restricted* key with read access to Invoices and Customers. An upgrade path is Stripe Connect OAuth.
5. **Stripe (your $24.99/mo billing)**: create a $24.99/month recurring price and set `STRIPE_SECRET_KEY` and `STRIPE_PRICE_ID`. Then add a webhook to `{BASE_URL}/billing/webhook` for `checkout.session.completed` and `customer.subscription.*` events, and set `STRIPE_WEBHOOK_SECRET`. Enable the Customer Portal in Stripe settings.
6. **Deploy**: any Node host with a persistent disk works (Render, Railway, Fly.io, a VPS). Set `NODE_ENV=production` and an `https://` `BASE_URL`.
7. **Search**: `BASE_URL` also drives canonical URLs, the social preview image (`public/og.jpg`) and the sitemap, so set it before launch. Then add the site to Google Search Console and Bing Webmaster Tools and submit `{BASE_URL}/sitemap.xml`.

## Before real customers: production checklist

- **Database**: SQLite on one server is fine for a good few hundred users. Move to Postgres when you need more than one server; all access goes through `src/db.js`.
- Set `ENCRYPTION_KEY` and back it up.
- Add email verification at sign-up.
- Check the email rules (CAN-SPAM, GDPR) for your market. Reminders about an invoice are transactional, and the client page lets a client stop them by answering.
- Bounce handling covers Resend. Add a Postmark or SMTP equivalent if you use those.
- Test the Xero and QuickBooks syncs against sandbox companies. That code follows their documented APIs but has not been run against live accounts yet.

## Project layout

```
src/server.js        routes
src/scheduler.js     reminder engine (which step, when, dedupe, auto-send)
src/ai.js            Claude drafting + template fallback
src/mailer.js        Resend / SMTP / preview outbox
src/importer.js      CSV parsing + invoice/client upserts
src/integrations/    stripe.js, xero.js, quickbooks.js, oauth.js
src/plans.js         Free vs. Paid rules (limits, gates, default schedule)
src/billing.js       $24.99/mo subscription via Stripe Checkout + webhook
scripts/build-pages.js  static landing page for GitHub Pages → dist/
supabase/kruux_waitlist.sql  waitlist table for the static page
src/waitlist.js      landing-page waitlist: double opt-in, owner view, CSV
src/views.js         server-rendered HTML
src/db.js            SQLite store (JSON fallback), secrets encrypted at rest
src/portal.js        the client's invoice page and their one-click answers
src/insights.js      aging, days late, expected cash, auto tone
src/digest.js        the Monday summary email
src/account.js       password reset and log-in rate limits
src/email-events.js  Resend bounce/complaint webhook
public/brand/        logo files (see public/brand/README.md)
public/landing.js    three.js background + waitlist form (three is served from node_modules)
test/                smoke.js (end to end), store.js (database), features.js (getting-paid features)
```
