// Digest generation tests — a stub OpenAI-compatible endpoint stands in for
// the model provider, so the whole path is real (HTTP request, prompt,
// parsing, citations, storage, provenance) without a paid call and without
// any real message text: the fixture archive is fictional.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runMigrations, sha256Hex } from "../src/db";
import { createApp } from "../src/app";
import { currentJakartaMonth, digestProblem, generateDigest, parseSections } from "../src/digest";
import { providerOf } from "../src/llm";
import { GROUP_JID, seedSmokeFixture, testConfig } from "./fixtures";

const PASSWORD = "synthetic-digest-password-1";

interface StubCall {
  model: string;
  system: string;
  user: string;
  maxTokens: number;
}

let dir: string;
let db: Database;
let app: ReturnType<typeof createApp>;
let base: string;
let cookie = "";
let stub: ReturnType<typeof Bun.serve>;
const calls: StubCall[] = [];
/** Answer the stub returns; replaced per test. */
let answer: (call: StubCall) => { status: number; body: unknown };

async function req(path: string, opts: RequestInit = {}) {
  const headers = new Headers(opts.headers);
  if (cookie) headers.set("Cookie", cookie);
  if (typeof opts.body === "string" && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const res = await fetch(`${base}${path}`, { ...opts, headers });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // plain-text body
  }
  return { res, text, json: json as Record<string, unknown> | null };
}

function stubAnswers(text: string) {
  answer = () => ({
    status: 200,
    body: {
      choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1234, completion_tokens: 567 },
    },
  });
}

async function setSettings(patch: Record<string, unknown>) {
  const { res, json } = await req("/api/settings", { method: "PUT", body: JSON.stringify(patch) });
  expect(res.status).toBe(200);
  return json as { settings: Record<string, unknown>; ignored: string[]; rejected: { key: string; reason: string }[] };
}

/** Wait for a background run to finish (the UI polls /api/digests the same way). */
async function waitForRun(period: string, chatJid: string): Promise<Record<string, unknown> | null> {
  for (let i = 0; i < 200; i++) {
    const { json } = await req("/api/digests");
    const gen = json?.generation as { running?: boolean; last_run?: { period?: string | null; status?: string } } | undefined;
    const months = (json?.months ?? []) as Record<string, unknown>[];
    const month = months.find((m) => m.period === period && m.chat_jid === chatJid) ?? null;
    const last = gen?.last_run;
    const finished =
      last?.period === period && last.status !== "running" && last.status !== "queued" && !gen?.running;
    if (finished) return month;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

function monthRow(months: unknown, period: string, chatJid = GROUP_JID): Record<string, unknown> | undefined {
  return ((months ?? []) as Record<string, unknown>[]).find((m) => m.period === period && m.chat_jid === chatJid);
}

beforeAll(async () => {
  stub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/v1/chat/completions") {
        return new Response("synthetic route unavailable", { status: 404 });
      }
      // The app must present the key from the environment, never a DB value.
      const auth = request.headers.get("authorization");
      if (auth !== `Bearer ${process.env.DIGEST_API_KEY}`) {
        return Response.json({ error: { message: "synthetic bad key" } }, { status: 401 });
      }
      const body = (await request.json()) as {
        model: string;
        max_tokens: number;
        messages: { role: string; content: string }[];
      };
      const call: StubCall = {
        model: body.model,
        system: body.messages.find((m) => m.role === "system")?.content ?? "",
        user: body.messages.find((m) => m.role === "user")?.content ?? "",
        maxTokens: body.max_tokens,
      };
      calls.push(call);
      const r = answer(call);
      return Response.json(r.body, { status: r.status });
    },
  });

  dir = mkdtempSync(join(tmpdir(), "wd-digest-"));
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
  const setCookie = setup.headers.get("set-cookie");
  cookie = setCookie ? setCookie.split(";")[0]! : "";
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
      stub?.stop(true);
    }
  }
});

