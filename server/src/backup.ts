// Backup: dated, consistent SQLite copies (design doc §9.2).
//
// A backup is a consistent copy, not a raw file copy of a live WAL
// database: VACUUM INTO includes committed WAL content and opens
// cleanly on its own.
//
// Media files are NOT inside the .db, and for a file WhatsApp no longer
// serves they are the only copy that will ever exist — so a database-only
// backup would silently lose them. Each backup therefore also copies the
// media tree next to the .db as `<same name>-media/`. The order matters:
// the database snapshot is taken first, the media copy second. A file is
// always written before its row, so the worst case is an extra file with
// no row in the snapshot (harmless), never a row with no file.
//
// `GET /api/export/backup` still downloads the .db on its own; the media
// copy stays in BACKUP_DIR on the server and the endpoint says so.
import type { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "./config";
import { nowIso, opsLog } from "./db";
import { mediaRoot } from "./media";

export interface BackupResult {
  path: string;
  filename: string;
  reason: string;
  takenAt: string;
  /** Media files under data/media at backup time (count, bytes). */
  mediaFiles: number;
  mediaBytes: number;
  /** Backup-directory copy of the media tree, or null when there are no
   *  media files. Sibling of `path`, named `<db name>-media`. */
  mediaPath: string | null;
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

/** Same idea for the sibling media directory: never merge into an older
 *  backup's media tree. */
function uniqueMediaPath(dbBackupPath: string): string {
  const base = dbBackupPath.replace(/\.db$/, "") + "-media";
  let path = base;
  let n = 2;
  while (existsSync(path)) {
    path = `${base}-${n}`;
    n += 1;
  }
  return path;
}

function mediaStats(mediaDir: string): { files: number; bytes: number } {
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

  // Media copy AFTER the database snapshot (see the header for why).
  const sourceMediaDir = mediaRoot(config);
  const media = mediaStats(sourceMediaDir);
  let mediaPath: string | null = null;
  if (media.files > 0) {
    mediaPath = uniqueMediaPath(path);
    cpSync(sourceMediaDir, mediaPath, { recursive: true });
  }
  const result: BackupResult = {
    path,
    filename: path.split("/").pop() ?? filename,
    reason,
    takenAt: nowIso(),
    mediaFiles: media.files,
    mediaBytes: media.bytes,
    mediaPath,
  };
  opsLog(db, "backup_created", {
    detail: JSON.stringify({
      file: filename,
      reason,
      media_files: media.files,
      media_bytes: media.bytes,
      media_copy: mediaPath ? mediaPath.split("/").pop() : null,
      note: "media files are not inside the .db; the media tree is copied next to the backup (see §9.2)",
    }),
  });
  return result;
}
