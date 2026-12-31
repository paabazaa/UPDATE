// The SURGICISS API: accounts, sessions, quote requests and enquiries.
// createApp() takes a database object with query() and execute(), so tests can supply their own.
import crypto from "node:crypto";
import {forwardedAddress} from "./clientip.js";
import {hashPassword, verifyPassword, DUMMY_HASH, sha256, newToken} from "./passwords.js";
import {createRateLimiter} from "./ratelimit.js";
import {createQueue} from "./queue.js";
import {createOps} from "./ops.js";
import {createBackups} from "./backup.js";
import {createDeploys} from "./deploys.js";
import {providerSettings, enabledProviders, newPkce, authorizeUrl, fetchProfile, safeNextPath} from "./oauth.js";
import {text, normaliseEmail, isEmail, checkPassword, cleanProfile, cleanSignup, cleanQuote, cleanEnquiry} from "./validation.js";

const MAX_BODY = 100 * 1024;
const MAX_AVATAR = 90 * 1024;
const HOUR = 60 * 60 * 1000;
const QUARTER_HOUR = 15 * 60 * 1000;
const RESET_MINUTES = 30;

const sqlDate = (date = new Date()) => date.toISOString().slice(0, 19).replace("T", " ");
const parseJson = value => (typeof value === "string" ? JSON.parse(value) : value);
const isDuplicate = error => error && (error.code === "ER_DUP_ENTRY" || /UNIQUE constraint/i.test(String(error.message)));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createApp({db, config, mailer, fetchImpl = fetch, queue = createQueue(), ops = createOps({db, config, mailer, fetchImpl}), backups = createBackups({db, config, ops}), deploys = createDeploys({db, config, ops, fetchImpl})}) {
  const allow = createRateLimiter();

  function clientIp(req) {
    if (config.trustProxy || process.env.RENDER) {
      const forwarded = forwardedAddress(req);
      if (forwarded) return forwarded;
    }
    return req.socket.remoteAddress || "unknown";
  }

  const limit = (req, name, count, windowMs, extra = "") => {
    if (!allow(`${name}:${clientIp(req)}:${extra}`, count, windowMs)) {
      ops.limited(name);
      throw new HttpError(429, "Too many attempts. Please wait a little and try again.");
    }
  };

  // For limits about one email address. The visitor's address is left out of the key, so changing address does not help.
  const limitEmail = (name, count, windowMs, email) => {
    if (!allow(`${name}::${email}`, count, windowMs)) { ops.limited(name); throw new HttpError(429, "Too many attempts. Please wait a little and try again."); }
  };

  function redirect(res, location, cookieList, headers = {}) {
    res.writeHead(302, {
      Location: location,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Set-Cookie": cookieList,
      ...headers
    });
    res.end();
  }

  function send(res, status, body, headers = {}) {
    const json = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(json),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      ...headers
    });
    res.end(json);
  }

  async function readBody(req) {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      throw new HttpError(415, "Send the request as JSON.");
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) {
        const error = new HttpError(413, "That request is too large.");
        error.closeConnection = true;
        throw error;
      }
      chunks.push(chunk);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error("not an object");
      }
      return body;
    } catch {
      throw new HttpError(400, "The request could not be read.");
    }
  }

  const cookies = req => Object.fromEntries(
    String(req.headers.cookie || "").split(";").map(part => {
      const index = part.indexOf("=");
      return index < 0
        ? ["", ""]
        : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
    })
  );

  function cookieHeader(value, maxAgeSeconds) {
    const s = config.session;
    return `${s.cookieName}=${encodeURIComponent(value)}; Path=/; HttpOnly; Max-Age=${maxAgeSeconds}; SameSite=${s.sameSite}${s.secure ? "; Secure" : ""}`;
  }

  const presentUser = row => ({
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone || "",
    organisation: row.organisation || "",
    country: row.country || "",
    city: row.city || "",
    deliveryLocation: row.delivery_location || "",
    avatar: row.avatar || "",
    hasPassword: Boolean(row.password_hash),
    createdAt: row.created_at instanceof Date
      ? row.created_at.toISOString()
      : String(row.created_at).replace(" ", "T") + "Z"
  });

  let avatarColumn = null;
  let avatarCheck = null;

  const missingColumn = error => error && (
    error.code === "ER_BAD_FIELD_ERROR" ||
    error.errno === 1054 ||
    /no such column|unknown column/i.test(String(error.message))
  );

  function avatarReady() {
    if (avatarColumn !== null) {
      return Promise.resolve(avatarColumn);
    }
    if (!avatarCheck) {
      avatarCheck = (async () => {
        try {
          await db.query("SELECT avatar FROM users LIMIT 1");
          avatarColumn = true;
        } catch (error) {
          if (!missingColumn(error)) return false;
          try {
            await db.execute("ALTER TABLE users ADD COLUMN avatar MEDIUMTEXT NULL");
            avatarColumn = true;
            console.log("[db] Added the users.avatar column for profile pictures.");
          } catch (alterError) {
            avatarColumn = false;
            console.error("[db] users.avatar is missing and could not be added. Run: npm run db:migrate");
          }
        }
        return avatarColumn;
      })().finally(() => {
        avatarCheck = null;
      });
    }
    return avatarCheck;
  }

  const needAvatarColumn = async () => {
    if (!(await avatarReady())) {
      throw new HttpError(503, "Profile pictures are not available just yet. Please try again later.");
    }
  };

  async function sessionUser(req) {
    const token = cookies(req)[config.session.cookieName];
    if (!token) return null;
    const withAvatar = await avatarReady();
    const rows = await db.query(
      `SELECT u.id, u.email, u.name, u.phone, u.organisation, u.country, u.city, u.delivery_location, u.password_hash, u.email_verified, u.created_at, u.updated_at, ${withAvatar ? "(u.avatar IS NOT NULL)" : "0"} AS has_avatar FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?`,
      [sha256(token), sqlDate()]
    );
    return rows[0] || null;
  }

  // Admin access needs three things: a signed-in account whose email is in ADMIN_EMAILS, the secret ADMIN_KEY sent with the request,
  // and an unlimited-looking but still rate-limited number of tries. Anyone else is told "Not found", as if the page did not exist.
  const adminKeyHash = config.admin.key ? sha256("admin:" + config.admin.key) : "";
  const adminBlocked = new Map();
  async function requireAdmin(req) {
    const address = clientIp(req);
    // After ten wrong keys an address is shut out for a quarter of an hour, even if its next guess happens to be right.
    if ((adminBlocked.get(address) || 0) > Date.now()) throw new HttpError(429, "Too many attempts. Please wait a little and try again.");
    limit(req, "admin", 120, QUARTER_HOUR);
    const sentKey = String(req.headers["x-admin-key"] || "");
    const deny = () => {
      if (sentKey) {
        if (!allow(`admin-fail:${address}`, 10, QUARTER_HOUR)) {
          if (adminBlocked.size > 1000) for (const [name, until] of adminBlocked) if (until < Date.now()) adminBlocked.delete(name);
          adminBlocked.set(address, Date.now() + QUARTER_HOUR);
          ops.limited("admin-key");
          throw new HttpError(429, "Too many attempts. Please wait a little and try again.");
        }
        ops.eventOnce("admin_denied", 30000, "warn", "security", "A request to open the admin area was refused");
        ops.watch("admin_denied", { limit: 5, windowMs: 15 * 60000, severity: "warning", category: "security", service: "admin", message: "Repeated refused attempts to open the admin area." });
      }
      throw new HttpError(404, "Not found.");
    };
    if (!config.admin.emails.length || config.admin.key.length < 20) deny();
    const user = await sessionUser(req);
    if (!user || !config.admin.emails.includes(String(user.email).toLowerCase())) deny();
    const sent = Buffer.from(sha256("admin:" + sentKey));
    const expected = Buffer.from(adminKeyHash);
    if (sent.length !== expected.length || !crypto.timingSafeEqual(sent, expected)) deny();
    ops.event("info", "admin", "Admin request", { route: req.method + " " + String(req.url || "").split("?")[0] });
    return user;
  }

  // CSRF protection: every request that changes data for a signed-in person must carry a token that only this browser session can know.
  // The token is worked out from the secret session cookie, so a page on another website cannot guess it.
  const csrfOf = token => sha256("csrf:" + token);
  const csrfTokenFor = req => {
    const token = cookies(req)[config.session.cookieName];
    return token ? csrfOf(token) : "";
  };
  function checkCsrf(req) {
    if (req.method === "GET" || req.method === "HEAD") return;
    const expected = Buffer.from(csrfTokenFor(req));
    const sent = Buffer.from(String(req.headers["x-csrf-token"] || ""));
    if (!expected.length || sent.length !== expected.length || !crypto.timingSafeEqual(sent, expected)) {
      throw new HttpError(403, "Your session check failed. Please refresh the page and try again.");
    }
  }

  const requireUser = async req => {
    const user = await sessionUser(req);
    if (!user) {
      throw new HttpError(401, "Please log in.");
    }
    checkCsrf(req);
    return user;
  };

  let lastSessionSweep = 0;

  async function startSession(userId) {
    const token = newToken();
    const now = new Date();
    const expires = new Date(now.getTime() + config.session.days * 24 * HOUR);
    if (now.getTime() - lastSessionSweep > 60 * 1000) {
      lastSessionSweep = now.getTime();
      await db.execute("DELETE FROM sessions WHERE expires_at < ?", [sqlDate(now)]);
    }
    await db.execute(
      "INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      [sha256(token), userId, sqlDate(now), sqlDate(expires)]
    );
    return {cookie: cookieHeader(token, config.session.days * 24 * 60 * 60), csrfToken: csrfOf(token)};
  }

  const clearCookie = () => cookieHeader("", 0);

  function makeReference(prefix) {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    return `${prefix}-${day}-${crypto.randomBytes(3).toString("hex").slice(0, 4).toUpperCase()}`;
  }

  async function saveRecord(table, prefix, user, value) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const ref = makeReference(prefix);
      const createdAt = new Date();
      const payload = {
        id: ref,
        createdAt: createdAt.toISOString(),
        userId: user ? user.id : null,
        ...value,
        status: "received",
        delivered: true,
        deliveryError: false
      };
      try {
        await db.execute(
          `INSERT INTO ${table} (id, reference, user_id, contact_email, status, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            crypto.randomUUID(),
            ref,
            user ? user.id : null,
            value.contact.email,
            "received",
            JSON.stringify(payload),
            sqlDate(createdAt)
          ]
        );
        return ref;
      } catch (error) {
        if (!isDuplicate(error)) throw error;
      }
    }
    throw new HttpError(500, "The request could not be saved. Please try again.");
  }

  function notifyStaff(kind, ref, value, user) {
    const to = config.mail && config.mail.notifyTo;
    if (!to) return;
    const c = value.contact;
    const lines = [
      `A new ${kind === "quote" ? "quote request" : "enquiry"} was received on the SURGICISS website.`,
      "",
      `Reference: ${ref}`,
      `Received: ${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC`,
      `Account: ${user ? user.email : "not signed in"}`,
      "",
      "Contact",
      `Name: ${c.name}`,
      `Email: ${c.email}`,
      `Phone number: ${c.phone || "not given"}`,
      `Organisation: ${c.organisation}`,
      `Country: ${c.country}${c.city ? ", " + c.city : ""}`,
      `Preferred contact: ${c.preferredContact}`
    ];
    if (kind === "quote") {
      lines.push(`Delivery location: ${c.deliveryLocation}`, "", "Items");
      for (const line of value.lines) lines.push(`- ${line.name} x ${line.quantity}${line.note ? " (" + line.note + ")" : ""}`);
      lines.push("", "Requirements", value.requirements || "none given");
    } else {
      lines.push("", `Relates to: ${value.interest}`, `Subject: ${value.subject || "none"}`, "", "Message", value.message);
    }
    lines.push("", "Reply to this email to answer the customer directly.");
    queue.add(`notify ${ref}`, () => mailer.send({to, subject: `New ${kind === "quote" ? "quote request" : "enquiry"} ${ref}`, text: lines.join("\n"), replyTo: c.email}));
  }

  const siteBase = () => config.siteUrl || config.allowedOrigins[0] || "";
  const siteRedirect = path => `${siteBase()}${path}`;

  const OAUTH_COOKIE = "surgiciss_oauth";

  const oauthCookie = (value, maxAge) =>
    `${OAUTH_COOKIE}=${encodeURIComponent(value)}; Path=/api/auth/oauth; HttpOnly; Max-Age=${maxAge}; SameSite=Lax${config.session.secure ? "; Secure" : ""}`;

  async function oauthStart(req, url, name) {
    limit(req, "oauth", 30, QUARTER_HOUR);
    const settings = providerSettings(config, name);
    if (!settings) {
      return {
        redirect: siteRedirect("/login?error=oauth_unavailable"),
        cookies: []
      };
    }
    const state = newToken();
    const {verifier, challenge} = newPkce();
    const now = new Date();
    await db.execute("DELETE FROM oauth_states WHERE expires_at < ?", [sqlDate(now)]);
    await db.execute(
      "INSERT INTO oauth_states (id, provider, verifier, next_path, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      [
        sha256(state),
        name,
        verifier,
        safeNextPath(url.searchParams.get("next")),
        sqlDate(now),
        sqlDate(new Date(now.getTime() + 10 * 60 * 1000))
      ]
    );
    return {
      redirect: authorizeUrl(settings, config, {state, challenge}),
      cookies: [oauthCookie(state, 600)]
    };
  }

  async function userForOauth(name, profile, email) {
    const linked = (
      await db.query(
        "SELECT user_id FROM oauth_identities WHERE provider = ? AND provider_user_id = ?",
        [name, profile.id]
      )
    )[0];
    if (linked) return linked.user_id;
    const now = sqlDate();
    let user = (
      await db.query("SELECT * FROM users WHERE email = ?", [email])
    )[0];
    if (user && !user.email_verified) {
      await db.execute(
        "UPDATE users SET password_hash = NULL, email_verified = 1, updated_at = ? WHERE id = ?",
        [now, user.id]
      );
      await db.execute("DELETE FROM sessions WHERE user_id = ?", [user.id]);
    }
    if (!user) {
      const id = crypto.randomUUID();
      try {
        await db.execute(
          "INSERT INTO users (id, email, name, phone, organisation, country, city, delivery_location, password_hash, email_verified, created_at, updated_at) VALUES (?, ?, ?, '', '', '', '', '', NULL, 1, ?, ?)",
          [id, email, text(profile.name, 255) || email.split("@")[0], now, now]
        );
        user = {id};
      } catch (error) {
        if (!isDuplicate(error)) throw error;
        user = (
          await db.query("SELECT * FROM users WHERE email = ?", [email])
        )[0];
      }
    }
    try {
      await db.execute(
        "INSERT INTO oauth_identities (provider, provider_user_id, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)",
        [name, profile.id, user.id, email, now]
      );
    } catch (error) {
      if (!isDuplicate(error)) throw error;
    }
    return user.id;
  }

  async function oauthCallback(req, url, name) {
    limit(req, "oauth", 30, QUARTER_HOUR);
    const clear = oauthCookie("", 0);
    const fail = code => ({
      redirect: siteRedirect(`/login?error=${code}`),
      cookies: [clear]
    });
    const settings = providerSettings(config, name);
    if (!settings) return fail("oauth_unavailable");
    if (url.searchParams.get("error")) return fail("oauth_denied");
    const state = url.searchParams.get("state") || "";
    const code = url.searchParams.get("code") || "";
    if (!state || !code || cookies(req)[OAUTH_COOKIE] !== state) {
      return fail("oauth_failed");
    }
    const row = (
      await db.query(
        "SELECT * FROM oauth_states WHERE id = ? AND provider = ? AND expires_at > ?",
        [sha256(state), name, sqlDate()]
      )
    )[0];
    await db.execute("DELETE FROM oauth_states WHERE id = ?", [sha256(state)]);
    if (!row) return fail("oauth_failed");
    let profile;
    try {
      profile = await fetchProfile(fetchImpl, settings, config, {
        code,
        verifier: row.verifier
      });
    } catch (error) {
      console.error(`[oauth] ${name} sign-in failed:`, error?.message, error?.stack);
      return fail("oauth_failed");
    }
    const email = normaliseEmail(profile.email);
    if (!profile.id) return fail("oauth_failed");
    if (!isEmail(email)) return fail("oauth_no_email");
    if (!profile.emailVerified) return fail("oauth_unverified");
    const userId = await userForOauth(name, profile, email);
    return {
      redirect: siteRedirect(row.next_path),
      cookies: [clear, (await startSession(userId)).cookie]
    };
  }

  const routes = {
    "GET /api/auth/oauth/providers": async () => ({
      body: { providers: enabledProviders(config) }
    }),
    "GET /api/status": async () => ({ body: await ops.status() }),
    "GET /api/admin/overview": async req => {
      await requireAdmin(req);
      return { body: { status: await ops.status(), ...(await ops.overview()), ai: { integrations: [], note: "This website has no AI service connected, so nothing is being spent." } } };
    },
    "POST /api/admin/backup": async req => {
      const admin = await requireAdmin(req);
      checkCsrf(req);
      limit(req, "backup", 6, HOUR, admin.id);
      try {
        const made = await backups.create();
        ops.event("info", "admin", "Backup downloaded");
        return { body: { ok: true, filename: made.filename, sha256: made.hash, counts: made.counts, bytes: made.file.length, createdAt: made.createdAt, data: made.file.toString("base64") } };
      } catch (error) {
        if (error.notConfigured) throw new HttpError(503, error.message);
        throw new HttpError(500, "The backup could not be created. See the logs for the reason.");
      }
    },
    "GET /api/admin/backups": async req => {
      await requireAdmin(req);
      return { body: { configured: backups.ready(), staleDays: Math.max(1, Number(config.backup.staleDays) || 7), runs: await backups.history() } };
    },
    "GET /api/admin/deploys": async req => {
      await requireAdmin(req);
      const body = { configured: deploys.ready(), current: deploys.current(), history: await deploys.history(), deploys: [] };
      if (body.configured) {
        try { body.deploys = await deploys.list(); } catch (error) { ops.event("warn", "deploy", "The deploy list could not be loaded", { status: error.status }); body.error = "Render's deploy list could not be loaded."; }
      }
      return { body };
    },
    "POST /api/admin/rollback": async req => {
      const admin = await requireAdmin(req);
      checkCsrf(req);
      limit(req, "rollback", 3, HOUR, admin.id);
      const body = await readBody(req);
      try {
        const started = await deploys.rollback(String(body.deployId || ""), String(body.confirm || ""));
        return { status: 202, body: { ok: true, commit: started.commit, message: "Rollback requested. The site will restart on the older version in a few minutes." } };
      } catch (error) {
        if (error.notConfigured) throw new HttpError(503, error.message);
        if (error.bad) throw new HttpError(400, error.message);
        if (error.upstream) throw new HttpError(502, error.message);
        throw error;
      }
    },
    "GET /api/admin/logs": async req => {
      await requireAdmin(req);
      const query = new URL(req.url || "/", "http://localhost").searchParams;
      const events = await ops.recentEvents({ level: query.get("level") || "", category: query.get("category") || "", q: query.get("q") || "", before: query.get("before") || "", limit: query.get("limit") || 100 });
      return { body: { retentionDays: ops.settings.retentionDays, events } };
    },
    "GET /api/health": async () => {
      // Each call is also recorded as an uptime check, so an outside pinger builds the availability history.
      const database = (await ops.checkDatabase("external")).ok;
      return {
        status: database ? 200 : 503,
        body: {
          ok: database,
          database,
          mail: {
            notifications: Boolean(mailer && mailer.configured),
            provider: config.mail.brevoKey ? "brevo" : config.mail.resendKey ? "resend" : "none"
          }
        }
      };
    },
    "GET /api/auth/me": async req => {
      const user = await sessionUser(req);
      if (user && user.has_avatar) {
        const picture = (await db.query("SELECT avatar FROM users WHERE id = ?", [user.id]))[0];
        user.avatar = picture ? picture.avatar : "";
      }
      return { body: { user: user ? presentUser(user) : null, csrfToken: user ? csrfTokenFor(req) : "" } };
    },
    "POST /api/auth/signup": async req => {
      limit(req, "signup", 20, HOUR);
      const input = cleanSignup(await readBody(req));
      if (input.error) throw new HttpError(400, input.error);
      const user = input.value;
      const id = crypto.randomUUID();
      const now = sqlDate();
      try {
        await db.execute(
          "INSERT INTO users (id, email, name, phone, organisation, country, city, delivery_location, password_hash, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
          [id, user.email, user.name, user.phone, user.organisation, user.country, user.city, user.deliveryLocation, await hashPassword(user.password), now, now]
        );
      } catch (error) {
        if (isDuplicate(error)) throw new HttpError(409, "An account with that email already exists. Try logging in.");
        console.error("[signup INSERT failed]", error?.message, error?.code);
        throw new HttpError(500, "Your account could not be created right now. Please try again in a little while.");
      }
      const session = await startSession(id);
      const row = (await db.query("SELECT * FROM users WHERE id = ?", [id]))[0];
      ops.note("signup");
      ops.event("info", "auth", "Account created");
      return { status: 201, cookie: session.cookie, body: { user: presentUser(row), csrfToken: session.csrfToken } };
    },
    "POST /api/auth/login": async req => {
      const body = await readBody(req);
      const email = normaliseEmail(body.email);
      limit(req, "login", 60, QUARTER_HOUR);
      limitEmail("login-email", 5, QUARTER_HOUR, email);
      const row = (await db.query("SELECT * FROM users WHERE email = ?", [email]))[0];
      const ok = await verifyPassword(String(body.password || "").slice(0, 128), row && row.password_hash ? row.password_hash : DUMMY_HASH);
      if (!row || !row.password_hash || !ok) {
        ops.note("login_failed");
        ops.eventOnce("login_failed", 15000, "warn", "auth", "Sign-in failed");
        throw new HttpError(401, "That email and password do not match an account.");
      }
      ops.event("info", "auth", "Signed in");
      const session = await startSession(row.id);
      return { cookie: session.cookie, body: { user: presentUser(row), csrfToken: session.csrfToken } };
    },
    "POST /api/auth/logout": async req => {
      const token = cookies(req)[config.session.cookieName];
      if (token) await db.execute("DELETE FROM sessions WHERE id = ?", [sha256(token)]);
      return { cookie: clearCookie(), body: { ok: true } };
    },
    "PATCH /api/auth/profile": async req => {
      const user = await requireUser(req);
      const profile = cleanProfile(await readBody(req));
      if (profile.name.length < 2) throw new HttpError(400, "Please keep a name on the account.");
      await db.execute(
        "UPDATE users SET name = ?, phone = ?, organisation = ?, country = ?, city = ?, delivery_location = ?, updated_at = ? WHERE id = ?",
        [profile.name, profile.phone, profile.organisation, profile.country, profile.city, profile.deliveryLocation, sqlDate(), user.id]
      );
      const row = (await db.query("SELECT * FROM users WHERE id = ?", [user.id]))[0];
      return { body: { user: presentUser(row) } };
    },
    "POST /api/auth/password": async req => {
      const user = await requireUser(req);
      limit(req, "password", 10, QUARTER_HOUR, user.id);
      const body = await readBody(req);
      if (!user.password_hash) throw new HttpError(400, "Your account signs in with Google or Facebook and has no password. Use Forgot password if you would like to add one.");
      if (!(await verifyPassword(String(body.currentPassword || "").slice(0, 128), user.password_hash))) throw new HttpError(400, "The current password is not correct.");
      const problem = checkPassword(body.nextPassword, body.confirm);
      if (problem) throw new HttpError(400, problem.replace("The two passwords", "The new passwords"));
      await db.execute("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", [await hashPassword(body.nextPassword), sqlDate(), user.id]);
      const token = cookies(req)[config.session.cookieName];
      await db.execute("DELETE FROM sessions WHERE user_id = ? AND id <> ?", [user.id, sha256(token)]);
      ops.event("info", "auth", "Password changed");
      return { body: { ok: true } };
    },
    "POST /api/auth/avatar": async req => {
      const user = await requireUser(req);
      await needAvatarColumn();
      limit(req, "avatar", 20, HOUR, user.id);
      const image = String((await readBody(req)).image || "");
      const match = image.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
      if (!match || image.length > MAX_AVATAR) throw new HttpError(400, "Please choose a JPEG, PNG or WebP picture. It is resized to fit before it is sent.");
      const head = Buffer.from(match[2].slice(0, 24), "base64");
      const real = (match[1] === "jpeg" && head[0] === 0xff && head[1] === 0xd8) || (match[1] === "png" && head.slice(1, 4).toString() === "PNG") || (match[1] === "webp" && head.slice(0, 4).toString() === "RIFF");
      if (!real) throw new HttpError(400, "That file does not look like a picture. Please choose another.");
      await db.execute("UPDATE users SET avatar = ?, updated_at = ? WHERE id = ?", [image, sqlDate(), user.id]);
      const row = (await db.query("SELECT * FROM users WHERE id = ?", [user.id]))[0];
      return { body: { user: presentUser(row) } };
    },
    "POST /api/auth/avatar/remove": async req => {
      const user = await requireUser(req);
      await needAvatarColumn();
      await db.execute("UPDATE users SET avatar = NULL, updated_at = ? WHERE id = ?", [sqlDate(), user.id]);
      const row = (await db.query("SELECT * FROM users WHERE id = ?", [user.id]))[0];
      return { body: { user: presentUser(row) } };
    },
    "POST /api/auth/delete": async req => {
      const user = await requireUser(req);
      limit(req, "delete", 5, QUARTER_HOUR, user.id);
      const body = await readBody(req);
      if (user.password_hash) {
        if (!(await verifyPassword(String(body.password || "").slice(0, 128), user.password_hash))) throw new HttpError(400, "The password is not correct, so the account was left as it is.");
      } else if (body.confirmText !== "DELETE") throw new HttpError(400, "Type DELETE to confirm that you want the account removed.");
      await db.execute("DELETE FROM newsletter_subscribers WHERE email = ?", [normaliseEmail(user.email)]);
      await db.execute("DELETE FROM users WHERE id = ?", [user.id]);
      ops.event("info", "auth", "Account deleted");
      return { cookie: clearCookie(), body: { ok: true } };
    },
    "POST /api/auth/forgot": async req => {
      limit(req, "forgot", 5, HOUR);
      const email = normaliseEmail((await readBody(req)).email);
      limitEmail("forgot-email", 3, HOUR, email);
      limitEmail("forgot-day", 6, 24 * HOUR, email);
      ops.note("password_reset");
      ops.eventOnce("password_reset", 10000, "info", "auth", "Password reset requested");
      if (isEmail(email)) {
        const row = (await db.query("SELECT id FROM users WHERE email = ?", [email]))[0];
        if (row) {
          const token = newToken();
          const now = new Date();
          await db.execute("DELETE FROM password_resets WHERE user_id = ? OR expires_at < ?", [row.id, sqlDate(now)]);
          await db.execute("INSERT INTO password_resets (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [sha256(token), row.id, sqlDate(now), sqlDate(new Date(now.getTime() + RESET_MINUTES * 60 * 1000))]);
          const base = config.siteUrl || config.allowedOrigins[0] || "";
          queue.add("password reset", () => mailer.send({ to: email, subject: "Reset your SURGICISS password", text: `Use this link within 30 minutes to choose a new password:\n\n${base}/reset-password?token=${token}\n\nIf you did not ask for this, you can ignore this message.` }));
        }
      }
      return { body: { ok: true } };
    },
    "POST /api/auth/reset": async req => {
      limit(req, "reset", 10, HOUR);
      const body = await readBody(req);
      const problem = checkPassword(body.password, body.confirm);
      if (problem) throw new HttpError(400, problem);
      const invalid = new HttpError(400, "This reset link is not valid or has expired. Please request a new one.");
      const row = (await db.query("SELECT * FROM password_resets WHERE id = ? AND used_at IS NULL AND expires_at > ?", [sha256(String(body.token || "")), sqlDate()]))[0];
      if (!row) throw invalid;
      await db.execute("UPDATE users SET password_hash = ?, email_verified = 1, updated_at = ? WHERE id = ?", [await hashPassword(body.password), sqlDate(), row.user_id]);
      await db.execute("UPDATE password_resets SET used_at = ? WHERE id = ?", [sqlDate(), row.id]);
      await db.execute("DELETE FROM sessions WHERE user_id = ?", [row.user_id]);
      return { body: { ok: true } };
    },
    "POST /api/submissions": async req => {
      limit(req, "submit", 40, HOUR);
      const body = await readBody(req);
      const user = await sessionUser(req);
      if (user) checkCsrf(req);
      if (body.kind === "quote") {
        if (!user) throw new HttpError(401, "Please sign in or create an account before requesting a quote.");
        const input = cleanQuote(body.record);
        if (input.error) throw new HttpError(400, input.error);
        const ref = await saveRecord("quotes", "Q", user, input.value);
        ops.note("quote_submit");
        notifyStaff("quote", ref, input.value, user);
        return { status: 201, body: { ok: true, id: ref } };
      }
      if (body.kind === "enquiry") {
        const input = cleanEnquiry(body.record);
        if (input.error) throw new HttpError(400, input.error);
        const ref = await saveRecord("enquiries", "E", user, input.value);
        ops.note("enquiry_submit");
        notifyStaff("enquiry", ref, input.value, user);
        return { status: 201, body: { ok: true, id: ref } };
      }
      throw new HttpError(400, "Unknown submission type.");
    },
    "GET /api/me/records": async req => {
      const user = await requireUser(req);
      const url = new URL(req.url, "http://localhost");
      const number = (name, fallback, max) => Math.min(max, Math.max(0, Math.floor(Number(url.searchParams.get(name))) || fallback));
      const size = number("limit", 25, 100) || 25;
      const only = url.searchParams.get("only");
      const load = async (table, offset) => {
        const rows = await db.query(`SELECT payload FROM ${table} WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [user.id, size, offset]);
        const total = Number((await db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, [user.id]))[0]?.n || 0);
        return { items: rows.map(row => parseJson(row.payload)), total };
      };
      const body = {};
      if (only !== "enquiries") {
        const quotes = await load("quotes", number("quotesOffset", 0, 100000));
        body.quotes = quotes.items;
        body.quotesTotal = quotes.total;
      }
      if (only !== "quotes") {
        const enquiries = await load("enquiries", number("enquiriesOffset", 0, 100000));
        body.enquiries = enquiries.items;
        body.enquiriesTotal = enquiries.total;
      }
      return { body };
    },
    "POST /api/me/records/delete": async req => {
      const user = await requireUser(req);
      limit(req, "record-delete", 60, HOUR, user.id);
      const body = await readBody(req);
      const table = body.kind === "quote" ? "quotes" : body.kind === "enquiry" ? "enquiries" : null;
      if (!table) throw new HttpError(400, "Unknown record type.");
      const result = await db.execute(`DELETE FROM ${table} WHERE user_id = ? AND reference = ?`, [user.id, String(body.id || "").slice(0, 40)]);
      if (!result.affectedRows) throw new HttpError(404, "That item was not found on your account.");
      return { body: { ok: true } };
    },
    "POST /api/newsletter": async req => {
      limit(req, "newsletter", 10, HOUR);
      const body = await readBody(req);
      const email = normaliseEmail(body.email);
      if (!isEmail(email)) throw new HttpError(400, "Please enter a valid email address.");
      if (body.consent !== true) throw new HttpError(400, "Please tick the box to agree to receive emails from SURGICISS.");
      try {
        await db.execute("INSERT INTO newsletter_subscribers (email, created_at) VALUES (?, ?)", [email, sqlDate()]);
      } catch (error) { if (!isDuplicate(error)) throw error; }
      return { body: { ok: true } };
    }
  };

  routes["POST /api/auth/register"] = routes["POST /api/auth/signup"];

  return async function handle(req, res) {
    const origin = String(req.headers.origin || "").replace(/\/+$/, "");
    const originAllowed = origin && config.allowedOrigins.includes(origin);
    const corsHeaders = originAllowed
      ? {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Credentials": "true",
          "Access-Control-Allow-Headers": "Content-Type, X-Requested-With, X-CSRF-Token, X-Admin-Key",
          "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
          "Access-Control-Max-Age": "600",
          "Vary": "Origin"
        }
      : { "Vary": "Origin" };

    try {
      const url = new URL(req.url || "/", "http://localhost");
      if (req.method === "OPTIONS") {
        if (origin && !originAllowed) throw new HttpError(403, "This website is not allowed to use the API.");
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      const oauth = req.method === "GET" ? url.pathname.match(/^\/api\/auth\/oauth\/(google|facebook)\/(start|callback)$/) : null;
      const route = oauth
        ? (request => (oauth[2] === "start" ? oauthStart(request, url, oauth[1]) : oauthCallback(request, url, oauth[1])))
        : routes[`${req.method} ${url.pathname}`];

      if (!route) throw new HttpError(404, "Not found.");
      if (req.method !== "GET") {
        if (origin && !originAllowed) throw new HttpError(403, "This website is not allowed to use the API.");
        if (req.headers["sec-fetch-site"] === "cross-site" && !originAllowed) throw new HttpError(403, "This website is not allowed to use the API.");
        if (!req.headers["x-requested-with"]) throw new HttpError(403, "Missing request header.");
      }
      const result = await route(req);
      if (result.redirect) return redirect(res, result.redirect, result.cookies || []);
      send(res, result.status || 200, result.body, { ...corsHeaders, ...(result.cookie ? {"Set-Cookie": [result.cookie]} : {}) });
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.closeConnection) res.on("finish", () => req.destroy());
        return send(res, error.status, {error: error.message}, error.closeConnection ? {...corsHeaders, Connection: "close"} : corsHeaders);
      }

      // Details go to the server log only. The visitor gets a plain message with nothing about the inside of the system.
      console.error("[api] An internal API error occurred:", error?.message || String(error), "| route:", req.method, String(req.url || "").split("?")[0], "code:", error?.code);
      if (error?.stack) console.error(error.stack);
      ops.event("error", "api", "Internal API error", {route: req.method + " " + String(req.url || "").split("?")[0], code: error?.code});
      ops.watch("api5xx", {limit: 10, windowMs: 5 * 60000, severity: "critical", category: "api-failures", service: "api", message: "Ten or more API requests failed on our side within five minutes."});

      send(res, 500, { error: "Something went wrong on our side. Please try again in a little while." }, corsHeaders);
    }
  };
}