describe("digest generation is refused until it is deliberately configured", () => {
  test("off by default: no window, months labelled not generated, no model call made", async () => {
    const { res, json } = await req("/api/digests");
    expect(res.status).toBe(200);
    const gen = json?.generation as Record<string, unknown>;
    expect(gen.enabled).toBe(false);
    expect(gen.configured).toBe(false);
    expect(String(gen.problem)).toContain("generation is off");
    expect(json?.generation_state).toBe("not_configured");
    expect(json?.windows).toEqual([]);
    for (const m of (json?.months ?? []) as Record<string, unknown>[]) {
      expect(m.digest_status).toBe("not-yet-generated");
      expect(m.digest_ui_label).toBe("Not yet generated");
      expect(m.can_generate).toBe(false);
      expect(m.window_id).toBeNull();
    }
    expect(calls.length).toBe(0);
  });

  test("a generate request is refused while the switch is off, and nothing is stored", async () => {
    const { res, json } = await req("/api/digests/generate", {
      method: "POST",
      body: JSON.stringify({ chat_jid: GROUP_JID, period: "2024-11" }),
    });
    expect(res.status).toBe(409);
    expect(json?.error).toBe("not_startable");
    expect(String(json?.message)).toContain("generation is off");
    expect((db.query("SELECT COUNT(*) AS c FROM digest_windows").get() as { c: number }).c).toBe(0);
    expect((db.query("SELECT COUNT(*) AS c FROM digest_sections").get() as { c: number }).c).toBe(0);
    expect(calls.length).toBe(0);
  });

  test("a key-shaped value is rejected by the settings API, never stored", async () => {
    const json = await setSettings({ digestApiBaseUrl: "sk-live-abcdefghijklmnopqrstuvwxyz0123456789" });
    expect(json.rejected.map((r) => r.key)).toContain("digestApiBaseUrl");
    expect(json.ignored).not.toContain("digestApiBaseUrl");
    const stored = db.query("SELECT value FROM app_settings WHERE key = 'digestApiBaseUrl'").get() as
      | { value: string }
      | null;
    expect(stored).toBeNull();
  });

  test("the probe endpoint refuses while generation is off (no accidental spend)", async () => {
    const { res, json } = await req("/api/digests/probe", { method: "POST" });
    expect(res.status).toBe(409);
    expect(json?.error).toBe("not_configured");
    expect(calls.length).toBe(0);
  });
});

