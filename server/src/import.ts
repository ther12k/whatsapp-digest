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
//   - Masking is not re-implemented: bare phone-number sender and chat
//     names are hashed by the existing export helpers before a row is
//     written, and the API never returns a raw JID or phone number.
//   - AN IMPORT IS ITS OWN CHAT. An export carries no JID, so imported
//     chats live under a derived key (`import:<hash of the chat name>`)
//     that no GOWA chat can share. Nothing is ever merged across the two
//     sources: re-importing the same export adds 0 rows (dedup by content
//     hash — timestamp + sender + body + attachment marker — inside the
//     imported chat), but exporting a chat that GOWA also syncs produces
//     a second, separate chat with the same messages. The report warns
//     when a synced chat has the same name. The GOWA sync and media
//     fetch leave imported rows alone (see sync.ts and media.ts).
//   - One chat is one chat row, across every month the export covers.
//   - Nothing is guessed: lines the parser cannot place are parked in the
//     import report (line number and reason only — no message text is
//     stored), and media files that match no message are listed as
//     unmatched, not attached to some other message. A timestamped line
//     with no sender is a notification: counted, listed by line number so
//     it can be checked against the export, and never stored as text.
//   - A failed run stores nothing — rows or files. The media files a run
//     has written by the time it fails are removed again.
//
// Media matching: a file is matched to a placeholder by name when the
// export wrote one, otherwise by order among the files of the same class
// (an image placeholder only takes an image file; a video, a video…).
// When the export does not say what kind of media a placeholder is (iOS
// `<Media omitted>`), the class of the matched file decides the type.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "bun:sqlite";
import type { AppConfig } from "./config";
import { messageContentHash, newId, nowIso, opsLog, sha256Hex } from "./db";
import { maskPhoneName } from "./export";
import { filePresent, mediaPathFor, mediaStorageEnabled, sniffMime } from "./media";
import {
  classOfExtension,
  classOfMedia,
  classOfMime,
  extensionOf,
  parseExport,
  type DateOrder,
  type MediaClass,
  type ParsedMedia,
  type ParsedMessage,
} from "./import-parse";

/** Bound the upload so one request cannot exhaust memory or disk. The
 *  binding ceiling in practice is lower: Bun refuses a request body above
 *  about 128 MB (its default `maxRequestBodySize`) before this code runs,
 *  with a bare 413 — the browser explains that and asks for a smaller
 *  upload. A re-import only adds what is missing. */
export const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
export const MAX_MEDIA_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_MEDIA_FILES = 300;

