// The session is asked for before a request body is read, on every authed
// route that takes one.
//
// Elysia parses a request body ahead of `beforeHandle`, where the session
// guard lives. The guard takes the whole context, so the framework assumes
// each authed route reads a body whether or not its handler does. Without a
// check ahead of the parse, anyone could make the app read and parse a body
// first — and since the reverse proxy streams request bodies, at once.
//
// The routes come from the app's own table, so a route added later is
// covered without anyone remembering to add a test: a new authed route that
// takes a body fails the unauthenticated tests until the check covers it,
// and fails the listing test until its handler's answer is listed below.
//
//   cd server && bun test test/session-before-body.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, runMigrations } from "../src/db";
import { createApp } from "../src/app";
import { testConfig } from "./fixtures";

const PASSWORD = "synthetic-session-before-body-password";
const AS_JSON = { "content-type": "application/json" };
const AS_MULTIPART = { "content-type": "multipart/form-data; boundary=zz" };
const garbage = "short, and not what the header says";
const REFUSED = { error: "unauthorized", message: "Login required." };

const dir = mkdtempSync(join(tmpdir(), "wd-session-before-body-"));
// GOWA stand-in: nothing to fetch from, so the two routes that start work
// against the gateway (sync, bulk media fetch) find nothing and call nowhere.
const source = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response("synthetic source unavailable", { status: 503 }),
});
const config = testConfig(dir, { gowaBaseUrl: `http://127.0.0.1:${source.port}` });
const db = openDb(config);
runMigrations(db, config);
const app = createApp(config, db);

type Route = { method: string; path: string };
/** Every route the app registered, as the framework holds it. */
const routes = (app as unknown as { routes: Route[] }).routes;
const key = (r: Route) => `${r.method} ${r.path}`;
const takesBody = (r: Route) => r.method !== "GET" && r.method !== "HEAD";
const urlOf = (r: Route) => r.path.replace(/:[A-Za-z]+/g, "synthetic-id");

/** The routes anyone may send a body to: there is no session yet. */
const PUBLIC_ROUTES = new Set(["POST /api/auth/setup", "POST /api/auth/login", "POST /api/auth/logout"]);
const bodyRoutes = routes.filter(takesBody);
const authedRoutes = bodyRoutes.filter((r) => !PUBLIC_ROUTES.has(key(r)));
const publicRoutes = bodyRoutes.filter((r) => PUBLIC_ROUTES.has(key(r)));

let base = "";
let cookie = "";

/** A request whose body starts and never ends. Resolves with the server's
 *  answer, or with null when none comes within `ms` — which is what happens
 *  while the server is waiting to read the whole body. */
function heldOpen(method: string, path: string, headers: Record<string, string>, ms: number): Promise<Response | null> {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      c.enqueue(new Uint8Array(64 * 1024));
      // Neither closed nor fed again: the body never ends.
    },
  });
  const answer = fetch(`${base}${path}`, { method, headers, body });
  answer.catch(() => {});
  const timer = new Promise<null>((resolve) => setTimeout(() => resolve(null), ms));
  return Promise.race([answer, timer]).finally(() => {
    // Let the leftover request end; its late answer is nobody's. When the
    // server answered first, the fetch has already closed the stream.
    try {
      controller?.close();
    } catch {
      // already closed
    }
  });
}

const answerOf = async (res: Response) => ({ status: res.status, json: (await res.json()) as Record<string, unknown> });

/** What each authed route's own handler answers to the body listed here —
 *  with the session, in this store, where nothing is configured and no
 *  message exists. None of them is the pre-parse refusal. */
type Expected = { headers?: Record<string, string>; body: string | FormData; status: number; error?: string; check?: (json: Record<string, unknown>) => void };
const jsonBody = (value: unknown): Expected => ({ headers: AS_JSON, body: JSON.stringify(value), status: 0 });
const AUTHENTICATED: Record<string, Expected> = {
  "POST /api/auth/change-password": {
    ...jsonBody({ current_password: "synthetic-wrong-current-password", new_password: "synthetic-new-password-1" }),
    status: 401,
    error: "invalid_password",
  },
  "POST /api/digests/generate": { ...jsonBody({ chat_jid: "synthetic-none@g.us", period: "2024-01" }), status: 409, error: "not_startable" },
  "POST /api/digests/probe": { ...jsonBody({}), status: 409, error: "not_configured" },
  "POST /api/media/fetch": {
    ...jsonBody({}),
    status: 200,
    check: (json) => {
      expect(json.ok).toBe(true);
      expect(json).toHaveProperty("fetch_running");
    },
  },
  "POST /api/media/:id/fetch": { ...jsonBody({}), status: 404, error: "not_found" },
  "POST /api/import/chat": {
    // A well-formed multipart body with no `file` part: parsed in full,
    // then refused by the handler before anything is stored.
    body: (() => {
      const form = new FormData();
      form.append("note", "synthetic field, no file");
      return form;
    })(),
    status: 400,
    error: "bad_upload",
  },
  "POST /api/sync/run": { ...jsonBody({}), status: 503, error: "source_unavailable" },
  "POST /api/backup": {
    ...jsonBody({ reason: "synthetic-test" }),
    status: 200,
    check: (json) => expect(json.ok).toBe(true),
  },
  "PUT /api/settings": {
    ...jsonBody({ syntheticUnknownKey: 1 }),
    status: 200,
    check: (json) => expect(JSON.stringify(json.ignored)).toContain("syntheticUnknownKey"),
  },
  "POST /api/messages/:id/star": { ...jsonBody({ starred: true }), status: 404, error: "not_found" },
};

