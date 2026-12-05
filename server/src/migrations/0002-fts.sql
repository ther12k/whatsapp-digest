-- 0002 — full-text search index (design doc §2.3).
-- External-content FTS5 over messages, kept in sync by triggers.
-- The final INSERT rebuilds the index from existing rows.

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content, sender_name,
  content = 'messages', content_rowid = 'rowid'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content, sender_name)
  VALUES (new.rowid, new.content, new.sender_name);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content, sender_name)
  VALUES ('delete', old.rowid, old.content, old.sender_name);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content, sender_name)
  VALUES ('delete', old.rowid, old.content, old.sender_name);
  INSERT INTO messages_fts(rowid, content, sender_name)
  VALUES (new.rowid, new.content, new.sender_name);
END;

INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
