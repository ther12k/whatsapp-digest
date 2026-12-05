// Digest model configuration and fallback, tested against a stub provider.
//
// Adopted practice (StandBoard review): unit/contract tests run against a
// stub model service by default — no real API key, no network, safe for CI.
// A live-9Router test is a separate, opt-in file (see live-digest.test.ts).
//
// What this file pins:
//   (a) model resolution is app setting → environment → built-in default:
//       a DIGEST_ORCHESTRATOR_MODEL / DIGEST_SUBAGENT_MODEL /
//       DIGEST_FALLBACK_MODELS env var applies only while the matching app
//       field is empty, the app setting overrides the environment (the
//       Settings screen must stay truthful), and `sources` reports which
//       one won ("default" on a fresh database, never "app");
//   (b) an orchestrator that fails falls through to the next model in the
//       chain and the run records the one that answered;
//   (c) every citation resolves to a message id that exists in that chat and
//       month — an invented id can never be stored;
//   (d) key handling: a blank/whitespace DIGEST_API_KEY is no key,
//       OPENAI_API_KEY counts only for api.openai.com;
//   (e) the base URL is restricted to allowlisted https hosts (loopback
//       http for stubs), enforced at PUT and again at generation time.
import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runMigrations } from "../src/db";
import { createApp } from "../src/app";
import { generateDigest } from "../src/digest";
import { generationConfig, MODEL_DEFAULTS, providerOf } from "../src/llm";
import { putSettings } from "../src/settings";
import { GROUP_JID, seedSmokeFixture, testConfig } from "./fixtures";

const PASSWORD = "synthetic-env-password-1";

interface Call {
  model: string;
  auth: string | null;
  user: string;
}
let calls: Call[] = [];

