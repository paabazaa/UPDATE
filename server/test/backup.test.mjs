// Backups: they must be encrypted, whole, restorable into an empty database, and never overwrite anything.
import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {BACKUP_TABLES, collect, createBackups, open, restoreInto, seal} from "../backup.js";
import {createOps} from "../ops.js";

const DDL = `
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, password_hash TEXT, avatar TEXT, created_at TEXT);
CREATE TABLE oauth_identities (provider TEXT, provider_user_id TEXT, user_id TEXT REFERENCES users(id), email TEXT, created_at TEXT, PRIMARY KEY (provider, provider_user_id));
CREATE TABLE quotes (id TEXT PRIMARY KEY, reference TEXT UNIQUE, user_id TEXT REFERENCES users(id), contact_email TEXT, status TEXT, payload TEXT, created_at TEXT);
CREATE TABLE enquiries (id TEXT PRIMARY KEY, reference TEXT UNIQUE, user_id TEXT REFERENCES users(id), contact_email TEXT, status TEXT, payload TEXT, created_at TEXT);
CREATE TABLE newsletter_subscribers (email TEXT PRIMARY KEY, created_at TEXT);
CREATE TABLE backup_runs (id TEXT PRIMARY KEY, created_at TEXT, kind TEXT, ok INTEGER, bytes INTEGER, sha256 TEXT, tables_json TEXT, note TEXT);
CREATE TABLE app_events (id TEXT PRIMARY KEY, created_at TEXT, level TEXT, category TEXT, message TEXT, meta TEXT);
CREATE TABLE monitor_checks (id TEXT PRIMARY KEY, checked_at TEXT, source TEXT, ok INTEGER, ms INTEGER);
CREATE TABLE incidents (id TEXT PRIMARY KEY, started_at TEXT, resolved_at TEXT, component TEXT, severity TEXT, title TEXT, resolution TEXT);
CREATE TABLE server_runs (id TEXT PRIMARY KEY, started_at TEXT, last_seen_at TEXT, ended_at TEXT, end_reason TEXT);`;
const PASS = "a-long-test-passphrase-123";

function database() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  sqlite.exec(DDL);
  return {
    sqlite,
    async query(sql, params = []) { return sqlite.prepare(sql).all(...params); },
    async execute(sql, params = []) { return {affectedRows: sqlite.prepare(sql).run(...params).changes}; }
  };
}
function filled() {
  const db = database();
  db.sqlite.prepare("INSERT INTO users VALUES ('u1', 'ama@example.com', 'Ama', 'hash-1', 'data:image/png;base64,AAAA', '2026-12-01 10:00:00'), ('u2', 'kofi@example.com', 'Kofi', NULL, NULL, '2026-12-02 10:00:00')").run();
  db.sqlite.prepare("INSERT INTO oauth_identities VALUES ('google', 'g1', 'u2', 'kofi@example.com', '2026-12-02 10:00:00')").run();
  db.sqlite.prepare("INSERT INTO quotes VALUES ('q1', 'Q-0001', 'u1', 'ama@example.com', 'received', '{\"items\":[1]}', '2026-12-03 10:00:00')").run();
  db.sqlite.prepare("INSERT INTO enquiries VALUES ('e1', 'E-0001', NULL, 'x@example.com', 'received', '{}', '2026-12-04 10:00:00')").run();
  db.sqlite.prepare("INSERT INTO newsletter_subscribers VALUES ('n@example.com', '2026-12-05 10:00:00')").run();
  db.sqlite.prepare("INSERT INTO app_events VALUES ('ev', '2026-12-05 10:00:00', 'info', 'x', 'log line', NULL)").run();
  return db;
}
const dump = (db, table) => db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();

test("a backup round-trips: encrypted, opened again, and restored into an empty database exactly as it was", async () => {
  const source = filled();
  const {payload} = await collect(source.sqlite ? source : source);
  const file = seal(payload, PASS);
  assert.ok(!file.toString("latin1").includes("ama@example.com"), "the file is encrypted");
  assert.ok(!file.toString("latin1").includes("hash-1"));
  const opened = open(file, PASS);
  const target = database();
  const restored = await restoreInto(target, opened);
  assert.deepEqual(restored, {users: 2, oauth_identities: 1, quotes: 1, enquiries: 1, newsletter_subscribers: 1});
  for (const table of BACKUP_TABLES) assert.deepEqual(dump(target, table), dump(source, table), table);
});

test("temporary data and logs are left out of the backup", async () => {
  const {payload} = await collect(filled());
  assert.deepEqual(Object.keys(payload.tables), BACKUP_TABLES);
});

test("a wrong passphrase, a changed byte, or a foreign file is refused", async () => {
  const file = seal((await collect(filled())).payload, PASS);
  assert.throws(() => open(file, "not-the-right-passphrase"), /wrong or the file is damaged/);
  const damaged = Buffer.from(file); damaged[damaged.length - 5] ^= 1;
  assert.throws(() => open(damaged, PASS), /damaged/);
  assert.throws(() => open(Buffer.from("hello world, not a backup at all, definitely not one"), PASS), /not a SURGICISS backup/);
  assert.throws(() => seal({}, "short"), /at least 16/);
});

test("restoring never writes into a database that already has data", async () => {
  const source = filled();
  const opened = open(seal((await collect(source)).payload, PASS), PASS);
  await assert.rejects(() => restoreInto(source, opened), /already has data/);
  assert.equal(dump(source, "users").length, 2, "nothing was changed");
});

test("creating a backup records a verified run, and a failure is logged and alerted", async () => {
  const db = filled(); const sent = [];
  const config = {backup: {passphrase: PASS}, admin: {emails: ["owner@example.com"]}, ops: {}};
  const ops = createOps({db, config, mailer: {configured: true, send: async m => { sent.push(m); return true; }}});
  const backups = createBackups({db, config, ops});
  const made = await backups.create();
  assert.equal(open(made.file, PASS).counts.users, 2);
  assert.match(made.filename, /^surgiciss-backup-\d{8}-\d{6}\.sbk$/);
  const runs = await backups.history();
  assert.equal(runs[0].ok, true); assert.equal(runs[0].counts.users, 2); assert.equal(runs[0].sha256.length, 64);
  assert.equal(await backups.checkFreshness(), true);
  const broken = createBackups({db: {...db, query: async () => { throw new Error("boom"); }, execute: db.execute}, config, ops});
  await assert.rejects(() => broken.create(), /boom/);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(sent.some(m => /CRITICAL.*backup/.test(m.subject)));
  assert.ok((await backups.history()).some(run => run.ok === false), "the failure is in the history");
});

test("without a passphrase no backup is made, and the missing backup is reported", async () => {
  const db = database(); const sent = [];
  const config = {backup: {passphrase: ""}, admin: {emails: ["owner@example.com"]}, ops: {}};
  const ops = createOps({db, config, mailer: {configured: true, send: async m => { sent.push(m); return true; }}});
  const backups = createBackups({db, config, ops});
  await assert.rejects(() => backups.create(), error => error.notConfigured === true);
  assert.equal(await backups.checkFreshness(), false);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(sent[0].text, /BACKUP_PASSPHRASE/);
});
