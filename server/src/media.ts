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
// States (`media.fetch_state`):
//   downloaded — file on disk, served by GET /api/media/:id/file
//   failed     — last attempt errored for a retryable reason; every sync
//                and "fetch all" tries again
//   expired    — WhatsApp refused the original (HTTP 410/403) and the
//                gateway then timed out waiting for the phone to
//                re-upload it. GOWA takes a fixed ~30 s to report this,
//                so automatic runs do NOT retry it; a manual retry can
//                still succeed once the phone is back online.
//   (no row)   — never attempted
// Voice notes (audio / ptt) are listed only in v1: no file, no transcription.
//
// Mapping: message id -> file on disk is authoritative in the DB. A row
// that says downloaded but whose file is missing (e.g. a database
// restored without its media directory) counts as pending again and is
// re-fetched, never silently reported as stored.
//
// Timing: bulk fetching happens in a background run, because one expired
// file costs ~30 s and the public reverse proxy drops responses after
// 60 s. Only single-file fetches run synchronously, inside that budget.
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppConfig } from "./config";
import { nowIso, opsLog, sha256Hex } from "./db";
import { GowaClient, GowaMediaExpired, GowaUnavailable } from "./gowa";
import { getSettings } from "./settings";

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

export interface MediaFetchCounts {
  attempted: number;
  downloaded: number;
  expired: number;
  failed: number;
  /** Files still without a stored copy when the run ended. */
  remaining: number;
  /** True when the run stopped early (gateway unreachable or budget spent). */
  aborted: boolean;
}

export interface MediaFetchOptions {
  limit?: number;
  budgetMs?: number;
}

/** One bulk run may take this long in total (background / CLI). */
const DEFAULT_BUDGET_MS = 10 * 60_000;
/** Never spend more than this on one file, and never start a file with
 *  less than this left — a half-attempt only records a false "failed". */
const MAX_FILE_BUDGET_MS = 60_000;
const MIN_FILE_BUDGET_MS = 5_000;

/** Voice notes are listed only in v1: no file is fetched, nothing is
 *  transcribed or re-hosted. */
export function isVoiceNote(mediaType: string): boolean {
  return mediaType === "audio" || mediaType === "ptt";
}

/** Settings → Privacy → "Store media bodies". Off means no new downloads;
 *  files already stored stay on disk until removed by hand. */
