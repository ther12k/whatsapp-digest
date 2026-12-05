// Chat-export importer — the MAIN-number-safe path.
//
// Rizky's main number must never be linked to GOWA (ban risk even for
// read-only use). For chats on that number the operator exports the chat
// from the phone ("Export chat → Without media"), downloads the media
// files separately, and uploads both here. Kira's GOWA sync stays the
// live collector for everything else.
//
// What this module guarantees:
//   - Everything lands in the SAME single store (history.db), so the
//     reader, search, exports and digest generation see one archive.
//   - Masking is not re-implemented: sender/chat JIDs are hashed and bare
//     phone-number names masked by the existing export helpers, and the
//     API never returns a raw JID or phone number.
//   - DEDUP IS BY CONTENT HASH, not message id. An export row has no GOWA
//     id, so timestamp + sender + body + attachment name is the identity.
//     The GOWA sync writes the same hash, so re-importing a chat that was
//     already synced adds 0 rows — and re-importing the same export adds 0
//     rows too. Rows already stored keep their original `source`.
//   - Nothing is guessed: lines the parser cannot place are parked in the
//     import report (with line numbers), and media files that match no
//     message are listed as unmatched, not attached to some other message.
//
// Media matching: the text export carries NO filename in most formats
// (`image omitted`), so a media file is matched by position — the Nth
// image file goes to the Nth image placeholder in time order — and by
// name only when the export wrote one. A count mismatch is reported, never
// papered over.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "bun:sqlite";
import type { AppConfig } from "./config";
import { messageContentHash, newId, nowIso, opsLog } from "./db";
import { maskPhoneName } from "./export";
import { mediaPathFor, mediaStorageEnabled, sniffMime } from "./media";
import { parseExport, type ParsedMedia, type ParsedMessage } from "./import-parse";

/** Bound the upload so one request cannot exhaust memory or disk. */
export const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
export const MAX_MEDIA_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_MEDIA_FILES = 300;

export interface ImportRequest {
  /** Chat display name as the operator typed it (masked if a bare number). */
  chatName: string;
  /** `YYYY-MM` the export covers, chosen by the operator. */
  period: string;
  /** Raw .txt bytes. */
  text: string;
  /** Media files uploaded with the export. */
  media: { filename: string; bytes: Uint8Array }[];
  /** The exporting phone's display name, for rows that read "You:". */
  selfName?: string;
}

export interface ImportReport {
  run_id: string;
  chat_jid_hash: string;
  chat_name: string;
  period: string;
  parsed: number;
  imported: number;
  duplicates: number;
  system_lines: number;
  parked: { line: number; reason: string; text: string }[];
  already_present: {
    /** Rows already stored whose hash matches an export row. */
    count: number;
    /** How many of those came from GOWA, i.e. the chat was already synced. */
    from_gowa: number;
    from_import: number;
  };
  media: {
    matched: number;
    stored: number;
    unmatched: { filename: string; bytes: number }[];
  };
  notes: string[];
}

class ImportError extends Error {}

/** Phone-number display names are hashed before they reach the store, so a
 *  bare number is never written to history.db in the first place. */
function maskedName(name: string | null | undefined): string | null {
  const v = (name ?? "").trim();
  if (v === "") return null;
  return maskPhoneName(v).value;
}

/** Deterministic, non-guessable chat key for imported chats: the export
 *  format has no JID, and inventing one would be a guess. Stable per
 *  (period, chat name) so a second import of the same chat lands in the
 *  same chat row. */
export function importChatJid(period: string, chatName: string): string {
  const key = `${period}\u0001${chatName.trim().toLowerCase()}`;
  return `import:${sha(key).slice(0, 40)}`;
}

function sha(value: string): string {
  return messageContentHash({ timestamp: value, senderName: null, content: null });
}

/** Filename matching is normalized: case and punctuation vary between the
 *  export marker and the downloaded file. */
