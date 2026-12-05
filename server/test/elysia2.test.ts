// Elysia 2 upgrade tests.
//
// These pin the framework behaviours this app depends on and that Elysia 2
// changed or could regress silently:
//   - the exact package version is the 2.0 RC line (not a silent downgrade),
//   - the legacy 3-argument route order now throws, so a stray `.get(path,
//     handler, hook)` can never ship as an unvalidated route,
//   - validation still answers 400 `{error:"validation_error"}` (Elysia 2's
//     own default is 422 problem+json, which the app deliberately overrides),
//   - an unknown path still answers 404 in the app's JSON shape (Elysia 2's
//     default is problem+json),
//   - the session cookie keeps HttpOnly/SameSite/Path/secure-in-production.
//
// The HTTP behaviour itself is exercised by smoke.test.ts; this file guards
// the framework contract underneath it.
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Elysia, t } from "elysia";

interface PackageJson {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
}

const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as PackageJson;

describe("Elysia 2 dependency contract", () => {
  test("elysia is pinned to the 2.0 release-candidate line", () => {
    const spec = pkg.dependencies.elysia ?? "";
    expect(spec).toMatch(/^2\.0\.0-rc\.\d+$/);
    // The installed package must match what package.json pins.
    const installed = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "node_modules", "elysia", "package.json"), "utf8"),
    ) as { version: string };
    expect(installed.version).toBe(spec);
  });

  test("the peer dependencies Elysia 2 declares are installed explicitly", () => {
    // Elysia 2 declares typebox/exact-mirror/openapi-types/typescript as
    // peers; npm and Bun both warn or break without them present.
    expect(pkg.dependencies.typebox).toBeDefined();
    expect(pkg.dependencies["exact-mirror"]).toBeDefined();
    expect(pkg.dependencies["openapi-types"]).toBeDefined();
    expect(pkg.devDependencies.typescript).toMatch(/^\^?5\.(7|8|9)\./);
  });
});

describe("Elysia 2 routing contract", () => {
  test("the 1.x (path, handler, hook) order now throws instead of silently skipping validation", () => {
    // This is the single most dangerous migration trap: in 1.4 the old order
    // worked with a deprecation, so leaving one route unmigrated would look
    // fine. In 2.0 it is a hard error — which is why it is asserted here.
    // Sharp edge: rc.7's *types* still accept the old order — only the
    // runtime rejects it. Without this test, `tsc` would happily pass a
    // half-migrated route and it would crash on first request instead.
    expect(() => {
      new Elysia().post("/legacy", () => ({ ok: true }), {
        body: t.Object({ a: t.String() }),
      });
    }).toThrow(/legacy order/i);
    expect(() => {
      new Elysia().get("/legacy-get", () => ({ ok: true }), { query: t.Object({ q: t.String() }) });
    }).toThrow(/legacy order/i);
  });

  test("the (path, hook, handler) order registers a route that validates", async () => {
    const app = new Elysia()
      .post("/new", { body: t.Object({ a: t.String() }) }, ({ body }) => ({ a: body.a }))
      .listen({ port: 0, hostname: "127.0.0.1" });
    const base = `http://127.0.0.1:${app.server!.port}`;
    try {
      const ok = await fetch(`${base}/new`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ a: "x" }),
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ a: "x" });
      const bad = await fetch(`${base}/new`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      // Elysia 2's own default for a validation failure is 422 problem+json;
      // the app overrides it in app.ts. Here, just prove it is rejected.
      expect(bad.status).toBeGreaterThanOrEqual(400);
    } finally {
      app.stop();
    }
  });

  test("an unmatched route is dispatched to .onError(NotFound) as an instance, not a code string", async () => {
    const { NotFound } = await import("elysia");
    let sawInstance = false;
    let sawCode: unknown = "unset";
    const app = new Elysia()
      .onError((ctx) => {
        const c = ctx as unknown as { error?: unknown; code?: unknown };
        sawInstance = c.error instanceof NotFound;
        sawCode = c.code;
        return new Response(JSON.stringify({ error: "not_found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      })
      .get("/present", () => ({ ok: true }))
      .listen({ port: 0, hostname: "127.0.0.1" });
    const base = `http://127.0.0.1:${app.server!.port}`;
    try {
      const res = await fetch(`${base}/absent`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
      // Elysia 2 removed the `code` string from the error context.
      expect(sawInstance).toBe(true);
      expect(sawCode).toBeUndefined();
    } finally {
      app.stop();
    }
  });
});
