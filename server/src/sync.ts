// Sync worker: pull new messages from GOWA into SQLite using
// sync_state checkpoints (design doc §3.1, §9.1, §9.3).
//
// Rules enforced here:
// - Read-only GOWA calls only (the 6 in gowa.ts; #6 is the recorded
//   media-download addition — no send/pairing/group mutation).
// - If GOWA is unreachable or logged out, NOTHING is marked synced:
//   the job moves to `paused` with reason `source_disconnected`,
//   batches already written stay written, the partial batch in
//   flight is not counted, and the run returns source_unavailable.
//   Nothing loops retrying against a dead session.
// - On reconnect, a later run resumes from the stored checkpoint
//   (messages dedupe by id, so re-pulls are harmless).
// - A month is never auto-closed here. This worker only syncs.
// - Backfill of older history (POST /chat/:jid/history) is NOT used:
//   it is outside the §3.3 allowlist, so sync pulls only what
//   GET /chat/:jid/messages returns (recent messages). Older history
//   already in the store stays untouched.
// - Media: after a batch is stored, each media message without a
//   stored file is downloaded through GOWA into <DB dir>/media and
//   recorded in the `media` table. A source-expired file (WhatsApp
//   answers 410/403) is recorded once as `expired` and not retried on
//   every run. Media failures never fail the message sync.
import type { Database } from "bun:sqlite";
import type { AppConfig } from "./config";
import { messageContentHash, newId, nowIso, opsLog } from "./db";
import { GowaClient, GowaUnavailable } from "./gowa";
import { countPendingMedia, fetchPendingMedia, pendingMediaRows, startMediaFetch, type MediaFetchCounts } from "./media";

export interface SyncChatResult {
  chatJid: string;
  chatName: string | null;
  fetched: number;
  inserted: number;
  status: string;
  note: string | null;
}

export interface SyncResult {
  ok: boolean;
  jobId: string;
  error?: "source_unavailable" | "source_disconnected" | "lease_held" | "failed";
  errorDetail?: string;
  chats: SyncChatResult[];
  totalFetched: number;
  totalInserted: number;
  media: MediaFetchCounts & {
    /** Voice notes in the store — listed only in v1, never fetched. */
    voice_notes: number;
    /** True when the bulk file fetch continues in the background after
     *  this response (the API path). Counts are then still zero. */
    background: boolean;
  };
  finishedAt: string;
}

export type SyncMediaMode = "foreground" | "background";

export interface SyncOptions {
  /** `foreground` (CLI) fetches every missing file before returning.
   *  `background` (API) starts the fetch and returns at once, because one
   *  source-expired file costs the gateway a fixed ~30 s — longer than the
   *  reverse-proxy read timeout. */
  media?: SyncMediaMode;
}

const SYNC_LEASE_SCOPE = "sync:all";
const SYNC_LEASE_TTL_MS = 10 * 60 * 1000;
const WORKER_ID = "digest-worker-1";

const INSERT_MESSAGE = `INSERT OR IGNORE INTO messages
  (id, chat_jid, sender_jid, sender_name, content, media_type, filename,
   media_path, file_length, is_from_me, timestamp, source_device, source_account, fetched_at,
   source, content_hash)
  VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'main', 'Kira', ?, 'gowa', ?)`;

function acquireLease(db: Database): boolean {
  const now = nowIso();
  const expiresAt = new Date(Date.now() + SYNC_LEASE_TTL_MS).toISOString();
  const existing = db.query("SELECT expires_at AS expiresAt FROM worker_leases WHERE scope = ?").get(SYNC_LEASE_SCOPE) as
    | { expiresAt: string }
    | null;
  if (existing && new Date(existing.expiresAt).getTime() > Date.now()) return false;
  db.query(
    `INSERT INTO worker_leases (scope, holder_id, acquired_at, expires_at, heartbeat_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(scope) DO UPDATE SET holder_id = excluded.holder_id,
       acquired_at = excluded.acquired_at, expires_at = excluded.expires_at,
       heartbeat_at = excluded.heartbeat_at`,
  ).run(SYNC_LEASE_SCOPE, WORKER_ID, now, expiresAt, now);
  return true;
}

function releaseLease(db: Database): void {
  db.query("DELETE FROM worker_leases WHERE scope = ?").run(SYNC_LEASE_SCOPE);
}

function failJob(db: Database, jobId: string, status: string, errorCode: string, detail: string): void {
  db.query(
    "UPDATE digest_jobs SET status = ?, error_code = ?, error_detail = ?, finished_at = ? WHERE id = ?",
  ).run(status, errorCode, detail, nowIso(), jobId);
}