export function mediaStorageEnabled(db: Database): boolean {
  return getSettings(db).storeMediaBodies !== false;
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
 *  `media` row either way: a failure is recorded, not swallowed.
 *  `budgetMs` covers both gateway calls for this one file. */
export async function fetchMediaForMessage(
  db: Database,
  config: AppConfig,
  client: GowaClient,
  message: MediaRow,
  budgetMs = MAX_FILE_BUDGET_MS,
): Promise<MediaState> {
  const existing = mediaRowFor(db, message.message_id);
  if (existing?.fetch_state === "downloaded" && filePresent(existing)) {
    return "downloaded";
  }
  try {
    const dl = await client.downloadMedia(message.message_id, message.chat_jid, budgetMs);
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
    // GOWA answers 410/403 when WhatsApp no longer serves the original,
    // then waits ~30 s for the phone to re-upload it. That is a source
    // condition, not a transient error — record it once.
    const state: MediaState =
      err instanceof GowaMediaExpired || /status code 410|status code 403|timed out waiting/i.test(detail) ? "expired" : "failed";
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

export function filePresent(row: { local_path: string | null }): boolean {
  if (!row.local_path) return false;
  try {
    return existsSync(row.local_path) && statSync(row.local_path).isFile();
  } catch {
    return false;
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

type PendingMediaRow = Pick<MediaRow, "message_id" | "chat_jid" | "media_type" | "filename" | "file_length"> & {
  fetch_state: string | null;
  local_path: string | null;
};

/**
 * Media messages that still need a stored file: never attempted, failed,
 * or marked downloaded while the file is gone. Voice notes are excluded
 * (listed only), and `expired` is excluded because retrying it costs a
 * fixed ~30 s at the gateway and is a manual action.
 *
 * Only rows the GOWA sync stored. A chat-export import marks a
 * placeholder with no uploaded file as `missing`; GOWA has never seen
 * that message, so fetching it would fail and be retried on every run.
 * The operator supplies such a file by re-importing the chat.
 */
export function pendingMediaRows(db: Database, limit?: number): PendingMediaRow[] {
  const rows = db
    .query(
      `SELECT m.id AS message_id, m.chat_jid, m.media_type, m.filename, m.file_length,
              md.fetch_state, md.local_path
       FROM messages m LEFT JOIN media md ON md.message_id = m.id
       WHERE m.media_type != '' AND m.media_type NOT IN ('audio', 'ptt')
         AND m.source = 'gowa'
         AND (md.fetch_state IS NULL OR md.fetch_state != 'expired')
       ORDER BY m.timestamp ASC, m.id ASC`,
    )
    .all() as PendingMediaRow[];
  const pending = rows.filter((row) => !(row.fetch_state === "downloaded" && filePresent(row)));
  return limit !== undefined ? pending.slice(0, Math.max(0, limit)) : pending;
}

export function countPendingMedia(db: Database): number {
  return pendingMediaRows(db).length;
}

/** Fetch every pending media file, oldest first, inside `budgetMs`. */
export async function fetchPendingMedia(
  db: Database,
  config: AppConfig,
  client: GowaClient,
  opts: MediaFetchOptions = {},
): Promise<MediaFetchCounts> {
  const counts: MediaFetchCounts = { attempted: 0, downloaded: 0, expired: 0, failed: 0, remaining: 0, aborted: false };
  if (!mediaStorageEnabled(db)) {
    counts.remaining = countPendingMedia(db);
    return counts;
  }
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const startedAt = Date.now();
  for (const row of pendingMediaRows(db, opts.limit)) {
    const remainingMs = budgetMs - (Date.now() - startedAt);
    if (remainingMs < MIN_FILE_BUDGET_MS) {
      counts.aborted = true;
      break;
    }
    counts.attempted += 1;
    try {
      const state = await fetchMediaForMessage(
        db,
        config,
        client,
        {
          message_id: row.message_id,
          chat_jid: row.chat_jid,
          media_type: row.media_type,
          filename: row.filename,
          file_length: row.file_length,
          local_path: row.local_path,
          fetch_state: row.fetch_state,
          error: null,
        },
        Math.min(remainingMs, MAX_FILE_BUDGET_MS),
      );
      if (state === "downloaded") counts.downloaded += 1;
      else if (state === "expired") counts.expired += 1;
      else counts.failed += 1;
    } catch (err) {
      // The gateway went away mid-run: the row already records the
      // failure. Stop instead of hammering a dead source; the next run
      // resumes from what is still pending.
      counts.failed += 1;
      counts.aborted = true;
      opsLog(db, "sync_media_failed", {
        chatJid: row.chat_jid,
        level: "warn",
        detail: err instanceof Error ? err.message : String(err),
      });
      break;
    }
  }
  counts.remaining = countPendingMedia(db);
  return counts;
}

export type SingleFetchState = MediaState | "skipped" | "not_found";

/** Fetch exactly one message's media, synchronously. Unlike the bulk run
 *  this WILL retry an `expired` file when the user asks for it — the
 *  phone may be back online. */
export async function fetchOneMedia(
  db: Database,
  config: AppConfig,
  client: GowaClient,
  messageId: string,
  budgetMs = 50_000,
): Promise<{ state: SingleFetchState; error: string | null; counts: MediaFetchCounts }> {
  const zero: MediaFetchCounts = { attempted: 0, downloaded: 0, expired: 0, failed: 0, remaining: 0, aborted: false };
  const finish = (state: SingleFetchState, error: string | null = null) => ({
    state,
    error,
    counts: { ...zero, remaining: countPendingMedia(db) },
  });
  const row = db
    .query(
      `SELECT m.id AS message_id, m.chat_jid, m.media_type, m.filename, m.file_length, m.source,
              md.fetch_state, md.local_path, md.error
       FROM messages m LEFT JOIN media md ON md.message_id = m.id
       WHERE m.id = ? AND m.media_type != ''`,
    )
    .get(messageId) as (PendingMediaRow & { error: string | null; source: string }) | undefined;
  if (!row) return finish("not_found");
  // A file that is on disk needs no gateway, wherever it came from. This
  // comes first on purpose: an imported file IS stored, and asking for it
  // by hand must say so, not tell the operator to re-import.
  if (row.fetch_state === "downloaded" && filePresent(row)) return finish("downloaded");
  if (row.source === "import") {
    // Uploaded from a phone export: GOWA has never seen this message, so
    // there is nothing for the gateway to download.
    return finish(
      "skipped",
      "This media came from a chat export, so the gateway has no copy of it. Re-import the chat with the file attached.",
    );
  }
  if (isVoiceNote(row.media_type)) return finish("skipped");
  if (!mediaStorageEnabled(db)) return finish("skipped");
  const state = await fetchMediaForMessage(
    db,
    config,
    client,
    {
      message_id: row.message_id,
      chat_jid: row.chat_jid,
      media_type: row.media_type,
      filename: row.filename,
      file_length: row.file_length,
      local_path: row.local_path,
      fetch_state: row.fetch_state,
      error: row.error,
    },
    budgetMs,
  );
  const stored = mediaRowFor(db, messageId);
  const counts: MediaFetchCounts = {
    ...zero,
    attempted: 1,
    remaining: countPendingMedia(db),
    downloaded: state === "downloaded" ? 1 : 0,
    expired: state === "expired" ? 1 : 0,
    failed: state === "failed" ? 1 : 0,
  };
  return { state, error: stored?.error ?? null, counts };
}

// ---------------------------------------------------------------------------
// Background run
//
// One run per process. The CLI sync (a separate process, if a scheduler is
// ever approved) fetches in its own foreground pass; two processes racing
// on the same file write identical bytes to the same path, so the worst
// case is duplicated work, never a corrupt file.
// ---------------------------------------------------------------------------

let background: { startedAt: string } | null = null;

export function mediaFetchRunning(): boolean {
  return background !== null;
}

/** Start a bulk fetch in the background and return at once. No-op when a
 *  run is already going or nothing is pending. */
export function startMediaFetch(
  db: Database,
  config: AppConfig,
  client: GowaClient,
): { started: boolean; running: boolean; pending: number } {
  if (background) {
    return { started: false, running: true, pending: countPendingMedia(db) };
  }
  if (!mediaStorageEnabled(db)) {
    return { started: false, running: false, pending: 0 };
  }
  const pending = countPendingMedia(db);
  if (pending === 0) {
    return { started: false, running: false, pending: 0 };
  }
  background = { startedAt: nowIso() };
  opsLog(db, "media_fetch_started", { detail: JSON.stringify({ pending }) });
  void runInBackground(db, config, client);
  return { started: true, running: true, pending };
}

async function runInBackground(db: Database, config: AppConfig, client: GowaClient): Promise<void> {
  try {
    const result = await fetchPendingMedia(db, config, client);
    opsLog(db, "media_fetch_finished", {
      level: result.failed > 0 ? "warn" : "info",
      detail: JSON.stringify(result),
    });
  } catch (err) {
    opsLog(db, "media_fetch_failed", {
      level: "error",
      detail: err instanceof Error ? err.message : String(err),
    });
  } finally {
    background = null;
  }
}

export function mediaRowFor(db: Database, messageId: string): (MediaRow & { mime: string | null; bytes: number }) | null {
  const row = db
    .query(
      // local_path lives on the MEDIA row (0001/0008). The sync also
      // mirrors the path into the legacy messages.media_path after a
      // download, and the importer does the same, but the media row is
      // the record of a stored file — read it from there.
      `SELECT m.id AS message_id, m.chat_jid, m.media_type, m.filename, m.file_length,
              md.local_path, md.fetch_state, md.error, md.mime, md.bytes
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
  if (!resolved.startsWith(root + "/") || !filePresent({ local_path: resolved })) return null;
  const bytes = readFileSync(resolved);
  return {
    bytes: new Uint8Array(bytes),
    mime: row.mime ?? sniffMime(bytes) ?? guessMime(row.media_type, row.filename),
    filename: row.filename ?? `${messageId}`,
  };
}
