// Kruux's datastore. Every read and write in the app goes through this file.
//
// Storage: SQLite (built into Node 22.5+, no native module to install) with one row per record,
// written the moment it changes. Older Node versions, or a DATA_FILE ending in .json, fall back to
// the original single JSON file. Reads come from an in-memory copy, so the API stays synchronous.
//
// Secrets (Stripe keys, OAuth tokens) are encrypted with AES-256-GCM before they touch disk.
// The key comes from ENCRYPTION_KEY; without one, a key is generated into data/.encryption-key.
//
// Moving to Postgres later means replacing this file only.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const TABLES = ['users', 'sessions', 'clients', 'invoices', 'reminders', 'connections', 'outbox', 'waitlist', 'resets', 'events', 'attempts'];

// Fields stored encrypted, per table.
const SECRET_FIELDS = { connections: ['apiKey', 'accessToken', 'refreshToken'] };

// ---------------------------------------------------------------- encryption
let cachedKey;
function encryptionKey() {
  if (cachedKey) return cachedKey;
  const env = process.env.ENCRYPTION_KEY;
  if (env) {
    cachedKey = /^[0-9a-f]{64}$/i.test(env) ? Buffer.from(env, 'hex') : crypto.createHash('sha256').update(env).digest();
    return cachedKey;
  }
  const keyFile = process.env.ENCRYPTION_KEY_FILE || path.join(path.dirname(dataFile()), '.encryption-key');
  try {
    cachedKey = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
  } catch {
    cachedKey = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, cachedKey.toString('hex'), { mode: 0o600 });
    console.warn(`[db] ENCRYPTION_KEY is not set, so a key was generated at ${keyFile}. Back it up: stored API keys can't be read without it.`);
  }
  return cachedKey;
}

