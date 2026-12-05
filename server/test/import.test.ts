// Chat-export importer tests — parser and engine, against synthetic data.
//
// Everything here is fictional: the .txt bodies, sender names, phone
// numbers and media files are invented for the test. No real export is
// read, and nothing from a real phone is needed for this file to pass.
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfillContentHashes, openDb, messageContentHash, runMigrations, sha256Hex } from "../src/db";
import { importChatExport, importChatJid, MAX_MEDIA_FILE_BYTES } from "../src/import";
import { parseExport, periodsIn } from "../src/import-parse";
import { seedSmokeFixture, testConfig, GROUP_JID } from "./fixtures";

// 1x1 PNG, generated once (not a real photo, not from any phone).
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

const ANDROID_EXPORT = [
  "Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them.",
  "[1/11/24, 09.00.12] Synthetic Alice: fixtureterm: first synthetic line",
  "[1/11/24, 09.01.00] Synthetic Bob: multi-line synthetic message",
  "its second line",
  "",
  "its third line after a blank",
  "[1/11/24, 09.02.00] Synthetic Alice: image omitted",
  "[1/11/24, 09.03.00] Synthetic Bob: report.pdf • 2 pages omitted",
  "[1/11/24, 09.04.00] You: synthetic note from the exporting phone",
  "[1/11/24, 09.05.00] Synthetic Alice changed the group icon",
  "[2/11/24, 09.06.00] Synthetic Bob: second synthetic day",
  "[3/11/24, 09.07.00] Synthetic Alice: another synthetic day",
].join("\n");

function androidsFor(month: "2024-11" | "2024-12", prefix: string): string {
  const day = month === "2024-11" ? "1/11/24" : "1/12/24";
  return [
    `[${day}, 09.00.12] Synthetic Alice: ${prefix}: first synthetic line`,
    `[${day}, 09.01.00] Synthetic Bob: image omitted`,
  ].join("\n");
}

