-- A record of each backup attempt (the backup files themselves are never stored on the server).
CREATE TABLE IF NOT EXISTS backup_runs (
  id CHAR(36) NOT NULL,
  created_at DATETIME NOT NULL,
  kind VARCHAR(20) NOT NULL,
  ok TINYINT(1) NOT NULL,
  bytes INT NOT NULL,
  sha256 VARCHAR(64) NOT NULL,
  tables_json TEXT NULL,
  note VARCHAR(300) NULL,
  PRIMARY KEY (id),
  KEY idx_backup_runs_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