describe("digest generation with a working provider", () => {
  beforeAll(async () => {
    // The key lives in the environment (as on the server), never in the DB.
    process.env.DIGEST_API_KEY = "synthetic-digest-key-not-a-real-secret";
    await setSettings({
      digestGenerationEnabled: true,
      digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1`,
      digestPrimaryModel: "synthetic/primary-model",
      digestSubmodelModel: "synthetic/sub-model",
      digestFallbackModels: "synthetic/fallback-model",
    });
  });

  test("probe reports each configured model and what answered", async () => {
    stubAnswers("ready");
    const { res, json } = await req("/api/digests/probe", { method: "POST" });
    expect(res.status).toBe(200);
    const found = (json?.candidates ?? []) as Record<string, unknown>[];
    expect(found.map((c) => c.model)).toEqual(["synthetic/primary-model", "synthetic/sub-model", "synthetic/fallback-model"]);
    expect(found.every((c) => c.ok === true)).toBe(true);
    expect(found.every((c) => c.promptTokens === 1234)).toBe(true);
  });

  test("a failed primary falls through to the fallback, and the run records the model that answered", async () => {
    calls.length = 0;
    stubAnswers("## Synthetic summary\n\nSynthetic fact [M1].");
    const original = answer;
    answer = (call) =>
      call.model === "synthetic/primary-model"
        ? { status: 429, body: { error: { message: "Usage limit reached for 5 hour" } } }
        : original(call);
    try {
      const { res, json } = await req("/api/digests/generate", {
        method: "POST",
        body: JSON.stringify({ chat_jid: GROUP_JID, period: "2024-11" }),
      });
      expect(res.status).toBe(200);
      expect(json?.started).toBe(true);
      const month = await waitForRun("2024-11", GROUP_JID);
      expect(month).not.toBeNull();
      expect(month!.digest_status).toBe("closed");
      expect(month!.model).toBe("synthetic/fallback-model");
      expect(Number(month!.citations)).toBeGreaterThan(0);
    } finally {
      answer = original;
    }
    // primary was tried first and refused; the fallback answered.
    expect(calls.map((c) => c.model)).toEqual(["synthetic/primary-model", "synthetic/fallback-model"]);
    const job = db.query("SELECT provider, model, status FROM digest_jobs WHERE kind = 'digest' ORDER BY created_at DESC LIMIT 1").get() as {
      provider: string;
      model: string;
      status: string;
    };
    expect(job.status).toBe("succeeded");
    expect(job.model).toBe("synthetic/fallback-model");
  });

  test("the stored digest is a real cited summary served from history.db", async () => {
    const listed = await req("/api/digests");
    const month = monthRow(listed.json?.months, "2024-11");
    expect(month?.window_id).toBeTruthy();
    const { res, json } = await req(`/api/digests/${String(month!.window_id)}`);
    expect(res.status).toBe(200);
    const sections = (json?.sections ?? []) as Record<string, unknown>[];
    expect(sections.length).toBe(1);
    expect(sections[0]!.heading).toBe("Synthetic summary");
    const citations = (sections[0]!.citations ?? []) as { message_id: string; code: string; excerpt: string | null }[];
    expect(citations.map((c) => c.message_id)).toEqual(["synthetic-group-01"]);
    expect(citations[0]!.code).toBe("E-1");
    expect(citations[0]!.excerpt).toContain("synthetic project note");
    const provenance = json?.provenance as Record<string, unknown>;
    expect(provenance.model).toBe("synthetic/fallback-model");
    expect(provenance.provider).toBe("synthetic");
    expect(provenance.prompt_version).toBe("digest-p1");
    expect(Number(provenance.input_message_count)).toBe(4);
  });

  test("a closed month refuses regeneration and its stored rows are unchanged", async () => {
    const before = db.query("SELECT heading, body_md FROM digest_sections ORDER BY position").all();
    const { res, json } = await req("/api/digests/generate", {
      method: "POST",
      body: JSON.stringify({ chat_jid: GROUP_JID, period: "2024-11" }),
    });
    expect(res.status).toBe(409);
    expect(String(json?.message)).toContain("closed and immutable");
    expect(db.query("SELECT heading, body_md FROM digest_sections ORDER BY position").all()).toEqual(before);
  });

  test("an out-of-range citation is dropped, never stored as a guess", async () => {
    // 2024-12 has four messages; [M9] does not exist.
    stubAnswers("## Synthetic December\n\nA real fact [M1]. An invented one [M9].");
    // Direct call: deterministic, and it exercises the same function the
    // background route starts.
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, "2024-12");
    expect(result.ok).toBe(true);
    expect(result.status).toBe("closed");
    expect(result.droppedRefs).toBe(1);
    const sections = db.query(
      `SELECT ds.body_md, dc.message_id FROM digest_sections ds
       JOIN digest_windows dw ON dw.id = ds.window_id
       LEFT JOIN digest_citations dc ON dc.section_id = ds.id
       WHERE dw.period_start = '2024-12'`,
    ).all() as { body_md: string; message_id: string | null }[];
    expect(sections.length).toBe(1);
    expect(sections[0]!.message_id).toBe("synthetic-group-05");
    expect(sections[0]!.body_md).toContain("[[E-1]]");
    expect(sections[0]!.body_md).not.toContain("M9");
    expect(sections[0]!.body_md).not.toContain("[M9]");
  });

  test("an answer with no valid citation stores nothing when citations are required", async () => {
    // 2024-12 is closed after the test above, so a second attempt is refused
    // before any model call. The uncited-answer case is covered against an
    // open month in the suite below, where a rebuild is allowed.
    const before = (db.query("SELECT COUNT(*) AS c FROM digest_windows").get() as { c: number }).c;
    const { res, json } = await req("/api/digests/generate", {
      method: "POST",
      body: JSON.stringify({ chat_jid: GROUP_JID, period: "2024-12" }),
    });
    expect(res.status).toBe(409);
    expect(db.query("SELECT COUNT(*) AS c FROM digest_windows").get()).toEqual({ c: before });
    expect(json?.error).toBe("not_startable");
  });

  test("the API reports which model produced each stored digest", async () => {
    const { json } = await req("/api/digests");
    const nov = monthRow(json?.months, "2024-11");
    const dec = monthRow(json?.months, "2024-12");
    expect(nov?.model).toBe("synthetic/fallback-model");
    expect(dec?.model).toBe("synthetic/primary-model");
    expect(nov?.provider).toBe("synthetic");
    expect(String(nov?.generated_at)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe("the open (current) month is rebuildable", () => {
  const period = currentJakartaMonth();

  beforeAll(() => {
    // Two messages in the current Jakarta month, so this chat has an open
    // window: a past month is immutable, the current one is not.
    const insert = db.query(
      `INSERT INTO messages (id, chat_jid, sender_jid, sender_name, timestamp, content, media_type, source_account)
       VALUES (?, ?, ?, ?, ?, ?, '', 'Synthetic account')`,
    );
    insert.run("synthetic-open-01", GROUP_JID, "synthetic-alice@s.whatsapp.net", "Synthetic Alice", `${period}-01T09:00:00+07:00`, "Synthetic open-month note one.");
    insert.run("synthetic-open-02", GROUP_JID, "synthetic-bob@s.whatsapp.net", "Synthetic Bob", `${period}-02T09:00:00+07:00`, "Synthetic open-month note two.");
  });

  test("a reasoning-only answer fails the run and stores nothing", async () => {
    answer = () => ({
      status: 200,
      body: { choices: [{ message: { role: "assistant", content: null, reasoning_content: "thinking only" }, finish_reason: "length" }] },
    });
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, period);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("model_unavailable");
    expect(String(result.detail)).toContain("reasoning but no answer");
    expect(
      (db.query("SELECT COUNT(*) AS c FROM digest_windows WHERE period_start = ?").get(period) as { c: number }).c,
    ).toBe(0);
  });

  test("an uncited answer stores nothing while citations are required", async () => {
    stubAnswers("## Synthetic uncited\n\nA claim with no reference at all.");
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, period);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("no_sections");
    expect(
      (db.query("SELECT COUNT(*) AS c FROM digest_windows WHERE period_start = ?").get(period) as { c: number }).c,
    ).toBe(0);
  });

  test("with citations turned off the same answer is stored, labelled open", async () => {
    await setSettings({ citationsRequired: false });
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, period);
    expect(result.ok).toBe(true);
    expect(result.status).toBe("open");
    expect(result.version).toBe(1);
    expect(result.sections).toBe(1);
    expect(result.citations).toBe(0);
    await setSettings({ citationsRequired: true });
  });

  test("a rebuild replaces sections and bumps the version, keeping one window row", async () => {
    stubAnswers("## Rebuilt\n\nOnly the second note matters [M2].");
    const first = db.query("SELECT version FROM digest_windows WHERE period_start = ?").get(period) as { version: number };
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, period);
    expect(result.ok).toBe(true);
    expect(result.status).toBe("open");
    expect(result.version).toBe(first.version + 1);
    const windows = db.query("SELECT id, version, status FROM digest_windows WHERE period_start = ?").all(period) as {
      id: string;
      version: number;
      status: string;
    }[];
    expect(windows.length).toBe(1);
    expect(windows[0]!.version).toBe(first.version + 1);
    expect(windows[0]!.status).toBe("open");
    const sections = db.query(
      "SELECT heading, body_md FROM digest_sections WHERE window_id = ?",
    ).all(windows[0]!.id) as { heading: string; body_md: string }[];
    expect(sections.length).toBe(1);
    expect(sections[0]!.heading).toBe("Rebuilt");
    // [M2] is the second message of the month, so its exhibit code is E-2.
    expect(sections[0]!.body_md).toBe("Only the second note matters [[E-2]].");
  });

  test("an uncited rebuild is refused without destroying the stored digest", async () => {
    stubAnswers("## Nothing cited\n\nNo references here.");
    const before = db.query("SELECT heading, body_md FROM digest_sections ORDER BY position").all();
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, period);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("no_sections");
    expect(db.query("SELECT heading, body_md FROM digest_sections ORDER BY position").all()).toEqual(before);
  });

  test("the open month is not labelled Sealed, and its window is the current version", async () => {
    const { json } = await req("/api/digests");
    const month = monthRow(json?.months, period);
    expect(month?.digest_status).toBe("open");
    expect(month?.digest_ui_label).toBe("Open");
    expect(Number(month?.sections)).toBe(1);
  });
});


describe("parseSections (pure)", () => {
  const refs = [
    { id: "m-1", sender_name: "A", content: "one", media_type: "", filename: null, timestamp: "2024-11-01T00:00:00+07:00" },
    { id: "m-2", sender_name: "B", content: null, media_type: "image", filename: "x.png", timestamp: "2024-11-02T00:00:00+07:00" },
  ];

  test("splits Markdown headings, keeps order, and resolves refs to stored ids", () => {
    const r = parseSections("## First\n\nAlpha [M1].\n\n## Second\n\nBeta [M2] and [M1].", refs, true);
    expect(r.sections.map((s) => s.heading)).toEqual(["First", "Second"]);
    expect(r.sections[0]!.citations.map((c) => c.message_id)).toEqual(["m-1"]);
    expect(r.sections[1]!.citations.map((c) => c.message_id)).toEqual(["m-2", "m-1"]);
    expect(r.sections[1]!.body_md).toBe("Beta [[E-2]] and [[E-1]].");
    // A media-only row has no text, so its excerpt is the media stub.
    expect(r.sections[1]!.citations[0]!.excerpt).toBe("[image: x.png]");
  });

  test("collapses a repeated reference to one citation row", () => {
    const r = parseSections("## Only\n\nSame fact twice [M1] … [M1].", refs, true);
    expect(r.sections[0]!.citations.length).toBe(1);
    expect(r.sections[0]!.body_md).toBe("Same fact twice [[E-1]] … [[E-1]].");
  });

  test("drops uncited sections when citations are required, keeps them when not", () => {
    const required = parseSections("## Cited\n\nFact [M1].\n\n## Uncited\n\nNo reference.", refs, true);
    expect(required.sections.map((s) => s.heading)).toEqual(["Cited"]);
    expect(required.droppedSections).toBe(1);
    const optional = parseSections("## Cited\n\nFact [M1].\n\n## Uncited\n\nNo reference.", refs, false);
    expect(optional.sections.map((s) => s.heading)).toEqual(["Cited", "Uncited"]);
  });

  test("ignores a fence wrapper and strips invented exhibit codes", () => {
    const r = parseSections("```markdown\n## Fenced\n\nFact [M1] and [[E-99]].\n```", refs, true);
    expect(r.sections[0]!.heading).toBe("Fenced");
    expect(r.sections[0]!.body_md).toBe("Fact [[E-1]] and .");
  });
});

describe("period + provider helpers (pure)", () => {
  test("currentJakartaMonth is a YYYY-MM month", () => {
    expect(currentJakartaMonth()).toMatch(/^\d{4}-\d{2}$/);
  });

  test("digestProblem rejects a bad period, an unknown chat and an empty month", () => {
    expect(digestProblem(db, GROUP_JID, "2024-13")).toContain("Period must be");
    expect(digestProblem(db, "synthetic-unknown@g.us", "2024-11")).toContain("Unknown chat");
    expect(digestProblem(db, GROUP_JID, "2023-01")).toContain("No stored messages");
  });

  test("providerOf splits a vendor-prefixed id and labels a bare id with the configured provider", () => {
    expect(providerOf("ccs/gpt-6-luna")).toBe("ccs");
    expect(providerOf("glm/glm-5.4")).toBe("glm");
    // A bare id is served by the configured gateway: DIGEST_MODEL_PROVIDER
    // (default "9router"), never a hard-coded name.
    expect(providerOf("gpt-6-luna")).toBe("9router");
    expect(providerOf("gpt-6-luna", "openai")).toBe("openai");
  });
});

describe("stored digest surfaces: export, citation index, index-only listing", () => {
  test("the citation index maps each stored citation to its exhibit code", async () => {
    const { json } = await req("/api/digests");
    const index = json?.citation_index as Record<string, { code: string; period: string }[]>;
    // 2024-11's digest cites only the first message of that month.
    expect(index["synthetic-group-01"]?.[0]).toMatchObject({ code: "E-1", period: "2024-11" });
    // A message nothing cites is absent rather than present-but-empty.
    expect(index["synthetic-group-02"]).toBeUndefined();
  });

  test("digest prose is masked in the Markdown export, not just exhibit excerpts", async () => {
    // A model that copies a labelled secret from the messages into its own
    // summary must not have it exported: headings and bodies go through
    // the same mask as exhibit text. A dedicated chat, so no earlier test's
    // window for the shared fixture months is in the way.
    const PROSE_JID = "synthetic-prose@g.us";
    db.query("INSERT INTO chats (jid, name, is_group, backfill_done) VALUES (?, ?, 1, 1)").run(PROSE_JID, "Synthetic prose group");
    db.query(
      `INSERT INTO messages (id, chat_jid, sender_jid, sender_name, timestamp, content, media_type, source_account)
       VALUES (?, ?, ?, ?, ?, ?, '', 'Synthetic account')`,
    ).run("synthetic-prose-01", PROSE_JID, "synthetic-alice@s.whatsapp.net", "Synthetic Alice", "2023-11-02T09:00:00+07:00", "Synthetic prose month note.");
    stubAnswers("## Lease passcode: SYNTHETIC-SECRET-123\n\nInvite to be sent.\n\nA synthetic fact [M1].");
    const result = await generateDigest(db, testConfig(dir), PROSE_JID, "2023-11");
    expect(result.ok).toBe(true);
    const exported = await req(`/api/digests/${result.windowId}?format=md&bodies=1`);
    expect(exported.res.status).toBe(200);
    expect(exported.text).not.toContain("SYNTHETIC-SECRET-123");
    expect(exported.text).toContain("[REDACTED]");
    db.query("DELETE FROM chunk_summaries WHERE window_id = ?").run(result.windowId!);
    db.query("DELETE FROM digest_citations WHERE section_id IN (SELECT id FROM digest_sections WHERE window_id = ?)").run(result.windowId!);
    db.query("DELETE FROM digest_sections WHERE window_id = ?").run(result.windowId!);
    db.query("DELETE FROM model_provenance WHERE window_id = ?").run(result.windowId!);
    db.query("DELETE FROM digest_windows WHERE id = ?").run(result.windowId!);
    db.query("DELETE FROM digest_jobs WHERE id = ?").run(result.jobId);
    db.query("DELETE FROM messages WHERE chat_jid = ?").run(PROSE_JID);
    db.query("DELETE FROM chats WHERE jid = ?").run(PROSE_JID);
  });

  test("Markdown export is built from stored rows and obeys the bodies flag", async () => {
    const listed = await req("/api/digests");
    const month = monthRow(listed.json?.months, "2024-12");
    const withBodies = await req(`/api/digests/${String(month!.window_id)}?format=md&bodies=1`);
    expect(withBodies.res.status).toBe(200);
    expect(withBodies.res.headers.get("content-type")).toContain("text/markdown");
    expect(withBodies.res.headers.get("content-disposition")).toContain("attachment");
    expect(withBodies.text).toContain("# 2024-12 — Digest");
    expect(withBodies.text).toContain("| Model | synthetic/primary-model |");
    expect(withBodies.text).toContain("Synthetic December update.");
    const withoutBodies = await req(`/api/digests/${String(month!.window_id)}?format=md`);
    expect(withoutBodies.text).toContain("_omitted by privacy policy_");
    expect(withoutBodies.text).not.toContain("Synthetic December update.");
  });

  test("an unauthenticated digest export is 401, and an unknown window is 404", async () => {
    const listed = await req("/api/digests");
    const month = monthRow(listed.json?.months, "2024-11");
    const anon = await fetch(`${base}/api/digests/${String(month!.window_id)}?format=md`, { headers: { cookie: "" } });
    expect(anon.status).toBe(401);
    const missing = await req("/api/digests/synthetic-no-such-window");
    expect(missing.res.status).toBe(404);
  });

  test("the digest Markdown export masks a bare-phone sender name and a bare-phone chat name", async () => {
    // It did not, which leaked raw numbers into exhibit lines: the exhibit
    // row printed sender_name verbatim, the header printed chat_name
    // verbatim, and the filename embedded the raw JID digits. A dedicated
    // phone-named chat with a bare-phone sender pins all three.
    const PHONE_JID = "628999777666@s.whatsapp.net";
    db.query("INSERT INTO chats (jid, name, is_group, backfill_done) VALUES (?, ?, 0, 1)").run(PHONE_JID, "628999777666");
    db.query(
      `INSERT INTO messages (id, chat_jid, sender_jid, sender_name, timestamp, content, media_type, source_account)
       VALUES (?, ?, ?, ?, ?, ?, '', 'Synthetic account')`,
    ).run("synthetic-phone-chat-01", PHONE_JID, PHONE_JID, "628111222333", "2024-12-05T09:00:00+07:00", "Synthetic note in a phone-named chat.");
    stubAnswers("## Synthetic phone section\n\nA synthetic fact [M1].");
    const run = await generateDigest(db, testConfig(dir), PHONE_JID, "2024-12");
    expect(run.ok).toBe(true);
    const exportRes = await req(`/api/digests/${run.windowId}?format=md&bodies=1`);
    expect(exportRes.res.status).toBe(200);
    // Chat name (header) and sender name (exhibit line) are hashes.
    expect(exportRes.text).not.toContain("628999777666");
    expect(exportRes.text).not.toContain("628111222333");
    expect(exportRes.text).toContain(`| Chat | ${sha256Hex("628999777666")} |`);
    expect(exportRes.text).toContain(sha256Hex("628111222333"));
    // The filename is built from the masked chat name, not the raw JID.
    const disposition = exportRes.res.headers.get("content-disposition") ?? "";
    expect(disposition).toContain(sha256Hex("628999777666").slice(0, 12));
    // Clean the shared DB back up.
    db.query("DELETE FROM chunk_summaries WHERE window_id = ?").run(run.windowId!);
    db.query("DELETE FROM digest_citations WHERE section_id IN (SELECT id FROM digest_sections WHERE window_id = ?)").run(run.windowId!);
    db.query("DELETE FROM digest_sections WHERE window_id = ?").run(run.windowId!);
    db.query("DELETE FROM model_provenance WHERE window_id = ?").run(run.windowId!);
    db.query("DELETE FROM digest_windows WHERE id = ?").run(run.windowId!);
    db.query("DELETE FROM digest_jobs WHERE id = ?").run(run.jobId);
    db.query("DELETE FROM messages WHERE chat_jid = ?").run(PHONE_JID);
    db.query("DELETE FROM chats WHERE jid = ?").run(PHONE_JID);
  });

  test("a month row with a window but no sections is reported as not generated", async () => {
    // Simulates an interrupted run: a window row exists, nothing was stored.
    db.query(
      `INSERT INTO digest_windows (id, chat_jid, period_start, period_end, status, message_count, version)
       VALUES ('synthetic-empty-window', ?, '2023-12', '2023-12-31', 'open', 0, 1)`,
    ).run(GROUP_JID);
    db.query(
      "INSERT INTO messages (id, chat_jid, sender_name, timestamp, content, media_type) VALUES (?, ?, ?, ?, ?, '')",
    ).run("synthetic-2023-12", GROUP_JID, "Synthetic Alice", "2023-12-15T09:00:00+07:00", "Synthetic old note.");
    const { json } = await req("/api/digests");
    const row = monthRow(json?.months, "2023-12");
    expect(row?.digest_status).toBe("not-yet-generated");
    expect(row?.digest_ui_label).toBe("Generation failed — nothing stored");
    expect(row?.window_id).toBeNull();
    const detail = await req("/api/digests/synthetic-empty-window");
    expect(detail.res.status).toBe(404);
    expect(detail.json?.error).toBe("not_generated");
    db.query("DELETE FROM messages WHERE id = 'synthetic-2023-12'").run();
    db.query("DELETE FROM digest_windows WHERE id = 'synthetic-empty-window'").run();
  });

  test("the months list carries the chat name and the headings a jump list needs", async () => {
    const { json } = await req("/api/digests");
    const row = monthRow(json?.months, "2024-12");
    expect(row?.chat_name).toBe("Synthetic group");
    expect(row?.headings).toEqual(["Synthetic December"]);
    expect(Number(row?.sections)).toBe(1);
  });

  test("a chunked month records which model wrote each chunk and the synthesis", async () => {
    // ~26.5k characters push the month over the 24k single-call budget, so
    // this run takes the chunked path: per-chunk summaries with the
    // subagent, then one synthesis with the orchestrator. A separate chat,
    // so the shared fixture months stay untouched.
    const CHUNK_JID = "synthetic-chunked@g.us";
    db.query("INSERT INTO chats (jid, name, is_group, backfill_done) VALUES (?, ?, 1, 1)").run(CHUNK_JID, "Synthetic chunked group");
    const insert = db.query(
      `INSERT INTO messages (id, chat_jid, sender_jid, sender_name, timestamp, content, media_type, source_account)
       VALUES (?, ?, ?, ?, ?, ?, '', 'Synthetic account')`,
    );
    const filler = "Synthetic prose for the chunk budget. ".repeat(40); // ~1560 chars
    db.transaction(() => {
      let n = 0;
      for (const day of ["01", "06", "11"]) {
        const perDay = day === "11" ? 5 : 6;
        for (let i = 0; i < perDay; i++) {
          n += 1;
          insert.run(
            `synthetic-chunk-${String(n).padStart(2, "0")}`, CHUNK_JID,
            "synthetic-alice@s.whatsapp.net", "Synthetic Alice",
            `2024-11-${day}T0${i}:00:00+07:00`,
            `Synthetic chunk message ${n}. ${filler}`,
          );
        }
      }
    })();
    calls.length = 0;
    stubAnswers("## Synthetic chunk section\n\nA synthetic fact [M1].");
    const result = await generateDigest(db, testConfig(dir), CHUNK_JID, "2024-11");
    expect(result.ok).toBe(true);
    // Three chunk calls with the subagent, then the synthesis pass with the
    // orchestrator.
    expect(calls.map((c) => c.model)).toEqual([
      "synthetic/sub-model", "synthetic/sub-model", "synthetic/sub-model", "synthetic/primary-model",
    ]);
    const detail = await req(`/api/digests/${result.windowId}`);
    expect(detail.res.status).toBe(200);
    const chunks = detail.json?.chunks as Record<string, unknown>[];
    expect(chunks.length).toBe(3);
    expect(chunks.every((c) => c.model === "synthetic/sub-model")).toBe(true);
    expect(chunks.every((c) => c.provider === "synthetic")).toBe(true);
    expect(chunks.map((c) => c.chunk_start)).toEqual(["2024-11-01", "2024-11-06", "2024-11-11"]);
    expect(chunks.every((c) => c.usage_prompt_tokens === 1234)).toBe(true);
    // model_provenance stays the model that wrote the stored digest text.
    expect(detail.json?.provenance).toMatchObject({ model: "synthetic/primary-model", provider: "synthetic" });
    // The job keeps the ordered attempt log for the whole run.
    const job = db.query("SELECT attempts FROM digest_jobs WHERE id = ?").get(result.jobId) as { attempts: string };
    const attempts = JSON.parse(job.attempts) as { role: string; model: string; ok: boolean }[];
    expect(attempts.map((a) => a.role)).toEqual(["submodel", "submodel", "submodel", "primary"]);
    expect(attempts.every((a) => a.ok && a.model.length > 0)).toBe(true);
    // Clean the shared DB back up.
    db.query("DELETE FROM chunk_summaries WHERE window_id = ?").run(result.windowId!);
    db.query("DELETE FROM digest_citations WHERE section_id IN (SELECT id FROM digest_sections WHERE window_id = ?)").run(result.windowId!);
    db.query("DELETE FROM digest_sections WHERE window_id = ?").run(result.windowId!);
    db.query("DELETE FROM model_provenance WHERE window_id = ?").run(result.windowId!);
    db.query("DELETE FROM digest_windows WHERE id = ?").run(result.windowId!);
    db.query("DELETE FROM digest_jobs WHERE id = ?").run(result.jobId);
    db.query("DELETE FROM messages WHERE chat_jid = ?").run(CHUNK_JID);
    db.query("DELETE FROM chats WHERE jid = ?").run(CHUNK_JID);
  });
});
