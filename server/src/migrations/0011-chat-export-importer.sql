-- 0011 — chat-export importer.
--
-- Messages can now arrive from two sources: the GOWA sync (Kira, the
-- sacrificial number) and a phone's "Export chat" .txt file uploaded with
-- its media folder (the only allowed path for the MAIN number, which must
-- never be linked to GOWA).
--
--   messages.source       'gowa' (existing rows, default) | 'import'
--   messages.content_hash SHA-256 of timestamp|sender|content|filename
--                         for EVERY row, so the same message from either
--                         source is recognised as one message
--   chats.source          where the chat row came from
--   import_runs           one row per upload: the countable report
--   import_run_items      parked lines and unmatched media, shown, not guessed
--
-- Additive only. A one-time backfill fills content_hash for existing rows,
-- so a re-import of anything already synced from GOWA adds nothing. No
-- message content is rewritten; the hash is derived data.
ALTER TABLE messages ADD COLUMN source TEXT NOT NULL DEFAULT 'gowa';
ALTER TABLE messages ADD COLUMN content_hash TEXT;
ALTER TABLE chats ADD COLUMN source TEXT NOT NULL DEFAULT 'gowa';

CREATE INDEX IF NOT EXISTS idx_messages_hash ON messages(chat_jid, content_hash);

CREATE TABLE IF NOT EXISTS import_runs (
  id TEXT PRIMARY KEY,
  chat_jid TEXT NOT NULL,
  period TEXT NOT NULL,
  filename TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  parsed_messages INTEGER NOT NULL DEFAULT 0,
  imported INTEGER NOT NULL DEFAULT 0,
  duplicates INTEGER NOT NULL DEFAULT 0,
  system_lines INTEGER NOT NULL DEFAULT 0,
  parked_lines INTEGER NOT NULL DEFAULT 0,
  media_matched INTEGER NOT NULL DEFAULT 0,
  media_unmatched INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS import_run_items (
  run_id TEXT NOT NULL REFERENCES import_runs(id),
  kind TEXT NOT NULL,
  line INTEGER,
  detail TEXT,
  PRIMARY KEY (run_id, kind, line, detail)
);

-- Backfill of content_hash for existing rows is done in db.ts after the
-- migration (SQL has no SHA-256); it runs only while any row is NULL.
