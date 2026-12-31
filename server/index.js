import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { loadEnvFile } from "./env.js";
import { forwardedAddress } from "./clientip.js";
import { createApp } from "./app.js";
import { createDatabase } from "./db.js";
import { loadConfig } from "./config.js";
import { createMailer } from "./mailer.js";
import { runMigrations } from "./migrations.js";
import { httpsRedirect, securityHeaders } from "./security.js";
import crypto from "node:crypto";
import { createShield, internal, refuse } from "./shield.js";
import { createStaticFiles } from "./static.js";
import { createSeo } from "./seo.js";
import { createQueue } from "./queue.js";
import { createOps } from "./ops.js";
import { createBackups } from "./backup.js";
import { createDeploys } from "./deploys.js";

loadEnvFile();
const config = loadConfig();
const db = createDatabase(config.database);
const mailer = createMailer(config);
console.log(mailer.configured
  ? `[mail] Staff notifications: ON via ${config.mail.brevoKey ? "Brevo" : "Resend"}, sent to ${config.mail.notifyTo}`
  : "[mail] Staff notifications: OFF. Set BREVO_API_KEY or RESEND_API_KEY in the environment to receive quote and enquiry emails.");

// Brings the database up to date. A problem is logged but never stops the website from starting.
async function initDb() {
  const result = await runMigrations(db);
  if (result.failed) throw result.failed.error;
}

// Slow outside work (email) runs here, a few at a time with retries, never inside a visitor's request.
const queue = createQueue({ concurrency: Number(process.env.MAIL_CONCURRENCY) || 3 });
// Structured log lines go to the host's log and, for 30 days, to the database. Alerts go to ADMIN_EMAILS (and ALERT_WEBHOOK_URL if set).
const ops = createOps({ db, config, mailer, out: line => console.log(line) });
const backups = createBackups({ db, config, ops });
const deploys = createDeploys({ db, config, ops });
const apiApp = createApp({ db, config, mailer, queue, ops, backups, deploys });

// Find client folder
const clientPaths = [
  path.join(process.cwd(), "client", "dist"),
  path.join(process.cwd(), "dist"),
  path.join(process.cwd(), "public"),
  path.join(process.cwd(), "client", "build")
];

let clientDist = null;

for (const p of clientPaths) {
  if (
    fs.existsSync(p) &&
    fs.existsSync(path.join(p, "index.html"))
  ) {
    clientDist = path.resolve(p);
    break;
  }
}

console.log(
  "[static] Serving client from:",
  clientDist || "NOT FOUND - using API only"
);

// Server-rendered pages for search engines. If building them ever fails, the site falls back to the plain single-page app.
let seo = null;
if (clientDist) {
  try {
    seo = createSeo({ root: clientDist, config, verification: process.env.GOOGLE_SITE_VERIFICATION || "", log: message => console.log(message) });
  } catch (error) {
    console.error(`[seo] could not build server-rendered pages, serving the plain app instead: ${error.message}`);
  }
}
const staticFiles = clientDist ? createStaticFiles(clientDist, seo ? { page: seo.page } : {}) : null;
if (staticFiles) console.log(`[static] ${staticFiles.count} files ready (compressed copies of text files kept in memory)`);

const shield = createShield({
  enabled: process.env.SHIELD !== "off",
  allowlist: String(process.env.SHIELD_ALLOWLIST || "").split(",").map(x => x.trim()).filter(Boolean)
});

