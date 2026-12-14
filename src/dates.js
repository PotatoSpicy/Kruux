// All dates are plain 'YYYY-MM-DD' strings handled in UTC to avoid timezone drift.
// "Today" is the account owner's calendar day: requests and engine runs set the time zone with withTz().
const { AsyncLocalStorage } = require('async_hooks');
const tzStore = new AsyncLocalStorage();
const pad = (n) => String(n).padStart(2, '0');
const fmt = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

function validTz(tz) {
  if (!tz) return null;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return null; }
}

// Runs fn with "today" computed in the given IANA time zone (UTC when missing or invalid).
function withTz(tz, fn) {
  return tzStore.run({ tz: validTz(tz) }, fn);
}

function today(tz = tzStore.getStore()?.tz) {
  if (process.env.FAKE_TODAY) return process.env.FAKE_TODAY;
  if (!validTz(tz)) return fmt(new Date());
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function toUTC(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function addDays(s, n) {
  const d = toUTC(s);
  d.setUTCDate(d.getUTCDate() + Number(n));
  return fmt(d);
}

function daysBetween(a, b) {
  return Math.round((toUTC(b) - toUTC(a)) / 86400000);
}

// Accepts 2026-01-31, 2026/01/31, 1/31/2026 (US order), 31.01.2026, ISO timestamps, "Jan 31 2026".
function normalizeDate(input) {
  if (!input) return null;
  const s = String(input).trim();
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/))) {
    const y = m[3].length === 2 ? '20' + m[3] : m[3];
    return `${y}-${pad(m[1])}-${pad(m[2])}`;
  }
  if ((m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/))) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : fmt(new Date(t));
}

function pretty(s) {
  if (!s) return '';
  return toUTC(s).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

module.exports = { today, withTz, validTz, addDays, daysBetween, normalizeDate, pretty };
