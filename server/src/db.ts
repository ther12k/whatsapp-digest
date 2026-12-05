// SQLite access: open, WAL mode, numbered migrations, ops_log.
//
// Design doc §2.5: numbered SQL migrations run in order, each in a
// transaction; schema_migrations records version + applied time; the
// app refuses to start on an unknown future version. §9.2: a dated
// backup is taken before a migration runs on a non-empty database —
// see backup.ts; runMigrations() calls it when there is anything to
// migrate and the file already holds data.
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppConfig } from "./config";

export type Db = Database;

const KNOWN_MIGRATIONS = 11; // 0001..0011 in src/migrations/

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Hash a JID for ops_log / exports (design §2.4, §6): a hash of a
 *  phone-number JID is a pseudonym, not anonymisation — it only
 *  reduces casual disclosure. */
export function hashJid(jid: string | null | undefined): string | null {
  return jid ? sha256Hex(jid) : null;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function openDb(config: AppConfig): Database {
  mkdirSync(dirname(config.dbPath), { recursive: true });
  const db = new Database(config.dbPath, { create: true });
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA foreign_keys=ON;");
  db.exec("PRAGMA busy_timeout=5000;");
  return db;
}

export function schemaVersion(db: Database): number {
  const row = db
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
    .get() as { name: string } | null;
  if (!row) return 0;
  const v = db.query("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null };
  return v.v ?? 0;
}

export function listMigrationFiles(): string[] {
  const dir = join(import.meta.dir, "migrations");
  return readdirSync(dir)
    .filter((f) => /^\d{4}-.*\.sql$/.test(f))
    .sort();
}

/** Apply pending migrations in order. Before the first pending
 *  migration on a database that already holds messages, the caller
 *  takes a dated backup via onBeforeMigrate; the migration does not
 *  run if that callback throws (§9.2). */
export function runMigrations(
  db: Database,
  config: AppConfig,
  opts: { onBeforeMigrate?: () => void } = {},
): { applied: number[]; version: number } {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version INTEGER PRIMARY KEY,
       applied_at TEXT DEFAULT (datetime('now'))
     )`,
  );
  const current = schemaVersion(db);
  if (current > KNOWN_MIGRATIONS) {
    throw new Error(
      `Database schema version ${current} is newer than this build knows (${KNOWN_MIGRATIONS}). Refusing to start.`,
    );
  }
  const files = listMigrationFiles();
  const pending = files.filter((f) => Number(f.slice(0, 4)) > current);
  if (pending.length === 0) {
    alignCoreColumns(db);
    return { applied: [], version: current };
  }

  const hasMessagesTable = db
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'")
    .get();
  const messageCount = hasMessagesTable
    ? (db.query("SELECT COUNT(*) AS c FROM messages").get() as { c: number } | null)?.c ?? 0
    : 0;
  if (messageCount > 0) {
    // A dated backup before the migration transaction starts (§9.2).
    opts.onBeforeMigrate?.();
  }

  const applied: number[] = [];
  for (const file of pending) {
    const version = Number(file.slice(0, 4));
    const sql = readFileSync(join(import.meta.dir, "migrations", file), "utf8");
    db.transaction(() => {
      db.exec(sql);
      db.query("INSERT INTO schema_migrations (version) VALUES (?)").run(version);
    })();
    applied.push(version);
    console.log(`[db] migration ${file} applied`);
  }
  alignCoreColumns(db);
  backfillContentHashes(db);
  return { applied, version: schemaVersion(db) };
}

/** Stable identity for one message, shared by the GOWA sync and the
 *  chat-export importer: timestamp, sender, body and attachment name.
 *  The message id is NOT part of it — an export row has no GOWA id, so the
 *  id can never be the dedup key across the two sources. */
export function messageContentHash(m: {
  timestamp: string | null;
  senderName: string | null;
  senderJid?: string | null;
  content: string | null;
  filename?: string | null;
}): string {
  const norm = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ");
  return sha256Hex(
    [norm(m.timestamp), norm(m.senderName) || norm(m.senderJid), norm(m.content), norm(m.filename)].join("\u0001"),
  );
}

/** Fill content_hash for rows that predate migration 0011 (and any row a
 *  future insert forgets). Derived data only; runs once while any row is
 *  NULL, then is a single COUNT query. */
export function backfillContentHashes(db: Database): number {
  const hasColumn = (db.query("PRAGMA table_info(messages)").all() as { name: string }[]).some(
    (c) => c.name === "content_hash",
  );
  if (!hasColumn) return 0;
  const missing = db.query("SELECT COUNT(*) AS c FROM messages WHERE content_hash IS NULL").get() as { c: number };
  if (missing.c === 0) return 0;
  const rows = db
    .query("SELECT id, timestamp, sender_name, sender_jid, content, filename FROM messages WHERE content_hash IS NULL")
    .all() as {
    id: string;
    timestamp: string | null;
    sender_name: string | null;
    sender_jid: string | null;
    content: string | null;
    filename: string | null;
  }[];
  const update = db.query("UPDATE messages SET content_hash = ? WHERE id = ?");
  db.transaction(() => {
    for (const r of rows) {
      update.run(
        messageContentHash({
          timestamp: r.timestamp,
          senderName: r.sender_name,
          senderJid: r.sender_jid,
          content: r.content,
          filename: r.filename,
        }),
        r.id,
      );
    }
  })();
  console.log(`[db] content_hash backfilled for ${rows.length} message(s)`);
  return rows.length;
}

/**
 * The live history store drifted from schema.sql: its `chats` table
 * was created before `earliest_message_time` and `backfill_done`
 * were added to the schema file, so CREATE TABLE IF NOT EXISTS in
 * 0001 does not add them. This step adds any missing core column
 * (declared in schema.sql, absent in the file) with ALTER TABLE —
 * additive only, never rewrites data. Logged when it changes
 * anything, so the drift stays visible.
 */
const CORE_COLUMNS: { table: string; column: string; ddl: string }[] = [
  { table: "chats", column: "earliest_message_time", ddl: "TEXT" },
  { table: "chats", column: "backfill_done", ddl: "INTEGER NOT NULL DEFAULT 0" },
];

export function alignCoreColumns(db: Database): string[] {
  const added: string[] = [];
  for (const { table, column, ddl } of CORE_COLUMNS) {
    const exists = db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!exists.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
      added.push(`${table}.${column}`);
      console.log(`[db] aligned live store: added missing column ${table}.${column}`);
    }
  }
  return added;
}

/** Append-only operational log. chat_jid is stored hashed (§2.4).
 *  Tolerates being called before migration 0005 creates the table
 *  (e.g. the pre-migration backup): in that case the event is only
 *  written to the console, never lost silently as an exception. */
export function opsLog(
  db: Database,
  event: string,
  opts: { level?: "info" | "warn" | "error"; chatJid?: string | null; jobId?: string | null; detail?: string } = {},
): void {
  try {
    db.query(
      "INSERT INTO ops_log (id, at, level, event, chat_jid, job_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      randomUUID(),
      nowIso(),
      opts.level ?? "info",
      event,
      hashJid(opts.chatJid ?? null),
      opts.jobId ?? null,
      opts.detail ?? null,
    );
  } catch (err) {
    if (err instanceof Error && /no such table: ops_log/.test(err.message)) {
      console.warn(`[ops_log] table not yet migrated; event not stored: ${event}`);
      return;
    }
    throw err;
  }
}

export function newId(): string {
  return randomUUID();
}

/** Jakarta (Asia/Jakarta, UTC+7) calendar month of a stored message
 *  timestamp. Stored timestamps carry a +07:00 offset, so the date
 *  part as written IS the Jakarta wall date (e.g. a message stamped
 *  2026-12-01T09:22:50+07:00 belongs to December). */
export function jakartaMonth(timestamp: string): string {
  const m = /^(\d{4})-(\d{2})-\d{2}T/.exec(timestamp);
  if (m) return `${m[1]}-${m[2]}`;
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return "unknown";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
  }).format(d).slice(0, 7);
}
