// Checks the operations code: log redaction, 30-day retention, outage detection, crash records, alerts and the public status.
import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {createOps, scrubMeta, scrubText, stamp} from "../ops.js";

const DDL = `
CREATE TABLE app_events (id TEXT PRIMARY KEY, created_at TEXT, level TEXT, category TEXT, message TEXT, meta TEXT);
CREATE TABLE monitor_checks (id TEXT PRIMARY KEY, checked_at TEXT, source TEXT, ok INTEGER, ms INTEGER);
CREATE TABLE incidents (id TEXT PRIMARY KEY, started_at TEXT, resolved_at TEXT, component TEXT, severity TEXT, title TEXT, resolution TEXT);
CREATE TABLE server_runs (id TEXT PRIMARY KEY, started_at TEXT, last_seen_at TEXT, ended_at TEXT, end_reason TEXT);`;

function memory() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(DDL);
  let broken = false;
  return {
    sqlite,
    breakIt: value => { broken = value; },
    async query(sql, params = []) { if (broken && /SELECT 1 AS ok/.test(sql)) throw Object.assign(new Error("down"), {code: "ECONNREFUSED"}); return sqlite.prepare(sql).all(...params); },
    async execute(sql, params = []) { return {affectedRows: sqlite.prepare(sql).run(...params).changes}; }
  };
}
const mailbox = () => { const sent = []; return {sent, mailer: {configured: true, send: async m => { sent.push(m); return true; }}}; };
const cfg = {admin: {emails: ["owner@example.com"]}, ops: {}};
const rows = (db, sql) => db.sqlite.prepare(sql).all();

test("secrets and personal details are removed from log text and fields", () => {
  assert.equal(scrubText("failed for ama@example.com with Bearer abcdefghijklmnop"), "failed for [email] with Bearer [hidden]");
  assert.equal(scrubText("key " + "a".repeat(40)), "key [hidden]");
  const clean = scrubMeta({password: "x", apiKey: "y", Authorization: "z", email: "a@b.co", route: "GET /api/x", nested: {token: "t", ok: 1}});
  assert.deepEqual(clean, {password: "[hidden]", apiKey: "[hidden]", Authorization: "[hidden]", email: "[hidden]", route: "GET /api/x", nested: {token: "[hidden]", ok: 1}});
});

test("events are saved as structured rows and printed as JSON lines", async () => {
  const db = memory(); const lines = [];
  const ops = createOps({db, config: cfg, out: line => lines.push(line)});
  ops.event("error", "api", "Broke for ama@example.com", {password: "secret", code: "E1"});
  await ops.flush();
  const saved = rows(db, "SELECT * FROM app_events")[0];
  assert.equal(saved.level, "error"); assert.equal(saved.category, "api");
  assert.ok(!saved.message.includes("ama@") && !saved.meta.includes("secret"));
  const line = JSON.parse(lines[0]);
  assert.equal(line.category, "api"); assert.ok(line.time);
});

test("retention removes log lines older than 30 days and keeps newer ones, even if a smaller number is configured", async () => {
  const db = memory();
  const ops = createOps({db, config: {...cfg, ops: {retentionDays: 3}}});
  assert.equal(ops.settings.retentionDays, 30);
  const old = stamp(new Date(Date.now() - 31 * 86400000)), recent = stamp(new Date(Date.now() - 29 * 86400000));
  db.sqlite.prepare("INSERT INTO app_events VALUES ('a', ?, 'info', 'x', 'old', NULL), ('b', ?, 'info', 'x', 'recent', NULL)").run(old, recent);
  await ops.purge();
  assert.deepEqual(rows(db, "SELECT id FROM app_events WHERE id IN ('a','b')").map(r => r.id), ["b"]);
});

test("two failed database checks open an incident and alert; recovery closes it and sends a recovery notice", async () => {
  const db = memory(); const {sent, mailer} = mailbox();
  const ops = createOps({db, config: cfg, mailer});
  db.breakIt(true);
  await ops.checkDatabase("external");
  assert.equal(sent.length, 0, "one failure is not enough");
  await ops.checkDatabase("self");
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /CRITICAL.*database/);
  assert.match(sent[0].text, /Severity: CRITICAL[\s\S]*Category: database[\s\S]*Service: database[\s\S]*Time: \d{4}-\d\d-\d\d/);
  assert.equal((await ops.status()).overall, "outage");
  db.breakIt(false);
  await ops.checkDatabase("self");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(rows(db, "SELECT * FROM incidents").length, 1);
  assert.ok(sent.some(m => /INFO.*recovery/.test(m.subject)));
  assert.equal((await ops.status()).overall, "operational");
});

test("an alert is not repeated inside its cool-down, and never carries personal details", async () => {
  const db = memory(); const {sent, mailer} = mailbox();
  const ops = createOps({db, config: cfg, mailer});
  await ops.alert({severity: "warning", category: "x", service: "y", message: "from ama@example.com"});
  await ops.alert({severity: "warning", category: "x", service: "y", message: "again"});
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].text.includes("ama@example.com"));
});

test("a push webhook is used when configured", async () => {
  const calls = [];
  const ops = createOps({db: memory(), config: {admin: {emails: []}, ops: {alertWebhook: "https://push.example/topic"}}, fetchImpl: async (url, init) => { calls.push({url, init}); return {ok: true}; }});
  const result = await ops.alert({severity: "critical", category: "crash", message: "down"});
  assert.equal(result.sent, 1);
  assert.equal(calls[0].url, "https://push.example/topic");
  assert.equal(calls[0].init.headers.Priority, "urgent");
});

