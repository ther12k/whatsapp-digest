// CLI: take a dated database backup, then exit.
//
//   bun run src/backup-cli.ts [reason]
//
// The backup is a consistent copy via VACUUM INTO (not a raw WAL
// file copy) into BACKUP_DIR (default server/backups/), named
// digest-YYYY-MM-DD-HHMM-<reason>.db. Media files are NOT inside
// the .db — the same run copies data/media/ next to it as
// digest-...-media/ (printed as mediaPath). Exit 0 on success,
// 1 on failure (a failed backup must block the migration / month
// close that asked for it).
import { loadConfig } from "./config";
import { openDb, runMigrations } from "./db";
import { runBackup } from "./backup";

const config = loadConfig();
const db = openDb(config);
runMigrations(db, config, {
  onBeforeMigrate: () => runBackup(db, config, "before-migration"),
});

const reason = process.argv[2] ?? "manual";
try {
  const result = runBackup(db, config, reason);
  console.log(JSON.stringify(result, null, 2));
  console.log(
    result.mediaPath
      ? `Media copy: ${result.mediaPath} (${result.mediaFiles} files, ${result.mediaBytes} bytes) — restore it as data/media/ next to the .db.`
      : "No media files to copy.",
  );
  db.close();
  process.exit(0);
} catch (err) {
  console.error("Backup FAILED:", err instanceof Error ? err.message : String(err));
  db.close();
  process.exit(1);
}
