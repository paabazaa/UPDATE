// Operations: structured logs kept for 30 days, uptime checks, incidents, crash records, and alerts to the administrator.
// Nothing here may ever stop the website: every database or network step is wrapped so a failure is logged and skipped.
import { randomUUID } from "node:crypto";

export const stamp = (date = new Date()) => date.toISOString().slice(0, 19).replace("T", " ");
// MySQL hands back Date objects, SQLite hands back text. Both mean UTC.
export const asDate = value => (value instanceof Date ? value : new Date(String(value).replace(" ", "T") + "Z"));

const SECRET_NAME = /pass|secret|token|api[-_]?key|cookie|authorization|session|csrf|hash|credential|phone|email|address|^ip$/i;

// Keeps passwords, keys, tokens and personal details out of logs and alerts.
export function scrubText(text, max = 300) {
  return String(text ?? "")
    .replace(/[^\s@"'<>()]+@[^\s@"'<>()]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [hidden]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[hidden]")
    .slice(0, max);
}

export function scrubMeta(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === "string") return scrubText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 3) return "[deep]";
  if (Array.isArray(value)) return value.slice(0, 10).map(item => scrubMeta(item, depth + 1));
  if (typeof value === "object") {
    const clean = {};
    for (const [name, item] of Object.entries(value).slice(0, 20)) clean[name] = SECRET_NAME.test(name) ? "[hidden]" : scrubMeta(item, depth + 1);
    return clean;
  }
  return String(value);
}

const DAY = 86400000;

