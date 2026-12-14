// Datastore tests: SQLite persistence, secrets encrypted at rest, and the one-time move from db.json.
// Each step runs in a fresh Node process, the way a server restart would.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kruux-store-'));
const env = { ...process.env, DATA_FILE: path.join(tmp, 'kruux.db'), ENCRYPTION_KEY: 'store-test-key' };
const run = (code, extra = {}) => execFileSync(process.execPath, ['-e', code], { env: { ...env, ...extra }, cwd: path.join(__dirname, '..'), encoding: 'utf8' }).trim();
const ok = (m) => console.log('  ✓', m);

let hasSqlite = true;
try { require('node:sqlite'); } catch { hasSqlite = false; }
if (!hasSqlite) { console.log('  - node:sqlite not available on this Node version; store tests skipped'); process.exit(0); }

run(`const db=require('./src/db'); db.insert('users',{email:'a@b.c'}); db.insert('connections',{userId:'u1',provider:'stripe',apiKey:'rk_live_SECRET123'});`);
assert.strictEqual(run(`const db=require('./src/db'); process.stdout.write(db.kind + ' ' + db.all('users').length + ' ' + db.find('connections',()=>true).apiKey)`), 'sqlite 1 rk_live_SECRET123');
ok('records survive a restart, and secrets read back decrypted');

const raw = fs.readFileSync(env.DATA_FILE).toString('latin1') + (fs.existsSync(env.DATA_FILE + '-wal') ? fs.readFileSync(env.DATA_FILE + '-wal').toString('latin1') : '');
assert.ok(!raw.includes('rk_live_SECRET123'), 'API key is not on disk in plain text');
assert.ok(raw.includes('enc:v1:'), 'encrypted value is on disk');
ok('API keys and tokens are encrypted on disk');

assert.strictEqual(run(`const db=require('./src/db'); process.stdout.write(String(db.find('connections',()=>true).apiKey))`, { ENCRYPTION_KEY: 'wrong-key' }), 'null');
assert.strictEqual(run(`const db=require('./src/db'); process.stdout.write(db.find('connections',()=>true).apiKey)`), 'rk_live_SECRET123', 'the right key still reads it afterwards');
ok('a wrong ENCRYPTION_KEY reads secrets as empty, without crashing or overwriting them');

const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'kruux-migrate-'));
fs.writeFileSync(path.join(dir2, 'db.json'), JSON.stringify({ users: [{ id: 'u1', email: 'old@x.y' }], connections: [{ id: 'c1', userId: 'u1', provider: 'stripe', apiKey: 'rk_test_OLD' }] }));
assert.strictEqual(run(`const db=require('./src/db'); process.stdout.write(db.get('users','u1').email + ' ' + db.get('connections','c1').apiKey)`, { DATA_FILE: path.join(dir2, 'kruux.db') }), 'old@x.y rk_test_OLD');
assert.ok(fs.existsSync(path.join(dir2, 'db.json.migrated')) && !fs.existsSync(path.join(dir2, 'db.json')));
ok('an old db.json is moved into SQLite once, on first start');

console.log('\nAll store tests passed.');
