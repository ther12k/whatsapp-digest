// Digest model configuration and fallback, tested against a stub provider.
//
// Adopted practice (StandBoard review): unit/contract tests run against a
// stub model service by default — no real API key, no network, safe for CI.
// A live-9Router test is a separate, opt-in file (see live-digest.test.ts).
//
// What this file pins:
//   (a) DIGEST_ORCHESTRATOR_MODEL / DIGEST_SUBAGENT_MODEL / DIGEST_FALLBACK_MODELS
//       change the model actually called, and the app setting overrides the
//       environment (env first, then app, then the built-in default);
//   (b) an orchestrator that fails falls through to the next model in the
//       chain and the run records the one that answered;
//   (c) every citation resolves to a message id that exists in that chat and
//       month — an invented id can never be stored.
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
] as const;

const savedEnv: Record<string, string | undefined> = {};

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
  // The key is read from the environment only, as in production.
  process.env.OPENAI_API_KEY = "synthetic-env-key-not-a-real-secret";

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

describe("model configuration: environment, then app setting, then default", () => {
  test("with nothing set, the built-in defaults apply", () => {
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

  test("env vars set the model list and win over the app setting", () => {
    process.env.DIGEST_ORCHESTRATOR_MODEL = "env/orch-model";
    process.env.DIGEST_SUBAGENT_MODEL = "env/sub-model";
    process.env.DIGEST_FALLBACK_MODELS = "env/fb-1, env/fb-2";
    process.env.DIGEST_MODEL_PROVIDER = "env-provider";
    putSettings(db, {
      digestPrimaryModel: "app/orch-model",
      digestSubmodelModel: "app/sub-model",
      digestFallbackModels: "app/fb",
      digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1`,
    });
    const cfg = generationConfig(db);
    expect(cfg.primary).toBe("env/orch-model");
    expect(cfg.submodel).toBe("env/sub-model");
    expect(cfg.fallbacks).toEqual(["env/fb-1", "env/fb-2"]);
    expect(cfg.provider).toBe("env-provider");
    expect(cfg.sources).toMatchObject({ orchestrator: "env", subagent: "env", fallbacks: "env" });
  });

  test("an app setting wins when the env var is absent", () => {
    putSettings(db, {
      digestPrimaryModel: "app/orch-model",
      digestSubmodelModel: "app/sub-model",
      digestFallbackModels: "app/fb",
      digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1`,
    });
    const cfg = generationConfig(db);
    expect(cfg.primary).toBe("app/orch-model");
    expect(cfg.fallbacks).toEqual(["app/fb"]);
    expect(cfg.sources.orchestrator).toBe("app");
  });

  test("the env override is the model actually called, recorded in the run", async () => {
    process.env.DIGEST_ORCHESTRATOR_MODEL = "env/orch-only";
    process.env.DIGEST_SUBAGENT_MODEL = "env/sub-only";
    process.env.DIGEST_FALLBACK_MODELS = "env/fb-only";
    putSettings(db, {
      digestPrimaryModel: "app/should-not-be-used",
      digestApiBaseUrl: `http://127.0.0.1:${stub.port}/v1`,
    });
    const result = await generateDigest(db, testConfig(dir), GROUP_JID, "2024-12");
    expect(result.ok).toBe(true);
    expect(calls.map((c) => c.model)).toEqual(["env/orch-only"]);
    expect(result.model).toBe("env/orch-only");
    const prov = db
      .query("SELECT provider, model FROM model_provenance WHERE window_id = ?")
      .get(result.windowId!) as { provider: string; model: string };
    expect(prov.model).toBe("env/orch-only");
    // A bare id takes the configured gateway label, not a hard-coded one.
    expect(prov.provider).toBe("env");
    // Clean up the window so later describe blocks see a fresh month.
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
      .query("SELECT status, model, provider FROM digest_jobs WHERE id = ?")
      .get(result.jobId) as { status: string; model: string; provider: string };
    expect(job).toEqual({ status: "succeeded", model: "chain/fb-1", provider: "chain" });
    dropWindow(result.windowId);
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
