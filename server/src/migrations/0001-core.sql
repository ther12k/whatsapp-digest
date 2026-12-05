-- 0001 — live core schema, adopted as-is (design doc §2.3 / §2.5).
-- These tables already exist in the copied history.db; IF NOT EXISTS
-- makes the migration a no-op adoption there and a fresh create
-- elsewhere. No message content is ever rewritten by any migration.

CREATE TABLE IF NOT EXISTS accounts (
  jid TEXT PRIMARY KEY,
  name TEXT,
  device TEXT NOT NULL DEFAULT 'main',
  is_connected INTEGER DEFAULT 0,
  last_seen TEXT
);

CREATE TABLE IF NOT EXISTS chats (
  jid TEXT PRIMARY KEY,
  name TEXT,
  is_group INTEGER NOT NULL DEFAULT 0,
  last_message_time TEXT,
  earliest_message_time TEXT,
  backfill_done INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS participants (
  chat_jid TEXT NOT NULL REFERENCES chats(jid),
  sender_jid TEXT NOT NULL,
  sender_name TEXT,
  PRIMARY KEY (chat_jid, sender_jid)
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  chat_jid TEXT NOT NULL REFERENCES chats(jid),
  sender_jid TEXT,
  sender_name TEXT,
  content TEXT,
  media_type TEXT DEFAULT '',
  filename TEXT,
  media_url TEXT,
  media_path TEXT,
  file_length INTEGER DEFAULT 0,
  is_from_me INTEGER DEFAULT 0,
  timestamp TEXT,
  source_device TEXT DEFAULT 'main',
  source_account TEXT DEFAULT 'Kira',
  fetched_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_chat_time ON messages(chat_jid, timestamp);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_jid);
CREATE INDEX IF NOT EXISTS idx_messages_media ON messages(media_type) WHERE media_type != '';

CREATE TABLE IF NOT EXISTS media (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  mime TEXT,
  local_path TEXT,
  downloaded_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sync_state (
  chat_jid TEXT PRIMARY KEY REFERENCES chats(jid),
  oldest_fetched_id TEXT,
  oldest_fetched_time TEXT,
  last_batch_count INTEGER DEFAULT 0,
  status TEXT DEFAULT 'waiting_anchor',
  note TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);
