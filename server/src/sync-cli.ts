// CLI: run one incremental sync, then exit.
//
//   bun run src/sync-cli.ts
//
// Intended scheduler hook (design §9.3): run every 3h while GOWA is
// connected. Do NOT create a cron here — the scheduler is a separate,
// approved step. A missed run is caught up once at the next
// opportunity; the sync itself dedupes by message id.
//
// Exit codes: 0 = sync succeeded (possibly with 0 new messages),
// 1 = GOWA unreachable / session disconnected (source_unavailable;
// the job is paused at its last checkpoint — reconnect GOWA and
// run again), 2 = any other failure.
import { loadConfig } from "./config";
import { openDb, runMigrations } from "./db";
import { runBackup } from "./backup";
import { runSync } from "./sync";

const config = loadConfig();
const db = openDb(config);
runMigrations(db, config, {
  onBeforeMigrate: () => runBackup(db, config, "before-migration"),
});

const result = await runSync(db, config);
console.log(JSON.stringify(result, null, 2));
db.close();
process.exit(result.ok ? 0 : result.error === "source_unavailable" || result.error === "source_disconnected" ? 1 : 2);
