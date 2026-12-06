// Chat-import API tests — the HTTP path the Settings screen calls.
//
// Synthetic data only: the export text and the media bytes are invented
// here. Verifies what the acceptance checks ask for and what a browser
// cannot show alone: an authenticated multipart upload, the returned
// report, a media file that opens only with the session, masking in the
// exports of imported rows, and what never reaches the store.
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runMigrations } from "../src/db";
import { createApp } from "../src/app";
import { importChatJid, MAX_EXPORT_BYTES } from "../src/import";
import { seedSmokeFixture, testConfig } from "./fixtures";

const PASSWORD = "synthetic-import-api-password";
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);
const EXPORT = [
  "[1/11/24, 09.00.12] Synthetic Alice: fixtureterm: imported synthetic line",
  "[1/11/24, 09.01.00] 628123456789: synthetic bare-number line",
  "[1/11/24, 09.02.00] Synthetic Bob: image omitted",
].join("\n");

let dir = "";
let db: Database;
let app: ReturnType<typeof createApp>;
let base = "";
let cookie = "";

/** Build the multipart body: text fields, the `.txt` export as `file`,
 *  and any media files under `media`. */
function form(
  fields: Record<string, string>,
  files: { field: string; filename: string; bytes: Uint8Array }[] = [],
  exportText: string | null = null,
) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  if (exportText !== null) {
    f.set("file", new File([exportText], "synthetic-export.txt", { type: "text/plain" }));
  }
  for (const file of files) {
    f.append(file.field, new File([file.bytes], file.filename, { type: "application/octet-stream" }));
  }
  return f;
}

async function upload(f: FormData, withCookie = true) {
  const headers = new Headers();
  if (withCookie && cookie) headers.set("Cookie", cookie);
  const res = await fetch(`${base}/api/import/chat`, { method: "POST", body: f, headers });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // plain text
  }
  return { res, text, json };
}

