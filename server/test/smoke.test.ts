// Real HTTP smoke test against a fresh temporary SQLite database seeded only
// with fictional data. GOWA is an isolated local 503 service; no external
// WhatsApp service, private history, or frontend build is needed.
//
//   cd server && bun test
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runMigrations } from "../src/db";
import { fetchMediaForMessage } from "../src/media";
import { GowaClient } from "../src/gowa";
import { createApp } from "../src/app";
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
  expect(migration).toEqual({ applied: [1, 2, 3, 4, 5, 6, 7, 8], version: 8 });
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
    expect(json?.schema_version).toBe(8);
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
    expect(json?.generation).toBe("not_configured");
    const months = json?.months as Record<string, unknown>[];
    expect(months).toHaveLength(3);
    expect(months.find((m) => m.chat_jid === GROUP_JID && m.period === "2024-11")).toMatchObject({ digest_status: "not-yet-generated", message_count: 4 });
    expect(months.find((m) => m.chat_jid === GROUP_JID && m.period === "2024-12")).toMatchObject({ digest_status: "not-yet-generated", message_count: 4 });
    expect(months.find((m) => m.chat_jid === DIRECT_JID && m.period === "2024-11")).toMatchObject({ digest_status: "not-yet-generated", message_count: 1 });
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
  const IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  let stub: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    // A synthetic GOWA that answers the two media calls and nothing else.
    stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/message/${IMAGE_MESSAGE_ID}/download`) {
          return Response.json({
            code: "SUCCESS",
            results: {
              message_id: IMAGE_MESSAGE_ID,
              file_path: "statics/media/synthetic/synthetic-image.png",
              file_url: `http://127.0.0.1:${stub.port}/statics/media/synthetic/synthetic-image.png`,
              filename: "synthetic-image.png",
              file_size: IMAGE_BYTES.byteLength,
            },
          });
        }
        if (url.pathname === "/message/synthetic-expired/download") {
          return Response.json({
            code: "INTERNAL_SERVER_ERROR",
            message: "failed to download media: original download error: download failed with status code 410",
          });
        }
        if (url.pathname === "/statics/media/synthetic/synthetic-image.png") {
          return new Response(IMAGE_BYTES, { headers: { "content-type": "image/png" } });
        }
        return new Response("synthetic route unavailable", { status: 404 });
      },
    });
  });
  afterAll(() => stub?.stop(true));

  test("GET /api/media lists media metadata with no file URL before a file exists", async () => {
    const { res, json } = await req("/api/media");
    expect(res.status).toBe(200);
    const items = json?.items as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ message_id: IMAGE_MESSAGE_ID, media_type: "image", can_open: false, file_url: null });
    expect((json?.counts as Record<string, number>).pending).toBe(1);
  });

  test("unauthenticated media file URL answers 401", async () => {
    const saved = cookie;
    cookie = "";
    const { res } = await req(`/api/media/${IMAGE_MESSAGE_ID}/file`);
    expect(res.status).toBe(401);
    const fetchRes = await req("/api/media/fetch", { method: "POST" });
    expect(fetchRes.res.status).toBe(401);
    cookie = saved;
  });

  test("message rows never carry the WhatsApp media URL or server path", async () => {
    const { json } = await req(`${GROUP_PATH}/messages?limit=200&view=media`);
    const rows = json?.messages as Record<string, unknown>[];
    const mediaRow = rows.find((m) => m.id === IMAGE_MESSAGE_ID);
    expect(mediaRow).toBeDefined();
    expect(mediaRow).not.toHaveProperty("media_url");
    expect(mediaRow).not.toHaveProperty("media_path");
  });

  test("POST /api/media/fetch stores the file; the authed URL serves it with the right bytes", async () => {
    const config = testConfig(dir, { gowaBaseUrl: `http://127.0.0.1:${stub.port}` });
    // The running app was built with the unavailable-GOWA config; use the
    // same download path against the stub directly to prove the store step.
    const client = new GowaClient(config);
    const state = await fetchMediaForMessage(db, config, client, {
      message_id: IMAGE_MESSAGE_ID,
      chat_jid: GROUP_JID,
      media_type: "image",
      filename: "synthetic-image.png",
      file_length: 42,
      local_path: null,
      fetch_state: null,
      error: null,
    });
    expect(state).toBe("downloaded");

    const stored = db.query("SELECT fetch_state, bytes FROM media WHERE message_id = ?").get(IMAGE_MESSAGE_ID) as {
      fetch_state: string;
      bytes: number;
    };
    expect(stored.fetch_state).toBe("downloaded");
    expect(stored.bytes).toBe(IMAGE_BYTES.byteLength);

    const listed = await req("/api/media");
    const item = (listed.json?.items as Record<string, unknown>[]).find((i) => i.message_id === IMAGE_MESSAGE_ID);
    expect(item).toMatchObject({ can_open: true, fetch_state: "downloaded" });
    expect(String(item?.file_url)).toBe(`/api/media/${IMAGE_MESSAGE_ID}/file`);

    const file = await fetch(`${base}/api/media/${IMAGE_MESSAGE_ID}/file`, { headers: { Cookie: cookie } });
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(file.headers.get("content-disposition")).toContain("inline");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(Buffer.from(IMAGE_BYTES));

    const dl = await fetch(`${base}/api/media/${IMAGE_MESSAGE_ID}/file?download=1`, { headers: { Cookie: cookie } });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toContain("attachment");

    // Still 401 without a session — the file is not a public URL.
    const anon = await fetch(`${base}/api/media/${IMAGE_MESSAGE_ID}/file`);
    expect(anon.status).toBe(401);
  });

  test("a source-expired file is recorded as expired, not retried forever", async () => {
    db.query(
      `INSERT INTO messages (id, chat_jid, sender_jid, sender_name, timestamp, content, media_type, filename, file_length)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("synthetic-expired", GROUP_JID, "synthetic-bob@s.whatsapp.net", "Synthetic Bob", "2024-12-05T09:00:00+07:00", null, "image", "expired.jpg", 10);
    const config = testConfig(dir, { gowaBaseUrl: `http://127.0.0.1:${stub.port}` });
    const state = await fetchMediaForMessage(db, config, new GowaClient(config), {
      message_id: "synthetic-expired",
      chat_jid: GROUP_JID,
      media_type: "image",
      filename: "expired.jpg",
      file_length: 10,
      local_path: null,
      fetch_state: null,
      error: null,
    });
    expect(state).toBe("expired");
    const row = db.query("SELECT fetch_state, local_path FROM media WHERE message_id = ?").get("synthetic-expired") as {
      fetch_state: string;
      local_path: string | null;
    };
    expect(row).toMatchObject({ fetch_state: "expired", local_path: null });
    // Media rows reference messages (FK): clear the child row first.
    db.exec("DELETE FROM media WHERE message_id = 'synthetic-expired'; DELETE FROM messages WHERE id = 'synthetic-expired';");
    expect(db.query("SELECT id FROM messages WHERE id = 'synthetic-expired'").get()).toBeNull();
  });

  test("no media file is written into the repository", async () => {
    const repo = join(import.meta.dir, "..", "..");
    const tracked = Bun.spawnSync(["git", "ls-files"], { cwd: repo });
    const files = tracked.stdout.toString().split("\n").filter(Boolean);
    expect(files.some((f) => /(^|\/)data\/media\//.test(f))).toBe(false);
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
    expect((put.json?.ignored as string[]).sort()).toEqual(["density", "nope"]);
    const after = await req("/api/settings");
    const s1 = after.json?.settings as Record<string, unknown>;
    expect(s1.chunkDays).toBe(7);
    expect(s1.workspaceName).toBe("Synthetic workspace");
    expect(s1.density).toBe("comfortable");
    const row = db.query("SELECT value FROM app_settings WHERE key = 'chunkDays'").get() as { value: string };
    expect(row.value).toBe("7");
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