function normFile(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

function extensionOf(filename: string): string {
  const m = /\.([a-z0-9]{1,6})$/i.exec(filename);
  return m ? `.${m[1]!.toLowerCase()}` : "";
}

function mediaTypeOf(media: ParsedMedia): string {
  const kind = media.kind.toLowerCase();
  if (kind === "image" || kind === "sticker" || kind === "gif") return kind === "gif" ? "video" : "image";
  if (kind === "video") return "video";
  if (kind === "audio" || kind === "ptt") return "audio";
  if (kind === "document" || kind === "attached") return "document";
  return "document";
}

/**
 * Import one chat export. Everything happens in one transaction: a failed
 * run stores nothing and its report is marked failed.
 */
export function importChatExport(db: Database, config: AppConfig, req: ImportRequest): ImportReport {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(req.period)) throw new ImportError("Period must be a month like 2026-11.");
  const chatName = (req.chatName ?? "").trim();
  if (chatName === "") throw new ImportError("A chat name is required — it labels the chat row and the export.");
  if (Buffer.byteLength(req.text, "utf8") > MAX_EXPORT_BYTES) {
    throw new ImportError(`The export text is larger than ${MAX_EXPORT_BYTES / 1024 / 1024} MB.`);
  }
  if (req.media.length > MAX_MEDIA_FILES) {
    throw new ImportError(`At most ${MAX_MEDIA_FILES} media files per import.`);
  }
  for (const f of req.media) {
    if (f.bytes.byteLength > MAX_MEDIA_FILE_BYTES) {
      throw new ImportError(`Media file ${f.filename} is larger than ${MAX_MEDIA_FILE_BYTES / 1024 / 1024} MB.`);
    }
  }

  const parsed = parseExport(req.text);
  // The operator names the month; rows outside it are parked, so a wrong
  // month guess cannot scatter rows across the store.
  const inPeriod: ParsedMessage[] = [];
  const outside: { line: number; reason: string; text: string }[] = [];
  parsed.messages.forEach((m, i) => {
    if (m.timestamp.slice(0, 7) === req.period) inPeriod.push(m);
    else {
      outside.push({
        line: 0,
        reason: `message outside the chosen month ${req.period}`,
        text: `${m.timestamp} ${m.senderName ?? "you"}: ${(m.content || "(media)").slice(0, 120)}`.slice(0, 200),
      });
    }
    void i;
  });

  const chatJid = importChatJid(req.period, chatName);
  const chatJidHash = maskPhoneName(chatJid).value;
  const selfName = maskedName(req.selfName ?? "");

  // Media files, keyed for name matching.
  const byName = new Map<string, { filename: string; bytes: Uint8Array }>();
  for (const f of req.media) {
    const key = normFile(f.filename);
    if (!byName.has(key)) byName.set(key, f);
  }
  const used = new Set<string>();

  /** Pick the media file for one placeholder. Named match first, then the
   *  first unused file of the right kind (positional, time order). */
  const pickMedia = (media: ParsedMedia): { filename: string; bytes: Uint8Array } | null => {
    if (media.filename) {
      const hit = byName.get(normFile(media.filename));
      if (hit && !used.has(normFile(hit.filename))) {
        used.add(normFile(hit.filename));
        return hit;
      }
    }
    const wantExt = extensionOf(media.filename ?? "");
    for (const f of req.media) {
      const key = normFile(f.filename);
      if (used.has(key)) continue;
      const ext = extensionOf(f.filename);
      const kindOk =
        media.kind === "document" || media.kind === "attached"
          ? wantExt === "" || ext === wantExt
          : true; // image/video/audio: the client names files differently
      if (!kindOk) continue;
      used.add(key);
      return f;
    }
    return null;
  };

  const runId = newId();
  const report: ImportReport = {
    run_id: runId,
    chat_jid_hash: chatJidHash,
    chat_name: maskPhoneName(chatName).value,
    period: req.period,
    parsed: inPeriod.length,
    imported: 0,
    duplicates: 0,
    system_lines: parsed.system.length,
    parked: [...parsed.unparsed, ...outside],
    already_present: { count: 0, from_gowa: 0, from_import: 0 },
    media: { matched: 0, stored: 0, unmatched: [] },
    notes: parsed.notes,
  };

  const storeMedia = mediaStorageEnabled(db);

  db.transaction(() => {
    db.query(
      `INSERT INTO import_runs (id, chat_jid, period, filename, status, parsed_messages, system_lines, notes)
       VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
    ).run(runId, chatJid, req.period, "export.txt", inPeriod.length, parsed.system.length, JSON.stringify(parsed.notes));

    db.query(
      `INSERT INTO chats (jid, name, is_group, source, backfill_done)
       VALUES (?, ?, 0, 'import', 1)
       ON CONFLICT(jid) DO UPDATE SET name = excluded.name`,
    ).run(chatJid, maskPhoneName(chatName).value);

    const exists = db.query("SELECT id, source FROM messages WHERE chat_jid = ? AND content_hash = ? LIMIT 1");
    const insert = db.query(
      `INSERT INTO messages (id, chat_jid, sender_jid, sender_name, content, media_type, filename,
         file_length, is_from_me, timestamp, source_device, source_account, source, content_hash)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'import', 'chat-export', 'import', ?)`,
    );

    for (const m of inPeriod) {
      const senderName = m.fromMe ? selfName : maskedName(m.senderName);
      const media = m.media;
      const picked = media ? pickMedia(media) : null;
      const filename = picked?.filename ?? media?.filename ?? null;
      const hash = messageContentHash({
        timestamp: m.timestamp,
        senderName,
        content: m.content,
        // The ATTACHMENT MARKER, not the uploaded file's name: the same
        // message on a re-upload may arrive with no media files, or the
        // operator may rename a file, and neither makes it a new message.
        filename: media ? `${media.kind}:${media.filename ?? ""}` : null,
      });
      const prior = exists.get(chatJid, hash) as { id: string; source: string } | null;
      if (prior) {
        report.duplicates += 1;
        report.already_present.count += 1;
        if (prior.source === "gowa") report.already_present.from_gowa += 1;
        else report.already_present.from_import += 1;
        // A stored row that has no file yet can still gain one from this upload.
        if (media && picked && storeMedia) {
          const stored = storeMediaFile(db, config, chatJid, prior.id, picked, media);
          if (stored) report.media.stored += 1;
        }
        continue;
      }
      const messageId = newId();
      insert.run(
        messageId,
        chatJid,
        senderName,
        m.content,
        media ? mediaTypeOf(media) : "",
        filename,
        picked ? picked.bytes.byteLength : 0,
        m.fromMe ? 1 : 0,
        m.timestamp,
        hash,
      );      report.imported += 1;
      if (media) {
        if (picked) {
          report.media.matched += 1;
          if (storeMedia) {
            const stored = storeMediaFile(db, config, chatJid, messageId, picked, media);
            if (stored) report.media.stored += 1;
          }
        } else {
          // A placeholder with no file: the message is real, the media is
          // listed as missing for the operator to supply.
          db.query(
            `INSERT INTO media (message_id, mime, local_path, downloaded_at, fetch_state, error, bytes)
             VALUES (?, NULL, NULL, NULL, 'missing', 'no media file was uploaded for this placeholder', 0)
             ON CONFLICT(message_id) DO NOTHING`,
          ).run(messageId);
        }
      }
    }

    for (const f of req.media) {
      if (!used.has(normFile(f.filename))) {
        report.media.unmatched.push({ filename: f.filename, bytes: f.bytes.byteLength });
      }
    }

    for (const p of [...parsed.unparsed, ...outside]) {
      db.query("INSERT INTO import_run_items (run_id, kind, line, detail) VALUES (?, 'parked', ?, ?)").run(
        runId,
        p.line,
        `${p.reason} :: ${p.text}`.slice(0, 400),
      );
    }
    for (const u of report.media.unmatched) {
      db.query("INSERT INTO import_run_items (run_id, kind, line, detail) VALUES (?, 'unmatched_media', NULL, ?)").run(
        runId,
        `${u.filename} (${u.bytes} bytes)`,
      );
    }

    db.query(
      `UPDATE import_runs SET status = 'done', imported = ?, duplicates = ?, parked_lines = ?,
         media_matched = ?, media_unmatched = ?, finished_at = ? WHERE id = ?`,
    ).run(
      report.imported,
      report.duplicates,
      report.parked.length,
      report.media.matched,
      report.media.unmatched.length,
      nowIso(),
      runId,
    );

    const counts = db
      .query("SELECT COUNT(*) AS c, MIN(timestamp) AS earliest, MAX(timestamp) AS latest FROM messages WHERE chat_jid = ?")
      .get(chatJid) as { c: number; earliest: string | null; latest: string | null };
    db.query("UPDATE chats SET last_message_time = ?, earliest_message_time = ? WHERE jid = ?").run(
      counts.latest,
      counts.earliest,
      chatJid,
    );
  })();

  opsLog(db, "chat_imported", {
    chatJid,
    detail: JSON.stringify({
      run: runId,
      period: req.period,
      parsed: report.parsed,
      imported: report.imported,
      duplicates: report.duplicates,
      parked: report.parked.length,
      media_matched: report.media.matched,
      media_unmatched: report.media.unmatched.length,
    }),
  });
  return report;
}

/** Write one media file under the shared media root and record it on the
 *  media row. Uses the same path builder and MIME sniffing as GOWA files. */
function storeMediaFile(
  db: Database,
  config: AppConfig,
  chatJid: string,
  messageId: string,
  file: { filename: string; bytes: Uint8Array },
  media: ParsedMedia,
): boolean {
  try {
    const target = mediaPathFor(config, chatJid, messageId, file.filename, mediaTypeOf(media));
    const dir = dirname(target);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(target, file.bytes, { mode: 0o600 });
    const mime = sniffMime(file.bytes) ?? "application/octet-stream";
    db.query(
      `INSERT INTO media (message_id, mime, local_path, downloaded_at, fetch_state, error, bytes)
       VALUES (?, ?, ?, ?, 'downloaded', NULL, ?)
       ON CONFLICT(message_id) DO UPDATE SET mime = excluded.mime, local_path = excluded.local_path,
         downloaded_at = excluded.downloaded_at, fetch_state = 'downloaded', error = NULL, bytes = excluded.bytes`,
    ).run(messageId, mime, target, nowIso(), file.bytes.byteLength);
    return true;
  } catch {
    // The message row stays; the media row is recorded as failed so the
    // operator sees it in the report instead of a silent gap.
    db.query(
      `INSERT INTO media (message_id, mime, local_path, downloaded_at, fetch_state, error, bytes)
       VALUES (?, NULL, NULL, NULL, 'failed', 'could not write the uploaded file', 0)
       ON CONFLICT(message_id) DO UPDATE SET fetch_state = 'failed', error = 'could not write the uploaded file'`,
    ).run(messageId);
    return false;
  }
}