let dir = "";
let config: ReturnType<typeof testConfig>;
let db: Database;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wd-import-"));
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

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------
describe("export parser", () => {
  test("Android bracketed format: messages, multi-line bodies, media markers, system lines", () => {
    const r = parseExport(ANDROID_EXPORT);
    // 6 message lines + the "You:" line = 7 messages; the preamble and the
    // "changed the group icon" line are recognised, not counted as messages.
    expect(r.messages.length).toBe(7);
    expect(r.system.length).toBe(1);
    expect(r.unparsed.length).toBe(0);
    expect(r.notes.some((n) => n.includes("preamble"))).toBe(true);
    const multi = r.messages.find((m) => m.senderName === "Synthetic Bob" && m.content.includes("multi-line"));
    expect(multi?.content).toBe("multi-line synthetic message\nits second line\n\nits third line after a blank");
    const image = r.messages.find((m) => m.media?.kind === "image");
    expect(image?.content).toBe("");
    const doc = r.messages.find((m) => m.media?.kind === "document");
    expect(doc?.media?.filename).toBe("report.pdf");
    const mine = r.messages.find((m) => m.fromMe);
    expect(mine?.senderName).toBeNull();
    expect(mine?.content).toBe("synthetic note from the exporting phone");
  });

  test("iOS colon-time format and unbracketed dash format both parse", () => {
    const ios = parseExport("[01/11/2024, 09:00:12] Synthetic Alice: ios line\n[01/11/2024, 9:00:12 AM] Synthetic Bob: am line");
    expect(ios.messages.map((m) => m.content)).toEqual(["ios line", "am line"]);
    expect(periodsIn(ios)).toEqual(["2024-11"]);
    const dash = parseExport("1/11/24, 09.00 - Synthetic Alice: dash line");
    expect(dash.messages.length).toBe(1);
    expect(dash.messages[0]!.content).toBe("dash line");
  });

  test("a line that cannot be placed is parked, never guessed into a message", () => {
    const r = parseExport("garbage before any message\n[1/11/24, 09.00.00] Synthetic Alice: ok line\n[31/2/24, 09.00.00] Bad: impossible date");
    expect(r.messages.length).toBe(1);
    // Both the leading garbage and the impossible date are parked, each
    // with its own line number; the impossible date is NOT folded into the
    // message above it.
    expect(r.unparsed.length).toBe(2);
    expect(r.unparsed.map((u) => u.line).sort()).toEqual([1, 3]);
    expect(r.messages[0]!.content).toBe("ok line");
  });

  test("day-first default is reported, and a month-first-only date still resolves", () => {
    const r = parseExport("[13/11/24, 09.00.00] A: day 13\n[1/13/24, 09.00.00] B: jan 13");
    expect(r.messages[0]!.timestamp.startsWith("2024-11-13")).toBe(true);
    expect(r.messages[1]!.timestamp.startsWith("2024-01-13")).toBe(true);
    expect(r.notes.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Importer engine
// ---------------------------------------------------------------------------
describe("chat import", () => {
  test("imports synthetic messages and media, with a countable report", () => {
    const report = importChatExport(db, config, {
      chatName: "Synthetic imported group",
      period: "2024-11",
      text: ANDROID_EXPORT,
      media: [
        { filename: "SYNTHETIC-01.png", bytes: PNG },
        { filename: "report.pdf", bytes: new TextEncoder().encode("%PDF-1.4 synthetic") },
      ],
      selfName: "Synthetic account",
    });
    expect(report.parsed).toBe(7);
    expect(report.imported).toBe(7);
    expect(report.duplicates).toBe(0);
    expect(report.media.matched).toBe(2);
    expect(report.media.stored).toBe(2);
    expect(report.media.unmatched).toEqual([]);
    expect(report.parked).toEqual([]);

    const chatJid = importChatJid("2024-11", "Synthetic imported group");
    const rows = db
      .query("SELECT id, sender_name, content, media_type, filename, source FROM messages WHERE chat_jid = ? ORDER BY timestamp")
      .all(chatJid) as { id: string; sender_name: string | null; content: string | null; media_type: string; filename: string | null; source: string }[];
    expect(rows.length).toBe(7);
    expect(rows.every((r) => r.source === "import")).toBe(true);
    expect(rows.find((r) => r.media_type === "image")?.filename).toBe("SYNTHETIC-01.png");
    // The "You:" line stores the exporting phone's name, masked if a number.
    expect(rows.some((r) => r.content === "synthetic note from the exporting phone")).toBe(true);
  });

  test("the stored media file is readable at its recorded path", () => {
    const chatJid = importChatJid("2024-11", "Synthetic imported group");
    const row = db
      .query(
        "SELECT md.local_path, md.bytes, md.fetch_state FROM media md JOIN messages m ON m.id = md.message_id WHERE m.chat_jid = ? AND m.media_type = 'image'",
      )
      .get(chatJid) as { local_path: string; bytes: number; fetch_state: string };
    expect(row.fetch_state).toBe("downloaded");
    const bytes = readFileSync(row.local_path);
    expect(bytes.byteLength).toBe(PNG.byteLength);
    expect(bytes[0]).toBe(0x89);
  });

  test("re-importing the same export adds zero rows and reports every row as a duplicate", () => {
    const before = (db.query("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c;
    const report = importChatExport(db, config, {
      chatName: "Synthetic imported group",
      period: "2024-11",
      text: ANDROID_EXPORT,
      media: [{ filename: "SYNTHETIC-01.png", bytes: PNG }],
      selfName: "Synthetic account",
    });
    expect(report.imported).toBe(0);
    expect(report.duplicates).toBe(7);
    expect(report.already_present.count).toBe(7);
    expect(report.already_present.from_import).toBe(7);
    expect((db.query("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c).toBe(before);
  });

  test("a second chat with different content never merges into the first", () => {
    const other = androidsFor("2024-11", "other chat");
    const report = importChatExport(db, config, {
      chatName: "Synthetic other import",
      period: "2024-11",
      text: other,
      media: [],
      selfName: "Synthetic account",
    });
    expect(report.imported).toBe(2);
    const first = importChatJid("2024-11", "Synthetic imported group");
    const second = importChatJid("2024-11", "Synthetic other import");
    expect(first).not.toBe(second);
    const firstCount = (db.query("SELECT COUNT(*) AS c FROM messages WHERE chat_jid = ?").get(first) as { c: number }).c;
    const secondCount = (db.query("SELECT COUNT(*) AS c FROM messages WHERE chat_jid = ?").get(second) as { c: number }).c;
    expect(firstCount).toBe(7);
    expect(secondCount).toBe(2);
  });

  test("a row already synced from GOWA is not duplicated by an import, and the report says so", () => {
    // Same chat, same message, two sources. The importer derives its chat
    // key from (period, chat name) because a .txt export carries no JID;
    // the GOWA row for that chat must therefore live under that key for
    // the hash lookup to see it. Seed it there with the REAL hash function.
    const content = "synthetic already-synced line";
    const timestamp = "2024-12-09T09:00:00+07:00";
    const shadowJid = importChatJid("2024-12", "Synthetic shadow");
    db.query("INSERT INTO chats (jid, name, is_group, source) VALUES (?, 'Synthetic shadow', 0, 'gowa')").run(shadowJid);
    db.query(
      `INSERT INTO messages (id, chat_jid, sender_jid, sender_name, content, media_type, timestamp, source, source_account, content_hash)
       VALUES ('synthetic-gowa-01', ?, 'synthetic-shadow@s.whatsapp.net', 'Synthetic Shadow', ?, '', ?, 'gowa', 'Kira', ?)`,
    ).run(
      shadowJid,
      content,
      timestamp,
      messageContentHash({ timestamp, senderName: "Synthetic Shadow", content, filename: null }),
    );

    const text = [
      "[9/12/24, 09.00.00] Synthetic Shadow: " + content,
      "[9/12/24, 09.05.00] Synthetic Shadow: synthetic brand new line",
    ].join("\n");
    const report = importChatExport(db, config, {
      chatName: "Synthetic shadow",
      period: "2024-12",
      text,
      media: [],
    });
    expect(report.imported).toBe(1);
    expect(report.duplicates).toBe(1);
    expect(report.already_present.from_gowa).toBe(1);
    // The original GOWA row is untouched and still the one in the store.
    const rows = db.query("SELECT id, source FROM messages WHERE chat_jid = ? ORDER BY timestamp").all(shadowJid) as {
      id: string;
      source: string;
    }[];
    expect(rows[0]).toEqual({ id: "synthetic-gowa-01", source: "gowa" });
    expect(rows.length).toBe(2);
  });

  test("a message outside the chosen month is parked, not imported", () => {
    const report = importChatExport(db, config, {
      chatName: "Synthetic out-of-period",
      period: "2024-11",
      text: "[1/12/24, 09.00.00] Someone: synthetic december line",
      media: [],
    });
    expect(report.imported).toBe(0);
    expect(report.parked.some((p) => p.reason.includes("outside the chosen month"))).toBe(true);
  });

  test("an unmatched media file is listed in the report, never attached to a message", () => {
    const report = importChatExport(db, config, {
      chatName: "Synthetic media mismatch",
      period: "2024-11",
      text: [
        "[4/11/24, 10.00.00] Synthetic Alice: image omitted",
        "[4/11/24, 10.01.00] Synthetic Bob: video omitted",
      ].join("\n"),
      media: [
        { filename: "one.png", bytes: PNG },
        { filename: "two.mp4", bytes: PNG },
        { filename: "spare-extra.png", bytes: PNG },
      ],
    });
    // Two placeholders, three files: the third matches no placeholder.
    expect(report.media.matched).toBe(2);
    expect(report.media.unmatched.map((u) => u.filename)).toEqual(["spare-extra.png"]);
    // Exactly two media rows exist for this chat — the spare file is not
    // attached to any message.
    const chatJid = importChatJid("2024-11", "Synthetic media mismatch");
    const mediaRows = db
      .query("SELECT COUNT(*) AS c FROM media md JOIN messages m ON m.id = md.message_id WHERE m.chat_jid = ?")
      .get(chatJid) as { c: number };
    expect(mediaRows.c).toBe(2);
  });

  test("a placeholder with no uploaded file at all is recorded as missing media, not dropped", () => {
    const report = importChatExport(db, config, {
      chatName: "Synthetic no media",
      period: "2024-11",
      text: "[6/11/24, 10.00.00] Synthetic Alice: image omitted",
      media: [],
    });
    expect(report.imported).toBe(1);
    expect(report.media.matched).toBe(0);
    const chatJid = importChatJid("2024-11", "Synthetic no media");
    const rows = db
      .query("SELECT md.fetch_state FROM media md JOIN messages m ON m.id = md.message_id WHERE m.chat_jid = ?")
      .all(chatJid) as { fetch_state: string }[];
    expect(rows).toEqual([{ fetch_state: "missing" }]);
  });

  test("a bare phone-number chat name and sender name are hashed before storage", () => {
    const text = "[7/11/24, 10.00.00] 628123456789: synthetic line from a bare number";
    const report = importChatExport(db, config, {
      chatName: "628999888777",
      period: "2024-11",
      text,
      media: [],
    });
    expect(report.chat_name).toBe(sha256Hex("628999888777"));
    const chatJid = importChatJid("2024-11", "628999888777");
    const row = db
      .query("SELECT sender_name, content FROM messages WHERE chat_jid = ?")
      .get(chatJid) as { sender_name: string | null; content: string };
    expect(row.sender_name).toBe(sha256Hex("628123456789"));
    expect(row.content).toBe("synthetic line from a bare number");
    // The raw numbers are nowhere in the stored row.
    expect(JSON.stringify(row)).not.toContain("628999888777");
    expect(JSON.stringify(row)).not.toContain("628123456789");
  });

  test("the import report is stored and retrievable with its parked items", () => {
    const runs = db.query("SELECT id, imported, duplicates, parked_lines, status FROM import_runs ORDER BY created_at").all() as {
      id: string;
      imported: number;
      duplicates: number;
      parked_lines: number;
      status: string;
    }[];
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((r) => r.status === "done")).toBe(true);
    const items = db.query("SELECT kind, detail FROM import_run_items").all() as { kind: string; detail: string }[];
    expect(items.some((i) => i.kind === "parked")).toBe(true);
    expect(items.some((i) => i.kind === "unmatched_media")).toBe(true);
  });

  test("refusals are explicit: a bad month, no chat name, an oversized media file", () => {
    expect(() =>
      importChatExport(db, config, { chatName: "x", period: "2024-13", text: "", media: [] }),
    ).toThrow(/month/i);
    expect(() =>
      importChatExport(db, config, { chatName: "  ", period: "2024-11", text: "", media: [] }),
    ).toThrow(/chat name/i);
    expect(() =>
      importChatExport(db, config, {
        chatName: "x",
        period: "2024-11",
        text: "",
        media: [{ filename: "huge.bin", bytes: new Uint8Array(MAX_MEDIA_FILE_BYTES + 1) }],
      }),
    ).toThrow(/larger than/i);
  });
});

// ---------------------------------------------------------------------------
// Isolated fixtures: the importer never touches the GOWA fixture
// ---------------------------------------------------------------------------
describe("single store, two sources", () => {
  test("the GOWA fixture rows keep source 'gowa' and gain a content hash on the next maintenance pass", () => {
    // Rows seeded after the post-migration backfill (as here, and as any
    // fixture or direct INSERT elsewhere) have no hash until the next
    // pass. backfillContentHashes is idempotent and cheap once complete.
    const filled = backfillContentHashes(db);
    expect(filled).toBeGreaterThan(0);
    const rows = db.query("SELECT source, content_hash FROM messages WHERE chat_jid = ?").all(GROUP_JID) as {
      source: string;
      content_hash: string | null;
    }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.source === "gowa")).toBe(true);
    expect(rows.every((r) => typeof r.content_hash === "string" && r.content_hash.length === 64)).toBe(true);
  });
});
