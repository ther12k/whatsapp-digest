// Live 9Router smoke test — OPT-IN ONLY, never part of the default suite.
//
// This file is skipped unless the operator asks for it:
//
//   cd server
//   DIGEST_LIVE_TEST=1 DIGEST_API_KEY=<real key> \
//     DIGEST_API_BASE_URL=https://9router.halotec.my.id/v1 \
//     bun test test/live-digest.test.ts
//
// Why it is separate (StandBoard review): a live test costs money, needs a
// real key, and must never fail a CI run for a quota reset. The default
// suite covers the same code path against a stub
// (digest-models.test.ts). This one exists to measure the real endpoint:
// which models actually answer, their latency, and the token cost of a
// realistic month payload.
//
// Nothing is written to history.db: it runs against a temp database and
// only reports what the provider said.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runMigrations } from "../src/db";
import { generateDigest } from "../src/digest";
import { generationConfig, probeModels } from "../src/llm";
import { putSettings } from "../src/settings";
import { GROUP_JID, seedSmokeFixture, testConfig } from "./fixtures";

const LIVE = process.env.DIGEST_LIVE_TEST === "1";

let dir = "";
let db: Database | null = null;

beforeAll(() => {
  if (!LIVE) return;
  dir = mkdtempSync(join(tmpdir(), "wd-live-digest-"));
  const config = testConfig(dir);
  db = openDb(config);
  runMigrations(db, config);
  seedSmokeFixture(db);
  // Generation is off by default; a live run has to opt in explicitly.
  putSettings(db, {
    digestGenerationEnabled: true,
    digestApiBaseUrl: process.env.DIGEST_API_BASE_URL ?? "https://9router.halotec.my.id/v1",
    citationsRequired: true,
  });
});

afterAll(() => {
  if (!LIVE) return;
  try {
    db?.close();
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("live 9Router (opt-in)", () => {
  test.skipIf(!LIVE)("the configured key reaches the gateway and each model reports whether it answered", async () => {
    const cfg = generationConfig(db!);
    expect(cfg.problem).toBeNull();
    const probe = await probeModels(cfg);
    // Report, do not assert, which model answered: a quota reset is not a
    // product bug. What must hold is that at least one candidate answered.
    for (const c of probe.candidates) {
      console.log(
        `[live] ${c.role} ${c.model} -> ${c.ok ? "ok" : "fail"} ${c.latencyMs}ms ` +
          `${c.promptTokens ?? "?"}+${c.completionTokens ?? "?"} tok${c.ok ? "" : ` :: ${c.detail.slice(0, 120)}`}`,
      );
    }
    expect(probe.candidates.length).toBeGreaterThan(0);
    expect(probe.candidates.some((c) => c.ok)).toBe(true);
  }, 180_000);

  test.skipIf(!LIVE)("a real digest run stores cited sections and the model that answered", async () => {
    const result = await generateDigest(db!, testConfig(dir), GROUP_JID, "2024-12");
    console.log(
      `[live] digest ${result.ok ? "ok" : "failed"} model=${result.model ?? "-"} ` +
        `sections=${result.sections} citations=${result.citations} ` +
        `tokens=${result.promptTokens ?? "?"}+${result.completionTokens ?? "?"} ` +
        `droppedRefs=${result.droppedRefs}${result.detail ? ` :: ${result.detail.slice(0, 200)}` : ""}`,
    );
    expect(result.ok).toBe(true);
    expect(result.sections).toBeGreaterThan(0);
    expect(result.citations).toBeGreaterThan(0);
    expect(result.model).toBeTruthy();
    // Every stored citation must resolve to a real message.
    const rows = db!
      .query(
        `SELECT c.message_id, m.id AS found FROM digest_citations c
         LEFT JOIN messages m ON m.id = c.message_id
         JOIN digest_sections s ON s.id = c.section_id
         WHERE s.window_id = ?`,
      )
      .all(result.windowId!) as { message_id: string; found: string | null }[];
    expect(rows.every((r) => r.found !== null)).toBe(true);
  }, 300_000);
});

describe("live suite is opt-in", () => {
  test("without DIGEST_LIVE_TEST=1 this file makes no network call and stores nothing", () => {
    if (LIVE) return; // when opted in, the tests above ran instead.
    expect(db).toBeNull();
    expect(process.env.DIGEST_LIVE_TEST ?? "").not.toBe("1");
  });
});
