// Real HTTP smoke test against a fresh temporary SQLite database seeded only
// with fictional data. GOWA is an isolated local 503 service; no external
// WhatsApp service, private history, or frontend build is needed.
//
//   cd server && bun test
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runMigrations } from "../src/db";
import { fetchOneMedia, fetchPendingMedia, pendingMediaRows } from "../src/media";
import { GowaClient } from "../src/gowa";
import { runBackup } from "../src/backup";
import { createApp } from "../src/app";
import { generationConfig } from "../src/llm";
import { putSettings } from "../src/settings";
import { DIRECT_JID, GROUP_JID, seedSmokeFixture, testConfig } from "./fixtures";

const PASSWORD = "synthetic-test-password-1";
const NEW_PASSWORD = "synthetic-test-password-2";
const GROUP_PATH = `/api/chats/${encodeURIComponent(GROUP_JID)}`;
const GROUP_IDS = Array.from({ length: 8 }, (_, i) => `synthetic-group-${String(i + 1).padStart(2, "0")}`);
const ALL_IDS = [...GROUP_IDS, "synthetic-direct-01"];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

let dir: string;
let db: Database;
let base: string;
let app: ReturnType<typeof createApp>;
let source: ReturnType<typeof Bun.serve>;
let cookie = "";

async function req(path: string, opts: RequestInit = {}) {
  const headers = new Headers(opts.headers);
  if (cookie) headers.set("Cookie", cookie);
  const res = await fetch(`${base}${path}`, { ...opts, headers });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Plain-text body, such as the 503 frontend placeholder.
  }
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0]!;
  return { res, text, json: json as Record<string, unknown> | null };
}

