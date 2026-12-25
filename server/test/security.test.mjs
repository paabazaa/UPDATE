// Checks the HTTP security headers and the HTTPS redirect.
import test from "node:test";
import assert from "node:assert/strict";
import {contentSecurityPolicy, httpsRedirect, securityHeaders} from "../security.js";
import {loadConfig} from "../config.js";

const live = loadConfig({RENDER: "true", ALLOWED_ORIGINS: "https://site.example", SITE_URL: "https://site.example"});
const local = loadConfig({});
const req = (proto, host = "site.example", url = "/products?x=1") => ({headers: {"x-forwarded-proto": proto, host}, url});

test("plain http requests are sent to https in production, keeping the address", () => {
  assert.equal(httpsRedirect(live, req("http")), "https://site.example/products?x=1");
  assert.equal(httpsRedirect(live, req("https")), null);
  assert.equal(httpsRedirect(live, {headers: {host: "internal"}, url: "/"}), null, "host health checks are left alone");
  assert.equal(httpsRedirect(local, req("http")), null, "local testing stays on http");
});

test("a hostile Host header cannot make the redirect point somewhere else", () => {
  const target = httpsRedirect(live, req("http", "evil.example/@x\r\nSet-Cookie: a=b"));
  assert.ok(!/[\r\n]/.test(target || ""));
});

test("HSTS is sent over https in production only", () => {
  assert.match(securityHeaders(live, req("https"))["Strict-Transport-Security"], /max-age=31536000/);
  assert.equal(securityHeaders(live, req("http"))["Strict-Transport-Security"], undefined);
  assert.equal(securityHeaders(local, req("https"))["Strict-Transport-Security"], undefined);
});

test("the content security policy blocks injected scripts, framing and outside connections", () => {
  const policy = contentSecurityPolicy(live);
  assert.match(policy, /script-src 'self'(;|$)/);
  assert.ok(!/script-src[^;]*unsafe/.test(policy), "no unsafe scripts");
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /object-src 'none'/);
  assert.ok(!policy.includes("fonts.googleapis.com") && !policy.includes("fonts.gstatic.com"), "fonts are served from this site");
  assert.match(policy, /connect-src 'self' https:\/\/site\.example/);
  const headers = securityHeaders(live, req("https"));
  assert.equal(headers["X-Frame-Options"], "DENY");
  assert.equal(headers["X-Content-Type-Options"], "nosniff");
  assert.equal(headers["X-XSS-Protection"], "0");
  assert.match(headers["Referrer-Policy"], /strict-origin/);
  assert.match(headers["Permissions-Policy"], /camera=\(\)/);
  assert.match(headers["Strict-Transport-Security"], /max-age=\d+/);
  assert.ok(headers["Content-Security-Policy"]);
});

test("the security policy lets Cloudflare's counting script run only when a token is set", () => {
  const base = { allowedOrigins: [], siteUrl: "https://example.org", apiUrl: "" };
  assert.ok(!contentSecurityPolicy(base).includes("cloudflareinsights"));
  const on = contentSecurityPolicy({ ...base, analyticsToken: "0123456789abcdef0123456789abcdef" });
  assert.match(on, /script-src 'self' https:\/\/static\.cloudflareinsights\.com/);
  assert.match(on, /connect-src [^;]*https:\/\/cloudflareinsights\.com/);
});
