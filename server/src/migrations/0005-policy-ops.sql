-- 0005 — policy exclusions, provenance-adjacent ops log (design doc §2.4).
-- ops_log stores SHA-256-hashed JIDs only (see opsLog() in db.ts),
-- because logs get exported; names/JIDs in the main tables stay
-- readable for the private UI.

CREATE TABLE IF NOT EXISTS policy_exclusions (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  chat_jid TEXT,
  sender_jid TEXT,
  reason TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS ops_log (
  id TEXT PRIMARY KEY,
  at TEXT DEFAULT (datetime('now')),
  level TEXT NOT NULL DEFAULT 'info',
  event TEXT NOT NULL,
  chat_jid TEXT,
  job_id TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_ops_log_at ON ops_log(at);
