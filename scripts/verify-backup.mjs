// Opens a backup file on your own computer and checks it is whole. It does not touch any database.
// Usage:  BACKUP_PASSPHRASE='your passphrase' node scripts/verify-backup.mjs path/to/surgiciss-backup-XXXX.sbk
import { readFileSync } from "node:fs";
import { open, BACKUP_TABLES } from "../server/backup.js";

const file = process.argv[2];
if (!file) { console.error("Give the path of the backup file."); process.exit(2); }
try {
  const payload = open(readFileSync(file), process.env.BACKUP_PASSPHRASE || "");
  console.log(`OK: backup made ${payload.createdAt}`);
  for (const name of BACKUP_TABLES) console.log(`  ${name}: ${payload.counts[name]} row(s)`);
} catch (error) {
  console.error("NOT OK: " + error.message);
  process.exit(1);
}