function assertBackup(path: string) {
  const check = new Database(path, { readonly: true });
  try {
    expect((check.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
    const rows = check.query("SELECT id, content FROM messages ORDER BY id").all() as { id: string; content: string | null }[];
    expect(rows.map((row) => row.id)).toEqual([...ALL_IDS].sort());
    expect(rows.find((row) => row.id === "synthetic-group-02")?.content).toContain("FAKE-PASSCODE-FIXTURE");
  } finally {
    check.close();
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wd-smoke-"));
  // A server bound to an ephemeral loopback port always returns failure,
  // unlike assuming an arbitrary port is unused on the test machine.
  source = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("synthetic source unavailable", { status: 503 }),
  });
  const config = testConfig(dir, { gowaBaseUrl: `http://127.0.0.1:${source.port}` });
  db = openDb(config);
  let backupRequested = false;
  const migration = runMigrations(db, config, { onBeforeMigrate: () => { backupRequested = true; } });
  expect(migration).toEqual({ applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], version: 11 });
  expect(backupRequested).toBe(false);
  seedSmokeFixture(db);
  app = createApp(config, db);
  app.listen({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${app.server!.port}`;
});

afterAll(() => {
  try { app?.stop(); } finally {
    try { source?.stop(true); } finally {
      try { db?.close(); } finally {
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

describe("health + frontend placeholder", () => {
  test("GET /api/health reports reachability without disclosing the store", async () => {
    const { res, json } = await req("/api/health");
    expect(res.status).toBe(200);
    expect(json?.status).toBe("ok");
    expect(json?.schema_version).toBe(11);
    expect(json?.gowa).toMatchObject({ connected: null });
    // Public endpoint: no DB path, no row counts, no upstream URL.
    expect(json).not.toHaveProperty("db");
    expect(json).not.toHaveProperty("env");
    expect(JSON.stringify(json)).not.toContain(".db");
    expect(JSON.stringify(json)).not.toContain("127.0.0.1");
  });

  test("GET / answers 503 when the frontend is not built", async () => {
    const { res, text } = await req("/");
    expect(res.status).toBe(503);
    expect(text).toContain("frontend has not been built");
  });
});

describe("auth flow", () => {
  // Elysia 2's default validation response is 422 problem+json. This app
  // answers 400 {error:"validation_error"} and always has; the override in
  // app.ts is what keeps that true, so it is asserted here.
  test("a too-short setup password is a 400 validation_error, not Elysia 2's default 422", async () => {
    const short = await req("/api/auth/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "x" }),
    });
    expect(short.res.status).toBe(400);
    expect(short.res.headers.get("content-type")).toContain("application/json");
    expect(short.json?.error).toBe("validation_error");
    expect(String(short.json?.message)).toContain("ValidationError");
    // Nothing was created by the rejected call.
    expect((await req("/api/auth/status")).json?.setup_required).toBe(true);
  });

  test("setup required at first, then setup works once", async () => {
    const { json } = await req("/api/auth/status");
    expect(json?.setup_required).toBe(true);
    expect(json?.authenticated).toBe(false);

    const first = await req("/api/auth/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(first.res.status).toBe(200);
    expect(first.json?.ok).toBe(true);

    const again = await req("/api/auth/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "another-synthetic-password" }),
    });
    expect(again.res.status).toBe(409);
    expect(again.json?.error).toBe("already_setup");
  });

  test("the session cookie keeps its flags across the framework upgrade", async () => {
    // A real login: setup already ran above, so this is the cookie a browser
    // would receive.
    const login = await req("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(login.res.status).toBe(200);
    const raw = login.res.headers.get("set-cookie") ?? "";
    expect(raw).toContain("wd_session=");
    expect(raw.toLowerCase()).toContain("httponly");
    expect(raw.toLowerCase()).toContain("samesite=lax");
    expect(raw).toContain("Path=/");
    // env=test, so Secure must NOT be set (it would break plain-HTTP tests).
    expect(raw.toLowerCase()).not.toContain("secure");
    cookie = raw.split(";")[0]!;
  });

  test("wrong password is 401, right password logs in and sets a session cookie", async () => {
    cookie = "";
    const bad = await req("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "wrong-synthetic-password" }),
    });
    expect(bad.res.status).toBe(401);

    const good = await req("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(good.res.status).toBe(200);
    expect(cookie).toContain("wd_session=");
    const status = await req("/api/auth/status");
    expect(status.json?.authenticated).toBe(true);
    expect(status.json?.setup_required).toBe(false);
  });

  test("unauthenticated /api/chats is 401", async () => {
    const saved = cookie;
    cookie = "";
    const { res } = await req("/api/chats");
    expect(res.status).toBe(401);
    cookie = saved;
  });

  test("login rate limit: 5 failures then 429 (separate test IP)", async () => {
    const ip = { "x-forwarded-for": "203.0.113.99" };
    for (let i = 0; i < 5; i++) {
      const r = await req("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", ...ip },
        body: JSON.stringify({ password: "wrong-synthetic-password" }),
      });
      expect(r.res.status).toBe(401);
    }
    const locked = await req("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", ...ip },
      body: JSON.stringify({ password: "wrong-synthetic-password" }),
    });
    expect(locked.res.status).toBe(429);
    expect(locked.json?.error).toBe("locked_out");
  });
});

describe("synthetic stored data", () => {
  test("GET /api/chats lists group and direct chat with separate counts and inclusion", async () => {
    const { res, json } = await req("/api/chats");
    expect(res.status).toBe(200);
    const chats = json?.chats as Record<string, unknown>[];
    expect(chats).toHaveLength(2);
    expect(chats.find((c) => c.jid === GROUP_JID)).toMatchObject({ name: "Synthetic group", message_count: 8, inclusion: "included" });
    expect(chats.find((c) => c.jid === DIRECT_JID)).toMatchObject({ name: "Synthetic direct chat", message_count: 1, inclusion: "stored_only" });
  });

  test("chat messages contain exactly the seeded group IDs in timeline order", async () => {
    const { res, json } = await req(`${GROUP_PATH}/messages?limit=200`);
    expect(res.status).toBe(200);
    expect(json?.total).toBe(8);
    const messages = json?.messages as Record<string, unknown>[];
    expect(messages.map((m) => m.id)).toEqual(GROUP_IDS);
    expect(messages[0]?.timestamp).toBe("2024-11-01T09:00:00+07:00");
    expect(messages[7]?.timestamp).toBe("2024-12-04T09:00:00+07:00");
    expect(messages[7]).toMatchObject({ content: null, media_type: "image", filename: "synthetic-image.png" });
  });

  test("pagination crosses equal timestamps without omissions or duplicates and pages forward", async () => {
    const newest = await req(`${GROUP_PATH}/messages?limit=3`);
    expect(newest.res.status).toBe(200);
    expect((newest.json?.messages as { id: string }[]).map((m) => m.id)).toEqual(GROUP_IDS.slice(5));
    expect(newest.json?.next_cursor).toBeNull();
    expect(newest.json?.prev_cursor).toBeTruthy();
    const middle = await req(`${GROUP_PATH}/messages?limit=3&cursor=${encodeURIComponent(String(newest.json?.prev_cursor))}`);
    expect(middle.res.status).toBe(200);
    expect((middle.json?.messages as { id: string }[]).map((m) => m.id)).toEqual(GROUP_IDS.slice(2, 5));
    const oldest = await req(`${GROUP_PATH}/messages?limit=3&cursor=${encodeURIComponent(String(middle.json?.prev_cursor))}`);
    expect(oldest.res.status).toBe(200);
    expect((oldest.json?.messages as { id: string }[]).map((m) => m.id)).toEqual(GROUP_IDS.slice(0, 2));
    expect(oldest.json?.prev_cursor).toBeNull();
    const forward = await req(`${GROUP_PATH}/messages?limit=3&direction=after&cursor=${encodeURIComponent(String(middle.json?.next_cursor))}`);
    expect(forward.res.status).toBe(200);
    expect((forward.json?.messages as { id: string }[]).map((m) => m.id)).toEqual(GROUP_IDS.slice(5));
  });

  test("sender filter returns only the matching sender's messages", async () => {
    const { res, json } = await req(`${GROUP_PATH}/messages?limit=200&sender=Alice`);
    expect(res.status).toBe(200);
    expect(json?.total).toBe(4);
    const messages = json?.messages as Record<string, unknown>[];
    expect(messages.map((m) => m.id)).toEqual([GROUP_IDS[0], GROUP_IDS[2], GROUP_IDS[4], GROUP_IDS[6]]);
    expect(messages.every((m) => m.sender_name === "Synthetic Alice")).toBe(true);
  });

  test("FTS search finds only matching messages and highlights the term", async () => {
    const { res, json } = await req("/api/search?q=fixtureterm");
    expect(res.status).toBe(200);
    expect(json?.total).toBe(3);
    const messages = json?.messages as Record<string, unknown>[];
    expect(messages.map((m) => m.id).sort()).toEqual([GROUP_IDS[0], GROUP_IDS[3], "synthetic-direct-01"].sort());
    expect(messages.every((m) => String(m.snippet).includes("<mark>fixtureterm</mark>"))).toBe(true);
    const filtered = await req(`/api/search?q=fixtureterm&chat=${encodeURIComponent(GROUP_JID)}`);
    expect(filtered.res.status).toBe(200);
    expect(filtered.json?.total).toBe(2);
    expect((filtered.json?.messages as { id: string }[]).map((m) => m.id).sort()).toEqual([GROUP_IDS[0], GROUP_IDS[3]].sort());
  });

  test("digests report each chat and month as not yet generated", async () => {
    const { res, json } = await req("/api/digests");
    expect(res.status).toBe(200);
    expect(json?.windows).toEqual([]);
    expect(json?.generation_state).toBe("not_configured");
    // Generation is described by an object, never a bare "ok": it says
    // what is configured and why nothing can run, so a caller cannot read
    // it as "a digest exists".
    const gen = json?.generation as Record<string, unknown>;
    expect(gen.enabled).toBe(false);
    expect(gen.configured).toBe(false);
    expect(String(gen.problem)).toContain("generation is off");
    expect(gen.last_run).toBeNull();
    const months = json?.months as Record<string, unknown>[];
    expect(months).toHaveLength(3);
    expect(months.find((m) => m.chat_jid === GROUP_JID && m.period === "2024-11")).toMatchObject({ digest_status: "not-yet-generated", message_count: 4, can_generate: false });
    expect(months.find((m) => m.chat_jid === GROUP_JID && m.period === "2024-12")).toMatchObject({ digest_status: "not-yet-generated", message_count: 4 });
    expect(months.find((m) => m.chat_jid === DIRECT_JID && m.period === "2024-11")).toMatchObject({ digest_status: "not-yet-generated", message_count: 1 });
    for (const m of months) expect(m.window_id).toBeNull();
  });

  test("jobs exposes the synthetic sync checkpoints", async () => {
    const { res, json } = await req("/api/jobs");
    expect(res.status).toBe(200);
    const sync = json?.sync_state as Record<string, unknown>[];
    expect(sync.find((s) => s.chat_jid === GROUP_JID)).toMatchObject({ status: "done", oldest_fetched_id: GROUP_IDS[0] });
    expect(sync.find((s) => s.chat_jid === DIRECT_JID)).toMatchObject({ status: "done", oldest_fetched_id: "synthetic-direct-01" });
  });
});

describe("media delivery (authenticated only)", () => {
  const IMAGE_MESSAGE_ID = "synthetic-group-08";
  // Real PNG signature so the MIME sniff and the test agree.
  const IMAGE_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const EXPIRED_MESSAGE_ID = "synthetic-expired";
  const stubConfig = () => testConfig(dir, { gowaBaseUrl: `http://127.0.0.1:${stub.port}` });
  let stub: ReturnType<typeof Bun.serve>;
  const calls = { download: 0, static: 0, voice: 0 };

  beforeAll(() => {
    // A synthetic gateway that answers the media calls and nothing else.
    // file_url deliberately points at a host that does not exist: the client
    // must take only the PATH and talk to its own configured base URL.
    stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/message/${IMAGE_MESSAGE_ID}/download`) {
          calls.download += 1;
          if (url.searchParams.get("phone") !== GROUP_JID) {
            return Response.json({ code: "VALIDATION_ERROR", message: "phone: cannot be blank." });
          }
          return Response.json({
            code: "SUCCESS",
            results: {
              message_id: IMAGE_MESSAGE_ID,
              file_path: "statics/media/synthetic/synthetic-image.png",
              file_url: "http://gowa.invalid/statics/media/synthetic/synthetic-image.png",
              filename: "synthetic-image.png",
              file_size: IMAGE_BYTES.byteLength,
            },
          });
        }
        if (url.pathname === `/message/${EXPIRED_MESSAGE_ID}/download`) {
          return Response.json({
            code: "INTERNAL_SERVER_ERROR",
            message:
              "failed to download media: re-upload request failed: timed out waiting for the phone to re-upload the media; original download error: download failed with status code 410",
          });
        }
        if (url.pathname === "/message/synthetic-voice/download") {
          calls.voice += 1;
          return Response.json({ code: "SUCCESS", results: { file_url: "http://gowa.invalid/statics/voice.ogg" } });
        }
        if (url.pathname === "/statics/media/synthetic/synthetic-image.png") {
          calls.static += 1;
          return new Response(IMAGE_BYTES, { headers: { "content-type": "image/png" } });
        }
        return new Response("synthetic route unavailable", { status: 404 });
      },
    });
  });
  afterAll(() => stub?.stop(true));

  test("GET /api/media lists metadata with no file URL before a file exists", async () => {
    const { res, json } = await req("/api/media");
    expect(res.status).toBe(200);
    const items = json?.items as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      message_id: IMAGE_MESSAGE_ID,
      media_type: "image",
      can_open: false,
      file_url: null,
      voice_note: false,
      fetch_state: "missing",
    });
    expect(json?.counts).toEqual({ downloaded: 0, expired: 0, failed: 0, pending: 1 });
    expect(json?.to_fetch).toBe(1);
    expect(json?.fetch_running).toBe(false);
    expect(json?.storage_enabled).toBe(true);
    // The list is an authed reader route, but it still never hands out a
    // server path or a gateway URL.
    expect(JSON.stringify(json)).not.toContain(dir);
    expect(JSON.stringify(json)).not.toContain("127.0.0.1");
  });

  test("every media route answers 401 without a session", async () => {
    const saved = cookie;
    cookie = "";
    for (const [path, init] of [
      ["/api/media", {}],
      [`/api/media/${IMAGE_MESSAGE_ID}`, {}],
      [`/api/media/${IMAGE_MESSAGE_ID}/file`, {}],
      ["/api/media/fetch", { method: "POST" }],
      [`/api/media/${IMAGE_MESSAGE_ID}/fetch`, { method: "POST" }],
    ] as [string, RequestInit][]) {
      const { res } = await req(path, init);
      expect(res.status).toBe(401);
    }
    cookie = saved;
  });

  test("message rows never carry the WhatsApp media URL or the server path", async () => {
    const { json } = await req(`${GROUP_PATH}/messages?limit=200&view=media`);
    const rows = json?.messages as Record<string, unknown>[];
    const mediaRow = rows.find((m) => m.id === IMAGE_MESSAGE_ID);
    expect(mediaRow).toBeDefined();
    expect(mediaRow).not.toHaveProperty("media_url");
    expect(mediaRow).not.toHaveProperty("media_path");
    expect(mediaRow?.media_fetch_state).toBeNull();
  });

  test("a gateway that cannot deliver records a retryable failure, not a fake file", async () => {
    // The app under test points at the deliberately dead source.
    const { res, json } = await req(`/api/media/${IMAGE_MESSAGE_ID}/fetch`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(json?.ok).toBe(false);
    expect(json?.state).toBe("failed");
    const row = db.query("SELECT fetch_state, local_path, error FROM media WHERE message_id = ?").get(IMAGE_MESSAGE_ID) as {
      fetch_state: string;
      local_path: string | null;
      error: string | null;
    };
    expect(row.fetch_state).toBe("failed");
    expect(row.local_path).toBeNull();
    expect(row.error).toBeTruthy();
    expect(pendingMediaRows(db).some((r) => r.message_id === IMAGE_MESSAGE_ID)).toBe(true);
    const file = await req(`/api/media/${IMAGE_MESSAGE_ID}/file`);
    expect(file.res.status).toBe(404);
    db.query("DELETE FROM media WHERE message_id = ?").run(IMAGE_MESSAGE_ID);
  });

  test("Store media bodies = off blocks downloads without touching stored files", async () => {
    const put = await req("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ storeMediaBodies: false }),
    });
    expect(put.res.status).toBe(200);
    try {
      const all = await req("/api/media/fetch", { method: "POST" });
      expect(all.res.status).toBe(409);
      expect(all.json?.error).toBe("media_storage_disabled");
      const one = await req(`/api/media/${IMAGE_MESSAGE_ID}/fetch`, { method: "POST" });
      expect(one.res.status).toBe(409);
      expect(one.json?.error).toBe("media_fetch_skipped");
      const listed = await req("/api/media");
      expect(listed.json?.storage_enabled).toBe(false);
      const direct = await fetchPendingMedia(db, stubConfig(), new GowaClient(stubConfig()));
      expect(direct).toMatchObject({ attempted: 0, downloaded: 0, remaining: 1 });
      expect(calls.download).toBe(0);
      expect(db.query("SELECT 1 FROM media WHERE message_id = ?").get(IMAGE_MESSAGE_ID)).toBeNull();
    } finally {
      await req("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ storeMediaBodies: true }),
      });
    }
  });

  test("a source-expired file is recorded once and left alone by bulk runs", async () => {
    db.query(
      `INSERT INTO messages (id, chat_jid, sender_jid, sender_name, timestamp, content, media_type, filename, file_length)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(EXPIRED_MESSAGE_ID, GROUP_JID, "synthetic-bob@s.whatsapp.net", "Synthetic Bob", "2024-12-05T09:00:00+07:00", null, "image", "expired.jpg", 10);
    try {
      const first = await fetchOneMedia(db, stubConfig(), new GowaClient(stubConfig()), EXPIRED_MESSAGE_ID);
      expect(first.state).toBe("expired");
      const row = db.query("SELECT fetch_state, local_path, error FROM media WHERE message_id = ?").get(EXPIRED_MESSAGE_ID) as {
        fetch_state: string;
        local_path: string | null;
        error: string | null;
      };
      expect(row.fetch_state).toBe("expired");
      expect(row.local_path).toBeNull();
      expect(row.error).toContain("status code 410");
      // Bulk runs skip it: retrying costs the gateway a fixed ~30 s.
      const bulk = await fetchPendingMedia(db, stubConfig(), new GowaClient(stubConfig()));
      expect(bulk.attempted).toBe(1); // only the still-missing image
      expect(pendingMediaRows(db).map((r) => r.message_id)).not.toContain(EXPIRED_MESSAGE_ID);
      // A manual single-file fetch is allowed to try again.
      const again = await fetchOneMedia(db, stubConfig(), new GowaClient(stubConfig()), EXPIRED_MESSAGE_ID);
      expect(again.state).toBe("expired");
    } finally {
      db.query("DELETE FROM media WHERE message_id = ?").run(EXPIRED_MESSAGE_ID);
      db.query("DELETE FROM messages WHERE id = ?").run(EXPIRED_MESSAGE_ID);
    }
  });

  test("no media file is written into the repository", async () => {
    const repo = join(import.meta.dir, "..", "..");
    const tracked = Bun.spawnSync(["git", "ls-files"], { cwd: repo });
    const files = tracked.stdout.toString().split("\n").filter(Boolean);
    expect(files.some((f) => /(^|\/)data\/media\//.test(f))).toBe(false);
  });
});

describe("media through a working gateway", () => {
  const IMAGE_MESSAGE_ID = "synthetic-group-08";
  const IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  let dir2: string;
  let db2: Database;
  let app2: ReturnType<typeof createApp>;
  let base2: string;
  let cookie2 = "";
  let stub: ReturnType<typeof Bun.serve>;
  const calls = { download: 0, voice: 0 };

  async function req2(path: string, opts: RequestInit = {}) {
    const headers = new Headers(opts.headers);
    if (cookie2) headers.set("Cookie", cookie2);
    const res = await fetch(`${base2}${path}`, { ...opts, headers });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // plain-text body
    }
    return { res, text, json: json as Record<string, unknown> | null };
  }

  beforeAll(async () => {
    // A second, isolated app whose gateway actually delivers files, so the
    // whole HTTP path (sync → background fetch → polling → serving) is real.
    stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/app/status") {
          return Response.json({ code: "SUCCESS", results: { is_logged_in: true, is_connected: true } });
        }
        if (url.pathname === "/chats" || /^\/chat\/[^/]+\/messages$/.test(url.pathname)) {
          return Response.json({ code: "SUCCESS", results: [] });
        }
        if (url.pathname === `/message/${IMAGE_MESSAGE_ID}/download`) {
          calls.download += 1;
          return Response.json({
            code: "SUCCESS",
            results: {
              message_id: IMAGE_MESSAGE_ID,
              file_path: "statics/media/synthetic/synthetic-image.png",
              file_url: "http://gowa.invalid/statics/media/synthetic/synthetic-image.png",
              filename: "synthetic-image.png",
            },
          });
        }
        if (url.pathname === "/message/synthetic-voice/download") {
          calls.voice += 1;
          return Response.json({ code: "SUCCESS", results: { file_url: "http://gowa.invalid/statics/voice.ogg" } });
        }
        if (url.pathname === "/statics/media/synthetic/synthetic-image.png") {
          return new Response(IMAGE_BYTES, { headers: { "content-type": "image/png" } });
        }
        return new Response("synthetic route unavailable", { status: 404 });
      },
    });
    dir2 = mkdtempSync(join(tmpdir(), "wd-media-"));
    const config = testConfig(dir2, { gowaBaseUrl: `http://127.0.0.1:${stub.port}` });
    db2 = openDb(config);
    runMigrations(db2, config);
    seedSmokeFixture(db2);
    app2 = createApp(config, db2);
    app2.listen({ port: 0, hostname: "127.0.0.1" });
    base2 = `http://127.0.0.1:${app2.server!.port}`;
    const setup = await fetch(`${base2}/api/auth/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const setCookie = setup.headers.get("set-cookie");
    cookie2 = setCookie ? setCookie.split(";")[0]! : "";
    expect(setup.status).toBe(200);
  });

  afterAll(async () => {
    try {
      app2?.stop();
    } finally {
      try {
        db2?.close();
      } finally {
        if (dir2) rmSync(dir2, { recursive: true, force: true });
        stub?.stop(true);
      }
    }
  });

  test("sync returns at once, media lands in the background, and /api/media reports both", async () => {
    const before = calls.download;
    const { res, json } = await req2("/api/sync/run", { method: "POST" });
    expect(res.status).toBe(200);
    expect(json?.ok).toBe(true);
    expect(json?.media).toMatchObject({ background: true, remaining: 1, downloaded: 0 });
    // The response does not wait for the file; this poll is what the browser does.
    let listed = await req2("/api/media");
    for (let i = 0; i < 50 && listed.json?.fetch_running === true; i++) {
      await new Promise((r) => setTimeout(r, 20));
      listed = await req2("/api/media");
    }
    expect(listed.json?.fetch_running).toBe(false);
    expect(calls.download).toBe(before + 1);
    const item = (listed.json?.items as Record<string, unknown>[]).find((i) => i.message_id === IMAGE_MESSAGE_ID);
    expect(item).toMatchObject({ fetch_state: "downloaded", can_open: true, bytes: IMAGE_BYTES.byteLength });
    expect(item?.file_url).toBe(`/api/media/${IMAGE_MESSAGE_ID}/file`);
    expect(listed.json?.counts).toEqual({ downloaded: 1, expired: 0, failed: 0, pending: 0 });
    expect(listed.json?.to_fetch).toBe(0);

    // Message rows carry the state the reader needs, and nothing else.
    const msgs = await req2(`/api/chats/${encodeURIComponent(GROUP_JID)}/messages?limit=200&view=media`);
    const row = (msgs.json?.messages as Record<string, unknown>[]).find((m) => m.id === IMAGE_MESSAGE_ID);
    expect(row?.media_fetch_state).toBe("downloaded");
    expect(row).not.toHaveProperty("media_path");

    // A second sync has nothing left to fetch: no new gateway call.
    const second = await req2("/api/sync/run", { method: "POST" });
    expect(second.json?.media).toMatchObject({ background: false, remaining: 0 });
    expect(calls.download).toBe(before + 1);
  });

  test("the stored file is served with its real bytes, MIME type and both dispositions", async () => {
    const file = await fetch(`${base2}/api/media/${IMAGE_MESSAGE_ID}/file`, { headers: { Cookie: cookie2 } });
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(file.headers.get("content-disposition")).toContain("inline");
    expect(file.headers.get("content-disposition")).toContain(`filename="synthetic-image.png"`);
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(file.headers.get("cache-control")).toContain("private");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(Buffer.from(IMAGE_BYTES));

    const dl = await fetch(`${base2}/api/media/${IMAGE_MESSAGE_ID}/file?download=1`, { headers: { Cookie: cookie2 } });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(dl.headers.get("content-disposition")).toContain("filename*=UTF-8''synthetic-image.png");

    // The same URL without a session is not a file.
    const anon = await fetch(`${base2}/api/media/${IMAGE_MESSAGE_ID}/file`);
    expect(anon.status).toBe(401);
  });

  test("backups carry the media tree next to the database copy", async () => {
    const result = runBackup(db2, testConfig(dir2, { gowaBaseUrl: `http://127.0.0.1:${stub.port}` }), "media-test");
    expect(result.mediaFiles).toBe(1);
    expect(result.mediaBytes).toBe(IMAGE_BYTES.byteLength);
    expect(result.mediaPath).toBeTruthy();
    expect(existsSync(result.mediaPath!)).toBe(true);
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    const copied = walk(result.mediaPath!);
    expect(copied).toHaveLength(1);
    expect(readFileSync(copied[0]!).equals(Buffer.from(IMAGE_BYTES))).toBe(true);
  });

  test("a row that says downloaded but lost its file counts as pending again", async () => {
    const row = db2.query("SELECT local_path FROM media WHERE message_id = ?").get(IMAGE_MESSAGE_ID) as { local_path: string };
    const original = row.local_path;
    rmSync(original);
    expect(pendingMediaRows(db2).map((r) => r.message_id)).toContain(IMAGE_MESSAGE_ID);
    // And the file route says so rather than serving a 500.
    const file = await fetch(`${base2}/api/media/${IMAGE_MESSAGE_ID}/file`, { headers: { Cookie: cookie2 } });
    expect(file.status).toBe(404);
    // A fetch restores it.
    const restored = await fetchOneMedia(db2, testConfig(dir2, { gowaBaseUrl: `http://127.0.0.1:${stub.port}` }), new GowaClient(testConfig(dir2, { gowaBaseUrl: `http://127.0.0.1:${stub.port}` })), IMAGE_MESSAGE_ID);
    expect(restored.state).toBe("downloaded");
    expect(existsSync(original)).toBe(true);
  });

  test("voice notes are listed only — never fetched, never transcribed", async () => {
    db2.query(
      `INSERT INTO messages (id, chat_jid, sender_jid, sender_name, timestamp, content, media_type, filename, file_length)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("synthetic-voice", GROUP_JID, "synthetic-bob@s.whatsapp.net", "Synthetic Bob", "2024-12-06T09:00:00+07:00", null, "ptt", "voice.ogg", 2048);
    try {
      const listed = await req2("/api/media");
      const item = (listed.json?.items as Record<string, unknown>[]).find((i) => i.message_id === "synthetic-voice");
      expect(item).toMatchObject({ voice_note: true, fetch_state: "missing", can_open: false });
      const bulk = await req2("/api/media/fetch", { method: "POST" });
      expect(bulk.json).toMatchObject({ started: false, running: false, pending: 0 });
      const one = await req2("/api/media/synthetic-voice/fetch", { method: "POST" });
      expect(one.res.status).toBe(409);
      expect(one.json?.error).toBe("media_fetch_skipped");
      expect(String(one.json?.message)).toContain("Voice notes");
      expect(calls.voice).toBe(0);
    } finally {
      db2.query("DELETE FROM media WHERE message_id = 'synthetic-voice'");
      db2.query("DELETE FROM messages WHERE id = 'synthetic-voice'");
    }
  });
});

describe("sync + backup with GOWA unavailable", () => {
  test("failed sync pauses job and leaves messages and checkpoints unchanged", async () => {
    const rowsBefore = db.query("SELECT id, content FROM messages ORDER BY id").all();
    const checkpointsBefore = db.query("SELECT * FROM sync_state ORDER BY chat_jid").all();
    const { res, json } = await req("/api/sync/run", { method: "POST" });
    expect(res.status).toBe(503);
    expect(json?.error).toBe("source_unavailable");
    expect(json?.ok).toBe(false);
    expect(json?.totalFetched).toBe(0);
    expect(json?.totalInserted).toBe(0);
    const jobs = await req("/api/jobs");
    const list = jobs.json?.jobs as Record<string, unknown>[];
    const syncJob = list.find((j) => j.id === json?.jobId);
    expect(syncJob).toMatchObject({ kind: "sync", status: "paused", error_code: "source_disconnected" });
    expect(db.query("SELECT id, content FROM messages ORDER BY id").all()).toEqual(rowsBefore);
    expect(db.query("SELECT * FROM sync_state ORDER BY chat_jid").all()).toEqual(checkpointsBefore);
  });

  test("POST /api/backup creates an openable backup containing the synthetic rows", async () => {
    const { res, json } = await req("/api/backup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "smoke-test" }),
    });
    expect(res.status).toBe(200);
    expect(json?.ok).toBe(true);
    expect(String(json?.filename)).toMatch(/^digest-\d{4}-\d{2}-\d{2}-\d{6}-smoke-test\.db$/);
    expect(existsSync(String(json?.path))).toBe(true);
    assertBackup(String(json?.path));
  });
});

describe("settings + exports (single store)", () => {
  test("GET /api/settings returns defaults; PUT persists valid keys and ignores unknown keys", async () => {
    const before = await req("/api/settings");
    expect(before.res.status).toBe(200);
    const s0 = before.json?.settings as Record<string, unknown>;
    expect(s0.timezone).toBe("Asia/Jakarta");
    expect(s0.chunkDays).toBe(5);
    const put = await req("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chunkDays: 7, workspaceName: "Synthetic workspace", nope: true, density: "wide" }),
    });
    expect(put.res.status).toBe(200);
    // Unknown key -> ignored; known key with a refused value -> rejected.
    expect(put.json?.ignored as string[]).toEqual(["nope"]);
    expect(((put.json?.rejected ?? []) as { key: string }[]).map((r) => r.key)).toEqual(["density"]);
    const after = await req("/api/settings");
    const s1 = after.json?.settings as Record<string, unknown>;
    expect(s1.chunkDays).toBe(7);
    expect(s1.workspaceName).toBe("Synthetic workspace");
    expect(s1.density).toBe("comfortable");
    const row = db.query("SELECT value FROM app_settings WHERE key = 'chunkDays'").get() as { value: string };
    expect(row.value).toBe("7");
  });

  test("a credential-shaped value is refused in every digest model field, including the subagent", async () => {
    for (const key of ["digestPrimaryModel", "digestSubmodelModel", "digestFallbackModels"]) {
      const put = await req("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [key]: "sk-synthetic-not-a-real-key-0123456789abcdef" }),
      });
      expect(put.res.status).toBe(200);
      // Known key, refused value: reported under `rejected` with a reason.
      const rejected = (put.json?.rejected ?? []) as { key: string; reason: string }[];
      expect(rejected.map((r) => r.key)).toContain(key);
      expect(rejected.find((r) => r.key === key)?.reason).toContain("credential");
    }
    const after = await req("/api/settings");
    const s = after.json?.settings as Record<string, unknown>;
    expect(s.digestPrimaryModel).not.toContain("sk-");
    expect(s.digestSubmodelModel).not.toContain("sk-");
    expect(s.digestFallbackModels).not.toContain("sk-");
  });

  test("a base URL outside the allowed hosts is refused, and the key would not follow it", async () => {
    for (const url of ["http://evil.example.com/v1", "https://unlisted.example.com/v1", "not a url"]) {
      const put = await req("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ digestApiBaseUrl: url }),
      });
      expect(put.res.status).toBe(200);
      const rejected = (put.json?.rejected ?? []) as { key: string; reason: string }[];
      expect(rejected.map((r) => r.key)).toContain("digestApiBaseUrl");
    }
    // Defense in depth: even a disallowed URL arriving via the environment
    // (which PUT cannot veto) makes generation refuse rather than send.
    // The switch is off in this suite, so it is enabled for this one check.
    putSettings(db, { digestGenerationEnabled: true });
    process.env.DIGEST_API_BASE_URL = "https://unlisted.example.com/v1";
    try {
      const cfg = generationConfig(db);
      expect(cfg.problem).toContain("not allowed");
    } finally {
      delete process.env.DIGEST_API_BASE_URL;
      putSettings(db, { digestGenerationEnabled: false });
    }
  });

  test("unauthenticated export is 401", async () => {
    const saved = cookie;
    cookie = "";
    const { res } = await req("/api/export/month/202411?format=json");
    expect(res.status).toBe(401);
    cookie = saved;
  });

  test("November JSON export masks fake credentials, retains meeting ID, and hashes JIDs", async () => {
    const { res, json } = await req("/api/export/month/202411?format=json");
    expect(res.status).toBe(200);
    expect(json?.message_count).toBe(5);
    const msgs = json?.messages as Record<string, unknown>[];
    expect(msgs.map((m) => m.id)).toEqual([...GROUP_IDS.slice(0, 4), "synthetic-direct-01"]);
    const blob = JSON.stringify(json);
    expect(blob).not.toContain("APP_SESSION_SECRET");
    expect(blob).not.toContain("GOWA_BASIC_AUTH");
    expect(blob).not.toContain("@s.whatsapp.net");
    expect(blob).not.toContain(GROUP_JID);
    expect(blob).not.toContain("FAKE-PASSCODE-FIXTURE");
    expect(blob).not.toContain("FAKE-URL-PASSCODE");
    for (const m of msgs) {
      expect(m.sender_jid_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(m).not.toHaveProperty("sender_jid");
      expect(m).not.toHaveProperty("chat_jid");
    }
    expect(msgs[0]?.sender_jid_hash).toBe(hash("synthetic-alice@s.whatsapp.net"));
    // A bare phone number used as a display name is hashed, not printed.
    const phoneName = msgs.find((m) => m.id === "synthetic-group-04");
    expect(phoneName?.sender_name_masked).toBe(true);
    expect(phoneName?.sender_name).toBe(hash("628123456789"));
    expect(blob).not.toContain("628123456789");
    const invite = msgs.find((m) => m.id === "synthetic-group-02");
    expect(String(invite?.content)).toContain("Passcode: [REDACTED]");
    expect(String(invite?.content)).toContain("Meeting ID: 000 0000 0000");
    expect(String(invite?.content)).toContain("?pwd=[REDACTED]");
    const stored = db.query("SELECT content FROM messages WHERE id = ?").get("synthetic-group-02") as { content: string };
    expect(stored.content).toContain("FAKE-PASSCODE-FIXTURE");
    expect(stored.content).toContain("FAKE-URL-PASSCODE");
  });

  test("December Markdown export includes synthetic messages and masks token", async () => {
    const { res, text } = await req("/api/export/month/202412?format=md");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(text).toContain("# Month export — 2024-12");
    expect(text).toContain("Messages: 4.");
    expect(text).toContain("## 2024-12-01");
    expect(text).toContain("token: [REDACTED]");
    expect(text).not.toContain("FAKE-TOKEN-VALUE");
    expect(text).not.toContain("@s.whatsapp.net");
  });

  test("November Markdown export hashes a bare phone-number sender name", async () => {
    const { res, text } = await req("/api/export/month/202411?format=md");
    expect(res.status).toBe(200);
    expect(text).not.toContain("628123456789");
    expect(text).toContain(hash("628123456789"));
    expect(text).toContain("[REDACTED]");
  });

  test("chat JSON export isolates group and hashes JIDs; invalid or unknown scopes fail", async () => {
    const { res, json } = await req(`/api/export/chat/${encodeURIComponent(GROUP_JID)}?format=json`);
    expect(res.status).toBe(200);
    expect(json?.message_count).toBe(8);
    const msgs = json?.messages as Record<string, unknown>[];
    expect(msgs.map((m) => m.id)).toEqual(GROUP_IDS);
    expect(msgs[0]).not.toHaveProperty("chat_jid");
    expect(msgs[0]?.chat_jid_hash).toBe(hash(GROUP_JID));
    expect(JSON.stringify(json)).not.toContain("FAKE-PASSCODE-FIXTURE");
    const bad = await req("/api/export/month/202413?format=json");
    expect(bad.res.status).toBe(400);
    const unknown = await req("/api/export/chat/synthetic-unknown%40g.us?format=json");
    expect(unknown.res.status).toBe(404);
  });

  test("chat export masks a bare phone-number chat name everywhere it is printed", async () => {
    // A direct chat's display name is the raw number until a name is set.
    const phoneName = "+62 812-0000-0000";
    db.query("UPDATE chats SET name = ? WHERE jid = ?").run(phoneName, DIRECT_JID);
    try {
      const jsonRes = await req(`/api/export/chat/${encodeURIComponent(DIRECT_JID)}?format=json`);
      expect(jsonRes.res.status).toBe(200);
      expect(jsonRes.json?.scope).toEqual({
        type: "chat",
        chat_jid_hash: hash(DIRECT_JID),
        chat_name: hash("6281200000000"),
        chat_name_masked: true,
      });
      expect(jsonRes.text).not.toContain("812");
      expect(jsonRes.res.headers.get("content-disposition")).not.toContain("812");

      const mdRes = await req(`/api/export/chat/${encodeURIComponent(DIRECT_JID)}?format=md`);
      expect(mdRes.res.status).toBe(200);
      expect(mdRes.text).toContain(`# Chat export — ${hash("6281200000000")}`);
      expect(mdRes.text).toContain("The chat name is a bare phone number; it is shown as its SHA-256 hash.");
      expect(mdRes.text).not.toContain("812");
      expect(mdRes.res.headers.get("content-disposition")).not.toContain("812");

      // A normal group name is untouched, and no masked flag appears.
      const group = await req(`/api/export/chat/${encodeURIComponent(GROUP_JID)}?format=json`);
      expect((group.json?.scope as Record<string, unknown>).chat_name).toBe("Synthetic group");
      expect((group.json?.scope as Record<string, unknown>).chat_name_masked).toBe(false);
    } finally {
      db.query("UPDATE chats SET name = ? WHERE jid = ?").run("Synthetic direct chat", DIRECT_JID);
    }
  });

  test("GET /api/export/backup downloads an intact SQLite copy", async () => {
    const raw = await fetch(`${base}/api/export/backup`, { headers: { Cookie: cookie } });
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-disposition")).toMatch(/attachment; filename="digest-.*\.db"/);
    const buf = Buffer.from(await raw.arrayBuffer());
    expect(buf.subarray(0, 6).toString()).toBe("SQLite");
    const tmp = join(dir, "downloaded-backup.db");
    writeFileSync(tmp, buf);
    // Backups contain stored data for restore; masking applies to JSON/Markdown exports.
    assertBackup(tmp);
  });
});

