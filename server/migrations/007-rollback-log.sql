-- A record of each rollback requested from the admin page and what became of it.
CREATE TABLE IF NOT EXISTS rollback_log (
  id CHAR(36) NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  target_deploy VARCHAR(60) NOT NULL,
  target_commit VARCHAR(12) NOT NULL DEFAULT '',
  status VARCHAR(20) NOT NULL,
  detail VARCHAR(300) NULL,
  PRIMARY KEY (id),
  KEY idx_rollback_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