const auth = () => ({ headers: { cookie } });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "wd-import-api-"));
  const config = testConfig(dir);
  db = openDb(config);
  runMigrations(db, config);
  seedSmokeFixture(db);
  app = createApp(config, db);
  app.listen({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${app.server!.port}`;
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const sc = setup.headers.get("set-cookie");
  cookie = sc ? sc.split(";")[0]! : "";
  expect(setup.status).toBe(200);
});

afterAll(() => {
  try {
    app?.stop();
  } finally {
    try {
      db?.close();
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("chat-export upload", () => {
  test("an unauthenticated upload is 401", async () => {
    const { res } = await upload(form({ chat_name: "Synthetic" }, [], EXPORT), false);
    expect(res.status).toBe(401);
  });

  test("an unauthenticated upload is refused before its body is read", async () => {
    // Not valid multipart. Were the body parsed before the session was
    // checked, the answer would be the parser's 400; the guard's 401 shows
    // the body was never read — whichever way the route's path is spelled.
    const send = (path: string, headers: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=zz", ...headers },
        body: "short, and not multipart",
      });
    for (const [path, headers] of [
      ["/api/import/chat", {}],
      ["/api/import/chat", { cookie: "wd_session=bogus" }],
      ["/api/import/chat/", {}],
      ["/api/import/%63hat", {}],
    ] as const) {
      const res = await send(path, headers);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized", message: "Login required." });
    }
  });

  test("the check before the parse sees the session cookie wherever it sits in the header", async () => {
    // It reads the raw header, not the parsed cookie jar (which does not
    // exist that early), so a session beside other cookies must still count.
    const res = await fetch(`${base}/api/import/chat`, {
      method: "POST",
      headers: { cookie: `theme=dark; ${cookie}; locale=id` },
      body: form(
        { chat_name: "Synthetic cookie among others" },
        [],
        "[1/11/24, 09.00.00] Synthetic Alice: synthetic line beside other cookies",
      ),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { imported: number }).imported).toBe(1);
  });

  test("the upload returns a report with imported / duplicates / media counts", async () => {
    const { res, json } = await upload(
      form({ chat_name: "Synthetic imported", self_name: "Synthetic account" }, [{ field: "media", filename: "SYNTHETIC-PHOTO.png", bytes: PNG }], EXPORT),
    );
    expect(res.status).toBe(200);
    expect(json?.ok).toBe(true);
    expect(json?.imported).toBe(3);
    expect(json?.duplicates).toBe(0);
    expect(json?.parsed).toBe(3);
    expect((json?.media as { matched: number }).matched).toBe(1);
    // No month filter was given: every month of the file is imported and
    // the report lists them.
    expect(json?.period).toBeNull();
    expect(json?.months).toEqual([{ month: "2024-11", messages: 3 }]);
    // The export's dates are `d/m/yy` with nothing to confirm the order,
    // so the parser says which order it applied. There is no "12-hour
    // time without AM/PM" note on a 24-hour export.
    expect(json?.notes).toEqual([
      "dates read day-first: no date in the file settles the order (choose Month first if the phone writes m/d/y)",
    ]);
    // No text of the export travels back beyond the counts.
    expect(JSON.stringify(json)).not.toContain("imported synthetic line");
  });

  test("the operator's date order is honoured", async () => {
    const { res, json } = await upload(
      form({ chat_name: "Synthetic month first", date_order: "mdy" }, [], "[3/4/24, 9:00:15 AM] Synthetic Alice: synthetic month-first line"),
    );
    expect(res.status).toBe(200);
    expect(json?.notes).toEqual([]);
    const row = db
      .query("SELECT timestamp FROM messages WHERE chat_jid = ?")
      .get(importChatJid("Synthetic month first")) as { timestamp: string };
    // 3/4 read month-first is 4 March; day-first it would be 3 April.
    expect(row.timestamp.slice(0, 10)).toBe("2024-03-04");
  });

  test("a second upload of the same export adds zero rows and reports duplicates", async () => {
    const { json } = await upload(form({ chat_name: "Synthetic imported", self_name: "Synthetic account" }, [], EXPORT));
    expect(json?.imported).toBe(0);
    expect(json?.duplicates).toBe(3);
    // An import is its own chat: there is no cross-source count to report.
    expect(json).not.toHaveProperty("already_present");
  });

  test("the media file opens with the session and is 401 without it", async () => {
    const chatJid = db.query("SELECT jid FROM chats WHERE name = 'Synthetic imported'").get() as { jid: string };
    const row = db.query("SELECT id FROM messages WHERE chat_jid = ? AND media_type = 'image'").get(chatJid.jid) as { id: string };
    const withSession = await fetch(`${base}/api/media/${encodeURIComponent(row.id)}/file`, { headers: { cookie } });
    expect(withSession.status).toBe(200);
    expect(withSession.headers.get("content-type")).toContain("image/png");
    const anon = await fetch(`${base}/api/media/${encodeURIComponent(row.id)}/file`);
    expect(anon.status).toBe(401);
  });

  test("imported rows are masked in exports: no raw JIDs, no bare numbers", async () => {
    const chatJid = db.query("SELECT jid FROM chats WHERE name = 'Synthetic imported'").get() as { jid: string };
    const res = await fetch(`${base}/api/export/chat/${encodeURIComponent(chatJid.jid)}?format=json`, auth());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Record<string, unknown>[]; scope: Record<string, unknown> };
    expect(body.messages.length).toBe(3);
    const raw = JSON.stringify(body);
    // The raw JID (a phone number for a direct chat) never appears.
    expect(raw).not.toContain(chatJid.jid);
    // A bare-phone SENDER NAME was hashed by the importer BEFORE storage,
    // so by export time it is already a hash: the number appears nowhere,
    // and the row's sender_name is 64 hex characters. (`sender_name_masked`
    // stays false because the stored value is no longer a phone number —
    // masking happened at import, which is the stronger guarantee.)
    expect(raw).not.toContain("628123456789");
    const bare = body.messages.find((m) => m.content === "synthetic bare-number line");
    expect(bare?.sender_name).toMatch(/^[0-9a-f]{64}$/);
    // The uploaded file is a stored file as far as exports are concerned.
    const image = body.messages.find((m) => m.media_type === "image");
    expect(image?.media_downloaded).toBe(true);
  });

  test("what a parked line said never reaches the store", async () => {
    const secret = "SYNTHETIC-PASSCODE-7777";
    const number = "628123456789";
    const text = `call ${number} passcode: ${secret}\n[1/10/24, 09.00.00] Synthetic Alice: synthetic parked-api body`;
    const { res, json } = await upload(form({ chat_name: "Synthetic parked api" }, [], text));
    expect(res.status).toBe(200);
    expect(json?.parked).toEqual([
      { line: 1, reason: "line does not start with a timestamp and has no message to continue" },
    ]);
    expect(JSON.stringify(json)).not.toContain(secret);
    expect(JSON.stringify(json)).not.toContain(number);
    expect(JSON.stringify(json)).not.toContain("synthetic parked-api body");

    const atRest = JSON.stringify(db.query("SELECT kind, line, detail FROM import_run_items").all());
    expect(atRest).not.toContain(secret);
    expect(atRest).not.toContain(number);
    expect(atRest).not.toContain("synthetic parked-api body");
  });

  test("the run list exposes counts, reasons and line numbers — never message text", async () => {
    const res = await fetch(`${base}/api/import/runs`, auth());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: Record<string, unknown>[] };
    expect(body.runs.length).toBeGreaterThan(0);
    // The chat is named so a run can be told from the others, and the
    // list is newest first: the re-import (0 imported, 3 duplicates)
    // sits above the first import (3 imported).
    const runs = body.runs.filter((r) => r.chat_name === "Synthetic imported");
    expect(runs.length).toBe(2);
    expect(runs[0]).toMatchObject({ status: "done", imported: 0, duplicates: 3, period: "2024-11" });
    expect(runs[1]).toMatchObject({ status: "done", imported: 3, duplicates: 0, period: "2024-11" });
    expect(JSON.stringify(body)).not.toContain("imported synthetic line");
    expect(JSON.stringify(body)).not.toContain("SYNTHETIC-PASSCODE-7777");
  });

  test("the GOWA-backed fetch of an imported placeholder is refused with the reason", async () => {
    await upload(form({ chat_name: "Synthetic media gap" }, [], "[1/11/24, 09.00.00] Synthetic Alice: image omitted"));
    const gap = db
      .query("SELECT id FROM messages WHERE chat_jid = ? AND media_type = 'image'")
      .get(importChatJid("Synthetic media gap")) as { id: string };
    const res = await fetch(`${base}/api/media/${encodeURIComponent(gap.id)}/fetch`, { method: "POST", ...auth() });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("media_fetch_skipped");
    expect(body.message).toMatch(/came from a chat export/i);
    // The row still says what the importer said, not "GOWA download failed".
    const media = db.query("SELECT fetch_state, error FROM media WHERE message_id = ?").get(gap.id) as {
      fetch_state: string;
      error: string;
    };
    expect(media).toEqual({ fetch_state: "missing", error: "no media file was uploaded for this placeholder" });
  });

  test("a fetch of an imported file that IS stored acknowledges it instead of refusing", async () => {
    await upload(
      form({ chat_name: "Synthetic media stored" }, [{ field: "media", filename: "SYNTHETIC-STORED.png", bytes: PNG }], "[1/11/24, 09.00.00] Synthetic Alice: image omitted"),
    );
    const stored = db
      .query("SELECT id FROM messages WHERE chat_jid = ? AND media_type = 'image'")
      .get(importChatJid("Synthetic media stored")) as { id: string };
    const res = await fetch(`${base}/api/media/${encodeURIComponent(stored.id)}/fetch`, { method: "POST", ...auth() });
    // 200 — not the 409 "re-import the chat" that a placeholder with no
    // file is answered with. The file is already there.
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; state: string; error: string | null };
    expect(body).toMatchObject({ ok: true, state: "downloaded", error: null });
  });

  test("the report lists the lines treated as notifications, and never what they said", async () => {
    const text = [
      "[1/11/24, 09.00.00] Synthetic Alice changed the group icon",
      "[1/11/24, 09.01.00] Synthetic Bob: synthetic line beside a notification",
      "[1/11/24, 09.02.00] You missed a voice call",
    ].join("\n");
    const { res, json } = await upload(form({ chat_name: "Synthetic notification lines" }, [], text));
    expect(res.status).toBe(200);
    expect(json?.imported).toBe(1);
    // Line numbers to open the export at — so the count can be spot-checked.
    expect(json?.system_lines).toBe(2);
    expect(json?.system).toEqual([{ line: 1 }, { line: 3 }]);
    // The numbers travel; the text does not. Not in the report…
    expect(JSON.stringify(json)).not.toContain("changed the group icon");
    expect(JSON.stringify(json)).not.toContain("missed a voice call");
    // …not in the run's stored items, not in the messages.
    const items = JSON.stringify(
      db.query("SELECT kind, line, detail FROM import_run_items WHERE run_id = ?").all(String(json?.run_id)),
    );
    const messages = JSON.stringify(db.query("SELECT content FROM messages WHERE chat_jid = ?").all(importChatJid("Synthetic notification lines")));
    expect(items).not.toContain("changed the group icon");
    expect(items).not.toContain("missed a voice call");
    expect(messages).not.toContain("changed the group icon");
    expect(messages).not.toContain("missed a voice call");
  });

  test("an imported chat is listed as imported, not as part of the GOWA sync scope", async () => {
    const res = await fetch(`${base}/api/chats`, auth());
    const body = (await res.json()) as { chats: Record<string, unknown>[] };
    const imported = body.chats.find((c) => c.name === "Synthetic imported")!;
    expect(imported.source).toBe("import");
    expect(imported.inclusion).toBe("imported");
    expect(imported.sync_status).toBeNull();
    // The GOWA fixture chats keep their own vocabulary.
    const synced = body.chats.find((c) => c.source === "gowa")!;
    expect(synced.inclusion).not.toBe("imported");
  });

  test("a malformed upload is refused with a message, not a crash", async () => {
    const runsBefore = (db.query("SELECT COUNT(*) AS c FROM import_runs").get() as { c: number }).c;
    const noFile = await upload(form({ chat_name: "Synthetic" }, [], null));
    expect(noFile.res.status).toBe(400);
    expect(String(noFile.json?.error)).toBe("bad_upload");
    const badPeriod = await upload(form({ chat_name: "Synthetic", period: "2024-99" }, [], EXPORT));
    expect(badPeriod.res.status).toBe(400);
    expect(String(badPeriod.json?.message)).toContain("month");
    const badOrder = await upload(form({ chat_name: "Synthetic", date_order: "sideways" }, [], EXPORT));
    expect(badOrder.res.status).toBe(400);
    expect(String(badOrder.json?.error)).toBe("bad_upload");
    // Each was refused before anything ran: no run is stored, and no chat
    // row exists for the name the uploads carried.
    expect((db.query("SELECT COUNT(*) AS c FROM import_runs").get() as { c: number }).c).toBe(runsBefore);
    expect((db.query("SELECT COUNT(*) AS c FROM chats WHERE name = 'Synthetic'").get() as { c: number }).c).toBe(0);
  });

  test("an oversized export is refused by its size", async () => {
    const before = (db.query("SELECT COUNT(*) AS c FROM import_runs").get() as { c: number }).c;
    const { res, json } = await upload(form({ chat_name: "Synthetic too big" }, [], "a".repeat(MAX_EXPORT_BYTES + 1)));
    expect(res.status).toBe(400);
    expect(String(json?.error)).toBe("import_refused");
    expect(String(json?.message)).toMatch(/larger than/i);
    // Nothing ran, nothing was stored.
    expect((db.query("SELECT COUNT(*) AS c FROM import_runs").get() as { c: number }).c).toBe(before);
    expect((db.query("SELECT COUNT(*) AS c FROM messages WHERE content LIKE 'aaaaaaaaaa%'").get() as { c: number }).c).toBe(0);
  });
});
