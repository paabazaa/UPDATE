// Deployment versions and rollback, through Render's own API (https://api-docs.render.com/reference/rollback-deploy).
// Render keeps earlier builds; a rollback starts a new deploy from one of them. It needs two settings from you:
// RENDER_API_KEY and RENDER_SERVICE_ID. Without them this module only reports the running version.
// A rollback changes code only. It never reverses a database migration (all migrations here only ADD tables or columns,
// so older code keeps working against the newer database).
import crypto from "node:crypto";
import { stamp, asDate, scrubText } from "./ops.js";

const DEPLOY_ID = /^dep-[a-z0-9]{8,40}$/i;
const FAILED = new Set(["build_failed", "update_failed", "pre_deploy_failed", "canceled"]);

export function createDeploys({ db, config, ops, fetchImpl = fetch, env = process.env }) {
  const key = String(config.render?.apiKey || "");
  const serviceId = String(config.render?.serviceId || "");
  const ready = () => Boolean(key && /^srv-[a-z0-9]+$/i.test(serviceId));
  const startedAt = new Date().toISOString();

  async function render(method, path, body) {
    const response = await fetchImpl("https://api.render.com/v1" + path, {
      method,
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    if (!response.ok) throw Object.assign(new Error(`Render answered ${response.status}`), { status: response.status });
    return response.json().catch(() => ({}));
  }

  // The version running right now. Render sets RENDER_GIT_COMMIT on every deploy.
  function current() {
    return { commit: String(env.RENDER_GIT_COMMIT || "").slice(0, 7) || null, startedAt, node: process.version };
  }

  async function list() {
    const items = await render("GET", `/services/${serviceId}/deploys?limit=10`);
    return (Array.isArray(items) ? items : []).map(item => {
      const deploy = item.deploy || item;
      return {
        id: String(deploy.id || ""),
        commit: String(deploy.commit?.id || "").slice(0, 7),
        message: scrubText(String(deploy.commit?.message || "").split("\n")[0], 80),
        status: String(deploy.status || ""),
        trigger: String(deploy.trigger || ""),
        createdAt: deploy.createdAt || null,
        finishedAt: deploy.finishedAt || null,
        // Render only rolls back to a deploy that went live and was later replaced.
        canRollBack: deploy.status === "deactivated"
      };
    }).filter(deploy => DEPLOY_ID.test(deploy.id));
  }

  async function history() {
    try {
      return (await db.query("SELECT created_at, updated_at, target_deploy, target_commit, status, detail FROM rollback_log ORDER BY created_at DESC LIMIT 10")).map(row => ({
        createdAt: asDate(row.created_at).toISOString(), updatedAt: asDate(row.updated_at).toISOString(), commit: row.target_commit, status: row.status, detail: row.detail
      }));
    } catch { return []; }
  }

  async function setStatus(id, status, detail) {
    try { await db.execute("UPDATE rollback_log SET status = ?, detail = ?, updated_at = ? WHERE id = ?", [status, String(detail).slice(0, 300), stamp(new Date()), id]); } catch { /* history only */ }
  }

  // After the request, watch Render's side while this process is still alive; the new process confirms on start-up (verifyAfterBoot).
  function watch(logId, commit, requestedAt) {
    let tries = 0;
    const timer = setInterval(async () => {
      tries++;
      try {
        const newest = (await list().catch(() => []))[0];
        if (newest && newest.trigger === "rollback" && asDate(newest.createdAt || 0) >= requestedAt) {
          if (newest.status === "live") {
            clearInterval(timer);
            await setStatus(logId, "completed", "Render reports the rolled-back version is live.");
            ops.event("info", "deploy", "Rollback completed", { commit });
            ops.alert({ severity: "info", category: "rollback", service: "website", message: `Rollback to ${commit} is live.`, key: "rollback-done:" + logId, force: true });
          } else if (FAILED.has(newest.status)) {
            clearInterval(timer);
            await setStatus(logId, "failed", `Render reports the rollback deploy as ${newest.status}.`);
            ops.event("error", "deploy", "Rollback failed", { commit, status: newest.status });
            ops.alert({ severity: "critical", category: "rollback", service: "website", message: `The rollback to ${commit} failed (${newest.status}). Check the Render dashboard.`, key: "rollback-failed:" + logId, force: true });
          }
        }
      } catch { /* try again on the next tick */ }
      if (tries >= 40) clearInterval(timer);
    }, 15000);
    timer.unref?.();
  }

  async function rollback(deployId, confirm) {
    if (!ready()) throw Object.assign(new Error("Rollback is not set up. RENDER_API_KEY and RENDER_SERVICE_ID are missing."), { notConfigured: true });
    if (confirm !== "ROLLBACK") throw Object.assign(new Error("Type ROLLBACK to confirm."), { bad: true });
    if (!DEPLOY_ID.test(String(deployId || ""))) throw Object.assign(new Error("That is not a valid deploy."), { bad: true });
    const target = (await list()).find(deploy => deploy.id === deployId);
    if (!target) throw Object.assign(new Error("That deploy is not in the list of recent deploys."), { bad: true });
    if (!target.canRollBack) throw Object.assign(new Error("Render can only roll back to a deploy that went live and was later replaced."), { bad: true });
    const logId = crypto.randomUUID();
    const requestedAt = new Date();
    await db.execute("INSERT INTO rollback_log (id, created_at, updated_at, target_deploy, target_commit, status, detail) VALUES (?, ?, ?, ?, ?, ?, ?)", [logId, stamp(requestedAt), stamp(requestedAt), target.id, target.commit, "requested", "Requested from the admin page"]);
    try {
      await render("POST", `/services/${serviceId}/rollback`, { deployId: target.id });
    } catch (error) {
      await setStatus(logId, "failed", `Render refused the request (${error.status || "no answer"}).`);
      ops.event("error", "deploy", "Rollback request was refused", { status: error.status });
      ops.alert({ severity: "critical", category: "rollback", service: "website", message: `Render refused the rollback request (${error.status || "no answer"}).`, key: "rollback-refused:" + logId, force: true });
      throw Object.assign(new Error("Render did not accept the rollback request."), { upstream: true });
    }
    ops.event("warn", "deploy", "Rollback requested", { commit: target.commit });
    ops.alert({ severity: "warning", category: "rollback", service: "website", message: `A rollback to ${target.commit || target.id} was requested. The site restarts on the older version in a few minutes.`, key: "rollback-start:" + logId, force: true });
    watch(logId, target.commit, requestedAt);
    return { id: logId, commit: target.commit };
  }

  // Called once the server is up: a rollback requested in the last 30 minutes is confirmed only when the new process is healthy.
  async function verifyAfterBoot() {
    if (!db) return;
    try {
      const since = stamp(new Date(Date.now() - 30 * 60000));
      const pending = await db.query("SELECT id, target_commit, status FROM rollback_log WHERE status IN ('requested', 'completed') AND created_at > ?", [since]);
      if (!pending.length) return;
      const health = await ops.checkDatabase("self");
      for (const row of pending) {
        if (!health.ok) {
          await setStatus(row.id, "failed", "The server restarted but the database check failed.");
          ops.alert({ severity: "critical", category: "rollback", service: "website", message: `After the rollback to ${row.target_commit} the server started but is not healthy.`, key: "rollback-unhealthy:" + row.id, force: true });
          continue;
        }
        await setStatus(row.id, "verified", "The server restarted and passed its health check.");
        ops.event("info", "deploy", "Rollback verified healthy", { commit: row.target_commit });
        if (row.status === "requested") ops.alert({ severity: "info", category: "rollback", service: "website", message: `Rollback to ${row.target_commit} succeeded and the site is healthy.`, key: "rollback-verified:" + row.id, force: true });
      }
    } catch { /* never block start-up */ }
  }

  return { ready, current, list, history, rollback, verifyAfterBoot };
}
