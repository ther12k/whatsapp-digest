// Media files — downloaded from GOWA into the single store's media
// directory, served only through the authenticated API.
//
// Storage layout (never inside the .db, never in Git):
//   <DB dir>/media/<chat_jid sha256>/<message_id>-<safe filename>
// The chat directory is hashed because a direct chat's JID is a phone
// number; the file name keeps the message id so a stored file is
// traceable back to its row. `media` (migration 0001, extended by 0008)
// is the metadata record: message_id, mime, local_path, downloaded_at,
// fetch_state, error, bytes.
//
// Mapping: message id -> file on disk is authoritative in the DB. A
// missing file with a row that says downloaded is reported as missing,
// never silently re-created from another source.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppConfig } from "./config";
import { nowIso, opsLog, sha256Hex } from "./db";
import { GowaClient, GowaUnavailable } from "./gowa";

export type MediaState = "missing" | "downloaded" | "failed" | "expired";

export interface MediaRow {
  message_id: string;
  chat_jid: string;
  media_type: string;
  filename: string | null;
  file_length: number | null;
  local_path: string | null;
  fetch_state: string | null;
  error: string | null;
}

export interface MediaFile {
  bytes: Uint8Array;
  mime: string;
  filename: string;
}

/** Filesystem-safe file name; keeps the extension and the message id. */
function safeFilename(messageId: string, filename: string | null, fallbackExt: string): string {
  const base = (filename ?? "").replace(/[^\w.\- ]+/g, "_").trim();
  const withExt = base || `media${fallbackExt}`;
  const trimmed = withExt.length > 120 ? withExt.slice(withExt.length - 120) : withExt;
  return `${messageId.replace(/[^\w\-]+/g, "_")}-${trimmed}`;
}

/** Media root: MEDIA_DIR, or `<db dir>/media` (the documented layout). */
export function mediaRoot(config: Pick<AppConfig, "dbPath">): string {
  return process.env.MEDIA_DIR ?? join(config.dbPath, "..", "media");
}

export function mediaPathFor(
  config: Pick<AppConfig, "dbPath">,
  chatJid: string,
  messageId: string,
  filename: string | null,
  mediaType: string,
): string {
  const ext = mediaType === "image" ? ".jpg" : mediaType === "video" ? ".mp4" : ".bin";
  const dir = join(mediaRoot(config), sha256Hex(chatJid).slice(0, 32));
  return join(dir, safeFilename(messageId, filename, ext));
}

/** Sniff the first bytes so a download is served with a real MIME type
 *  even when GOWA names the file `.jfif` or has no extension at all. */
