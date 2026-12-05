// Backend for the browser smoke tests.
//
// Starts the real app (server/src/app.ts) on a random loopback port against
// a fresh temp SQLite file seeded with the fictional fixtures, with the same
// production settings the deployed service uses (Secure cookie off because
// this is plain HTTP on loopback). Prints one JSON line so the Playwright
// test can read the base URL, then stays up until killed.
//
// Nothing real is touched: no history.db, no GOWA, no model endpoint.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runMigrations } from "../../server/src/db";
import { createApp } from "../../server/src/app";
import { seedSmokeFixture, testConfig } from "../../server/test/fixtures";

const dir = mkdtempSync(join(tmpdir(), "wd-browser-smoke-"));
const config = testConfig(dir, {
  env: "test",
  gowaBaseUrl: "http://127.0.0.1:1",
  frontendDir: join(import.meta.dir, "..", "..", "dist"),
});
const db = openDb(config);
runMigrations(db, config);
seedSmokeFixture(db);

const app = createApp(config, db);
app.listen({ port: 0, hostname: "127.0.0.1" });
const port = app.server!.port;

// Stop cleanly and remove the temp directory — this server is killed by
// the Playwright afterAll on every run, and one SQLite dir per run is
// exactly the litter a smoke suite must not leave in /tmp.
const shutdown = () => {
  try {
    app.stop();
  } finally {
    try {
      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } finally {
        process.exit(0);
      }
    }
  }
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// The smoke test reads this line to get the URL. Keep it a single line.
console.log(JSON.stringify({ base: `http://127.0.0.1:${port}`, password: "synthetic-browser-smoke-pw" }));
