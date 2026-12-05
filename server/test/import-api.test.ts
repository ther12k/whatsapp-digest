// Chat-import API tests — the HTTP path the Settings screen calls.
//
// Synthetic data only: the export text and the media bytes are invented
// here. Verifies what the acceptance checks ask for and what a browser
// cannot show alone: an authenticated multipart upload, the returned
// report, a media file that opens only with the session, and masking in
// the exports of imported rows.
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runMigrations } from "../src/db";
import { createApp } from "../src/app";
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
    const { res } = await upload(form({ chat_name: "Synthetic", period: "2024-11" }, [], EXPORT), false);
    expect(res.status).toBe(401);
  });

  test("the upload returns a report with imported / duplicates / media counts", async () => {
    const { res, json } = await upload(
      form(
        { chat_name: "Synthetic imported", period: "2024-11", self_name: "Synthetic account" },
        [{ field: "media", filename: "SYNTHETIC-PHOTO.png", bytes: PNG }],
        EXPORT,
      ),
    );
    expect(res.status).toBe(200);
    expect(json?.ok).toBe(true);
    expect(json?.imported).toBe(3);
    expect(json?.duplicates).toBe(0);
    expect(json?.parsed).toBe(3);
    expect((json?.media as { matched: number }).matched).toBe(1);
    // The export's dates are `d/m/yy` and its times omit AM/PM, so the
    // parser reports those two format choices — never silently.
    expect(json?.notes).toEqual([
      "ambiguous d/m/yy date read day-first",
      "12-hour time without AM/PM read as 24-hour",
    ]);
  });

  test("a second upload of the same export adds zero rows and reports duplicates", async () => {
    const { json } = await upload(
      form({ chat_name: "Synthetic imported", period: "2024-11", self_name: "Synthetic account" }, [], EXPORT),
    );
    expect(json?.imported).toBe(0);
    expect(json?.duplicates).toBe(3);
    expect(json?.already_present).toMatchObject({ count: 3 });
  });

  test("the media file opens with the session and is 401 without it", async () => {
    const chatJid = db
      .query("SELECT jid FROM chats WHERE name = 'Synthetic imported'")
      .get() as { jid: string };
    const row = db
      .query("SELECT id FROM messages WHERE chat_jid = ? AND media_type = 'image'")
      .get(chatJid.jid) as { id: string };
    const withSession = await fetch(`${base}/api/media/${encodeURIComponent(row.id)}/file`, {
      headers: { cookie },
    });
    expect(withSession.status).toBe(200);
    expect(withSession.headers.get("content-type")).toContain("image/png");
    const anon = await fetch(`${base}/api/media/${encodeURIComponent(row.id)}/file`);
    expect(anon.status).toBe(401);
  });

  test("imported rows are masked in exports: no raw JIDs, no bare numbers", async () => {
    const chatJid = db
      .query("SELECT jid FROM chats WHERE name = 'Synthetic imported'")
      .get() as { jid: string };
    const res = await fetch(`${base}/api/export/chat/${encodeURIComponent(chatJid.jid)}?format=json`, {
      headers: { cookie },
    });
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
  });

  test("the run list exposes counts and parked items, never message bodies", async () => {
    const res = await fetch(`${base}/api/import/runs`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: Record<string, unknown>[] };
    expect(body.runs.length).toBeGreaterThan(0);
    const run = body.runs[0]!;
    expect(run.status).toBe("done");
    expect(run.imported).toBeDefined();
    expect(JSON.stringify(run)).not.toContain("imported synthetic line");
  });

  test("a malformed upload is refused with a message, not a crash", async () => {
    const noFile = await upload(form({ chat_name: "Synthetic", period: "2024-11" }, [], null));
    expect(noFile.res.status).toBe(400);
    expect(String(noFile.json?.error)).toBe("bad_upload");
    const badPeriod = await upload(form({ chat_name: "Synthetic", period: "2024-99" }, [], EXPORT));
    expect(badPeriod.res.status).toBe(400);
    expect(String(badPeriod.json?.message)).toContain("month");
  });
});
