-- 0004 — jobs, leases, inventory, reconciliation (design doc §2.4).

CREATE TABLE IF NOT EXISTS digest_jobs (
  id TEXT PRIMARY KEY,
  window_id TEXT REFERENCES digest_windows(id),
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempt INTEGER NOT NULL DEFAULT 1,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_retry_at TEXT,
  error_code TEXT,
  error_detail TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON digest_jobs(status, created_at);

CREATE TABLE IF NOT EXISTS digest_chunks (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES digest_jobs(id),
  position INTEGER NOT NULL DEFAULT 0,
  range_start TEXT,
  range_end TEXT,
  message_ids_hash TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  input_count INTEGER NOT NULL DEFAULT 0,
  output_section_ids TEXT
);

CREATE TABLE IF NOT EXISTS job_message_ledger (
  job_id TEXT NOT NULL REFERENCES digest_jobs(id),
  message_id TEXT NOT NULL REFERENCES messages(id),
  content_hash TEXT,
  processed_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (job_id, message_id)
);

CREATE TABLE IF NOT EXISTS worker_leases (
  scope TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL,
  acquired_at TEXT DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  heartbeat_at TEXT
);

CREATE TABLE IF NOT EXISTS inventory_snapshots (
  id TEXT PRIMARY KEY,
  taken_at TEXT DEFAULT (datetime('now')),
  chat_jid TEXT REFERENCES chats(jid),
  stored_message_count INTEGER NOT NULL DEFAULT 0,
  stored_earliest_at TEXT,
  stored_latest_at TEXT,
  source_message_count INTEGER
);

CREATE TABLE IF NOT EXISTS reconciliation_runs (
  id TEXT PRIMARY KEY,
  window_id TEXT REFERENCES digest_windows(id),
  checked_at TEXT DEFAULT (datetime('now')),
  expected_count INTEGER,
  stored_count INTEGER,
  digested_count INTEGER,
  missing_count INTEGER,
  status TEXT NOT NULL DEFAULT 'ok',
  detail TEXT
);