/** What the public routes answer once their body has been read. */
const PUBLIC_ANSWER: Record<string, { body: string; status: number; error?: string }> = {
  "POST /api/auth/setup": { body: JSON.stringify({ password: PASSWORD }), status: 409, error: "already_setup" },
  "POST /api/auth/login": { body: JSON.stringify({ password: "synthetic-wrong-password" }), status: 401, error: "invalid_password" },
  "POST /api/auth/logout": { body: "{}", status: 200 },
};

beforeAll(async () => {
  app.listen({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${app.server!.port}`;
  const setup = await fetch(`${base}/api/auth/setup`, { method: "POST", headers: AS_JSON, body: JSON.stringify({ password: PASSWORD }) });
  cookie = (setup.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  expect(setup.status).toBe(200);
  expect(cookie).not.toBe("");
});

afterAll(() => {
  try {
    app?.stop();
  } finally {
    try {
      source?.stop(true);
    } finally {
      try {
        db?.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

describe("the routes these tests know", () => {
  test("every route that takes a body is either listed as public or has an authenticated expectation", () => {
    expect(bodyRoutes.length).toBeGreaterThan(3);
    // A public route gained or lost shows up here.
    expect(publicRoutes.map(key).sort()).toEqual([...PUBLIC_ROUTES].sort());
    // An authed route with no listed handler answer shows up here.
    expect(authedRoutes.filter((r) => !(key(r) in AUTHENTICATED)).map(key)).toEqual([]);
  });
});

describe("an unauthenticated body is refused before any of it is read", () => {
  for (const route of authedRoutes) {
    test(key(route), async () => {
      const res = await heldOpen(route.method, urlOf(route), route.path === "/api/import/chat" ? AS_MULTIPART : AS_JSON, 1500);
      // No answer while the body was open means the server was reading it.
      expect(res).not.toBeNull();
      expect(await answerOf(res!)).toEqual({ status: 401, json: REFUSED });
    });
  }

  test("on every one of them the refusal comes before the parse: a body that cannot be parsed is 401, not 400", async () => {
    const senders: [label: string, headers: Record<string, string>][] = [
      ["no cookie", {}],
      ["a forged cookie", { cookie: "wd_session=0000000000000000000000000000000000000000000000000000000000000000.0000" }],
    ];
    for (const route of authedRoutes) {
      for (const [sender, headers] of senders) {
        const res = await fetch(`${base}${urlOf(route)}`, {
          method: route.method,
          headers: { ...(route.path === "/api/import/chat" ? AS_MULTIPART : AS_JSON), ...headers },
          body: garbage,
        });
        expect({ route: key(route), sender, ...(await answerOf(res)) }).toEqual({ route: key(route), sender, status: 401, json: REFUSED });
      }
    }
  });
});

describe("the check holds for other spellings of a route's path", () => {
  // Each of these spellings reaches an authed route's parse: measured on the
  // code before this check, each answered 400 to a body that could not be
  // parsed. The server itself normalises a repeated leading slash and a
  // `.`/`..` segment; a trailing slash the router accepts; and an escape
  // that cannot be decoded still matches through a parameter.
  for (const [label, method, path] of [
    ["a doubled leading slash", "POST", "//api/sync/run"],
    ["a trailing slash", "PUT", "/api/settings/"],
    ["an escape that cannot be decoded, in a parameter", "POST", "/api/media/%ZZ/fetch"],
    ["a truncated one, in a parameter", "POST", "/api/messages/%E0%A4%A/star"],
  ] as const) {
    test(`${label} (${path}) is refused with the body unread`, async () => {
      const res = await heldOpen(method, path, AS_JSON, 1500);
      expect(res).not.toBeNull();
      expect(await answerOf(res!)).toEqual({ status: 401, json: REFUSED });
    });
  }

  for (const [label, path] of [
    ["a doubled leading slash", "//api/auth/login"],
    ["a trailing slash", "/api/auth/login/"],
  ] as const) {
    test(`the login stays public with ${label} (${path})`, async () => {
      expect(await heldOpen("POST", path, AS_JSON, 400)).toBeNull();
      const res = await fetch(`${base}${path}`, { method: "POST", headers: AS_JSON, body: JSON.stringify({ password: "synthetic-wrong-password" }) });
      expect(await answerOf(res)).toMatchObject({ status: 401, json: { error: "invalid_password" } });
    });
  }

  test("a request outside /api is not this check's to refuse", async () => {
    const res = await heldOpen("POST", "/", AS_JSON, 1500);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(404);
  });
});

describe("with a session the body still reaches its handler", () => {
  for (const route of authedRoutes) {
    const expected = AUTHENTICATED[key(route)]!;
    test(key(route), async () => {
      const res = await fetch(`${base}${urlOf(route)}`, {
        method: route.method,
        // A FormData body sets its own Content-Type, boundary included.
        headers: { ...(expected.body instanceof FormData ? {} : (expected.headers ?? AS_JSON)), Cookie: cookie },
        body: expected.body,
      });
      const { status, json } = await answerOf(res);
      expect({ route: key(route), status, error: json.error }).toEqual({ route: key(route), status: expected.status, error: expected.error });
      expect(json.error).not.toBe("unauthorized");
      expected.check?.(json);
    });
  }
});

describe("a public route still reads its body first", () => {
  for (const route of publicRoutes) {
    const expected = PUBLIC_ANSWER[key(route)]!;
    test(key(route), async () => {
      // Nothing to check ahead of the body here, so the server waits for it.
      expect(await heldOpen(route.method, urlOf(route), AS_JSON, 400)).toBeNull();
      const res = await fetch(`${base}${urlOf(route)}`, { method: route.method, headers: AS_JSON, body: expected.body });
      const { status, json } = await answerOf(res);
      expect({ route: key(route), status, error: json.error }).toEqual({ route: key(route), status: expected.status, error: expected.error });
    });
  }
});
