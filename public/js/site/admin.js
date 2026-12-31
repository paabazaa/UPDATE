// The administrator's monitoring page at /admin. The page itself holds no data and no secrets: everything comes from
// /api/admin/*, which answers "Not found" unless the visitor is signed in with an administrator account and sends the admin key.
// The key is kept in this page's memory only, never in browser storage, and is forgotten when the page is left.
// Part of the site scripts. Loaded in order by index.html; they share one global scope.

let adminKey = "";
let adminLogFilter = {level: "", q: ""};
let adminBackupMessage = null;
let adminRollbackTarget = null;
let adminRollbackMessage = null;

Object.assign(pages, {
  admin() {
    return banner("Administration", [{label: "Administration"}]) + `<section class="wrap sec"><div id="admin-root"></div></section>`;
  }
});

function adminGate(message) {
  return `<form class="enq adm-gate" id="admin-form" novalidate>
    <h2 class="h-sec">Administrator access</h2>
    <p class="muted">Sign in with your administrator account, then enter the admin key.</p>
    <label class="field"><span>Admin key</span><input id="admin-key" type="password" autocomplete="off" required></label>
    ${message ? `<p class="err" role="alert">${escapeHtml(message)}</p>` : ""}
    <div class="row"><button class="btn lg" type="submit">Open dashboard</button><a class="btn line lg" href="/login?next=/admin">Sign in</a></div>
  </form>`;
}

function adminPills(items, active, attr) {
  return `<div class="adm-pills" role="group">${items.map(([value, label]) => `<button type="button" class="adm-pill${value === active ? " on" : ""}" ${attr}="${escapeHtml(value)}" aria-pressed="${value === active}">${escapeHtml(label)}</button>`).join("")}</div>`;
}

function adminLogRows(events) {
  if (!events.length) return `<li><p class="muted">No log lines match.</p></li>`;
  return events.map(e => `<li class="adm-log ${escapeHtml(e.level)}"><span class="adm-time">${escapeHtml(statusTime(e.time))}</span><span class="pill ${e.level === "error" || e.level === "critical" ? "bad" : e.level === "warn" ? "wait" : "ok"}">${escapeHtml(e.level)}</span><span class="adm-cat">${escapeHtml(e.category)}</span><span class="adm-msg">${escapeHtml(e.message)}${e.meta ? ` <code>${escapeHtml(JSON.stringify(e.meta))}</code>` : ""}</span></li>`).join("");
}

function adminList(items, empty) {
  return items.length ? `<ul class="adm-list">${items.join("")}</ul>` : `<p class="muted">${empty}</p>`;
}

function adminBackupBox(b) {
  if (!b) return "";
  const good = b.runs.find(r => r.ok);
  const last = good ? `Last verified backup: <strong>${escapeHtml(statusTime(good.createdAt))}</strong>.` : "No verified backup has been made yet.";
  const note = adminBackupMessage ? `<p class="${adminBackupMessage.ok ? "ok-text" : "err"}" role="status">${escapeHtml(adminBackupMessage.text)}</p>` : "";
  const runs = adminList(b.runs.slice(0, 8).map(r => `<li><span>${escapeHtml(statusTime(r.createdAt))}<br><span class="muted">${r.ok ? escapeHtml(Math.round(r.bytes / 1024) + " KB · " + Object.values(r.counts).reduce((a, n) => a + n, 0) + " records") : escapeHtml(r.note || "Failed")}</span></span><span class="pill ${r.ok ? "ok" : "bad"}">${r.ok ? "Verified" : "Failed"}</span></li>`), "No backups recorded yet.");
  return `<div class="box"><h2 class="h-sec">Backups</h2>
    <p>${last}</p>
    ${b.configured ? `<div class="row"><button class="btn" type="button" id="admin-backup">Create encrypted backup</button></div>` : `<p class="err">Backups are switched off. Set BACKUP_PASSPHRASE (16 or more characters) on the host.</p>`}
    ${note}${runs}
    <p class="muted">A backup is encrypted and downloaded to your device; it is not kept on the server. A warning email is sent if none is newer than ${b.staleDays} days.</p></div>`;
}