describe("requests the server cannot read", () => {
  // The framework parses a body before `beforeHandle`, and the session guard
  // takes the whole context, so every authed route reads its body before the
  // guard answers. Both mistakes below used to fall through to the generic
  // handler: a 500, with a stack trace in the log for something the client did.
  const AS_JSON = { "content-type": "application/json" };
  const AS_MULTIPART = { "content-type": "multipart/form-data; boundary=zz" };
  const NOT_JSON = ["text/plain", "application/octet-stream"].map((type) => ({ "content-type": type }));
  const garbage = "short, and not what the header says";
  const refused = { error: "bad_request", message: "The request body could not be read." };
  const wrongType = {
    error: "unsupported_media_type",
    message: "Unsupported Media Type. Send the body as JSON (Content-Type: application/json).",
  };

  const post = (path: string, headers: Record<string, string>, withSession: boolean, body = garbage) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: withSession ? { ...headers, Cookie: cookie } : headers,
      body,
    });

  /** What the app itself logs (`[api] …`) while `fn` runs. */
  async function apiLogDuring(fn: () => Promise<void>): Promise<unknown[][]> {
    const logged: unknown[][] = [];
    const original = { error: console.error, warn: console.warn };
    const capture = (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].startsWith("[api]")) logged.push(args);
    };
    console.error = capture;
    console.warn = capture;
    try {
      await fn();
    } finally {
      console.error = original.error;
      console.warn = original.warn;
    }
    return logged;
  }

  test("with a session a body that cannot be parsed is 400 on every route that reads one", async () => {
    // Without a session none of these bodies is read at all: the answer is
    // 401 before the parse, and session-before-body.test.ts proves that per
    // route. No handler below runs, whichever way this goes.
    for (const [path, headers] of [
      ["/api/auth/login", AS_JSON],
      ["/api/auth/change-password", AS_MULTIPART],
      ["/api/digests/generate", AS_JSON],
      ["/api/digests/probe", AS_JSON],
      ["/api/sync/run", AS_JSON],
      ["/api/media/fetch", AS_MULTIPART],
    ] as const) {
      const res = await post(path, headers, true);
      expect({ path, status: res.status }).toEqual({ path, status: 400 });
      expect(await res.json()).toEqual(refused);
    }
  });

  test("with a session nothing of it runs, and the log gets the parser's error class and nothing else", async () => {
    const runs = () => (db.query("SELECT COUNT(*) AS c FROM import_runs").get() as { c: number }).c;
    const backups = () => readdirSync(join(dir, "backups")).length;
    const starred = () => (db.query("SELECT COUNT(*) AS c FROM starred_messages").get() as { c: number }).c;
    const settingsBefore = (await req("/api/settings")).text;
    const before = { runs: runs(), backups: backups(), starred: starred() };

    const logged = await apiLogDuring(async () => {
      for (const [path, method, headers] of [
        ["/api/import/chat", "POST", AS_MULTIPART],
        ["/api/settings", "PUT", AS_JSON],
        ["/api/backup", "POST", AS_JSON],
        [`/api/messages/${GROUP_IDS[0]}/star`, "POST", AS_JSON],
      ] as const) {
        const res = await fetch(`${base}${path}`, { method, headers: { ...headers, Cookie: cookie }, body: garbage });
        expect({ path, status: res.status }).toEqual({ path, status: 400 });
        expect(await res.json()).toEqual(refused);
      }
    });

    expect({ runs: runs(), backups: backups(), starred: starred() }).toEqual(before);
    expect((await req("/api/settings")).text).toBe(settingsBefore);
    expect(logged.filter((args) => String(args[0]).includes("unhandled error"))).toEqual([]);
    expect(logged).toHaveLength(4);
    // A parser's message may quote the body, and an upload here is a chat
    // export: no Error object may reach the log, and no body text does.
    for (const args of logged) {
      expect(args).toHaveLength(1);
      expect(typeof args[0]).toBe("string");
      expect(String(args[0])).toMatch(/^\[api\] request body could not be read \([A-Za-z_]+\)$/);
      expect(String(args[0])).not.toContain(garbage);
    }
  });

  test("with a session a Content-Type the route does not take is 415", async () => {
    // Refused from the header alone, before the body is read. Without a
    // session the authed routes answer 401 earlier still (the public login
    // route is the exception: it has no session to ask for).
    for (const withSession of [true, false]) {
      for (const headers of NOT_JSON) {
        for (const [path, method] of [
          ["/api/auth/login", "POST"],
          ["/api/auth/change-password", "POST"],
          ["/api/digests/generate", "POST"],
          ["/api/backup", "POST"],
          ["/api/settings", "PUT"],
          [`/api/messages/${GROUP_IDS[0]}/star`, "POST"],
        ] as const) {
          const res = await fetch(`${base}${path}`, {
            method,
            headers: withSession ? { ...headers, Cookie: cookie } : headers,
            body: garbage,
          });
          const isPublic = path === "/api/auth/login";
          const expected =
            !withSession && !isPublic ? { status: 401, error: "unauthorized" } : { status: 415, error: "unsupported_media_type" };
          const json = (await res.json()) as { error: string };
          expect({ path, withSession, status: res.status, error: json.error }).toEqual({ path, withSession, ...expected });
        }
      }
    }
    // The upload route has no typed body, so it takes any Content-Type and
    // answers with what it needs.
    const upload = await post("/api/import/chat", { "content-type": "text/plain" }, true);
    expect(upload.status).toBe(400);
    expect(await upload.json()).toMatchObject({ error: "bad_upload" });
  });
});

describe("change-password + logout", () => {
  test("change-password rejects a wrong current password, accepts the right one", async () => {
    const bad = await req("/api/auth/change-password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ current_password: "wrong-synthetic-password", new_password: NEW_PASSWORD }),
    });
    expect(bad.res.status).toBe(401);

    const good = await req("/api/auth/change-password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ current_password: PASSWORD, new_password: NEW_PASSWORD }),
    });
    expect(good.res.status).toBe(200);
    expect(good.json?.ok).toBe(true);

    cookie = "";
    const oldLogin = await req("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(oldLogin.res.status).toBe(401);
    const newLogin = await req("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: NEW_PASSWORD }),
    });
    expect(newLogin.res.status).toBe(200);
  });

  test("logout invalidates the session; replayed cookie gets 401", async () => {
    const saved = cookie;
    const out = await req("/api/auth/logout", { method: "POST" });
    expect(out.res.status).toBe(200);
    cookie = saved;
    const { res } = await req("/api/chats");
    expect(res.status).toBe(401);
    cookie = "";
  });
});
