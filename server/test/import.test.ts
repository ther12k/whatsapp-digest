// Chat-export importer tests — parser and engine, against synthetic data.
//
// Everything here is fictional: the .txt bodies, sender names, phone
// numbers and media files are invented for the test. No real export is
// read, and nothing from a real phone is needed for this file to pass.
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfillContentHashes, openDb, messageContentHash, runMigrations, sha256Hex } from "../src/db";
import {
  importChatExport,
  importChatJid,
  MAX_EXPORT_BYTES,
  MAX_MEDIA_FILES,
  MAX_MEDIA_FILE_BYTES,
  uploadProblem,
} from "../src/import";
import { parseExport, periodsIn } from "../src/import-parse";
import { seedSmokeFixture, testConfig, GROUP_JID } from "./fixtures";

// 1x1 PNG, generated once (not a real photo, not from any phone).
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);
const PDF = new TextEncoder().encode("%PDF-1.4 synthetic");
// Bytes no sniffer recognises, so the file's class comes from its name.
const OPAQUE_MP4 = new TextEncoder().encode("synthetic placeholder bytes for a video file");

// One export that spans two months, like a real one does.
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
  "[2/12/24, 09.06.00] Synthetic Bob: december line, same chat",
].join("\n");
const ANDROID_MEDIA = [
  { filename: "SYNTHETIC-01.png", bytes: PNG },
  { filename: "report.pdf", bytes: PDF },
];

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
    // 7 message lines + the "You:" line... = 8 messages, 7 of them in
    // November and 1 in December; the preamble and the "changed the group
    // icon" line are recognised, not counted as messages.
    expect(r.messages.length).toBe(8);
    expect(r.system.length).toBe(1);
    expect(r.unparsed.length).toBe(0);
    expect(r.notes.some((n) => n.includes("preamble"))).toBe(true);
    // One export, two months — and each message knows its line.
    expect(periodsIn(r)).toEqual(["2024-11", "2024-12"]);
    expect(r.messages[0]!.line).toBe(2);
    expect(r.messages.at(-1)!.line).toBe(13);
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
    expect(ios.messages.map((m) => m.timestamp.slice(11))).toEqual(["09:00:12+07:00", "09:00:12+07:00"]);
    expect(periodsIn(ios)).toEqual(["2024-11"]);
    const dash = parseExport("1/11/24, 09.00 - Synthetic Alice: dash line");
    expect(dash.messages.length).toBe(1);
    expect(dash.messages[0]!.content).toBe("dash line");
  });

  test("a date with a field above 12 settles its own order", () => {
    const r = parseExport("[13/11/24, 09.00.00] A: day 13\n[1/13/24, 09.00.00] B: jan 13");
    expect(r.messages[0]!.timestamp.startsWith("2024-11-13")).toBe(true);
    expect(r.messages[1]!.timestamp.startsWith("2024-01-13")).toBe(true);
  });

  test("date order is read from the file's own dates when it can be", () => {
    // 3/25 can only be month-first, so the ambiguous 3/4 is 4 March too…
    const us = parseExport("[3/25/24, 9:00:15 AM] A: first\n[3/4/24, 9:05:00 AM] B: second");
    expect(us.messages.map((m) => m.timestamp.slice(0, 10))).toEqual(["2024-03-25", "2024-03-04"]);
    expect(us.notes).toEqual(["dates read month-first: 1 timestamp(s) in the file can only be month-first"]);
    // …and 25/3 can only be day-first, so the ambiguous 3/4 is 3 April.
    const row = parseExport("[25/3/24, 09.00.00] A: first\n[3/4/24, 09.05.00] B: second");
    expect(row.messages.map((m) => m.timestamp.slice(0, 10))).toEqual(["2024-03-25", "2024-04-03"]);
    expect(row.notes).toEqual(["dates read day-first: 1 timestamp(s) in the file can only be day-first"]);
  });

  test("with nothing to go on the order is the operator's, else day-first — and the report says so", () => {
    const text = "[03/04/2024, 9:00:15 AM] A: ios four-digit year";
    const dmy = parseExport(text);
    expect(dmy.messages[0]!.timestamp.slice(0, 10)).toBe("2024-04-03");
    expect(dmy.notes).toEqual([
      "dates read day-first: no date in the file settles the order (choose Month first if the phone writes m/d/y)",
    ]);
    const mdy = parseExport(text, { dateOrder: "mdy" });
    expect(mdy.messages[0]!.timestamp.slice(0, 10)).toBe("2024-03-04");
    // The operator chose; there is nothing to warn about.
    expect(mdy.notes).toEqual([]);
  });

  test("an operator's choice never overrides a date that can only be the other way", () => {
    const r = parseExport("[25/3/24, 09.00.00] A: first", { dateOrder: "mdy" });
    expect(r.messages[0]!.timestamp.slice(0, 10)).toBe("2024-03-25");
    expect(r.notes).toEqual(["1 timestamp(s) in the file can only be day-first; those were read that way"]);
  });

  test("a line that cannot be placed is parked with its line number, never guessed into a message", () => {
    const r = parseExport(
      [
        "garbage before any message",
        "[1/11/24, 09.00.00] Synthetic Alice: ok line",
        "[31/2/24, 09.00.00] Bad: impossible date",
        "[2024-01-01, 09:00] Bad: a format this parser does not read",
      ].join("\n"),
    );
    expect(r.messages.length).toBe(1);
    expect(r.messages[0]!.content).toBe("ok line");
    expect(r.unparsed.map((u) => u.line)).toEqual([1, 3, 4]);
    // The report carries WHERE a line is and WHY it was refused. Its text
    // is message content and is not part of the result at all.
    expect(Object.keys(r.unparsed[0]!).sort()).toEqual(["line", "reason"]);
    expect(r.unparsed[1]!.reason).toMatch(/not valid/);
  });

  test("a continuation line that merely looks like a stamp stays in its message", () => {
    const r = parseExport(
      [
        "[1/11/24, 09.00.12] Synthetic Alice: items:",
        "[ ] first",
        "[ ] second",
        "[3] a reference",
        "[2/11/24, 10.00.00] Synthetic Bob: deadline is",
        "12/11/24 please confirm",
        "[3/11/24, 11.00.00] Synthetic Bob: intact",
      ].join("\n"),
    );
    expect(r.unparsed).toEqual([]);
    expect(r.messages.length).toBe(3);
    expect(r.messages[0]!.content).toBe("items:\n[ ] first\n[ ] second\n[3] a reference");
    expect(r.messages[1]!.content).toBe("deadline is\n12/11/24 please confirm");
  });

  test("a line the phone prefixed with a direction mark is a normal line", () => {
    const mark = "\u200e";
    const r = parseExport(
      `[01/11/2024, 09:00:12] Synthetic Alice: first line\n${mark}[01/11/2024, 09:01:12] Synthetic Bob: second line\n${mark}[01/11/2024, 09:02:12] Synthetic Carol: third line`,
    );
    expect(r.unparsed).toEqual([]);
    expect(r.messages.map((m) => m.content)).toEqual(["first line", "second line", "third line"]);
  });

  test("iOS media markers: the type comes from the attachment's name", () => {
    const mark = "\u200e";
    const r = parseExport(
      [
        `[01/11/2024, 09:00:12] Synthetic Alice: ${mark}<Media omitted>`,
        `[01/11/2024, 09:01:12] Synthetic Alice: ${mark}<attached: 00000001-PHOTO-2024-11-01-WA0001.jpg>`,
        `[01/11/2024, 09:02:12] Synthetic Alice: ${mark}<attached: 00000002-VIDEO-2024-11-01-WA0001.mp4>`,
        `[01/11/2024, 09:03:12] Synthetic Alice: ${mark}<attached: 00000003-AUDIO-2024-11-01-WA0001.m4a>`,
        `[01/11/2024, 09:04:12] Synthetic Alice: ${mark}<attached: 00000004-DOC-2024-11-01-WA0001.pdf>`,
        `[01/11/2024, 09:05:12] Synthetic Alice: ${mark}<attached: unnamed.bin>`,
      ].join("\n"),
    );
    expect(r.messages.map((m) => m.media?.kind)).toEqual(["media", "image", "video", "audio", "document", "attached"]);
    // The "attached: " prefix is the marker, not part of the name.
    expect(r.messages[1]!.media?.filename).toBe("00000001-PHOTO-2024-11-01-WA0001.jpg");
    expect(r.messages[0]!.media?.filename).toBeNull();
  });

  test("text that merely looks like a file or sits in angle brackets stays text", () => {
    const r = parseExport(
      [
        "[1/11/24, 09.00.00] Synthetic Alice: Schedule.xlsx",
        "[1/11/24, 09.01.00] Synthetic Alice: <div>hello</div>",
        "[1/11/24, 09.02.00] Synthetic Bob: report.pdf (file attached)",
      ].join("\n"),
    );
    expect(r.messages[0]!.media).toBeNull();
    expect(r.messages[0]!.content).toBe("Schedule.xlsx");
    expect(r.messages[1]!.media).toBeNull();
    expect(r.messages[1]!.content).toBe("<div>hello</div>");
    // With the export saying "file attached" it is a document.
    expect(r.messages[2]!.media).toEqual({ kind: "document", filename: "report.pdf", suffix: null });
  });

  test("a timestamped line with no sender is a notification, whatever language it is in", () => {
    const r = parseExport(
      [
        "[1/11/24, 09.00.00] Budi menambahkan Andi",
        "[1/11/24, 09.01.00] You missed a voice call",
        "[1/11/24, 09.02.00] Panggilan suara yang tidak dijawab",
        "[1/11/24, 09.03.00] Synthetic Alice: a real message",
      ].join("\n"),
    );
    expect(r.messages.length).toBe(1);
    expect(r.messages[0]!.content).toBe("a real message");
    expect(r.system.length).toBe(3);
  });

  test("a 24-hour export raises no 12-hour warning", () => {
    // An Android d/m/yy export with 24-hour times: the only note is the
    // date-order one. There is no "12-hour time without AM/PM" warning —
    // a phone on a 12-hour clock always prints AM/PM.
    expect(parseExport("[1/11/24, 09.00.12] A: x").notes.some((n) => /12-hour/i.test(n))).toBe(false);
    expect(parseExport("[1/11/24, 13.00.12] A: x").notes.some((n) => /12-hour/i.test(n))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Importer engine
// ---------------------------------------------------------------------------
describe("chat import", () => {
  const imported = () => importChatJid("Synthetic imported group");

  test("imports synthetic messages and media, with a countable report", () => {
    const report = importChatExport(db, config, {
      chatName: "Synthetic imported group",
      text: ANDROID_EXPORT,
      media: ANDROID_MEDIA,
      selfName: "Synthetic account",
    });
    expect(report.parsed).toBe(8);
    expect(report.imported).toBe(8);
    expect(report.duplicates).toBe(0);
    expect(report.media.matched).toBe(2);
    expect(report.media.stored).toBe(2);
    expect(report.media.unmatched).toEqual([]);
    expect(report.parked).toEqual([]);
    expect(report.period).toBeNull();
    expect(report.months).toEqual([
      { month: "2024-11", messages: 7 },
      { month: "2024-12", messages: 1 },
    ]);

    const rows = db
      .query("SELECT id, sender_name, content, media_type, filename, source FROM messages WHERE chat_jid = ? ORDER BY timestamp")
      .all(imported()) as { id: string; sender_name: string | null; content: string | null; media_type: string; filename: string | null; source: string }[];
    expect(rows.length).toBe(8);
    expect(rows.every((r) => r.source === "import")).toBe(true);
    expect(rows.find((r) => r.media_type === "image")?.filename).toBe("SYNTHETIC-01.png");
    expect(rows.some((r) => r.content === "synthetic note from the exporting phone")).toBe(true);
  });

  test("one chat is one chat row, across every month of the export", () => {
    const named = db.query("SELECT COUNT(*) AS c FROM chats WHERE name = 'Synthetic imported group'").get() as { c: number };
    expect(named.c).toBe(1);
    expect(imported().startsWith("import:")).toBe(true);
    // The key depends on the name only — not on a month.
    expect(importChatJid("  Synthetic Imported Group ")).toBe(imported());
    expect(importChatJid("Synthetic other import")).not.toBe(imported());
  });

  test("the stored media file is readable at its recorded path, and the row says it is stored", () => {
    const row = db
      .query(
        "SELECT md.local_path, md.bytes, md.fetch_state, m.media_path, m.file_length FROM media md JOIN messages m ON m.id = md.message_id WHERE m.chat_jid = ? AND m.media_type = 'image'",
      )
      .get(imported()) as { local_path: string; bytes: number; fetch_state: string; media_path: string | null; file_length: number };
    expect(row.fetch_state).toBe("downloaded");
    // Exports read messages.media_path to say whether a file is stored.
    expect(row.media_path).toBe(row.local_path);
    expect(row.file_length).toBe(PNG.byteLength);
    const bytes = readFileSync(row.local_path);
    expect(bytes.byteLength).toBe(PNG.byteLength);
    expect(bytes[0]).toBe(0x89);
  });

  test("re-importing the same export adds zero rows and reports every row as a duplicate", () => {
    const before = (db.query("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c;
    const report = importChatExport(db, config, {
      chatName: "Synthetic imported group",
      text: ANDROID_EXPORT,
      media: [{ filename: "SYNTHETIC-01.png", bytes: PNG }],
      selfName: "Synthetic account",
    });
    expect(report.imported).toBe(0);
    expect(report.duplicates).toBe(8);
    expect(report).not.toHaveProperty("already_present");
    expect((db.query("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c).toBe(before);
  });

  test("re-importing with another self name — or none — is still the same export", () => {
    const before = (db.query("SELECT COUNT(*) AS c FROM messages WHERE chat_jid = ?").get(imported()) as { c: number }).c;
    const renamed = importChatExport(db, config, { chatName: "Synthetic imported group", text: ANDROID_EXPORT, media: [], selfName: "A Different Name" });
    const unnamed = importChatExport(db, config, { chatName: "Synthetic imported group", text: ANDROID_EXPORT, media: [] });
    expect(renamed.imported).toBe(0);
    expect(unnamed.imported).toBe(0);
    expect(renamed.duplicates).toBe(8);
    expect(unnamed.duplicates).toBe(8);
    expect((db.query("SELECT COUNT(*) AS c FROM messages WHERE chat_jid = ?").get(imported()) as { c: number }).c).toBe(before);
  });

  test("a placeholder that had no file gains it when the export is re-imported with the file", () => {
    const jid = importChatJid("Synthetic late media");
    const text = "[8/11/24, 10.00.00] Synthetic Alice: image omitted";
    const first = importChatExport(db, config, { chatName: "Synthetic late media", text, media: [] });
    expect(first.media).toMatchObject({ matched: 0, stored: 0, unmatched: [] });
    const second = importChatExport(db, config, { chatName: "Synthetic late media", text, media: [{ filename: "late.png", bytes: PNG }] });
    expect(second.imported).toBe(0);
    expect(second.duplicates).toBe(1);
    expect(second.media).toMatchObject({ matched: 0, stored: 1, unmatched: [] });
    const row = db.query("SELECT fetch_state, local_path FROM media WHERE message_id = (SELECT id FROM messages WHERE chat_jid = ?)").get(jid) as {
      fetch_state: string;
      local_path: string;
    };
    expect(row.fetch_state).toBe("downloaded");
    expect(readFileSync(row.local_path).byteLength).toBe(PNG.byteLength);
  });

  test("a second chat with a different name never merges into the first", () => {
    const other = importChatExport(db, config, {
      chatName: "Synthetic other import",
      text: "[1/11/24, 09.00.00] Synthetic Alice: other chat line",
      media: [],
    });
    expect(other.imported).toBe(1);
    expect(importChatJid("Synthetic other import")).not.toBe(imported());
    const count = (jid: string) => (db.query("SELECT COUNT(*) AS c FROM messages WHERE chat_jid = ?").get(jid) as { c: number }).c;
    expect(count(imported())).toBe(8);
    expect(count(importChatJid("Synthetic other import"))).toBe(1);
  });

  test("an import never merges with a GOWA chat, keeps its own key, and the report warns about the shared name", () => {
    // The same message, two sources. The GOWA row lives under the chat's
    // REAL JID — which is where a synced chat always is in production.
    const gowaJid = "120363000000000000@g.us";
    const content = "synthetic already-synced line";
    const timestamp = "2024-12-09T09:00:00+07:00";
    db.query("INSERT INTO chats (jid, name, is_group, source) VALUES (?, 'Synthetic shadow', 1, 'gowa')").run(gowaJid);
    db.query(
      `INSERT INTO messages (id, chat_jid, sender_jid, sender_name, content, media_type, timestamp, source, source_account, content_hash)
       VALUES ('synthetic-gowa-01', ?, 'synthetic-shadow@s.whatsapp.net', 'Synthetic Shadow', ?, '', ?, 'gowa', 'Kira', ?)`,
    ).run(gowaJid, content, timestamp, messageContentHash({ timestamp, senderName: "Synthetic Shadow", content, filename: null }));

    const report = importChatExport(db, config, {
      chatName: "Synthetic shadow",
      text: `[9/12/24, 09.00.00] Synthetic Shadow: ${content}`,
      media: [],
    });
    const importedJid = importChatJid("Synthetic shadow");
    expect(importedJid.startsWith("import:")).toBe(true);
    expect(importedJid).not.toBe(gowaJid);
    // Stated as it behaves: the row is imported, into its own chat.
    expect(report.imported).toBe(1);
    expect(report.duplicates).toBe(0);
    expect(report.notes.some((n) => n.startsWith("a chat synced from GOWA has this name"))).toBe(true);
    // The GOWA row is untouched under its own JID.
    const gowaRows = db.query("SELECT id, source FROM messages WHERE chat_jid = ?").all(gowaJid) as { id: string; source: string }[];
    expect(gowaRows).toEqual([{ id: "synthetic-gowa-01", source: "gowa" }]);
    expect((db.query("SELECT source FROM messages WHERE chat_jid = ?").get(importedJid) as { source: string }).source).toBe("import");
  });

  test("a month filter is optional, and exact when given", () => {
    const report = importChatExport(db, config, {
      chatName: "Synthetic filtered",
      text: ANDROID_EXPORT,
      period: "2024-11",
      media: [],
    });
    expect(report.imported).toBe(7);
    expect(report.period).toBe("2024-11");
    expect(report.months).toEqual([{ month: "2024-11", messages: 7 }]);
    // The December line is parked, findable by its line in the export.
    expect(report.parked).toEqual([
      { line: 13, reason: "message is dated 2024-12-02, outside the chosen month 2024-11" },
    ]);
    const stored = db
      .query("SELECT COUNT(*) AS c FROM messages WHERE chat_jid = ? AND timestamp LIKE '2024-12%'")
      .get(importChatJid("Synthetic filtered")) as { c: number };
    expect(stored.c).toBe(0);
  });

  test("a media file is matched by its class, never by order alone", () => {
    const jid = importChatJid("Synthetic media classes");
    const report = importChatExport(db, config, {
      chatName: "Synthetic media classes",
      text: "[4/11/24, 10.00.00] Synthetic Alice: image omitted\n[4/11/24, 10.01.00] Synthetic Bob: video omitted",
      // Uploaded in the "wrong" order: the video file comes first.
      media: [
        { filename: "clip.mp4", bytes: OPAQUE_MP4 },
        { filename: "photo.jpg", bytes: PNG },
      ],
    });
    expect(report.media.matched).toBe(2);
    expect(report.media.unmatched).toEqual([]);
    const rows = db
      .query("SELECT media_type, filename FROM messages WHERE chat_jid = ? ORDER BY timestamp")
      .all(jid) as { media_type: string; filename: string }[];
    expect(rows).toEqual([
      { media_type: "image", filename: "photo.jpg" },
      { media_type: "video", filename: "clip.mp4" },
    ]);
  });

  test("a file of the wrong class is never attached in place of the right one", () => {
    const jid = importChatJid("Synthetic wrong class");
    const report = importChatExport(db, config, {
      chatName: "Synthetic wrong class",
      text: "[4/11/24, 10.00.00] Synthetic Alice: image omitted",
      media: [{ filename: "notes.pdf", bytes: PDF }],
    });
    expect(report.media.matched).toBe(0);
    expect(report.media.unmatched.map((u) => u.filename)).toEqual(["notes.pdf"]);
    const row = db.query("SELECT media_type FROM messages WHERE chat_jid = ?").get(jid) as { media_type: string };
    expect(row.media_type).toBe("image");
    const media = db.query("SELECT fetch_state, error FROM media WHERE message_id = (SELECT id FROM messages WHERE chat_jid = ?)").get(jid) as {
      fetch_state: string;
      error: string;
    };
    expect(media).toEqual({ fetch_state: "missing", error: "no media file was uploaded for this placeholder" });
  });

  test("an iOS marker that does not say its type takes the type of the matched file", () => {
    const jid = importChatJid("Synthetic ios media");
    const mark = "\u200e";
    const name = "00000001-PHOTO-2024-11-01-WA0001.jpg";
    const report = importChatExport(db, config, {
      chatName: "Synthetic ios media",
      text: `[01/11/2024, 09:00:12] Synthetic Alice: ${mark}<Media omitted>\n[01/11/2024, 09:01:12] Synthetic Alice: ${mark}<attached: ${name}>`,
      media: [
        { filename: name, bytes: PNG },
        { filename: "clip.mp4", bytes: OPAQUE_MP4 },
      ],
    });
    expect(report.media.matched).toBe(2);
    // The named attachment is matched BY NAME; the unnamed one gets the
    // remaining file and that file's type — not "document".
    const rows = db
      .query("SELECT media_type, filename FROM messages WHERE chat_jid = ? ORDER BY timestamp")
      .all(jid) as { media_type: string; filename: string }[];
    expect(rows).toEqual([
      { media_type: "video", filename: "clip.mp4" },
      { media_type: "image", filename: name },
    ]);
  });

  test("two files with the same name are both accounted for", () => {
    const report = importChatExport(db, config, {
      chatName: "Synthetic duplicate names",
      text: "[4/11/24, 10.00.00] Synthetic Alice: image omitted",
      media: [
        { filename: "image.jpg", bytes: PNG },
        { filename: "image.jpg", bytes: PNG },
      ],
    });
    expect(report.media.matched).toBe(1);
    expect(report.media.unmatched).toEqual([{ filename: "image.jpg", bytes: PNG.byteLength }]);
  });

  test("a placeholder with no uploaded file at all is recorded as missing media, not dropped", () => {
    const report = importChatExport(db, config, {
      chatName: "Synthetic no media",
      text: "[6/11/24, 10.00.00] Synthetic Alice: image omitted",
      media: [],
    });
    expect(report.imported).toBe(1);
    expect(report.media.matched).toBe(0);
    const rows = db
      .query("SELECT md.fetch_state FROM media md JOIN messages m ON m.id = md.message_id WHERE m.chat_jid = ?")
      .all(importChatJid("Synthetic no media")) as { fetch_state: string }[];
    expect(rows).toEqual([{ fetch_state: "missing" }]);
  });

  test("a bare phone-number chat name and sender name are hashed before storage", () => {
    const text = "[7/11/24, 10.00.00] 628123456789: synthetic line from a bare number";
    const report = importChatExport(db, config, { chatName: "628999888777", text, media: [] });
    expect(report.chat_name).toBe(sha256Hex("628999888777"));
    const row = db
      .query("SELECT sender_name, content FROM messages WHERE chat_jid = ?")
      .get(importChatJid("628999888777")) as { sender_name: string | null; content: string };
    expect(row.sender_name).toBe(sha256Hex("628123456789"));
    expect(row.content).toBe("synthetic line from a bare number");
    // The raw numbers are nowhere in the stored row.
    expect(JSON.stringify(row)).not.toContain("628999888777");
    expect(JSON.stringify(row)).not.toContain("628123456789");
  });

  test("the report is stored with reasons and line numbers — never message text", () => {
    const secret = "SYNTHETIC-PASSCODE-4242";
    const number = "628123456789";
    const text = `call ${number} passcode: ${secret}\n[1/9/24, 09.00.00] Synthetic Alice: synthetic parked body line\n[1/9/24, 09.05.00] Synthetic Bob: image omitted`;
    const report = importChatExport(db, config, { chatName: "Synthetic parked store", text, period: "2024-09", media: [{ filename: "spare.png", bytes: PNG }] });
    expect(report.parked.length).toBe(1);

    const runs = db
      .query("SELECT id, chat_jid, period, filename, imported, duplicates, parked_lines, status FROM import_runs ORDER BY rowid")
      .all() as { id: string; chat_jid: string; period: string; filename: string; imported: number; duplicates: number; parked_lines: number; status: string }[];
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((r) => r.status === "done")).toBe(true);
    // `period` holds the span a run covered; the first import spanned two months.
    const first = runs.find((r) => r.chat_jid === imported())!;
    expect(first.period).toBe("2024-11..2024-12");
    expect(first.parked_lines).toBe(0);
    // The upload's fingerprint, never its text or its file name.
    expect(first.filename).toMatch(/^txt sha256:[0-9a-f]{16} · \d+ bytes$/);

    const items = db.query("SELECT run_id, kind, line, detail FROM import_run_items").all() as {
      run_id: string;
      kind: string;
      line: number | null;
      detail: string;
    }[];
    expect(items.some((i) => i.kind === "unmatched_media")).toBe(true);
    const parked = items.filter((i) => i.kind === "parked");
    expect(parked.length).toBeGreaterThan(0);
    // Nothing a parked line said is at rest — not the number, not the
    // secret, not the out-of-month body.
    const all = JSON.stringify(items);
    expect(all).not.toContain(secret);
    expect(all).not.toContain(number);
    expect(all).not.toContain("synthetic parked body line");
    expect(parked.every((i) => typeof i.line === "number" && i.line > 0)).toBe(true);
  });

  test("refusals are explicit: a bad month, no chat name, an oversized media file", () => {
    expect(() => importChatExport(db, config, { chatName: "x", period: "2024-13", text: "", media: [] })).toThrow(/month/i);
    expect(() => importChatExport(db, config, { chatName: "  ", text: "", media: [] })).toThrow(/chat name/i);
    expect(() =>
      importChatExport(db, config, {
        chatName: "x",
        text: "",
        media: [{ filename: "huge.bin", bytes: new Uint8Array(MAX_MEDIA_FILE_BYTES + 1) }],
      }),
    ).toThrow(/larger than/i);
  });

  test("the size rules can be applied before a part is read into memory", () => {
    expect(uploadProblem(MAX_EXPORT_BYTES, [])).toBeNull();
    expect(uploadProblem(MAX_EXPORT_BYTES + 1, [])).toMatch(/export text is larger than/i);
    const files = (n: number) => Array.from({ length: n }, (_, i) => ({ filename: `f${i}.bin`, size: 1 }));
    expect(uploadProblem(10, files(MAX_MEDIA_FILES))).toBeNull();
    expect(uploadProblem(10, files(MAX_MEDIA_FILES + 1))).toMatch(/at most 300/i);
    expect(uploadProblem(10, [{ filename: "big.bin", size: MAX_MEDIA_FILE_BYTES + 1 }])).toMatch(/Media file big\.bin is larger than/i);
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
    // The imported rows are their own chats, never the GOWA fixture's.
    expect((db.query("SELECT COUNT(*) AS c FROM messages WHERE chat_jid = ? AND source = 'import'").get(GROUP_JID) as { c: number }).c).toBe(0);
  });
});