test("repeated API failures trigger one critical alert", async () => {
  const db = memory(); const {sent, mailer} = mailbox();
  const ops = createOps({db, config: cfg, mailer});
  for (let i = 0; i < 10; i++) ops.watch("api5xx", {limit: 10, windowMs: 60000, severity: "critical", category: "api-failures", service: "api", message: "many"});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /api-failures/);
});

test("an unclean previous run is recorded as a crash, and three in an hour raise a critical alert", async () => {
  const db = memory(); const {sent, mailer} = mailbox();
  const recent = stamp(new Date(Date.now() - 600000));
  for (const id of ["r1", "r2"]) db.sqlite.prepare("INSERT INTO server_runs VALUES (?, ?, ?, NULL, NULL)").run(id, recent, recent);
  db.sqlite.prepare("INSERT INTO server_runs VALUES ('r3', ?, ?, ?, 'unclean')").run(recent, recent, recent);
  const ops = createOps({db, config: cfg, mailer});
  await ops.boot();
  assert.equal(rows(db, "SELECT * FROM server_runs WHERE end_reason = 'unclean'").length, 3);
  assert.ok(rows(db, "SELECT * FROM server_runs WHERE id = ?".replace("?", `'${ops.runId}'`)).length === 1);
  assert.ok(sent.some(m => /CRITICAL.*crash/.test(m.subject)));
  await ops.shutdown();
  assert.equal(rows(db, `SELECT end_reason FROM server_runs WHERE id = '${ops.runId}'`)[0].end_reason, "clean");
});

test("a long silence is an outage only when an outside pinger had been checking", async () => {
  const long = stamp(new Date(Date.now() - 3 * 3600000));
  const noPing = memory();
  noPing.sqlite.prepare("INSERT INTO server_runs VALUES ('old', ?, ?, ?, 'clean')").run(long, long, long);
  await createOps({db: noPing, config: cfg}).boot();
  assert.equal(rows(noPing, "SELECT * FROM incidents").length, 0, "a sleeping free host is not an outage");
  const pinged = memory();
  pinged.sqlite.prepare("INSERT INTO server_runs VALUES ('old', ?, ?, ?, 'clean')").run(long, long, long);
  pinged.sqlite.prepare("INSERT INTO monitor_checks VALUES ('c', ?, 'external', 1, 10)").run(stamp(new Date(Date.now() - 3.2 * 3600000)));
  await createOps({db: pinged, config: cfg}).boot();
  assert.equal(rows(pinged, "SELECT * FROM incidents").length, 1);
});

test("the public status shows availability but nothing internal", async () => {
  const db = memory();
  const day = stamp(new Date(Date.now() - 86400000));
  db.sqlite.prepare("INSERT INTO monitor_checks VALUES ('a', ?, 'external', 1, 100), ('b', ?, 'external', 0, 50)").run(day, day);
  const status = await createOps({db, config: cfg}).status();
  assert.equal(status.availability.percent30, 50);
  assert.deepEqual(status.components.map(c => c.name), ["Website", "Account and quote service", "Database"]);
  const text = JSON.stringify(status);
  assert.ok(!/stack|password|host|mysql|aiven|render|secret|@/i.test(text), text);
});

test("unusual usage is flagged against the previous hour, with a floor that keeps quiet moments silent", async () => {
  const {sent, mailer} = mailbox();
  const clock = {t: Date.parse("2026-12-30T10:00:00Z")};
  const ops = createOps({db: memory(), config: cfg, mailer, now: () => new Date(clock.t)});
  // an hour of normal life: 2 failed sign-ins every 5 minutes
  for (let m = 0; m < 60; m++) { clock.t += 60000; if (m % 5 === 0) ops.note("login_failed", 2); }
  assert.deepEqual(ops.evaluate(), [], "normal activity raises nothing");
  for (let i = 0; i < 10; i++) ops.note("login_failed");
  assert.deepEqual(ops.evaluate(), [], "ten is below the floor of fifteen");
  for (let i = 0; i < 20; i++) ops.note("login_failed");
  const found = ops.evaluate();
  assert.equal(found[0].name, "login_failed");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /unusual-usage: login_failed/);
  assert.ok(!/@/.test(sent[0].text.replace("owner@example.com", "")), "no personal details in the alert");
});

test("a higher normal level raises the bar, so a busy site does not alert on its usual traffic", () => {
  const clock = {t: Date.parse("2026-12-30T10:00:00Z")};
  const ops = createOps({db: null, config: cfg, now: () => new Date(clock.t)});
  for (let m = 0; m < 60; m++) { clock.t += 60000; ops.note("requests", 600); }
  assert.deepEqual(ops.evaluate(), [], "3000 per five minutes is normal here");
  ops.note("requests", 600);
  assert.deepEqual(ops.evaluate(), []);
});

test("log search finds lines by level and text, and treats % and _ as plain characters", async () => {
  const db = memory();
  const ops = createOps({db, config: cfg});
  ops.event("error", "api", "Order failed 100% for step_1");
  ops.event("info", "auth", "Signed in");
  assert.equal((await ops.recentEvents({level: "error"})).length, 1);
  assert.equal((await ops.recentEvents({q: "100%"})).length, 1);
  assert.equal((await ops.recentEvents({q: "%"})).length, 1, "a lone % only matches a real %");
  assert.equal((await ops.recentEvents({q: "step_1"})).length, 1);
  assert.equal((await ops.recentEvents({q: "step_2"})).length, 0);
  assert.equal((await ops.recentEvents({category: "auth"})).length, 1);
});