// Optional: when ORIGIN_SECRET is set, only traffic that came through the edge firewall (which adds this secret as the
// X-Origin-Secret header) is served. Anyone hitting the Render address directly to get around the firewall is refused.
const originSecret = String(process.env.ORIGIN_SECRET || "");
function cameThroughFirewall(req) {
  const sent = String(req.headers["x-origin-secret"] || "");
  const a = Buffer.from(sent), b = Buffer.from(originSecret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function visitorAddress(req) {
  if (config.trustProxy || process.env.RENDER) {
    // Behind the edge firewall the real visitor address is in CF-Connecting-IP, and is only believed once the secret checks out.
    if (originSecret && cameThroughFirewall(req)) {
      const edge = String(req.headers["cf-connecting-ip"] || "").trim();
      if (edge) return edge;
    }
    const forwarded = forwardedAddress(req);
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || "unknown";
}

const server = http.createServer((req, res) => {
  // The shield runs first, before any page or API code.
  const visitor = visitorAddress(req);
  if (originSecret && !internal(visitor) && !cameThroughFirewall(req)) {
    for (const [name, value] of Object.entries(securityHeaders(config, req))) res.setHeader(name, value);
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    return res.end("Request blocked.");
  }
  const verdict = shield.inspect(req, visitor);
  if (verdict) {
    for (const [name, value] of Object.entries(securityHeaders(config, req))) res.setHeader(name, value);
    return refuse(res, verdict);
  }
  res.on("finish", () => {
    shield.observe(req, visitor, res.statusCode);
    // Page and API requests (not images, scripts or styles) feed the traffic baseline used to spot sudden surges.
    if (!/\.[a-z0-9]{2,5}($|\?)/i.test(req.url || "")) ops.note("requests");
  });

  const secureAddress = httpsRedirect(config, req);
  if (secureAddress) {
    res.writeHead(301, { Location: secureAddress, "Cache-Control": "no-store" });
    return res.end();
  }
  for (const [name, value] of Object.entries(securityHeaders(config, req))) res.setHeader(name, value);

  // API and authentication requests must not be cached.
  if (
    req.url.startsWith("/api/") ||
    req.url.startsWith("/auth/")
  ) {
    res.setHeader("Cache-Control", "no-store");
    return apiApp(req, res);
  }

  // One address for each page, and the sitemap and robots file written from the real list of pages.
  if (seo && (req.method === "GET" || req.method === "HEAD")) {
    const url = new URL(req.url, "http://localhost");
    const base = config.siteUrl || `${String(req.headers["x-forwarded-proto"] || "http").split(",")[0]}://${req.headers.host}`;
    if (url.pathname === "/sitemap.xml" || url.pathname === "/robots.txt") {
      const body = url.pathname === "/sitemap.xml" ? seo.sitemapXml(base) : seo.robotsTxt(base);
      res.writeHead(200, { "Content-Type": url.pathname === "/sitemap.xml" ? "application/xml; charset=utf-8" : "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" });
      return res.end(req.method === "HEAD" ? undefined : body);
    }
    if (!url.pathname.startsWith("/api/") && !url.pathname.startsWith("/auth/")) {
      const moved = seo.redirectFor(url.pathname, url.search);
      if (moved) {
        res.writeHead(301, { Location: moved, "Cache-Control": "public, max-age=3600" });
        return res.end();
      }
    }
  }

  // Serve static website files (from memory, compressed, with ETags). See server/static.js.
  if (staticFiles && staticFiles.serve(req, res)) return;

  // Fallback to API for other routes.
  res.setHeader("Cache-Control", "no-store");
  return apiApp(req, res);
});

const port = config.port || Number(process.env.PORT) || 10000;

// Slow or stuck connections are cut off instead of holding a slot for ever.
server.keepAliveTimeout = 65000; // longer than the host's load balancer keeps connections open, so it never reuses a dead one
server.headersTimeout = 66000;
server.requestTimeout = 30000;
server.maxRequestsPerSocket = 0;

// On a restart or deploy: stop taking new connections, let waiting email finish, then exit.
let stopping = false;
async function shutDown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`[server] ${signal} received, finishing waiting jobs`);
  server.close();
  await queue.drain(8000);
  ops.stop();
  await ops.shutdown();
  await db.close().catch(() => {});
  process.exit(0);
}
// An unexpected error: record it, alert, and exit so the host starts a clean process.
process.on("uncaughtException", error => ops.fatal(error, "uncaughtException"));
process.on("unhandledRejection", reason => ops.fatal(reason instanceof Error ? reason : new Error(String(reason)), "unhandledRejection"));
process.on("SIGTERM", () => shutDown("SIGTERM"));
process.on("SIGINT", () => shutDown("SIGINT"));

initDb()
  .then(() => {
    server.listen(port, () => {
      console.log(`SURGICISS full stack running on port ${port}`);
      ops.boot().then(() => { ops.start(); return deploys.verifyAfterBoot(); });
      // Once a day (and a few minutes after start-up) check that a recent verified backup exists.
      setInterval(() => backups.checkFreshness().catch(() => {}), 24 * 3600000).unref();
      setTimeout(() => backups.checkFreshness().catch(() => {}), 5 * 60000).unref();
    });
  })
  .catch(err => {
    console.error("initDb failed", err);

    server.listen(port, () => {
      console.log(`Running on port ${port} despite DB init error`);
      ops.event("error", "database", "Start-up database setup failed; the site is running without it");
      ops.boot().then(() => ops.start());
    });
  });