const PREFIX = 'enc:v1:';
function encrypt(text) {
  if (text == null || text === '' || String(text).startsWith(PREFIX)) return text;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const body = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function decrypt(value) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return value;
  const raw = Buffer.from(value.slice(PREFIX.length), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}
function sealRow(t, row) {
  const fields = SECRET_FIELDS[t];
  if (!fields) return row;
  const out = { ...row };
  for (const f of fields) if (out[f] != null) out[f] = encrypt(out[f]);
  return out;
}
const needsSeal = new Set(); // rows loaded with a plain-text secret (older data files)
function openRow(t, row) {
  const fields = SECRET_FIELDS[t];
  if (!fields) return row;
  for (const f of fields) {
    if (typeof row[f] === 'string' && row[f] && !row[f].startsWith(PREFIX)) needsSeal.add(row);
    try { row[f] = decrypt(row[f]); } catch { console.error(`[db] could not decrypt ${t}.${f} for ${row.id}: wrong ENCRYPTION_KEY?`); row[f] = null; }
  }
  return row;
}

// ---------------------------------------------------------------- backends
let sqlite = null;
function loadSqlite() {
  // node:sqlite prints an "experimental" warning on first load; it is stable enough for this use.
  const emit = process.emitWarning;
  process.emitWarning = (w, ...rest) => (String(w).includes('SQLite') ? undefined : emit.call(process, w, ...rest));
  try { return require('node:sqlite'); } catch { return null; } finally { process.emitWarning = emit; }
}

function dataFile() {
  if (process.env.DATA_FILE) return process.env.DATA_FILE;
  return path.join(DATA_DIR, loadSqlite() ? 'kruux.db' : 'db.json');
}

function sqliteBackend(file) {
  const { DatabaseSync } = loadSqlite();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const conn = new DatabaseSync(file);
  conn.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  for (const t of TABLES) conn.exec(`CREATE TABLE IF NOT EXISTS "${t}" (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
  const stmts = {};
  for (const t of TABLES) {
    stmts[t] = {
      all: conn.prepare(`SELECT data FROM "${t}"`),
      put: conn.prepare(`INSERT INTO "${t}" (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`),
      del: conn.prepare(`DELETE FROM "${t}" WHERE id = ?`),
    };
  }
  return {
    kind: 'sqlite',
    load: () => Object.fromEntries(TABLES.map((t) => [t, stmts[t].all.all().map((r) => JSON.parse(r.data))])),
    put: (t, row) => stmts[t].put.run(String(row.id), JSON.stringify(row)),
    del: (t, id) => stmts[t].del.run(String(id)),
    tx(fn) { conn.exec('BEGIN'); try { fn(); conn.exec('COMMIT'); } catch (e) { conn.exec('ROLLBACK'); throw e; } },
    flush() {},
    close: () => conn.close(),
  };
}

function jsonBackend(file) {
  let snapshot = null;
  let queued = false;
  const flush = () => {
    queued = false;
    if (!snapshot) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(snapshot(), null, 2));
    fs.renameSync(file + '.tmp', file);
  };
  const later = () => { if (!queued) { queued = true; setImmediate(flush); } };
  return {
    kind: 'json',
    load() { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } },
    attach(fn) { snapshot = fn; },
    put: later,
    del: later,
    tx: (fn) => fn(),
    flush: () => { if (queued) flush(); },
    close() {},
  };
}

// ---------------------------------------------------------------- the store
const FILE = dataFile();
const useJson = FILE.endsWith('.json') || !loadSqlite();
const backend = useJson ? jsonBackend(FILE) : sqliteBackend(FILE);

let data = {};
function load() {
  const raw = backend.load();
  for (const t of TABLES) data[t] = (Array.isArray(raw[t]) ? raw[t] : []).map((r) => openRow(t, r));
  if (backend.attach) backend.attach(() => Object.fromEntries(TABLES.map((t) => [t, data[t].map((r) => sealRow(t, r))])));
}
load();

// First start on SQLite next to an old db.json: copy everything across once, then rename the JSON file.
if (backend.kind === 'sqlite' && TABLES.every((t) => data[t].length === 0)) {
  const legacy = [path.join(path.dirname(FILE), 'db.json'), path.join(DATA_DIR, 'db.json')].find((f) => fs.existsSync(f));
  if (legacy) {
    try {
      const old = JSON.parse(fs.readFileSync(legacy, 'utf8'));
      backend.tx(() => { for (const t of TABLES) for (const r of old[t] || []) backend.put(t, sealRow(t, r)); });
      fs.renameSync(legacy, legacy + '.migrated');
      load();
      console.warn(`[db] moved ${legacy} into ${FILE}`);
    } catch (e) { console.error('[db] could not migrate the old JSON data file:', e.message); }
  }
}

// Old data files kept secrets in plain text: seal those rows now. Rows that failed to decrypt
// (wrong key) are left untouched on disk, so the right key can still read them later.
for (const t of Object.keys(SECRET_FIELDS)) for (const r of data[t]) if (needsSeal.has(r)) backend.put(t, sealRow(t, r));
needsSeal.clear();

const now = () => new Date().toISOString();
const persist = (t, r) => backend.put(t, sealRow(t, r));

const db = {
  kind: backend.kind,
  file: FILE,
  newId: () => crypto.randomUUID(),
  all: (t, pred = () => true) => data[t].filter(pred),
  find: (t, pred) => data[t].find(pred),
  get: (t, id) => data[t].find((r) => r.id === id),
  count: (t, pred = () => true) => data[t].reduce((n, r) => n + (pred(r) ? 1 : 0), 0),
  insert(t, row) {
    const r = { id: crypto.randomUUID(), createdAt: now(), ...row };
    data[t].push(r);
    persist(t, r);
    return r;
  },
  update(t, id, patch) {
    const r = data[t].find((x) => x.id === id);
    if (!r) return null;
    Object.assign(r, patch, { updatedAt: now() });
    persist(t, r);
    return r;
  },
  remove(t, pred) {
    const gone = data[t].filter(pred);
    if (!gone.length) return 0;
    data[t] = data[t].filter((r) => !pred(r));
    backend.tx(() => { for (const r of gone) backend.del(t, r.id); });
    return gone.length;
  },
  flush: () => backend.flush(),
  encrypt,
  decrypt,
};

process.on('exit', () => backend.flush());
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { backend.flush(); process.exit(0); });

module.exports = db;