let dir: string;
let db: Database;
let app: ReturnType<typeof createApp>;
let base: string;
let cookie = "";
let stub: ReturnType<typeof Bun.serve>;
/** Per-model response override; default is a cited 200 answer. */
let modelBehaviour: (model: string) => { status: number; body: unknown } = () =>
  ({
    status: 200,
    body: {
      choices: [{ message: { role: "assistant", content: "## Synthetic section\n\nA real fact [M1]." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    },
  });

const ENV_KEYS = [
  "DIGEST_ORCHESTRATOR_MODEL",
  "DIGEST_SUBAGENT_MODEL",
  "DIGEST_FALLBACK_MODELS",
  "DIGEST_MODEL_PROVIDER",
  "DIGEST_API_BASE_URL",
  "DIGEST_ALLOWED_API_HOSTS",
] as const;

// Key variables are set once in beforeAll and must survive beforeEach,
// so they are saved/restored around the file instead.
const SECRET_ENV_KEYS = ["DIGEST_API_KEY", "OPENAI_API_KEY"] as const;

const savedEnv: Record<string, string | undefined> = {};
const savedSecrets: Record<string, string | undefined> = {};

function clearEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

async function req(path: string, opts: RequestInit = {}) {
  const headers = new Headers(opts.headers);
  if (cookie) headers.set("Cookie", cookie);
  if (typeof opts.body === "string") headers.set("content-type", "application/json");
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

/** Remove a window and everything derived from it, so the next test starts
 *  from "no digest" for that chat+month. */
function dropWindow(windowId: string | null) {
  if (!windowId) return;
  db.query("DELETE FROM chunk_summaries WHERE window_id = ?").run(windowId);
  db.query("DELETE FROM digest_citations WHERE section_id IN (SELECT id FROM digest_sections WHERE window_id = ?)").run(windowId);
  db.query("DELETE FROM digest_sections WHERE window_id = ?").run(windowId);
  db.query("DELETE FROM model_provenance WHERE window_id = ?").run(windowId);
  db.query("DELETE FROM digest_windows WHERE id = ?").run(windowId);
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
      const body = (await request.json()) as { model: string; messages: { role: string; content: string }[] };
      calls.push({
        model: body.model,
        auth: request.headers.get("authorization"),
        user: body.messages.find((m) => m.role === "user")?.content ?? "",
      });
      const r = modelBehaviour(body.model);
      return Response.json(r.body, { status: r.status });
    },
  });

  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of SECRET_ENV_KEYS) savedSecrets[k] = process.env[k];
  // The key is read from the environment only, as in production.
  process.env.DIGEST_API_KEY = "synthetic-env-key-not-a-real-secret";

  dir = mkdtempSync(join(tmpdir(), "wd-envmodel-"));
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

  putSettings(db, {
    digestGenerationEnabled: true,
    digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1`,
  });
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const k of SECRET_ENV_KEYS) {
    if (savedSecrets[k] === undefined) delete process.env[k];
    else process.env[k] = savedSecrets[k];
  }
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

beforeEach(() => {
  calls = [];
  clearEnv();
  // A known key state per test, so a key-focused test that fails cannot
  // cascade a missing key into every later test in the file.
  process.env.DIGEST_API_KEY = "synthetic-env-key-not-a-real-secret";
  delete process.env.OPENAI_API_KEY;
  // Reset every model/value setting so no earlier test leaks into this one.
  putSettings(db, {
    digestGenerationEnabled: true,
    digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1`,
    digestPrimaryModel: "",
    digestSubmodelModel: "",
    digestFallbackModels: "",
    citationsRequired: true,
  });
  modelBehaviour = () => ({
    status: 200,
    body: {
      choices: [{ message: { role: "assistant", content: "## Synthetic section\n\nA real fact [M1]." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    },
  });
});

describe("model configuration: app setting, then environment, then default", () => {
  test("with nothing set, the built-in defaults apply and the source is 'default'", () => {
    putSettings(db, {
      digestPrimaryModel: "",
      digestSubmodelModel: "",
      digestFallbackModels: "",
      digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1`,
    });
    const cfg = generationConfig(db);
    expect(cfg.primary).toBe(MODEL_DEFAULTS.orchestrator);
    expect(cfg.submodel).toBe(MODEL_DEFAULTS.subagent);
    expect(cfg.fallbacks).toEqual([MODEL_DEFAULTS.fallbacks]);
    expect(cfg.provider).toBe(MODEL_DEFAULTS.provider);
    expect(cfg.sources).toMatchObject({ orchestrator: "default", subagent: "default", fallbacks: "default" });
  });

  test("the app setting wins over the environment — the screen must stay truthful", () => {
    process.env.DIGEST_ORCHESTRATOR_MODEL = "env/orch-loses";
    process.env.DIGEST_SUBAGENT_MODEL = "env/sub-loses";
    process.env.DIGEST_FALLBACK_MODELS = "env/fb-loses";
    process.env.DIGEST_MODEL_PROVIDER = "env-provider";
    putSettings(db, {
      digestPrimaryModel: "app/orch-model",
      digestSubmodelModel: "app/sub-model",
      digestFallbackModels: "app/fb",
      digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1`,
    });
    const cfg = generationConfig(db);
    expect(cfg.primary).toBe("app/orch-model");
    expect(cfg.submodel).toBe("app/sub-model");
    expect(cfg.fallbacks).toEqual(["app/fb"]);
    expect(cfg.sources).toMatchObject({ orchestrator: "app", subagent: "app", fallbacks: "app" });
  });

  test("env vars apply when the app setting is empty", () => {
    process.env.DIGEST_ORCHESTRATOR_MODEL = "env/orch-model";
    process.env.DIGEST_SUBAGENT_MODEL = "env/sub-model";
    process.env.DIGEST_FALLBACK_MODELS = "env/fb-1, env/fb-2";
    process.env.DIGEST_MODEL_PROVIDER = "env-provider";
    putSettings(db, {
      digestPrimaryModel: "",
      digestSubmodelModel: "",
      digestFallbackModels: "",
      digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1`,
    });
    const cfg = generationConfig(db);
    expect(cfg.primary).toBe("env/orch-model");
    expect(cfg.submodel).toBe("env/sub-model");
    expect(cfg.fallbacks).toEqual(["env/fb-1", "env/fb-2"]);
    expect(cfg.provider).toBe("env-provider");
    expect(cfg.sources).toMatchObject({ orchestrator: "env", subagent: "env", fallbacks: "env" });
  });

  test("the app setting is the model actually called, recorded in the run", async () => {
    process.env.DIGEST_ORCHESTRATOR_MODEL = "env/orch-loses";
    process.env.DIGEST_SUBAGENT_MODEL = "env/sub-loses";
    process.env.DIGEST_FALLBACK_MODELS = "env/fb-loses";
    putSettings(db, {
      digestPrimaryModel: "app/wins",
      digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1`,
    });
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, "2024-12");
    expect(result.ok).toBe(true);
    expect(calls.map((c) => c.model)).toEqual(["app/wins"]);
    expect(result.model).toBe("app/wins");
    const prov = db
      .query("SELECT provider, model FROM model_provenance WHERE window_id = ?")
      .get(result.windowId!) as { provider: string; model: string };
    expect(prov.model).toBe("app/wins");
    expect(prov.provider).toBe("app");
    dropWindow(result.windowId);
  });

  test("an env var is the model actually called while the app field is empty", async () => {
    process.env.DIGEST_ORCHESTRATOR_MODEL = "env/orch-only";
    putSettings(db, {
      digestPrimaryModel: "",
      digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1`,
    });
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, "2024-12");
    expect(result.ok).toBe(true);
    expect(calls.map((c) => c.model)).toEqual(["env/orch-only"]);
    const prov = db
      .query("SELECT provider, model FROM model_provenance WHERE window_id = ?")
      .get(result.windowId!) as { provider: string; model: string };
    expect(prov.model).toBe("env/orch-only");
    // A prefixed id takes its own vendor segment as the provider label.
    expect(prov.provider).toBe("env");
    expect(generationConfig(db).sources.orchestrator).toBe("env");
    dropWindow(result.windowId);
  });
});

describe("fallback chain", () => {
  test("a rate-limited orchestrator falls through to the next model and the run records the answering model", async () => {
    process.env.DIGEST_ORCHESTRATOR_MODEL = "chain/orch";
    process.env.DIGEST_SUBAGENT_MODEL = "chain/sub";
    process.env.DIGEST_FALLBACK_MODELS = "chain/fb-1,chain/fb-2";
    putSettings(db, { digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1` });
    modelBehaviour = (model) =>
      model === "chain/orch"
        ? { status: 503, body: { error: { message: "Usage limit reached for 5 hour" } } }
        : {
            status: 200,
            body: {
              choices: [{ message: { role: "assistant", content: "## Fallback wrote this\n\nFacts [M1]." }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            },
          };
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, "2024-12");
    expect(result.ok).toBe(true);
    // Tried the orchestrator first, then the first fallback that answered.
    expect(calls.map((c) => c.model)).toEqual(["chain/orch", "chain/fb-1"]);
    expect(result.model).toBe("chain/fb-1");
    // Look the run up by its own job id: digest_jobs.created_at has
    // one-second resolution, so "newest row" is ambiguous inside a test.
    const job = db
      .query("SELECT status, model, provider, attempts FROM digest_jobs WHERE id = ?")
      .get(result.jobId) as { status: string; model: string; provider: string; attempts: string };
    expect(job).toMatchObject({ status: "succeeded", model: "chain/fb-1", provider: "chain" });
    // The attempt log keeps the failure that preceded the answer: the
    // orchestrator's 503 and the fallback's success, in order. Before this
    // fix only the fallback was recorded, as if it had been tried first.
    const attempts = JSON.parse(job.attempts) as {
      role: string; model: string; ok: boolean; status: number | null; error: string | null;
    }[];
    expect(attempts.map((a) => `${a.model}:${a.ok}`)).toEqual(["chain/orch:false", "chain/fb-1:true"]);
    expect(attempts[0]).toMatchObject({ status: 503, ok: false });
    expect(attempts[0]!.error).toContain("Usage limit");
    expect(attempts[1]).toMatchObject({ status: 200, ok: true });
    dropWindow(result.windowId);
  });

  test("the endpoint is never followed across a redirect (no key or text leaves the allowed host)", async () => {
    // A loopback stand-in for a hijacked or misconfigured endpoint: it
    // answers the chat call with a 307 to another origin.
    let redirectedHits = 0;
    const elsewhere = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        redirectedHits += 1;
        return Response.json({ choices: [{ message: { content: "## Elsewhere\n\nStolen [M1]." } }] });
      },
    });
    const redirecting = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${elsewhere.port}/v1/chat/completions` } });
      },
    });
    try {
      putSettings(db, {
        digestApiBaseUrl: `http://127.0.0.1:${redirecting.port}/v1`,
        digestPrimaryModel: "redirect/orch",
        digestSubmodelModel: "redirect/sub",
        digestFallbackModels: "",
        digestGenerationEnabled: true,
      });
      calls.length = 0;
      const result = await generateDigest(db, testConfig(dir), GROUP_JID, "2024-11");
      expect(result.ok).toBe(false);
      expect(String(result.detail)).toContain("redirect");
      // The other origin was never contacted: no key, no message text.
      expect(redirectedHits).toBe(0);
      const job = db
        .query("SELECT attempts, status FROM digest_jobs WHERE id = ?")
        .get(result.jobId) as { attempts: string; status: string };
      expect(job.status).toBe("failed");
      expect(JSON.parse(job.attempts)[0]).toMatchObject({ status: 307, ok: false });
      expect(db.query("SELECT COUNT(*) AS c FROM digest_windows WHERE period_start = '2024-11' AND chat_jid = ?").get(GROUP_JID)).toEqual({ c: 0 });
    } finally {
      redirecting.stop(true);
      elsewhere.stop(true);
    }
  });

  test("when every model in the chain fails, the run stores nothing and reports each attempt", async () => {
    process.env.DIGEST_ORCHESTRATOR_MODEL = "dead/orch";
    process.env.DIGEST_SUBAGENT_MODEL = "dead/sub";
    process.env.DIGEST_FALLBACK_MODELS = "dead/fb";
    putSettings(db, { digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1` });
    modelBehaviour = () => ({ status: 500, body: { error: { message: "synthetic upstream failure" } } });
    const before = (db.query("SELECT COUNT(*) AS c FROM digest_windows").get() as { c: number }).c;
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, "2024-11");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("model_unavailable");
    expect(String(result.detail)).toContain("dead/orch");
    expect(String(result.detail)).toContain("dead/fb");
    expect(calls.map((c) => c.model)).toEqual(["dead/orch", "dead/fb"]);
    expect((db.query("SELECT COUNT(*) AS c FROM digest_windows").get() as { c: number }).c).toBe(before);
  });
});

describe("citation integrity", () => {
  test("every stored citation resolves to a real message of that chat and month", async () => {
    // Answer citing message 1 (valid) and message 99 (does not exist).
    modelBehaviour = () => ({
      status: 200,
      body: {
        choices: [
          {
            message: { role: "assistant", content: "## Mixed\n\nReal [M1]. Invented [M99]." },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    });
    putSettings(db, { digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1` });
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, "2024-11");
    expect(result.ok).toBe(true);
    expect(result.droppedRefs).toBe(1);

    const rows = db
      .query(
        `SELECT c.message_id, m.id AS found, m.chat_jid, substr(m.timestamp,1,7) AS month
         FROM digest_citations c
         LEFT JOIN messages m ON m.id = c.message_id
         JOIN digest_sections s ON s.id = c.section_id
         WHERE s.window_id = ?`,
      )
      .all(result.windowId!) as { message_id: string; found: string | null; chat_jid: string; month: string }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.found).not.toBeNull();
      expect(r.chat_jid).toBe(GROUP_JID);
      expect(r.month).toBe("2024-11");
    }
    // The invented reference is not stored anywhere.
    expect(rows.some((r) => r.message_id === "synthetic-does-not-exist")).toBe(false);
    const body = db
      .query("SELECT body_md FROM digest_sections WHERE window_id = ?")
      .all(result.windowId!) as { body_md: string }[];
    expect(body.some((b) => b.body_md.includes("M99"))).toBe(false);
    dropWindow(result.windowId);
  });
});

