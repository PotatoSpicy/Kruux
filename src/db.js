// Tiny JSON-file datastore. Zero native dependencies so it runs anywhere (Windows included).
// Swap for Postgres/Supabase when you outgrow a single server.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'db.json');
const TABLES = ['users', 'sessions', 'clients', 'invoices', 'reminders', 'connections', 'outbox', 'waitlist'];

let data = {};
let saveQueued = false;

function load() {
  try {
    data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    data = {};
  }
  for (const t of TABLES) if (!Array.isArray(data[t])) data[t] = [];
}

function flush() {
  saveQueued = false;
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, FILE);
}

function save() {
  if (saveQueued) return;
  saveQueued = true;
  setImmediate(flush);
}

const now = () => new Date().toISOString();

const db = {
  newId: () => crypto.randomUUID(),
  all: (t, pred = () => true) => data[t].filter(pred),
  find: (t, pred) => data[t].find(pred),
  get: (t, id) => data[t].find((r) => r.id === id),
  insert(t, row) {
    const r = { id: crypto.randomUUID(), createdAt: now(), ...row };
    data[t].push(r);
    save();
    return r;
  },
  update(t, id, patch) {
    const r = data[t].find((x) => x.id === id);
    if (!r) return null;
    Object.assign(r, patch, { updatedAt: now() });
    save();
    return r;
  },
  remove(t, pred) {
    data[t] = data[t].filter((r) => !pred(r));
    save();
  },
  flush,
};

load();
process.on('exit', () => { if (saveQueued) flush(); });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { if (saveQueued) flush(); process.exit(0); });

module.exports = db;