export async function runSync(
  db: Database,
  config: AppConfig,
  gowa?: GowaClient,
  opts: SyncOptions = {},
): Promise<SyncResult> {
  const client = gowa ?? new GowaClient(config);
  const jobId = newId();
  db.query(
    `INSERT INTO digest_jobs (id, kind, status, attempt, max_attempts, started_at)
     VALUES (?, 'sync', 'running', 1, 3, ?)`,
  ).run(jobId, nowIso());
  opsLog(db, "sync_started", { jobId });

  const finish = (result: Omit<SyncResult, "jobId" | "finishedAt" | "media"> & Partial<Pick<SyncResult, "media">>): SyncResult => ({
    jobId,
    finishedAt: nowIso(),
    media: result.media ?? {
      attempted: 0, downloaded: 0, expired: 0, failed: 0, remaining: 0, aborted: false, voice_notes: 0, background: false,
    },
    ...result,
  });

  if (!acquireLease(db)) {
    const detail = "Another sync is already running (lease held).";
    failJob(db, jobId, "cancelled", "lease_held", detail);
    opsLog(db, "sync_skipped_lease_held", { jobId, level: "warn", detail });
    return finish({ ok: false, error: "lease_held", errorDetail: detail, chats: [], totalFetched: 0, totalInserted: 0 });
  }

  try {
    // 1. Connection status first — a disconnect pauses, never fakes a sync (§9.1).
    let status;
    try {
      status = await client.status();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      failJob(db, jobId, "paused", "source_disconnected", detail);
      db.query("UPDATE accounts SET is_connected = 0 WHERE device = 'main'").run();
      opsLog(db, "sync_paused_source_disconnected", { jobId, level: "warn", detail });
      return finish({
        ok: false,
        error: "source_unavailable",
        errorDetail: detail,
        chats: [],
        totalFetched: 0,
        totalInserted: 0,
      });
    }
    if (!status.isLoggedIn) {
      const detail = "GOWA reports the WhatsApp session is not logged in.";
      failJob(db, jobId, "paused", "source_disconnected", detail);
      db.query("UPDATE accounts SET is_connected = 0 WHERE device = 'main'").run();
      opsLog(db, "sync_paused_source_disconnected", { jobId, level: "warn", detail });
      return finish({
        ok: false,
        error: "source_disconnected",
        errorDetail: detail,
        chats: [],
        totalFetched: 0,
        totalInserted: 0,
      });
    }
    db.query("UPDATE accounts SET is_connected = 1, last_seen = ? WHERE device = 'main'").run(nowIso());

    // 2. Reconcile the chat list (upsert from GOWA, never delete).
    let gowaChats: Awaited<ReturnType<GowaClient["listChats"]>> = [];
    try {
      gowaChats = await client.listChats();
    } catch (err) {
      opsLog(db, "sync_chat_list_failed", {
        jobId,
        level: "warn",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
    for (const c of gowaChats) {
      db.query(
        `INSERT INTO chats (jid, name, is_group, last_message_time)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET name = excluded.name, is_group = excluded.is_group,
           last_message_time = COALESCE(excluded.last_message_time, chats.last_message_time)`,
      ).run(c.jid, c.name, c.isGroup ? 1 : 0, c.lastMessageTime ?? null);
      db.query(
        "INSERT OR IGNORE INTO sync_state (chat_jid, status) VALUES (?, 'waiting_anchor')",
      ).run(c.jid);
    }

    // 3. Pull recent messages per chat, newest-to-oldest is GOWA's
    //    order; INSERT OR IGNORE dedupes by message id.
    //    Only chats that came from GOWA. The `chats` table also holds
    //    imported chats (source = 'import', a derived key GOWA has never
    //    seen): asking GOWA for those is a wasted request per chat per
    //    sync, and a failure if GOWA rejects the key.
    const chatRows = db
      .query("SELECT jid, name, is_group AS isGroup FROM chats WHERE source = 'gowa' ORDER BY jid")
      .all() as {
      jid: string;
      name: string | null;
      isGroup: number;
    }[];
    const results: SyncChatResult[] = [];
    let totalFetched = 0;
    let totalInserted = 0;

    const insert = db.query(INSERT_MESSAGE);
    for (const chat of chatRows) {
      const state = db.query("SELECT status, oldest_fetched_id AS oldestId FROM sync_state WHERE chat_jid = ?").get(
        chat.jid,
      ) as { status: string; oldestId: string | null } | null;
      if (state?.status === "waiting_anchor") {
        // No stored message to anchor on; GOWA's message list still
        // returns recent messages, so a pull can create the anchor.
        // If GOWA returns nothing, the chat stays waiting_anchor.
      }
      db.query("UPDATE sync_state SET status = 'pulling', updated_at = ? WHERE chat_jid = ?").run(nowIso(), chat.jid);
      let fetched = 0;
      let inserted = 0;
      let note: string | null = null;
      let finalStatus = "done";
      try {
        const messages = await client.getChatMessages(chat.jid, 100);
        fetched = messages.length;
        const insertMany = db.transaction((msgs: typeof messages) => {
          let n = 0;
          for (const m of msgs) {
            const r = insert.run(
              m.id,
              m.chatJid,
              m.senderJid,
              m.senderName,
              m.content,
              m.mediaType,
              m.filename,
              m.fileLength,
              m.isFromMe ? 1 : 0,
              m.timestamp,
              nowIso(),
              messageContentHash({
                timestamp: m.timestamp,
                senderName: m.senderName,
                senderJid: m.senderJid,
                content: m.content,
                filename: m.filename,
              }),
            );
            n += r.changes;
          }
          return n;
        });
        inserted = insertMany(messages);
        const counts = db.query(
          "SELECT COUNT(*) AS c, MIN(timestamp) AS earliest, MAX(timestamp) AS latest FROM messages WHERE chat_jid = ?",
        ).get(chat.jid) as { c: number; earliest: string | null; latest: string | null };
        db.query(
          `UPDATE sync_state SET status = 'done', last_batch_count = ?, note = ?, updated_at = ? WHERE chat_jid = ?`,
        ).run(fetched, counts.c > 0 ? null : "no messages returned by GOWA", nowIso(), chat.jid);
        db.query(
          "UPDATE chats SET last_message_time = ?, earliest_message_time = ? WHERE jid = ?",
        ).run(counts.latest, counts.earliest, chat.jid);
        if (counts.c === 0) note = "no messages returned by GOWA";
      } catch (err) {
        // One chat failing must not abort the others; the job records
        // the failure and the chat keeps its last checkpoint.
        note = err instanceof Error ? err.message : String(err);
        finalStatus = "blocked";
        db.query("UPDATE sync_state SET status = 'blocked', note = ?, updated_at = ? WHERE chat_jid = ?").run(
          note,
          nowIso(),
          chat.jid,
        );
        opsLog(db, "sync_chat_failed", { jobId, chatJid: chat.jid, level: "warn", detail: note });
      }
      totalFetched += fetched;
      totalInserted += inserted;
      results.push({ chatJid: chat.jid, chatName: chat.name, fetched, inserted, status: finalStatus, note });
    }

    // 4. Refresh group participants for group chats (best effort).
    for (const chat of chatRows.filter((c) => c.isGroup === 1)) {
      try {
        const parts = await client.groupParticipants(chat.jid);
        const upsert = db.transaction((ps: typeof parts) => {
          for (const p of ps) {
            db.query(
              `INSERT INTO participants (chat_jid, sender_jid, sender_name) VALUES (?, ?, ?)
               ON CONFLICT(chat_jid, sender_jid) DO UPDATE SET sender_name = excluded.sender_name`,
            ).run(chat.jid, p.jid, p.name);
          }
        });
        upsert(parts);
      } catch (err) {
        opsLog(db, "sync_participants_failed", {
          jobId,
          chatJid: chat.jid,
          level: "warn",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 5. Media: store any media file the archive references but does not
    //    hold yet. Runs after message rows exist so a media row always
    //    has its message to point at. A failure (or a source-expired
    //    file) is recorded on the media row; it never fails the sync.
    //    Foreground (CLI) waits for every file. Background (API) starts
    //    the fetch and returns: one source-expired file costs the gateway
    //    a fixed ~30 s, longer than the reverse-proxy read timeout, so a
    //    synchronous media step could turn a healthy sync into a 504.
    const voiceNotes = (
      db.query("SELECT COUNT(*) AS c FROM messages WHERE media_type IN ('audio', 'ptt')").get() as { c: number }
    ).c;
    const pendingBefore = pendingMediaRows(db).length;
    let media: SyncResult["media"];
    if ((opts.media ?? "foreground") === "background") {
      const started = startMediaFetch(db, config, client);
      media = {
        attempted: 0, downloaded: 0, expired: 0, failed: 0,
        remaining: started.started ? pendingBefore : countPendingMedia(db),
        aborted: false, voice_notes: voiceNotes, background: started.started,
      };
    } else {
      const fetched = await fetchPendingMedia(db, config, client);
      media = { ...fetched, voice_notes: voiceNotes, background: false };
    }

    // 6. Inventory snapshot (design §2.4) + job success.
    for (const r of results) {
      const counts = db.query(
        "SELECT COUNT(*) AS c, MIN(timestamp) AS earliest, MAX(timestamp) AS latest FROM messages WHERE chat_jid = ?",
      ).get(r.chatJid) as { c: number; earliest: string | null; latest: string | null };
      db.query(
        `INSERT INTO inventory_snapshots (id, chat_jid, stored_message_count, stored_earliest_at, stored_latest_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(newId(), r.chatJid, counts.c, counts.earliest, counts.latest);
    }
    db.query("UPDATE digest_jobs SET status = 'succeeded', finished_at = ? WHERE id = ?").run(nowIso(), jobId);
    opsLog(db, "sync_succeeded", {
      jobId,
      detail: JSON.stringify({ total_fetched: totalFetched, total_inserted: totalInserted, media }),
    });
    return finish({ ok: true, chats: results, totalFetched, totalInserted, media });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const code = err instanceof GowaUnavailable ? "source_disconnected" : "failed";
    failJob(db, jobId, code === "source_disconnected" ? "paused" : "failed", code, detail);
    opsLog(db, "sync_failed", { jobId, level: "error", detail });
    return finish({ ok: false, error: code, errorDetail: detail, chats: [], totalFetched: 0, totalInserted: 0 });
  } finally {
    releaseLease(db);
  }
}