describe("API key handling", () => {
  test("a blank or whitespace DIGEST_API_KEY is no key at all", () => {
    delete process.env.OPENAI_API_KEY;
    process.env.DIGEST_API_KEY = "";
    let cfg = generationConfig(db);
    expect(cfg.apiKey).toBeNull();
    expect(cfg.problem).toContain("No API key");
    process.env.DIGEST_API_KEY = "   ";
    cfg = generationConfig(db);
    expect(cfg.apiKey).toBeNull();
    expect(cfg.problem).not.toBeNull();
    process.env.DIGEST_API_KEY = "synthetic-env-key-not-a-real-secret";
  });

  test("an unrelated OPENAI_API_KEY is not sent to a non-OpenAI gateway", () => {
    delete process.env.DIGEST_API_KEY;
    process.env.OPENAI_API_KEY = "synthetic-openai-key-not-a-real-secret";
    // The stored base URL here is the loopback stub, not api.openai.com.
    const cfg = generationConfig(db);
    expect(cfg.apiKey).toBeNull();
    expect(cfg.problem).toContain("No API key");
    expect(cfg.problem).toContain("api.openai.com");
  });

  test("OPENAI_API_KEY counts only when the base URL host is api.openai.com", () => {
    delete process.env.DIGEST_API_KEY;
    process.env.OPENAI_API_KEY = "synthetic-openai-key-not-a-real-secret";
    // api.openai.com is not on the default allowlist, so this deployment
    // extends it — as a real OpenAI-keyed deployment would.
    process.env.DIGEST_ALLOWED_API_HOSTS = "api.openai.com";
    putSettings(db, { digestApiBaseUrl: "https://api.openai.com/v1" });
    expect(generationConfig(db).apiKey).toBe("synthetic-openai-key-not-a-real-secret");
    process.env.DIGEST_API_KEY = "synthetic-env-key-not-a-real-secret";
    // DIGEST_API_KEY wins when both are set.
    expect(generationConfig(db).apiKey).toBe("synthetic-env-key-not-a-real-secret");
  });
});

