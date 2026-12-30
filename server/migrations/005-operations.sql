-- Operations records: structured log lines (kept 30 days), uptime checks, incidents and server start/stop history.
CREATE TABLE IF NOT EXISTS app_events (
  id CHAR(36) NOT NULL,
  created_at DATETIME NOT NULL,
  level VARCHAR(10) NOT NULL,
  category VARCHAR(40) NOT NULL,
  message VARCHAR(500) NOT NULL,
  meta TEXT NULL,
  PRIMARY KEY (id),
  KEY idx_events_created (created_at),
  KEY idx_events_category (category, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS monitor_checks (
  id CHAR(36) NOT NULL,
  checked_at DATETIME NOT NULL,
  source VARCHAR(20) NOT NULL,
  ok TINYINT(1) NOT NULL,
  ms INT NOT NULL,
  PRIMARY KEY (id),
  KEY idx_checks_time (checked_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS incidents (
  id CHAR(36) NOT NULL,
  started_at DATETIME NOT NULL,
  resolved_at DATETIME NULL,
  component VARCHAR(40) NOT NULL,
  severity VARCHAR(10) NOT NULL,
  title VARCHAR(160) NOT NULL,
  resolution VARCHAR(300) NULL,
  PRIMARY KEY (id),
  KEY idx_incidents_started (started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS server_runs (
  id CHAR(36) NOT NULL,
  started_at DATETIME NOT NULL,
  last_seen_at DATETIME NOT NULL,
  ended_at DATETIME NULL,
  end_reason VARCHAR(20) NULL,
  PRIMARY KEY (id),
  KEY idx_runs_started (started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
