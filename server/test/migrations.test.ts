import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBackup } from "../src/backup";
import { openDb, runMigrations, schemaVersion } from "../src/db";
import { GROUP_JID, seedSmokeFixture, testConfig } from "./fixtures";

describe("database migrations", () => {
  test("fresh database migrates without a backup and rerunning is a no-op", () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-migration-empty-"));
    const config = testConfig(dir);
    const db = openDb(config);
    try {
      let backupCalls = 0;
      const onBeforeMigrate = () => { backupCalls += 1; };
      expect(schemaVersion(db)).toBe(0);
      expect(runMigrations(db, config, { onBeforeMigrate })).toEqual({ applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], version: 11 });
      expect(schemaVersion(db)).toBe(11);
      expect(runMigrations(db, config, { onBeforeMigrate })).toEqual({ applied: [], version: 11 });
      expect(backupCalls).toBe(0);
      expect((db.query("SELECT COUNT(*) AS count FROM messages").get() as { count: number }).count).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("populated database is backed up before pending migration and keeps its messages", () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-migration-populated-"));
    const config = testConfig(dir);
    const db = openDb(config);
    try {
      runMigrations(db, config);
      seedSmokeFixture(db);
      // Recreate a v6 database by removing the v7-, v8-, v9- and v10-only
      // additions.
      db.exec("DROP TABLE app_settings; DELETE FROM schema_migrations WHERE version IN (7, 8, 9, 10, 11);");
      db.exec("ALTER TABLE media DROP COLUMN fetch_state; ALTER TABLE media DROP COLUMN error; ALTER TABLE media DROP COLUMN bytes;");
      db.exec("ALTER TABLE digest_jobs DROP COLUMN chat_jid; ALTER TABLE digest_jobs DROP COLUMN period; ALTER TABLE digest_jobs DROP COLUMN provider; ALTER TABLE digest_jobs DROP COLUMN model; ALTER TABLE digest_jobs DROP COLUMN usage_prompt_tokens; ALTER TABLE digest_jobs DROP COLUMN usage_completion_tokens;");
      db.exec("ALTER TABLE digest_jobs DROP COLUMN attempts;");
      db.exec("DROP INDEX IF EXISTS idx_chunk_summaries_window;");
      db.exec("ALTER TABLE chunk_summaries DROP COLUMN window_id; ALTER TABLE chunk_summaries DROP COLUMN chunk_index; ALTER TABLE chunk_summaries DROP COLUMN chunk_start; ALTER TABLE chunk_summaries DROP COLUMN chunk_end;");
      db.exec("ALTER TABLE chunk_summaries DROP COLUMN provider; ALTER TABLE chunk_summaries DROP COLUMN model; ALTER TABLE chunk_summaries DROP COLUMN usage_prompt_tokens; ALTER TABLE chunk_summaries DROP COLUMN usage_completion_tokens;");
      // v11 additions: the importer tables and the source/content_hash columns.
      db.exec("DROP TABLE import_run_items; DROP TABLE import_runs; DROP INDEX IF EXISTS idx_messages_hash;");
      db.exec("ALTER TABLE messages DROP COLUMN source; ALTER TABLE messages DROP COLUMN content_hash; ALTER TABLE chats DROP COLUMN source;");
      const before = db.query("SELECT id, chat_jid, content FROM messages ORDER BY id").all();
      let backupCalls = 0;
      let backupPath = "";
      const result = runMigrations(db, config, {
        onBeforeMigrate: () => {
          backupCalls += 1;
          expect(schemaVersion(db)).toBe(6);
          backupPath = runBackup(db, config, "before-migration").path;
        },
      });
      expect(result).toEqual({ applied: [7, 8, 9, 10, 11], version: 11 });
      expect(backupCalls).toBe(1);
      expect(db.query("SELECT id, chat_jid, content FROM messages ORDER BY id").all()).toEqual(before);
      const backup = new Database(backupPath, { readonly: true });
      try {
        expect(schemaVersion(backup)).toBe(6);
        expect(backup.query("SELECT id, chat_jid, content FROM messages ORDER BY id").all()).toEqual(before);
        expect((backup.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
      } finally {
        backup.close();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("failed pre-migration backup blocks migration and preserves existing rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-migration-failure-"));
    const config = testConfig(dir);
    const db = openDb(config);
    try {
      // Start at a populated v1 schema, which still has pending migrations.
      const coreSql = readFileSync(join(import.meta.dir, "..", "src", "migrations", "0001-core.sql"), "utf8");
      db.exec(coreSql);
      db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now'))); INSERT INTO schema_migrations (version) VALUES (1);");
      db.query("INSERT INTO chats (jid, name, is_group) VALUES (?, ?, 1)").run(GROUP_JID, "Synthetic group");
      db.query("INSERT INTO messages (id, chat_jid, content, timestamp) VALUES (?, ?, ?, ?)")
        .run("synthetic-before-migration", GROUP_JID, "Synthetic migration test message.", "2024-01-01T00:00:00+07:00");
      let backupCalls = 0;
      expect(() => runMigrations(db, config, {
        onBeforeMigrate: () => {
          backupCalls += 1;
          throw new Error("synthetic backup failure");
        },
      })).toThrow("synthetic backup failure");
      expect(backupCalls).toBe(1);
      expect(schemaVersion(db)).toBe(1);
      expect(db.query("SELECT id, content FROM messages").all()).toEqual([
        { id: "synthetic-before-migration", content: "Synthetic migration test message." },
      ]);
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'messages_fts'").get()).toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
