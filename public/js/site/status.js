// The public system-status page. It shows only what is safe for anyone to see: whether the parts of the service work,
// how often they have been available, and recent incidents. The figures come from /api/status.
// Part of the site scripts. Loaded in order by index.html; they share one global scope.

const statusWords = {operational: "Operational", degraded: "Degraded performance", unavailable: "Unavailable"};
const statusHeadline = {operational: "All systems operational", degraded: "Some services are running slowly", outage: "We are having a service disruption"};

Object.assign(pages, {
  status() {
    return banner("System status", [{label: "System status"}]) + `<section class="wrap narrow sec"><div id="status-root" aria-live="polite"><p class="muted">Checking the current status…</p></div></section>`;
  }
});

function statusTime(iso) {
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleString("en-GB", {day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC"}) + " UTC";
}

function statusMarkup(data) {
  const bars = data.availability.days.map(day => {
    const level = day.percent >= 99.5 ? "up" : day.percent >= 95 ? "part" : "down";
    return `<span class="st-bar ${level}" title="${escapeHtml(day.day)}: ${day.percent}%"></span>`;
  }).join("");
  const availability = data.availability.percent30 === null
    ? `<p class="muted">Availability history starts once monitoring has recorded its first checks.</p>`
    : `<p><strong>${data.availability.percent30}%</strong> available over the last 30 days${data.availability.since ? `, counted from ${escapeHtml(statusTime(data.availability.since))}` : ""}.</p><div class="st-bars" role="img" aria-label="Daily availability for the last 30 days">${bars}</div>`;
  const incidents = data.incidents.length
    ? data.incidents.map(i => `<li><p><span class="pill ${i.state === "ongoing" ? "bad" : "ok"}">${i.state === "ongoing" ? "Ongoing" : "Resolved"}</span> <strong>${escapeHtml(i.title)}</strong></p>
        <p class="muted">Started ${escapeHtml(statusTime(i.startedAt))}${i.resolvedAt ? ` · Resolved ${escapeHtml(statusTime(i.resolvedAt))}` : ""}</p>${i.resolution ? `<p class="muted">${escapeHtml(i.resolution)}</p>` : ""}</li>`).join("")
    : `<li><p class="muted">No incidents in the last 14 days.</p></li>`;
  return `<div class="st-head ${data.overall}"><span class="st-dot" aria-hidden="true"></span><h2>${statusHeadline[data.overall] || statusHeadline.operational}</h2></div>
    <ul class="st-list">${data.components.map(c => `<li><span>${escapeHtml(c.name)}</span><span class="pill ${c.state === "operational" ? "ok" : "bad"}">${statusWords[c.state] || c.state}</span></li>`).join("")}</ul>
    <h2 class="lt">Availability</h2>${availability}
    ${data.averageResponseMs === null ? "" : `<p class="muted">Average response time over the last 24 hours: ${data.averageResponseMs} ms.</p>`}
    <h2 class="lt">Recent incidents</h2><ul class="st-incidents">${incidents}</ul>
    <p class="muted">Updated ${escapeHtml(statusTime(data.updatedAt))}. This page refreshes by itself every minute.</p>`;
}

let statusTimer = null;
function loadStatus() {
  clearTimeout(statusTimer);
  const root = document.getElementById("status-root");
  if (!root) return;
  if (!Api.enabled) { root.innerHTML = `<p class="muted">Status information is not available right now.</p>`; return; }
  Api.get("/status").then(result => {
    const target = document.getElementById("status-root");
    if (!target) return; // the visitor moved to another page
    if (result.ok && result.data && result.data.components) target.innerHTML = statusMarkup(result.data);
    else target.innerHTML = `<div class="st-head outage"><span class="st-dot" aria-hidden="true"></span><h2>We can't reach the status service</h2></div><p class="muted">If the website is slow or not loading, please try again in a few minutes.</p>`;
    statusTimer = setTimeout(loadStatus, 60000);
  });
}
