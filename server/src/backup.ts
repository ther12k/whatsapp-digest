// Backup: dated, consistent SQLite copies (design doc §9.2).
//
// A backup is a consistent copy, not a raw file copy of a live WAL
// database: VACUUM INTO includes committed WAL content and opens
// cleanly on its own. Media files are NOT inside the .db — the backup
// run records the media file count and total size in ops_log so a
// short media restore is detectable. A combined DB + media backup is
// the intended end state; v1 copies the database only and says so.
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "./config";
import { nowIso, opsLog } from "./db";

export interface BackupResult {
  path: string;
  filename: string;
  reason: string;
  takenAt: string;
  /** Media files under data/media at backup time (count, bytes). */
  mediaFiles: number;
  mediaBytes: number;
}

export function backupFilename(reason: string, at = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  const safeReason = reason.replace(/[^a-z0-9-]+/gi, "-").toLowerCase();
  return `digest-${stamp}-${safeReason}.db`;
}

/** Pick a non-existing path in the backup dir (VACUUM INTO refuses
 *  to overwrite). Same-second repeats get a -2, -3 suffix. */
function uniqueBackupPath(dir: string, filename: string): string {
  let path = join(dir, filename);
  let n = 2;
  while (existsSync(path)) {
    path = join(dir, filename.replace(/\.db$/, `-${n}.db`));
    n += 1;
  }
  return path;
}

function mediaStats(dbPath: string): { files: number; bytes: number } {
  // Media lives under <db dir>/media/<chat>/<id>-<filename> (§2.6).
  // Also honour a MEDIA_DIR env override for deployments.
  const mediaDir = process.env.MEDIA_DIR ?? join(dbPath, "..", "media");
  let files = 0;
  let bytes = 0;
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        files += 1;
        bytes += statSync(full).size;
      }
    }
  };
  walk(mediaDir);
  return { files, bytes };
}

/**
 * Take a dated backup of the live database via VACUUM INTO.
 * Must NOT be called inside a transaction (SQLite forbids it).
 * The destination directory is created if needed. Returns the
 * backup metadata; throws if the copy fails (callers must not
 * proceed with a migration / month close after a failed backup).
 */
export function runBackup(db: Database, config: AppConfig, reason: string): BackupResult {
  mkdirSync(config.backupDir, { recursive: true });
  const filename = backupFilename(reason);
  const path = uniqueBackupPath(config.backupDir, filename);

  // Checkpoint the WAL so committed content is in the main file,
  // then take a consistent copy.
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.query("VACUUM INTO ?").run(path);

  const media = mediaStats(config.dbPath);
  const result: BackupResult = {
    path,
    filename: path.split("/").pop() ?? filename,
    reason,
    takenAt: nowIso(),
    mediaFiles: media.files,
    mediaBytes: media.bytes,
  };
  opsLog(db, "backup_created", {
    detail: JSON.stringify({
      file: filename,
      reason,
      media_files: media.files,
      media_bytes: media.bytes,
      note: "database only; media files are not inside the .db (see §9.2)",
    }),
  });
  return result;
}
