// Chat-import isolation tests — the GOWA paths must not touch imported
// rows. Synthetic data only; GOWA itself is a recording stand-in.
//
// An imported chat lives under a derived key GOWA has never seen, and an
// imported placeholder with no uploaded file is "missing" for the
// operator to supply. Before these tests the sync asked GOWA for every
// imported chat on every run, and the media fetch retried every imported
// placeholder against GOWA forever.
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runMigrations } from "../src/db";
import type { GowaClient } from "../src/gowa";
import { importChatExport, importChatJid } from "../src/import";
import { countPendingMedia, fetchOneMedia, fetchPendingMedia, pendingMediaRows } from "../src/media";
import { runSync } from "../src/sync";
import { GROUP_JID, seedSmokeFixture, testConfig } from "./fixtures";

type Call = { method: string; arg: string };

/** A GOWA client that records what it is asked for and answers as little
 *  as possible: connected, no new chats, no messages, no media. */
function recordingClient() {
  const calls: Call[] = [];
  const client = {
    status: async () => ({ isLoggedIn: true, isConnected: true, raw: {} }),
    listChats: async () => [],
    getChatMessages: async (jid: string) => {
      calls.push({ method: "messages", arg: jid });
      return [];
    },
    groupParticipants: async (jid: string) => {
      calls.push({ method: "participants", arg: jid });
      return [];
    },
    downloadMedia: async (messageId: string, chatJid: string) => {
      calls.push({ method: "download", arg: `${messageId} ${chatJid}` });
      throw new Error("synthetic: GOWA has no such message");
    },
  } as unknown as GowaClient;
  return { client, calls };
}

const CHAT = "Synthetic isolated";
const jid = () => importChatJid(CHAT);
const placeholder = () =>
  db.query("SELECT id FROM messages WHERE chat_jid = ? AND media_type != ''").get(jid()) as { id: string };

let dir = "";
let config: ReturnType<typeof testConfig>;
let db: Database;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wd-import-isolation-"));
  config = testConfig(dir);
  db = openDb(config);
  runMigrations(db, config);
  seedSmokeFixture(db);
});

afterAll(() => {
  try {
    db?.close();
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("GOWA paths and imported rows", () => {
  test("a placeholder the import could not fill is not queued for a GOWA download", () => {
    const before = countPendingMedia(db);
    const report = importChatExport(db, config, {
      chatName: CHAT,
      text: "[1/11/24, 09.00.00] Synthetic Alice: image omitted\n[1/11/24, 09.01.00] Synthetic Bob: plain synthetic line",
      media: [],
    });
    expect(report.imported).toBe(2);
    expect(countPendingMedia(db)).toBe(before);
    expect(pendingMediaRows(db).every((row) => !row.chat_jid.startsWith("import:"))).toBe(true);
  });

  test("a bulk media fetch makes no download request that carries an imported chat", async () => {
    const { client, calls } = recordingClient();
    await fetchPendingMedia(db, config, client);
    expect(calls.some((call) => call.arg.includes("import:"))).toBe(false);
    expect(calls.every((call) => call.method === "download")).toBe(true);
    // The GOWA fixture's own pending file was still asked for.
    expect(calls.some((call) => call.arg.includes(GROUP_JID))).toBe(true);
  });

  test("a manual fetch of an imported placeholder explains itself and calls nothing", async () => {
    const { client, calls } = recordingClient();
    const one = await fetchOneMedia(db, config, client, placeholder().id);
    expect(one.state).toBe("skipped");
    expect(one.error).toMatch(/came from a chat export/i);
    expect(calls).toEqual([]);
  });

  test("a manual fetch of an imported file that IS stored acknowledges it, and calls nothing", async () => {
    // 1x1 PNG, generated for the test (not a real photo).
    const png = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
      (c) => c.charCodeAt(0),
    );
    const report = importChatExport(db, config, {
      chatName: "Synthetic stored file",
      text: "[1/11/24, 09.00.00] Synthetic Alice: image omitted",
      media: [{ filename: "stored.png", bytes: png }],
    });
    expect(report.media.stored).toBe(1);
    const stored = db
      .query("SELECT id FROM messages WHERE chat_jid = ? AND media_type != ''")
      .get(importChatJid("Synthetic stored file")) as { id: string };
    const { client, calls } = recordingClient();
    const one = await fetchOneMedia(db, config, client, stored.id);
    // The file is on disk: said so, rather than refused as an import.
    expect(one.state).toBe("downloaded");
    expect(one.error).toBeNull();
    expect(calls).toEqual([]);
  });

  test("the sync asks GOWA for its own chats and never for an imported one", async () => {
    const { client, calls } = recordingClient();
    const result = await runSync(db, config, client, { media: "foreground" });
    const asked = calls.filter((call) => call.method === "messages").map((call) => call.arg);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked).toContain(GROUP_JID);
    expect(asked.some((key) => key.startsWith("import:"))).toBe(false);
    expect(result.chats.some((chat) => chat.chatJid.startsWith("import:"))).toBe(false);
    expect(calls.some((call) => call.arg.includes("import:"))).toBe(false);
    // No pull checkpoint is created for an imported chat.
    expect(db.query("SELECT 1 FROM sync_state WHERE chat_jid = ?").get(jid())).toBeNull();
  });

  test("what the sync did leaves the imported row exactly as the importer wrote it", () => {
    const row = db
      .query("SELECT fetch_state, error FROM media WHERE message_id = ?")
      .get(placeholder().id) as { fetch_state: string; error: string };
    expect(row).toEqual({
      fetch_state: "missing",
      error: "no media file was uploaded for this placeholder",
    });
    const chat = db.query("SELECT source FROM chats WHERE jid = ?").get(jid()) as { source: string };
    expect(chat.source).toBe("import");
  });
});
