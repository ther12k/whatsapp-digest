-- 0007 — app settings in the single store.
-- All workspace settings (General / Digest policy / Privacy / Connection)
-- live in this table in history.db. The frontend used to keep them in
-- browser localStorage (key wad.settings.v1) — a second, drifting copy
-- that only existed on one device. That copy is retired: the UI reads
-- and writes settings only through GET/PUT /api/settings.
-- Theme + accent stay device-local (localStorage, theme.tsx): they are
-- a pre-login display preference, not workspace data or policy.
-- No secret ever belongs here: APP_SESSION_SECRET, GOWA_BASIC_AUTH,
-- password hashes and session tokens are never stored in app_settings.

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT DEFAULT (datetime('now'))
);
