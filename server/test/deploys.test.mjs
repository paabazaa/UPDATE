// Rollback: confirmed, restricted to real earlier deploys, recorded, verified after restart, and never leaking the Render key.
import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {createDeploys} from "../deploys.js";
import {createOps} from "../ops.js";

const DDL = `
CREATE TABLE rollback_log (id TEXT PRIMARY KEY, created_at TEXT, updated_at TEXT, target_deploy TEXT, target_commit TEXT, status TEXT, detail TEXT);
CREATE TABLE app_events (id TEXT PRIMARY KEY, created_at TEXT, level TEXT, category TEXT, message TEXT, meta TEXT);
CREATE TABLE monitor_checks (id TEXT PRIMARY KEY, checked_at TEXT, source TEXT, ok INTEGER, ms INTEGER);`;
const KEY = "rnd_secretkey_1234567890abcdefghijklmn";
const SERVICE = "srv-abc123def456";

function setup({answers = {}} = {}) {
  const sqlite = new DatabaseSync(":memory:"); sqlite.exec(DDL);
  const db = {sqlite, async query(sql, p = []) { return sqlite.prepare(sql).all(...p); }, async execute(sql, p = []) { return {affectedRows: sqlite.prepare(sql).run(...p).changes}; }};
  const calls = []; const sent = [];
  const list = [
    {deploy: {id: "dep-live00000001", status: "live", trigger: "new_commit", commit: {id: "ffffffff0000", message: "Newest change\nmore text"}, createdAt: "2026-12-30T10:00:00Z"}, cursor: "a"},
    {deploy: {id: "dep-old000000002", status: "deactivated", trigger: "new_commit", commit: {id: "abcdef1234567", message: "Previous working version"}, createdAt: "2026-12-29T10:00:00Z"}, cursor: "b"},
    {deploy: {id: "dep-bad000000003", status: "build_failed", trigger: "new_commit", commit: {id: "1234567abcdef", message: "Broken build"}, createdAt: "2026-12-28T10:00:00Z"}, cursor: "c"}
  ];
  const fetchImpl = async (url, init) => {
    calls.push({url, init});
    if (answers.rollback && init.method === "POST") return {ok: false, status: answers.rollback, json: async () => ({})};
    if (init.method === "POST") return {ok: true, status: 201, json: async () => ({})};
    return {ok: true, status: 200, json: async () => list};
  };
  const config = {render: {apiKey: KEY, serviceId: SERVICE}, admin: {emails: ["owner@example.com"]}, ops: {}};
  const ops = createOps({db, config, mailer: {configured: true, send: async m => { sent.push(m); return true; }}});
  const deploys = createDeploys({db, config, ops, fetchImpl, env: {RENDER_GIT_COMMIT: "0123456789abcdef"}});
  return {db, calls, sent, deploys, ops};
}

test("the running version is identified, and only deploys that went live and were replaced can be rolled back to", async () => {
  const {deploys} = setup();
  assert.equal(deploys.current().commit, "0123456");
  const items = await deploys.list();
  assert.deepEqual(items.map(i => [i.id, i.canRollBack]), [["dep-live00000001", false], ["dep-old000000002", true], ["dep-bad000000003", false]]);
  assert.equal(items[0].message, "Newest change");
});

test("a rollback needs the typed confirmation and a real, eligible deploy", async () => {
  const {deploys, calls} = setup();
  await assert.rejects(() => deploys.rollback("dep-old000000002", ""), error => error.bad && /ROLLBACK/.test(error.message));
  await assert.rejects(() => deploys.rollback("../etc/passwd", "ROLLBACK"), error => error.bad);
  await assert.rejects(() => deploys.rollback("dep-unknown0000009", "ROLLBACK"), error => error.bad && /not in the list/.test(error.message));
  await assert.rejects(() => deploys.rollback("dep-live00000001", "ROLLBACK"), error => error.bad && /went live and was later replaced/.test(error.message));
  await assert.rejects(() => deploys.rollback("dep-bad000000003", "ROLLBACK"), error => error.bad);
  assert.ok(!calls.some(call => call.init.method === "POST"), "nothing was sent to Render");
});

test("a confirmed rollback calls Render with the key, is recorded and announced, and the key is never logged or alerted", async () => {
  const {deploys, calls, sent, db, ops} = setup();
  const started = await deploys.rollback("dep-old000000002", "ROLLBACK");
  assert.equal(started.commit, "abcdef1");
  const post = calls.find(call => call.init.method === "POST");
  assert.equal(post.url, `https://api.render.com/v1/services/${SERVICE}/rollback`);
  assert.equal(post.init.headers.Authorization, `Bearer ${KEY}`);
  assert.deepEqual(JSON.parse(post.init.body), {deployId: "dep-old000000002"});
  assert.equal((await deploys.history())[0].status, "requested");
  await ops.flush();
  const stored = JSON.stringify(db.sqlite.prepare("SELECT * FROM app_events").all()) + JSON.stringify(sent) + JSON.stringify(await deploys.history());
  assert.ok(!stored.includes(KEY), "no secret anywhere");
  assert.ok(sent.some(m => /rollback/.test(m.subject)));
});

test("if Render refuses, the failure is recorded and alerted and the caller gets a safe message", async () => {
  const {deploys, sent} = setup({answers: {rollback: 403}});
  await assert.rejects(() => deploys.rollback("dep-old000000002", "ROLLBACK"), error => error.upstream && !/403|rnd_/.test(error.message));
  assert.equal((await deploys.history())[0].status, "failed");
  assert.ok(sent.some(m => /CRITICAL.*rollback/.test(m.subject)));
});

test("after the restart the new process confirms the rollback only if it is healthy", async () => {
  const good = setup();
  await good.deploys.rollback("dep-old000000002", "ROLLBACK");
  await good.deploys.verifyAfterBoot();
  assert.equal((await good.deploys.history())[0].status, "verified");
  assert.ok(good.sent.some(m => /INFO.*rollback/.test(m.subject)));
  const bad = setup();
  await bad.deploys.rollback("dep-old000000002", "ROLLBACK");
  bad.db.query = async (sql, params = []) => { if (/SELECT 1 AS ok/.test(sql)) throw new Error("down"); return bad.db.sqlite.prepare(sql).all(...params); };
  await bad.deploys.verifyAfterBoot();
  assert.equal((await bad.deploys.history())[0].status, "failed");
});

test("without Render settings the button is off and nothing is sent", async () => {
  const sqlite = new DatabaseSync(":memory:"); sqlite.exec(DDL);
  const calls = [];
  const deploys = createDeploys({db: {query: async () => [], execute: async () => ({})}, config: {render: {apiKey: "", serviceId: ""}}, ops: createOps({}), fetchImpl: async (...a) => { calls.push(a); }});
  assert.equal(deploys.ready(), false);
  await assert.rejects(() => deploys.rollback("dep-old000000002", "ROLLBACK"), error => error.notConfigured);
  assert.equal(calls.length, 0);
});