function adminDeployBox(x) {
  if (!x) return "";
  const version = x.current.commit ? `Running version: <strong>${escapeHtml(x.current.commit)}</strong>, started ${escapeHtml(statusTime(x.current.startedAt))}.` : "The running version is not reported by the host.";
  const note = adminRollbackMessage ? `<p class="${adminRollbackMessage.ok ? "ok-text" : "err"}" role="status">${escapeHtml(adminRollbackMessage.text)}</p>` : "";
  if (!x.configured) return `<div class="box"><h2 class="h-sec">Versions and rollback</h2><p>${version}</p><p class="err">Rollback is switched off. Set RENDER_API_KEY and RENDER_SERVICE_ID on the host.</p>${note}</div>`;
  const rows = x.deploys.map(d => `<li><span><strong>${escapeHtml(d.commit || d.id)}</strong> ${escapeHtml(d.message)}<br><span class="muted">${escapeHtml(d.createdAt ? statusTime(d.createdAt) : "")} · ${escapeHtml(d.status.replace(/_/g, " "))}</span></span>${d.canRollBack ? `<button type="button" class="adm-pill" data-rollback="${escapeHtml(d.id)}" data-commit="${escapeHtml(d.commit || d.id)}">Roll back</button>` : ""}</li>`);
  const confirm = adminRollbackTarget ? `<form class="enq" id="admin-rollback-form" novalidate><p><strong>Roll back to ${escapeHtml(adminRollbackTarget.commit)}?</strong> The site restarts on that older version. Database changes are not undone. Type ROLLBACK to confirm.</p>
    <label class="field"><span>Confirmation</span><input id="admin-rollback-confirm" autocomplete="off" required></label>
    <div class="row"><button class="btn" type="submit">Roll back now</button><button class="btn line" type="button" id="admin-rollback-cancel">Cancel</button></div></form>` : "";
  const history = adminList(x.history.map(h => `<li><span>${escapeHtml(h.commit)} <span class="muted">${escapeHtml(statusTime(h.createdAt))}</span></span><span class="pill ${h.status === "failed" ? "bad" : "ok"}">${escapeHtml(h.status)}</span></li>`), "No rollbacks yet.");
  return `<div class="box"><h2 class="h-sec">Versions and rollback</h2><p>${version}</p>${x.error ? `<p class="err">${escapeHtml(x.error)}</p>` : ""}${adminList(rows, "No deploys were returned.")}${confirm}${note}<h3 class="h-sub">Rollback history</h3>${history}
    <p class="muted">Render can only roll back to a version that went live and was later replaced.</p></div>`;
}

function adminMarkup(d) {
  const s = d.status;
  const bars = s.availability.days.map(day => `<span class="st-bar ${day.percent >= 99.5 ? "up" : day.percent >= 95 ? "part" : "down"}" title="${escapeHtml(day.day)}: ${day.percent}%"></span>`).join("");
  const components = s.components.map(c => `<li><span>${escapeHtml(c.name)}</span><span class="pill ${c.state === "operational" ? "ok" : "bad"}">${escapeHtml(statusWords[c.state] || c.state)}</span></li>`).join("");
  const incidents = adminList(s.incidents.map(i => `<li><span><strong>${escapeHtml(i.title)}</strong> <span class="muted">${escapeHtml(statusTime(i.startedAt))}${i.resolvedAt ? " → " + escapeHtml(statusTime(i.resolvedAt)) : " (ongoing)"}</span></span></li>`), "No incidents in the last 14 days.");
  const restarts = adminList(d.restarts.map(r => `<li><span>${escapeHtml(statusTime(r.startedAt))}</span><span class="pill ${r.reason === "unclean" ? "bad" : "ok"}">${escapeHtml(r.reason)}</span></li>`), "No server starts recorded yet.");
  const errors = adminList(d.errors.map(e => `<li><span><strong>${escapeHtml(e.category)}</strong> ${escapeHtml(e.message)}<br><span class="muted">${escapeHtml(statusTime(e.time))}</span></span></li>`), "No recent errors.");
  const anomalies = adminList(d.anomalies.map(e => `<li><span>${escapeHtml(e.message)}<br><span class="muted">${escapeHtml(statusTime(e.time))}</span></span></li>`), "No unusual usage detected.");
  const limits = adminList(d.rateLimits.map(r => `<li><span>${escapeHtml(r.rule)}</span><span>${r.lastHour} in the last hour</span></li>`), "No rate limit has been reached since the server started.");
  const usage = Object.entries(d.usage).map(([name, v]) => `<li><span>${escapeHtml(name.replace(/_/g, " "))}</span><span>${v.last5Minutes} in 5 min · ${v.lastHour} in 1 h</span></li>`).join("");
  return `<div class="adm-grid">
    <div class="box"><h2 class="h-sec">Service health</h2><ul class="st-list">${components}</ul>
      <p>${s.availability.percent30 === null ? "No uptime history yet." : `<strong>${s.availability.percent30}%</strong> available over the last 30 days.`} ${s.averageResponseMs === null ? "" : `Average response ${s.averageResponseMs} ms.`}</p><div class="st-bars">${bars}</div></div>
    <div class="box"><h2 class="h-sec">Incidents</h2>${incidents}</div>
    <div class="box"><h2 class="h-sec">Recent errors</h2>${errors}</div>
    <div class="box"><h2 class="h-sec">Unusual usage alerts</h2>${anomalies}<h3 class="h-sub">Current activity</h3><ul class="adm-list">${usage}</ul></div>
    <div class="box"><h2 class="h-sec">Rate-limit activity</h2>${limits}<p class="muted">${d.rateLimitTotalLastHour} request(s) stopped in the last hour.</p></div>
    <div class="box"><h2 class="h-sec">Server starts and crashes</h2>${restarts}</div>
    ${adminBackupBox(d.backups)}
    ${adminDeployBox(d.deploys)}
    <div class="box"><h2 class="h-sec">AI usage and spending</h2><p class="muted">${escapeHtml(d.ai.note)}</p></div>
  </div>
  <div class="box adm-logs"><h2 class="h-sec">Logs <span class="muted">(kept ${d.events.retentionDays} days)</span></h2>
    <form id="admin-log-form" class="adm-logbar" novalidate>${adminPills([["", "All"], ["error", "Errors"], ["warn", "Warnings"], ["info", "Info"]], adminLogFilter.level, "data-level")}
    <input id="admin-log-q" type="search" placeholder="Search log messages" aria-label="Search log messages" maxlength="80" value="${escapeHtml(adminLogFilter.q)}"><button class="btn" type="submit">Search</button></form>
    <ul class="adm-logs-list" id="admin-logs"><li><p class="muted">Loading…</p></li></ul></div>`;
}