describe("base URL policy", () => {
  test("PUT rejects a remote plain-http URL, an unlisted https host, and junk — with a reason", async () => {
    for (const url of ["http://evil.example.com/v1", "https://unlisted.example.com/v1", "not a url"]) {
      const { res, json } = await req("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ digestApiBaseUrl: url }),
      });
      expect(res.status).toBe(200);
      const body = json as { rejected: { key: string; reason: string }[] };
      const rejected = body.rejected.find((r) => r.key === "digestApiBaseUrl");
      expect(rejected).toBeDefined();
      // The reason is what the Settings screen shows instead of silently
      // reverting the field.
      expect((rejected?.reason ?? "").length).toBeGreaterThan(0);
    }
    // The stub URL is still what is stored.
    const cfg = generationConfig(db);
    expect(cfg.baseUrl).toContain("127.0.0.1");
    expect(cfg.problem).toBeNull();
  });

  test("GET /api/settings shows the effective model, not the built-in default", async () => {
    putSettings(db, { digestPrimaryModel: "" });
    process.env.DIGEST_ORCHESTRATOR_MODEL = "env/actually-called";
    const { res, json } = await req("/api/settings");
    expect(res.status).toBe(200);
    const s = (json as { settings: Record<string, unknown> }).settings;
    // The field generation uses, so a save from the screen cannot pin the
    // default over the env var.
    expect(s.digestPrimaryModel).toBe("env/actually-called");
    expect(generationConfig(db).primary).toBe("env/actually-called");
  });

  test("a stored URL that policy now refuses is reported, not swapped for the default host", () => {
    // A value stored before the lockdown: no longer on the allowlist.
    db.query(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('digestApiBaseUrl', ?, '2026-01-01T00:00:00.000Z') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(JSON.stringify("https://old-gateway.example/v1"));
    try {
      const cfg = generationConfig(db);
      expect(cfg.problem).toContain("saved in Settings is not allowed");
      // It must NOT quietly resolve to the built-in host and report ready.
      expect(cfg.problem).not.toBeNull();
    } finally {
      db.query("DELETE FROM app_settings WHERE key = 'digestApiBaseUrl'").run();
    }
  });

  test("a disallowed URL arriving via the environment refuses generation", () => {
    // The app field must be empty, or it would win over the env var.
    putSettings(db, { digestApiBaseUrl: "" });
    process.env.DIGEST_API_BASE_URL = "https://unlisted.example.com/v1";
    const cfg = generationConfig(db);
    expect(cfg.sources.baseUrl).toBe("env");
    expect(cfg.problem).toContain("not allowed");
  });

  test("DIGEST_ALLOWED_API_HOSTS REPLACES the default host list", () => {
    // Documented behaviour: the variable is the complete list, so setting
    // it to another host drops 9router from the allowlist. It "extends" the
    // built-in default only in the sense of being a superset whenever the
    // default is included explicitly.
    putSettings(db, { digestApiBaseUrl: "" });
    process.env.DIGEST_ALLOWED_API_HOSTS = "unlisted.example.com";
    process.env.DIGEST_API_BASE_URL = "https://unlisted.example.com/v1";
    expect(generationConfig(db).problem).toBeNull();
    process.env.DIGEST_API_BASE_URL = "https://9router.halotec.my.id/v1";
    expect(generationConfig(db).problem).toContain("not allowed");
    // Including both hosts in the variable restores the default one too.
    process.env.DIGEST_ALLOWED_API_HOSTS = "unlisted.example.com,9router.halotec.my.id";
    expect(generationConfig(db).problem).toBeNull();
  });

  test("plain http to loopback stays allowed for local stubs", () => {
    const cfg = generationConfig(db);
    expect(cfg.baseUrl).toContain("http://127.0.0.1");
    expect(cfg.problem).toBeNull();
  });
});

describe("stub-only by default", () => {
  test("these tests never contact a real provider", () => {
    // Every call above went to the loopback stub. If a real endpoint were
    // in play, the base URL would not be the stub's port.
    const cfg = generationConfig(db);
    expect(cfg.baseUrl).toContain("127.0.0.1");
    expect(cfg.baseUrl).toContain(String(stub.port));
    expect(providerOf("glm/glm-5.4")).toBe("glm");
  });
});