export function createOps({ db = null, config = {}, mailer = null, fetchImpl = fetch, out = () => {}, now = () => new Date() } = {}) {
  const settings = {
    // The brief asks for at least 30 days, so a smaller setting is raised to 30.
    retentionDays: Math.max(30, Number(config.ops?.retentionDays) || 30),
    gapMinutes: Math.max(5, Number(config.ops?.gapMinutes) || 15),
    webhook: config.ops?.alertWebhook || "",
    recipients: config.admin?.emails || []
  };
  const runId = randomUUID();
  const buffer = [];
  let flushTimer = null;
  let dropped = 0;
  let consecutiveFailures = 0;
  let lastCheck = null; // { ok, ms, at }
  let openIncident = null;
  const cooldown = new Map();
  const counters = new Map();
  const lastRecorded = new Map();
  let statusCache = null;
  const timers = [];

  // ---------- structured log ----------
  async function flush() {
    if (!db || !buffer.length) return;
    const batch = buffer.splice(0);
    try {
      for (const row of batch) {
        await db.execute("INSERT INTO app_events (id, created_at, level, category, message, meta) VALUES (?, ?, ?, ?, ?, ?)", [row.id, row.created_at, row.level, row.category, row.message, row.meta]);
      }
    } catch {
      dropped += batch.length; // the line was still printed to the host's log
    }
  }

  function event(level, category, message, meta) {
    const time = now();
    const cleanMeta = meta === undefined ? null : scrubMeta(meta);
    const row = {
      id: randomUUID(),
      created_at: stamp(time),
      level,
      category: String(category).slice(0, 40),
      message: scrubText(message, 500),
      meta: cleanMeta === null ? null : (JSON.stringify(cleanMeta).length > 1500 ? '{"truncated":true}' : JSON.stringify(cleanMeta))
    };
    try { out(JSON.stringify({ time: time.toISOString(), level, category: row.category, message: row.message, ...(cleanMeta === null ? {} : { meta: cleanMeta }) })); } catch { /* printing must never throw */ }
    if (!db) return;
    if (buffer.length >= 500) buffer.shift();
    buffer.push(row);
    if (buffer.length >= 20) flush();
    else if (!flushTimer) {
      flushTimer = setTimeout(() => { flushTimer = null; flush(); }, 2000);
      flushTimer.unref?.();
    }
  }

  // ---------- counters, used to spot bursts ----------
  function note(name) {
    const t = now().getTime();
    const list = (counters.get(name) || []).filter(time => t - time < 3600000);
    list.push(t);
    counters.set(name, list);
    return list.length;
  }
  function rate(name, windowMs) {
    const t = now().getTime();
    return (counters.get(name) || []).filter(time => t - time < windowMs).length;
  }

  // ---------- alerts ----------
  async function alert({ severity = "warning", category, service = "website", message, key, force = false }) {
    const alertKey = key || `${category}:${service}`;
    const t = now().getTime();
    const wait = (severity === "critical" ? 15 : 60) * 60000;
    if (!force && cooldown.has(alertKey) && t - cooldown.get(alertKey) < wait) return { sent: 0, skipped: "cooldown" };
    cooldown.set(alertKey, t);
    const text = [
      "SURGICISS alert",
      `Severity: ${String(severity).toUpperCase()}`,
      `Category: ${category}`,
      `Service: ${service}`,
      `Time: ${stamp(now())} UTC`,
      `Details: ${scrubText(message, 400)}`
    ].join("\n");
    const subject = `[SURGICISS][${String(severity).toUpperCase()}] ${category}: ${service}`;
    let sent = 0;
    if (mailer && mailer.configured) {
      for (const to of settings.recipients) {
        try { if (await mailer.send({ to, subject, text })) sent++; } catch (error) { event("warn", "alert", "An alert email could not be sent", { status: error?.status }); }
      }
    }
    if (settings.webhook) {
      try {
        const response = await fetchImpl(settings.webhook, { method: "POST", signal: AbortSignal.timeout(8000), headers: { Title: subject, Priority: severity === "critical" ? "urgent" : "default" }, body: text });
        if (response.ok) sent++;
      } catch { event("warn", "alert", "The push alert could not be sent"); }
    }
    event(sent ? "info" : "warn", "alert", sent ? `Alert sent: ${category} (${service})` : `Alert not delivered: ${category} (${service}). No working channel is configured.`, { severity, channels: sent });
    return { sent };
  }

  // Raise an alert when something happens `limit` times within `windowMs`.
  function watch(name, { limit, windowMs, severity = "warning", category, service, message }) {
    note(name);
    if (rate(name, windowMs) >= limit) alert({ severity, category, service, message, key: "watch:" + name });
  }

  // ---------- checks and incidents ----------
  async function record(source, ok, ms) {
    if (!db) return;
    const t = now().getTime();
    const last = lastRecorded.get(source);
    if (last && t - last.at < 50000 && last.ok === ok) return; // a busy pinger must not fill the table
    lastRecorded.set(source, { at: t, ok });
    try {
      await db.execute("INSERT INTO monitor_checks (id, checked_at, source, ok, ms) VALUES (?, ?, ?, ?, ?)", [randomUUID(), stamp(now()), source, ok ? 1 : 0, ms]);
    } catch { /* the table may not exist yet or the database may be down */ }
  }

  async function resolveIncident() {
    const incident = openIncident;
    openIncident = null;
    statusCache = null;
    const ended = now();
    try {
      await db.execute("INSERT INTO incidents (id, started_at, resolved_at, component, severity, title, resolution) VALUES (?, ?, ?, ?, ?, ?, ?)", [incident.id, stamp(incident.startedAt), stamp(ended), incident.component, incident.severity, incident.title, "Service restored."]);
    } catch { event("warn", "monitoring", "The resolved incident could not be saved"); }
    event("info", "monitoring", `Recovered: ${incident.title}`, { minutes: Math.round((ended - incident.startedAt) / 60000) });
    alert({ severity: "info", category: "recovery", service: incident.component, message: `${incident.title} has recovered after about ${Math.max(1, Math.round((ended - incident.startedAt) / 60000))} minute(s).`, force: true });
  }

  function track(ok, ms) {
    lastCheck = { ok, ms, at: now().getTime() };
    statusCache = null;
    if (ok) {
      consecutiveFailures = 0;
      if (openIncident) resolveIncident();
      return;
    }
    consecutiveFailures++;
    if (consecutiveFailures >= 2 && !openIncident) {
      openIncident = { id: randomUUID(), startedAt: now(), component: "database", severity: "major", title: "Database connection problems" };
      event("critical", "database", "The database is not reachable");
      alert({ severity: "critical", category: "database", service: "database", message: "The database could not be reached on two checks in a row." });
    }
  }

  async function checkDatabase(source = "self") {
    const started = Date.now();
    let ok = true;
    try { await db.query("SELECT 1 AS ok"); } catch (error) {
      ok = false;
      event("error", "database", "Database check failed", { code: error?.code });
    }
    const ms = Date.now() - started;
    await record(source, ok, ms);
    track(ok, ms);
    return { ok, ms };
  }

  // ---------- starting, stopping, crashes ----------
  async function boot() {
    event("info", "restart", "Server started", { node: process.version });
    if (!db) return;
    try {
      const t = now();
      const previous = (await db.query("SELECT MAX(last_seen_at) AS last FROM server_runs"))[0]?.last || null;
      const external = Number((await db.query("SELECT COUNT(*) AS n FROM monitor_checks WHERE source = 'external' AND checked_at > ?", [stamp(new Date(t.getTime() - DAY))]))[0]?.n || 0);
      const unfinished = await db.query("SELECT id, last_seen_at FROM server_runs WHERE ended_at IS NULL");
      for (const row of unfinished) {
        await db.execute("UPDATE server_runs SET ended_at = ?, end_reason = 'unclean' WHERE id = ?", [stamp(asDate(row.last_seen_at)), row.id]);
        event("error", "restart", "The previous server process ended without a clean shutdown", { lastSeen: asDate(row.last_seen_at).toISOString() });
      }
      // A long silence is only called an outage when an outside pinger had been checking, because a free host also sleeps when idle.
      if (previous && external && t - asDate(previous) > settings.gapMinutes * 60000) {
        const started = asDate(previous);
        await db.execute("INSERT INTO incidents (id, started_at, resolved_at, component, severity, title, resolution) VALUES (?, ?, ?, ?, ?, ?, ?)", [randomUUID(), stamp(started), stamp(t), "website", "major", "Website was unreachable", "Back online after a restart."]);
        event("warn", "monitoring", "The website was unreachable", { minutes: Math.round((t - started) / 60000) });
        alert({ severity: "warning", category: "downtime", service: "website", message: `The website was unreachable for about ${Math.round((t - started) / 60000)} minute(s) and is back online.` });
      }
      await db.execute("INSERT INTO server_runs (id, started_at, last_seen_at) VALUES (?, ?, ?)", [runId, stamp(t), stamp(t)]);
      const crashes = Number((await db.query("SELECT COUNT(*) AS n FROM server_runs WHERE end_reason = 'unclean' AND started_at > ?", [stamp(new Date(t.getTime() - 3600000))]))[0]?.n || 0);
      if (crashes >= 3) alert({ severity: "critical", category: "crash", service: "website", message: `The server has stopped unexpectedly ${crashes} times in the last hour.` });
    } catch (error) {
      event("warn", "restart", "Start-up could not be recorded", { code: error?.code });
    }
  }

  async function heartbeat() {
    await checkDatabase("self");
    if (!db) return;
    try { await db.execute("UPDATE server_runs SET last_seen_at = ? WHERE id = ?", [stamp(now()), runId]); } catch { /* ignore */ }
  }

  async function shutdown() {
    await Promise.race([
      (async () => {
        await flush();
        if (db) await db.execute("UPDATE server_runs SET ended_at = ?, end_reason = 'clean' WHERE id = ?", [stamp(now()), runId]).catch(() => {});
      })(),
      new Promise(resolve => setTimeout(resolve, 2500).unref?.())
    ]);
  }

  // A crash we caught. The process exits afterwards so the host starts a fresh one; carrying on after an unknown error is not safe.
  async function fatal(error, kind) {
    event("critical", "crash", `Fatal error (${kind})`, { name: error?.name, message: error?.message, code: error?.code });
    await Promise.race([
      Promise.all([flush(), alert({ severity: "critical", category: "crash", service: "website", message: `The server hit a fatal error (${kind}) and is restarting.`, force: true })]),
      new Promise(resolve => setTimeout(resolve, 3000).unref?.())
    ]);
    process.exit(1);
  }

  // ---------- retention ----------
  async function purge() {
    if (!db) return {};
    const t = now().getTime();
    const jobs = [
      ["app_events", "created_at", settings.retentionDays],
      ["monitor_checks", "checked_at", 90],
      ["server_runs", "started_at", 90],
      ["incidents", "started_at", 365]
    ];
    const removed = {};
    for (const [table, column, days] of jobs) {
      try {
        const result = await db.execute(`DELETE FROM ${table} WHERE ${column} < ?`, [stamp(new Date(t - days * DAY))]);
        removed[table] = Number(result?.affectedRows || 0);
      } catch { removed[table] = null; }
    }
    event("info", "retention", "Old records removed", removed);
    return removed;
  }

  function start() {
    const every = (fn, ms, first) => {
      const run = () => Promise.resolve().then(fn).catch(() => {});
      if (first !== undefined) { const t = setTimeout(run, first); t.unref?.(); timers.push(t); }
      const i = setInterval(run, ms); i.unref?.(); timers.push(i);
    };
    every(heartbeat, 60000, 1000);
    every(purge, 6 * 3600000, 90000);
  }
  function stop() { for (const t of timers.splice(0)) { clearTimeout(t); clearInterval(t); } if (flushTimer) clearTimeout(flushTimer); }

  // ---------- public status ----------
  async function status() {
    const t = now().getTime();
    if (statusCache && t - statusCache.at < 30000) return statusCache.value;
    const iso = value => asDate(value).toISOString();
    let days = [];
    let incidents = [];
    let average = null;
    let since = null;
    if (db) {
      try {
        const rows = await db.query("SELECT substr(checked_at, 1, 10) AS day, COUNT(*) AS total, SUM(ok) AS good FROM monitor_checks WHERE checked_at >= ? GROUP BY substr(checked_at, 1, 10) ORDER BY day", [stamp(new Date(t - 30 * DAY))]);
        days = rows.map(row => ({ day: String(row.day), percent: Math.round((Number(row.good) / Math.max(1, Number(row.total))) * 1000) / 10, checks: Number(row.total) }));
        const first = (await db.query("SELECT MIN(checked_at) AS first FROM monitor_checks"))[0]?.first;
        since = first ? iso(first) : null;
        const avg = (await db.query("SELECT AVG(ms) AS avg FROM monitor_checks WHERE checked_at >= ? AND ok = 1", [stamp(new Date(t - DAY))]))[0]?.avg;
        average = avg == null ? null : Math.round(Number(avg));
        const saved = await db.query("SELECT started_at, resolved_at, component, severity, title, resolution FROM incidents WHERE started_at >= ? ORDER BY started_at DESC LIMIT 20", [stamp(new Date(t - 14 * DAY))]);
        incidents = saved.map(row => ({ title: row.title, component: row.component, severity: row.severity, state: "resolved", startedAt: iso(row.started_at), resolvedAt: iso(row.resolved_at), resolution: row.resolution }));
      } catch { /* the page still shows the live state */ }
    }
    if (openIncident) incidents.unshift({ title: openIncident.title, component: openIncident.component, severity: openIncident.severity, state: "ongoing", startedAt: openIncident.startedAt.toISOString(), resolvedAt: null, resolution: null });
    const slow = lastCheck && lastCheck.ok && lastCheck.ms > 1500;
    const databaseState = openIncident ? "unavailable" : slow ? "degraded" : "operational";
    const apiState = rate("api5xx", 5 * 60000) >= 5 ? "degraded" : "operational";
    const components = [
      { name: "Website", state: "operational" },
      { name: "Account and quote service", state: apiState },
      { name: "Database", state: databaseState, responseMs: lastCheck ? lastCheck.ms : null }
    ];
    const overall = components.some(c => c.state === "unavailable") ? "outage" : components.some(c => c.state === "degraded") ? "degraded" : "operational";
    const checks = days.reduce((sum, d) => sum + d.checks, 0);
    const good = days.reduce((sum, d) => sum + (d.percent / 100) * d.checks, 0);
    const value = {
      overall,
      updatedAt: now().toISOString(),
      components,
      averageResponseMs: average,
      availability: { since, percent30: checks ? Math.round((good / checks) * 1000) / 10 : null, days },
      incidents
    };
    statusCache = { at: t, value };
    return value;
  }

  return { runId, event, note, rate, watch, alert, checkDatabase, boot, heartbeat, shutdown, fatal, purge, start, stop, status, flush, settings, stats: () => ({ dropped, openIncident: Boolean(openIncident) }) };
}
