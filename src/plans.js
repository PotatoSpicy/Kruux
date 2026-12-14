// The two plans, and every rule that differs between them, in one place.
//
// Free: up to 5 open invoices, CSV and manual entry, template drafts written only when the
//       user asks, sent one at a time by the user, a "Sent with Kruux" footer.
// Paid: unlimited invoices, Stripe/QuickBooks/Xero sync, reminders drafted on schedule and
//       optionally sent automatically, Claude-written drafts that use client notes, an
//       editable schedule, send-all, no footer.
//
// Safety features (stop when paid, pause, replies to your own inbox, tone) are on both plans.
const db = require('./db');
const billing = require('./billing');

const PRICE = '$24.99';
const FREE_OPEN_INVOICES = 5;

const DEFAULT_SEQUENCE = [
  { offset: -3, label: 'Friendly heads-up', firmness: 1 },
  { offset: 1, label: 'Just past due', firmness: 2 },
  { offset: 7, label: 'One-week follow-up', firmness: 3 },
  { offset: 14, label: 'Two-week follow-up', firmness: 4 },
  { offset: 30, label: 'Final reminder', firmness: 5 },
];

// With billing not set up on this server (local use, self-hosting) everyone gets the paid plan.
const isPaid = (user) => !billing.enabled() || user?.plan === 'active';

const sequenceFor = (user) => (isPaid(user) && user.sequence?.length ? user.sequence : DEFAULT_SEQUENCE);

const openInvoiceCount = (userId) => db.all('invoices', (i) => i.userId === userId && i.status === 'open').length;

// Can this user start tracking one more open invoice?
function hasRoomForOpenInvoice(userId) {
  const user = db.get('users', userId);
  return !user || isPaid(user) || openInvoiceCount(userId) < FREE_OPEN_INVOICES;
}

const LIMIT_MESSAGE = `The free plan tracks up to ${FREE_OPEN_INVOICES} open invoices. Mark one paid or delete it to make room, or upgrade for unlimited invoices.`;

function footer() {
  const url = (process.env.BASE_URL || '').replace(/\/$/, '');
  return `\n\n--\nSent with Kruux, payment reminders for freelancers${url ? `: ${url}` : '.'}`;
}

module.exports = { PRICE, FREE_OPEN_INVOICES, DEFAULT_SEQUENCE, LIMIT_MESSAGE, isPaid, sequenceFor, openInvoiceCount, hasRoomForOpenInvoice, footer };