function adminLoadLogs() {
  const q = new URLSearchParams({limit: "100"});
  if (adminLogFilter.level) q.set("level", adminLogFilter.level);
  if (adminLogFilter.q) q.set("q", adminLogFilter.q);
  Api.get("/admin/logs?" + q, 15000, {"X-Admin-Key": adminKey}).then(r => {
    const list = document.getElementById("admin-logs");
    if (list) list.innerHTML = r.ok ? adminLogRows(r.data.events) : `<li><p class="err">Logs could not be loaded.</p></li>`;
  });
}

function adminLoad(message) {
  const root = document.getElementById("admin-root");
  if (!root) return;
  if (!adminKey) { root.innerHTML = adminGate(message); return; }
  root.innerHTML = `<p class="muted">Loading…</p>`;
  Promise.all([Api.get("/admin/overview", 20000, {"X-Admin-Key": adminKey}), Api.get("/admin/backups", 20000, {"X-Admin-Key": adminKey}), Api.get("/admin/deploys", 20000, {"X-Admin-Key": adminKey})]).then(([r, b, x]) => {
    const target = document.getElementById("admin-root");
    if (!target) return;
    if (r.ok) { r.data.backups = b.ok ? b.data : null; r.data.deploys = x.ok ? x.data : null; }
    if (!r.ok) { adminKey = ""; target.innerHTML = adminGate(r.status === 429 ? "Too many attempts. Please wait a little and try again." : "That did not work. Check that you are signed in with the administrator account and that the key is right."); return; }
    target.innerHTML = adminMarkup(r.data);
    adminLoadLogs();
  });
}

document.addEventListener("submit", e => {
  if (e.target.id === "admin-form") {
    e.preventDefault();
    adminKey = document.getElementById("admin-key").value.trim();
    adminLoad();
  } else if (e.target.id === "admin-rollback-form") {
    e.preventDefault();
    const target = adminRollbackTarget;
    Api.post("/admin/rollback", {deployId: target.id, confirm: document.getElementById("admin-rollback-confirm").value.trim()}, {"X-Admin-Key": adminKey}, 30000).then(r => {
      adminRollbackMessage = r.ok ? {ok: true, text: r.data.message} : {ok: false, text: r.error || "The rollback could not be started."};
      if (r.ok) adminRollbackTarget = null;
      adminLoad();
    });
  } else if (e.target.id === "admin-log-form") {
    e.preventDefault();
    adminLogFilter.q = document.getElementById("admin-log-q").value.trim();
    adminLoadLogs();
  }
});
function adminDownload(name, base64) {
  const bytes = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], {type: "application/octet-stream"}));
  const link = document.createElement("a");
  link.href = url; link.download = name;
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
document.addEventListener("click", e => {
  const make = e.target.closest && e.target.closest("#admin-backup");
  if (make) {
    make.disabled = true; make.textContent = "Creating…";
    Api.post("/admin/backup", {}, {"X-Admin-Key": adminKey}, 60000).then(r => {
      if (r.ok) { adminDownload(r.data.filename, r.data.data); adminBackupMessage = {ok: true, text: `Backup created, checked and downloaded (${r.data.filename}).`}; }
      else adminBackupMessage = {ok: false, text: r.error || "The backup failed."};
      adminLoad();
    });
    return;
  }
  const roll = e.target.closest && e.target.closest("[data-rollback]");
  if (roll) { adminRollbackTarget = {id: roll.getAttribute("data-rollback"), commit: roll.getAttribute("data-commit")}; adminRollbackMessage = null; adminLoad(); return; }
  if (e.target.id === "admin-rollback-cancel") { adminRollbackTarget = null; adminLoad(); return; }
  const pill = e.target.closest && e.target.closest(".adm-pill:not([data-rollback])");
  if (!pill) return;
  adminLogFilter.level = pill.getAttribute("data-level");
  document.querySelectorAll(".adm-pill").forEach(p => { const on = p === pill; p.classList.toggle("on", on); p.setAttribute("aria-pressed", on); });
  adminLoadLogs();
});
