# Operations guide: monitoring, alerts, backups, logs and rollback

This describes what the website does for itself and what you must set up outside it.

## What is built in

| Feature | Where | Needs from you |
|---|---|---|
| Uptime history and public status page | `/status`, `GET /api/status`, `GET /api/health` | An outside pinger (below) |
| Alerts for downtime, database failure, repeated API errors, crashes, backups, rollbacks, unusual usage | `server/ops.js` | `ADMIN_EMAILS` and a working email service. Optional `ALERT_WEBHOOK_URL` for a push app |
| Logs kept 30 days, searchable | `/admin`, table `app_events`, purged every 6 hours | `ADMIN_EMAILS`, `ADMIN_KEY` |
| Rate limits | `server/app.js`, `server/shield.js` | Nothing |
| Unusual-usage detection | `server/ops.js` (`evaluate`) | Nothing |
| Encrypted backups | `/admin` > Backups, `server/backup.js` | `BACKUP_PASSPHRASE` |
| Rollback | `/admin` > Versions and rollback, `server/deploys.js` | `RENDER_API_KEY`, `RENDER_SERVICE_ID` |
| Restart after a crash | The server exits on a fatal error and Render starts a new process; each start and crash is recorded | Nothing |

AI spending caps: the website has no AI service connected, so there is nothing to cap. Add this only if an AI feature is added later.

## Settings to add on Render (Environment)

| Name | Purpose | Example format |
|---|---|---|
| `ADMIN_EMAILS` | Accounts allowed on the admin page; also where alerts are emailed | `you@example.com` |
| `ADMIN_KEY` | Second secret typed on the admin page (20+ random characters) | `<random 24+ characters>` |
| `BACKUP_PASSPHRASE` | Encrypts backups (16+ characters). Keep a copy away from Render | `<long random phrase>` |
| `BACKUP_STALE_DAYS` | Warn when no verified backup is newer than this (default 7) | `7` |
| `RENDER_API_KEY` | Lets the rollback button talk to Render | `rnd_...` |
| `RENDER_SERVICE_ID` | The service to roll back | `srv-...` |
| `ALERT_WEBHOOK_URL` | Optional push alert (ntfy-style address, keep secret) | `https://ntfy.sh/<private-topic>` |
| `LOG_RETENTION_DAYS` | Log retention; never less than 30 | `30` |
| `MONITOR_GAP_MINUTES` | A silence longer than this counts as an outage when a pinger is active | `15` |

## Outside pinger (needed for real downtime detection)

A site cannot report that it is down, and on Render's free plan it also sleeps when idle. Create a free account at an uptime service (for example UptimeRobot), add an HTTP check for `https://<your-site>/api/health` every 5 minutes, and add your email (and phone app) as its alert contact. This both keeps the free instance awake and records the history the status page shows. The service's own alerts tell you when the site is down; this website's alerts cover what it can see itself.

## Database changes

Migrations `005` to `007` only add tables (`app_events`, `monitor_checks`, `incidents`, `server_runs`, `backup_runs`, `rollback_log`). Nothing is changed or deleted in existing tables. They run automatically at start-up.

## Backups

1. Open `/admin`, enter the key, press **Create encrypted backup**. The file downloads to your device and is not kept on the server. It is opened again and compared before it counts as successful.
2. Check a file at any time on your computer: `BACKUP_PASSPHRASE='...' node scripts/verify-backup.mjs file.sbk`.
3. Restore (into a NEW, EMPTY database only; the script refuses a database that already has data and never deletes anything): run the migrations against the new database, then `BACKUP_PASSPHRASE='...' node --env-file=.env scripts/restore-backup.mjs file.sbk --into-empty-database`.

Make a backup before merging any change that adds a migration.

## Rollback

`/admin` > Versions and rollback lists recent Render deploys. Pick one marked Roll back, type `ROLLBACK`, confirm. Render starts a new deploy from that older build. A rollback changes code only; it does not reverse database migrations (older code works with the newer database because migrations only add). Render notes that its own dashboard rollback turns automatic deploys off, so check the service's Settings afterwards and switch them back on once the problem is fixed. Free web service build artifacts expire after 7 days, so older deploys may not be available.

## What has and has not been verified

Verified by automated tests against an in-memory SQLite database and a mocked Render and email service: log redaction, 30-day purge, outage and recovery detection, crash records, alert cool-downs, status page data, admin access rules, key-guess lockout, backup round trip (encrypt, open, restore into an empty database, tamper and wrong-passphrase refusal), rollback rules.

Not verified, because it needs the live services: delivery of alerts to your phone, behaviour against the real MySQL database, Render's real deploy list and rollback response, and the outside pinger.
