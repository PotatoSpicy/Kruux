// Shared upsert logic for CSV imports, manual entry and accounting-tool syncs.
const db = require('./db');
const plans = require('./plans');
const LIMIT_SKIP = `free plan limit of ${plans.FREE_OPEN_INVOICES} open invoices`;
const { normalizeDate, today, addDays } = require('./dates');

// ---------- CSV parsing (RFC 4180-ish: quoted fields, escaped quotes, CRLF) ----------
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  const src = String(text).replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const nonEmpty = rows.filter((r) => r.some((v) => v.trim() !== ''));
  if (!nonEmpty.length) return [];
  const headers = nonEmpty[0].map((h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
  return nonEmpty.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] || '').trim()])));
}

const pick = (row, keys) => { for (const k of keys) if (row[k]) return row[k]; return ''; };

const parseAmount = (v) => {
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
};

// Map a loose CSV row to our normalized invoice shape.
function csvRowToInvoice(row) {
  return {
    number: pick(row, ['invoice_number', 'invoice_no', 'invoice', 'number', 'invoice_id', 'ref', 'reference']),
    amount: parseAmount(pick(row, ['amount_due', 'balance', 'balance_due', 'amount', 'total', 'invoice_total'])),
    currency: (pick(row, ['currency', 'currency_code']) || 'USD').toUpperCase(),
    issueDate: normalizeDate(pick(row, ['issue_date', 'invoice_date', 'date', 'issued'])),
    dueDate: normalizeDate(pick(row, ['due_date', 'due', 'date_due', 'payment_due'])),
    paymentUrl: pick(row, ['payment_link', 'payment_url', 'pay_link', 'link', 'url']),
    status: /paid/i.test(pick(row, ['status'])) ? 'paid' : 'open',
    client: {
      name: pick(row, ['client', 'client_name', 'customer', 'customer_name', 'company', 'name']),
      email: pick(row, ['email', 'client_email', 'customer_email', 'billing_email', 'contact_email']).toLowerCase(),
      contactName: pick(row, ['contact', 'contact_name', 'first_name', 'attention']),
    },
  };
}

function upsertClient(userId, c, source = 'csv') {
  let client =
    (c.externalId && db.find('clients', (x) => x.userId === userId && x.source === source && x.externalId === c.externalId)) ||
    (c.email && db.find('clients', (x) => x.userId === userId && x.email === c.email)) ||
    db.find('clients', (x) => x.userId === userId && x.name.toLowerCase() === (c.name || '').toLowerCase());
  if (client) {
    const patch = {};
    if (c.email && !client.email) patch.email = c.email;
    if (c.contactName && !client.contactName) patch.contactName = c.contactName;
    if (c.externalId && !client.externalId) Object.assign(patch, { externalId: c.externalId, source });
    if (Object.keys(patch).length) db.update('clients', client.id, patch);
    return client;
  }
  return db.insert('clients', {
    userId, name: c.name || c.email || 'Unnamed client', email: c.email || '', contactName: c.contactName || '',
    tone: 'warm', notes: '', paused: false, source, externalId: c.externalId || null,
  });
}

// Returns 'created' | 'updated' | 'skipped:<reason>'
function upsertInvoice(userId, inv, source = 'csv') {
  if (!inv.number) return 'skipped:missing invoice number';
  if (!Number.isFinite(inv.amount)) return 'skipped:missing amount';
  if (!inv.client || (!inv.client.name && !inv.client.email)) return 'skipped:missing client';
  const dueDate = inv.dueDate || addDays(inv.issueDate || today(), 30);
  const existing =
    (inv.externalId && db.find('invoices', (x) => x.userId === userId && x.source === source && x.externalId === inv.externalId)) ||
    db.find('invoices', (x) => x.userId === userId && x.number === inv.number && x.source === source);
  if (!existing && inv.status !== 'paid' && !plans.hasRoomForOpenInvoice(userId)) return `skipped:${LIMIT_SKIP}`;
  const client = upsertClient(userId, inv.client, source);
  const fields = {
    clientId: client.id, number: inv.number, amount: inv.amount, currency: inv.currency || 'USD',
    issueDate: inv.issueDate || null, dueDate, paymentUrl: inv.paymentUrl || existing?.paymentUrl || '',
  };
  if (existing) {
    const patch = { ...fields };
    if (inv.status === 'paid' && existing.status === 'open') Object.assign(patch, { status: 'paid', paidAt: new Date().toISOString() });
    db.update('invoices', existing.id, patch);
    return 'updated';
  }
  db.insert('invoices', {
    userId, ...fields, status: inv.status === 'paid' ? 'paid' : 'open', paused: false, source, externalId: inv.externalId || null,
  });
  return 'created';
}

function importCsv(userId, text) {
  const rows = parseCsv(text);
  const result = { created: 0, updated: 0, skipped: [] };
  rows.forEach((row, i) => {
    const r = upsertInvoice(userId, csvRowToInvoice(row), 'csv');
    if (r === 'created') result.created++;
    else if (r === 'updated') result.updated++;
    else result.skipped.push(`Row ${i + 2}: ${r.replace('skipped:', '')}`);
  });
  return result;
}

// After a sync, anything we track from that provider that is no longer open there is treated as settled.
function closeMissing(userId, source, openExternalIds) {
  const open = new Set(openExternalIds);
  let closed = 0;
  for (const inv of db.all('invoices', (x) => x.userId === userId && x.source === source && x.status === 'open')) {
    if (!open.has(inv.externalId)) {
      db.update('invoices', inv.id, { status: 'paid', paidAt: new Date().toISOString(), closedNote: `Closed in ${source}` });
      closed++;
    }
  }
  return closed;
}

module.exports = { parseCsv, importCsv, upsertInvoice, upsertClient, closeMissing, parseAmount };