export interface ImportRequest {
  /** Chat display name as the operator typed it (masked if a bare number). */
  chatName: string;
  /** Optional `YYYY-MM` filter: import only that month and park the rest.
   *  Omit to import every month the export covers. */
  period?: string;
  /** Day- or month-first dates; `auto` lets the file's own dates decide. */
  dateOrder?: DateOrder;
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
  /** The month filter, when one was given. */
  period: string | null;
  /** Every month the imported rows fall in, with the row count of each
   *  (imported + already present). */
  months: { month: string; messages: number }[];
  parsed: number;
  imported: number;
  duplicates: number;
  system_lines: number;
  /** The lines counted as notifications, so they can be checked against
   *  the export. Their text is neither stored nor returned. */
  system: { line: number }[];
  parked: { line: number; reason: string }[];
  media: {
    /** Placeholders this upload supplied a file for — whether the message
     *  is new, was still missing its file, or already had it. */
    matched: number;
    /** Files this run wrote to disk. A file that was already stored is
     *  neither rewritten nor counted again. */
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
 *  format has no JID, and inventing one would be a guess. Keyed on the
 *  chat name alone, so every month of one chat lands in one chat row.
 *
 *  The name is normalised before it is hashed — case, surrounding space
 *  and runs of whitespace inside it — because the operator types it by
 *  hand each time: "My  Group" and "My Group" are one chat, not two.
 *
 *  No migration for the earlier key (PR #11 hashed the month and the name
 *  together, so one chat had a key per month). The production store held 0
 *  import runs and 0 imported rows when this scheme was deployed
 *  (2026-12-06, read before the deploy), nothing deletes imported rows,
 *  so no backup holds any either, and a sweep could not tell an old-scheme
 *  row from a new one: a phone-named chat stores its name hashed. */
export function importChatJid(chatName: string): string {
  const key = chatName.trim().toLowerCase().replace(/\s+/g, " ").normalize("NFC");
  return `import:${sha256Hex(key).slice(0, 40)}`;
}

/** The size rules, for the route to apply on the parts' declared sizes
 *  before the handler copies a part out of the parsed body
 *  (`arrayBuffer()` / `text()`); the engine applies them again. They
 *  cannot run ahead of the framework's multipart parse: a part's size
 *  exists only after it, and the one thing a pre-parse hook could read —
 *  the total `Content-Length` — is absent on a chunked upload. What bounds
 *  memory before that point is Bun's own request limit (about 128 MB).
 *  Null when everything fits. */
export function uploadProblem(
  exportBytes: number,
  files: { filename: string; size: number }[],
): string | null {
  if (exportBytes > MAX_EXPORT_BYTES) return `The export text is larger than ${MAX_EXPORT_BYTES / 1024 / 1024} MB.`;
  if (files.length > MAX_MEDIA_FILES) return `At most ${MAX_MEDIA_FILES} media files per import.`;
  const big = files.find((f) => f.size > MAX_MEDIA_FILE_BYTES);
  if (big) return `Media file ${big.filename} is larger than ${MAX_MEDIA_FILE_BYTES / 1024 / 1024} MB.`;
  return null;
}

/** Filename matching is normalized: case and punctuation vary between the
 *  export marker and the downloaded file. */
function normFile(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

/** `media_type` as the rest of the store spells it. An unknown marker
 *  (iOS) takes the class of the file that was matched to it. */
function mediaTypeOf(media: ParsedMedia, pickedClass: MediaClass | null): string {
  const kind = media.kind.toLowerCase();
  if (kind === "image" || kind === "sticker") return "image";
  if (kind === "video" || kind === "gif") return "video";
  if (kind === "audio" || kind === "ptt") return "audio";
  if (kind === "document") return "document";
  // `media` / `attached`: the export did not say.
  if (pickedClass === "image" || pickedClass === "video" || pickedClass === "audio") return pickedClass;
  return "document";
}

/**
 * Import one chat export. Everything happens in one transaction: a failed
 * run stores nothing and its report is marked failed.
 */
export function importChatExport(db: Database, config: AppConfig, req: ImportRequest): ImportReport {
  const chatName = (req.chatName ?? "").trim();
  if (chatName === "") throw new ImportError("A chat name is required — it labels the chat row and the export.");
  const period = (req.period ?? "").trim();
  if (period !== "" && !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    throw new ImportError("Period must be a month like 2026-11.");
  }
  const problem = uploadProblem(
    Buffer.byteLength(req.text, "utf8"),
    req.media.map((f) => ({ filename: f.filename, size: f.bytes.byteLength })),
  );
  if (problem) throw new ImportError(problem);

  const parsed = parseExport(req.text, { dateOrder: req.dateOrder ?? "auto" });
  // The import never merges with a synced chat. Say so when the operator
  // is about to hold the same conversation twice under two chat rows.
  const storedChatName = maskPhoneName(chatName).value;
  const notes = [...parsed.notes];
  if (db.query("SELECT 1 FROM chats WHERE source = 'gowa' AND name = ? COLLATE NOCASE LIMIT 1").get(storedChatName)) {
    notes.push(
      "a chat synced from GOWA has this name: the import stays a separate chat and nothing is merged across the two sources",
    );
  }
  // Without a filter every month is imported. With one, rows outside it
  // are parked, so a filter the operator chose is honoured exactly.
  const inScope: ParsedMessage[] = [];
  const outside: { line: number; reason: string }[] = [];
  for (const m of parsed.messages) {
    if (period === "" || m.timestamp.slice(0, 7) === period) inScope.push(m);
    else {
      outside.push({
        line: m.line,
        reason: `message is dated ${m.timestamp.slice(0, 10)}, outside the chosen month ${period}`,
      });
    }
  }
  const spanMonths = [...new Set(inScope.map((m) => m.timestamp.slice(0, 7)))].sort();
  const span =
    spanMonths.length === 0 ? "" : spanMonths.length === 1 ? spanMonths[0]! : `${spanMonths[0]}..${spanMonths.at(-1)}`;

  const chatJid = importChatJid(chatName);
  const selfName = maskedName(req.selfName ?? "");

  // Media files in upload order, each with the class its own bytes or
  // name say it is. Tracked by index: two files may share a name.
  const files = req.media.map((f, index) => ({
    index,
    filename: f.filename,
    bytes: f.bytes,
    cls: classOfMime(sniffMime(f.bytes)) ?? classOfExtension(f.filename),
  }));
  const byName = new Map<string, number[]>();
  for (const f of files) {
    const key = normFile(f.filename);
    const list = byName.get(key);
    if (list) list.push(f.index);
    else byName.set(key, [f.index]);
  }
  const used: boolean[] = files.map(() => false);

  /** Pick the file for one placeholder: by name, else the first unused
   *  file of the placeholder's class (positional, time order). A file of
   *  another class is never attached in its place. */
  const pickMedia = (media: ParsedMedia): number | null => {
    if (media.filename) {
      const named = (byName.get(normFile(media.filename)) ?? []).find((i) => !used[i]);
      if (named !== undefined) {
        used[named] = true;
        return named;
      }
    }
    const want = classOfMedia(media.kind);
    const wantExt = media.filename ? extensionOf(media.filename) : "";
    // A named document prefers a file with the same extension, then any
    // document; everything else goes by class straight away.
    const passes: ("ext" | "class")[] = want === "document" && wantExt !== "" ? ["ext", "class"] : ["class"];
    for (const pass of passes) {
      for (const f of files) {
        if (used[f.index]) continue;
        if (pass === "ext" && extensionOf(f.filename) !== wantExt) continue;
        if (want !== null && f.cls !== want) continue;
        used[f.index] = true;
        return f.index;
      }
    }
    return null;
  };

  const runId = newId();
  const report: ImportReport = {
    run_id: runId,
    chat_jid_hash: sha256Hex(chatJid),
    chat_name: storedChatName,
    period: period === "" ? null : period,
    months: [],
    parsed: parsed.messages.length,
    imported: 0,
    duplicates: 0,
    system_lines: parsed.system.length,
    system: parsed.system.map((s) => ({ line: s.line })),
    parked: [...parsed.unparsed, ...outside],
    media: { matched: 0, stored: 0, unmatched: [] },
    notes,
  };
  const tally = new Map<string, number>();

  const storeMedia = mediaStorageEnabled(db);
  // Media files this run has created on disk. "A failed run stores
  // nothing" includes them: they are written inside the transaction, and
  // a rollback cannot reach the filesystem.
  const created: string[] = [];
  const run = db.transaction(() => {
    // `period` keeps the covered span so the run list can show it. The
    // upload's own file name is not stored: exports are often named after
    // the contact, which may be a phone number.
    db.query(
      `INSERT INTO import_runs (id, chat_jid, period, filename, status, parsed_messages, system_lines, notes)
       VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
    ).run(
      runId,
      chatJid,
      span,
      `txt sha256:${sha256Hex(req.text).slice(0, 16)} · ${Buffer.byteLength(req.text, "utf8")} bytes`,
      parsed.messages.length,
      parsed.system.length,
      JSON.stringify(notes),
    );

    db.query(
      `INSERT INTO chats (jid, name, is_group, source, backfill_done)
       VALUES (?, ?, 0, 'import', 1)
       ON CONFLICT(jid) DO UPDATE SET name = excluded.name`,
    ).run(chatJid, storedChatName);

    const exists = db.query("SELECT id FROM messages WHERE chat_jid = ? AND content_hash = ? LIMIT 1");
    const insert = db.query(
      `INSERT INTO messages (id, chat_jid, sender_jid, sender_name, content, media_type, filename,
         file_length, is_from_me, timestamp, source_device, source_account, source, content_hash)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'import', 'chat-export', 'import', ?)`,
    );

    // Which of the in-scope messages are already stored, and which of those
    // already have their file — decided before any file is picked. A
    // placeholder whose file is stored must not take one: it may be the
    // file a message still missing its own is waiting for.
    const contentHashOf = (m: ParsedMessage): string =>
      messageContentHash({
        timestamp: m.timestamp,
        // The exporting phone's owner is the same person whatever name the
        // operator typed this time, so own messages hash a fixed token:
        // re-importing with another (or no) self name is still a duplicate.
        senderName: m.fromMe ? "\u0000self" : maskedName(m.senderName),
        content: m.content,
        // The ATTACHMENT MARKER, not the uploaded file's name: the same
        // message on a re-upload may arrive with no media files, or the
        // operator may rename a file, and neither makes it a new message.
        filename: m.media ? `${m.media.kind}:${m.media.filename ?? ""}` : null,
      });
    const priorIds = new Map<number, string>();
    const keepsFile = new Set<number>();
    const hashes = inScope.map((m, i) => {
      const hash = contentHashOf(m);
      const prior = exists.get(chatJid, hash) as { id: string } | null;
      if (prior) {
        priorIds.set(i, prior.id);
        if (m.media && fileStoredFor(db, prior.id)) keepsFile.add(i);
      }
      return hash;
    });

    // A file whose name the export wrote belongs to the message that
    // named it. Reserve those first, so an unnamed placeholder (iOS
    // `<Media omitted>`) cannot take a named attachment's file by coming
    // first in time order. A message whose file is stored reserves nothing:
    // the name may be one two attachments share, and the other is missing.
    const reserved = new Map<number, number>();
    inScope.forEach((m, i) => {
      if (keepsFile.has(i)) return;
      const name = m.media?.filename;
      if (!name) return;
      const named = (byName.get(normFile(name)) ?? []).find((idx) => !used[idx]);
      if (named !== undefined) {
        used[named] = true;
        reserved.set(i, named);
      }
    });

    for (const [i, m] of inScope.entries()) {
      const month = m.timestamp.slice(0, 7);
      tally.set(month, (tally.get(month) ?? 0) + 1);
      // Stored already, file included. Whatever this upload carries for it
      // is accounted for after the loop, from the files left over.
      if (keepsFile.has(i)) {
        report.duplicates += 1;
        continue;
      }
      const senderName = m.fromMe ? selfName : maskedName(m.senderName);
      const media = m.media;
      const picked = media ? (reserved.get(i) ?? pickMedia(media)) : null;
      const file = picked === null ? null : files[picked]!;
      const filename = file?.filename ?? media?.filename ?? null;
      const hash = hashes[i]!;
      const priorId = priorIds.get(i) ?? null;
      if (priorId !== null) {
        report.duplicates += 1;
        // A stored row that has no file yet can still gain one from this upload.
        if (media && file) {
          report.media.matched += 1;
          if (storeMedia) {
            const stored = storeMediaFile(db, config, chatJid, priorId, file, media, created);
            if (stored) report.media.stored += 1;
          }
        }
        continue;
      }
      const messageId = newId();
      insert.run(
        messageId,
        chatJid,
        senderName,
        m.content,
        media ? mediaTypeOf(media, file?.cls ?? null) : "",
        filename,
        file ? file.bytes.byteLength : 0,
        m.fromMe ? 1 : 0,
        m.timestamp,
        hash,
      );
      report.imported += 1;
      if (media) {
        if (file) {
          report.media.matched += 1;
          if (storeMedia) {
            const stored = storeMediaFile(db, config, chatJid, messageId, file, media, created);
            if (stored) report.media.stored += 1;
          }
        } else {
          // A placeholder with no file: the message is real, the media is
          // listed as missing for the operator to supply by re-importing.
          db.query(
            `INSERT INTO media (message_id, mime, local_path, downloaded_at, fetch_state, error, bytes)
             VALUES (?, NULL, NULL, NULL, 'missing', 'no media file was uploaded for this placeholder', 0)
             ON CONFLICT(message_id) DO NOTHING`,
          ).run(messageId);
        }
      }
    }
    // Files left over once every message that needed one has been served
    // belong to placeholders whose file an earlier import stored. They are
    // counted as matched — that is what they are — and nothing is written.
    for (const i of keepsFile) {
      const media = inScope[i]!.media;
      if (media && pickMedia(media) !== null) report.media.matched += 1;
    }
    report.months = [...tally].sort(([a], [b]) => a.localeCompare(b)).map(([month, messages]) => ({ month, messages }));

    for (const f of files) {
      if (!used[f.index]) report.media.unmatched.push({ filename: f.filename, bytes: f.bytes.byteLength });
    }

    // Reasons and line numbers only. The line's text is message content:
    // it is never written to the store, not even for parked rows.
    for (const p of report.parked) {
      db.query("INSERT INTO import_run_items (run_id, kind, line, detail) VALUES (?, 'parked', ?, ?)").run(
        runId,
        p.line,
        p.reason.slice(0, 400),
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
  });
  try {
    run();
  } catch (error) {
    for (const path of created) removeQuietly(path);
    throw error;
  }

  opsLog(db, "chat_imported", {
    chatJid,
    detail: JSON.stringify({
      run: runId,
      months: report.months.map((m) => m.month),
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
 *  media row — and on `messages.media_path`, which exports read to say
 *  whether a file is stored. Uses the same path builder and MIME sniffing
 *  as GOWA files.
 *
 *  The file is written first: a full disk must fail the file, not leave
 *  half a row behind. That is why every path this call CREATES goes into
 *  `created` — the caller removes all of them if the run fails after this
 *  point — and why a file created here is removed again if its rows then
 *  cannot be written. The caller never asks this for a message whose file
 *  is already stored (see `fileStoredFor`), so a write is always a new
 *  message's file, or a late one for a placeholder that had none. Should
 *  the path exist anyway — a file left by a crashed run, with no row that
 *  says so — it is overwritten in place and is not this run's to remove. */
function storeMediaFile(
  db: Database,
  config: AppConfig,
  chatJid: string,
  messageId: string,
  file: { filename: string; bytes: Uint8Array; cls: MediaClass | null },
  media: ParsedMedia,
  created: string[],
): boolean {
  let target: string | null = null;
  let createdHere = false;
  try {
    const type = mediaTypeOf(media, file.cls);
    target = mediaPathFor(config, chatJid, messageId, file.filename, type);
    const dir = dirname(target);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Decided, and reported to the caller, BEFORE the write: a write that
    // fails half-way leaves a partial file, and that one is this run's too.
    createdHere = !existsSync(target);
    if (createdHere) created.push(target);
    writeFileSync(target, file.bytes, { mode: 0o600 });
    const mime = sniffMime(file.bytes) ?? "application/octet-stream";
    db.query(
      `INSERT INTO media (message_id, mime, local_path, downloaded_at, fetch_state, error, bytes)
       VALUES (?, ?, ?, ?, 'downloaded', NULL, ?)
       ON CONFLICT(message_id) DO UPDATE SET mime = excluded.mime, local_path = excluded.local_path,
         downloaded_at = excluded.downloaded_at, fetch_state = 'downloaded', error = NULL, bytes = excluded.bytes`,
    ).run(messageId, mime, target, nowIso(), file.bytes.byteLength);
    db.query("UPDATE messages SET media_path = ?, file_length = ? WHERE id = ?").run(
      target,
      file.bytes.byteLength,
      messageId,
    );
    return true;
  } catch {
    // The message row stays; the media row is recorded as failed so the
    // operator sees it in the report instead of a silent gap — and the
    // file just created does not stay on disk without a row for it.
    if (createdHere && target !== null) removeQuietly(target);
    // A file that was created here is gone, so the row must not point at
    // it. One that was already stored for the message is still there, so
    // its path is kept.
    db.query(
      `INSERT INTO media (message_id, mime, local_path, downloaded_at, fetch_state, error, bytes)
       VALUES (?, NULL, NULL, NULL, 'failed', 'could not write the uploaded file', 0)
       ON CONFLICT(message_id) DO UPDATE SET
         local_path = CASE WHEN ? THEN NULL ELSE local_path END,
         fetch_state = 'failed', error = 'could not write the uploaded file'`,
    ).run(messageId, createdHere ? 1 : 0);
    return false;
  }
}

/** True when the message's media row says a file is stored and the file is
 *  where the row says. Such a placeholder is left alone by a re-import. */
function fileStoredFor(db: Database, messageId: string): boolean {
  const row = db
    .query("SELECT local_path FROM media WHERE message_id = ? AND fetch_state = 'downloaded'")
    .get(messageId) as { local_path: string | null } | null;
  return row !== null && filePresent(row);
}

/** Remove a media file a failed run wrote. It must not hide the error that
 *  got us here: one that will not delete is reported and left. */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch (err) {
    console.error("[import] a media file the failed run wrote could not be removed:", err instanceof Error ? err.message : String(err));
  }
}
