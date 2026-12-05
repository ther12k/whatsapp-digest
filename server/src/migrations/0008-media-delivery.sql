-- 0008 — media file delivery columns.
-- The `media` table (0001) already tracked message_id / mime / local_path /
-- downloaded_at. Serving files end-to-end needs the download outcome to be
-- explicit, so a failed or source-expired file is never shown as stored:
--
--   fetch_state : 'downloaded' | 'failed' | 'expired'
--   error       : last failure reason (truncated, no secrets)
--   bytes       : stored byte count, from the file actually written
--
-- Additive only: ALTER TABLE, no rewrite, no data loss. Paths stay in
-- `local_path` and point under <DB dir>/media (never inside the .db).
-- No media file, no JID, and no message body is stored by this migration.

ALTER TABLE media ADD COLUMN fetch_state TEXT;
ALTER TABLE media ADD COLUMN error TEXT;
ALTER TABLE media ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0;
