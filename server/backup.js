// Encrypted backups of the data that cannot be recreated: accounts, quotes, enquiries and newsletter addresses.
// Sessions, reset links, sign-in handshakes and logs are left out on purpose; they are temporary or not needed to recover.
// A backup is gzip-compressed and then encrypted with AES-256-GCM. The key comes from BACKUP_PASSPHRASE (never stored in the file).
// File layout: "SBK1" + salt(16) + iv(12) + auth tag(16) + encrypted data.
import crypto from "node:crypto";
import zlib from "node:zlib";
import { stamp } from "./ops.js";

// Order matters when restoring: a table must come after the tables it refers to.
export const BACKUP_TABLES = ["users", "oauth_identities", "quotes", "enquiries", "newsletter_subscribers"];
const MAGIC = Buffer.from("SBK1");

const plain = value => (value instanceof Date ? stamp(value) : Buffer.isBuffer(value) ? value.toString("utf8") : value);

export async function collect(db, now = new Date()) {
  const tables = {};
  for (const name of BACKUP_TABLES) {
    const rows = (await db.query(`SELECT * FROM ${name}`)).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, plain(value)])));
    tables[name] = rows;
  }
  const counts = Object.fromEntries(BACKUP_TABLES.map(name => [name, tables[name].length]));
  const body = JSON.stringify(tables);
  return { payload: { format: 1, createdAt: now.toISOString(), counts, checksum: crypto.createHash("sha256").update(body).digest("hex"), tables }, counts };
}

export function seal(payload, passphrase) {
  if (String(passphrase || "").length < 16) throw new Error("BACKUP_PASSPHRASE must be at least 16 characters.");
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(zlib.gzipSync(Buffer.from(JSON.stringify(payload)))), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), data]);
}

// Opens a backup file and checks it is whole: the right passphrase, no changed byte, and the counts and checksum match.
export function open(buffer, passphrase) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 48 || !buffer.subarray(0, 4).equals(MAGIC)) throw new Error("This is not a SURGICISS backup file.");
  const salt = buffer.subarray(4, 20), iv = buffer.subarray(20, 32), tag = buffer.subarray(32, 48);
  let payload;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", crypto.scryptSync(String(passphrase || ""), salt, 32), iv);
    decipher.setAuthTag(tag);
    payload = JSON.parse(zlib.gunzipSync(Buffer.concat([decipher.update(buffer.subarray(48)), decipher.final()])).toString("utf8"));
  } catch {
    throw new Error("The backup could not be opened. The passphrase is wrong or the file is damaged.");
  }
  if (payload.format !== 1 || !payload.tables) throw new Error("This backup has an unknown format.");
  if (crypto.createHash("sha256").update(JSON.stringify(payload.tables)).digest("hex") !== payload.checksum) throw new Error("The backup content does not match its checksum.");
  for (const name of BACKUP_TABLES) {
    if (!Array.isArray(payload.tables[name]) || payload.tables[name].length !== payload.counts[name]) throw new Error(`The backup is incomplete: table ${name} does not match its count.`);
  }
  return payload;
}

// Puts a backup into an EMPTY database. It never deletes or overwrites anything: if any of the tables already holds rows it stops.
export async function restoreInto(db, payload) {
  for (const name of BACKUP_TABLES) {
    const existing = Number((await db.query(`SELECT COUNT(*) AS n FROM ${name}`))[0]?.n || 0);
    if (existing > 0) throw new Error(`Table ${name} already has data. Restore only into a new, empty database.`);
  }
  const restored = {};
  for (const name of BACKUP_TABLES) {
    for (const row of payload.tables[name]) {
      const columns = Object.keys(row);
      await db.execute(`INSERT INTO ${name} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, columns.map(column => row[column]));
    }
    restored[name] = payload.tables[name].length;
  }
  return restored;
}

export function createBackups({ db, config, ops }) {
  const passphrase = config.backup?.passphrase || "";
  const ready = () => passphrase.length >= 16;

  async function save(kind, ok, bytes, hash, counts, note) {
    try {
      await db.execute("INSERT INTO backup_runs (id, created_at, kind, ok, bytes, sha256, tables_json, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [crypto.randomUUID(), stamp(new Date()), kind, ok ? 1 : 0, bytes, hash, JSON.stringify(counts || {}), String(note || "").slice(0, 300)]);
    } catch { /* the history table may be missing; the log line below still records it */ }
  }

  // Makes a backup, then proves it: the file is opened again from scratch and its contents compared before it counts as successful.
  async function create() {
    if (!ready()) throw Object.assign(new Error("Backups are not set up. BACKUP_PASSPHRASE is missing or too short."), { notConfigured: true });
    try {
      const { payload, counts } = await collect(db);
      const file = seal(payload, passphrase);
      const check = open(file, passphrase);
      for (const name of BACKUP_TABLES) if (check.tables[name].length !== counts[name]) throw new Error("The verification read did not match.");
      const hash = crypto.createHash("sha256").update(file).digest("hex");
      await save("download", true, file.length, hash, counts, "Created and verified");
      ops.event("info", "backup", "Backup created and verified", { bytes: file.length, counts });
      return { file, hash, counts, createdAt: payload.createdAt, filename: `surgiciss-backup-${stamp(new Date(payload.createdAt)).replace(/[: ]/g, "").replace(/^(\d{4})-(\d\d)-(\d\d)/, "$1$2$3-")}.sbk` };
    } catch (error) {
      await save("download", false, 0, "", {}, error.message);
      ops.event("error", "backup", "Backup failed", { message: error.message });
      ops.alert({ severity: "critical", category: "backup", service: "backup", message: "A backup could not be created or did not pass its check.", key: "backup-failed" });
      throw error;
    }
  }

  async function history() {
    try {
      return (await db.query("SELECT created_at, kind, ok, bytes, sha256, tables_json, note FROM backup_runs ORDER BY created_at DESC LIMIT 20")).map(row => ({
        createdAt: new Date(String(row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at).replace(" ", "T").replace(/Z?$/, "Z")).toISOString(),
        kind: row.kind, ok: Number(row.ok) === 1, bytes: Number(row.bytes), sha256: row.sha256, counts: (() => { try { return JSON.parse(row.tables_json); } catch { return {}; } })(), note: row.note
      }));
    } catch { return []; }
  }

  // Run daily: a warning when no verified backup exists or the newest one is older than the limit.
  async function checkFreshness() {
    const days = Math.max(1, Number(config.backup?.staleDays) || 7);
    const runs = (await history()).filter(run => run.ok);
    const newest = runs[0] ? Date.parse(runs[0].createdAt) : 0;
    if (!newest || Date.now() - newest > days * 86400000) {
      ops.event("warn", "backup", runs.length ? `The newest verified backup is older than ${days} days` : "No verified backup has been made yet");
      const next = ready() ? "Open the admin page and create one." : "Set BACKUP_PASSPHRASE on the host first, then open the admin page and create one.";
      ops.alert({ severity: "warning", category: "backup", service: "backup", message: runs.length ? `The newest verified backup is more than ${days} days old. ${next}` : `No verified backup exists yet. ${next}`, key: "backup-stale" });
      return false;
    }
    return true;
  }

  return { ready, create, history, checkFreshness };
}
