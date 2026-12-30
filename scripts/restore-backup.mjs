// Restores a backup file into a NEW, EMPTY database. It only adds rows; it never deletes or overwrites anything, and it
// stops with a message if any target table already holds data. Restoring over a live database is deliberately not possible.
// Usage:
//   1. Create a new empty database and run its migrations:  npm run db:migrate:dev   (with the .env pointing at the NEW database)
//   2. BACKUP_PASSPHRASE='your passphrase' node --env-file=.env scripts/restore-backup.mjs path/to/file.sbk --into-empty-database
import { readFileSync } from "node:fs";
import { open, restoreInto } from "../server/backup.js";
import { createDatabase } from "../server/db.js";
import { loadConfig } from "../server/config.js";

const [file, flag] = process.argv.slice(2);
if (!file || flag !== "--into-empty-database") {
  console.error("Usage: node --env-file=.env scripts/restore-backup.mjs <file.sbk> --into-empty-database");
  process.exit(2);
}
const config = loadConfig(process.env);
try {
  const payload = open(readFileSync(file), process.env.BACKUP_PASSPHRASE || "");
  console.log(`Backup made ${payload.createdAt}. Restoring into database "${config.database.database}" on ${config.database.host}...`);
  const db = createDatabase(config.database);
  const restored = await restoreInto(db, payload);
  for (const [name, count] of Object.entries(restored)) console.log(`  ${name}: ${count} row(s) restored`);
  await db.close();
  console.log("Done. Check the counts above against the backup, then point the website at this database.");
} catch (error) {
  console.error("Restore stopped: " + error.message);
  process.exit(1);
}
