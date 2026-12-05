-- 0003 — digest tables (design doc §2.4).
-- Derived data only: any digest can be deleted and regenerated from
-- messages. A closed window is frozen by status, never edited in place.

CREATE TABLE IF NOT EXISTS digest_windows (
  id TEXT PRIMARY KEY,
  chat_jid TEXT NOT NULL REFERENCES chats(jid),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  message_count INTEGER NOT NULL DEFAULT 0,
  first_message_at TEXT,
  last_message_at TEXT,
  continuity_context TEXT,
  closed_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE (chat_jid, period_start, version)
);

CREATE TABLE IF NOT EXISTS digest_sections (
  id TEXT PRIMARY KEY,
  window_id TEXT NOT NULL REFERENCES digest_windows(id),
  position INTEGER NOT NULL DEFAULT 0,
  heading TEXT NOT NULL,
  body_md TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'summary'
);

CREATE TABLE IF NOT EXISTS digest_citations (
  section_id TEXT NOT NULL REFERENCES digest_sections(id),
  message_id TEXT NOT NULL REFERENCES messages(id),
  excerpt TEXT,
  PRIMARY KEY (section_id, message_id)
);

CREATE TABLE IF NOT EXISTS chunk_summaries (
  id TEXT PRIMARY KEY,
  chunk_id TEXT NOT NULL,
  body_md TEXT NOT NULL DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS model_provenance (
  window_id TEXT PRIMARY KEY REFERENCES digest_windows(id),
  provider TEXT,
  model TEXT,
  prompt_version TEXT,
  input_message_count INTEGER NOT NULL DEFAULT 0,
  generated_at TEXT
);
