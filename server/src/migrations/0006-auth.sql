-- 0006 — server auth + per-user reader state.
-- Added by the backend build (the design doc assumed reverse-proxy
-- Basic Auth at Gate 1, §7 #6; the build brief requires real
-- server-side auth instead — see README "Deviations").
-- No WhatsApp data lives here; only the admin credential, sessions,
-- login-attempt counters, and starred-message reader state.

CREATE TABLE IF NOT EXISTS auth_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Sessions are server-side: the cookie only carries a signed token,
-- the row is the authority. id = SHA-256 hex of the token.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  created_at TEXT DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  ip TEXT
);

CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,
  attempted_at TEXT DEFAULT (datetime('now')),
  success INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_login_attempts_ip_time ON login_attempts(ip, attempted_at);

-- Starred messages: per-user reader state stored against the message
-- ID (design doc §5). Never a write to WhatsApp.
CREATE TABLE IF NOT EXISTS starred_messages (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  starred_at TEXT DEFAULT (datetime('now'))
);