export function sniffMime(bytes: Uint8Array): string | null {
  const b = bytes;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) {
    return "image/webp";
  }
  if (b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return "application/pdf";
  if (b.length >= 4 && b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return "audio/ogg";
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return "video/mp4";
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return "application/zip";
  return null;
}

export function guessMime(mediaType: string, filename: string | null): string {
  const ext = (filename ?? "").toLowerCase().split(".").pop() ?? "";
  if (ext === "pdf") return "application/pdf";
  if (ext === "png") return "image/png";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  if (ext === "mp4") return "video/mp4";
  if (ext === "jpg" || ext === "jpeg" || ext === "jfif") return "image/jpeg";
  if (ext === "ogg" || ext === "opus") return "audio/ogg";
  if (mediaType === "image") return "image/jpeg";
  if (mediaType === "video") return "video/mp4";
  return "application/octet-stream";
}

/** Download one message's media from GOWA and store it. Writes the
 *  `media` row either way: a failure is recorded, not swallowed. */
export async function fetchMediaForMessage(
  db: Database,
  config: AppConfig,
  client: GowaClient,
  message: MediaRow,
  timeoutMs = 60_000,
): Promise<MediaState> {
  const existing = mediaRowFor(db, message.message_id);
  if (existing?.fetch_state === "downloaded" && existing.local_path && existsSync(existing.local_path)) {
    return "downloaded";
  }
  try {
    const dl = await client.downloadMedia(message.message_id, message.chat_jid, timeoutMs);
    const path = mediaPathFor(config, message.chat_jid, message.message_id, dl.filename, message.media_type);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, dl.bytes);
    const mime = sniffMime(dl.bytes) ?? guessMime(message.media_type, dl.filename);
    upsertMediaRow(db, {
      messageId: message.message_id,
      mime,
      localPath: path,
      state: "downloaded",
      error: null,
      bytes: dl.bytes.byteLength,
    });
    db.query("UPDATE messages SET media_path = ?, file_length = ? WHERE id = ?").run(
      path,
      dl.bytes.byteLength,
      message.message_id,
    );
    opsLog(db, "media_downloaded", {
      chatJid: message.chat_jid,
      detail: JSON.stringify({ message_id: message.message_id, bytes: dl.bytes.byteLength, mime }),
    });
    return "downloaded";
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    // GOWA answers 410/403 when WhatsApp no longer lets it re-upload the
    // original: the file is not recoverable through the gateway. Say so
    // instead of retrying forever.
    const state: MediaState = /status code 410|status code 403|timed out waiting/i.test(detail) ? "expired" : "failed";
    upsertMediaRow(db, {
      messageId: message.message_id,
      mime: null,
      localPath: null,
      state,
      error: detail.slice(0, 500),
      bytes: 0,
    });
    opsLog(db, "media_download_failed", {
      chatJid: message.chat_jid,
      level: "warn",
      detail: JSON.stringify({ message_id: message.message_id, state, error: detail.slice(0, 300) }),
    });
    if (err instanceof GowaUnavailable && /unreachable/i.test(detail)) throw err;
    return state;
  }
}

function upsertMediaRow(
  db: Database,
  row: {
    messageId: string;
    mime: string | null;
    localPath: string | null;
    state: MediaState;
    error: string | null;
    bytes: number;
  },
): void {
  db.query(
    `INSERT INTO media (message_id, mime, local_path, downloaded_at, fetch_state, error, bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET
       mime = excluded.mime, local_path = excluded.local_path,
       downloaded_at = excluded.downloaded_at, fetch_state = excluded.fetch_state,
       error = excluded.error, bytes = excluded.bytes`,
  ).run(
    row.messageId,
    row.mime,
    row.localPath,
    row.state === "downloaded" ? nowIso() : null,
    row.state,
    row.error,
    row.bytes,
  );
}

export function mediaRowFor(db: Database, messageId: string): (MediaRow & { mime: string | null; bytes: number }) | null {
  const row = db
    .query(
      `SELECT m.id AS message_id, m.chat_jid, m.media_type, m.filename, m.file_length, m.media_path AS local_path,
              md.fetch_state, md.error, md.mime, md.bytes
       FROM messages m LEFT JOIN media md ON md.message_id = m.id
       WHERE m.id = ?`,
    )
    .get(messageId) as (MediaRow & { mime: string | null; bytes: number }) | null;
  return row ?? null;
}

/** Read a stored media file. Never trusts the DB path blindly: the
 *  resolved path must stay under the media root. */
export function readMediaFile(
  db: Database,
  config: Pick<AppConfig, "dbPath">,
  messageId: string,
): MediaFile | null {
  const row = mediaRowFor(db, messageId);
  if (!row || !row.local_path) return null;
  const root = mediaRoot(config);
  const resolved = row.local_path;
  if (!resolved.startsWith(root + "/") || !existsSync(resolved) || !statSync(resolved).isFile()) return null;
  const bytes = readFileSync(resolved);
  return {
    bytes: new Uint8Array(bytes),
    mime: row.mime ?? sniffMime(bytes) ?? guessMime(row.media_type, row.filename),
    filename: row.filename ?? `${messageId}`,
  };
}

/** Best-effort cleanup used when a stored file no longer matches its row. */
export function dropMediaFile(path: string | null): void {
  if (!path) return;
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // Cleanup only; a leftover file is harmless.
  }
}

/** Small stable id used for the hashed chat directory (tests). */
export function mediaDirForChat(config: Pick<AppConfig, "dbPath">, chatJid: string): string {
  return join(mediaRoot(config), createHash("sha256").update(chatJid, "utf8").digest("hex").slice(0, 32));
}
