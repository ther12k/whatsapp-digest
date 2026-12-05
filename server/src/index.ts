// WhatsApp Digest backend — entry point.
//
//   bun run src/index.ts          start the API + static frontend
//   bun run src/sync-cli.ts       run one incremental sync, then exit
//   bun run src/backup-cli.ts     take a dated database backup, then exit
//
// The server opens a COPY of the history database (DB_PATH, default
// server/data/history.db). It never opens the live
// ~/workspace/gowa-history/history.db in place.
import { loadConfig } from "./config";
import { openDb, runMigrations, schemaVersion } from "./db";
import { runBackup } from "./backup";
import { createApp } from "./app";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Today's date in Asia/Jakarta, YYYY-MM-DD — backup filenames are dated in WIB. */
function jakartaToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/**
 * Daily backup without a cron (a daily cron still needs operator
 * approval — see README/RUNBOOK): on server start, take a dated
 * backup if none exists for today yet. A restart therefore never
 * silently skips a day, and the manual endpoint/button covers the
 * rest. Failures are logged, never fatal — the server still starts.
 */
function ensureDailyBackup(db: ReturnType<typeof openDb>, config: ReturnType<typeof loadConfig>): void {
  try {
    const today = jakartaToday();
    const existing = existsSync(config.backupDir)
      ? readdirSync(config.backupDir).some((f) => f.startsWith(`digest-${today}-`))
      : false;
    if (existing) {
      console.log(`[backup] a dated backup already exists for ${today}; skipping startup backup`);
      return;
    }
    const result = runBackup(db, config, "daily-startup");
    console.log(`[backup] startup backup for ${today}: ${result.filename}`);
  } catch (err) {
    console.warn("[backup] startup backup failed (server still starting):", err instanceof Error ? err.message : String(err));
  }
}

const config = loadConfig();
const db = openDb(config);

const { applied, version } = runMigrations(db, config, {
  onBeforeMigrate: () => runBackup(db, config, "before-migration"),
});
if (applied.length > 0) {
  console.log(`[db] schema now at v${version} (applied: ${applied.join(", ")})`);
} else {
  console.log(`[db] schema v${version}, no pending migrations`);
}

// Daily backup on start if none exists for today (no cron — see ensureDailyBackup).
ensureDailyBackup(db, config);

const app = createApp(config, db);
// Bind loopback only: the app is reached through Nginx Proxy Manager on
// the tailnet; it must never listen on a public interface.
app.listen({ port: config.port, hostname: "127.0.0.1" });

const frontendBuilt = existsSync(join(config.frontendDir, "index.html"));
console.log(`[server] WhatsApp Digest backend listening on http://127.0.0.1:${config.port}`);
console.log(`[server] db: ${config.dbPath} (schema v${schemaVersion(db)})`);
console.log(`[server] gowa: ${config.gowaBaseUrl}`);
console.log(
  `[server] frontend: ${frontendBuilt ? `serving built UI from ${config.frontendDir}` : "NOT BUILT — pages answer 503 until `npm run build` runs in the repo root"}`,
);
if (config.sessionSecretIsEphemeral) {
  console.warn("[server] WARNING: ephemeral session secret — set APP_SESSION_SECRET for real use.");
}
