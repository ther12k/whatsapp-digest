// Elysia API for WhatsApp Digest.
//
// Routes (design doc §5, adapted — see README "Deviations"):
//   Public:  GET  /api/health
//            GET  /api/auth/status
//            POST /api/auth/setup | login | logout
//   Authed:  POST /api/auth/change-password
//            GET  /api/chats, /api/chats/:jid, /api/chats/:jid/messages
//            GET  /api/search
//            GET  /api/digests
//            POST /api/digests/generate                     (background run)
//            POST /api/digests/probe                        (tiny model call)
//            GET  /api/digests/:windowId                    (stored sections)
//            GET  /api/jobs
//            GET  /api/media, POST /api/media/fetch          (background)
//            POST /api/media/:id/fetch                           (one file)
//            GET  /api/media/:id/file            (inline or ?download=1)
//            POST /api/sync/run
//            POST /api/backup
//            GET  /api/export/chat/:jid | /api/export/month/:yyyymm
//            GET  /api/export/backup
//            GET  /api/settings | PUT /api/settings
//            GET  /api/schema
//            POST /api/messages/:id/star
//   Pages:   GET  /* — built frontend from dist/ if present, else 503.
//
// NO AI generation happens on its own: /api/digests reads stored digest
// windows only. Generation runs only when an operator POSTs
// /api/digests/generate for one chat+month with generation enabled in
// Settings, and every stored digest records which model answered
// (model_provenance). There is no scheduler here.
//
// Media files are stored on disk under the same data directory as the
// database and are served ONLY behind the session guard below. There is
// no public media URL: /api/media/:id/file without a session answers 401.
import type { Database } from "bun:sqlite";
import { Elysia, ElysiaStatus, NotFound, ParseError, t, ValidationError } from "elysia";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "./config";
import {
  createSession,
  deleteSession,
  getSession,
  isAdminSetup,
  isLoginLockedOut,
  LOGIN_WINDOW_MS,
  makeSessionCookieValue,
  MAX_LOGIN_FAILURES,
  parseSessionCookie,
  recordLoginAttempt,
  SESSION_COOKIE,
  setAdminPassword,
  verifyAdminPassword,
  type Session,
} from "./auth";
import { jakartaMonth, nowIso, opsLog, schemaVersion, sha256Hex } from "./db";
import { runBackup } from "./backup";
import {
  buildJsonExport,
  buildMarkdownExport,
  fetchChatMessages,
  fetchMonthMessages,
  maskChatName,
  maskSecrets,
  parseMonthParam,
} from "./export";
import { effectiveSettings, getSettings, putSettings } from "./settings";
import {
  digestMarkdownExport,
  digestProblem,
  exhibitCodes,
  generationState,
  provenanceFor,
  sectionsFor,
  startDigestRun,
} from "./digest";
import { importChatExport, uploadProblem } from "./import";
import { generationConfig, probeModels } from "./llm";
import { GowaClient } from "./gowa";
import {
  countPendingMedia,
  fetchOneMedia,
  isVoiceNote,
  mediaFetchRunning,
  mediaRowFor,
  mediaStorageEnabled,
  readMediaFile,
  startMediaFetch,
} from "./media";
import { runSync } from "./sync";

export interface AppContext {
  config: AppConfig;
  db: Database;
}

/** The chat-export upload — the authed route whose body is large. */
const IMPORT_CHAT_PATH = "/api/import/chat";

/** The routes anyone may send a body to: there is no session to check
 *  yet. Every other route under /api that is not a GET asks for the
 *  session before its body is read; see `onRequest`. */
const PUBLIC_BODY_ROUTES = new Set(["/api/auth/setup", "/api/auth/login", "/api/auth/logout"]);

type Ctx = AppContext & {
  request: Request;
  server: { requestIP?: (req: Request) => { address: string } | null } | null;
  cookie: Record<string, { value?: unknown; set: (o: Record<string, unknown>) => void; remove: () => void }>;
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function clientIp(ctx: { request: Request; server: Ctx["server"] }): string {
  const forwarded = ctx.request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]!.trim();
  try {
    return ctx.server?.requestIP?.(ctx.request)?.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

function cookieValue(cookie: Ctx["cookie"], name: string): string | undefined {
  const v = cookie[name]?.value;
  return typeof v === "string" ? v : undefined;
}

/** The value of one cookie straight from the `Cookie` header. The parsed
 *  cookie jar does not exist this early in a request — it comes with the
 *  body — and Elysia exports no header parser, so this reads the header
 *  itself. A session value is hex and a dot, which no cookie encoding
 *  changes, so this is the string the jar would hold. */
function cookieFromHeader(header: string | null, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0 || part.slice(0, eq).trim() !== name) continue;
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    return value === "" ? undefined : value;
  }
  return undefined;
}

/** The session a cookie value names, or null. One definition for the
 *  session guard and for the check that runs before a request body is
 *  parsed, so the two cannot disagree about what a valid session is. */
function sessionForCookieValue(raw: string | undefined, config: AppConfig, db: Database): Session | null {
  const token = parseSessionCookie(raw, config.sessionSecret);
  return token ? getSession(db, token) : null;
}

function currentSession(ctx: Ctx, config: AppConfig, db: Database): Session | null {
  return sessionForCookieValue(cookieValue(ctx.cookie, SESSION_COOKIE), config, db);
}

/** The request path as the pre-parse check matches it: percent-decoding
 *  undone and one trailing slash dropped, so no other spelling of a route
 *  slips past that check. (Repeated leading slashes and `.`/`..` segments
 *  need no handling: the server normalises those before the app sees the
 *  path.) Null when the path cannot be decoded — the router still matches
 *  such a path through a parameter, as in `/api/media/:id/fetch`, so the
 *  check must not take it for a path of its own to ignore. */
function requestPathOf(request: Request): string | null {
  let path: string;
  try {
    path = decodeURIComponent(new URL(request.url).pathname);
  } catch {
    return null;
  }
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

/** Content-Disposition with an ASCII fallback and the RFC 5987 encoded
 *  form, so a non-ASCII file name survives and no header can be injected. */
function contentDisposition(kind: "inline" | "attachment", filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function unauthenticatedResponse(): Response {
  return Response.json({ error: "unauthorized", message: "Login required." }, {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

function encodeCursor(timestamp: string, id: string): string {
  return Buffer.from(`${timestamp}|${id}`, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { timestamp: string; id: string } | null {
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const sep = decoded.lastIndexOf("|");
    if (sep <= 0) return null;
    return { timestamp: decoded.slice(0, sep), id: decoded.slice(sep + 1) };
  } catch {
    return null;
  }
}

/** Inclusion state for the UI vocabulary (§4.6): Included / Stored
 *  only — or `imported` for a chat that came from a phone export, which
 *  the GOWA sync does not pull at all. */
function chatInclusion(db: Database, source: unknown, isGroup: unknown, jid: unknown): string {
  if (String(source ?? "gowa") === "import") return "imported";
  return inclusionFor(db, { jid: String(jid), is_group: Number(isGroup) });
}

function inclusionFor(db: Database, chat: { jid: string; is_group: number }): string {
  const excluded = db
    .query(
      "SELECT 1 FROM policy_exclusions WHERE scope = 'chat' AND chat_jid = ? AND revoked_at IS NULL LIMIT 1",
    )
    .get(chat.jid);
  if (excluded) return "stored_only";
  return chat.is_group === 1 ? "included" : "stored_only";
}

/**
 * Message rows as the browser may see them.
 *
 * `media_url` is a WhatsApp CDN link carrying its own auth token and
 * `media_path` is a server filesystem path — neither belongs in a
 * response. They are replaced by the media delivery state, and the
 * actual bytes come from /api/media/:id/file behind the same session.
 */
function publicMessageRow(row: Record<string, unknown>): Record<string, unknown> {
  const { media_url: _mediaUrl, media_path: _mediaPath, ...rest } = row;
  void _mediaUrl;
  void _mediaPath;
  return rest;
}

/** Message rows plus their media delivery state, fetched in one query
 *  so a media message answers "is the file stored?" without a request
 *  per row. */
function withMediaState(db: Database, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  if (!rows.some((r) => String(r.media_type ?? "") !== "")) return rows.map(publicMessageRow);
  const ids = rows.map((r) => String(r.id));
  const placeholders = ids.map(() => "?").join(",");
  const states = new Map<string, { fetch_state: string | null; bytes: number | null }>();
  for (const m of db
    .query(`SELECT message_id, fetch_state, bytes FROM media WHERE message_id IN (${placeholders})`)
    .all(...ids) as { message_id: string; fetch_state: string | null; bytes: number | null }[]) {
    states.set(m.message_id, { fetch_state: m.fetch_state, bytes: m.bytes });
  }
  return rows.map((row) => {
    const state = states.get(String(row.id));
    return {
      ...publicMessageRow(row),
      media_fetch_state: state?.fetch_state ?? null,
      media_bytes: state?.bytes && state.bytes > 0 ? state.bytes : null,
    };
  });
}

// ---------------------------------------------------------------------------
// app factory
// ---------------------------------------------------------------------------

export function createApp(config: AppConfig, db: Database) {
  const gowa = new GowaClient(config);

  const app = new Elysia()
    // Elysia 2 error handling (differs from 1.4 in three ways that matter):
    // 1. The context no longer carries a `code` string; an error is
    //    dispatched by class. `.onError(Class, fn)` is checked first, then
    //    the generic handler.
    // 2. The default 422 validation response and the default 404 both use
    //    RFC 9457 problem+json. This app has always answered 400
    //    `{error:"validation_error"}` / 404 `{error:"not_found"}`, and every
    //    client and test expects that, so the handlers below keep it.
    // 3. Elysia 2 answers 404 itself only when no route matched; an unknown
    //    /api/* path still reaches the catch-all route, which answers 404
    //    from the route body (unchanged).
    .onError(ValidationError, ({ error }) =>
      Response.json({ error: "validation_error", message: String(error) }, { status: 400 }),
    )
    .onError(NotFound, () => Response.json({ error: "not_found" }, { status: 404 }))
    // A handler of its own class keeps an error away from the generic
    // handler at the end, which answers 500 and logs. This one is the
    // client's doing — a body that cannot be parsed — and it used to end
    // there. The framework parses a body before `beforeHandle`, and
    // because the session guard below takes the whole context it assumes
    // every authed route reads one: so a body is read before the guard
    // answers, and before a login is checked.
    // Only the cause's class is logged: a parser's message may quote the
    // body, and a body here can be a chat export.
    .onError(ParseError, ({ error }) => {
      const cause = error.cause as { name?: string; code?: string } | undefined;
      console.warn(`[api] request body could not be read (${cause?.code ?? cause?.name ?? "unknown"})`);
      return Response.json({ error: "bad_request", message: "The request body could not be read." }, { status: 400 });
    })
    .onError(({ error }) => {
      // The framework's own refusal, raised before anything is read, of a
      // Content-Type that does not fit the route's body schema: text/plain
      // to a JSON route. It used to be a 500. This is the one status the
      // framework raises by itself (`status()` is not used in this app), and
      // every typed body here is JSON, hence the advice. It has no handler
      // of its own class above: `ElysiaStatus` is not an Error subclass, and
      // the types only accept those. Any other status still falls through
      // to be logged.
      if (error instanceof ElysiaStatus && error.status === 415) {
        return Response.json(
          {
            error: "unsupported_media_type",
            message: `${error.response}. Send the body as JSON (Content-Type: application/json).`,
          },
          { status: 415 },
        );
      }
      console.error("[api] unhandled error:", error);
      return Response.json({ error: "internal_error" }, { status: 500 });
    })

    // ---- public: health -------------------------------------------------
    // Unauthenticated, so it must not disclose the store path, row counts,
    // or upstream URLs. Reachability only — detail needs a session.
    .get("/api/health", async () => {
      let gowaConnected: boolean | null = null;
      try {
        const s = await gowa.status(3000);
        gowaConnected = s.isLoggedIn;
      } catch {
        gowaConnected = null;
      }
      return {
        status: "ok",
        version: "0.1.0",
        schema_version: schemaVersion(db),
        gowa: { connected: gowaConnected },
      };
    })

    // ---- public: auth status / setup / login / logout -------------------
    .get("/api/auth/status", ({ cookie }) => {
      const token = parseSessionCookie(cookieValue(cookie, SESSION_COOKIE), config.sessionSecret);
      const authenticated = token !== null && getSession(db, token) !== null;
      return { setup_required: !isAdminSetup(db), authenticated };
    })

    .post(
      "/api/auth/setup",
      { body: t.Object({ password: t.String({ minLength: 8 }) }) },
      async ({ body, cookie }) => {
        if (isAdminSetup(db)) {
          return Response.json(
            { error: "already_setup", message: "An admin password is already set. Use change-password while logged in." },
            { status: 409 },
          );
        }
        await setAdminPassword(db, body.password);
        const token = createSession(db, config, null);
        cookie[SESSION_COOKIE]?.set({
          value: makeSessionCookieValue(token, config.sessionSecret),
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          maxAge: config.sessionTtlSeconds,
          secure: config.env === "production",
        });
        opsLog(db, "auth_setup_completed", { detail: "first admin password set" });
        return { ok: true, message: "Admin password set. You are now logged in." };
      })

    .post(
      "/api/auth/login",
      { body: t.Object({ password: t.String() }) },
      async ({ body, cookie, request, server }) => {
        const ip = clientIp({ request, server });
        if (isLoginLockedOut(db, ip)) {
          return Response.json(
            {
              error: "locked_out",
              message: `Too many failed logins. Try again in ${Math.ceil(LOGIN_WINDOW_MS / 60000)} minutes.`,
              retry_after_seconds: Math.ceil(LOGIN_WINDOW_MS / 1000),
            },
            { status: 429 },
          );
        }
        if (!isAdminSetup(db)) {
          return Response.json(
            { error: "setup_required", message: "No admin password is set yet. Use /api/auth/setup first." },
            { status: 409 },
          );
        }
        const ok = await verifyAdminPassword(db, body.password);
        const failures = recordLoginAttempt(db, ip, ok);
        if (!ok) {
          return Response.json(
            {
              error: "invalid_password",
              message: "Wrong password.",
              attempts_remaining: Math.max(0, MAX_LOGIN_FAILURES - failures),
            },
            { status: 401 },
          );
        }
        const token = createSession(db, config, ip);
        cookie[SESSION_COOKIE]?.set({
          value: makeSessionCookieValue(token, config.sessionSecret),
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          maxAge: config.sessionTtlSeconds,
          secure: config.env === "production",
        });
        return { ok: true };
      })

    .post("/api/auth/logout", ({ cookie }) => {
      const token = parseSessionCookie(cookieValue(cookie, SESSION_COOKIE), config.sessionSecret);
      if (token) deleteSession(db, token);
      cookie[SESSION_COOKIE]?.remove();
      return { ok: true };
    })

    // ---- before the body is parsed: every authed route that takes one ----
    // Elysia parses a request body BEFORE `beforeHandle`, so the session
    // guard below used to answer an unauthenticated request only after its
    // whole body had been read and parsed. `onRequest` is the one hook that
    // runs ahead of the parse, and a Response returned from it ends the
    // request. It exists at app level only in this Elysia, so it is scoped
    // here by method and path rather than by route group: anything under
    // /api that is not a GET and not one of the three auth routes needs a
    // session first. That is deliberately broader than a list of authed
    // routes, so a route added later is covered without being remembered;
    // and it matters for more routes than read a body — the guard takes the
    // whole context, so the framework assumes every authed route does.
    // The guard still runs after this: a request this check let through is
    // asked for its session again exactly as before, so it can only move a
    // refusal earlier, never remove one.
    .onRequest(({ request }) => {
      if (request.method === "GET" || request.method === "HEAD") return;
      const path = requestPathOf(request);
      // A path that cannot be decoded is not one of the public routes
      // either: there the check fails closed.
      if (path !== null && !path.startsWith("/api/")) return;
      if (path !== null && PUBLIC_BODY_ROUTES.has(path)) return;
      const raw = cookieFromHeader(request.headers.get("cookie"), SESSION_COOKIE);
      if (!sessionForCookieValue(raw, config, db)) return unauthenticatedResponse();
    })

    // ---- authed routes ---------------------------------------------------
    .guard(
      {
        beforeHandle: (ctx) => {
          const session = currentSession(ctx as unknown as Ctx, config, db);
          if (!session) return unauthenticatedResponse();
        },
      },
      (guarded) =>
        guarded
          .post(
            "/api/auth/change-password",
            {
              body: t.Object({
                current_password: t.String(),
                new_password: t.String({ minLength: 8 }),
              }),
            },
            async ({ body, cookie }) => {
              const token = parseSessionCookie(cookieValue(cookie, SESSION_COOKIE), config.sessionSecret);
              if (!token) return Response.json({ error: "unauthorized" }, { status: 401 });
              const ok = await verifyAdminPassword(db, body.current_password);
              if (!ok) {
                return Response.json({ error: "invalid_password", message: "Current password is wrong." }, { status: 401 });
              }
              await setAdminPassword(db, body.new_password);
              // Invalidate every other session; keep this one.
              const session = getSession(db, token);
              db.query("DELETE FROM sessions WHERE id != ?").run(session?.id ?? "");
              opsLog(db, "auth_password_changed", {});
              return { ok: true };
            })

          .get("/api/chats", () => {
            const rows = db
              .query(
                `SELECT c.jid, c.name, c.is_group, c.last_message_time, c.earliest_message_time,
                        c.backfill_done, c.source, s.status AS sync_status, s.updated_at AS sync_updated_at,
                        (SELECT COUNT(*) FROM messages m WHERE m.chat_jid = c.jid) AS message_count
                 FROM chats c LEFT JOIN sync_state s ON s.chat_jid = c.jid
                 ORDER BY c.is_group DESC, c.last_message_time DESC`,
              )
              .all() as Record<string, unknown>[];
            return {
              chats: rows.map((r) => ({
                jid: r.jid,
                name: r.name,
                is_group: r.is_group === 1,
                source: String(r.source ?? "gowa"),
                message_count: r.message_count,
                last_message_time: r.last_message_time,
                earliest_message_time: r.earliest_message_time,
                backfill_done: r.backfill_done === 1,
                sync_status: r.sync_status,
                sync_updated_at: r.sync_updated_at,
                inclusion: chatInclusion(db, r.source, r.is_group, r.jid),
              })),
            };
          })

          .get("/api/chats/:jid", ({ params }) => {
            const chat = db.query("SELECT * FROM chats WHERE jid = ?").get(params.jid) as Record<string, unknown> | null;
            if (!chat) return Response.json({ error: "not_found", message: "Unknown chat." }, { status: 404 });
            const participants = db
              .query("SELECT sender_jid, sender_name FROM participants WHERE chat_jid = ? ORDER BY sender_name")
              .all(params.jid) as { sender_jid: string; sender_name: string | null }[];
            const sync = db.query("SELECT * FROM sync_state WHERE chat_jid = ?").get(params.jid) as Record<
              string,
              unknown
            > | null;
            const months = (db.query("SELECT timestamp FROM messages WHERE chat_jid = ?").all(params.jid) as {
              timestamp: string;
            }[]).reduce<Record<string, number>>((acc, m) => {
              const month = jakartaMonth(m.timestamp);
              acc[month] = (acc[month] ?? 0) + 1;
              return acc;
            }, {});
            return {
              jid: chat.jid,
              name: chat.name,
              is_group: chat.is_group === 1,
              source: String(chat.source ?? "gowa"),
              message_count: Object.values(months).reduce((a, b) => a + b, 0),
              last_message_time: chat.last_message_time,
              earliest_message_time: chat.earliest_message_time,
              backfill_done: chat.backfill_done === 1,
              inclusion: chatInclusion(db, chat.source, chat.is_group, chat.jid),
              participants,
              sync_state: sync,
              months: Object.entries(months)
                .map(([period, count]) => ({ period, message_count: count }))
                .sort((a, b) => a.period.localeCompare(b.period)),
            };
          })

          .get("/api/chats/:jid/messages", ({ params, query }) => {
            const chat = db.query("SELECT jid FROM chats WHERE jid = ?").get(params.jid);
            if (!chat) return Response.json({ error: "not_found", message: "Unknown chat." }, { status: 404 });
            const limit = Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), 200);
            const where: string[] = ["chat_jid = ?"];
            const args: (string | number)[] = [params.jid];
            if (query.sender) {
              where.push("(sender_jid = ? OR sender_name LIKE ?)");
              args.push(query.sender, `%${query.sender}%`);
            }
            if (query.q) {
              where.push("content LIKE ?");
              args.push(`%${query.q}%`);
            }
            if (query.view === "media") where.push("media_type != ''");
            if (query.view === "cited") where.push("id IN (SELECT message_id FROM digest_citations)");
            if (query.view === "starred") where.push("id IN (SELECT message_id FROM starred_messages)");
            const total = (
              db.query(`SELECT COUNT(*) AS c FROM messages WHERE ${where.join(" AND ")}`).get(...args) as { c: number }
            ).c;
            // Timeline order is oldest-first. Without a cursor we
            // return the most recent page (the tail of the timeline);
            // `before` pages backwards, `after` pages forwards.
            let rows: Record<string, unknown>[];
            const cursor = query.cursor ? decodeCursor(query.cursor) : null;
            if (cursor && query.direction === "after") {
              rows = db
                .query(
                  `SELECT * FROM messages WHERE ${where.join(" AND ")} AND (timestamp > ? OR (timestamp = ? AND id > ?)) ORDER BY timestamp ASC, id ASC LIMIT ?`,
                )
                .all(...args, cursor.timestamp, cursor.timestamp, cursor.id, limit) as Record<string, unknown>[];
            } else if (cursor) {
              const desc = db
                .query(
                  `SELECT * FROM messages WHERE ${where.join(" AND ")} AND (timestamp < ? OR (timestamp = ? AND id < ?)) ORDER BY timestamp DESC, id DESC LIMIT ?`,
                )
                .all(...args, cursor.timestamp, cursor.timestamp, cursor.id, limit) as Record<string, unknown>[];
              rows = desc.reverse();
            } else {
              const offset = Math.max(0, total - limit);
              rows = db
                .query(
                  `SELECT * FROM messages WHERE ${where.join(" AND ")} ORDER BY timestamp ASC, id ASC LIMIT ? OFFSET ?`,
                )
                .all(...args, limit, offset) as Record<string, unknown>[];
            }
            const first = rows[0];
            const last = rows[rows.length - 1];
            const hasAfter =
              last !== undefined &&
              (
                db
                  .query(
                    `SELECT COUNT(*) AS c FROM messages WHERE ${where.join(" AND ")} AND (timestamp > ? OR (timestamp = ? AND id > ?))`,
                  )
                  .get(...args, String(last.timestamp), String(last.timestamp), String(last.id)) as { c: number }
              ).c > 0;
            const hasBefore =
              first !== undefined &&
              (
                db
                  .query(
                    `SELECT COUNT(*) AS c FROM messages WHERE ${where.join(" AND ")} AND (timestamp < ? OR (timestamp = ? AND id < ?))`,
                  )
                  .get(...args, String(first.timestamp), String(first.timestamp), String(first.id)) as { c: number }
              ).c > 0;
            return {
              chat_jid: params.jid,
              total,
              messages: withMediaState(db, rows),
              next_cursor: hasAfter && last ? encodeCursor(String(last.timestamp), String(last.id)) : null,
              prev_cursor: hasBefore && first ? encodeCursor(String(first.timestamp), String(first.id)) : null,
            };
          })

          .get("/api/search", ({ query }) => {
            const q = (query.q ?? "").trim();
            if (!q) return { query: q, messages: [], sections: [], total: 0 };
            // FTS5: each term quoted (prevents syntax errors from user
            // input like quotes or operators); terms are ANDed.
            const terms = q
              .split(/\s+/)
              .filter(Boolean)
              .map((term) => `"${term.replace(/"/g, '""')}"`);
            const match = terms.join(" AND ");
            const filters: string[] = [];
            const args: string[] = [match];
            if (query.chat) {
              filters.push("m.chat_jid = ?");
              args.push(query.chat);
            }
            if (query.type === "media") filters.push("m.media_type != ''");
            const where = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";
            let messages: unknown[] = [];
            try {
              messages = db
                .query(
                  `SELECT m.*, snippet(messages_fts, 0, '<mark>', '</mark>', '…', 24) AS snippet,
                          bm25(messages_fts) AS rank
                   FROM messages_fts
                   JOIN messages m ON m.rowid = messages_fts.rowid
                   WHERE messages_fts MATCH ? ${where}
                   ORDER BY rank LIMIT 50`,
                )
                .all(...args);
            } catch {
              // FTS5 syntax edge cases fall back to a LIKE search.
              const like = `%${q}%`;
              messages = db
                .query(
                  `SELECT *, NULL AS snippet, 0 AS rank FROM messages
                   WHERE (content LIKE ? OR sender_name LIKE ?) ${query.chat ? "AND chat_jid = ?" : ""}
                   ORDER BY timestamp DESC LIMIT 50`,
                )
                .all(like, like, ...(query.chat ? [query.chat] : []));
            }
            const sections = db
              .query(
                `SELECT ds.*, dw.chat_jid, dw.period_start FROM digest_sections ds
                 JOIN digest_windows dw ON dw.id = ds.window_id
                 WHERE ds.body_md LIKE ? OR ds.heading LIKE ? LIMIT 20`,
              )
              .all(`%${q}%`, `%${q}%`);
            return { query: q, messages: withMediaState(db, messages as Record<string, unknown>[]), sections, total: (messages as unknown[]).length };
          })

          .get("/api/digests", () => {
            const windows = db
              .query(
                `SELECT dw.*, c.name AS chat_name,
                        (SELECT COUNT(*) FROM digest_sections ds WHERE ds.window_id = dw.id) AS section_count,
                        (SELECT COUNT(*) FROM digest_citations dc
                           JOIN digest_sections ds ON ds.id = dc.section_id
                          WHERE ds.window_id = dw.id) AS citation_count,
                        mp.provider, mp.model, mp.prompt_version, mp.generated_at
                 FROM digest_windows dw
                 LEFT JOIN chats c ON c.jid = dw.chat_jid
                 LEFT JOIN model_provenance mp ON mp.window_id = dw.id
                 ORDER BY dw.period_start DESC, dw.chat_jid`,
              )
              .all() as Record<string, unknown>[];
            // Months present in the message store, with their digest
            // state. A month with no stored window is labelled
            // explicitly as not-yet-generated — never implied built.
            const months = (db.query("SELECT chat_jid, timestamp FROM messages").all() as {
              chat_jid: string;
              timestamp: string;
            }[]).reduce<Record<string, { chat_jid: string; period: string; message_count: number }>>((acc, m) => {
              const period = jakartaMonth(m.timestamp);
              const key = `${m.chat_jid}|${period}`;
              if (!acc[key]) acc[key] = { chat_jid: m.chat_jid, period, message_count: 0 };
              acc[key]!.message_count += 1;
              return acc;
            }, {});
            const chatNames = new Map(
              (db.query("SELECT jid, name FROM chats").all() as { jid: string; name: string }[]).map((c) => [c.jid, c.name]),
            );
            const monthList = Object.values(months)
              .sort((a, b) => b.period.localeCompare(a.period))
              .map((m) => {
                const w = windows.find(
                  (win) =>
                    win.chat_jid === m.chat_jid &&
                    String(win.period_start).startsWith(m.period),
                );
                // A window row without a section is not a digest: report it
                // as not generated rather than as an empty summary.
                const hasDigest = w !== undefined && Number(w.section_count) > 0;
                // A chunked month also has per-chunk summaries, possibly
                // written by a different model than the synthesis pass.
                const chunkModels = hasDigest
                  ? (db
                      .query(
                        `SELECT model, COUNT(*) AS n FROM chunk_summaries
                         WHERE window_id = ? AND model IS NOT NULL GROUP BY model ORDER BY n DESC`,
                      )
                      .all(String(w!.id)) as { model: string; n: number }[])
                  : [];
                const headings = hasDigest
                  ? (db
                      .query("SELECT heading FROM digest_sections WHERE window_id = ? ORDER BY position")
                      .all(String(w!.id)) as { heading: string }[]).map((s) => s.heading)
                  : [];
                return {
                  ...m,
                  chat_name: chatNames.get(m.chat_jid) ?? null,
                  digest_status: hasDigest ? String(w!.status) : "not-yet-generated",
                  digest_ui_label: hasDigest
                    ? w!.status === "closed"
                      ? "Sealed"
                      : "Open"
                    : w !== undefined
                      ? "Generation failed — nothing stored"
                      : "Not yet generated",
                  window_id: hasDigest ? w!.id : null,
                  version: hasDigest ? Number(w!.version) : null,
                  sections: hasDigest ? Number(w!.section_count) : 0,
                  citations: hasDigest ? Number(w!.citation_count) : 0,
                  headings,
                  model: hasDigest ? (w!.model as string | null) : null,
                  provider: hasDigest ? (w!.provider as string | null) : null,
                  /** For a chunked month: the model(s) that wrote the chunk
                   *  summaries the stored digest was synthesised from. */
                  chunk_summaries: chunkModels.reduce((n, c) => n + c.n, 0),
                  chunk_models: chunkModels.map((c) => c.model),
                  generated_at: hasDigest ? (w!.generated_at as string | null) : null,
                  // Why a generate attempt would be refused right now —
                  // computed per month so the UI never offers a button
                  // that can only fail.
                  can_generate: digestProblem(db, m.chat_jid, m.period) === null,
                  blocked_reason: digestProblem(db, m.chat_jid, m.period),
                };
              });
            const gen = generationState(db);
            // message_id → the exhibit codes and sections that cite it, across
            // every stored window. Derived from stored rows only; a message
            // with no citation simply does not appear.
            const citationIndex: Record<string, { code: string; section: string; title: string; window_id: string; period: string }[]> = {};
            const windowCodes = new Map<string, Map<string, string>>();
            for (const w of windows) {
              const period = String(w.period_start);
              const chatJid = String(w.chat_jid);
              const key = `${chatJid}|${period}`;
              let codes = windowCodes.get(key);
              if (!codes) {
                codes = exhibitCodes(db, chatJid, period);
                windowCodes.set(key, codes);
              }
              const cites = db
                .query(
                  `SELECT dc.message_id, ds.heading, ds.position FROM digest_citations dc
                   JOIN digest_sections ds ON ds.id = dc.section_id
                   WHERE ds.window_id = ? ORDER BY ds.position`,
                )
                .all(String(w.id)) as { message_id: string; heading: string; position: number }[];
              for (const c of cites) {
                (citationIndex[c.message_id] ||= []).push({
                  code: codes.get(c.message_id) ?? "E-?",
                  section: String(c.position),
                  title: c.heading,
                  window_id: String(w.id),
                  period,
                });
              }
            }
            return {
              windows: windows.map((w) => ({
                ...w,
                ui_label: w.status === "closed" ? "Sealed" : w.status === "open" ? "Open" : String(w.status),
              })),
              months: monthList,
              citation_index: citationIndex,
              // A stored digest is derived data; this object says what the
              // server is configured to call and what answered last, never
              // that a digest exists when none does.
              generation: gen,
              generation_state: gen.problem === null ? "configured" : "not_configured",
            };
          })

          .post(
            "/api/digests/generate",
            {
              body: t.Object({
                chat_jid: t.String({ minLength: 1 }),
                period: t.String({ pattern: "^\\d{4}-(0[1-9]|1[0-2])$" }),
              }),
            },
            ({ body }) => {
              const chatJid = body.chat_jid;
              const period = body.period;
              // One run at a time in this process. A month can need several
              // model calls, each up to 3 minutes — longer than the
              // reverse-proxy read timeout — so this returns at once and
              // the UI polls /api/digests.
              const started = startDigestRun(db, config, chatJid, period);
              if (started.running && !started.started) {
                return Response.json(
                  { error: "already_running", message: "A digest run is already in progress.", ...started },
                  { status: 409 },
                );
              }
              if (!started.started) {
                return Response.json(
                  { error: "not_startable", message: started.problem ?? "This digest cannot be generated.", ...started },
                  { status: 409 },
                );
              }
              opsLog(db, "digest_requested", { chatJid, detail: JSON.stringify({ period }) });
              return { ok: true, chat_jid: chatJid, period, ...started };
            })

          .post("/api/digests/probe", async () => {
            // Smallest possible paid test: one tiny call per configured
            // model, nothing stored. Refused while generation is off so a
            // stray call cannot spend money.
            const cfg = generationConfig(db);
            if (cfg.problem) {
              return Response.json({ error: "not_configured", message: cfg.problem }, { status: 409 });
            }
            const probed = await probeModels(cfg);
            opsLog(db, "digest_probe", { detail: JSON.stringify({ candidates: probed.candidates.map((c) => ({ model: c.model, ok: c.ok })) }) });
            return probed;
          })

          .get("/api/digests/:windowId", ({ params, query }) => {
            // The stored digest body: sections in order, each citation
            // resolved to a real stored message id and exhibit code.
            const win = db
              .query(
                `SELECT dw.*, c.name AS chat_name FROM digest_windows dw
                 LEFT JOIN chats c ON c.jid = dw.chat_jid WHERE dw.id = ?`,
              )
              .get(params.windowId) as (Record<string, unknown> & { id: string; chat_jid: string }) | null;
            if (!win) return Response.json({ error: "not_found", message: "Unknown digest window." }, { status: 404 });
            const sections = sectionsFor(db, win.id);
            if (sections.length === 0) {
              return Response.json({ error: "not_generated", message: "This window has no stored sections." }, { status: 404 });
            }
            if (query.format === "md") {
              // Server-built Markdown: it can only print what the store
              // holds, and the message bodies go through the same masking
              // as every other export.
              const exported = digestMarkdownExport(db, win.id, {
                includeBodies: query.bodies === "1",
                mask: maskSecrets,
              });
              if (!exported) {
                return Response.json({ error: "not_generated", message: "This window has no stored sections." }, { status: 404 });
              }
              opsLog(db, "export_digest", {
                detail: JSON.stringify({ window: win.id, include_bodies: query.bodies === "1" }),
              });
              return new Response(exported.markdown, {
                headers: {
                  "content-type": "text/markdown; charset=utf-8",
                  "content-disposition": contentDisposition("attachment", exported.filename),
                },
              });
            }
            // Per-chunk model attribution for chunked months: which model
            // wrote each chunk summary that fed the stored digest. A
            // single-call month has no chunk rows.
            const chunks = db
              .query(
                `SELECT chunk_index, chunk_start, chunk_end, provider, model,
                        usage_prompt_tokens, usage_completion_tokens
                 FROM chunk_summaries WHERE window_id = ? ORDER BY chunk_index`,
              )
              .all(win.id);
            return { window: win, sections, provenance: provenanceFor(db, win.id), chunks };
          })

          // ---- media: stored files, served only behind this guard ----
          // There is no public media URL: every route here needs the session,
          // and the browser sends the cookie because it is a same-origin call.
          .get("/api/media", () => {
            const rows = db
              .query(
                `SELECT m.id AS message_id, m.chat_jid, c.name AS chat_name, m.media_type, m.filename,
                        m.timestamp, m.sender_name, md.fetch_state, md.bytes, md.mime, md.error
                 FROM messages m
                 LEFT JOIN media md ON md.message_id = m.id
                 LEFT JOIN chats c ON c.jid = m.chat_jid
                 WHERE m.media_type != ''
                 ORDER BY m.timestamp DESC`,
              )
              .all() as Record<string, unknown>[];
            const counts = { downloaded: 0, expired: 0, failed: 0, pending: 0 };
            for (const r of rows) {
              const state = r.fetch_state as string | null;
              if (state === "downloaded") counts.downloaded += 1;
              else if (state === "expired") counts.expired += 1;
              else if (state === "failed") counts.failed += 1;
              else counts.pending += 1;
            }
            return {
              items: rows.map((r) => ({
                message_id: r.message_id,
                chat_jid: r.chat_jid,
                chat_name: r.chat_name,
                media_type: r.media_type,
                filename: r.filename,
                timestamp: r.timestamp,
                sender_name: r.sender_name,
                fetch_state: (r.fetch_state as string | null) ?? "missing",
                bytes: (r.bytes as number | null) || 0,
                mime: r.mime,
                error: r.error,
                voice_note: isVoiceNote(String(r.media_type)),
                can_open: r.fetch_state === "downloaded",
                file_url: r.fetch_state === "downloaded" ? `/api/media/${encodeURIComponent(String(r.message_id))}/file` : null,
              })),
              counts,
              // Files a sync or "fetch all" will still try: never attempted
              // or failed. Expired files wait for a manual retry.
              to_fetch: countPendingMedia(db),
              storage_enabled: mediaStorageEnabled(db),
              // True while a background bulk fetch is running in this process.
              fetch_running: mediaFetchRunning(),
            };
          })

          .get("/api/media/:id/file", ({ params, query }) => {
            const file = readMediaFile(db, config, params.id);
            if (!file) {
              return Response.json(
                { error: "not_found", message: "No stored file for this message." },
                { status: 404 },
              );
            }
            return new Response(file.bytes, {
              headers: {
                "content-type": file.mime,
                "content-disposition": contentDisposition(query.download === "1" ? "attachment" : "inline", file.filename),
                "content-length": String(file.bytes.byteLength),
                // Private reader data: no shared caches, no sniffing.
                "cache-control": "private, max-age=300",
                "x-content-type-options": "nosniff",
              },
            });
          })

          .post("/api/media/fetch", () => {
            // Start the bulk fetch in the background and return at once.
            // One source-expired file makes the gateway wait a fixed ~30 s,
            // so a synchronous bulk fetch could outlive the proxy read
            // timeout. The browser follows progress through GET /api/media.
            if (!mediaStorageEnabled(db)) {
              return Response.json(
                {
                  error: "media_storage_disabled",
                  message: "Media storage is off (Settings → Privacy → Store media bodies). Turn it on to fetch files.",
                },
                { status: 409 },
              );
            }
            const started = startMediaFetch(db, config, gowa);
            opsLog(db, "media_fetch_requested", { detail: JSON.stringify(started) });
            return { ok: true, ...started, fetch_running: mediaFetchRunning() };
          })

          .post("/api/media/:id/fetch", async ({ params }) => {
            // One file, synchronously: bounded to fit inside the reverse-proxy
            // read timeout even when the gateway needs its ~30 s to answer.
            const result = await fetchOneMedia(db, config, gowa, params.id);
            if (result.state === "not_found") {
              return Response.json({ error: "not_found", message: "Unknown media message." }, { status: 404 });
            }
            if (result.state === "skipped") {
              const row = mediaRowFor(db, params.id);
              const voiceNote = row ? isVoiceNote(row.media_type) : false;
              return Response.json(
                {
                  error: "media_fetch_skipped",
                  // A reason from the fetch itself (an imported file, see
                  // media.ts) is more precise than the general cases here.
                  message:
                    result.error ??
                    (voiceNote
                      ? "Voice notes are listed only in v1 — no file is fetched and nothing is transcribed."
                      : "Media storage is off (Settings → Privacy → Store media bodies). Turn it on to fetch files."),
                  state: result.state,
                },
                { status: 409 },
              );
            }
            return { ok: result.state === "downloaded", ...result, fetch_running: mediaFetchRunning() };
          })

          // ---- chat-export importer (the main-number-safe path) ----
          // The MAIN number never goes near GOWA. For its chats the
          // operator uploads the phone's "Export chat (.txt)" plus the
          // media folder here; rows land in the same single store. Text
          // and media travel in one multipart body so a run is atomic.
          // Elysia parses a multipart body itself and exposes it as
          // `ctx.body` (a plain object; a file field is a File). Reading
          // `request.formData()` here throws — the request stream has
          // already been consumed by that parser.
          .post(IMPORT_CHAT_PATH, async ({ body }) => {
            const fields = (body ?? {}) as Record<string, unknown>;
            /** One field or an array of them (repeated `media` entries). */
            const all = (name: string): unknown[] => {
              const v = fields[name];
              if (v === undefined || v === null) return [];
              return Array.isArray(v) ? v : [v];
            };
            const first = (name: string): unknown => all(name)[0];
            const file = first("file");
            if (!(file instanceof File)) {
              return Response.json(
                { error: "bad_upload", message: "Send a multipart form with `file` (the .txt export) and optional media files." },
                { status: 400 },
              );
            }
            const chatName = String(first("chat_name") ?? "");
            const period = String(first("period") ?? "").trim();
            const selfName = String(first("self_name") ?? "");
            const dateOrderRaw = String(first("date_order") ?? "auto");
            if (dateOrderRaw !== "auto" && dateOrderRaw !== "dmy" && dateOrderRaw !== "mdy") {
              return Response.json(
                { error: "bad_upload", message: "`date_order` must be auto, dmy or mdy." },
                { status: 400 },
              );
            }
            const mediaEntries = all("media").filter((entry): entry is File => entry instanceof File);
            // The size rules, on the parts' declared sizes, before the
            // handler copies a part out of the already-parsed body. They
            // cannot run ahead of the framework's multipart parse (see
            // uploadProblem): Bun's own request limit is what bounds that.
            const problem = uploadProblem(
              file.size,
              mediaEntries.map((entry) => ({ filename: entry.name, size: entry.size })),
            );
            if (problem) return Response.json({ error: "import_refused", message: problem }, { status: 400 });

            const mediaFiles: { filename: string; bytes: Uint8Array }[] = [];
            for (const entry of mediaEntries) {
              mediaFiles.push({ filename: entry.name, bytes: new Uint8Array(await entry.arrayBuffer()) });
            }
            try {
              const report = importChatExport(db, config, {
                chatName,
                period: period === "" ? undefined : period,
                dateOrder: dateOrderRaw,
                text: await file.text(),
                media: mediaFiles,
                selfName,
              });
              return { ok: true, ...report };
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              return Response.json({ error: "import_refused", message }, { status: 400 });
            }
          })

          .get("/api/import/runs", () => {
            // The report list: counts, reasons and line numbers — no
            // message text. Parked lines and unmatched media travel with
            // their run, and only for the runs listed.
            const runs = db
              .query(
                `SELECT r.id, r.period, r.status, r.parsed_messages, r.imported, r.duplicates, r.system_lines,
                        r.parked_lines, r.media_matched, r.media_unmatched, r.notes, r.created_at, r.finished_at,
                        c.name AS chat_name
                 FROM import_runs r LEFT JOIN chats c ON c.jid = r.chat_jid
                 ORDER BY r.rowid DESC LIMIT 20`,
              )
              .all() as Record<string, unknown>[];
            const items = runs.length
              ? (db
                  .query(
                    `SELECT run_id, kind, line, detail FROM import_run_items
                     WHERE run_id IN (${runs.map(() => "?").join(",")}) ORDER BY kind, line`,
                  )
                  .all(...runs.map((r) => String(r.id))) as { run_id: string; kind: string; line: number | null; detail: string }[])
              : [];
            const byRun = new Map<string, typeof items>();
            for (const it of items) {
              if (!byRun.has(it.run_id)) byRun.set(it.run_id, []);
              byRun.get(it.run_id)!.push(it);
            }
            // A chat name is stored already masked; no JID is exposed.
            return { runs: runs.map((r) => ({ ...r, items: byRun.get(String(r.id)) ?? [] })) };
          })

          .get("/api/media/:id", ({ params }) => {
            const row = mediaRowFor(db, params.id);
            if (!row) return Response.json({ error: "not_found", message: "Unknown media message." }, { status: 404 });
            const mime = (row as unknown as { mime: string | null }).mime;
            return {
              message_id: row.message_id,
              media_type: row.media_type,
              filename: row.filename,
              file_length: row.file_length,
              fetch_state: row.fetch_state ?? "missing",
              error: row.error,
              mime,
              voice_note: isVoiceNote(row.media_type),
              can_open: row.fetch_state === "downloaded",
              file_url: row.fetch_state === "downloaded" ? `/api/media/${encodeURIComponent(row.message_id)}/file` : null,
            };
          })

          .get("/api/jobs", () => {
            const jobs = db
              .query("SELECT * FROM digest_jobs ORDER BY created_at DESC, started_at DESC LIMIT 100")
              .all();
            const sync = db.query("SELECT * FROM sync_state ORDER BY chat_jid").all();
            const leases = db.query("SELECT * FROM worker_leases").all();
            const recentOps = db
              .query("SELECT * FROM ops_log ORDER BY at DESC LIMIT 50")
              .all();
            return { jobs, sync_state: sync, leases, recent_ops: recentOps };
          })

          .post("/api/sync/run", async () => {
            // Messages are fetched synchronously; media files continue in a
            // background run (see media.ts) so this response stays inside
            // the reverse-proxy read timeout.
            const result = await runSync(db, config, undefined, { media: "background" });
            if (!result.ok && (result.error === "source_unavailable" || result.error === "source_disconnected")) {
              return Response.json(
                {
                  error: "source_unavailable",
                  message:
                    "GOWA is unreachable or the WhatsApp session is disconnected. No messages were fetched; the job is paused at its last checkpoint. Reconnect GOWA (manual QR re-scan on the gateway, outside this app) and run sync again.",
                  ...result,
                },
                { status: 503 },
              );
            }
            return result;
          })

          .post(
            "/api/backup",
            { body: t.Optional(t.Object({ reason: t.Optional(t.String()) })) },
            ({ body }) => {
              // rc.7 types `t.Optional(t.Object(...))` as {} — the value is
              // validated at runtime (absent body or {reason?: string}).
              const reason = (body as { reason?: unknown } | undefined)?.reason;
              const result = runBackup(db, config, typeof reason === "string" && reason ? reason : "manual");
              return {
                ok: true,
                ...result,
                note: "This response describes the database copy. Media files are not inside the .db: the same run copies them next to the .db in the server backup directory (mediaPath), which a browser download of the .db does not include.",
              };
            })

          // ---- settings: single store (migration 0007) ----------------
          // Workspace settings live only in history.db (app_settings).
          // The frontend's old localStorage copy is retired.
          // Settings with the digest fields reporting the value generation
          // would really use (an env var or the default when the field is
          // unstored), so the screen never shows a model that differs from
          // the one the next run calls.
          .get("/api/settings", () => {
            const cfg = generationConfig(db);
            return { settings: effectiveSettings(getSettings(db), cfg) };
          })

          .put(
            "/api/settings",
            { body: t.Optional(t.Record(t.String(), t.Any())) },
            ({ body }) => {
              const { settings, ignored, rejected } = putSettings(db, (body ?? {}) as Record<string, unknown>);
              // `ignored`: unknown keys or wrong type. `rejected`: a known
              // key whose value policy refuses — reported with its reason
              // so the screen can say why instead of silently reverting.
              opsLog(db, "settings_updated", { detail: JSON.stringify({ ignored, rejected: rejected.map((r) => r.key) }) });
              const cfg = generationConfig(db);
              return { settings: effectiveSettings(settings, cfg), ignored, rejected };
            })

          // ---- exports: server-side, masked, from history.db only -----
          .get("/api/export/chat/:jid", ({ params, query }) => {
            const chat = db.query("SELECT jid, name FROM chats WHERE jid = ?").get(params.jid) as {
              jid: string;
              name: string;
            } | null;
            if (!chat) return Response.json({ error: "not_found", message: "Unknown chat." }, { status: 404 });
            const format = query.format === "md" ? "md" : "json";
            const messages = fetchChatMessages(db, params.jid);
            // A direct chat's display name can be the raw phone number:
            // mask it everywhere it would be printed — scope, title, filename.
            const chatName = maskChatName(chat.name);
            const scope = {
              type: "chat" as const,
              chat_jid_hash: sha256Hex(chat.jid),
              chat_name: chatName.value,
              chat_name_masked: chatName.masked,
            };
            const downloadName = `chat-${encodeURIComponent(chatName.value.replace(/\s+/g, "-"))}`;
            opsLog(db, "export_chat", {
              chatJid: chat.jid,
              detail: JSON.stringify({ format, message_count: messages.length, chat_name_masked: chatName.masked }),
            });
            if (format === "md") {
              return new Response(buildMarkdownExport(scope, messages), {
                headers: {
                  "content-type": "text/markdown; charset=utf-8",
                  "content-disposition": `attachment; filename="${downloadName}.md"`,
                },
              });
            }
            return Response.json(buildJsonExport(scope, messages), {
              headers: { "content-disposition": `attachment; filename="${downloadName}.json"` },
            });
          })

          .get("/api/export/month/:yyyymm", ({ params, query }) => {
            const month = parseMonthParam(params.yyyymm);
            if (!month) {
              return Response.json(
                { error: "validation_error", message: "Month must be yyyymm, e.g. 202611 for November 2026." },
                { status: 400 },
              );
            }
            const format = query.format === "md" ? "md" : "json";
            const messages = fetchMonthMessages(db, month);
            const scope = { type: "month" as const, month };
            opsLog(db, "export_month", { detail: JSON.stringify({ format, month, message_count: messages.length }) });
            if (format === "md") {
              return new Response(buildMarkdownExport(scope, messages), {
                headers: {
                  "content-type": "text/markdown; charset=utf-8",
                  "content-disposition": `attachment; filename="month-${month}.md"`,
                },
              });
            }
            return Response.json(buildJsonExport(scope, messages), {
              headers: { "content-disposition": `attachment; filename="month-${month}.json"` },
            });
          })

          .get("/api/export/backup", async () => {
            // Fresh VACUUM INTO copy — never the live file, never a raw
            // WAL copy. The copy is also kept in BACKUP_DIR as a dated
            // backup (same runBackup as POST /api/backup).
            const result = runBackup(db, config, "manual-download");
            const bytes = await Bun.file(result.path).arrayBuffer();
            opsLog(db, "export_backup_downloaded", { detail: JSON.stringify({ file: result.filename }) });
            return new Response(bytes, {
              headers: {
                "content-type": "application/octet-stream",
                "content-disposition": `attachment; filename="${result.filename}"`,
                "content-length": String(bytes.byteLength),
              },
            });
          })

          .get("/api/schema", () => {
            const tables = (
              db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
                name: string;
              }[]
            ).map((tRow) => {
              const columns = db.query(`PRAGMA table_info(${tRow.name})`).all() as {
                name: string;
                type: string;
                pk: number;
              }[];
              let rows = 0;
              try {
                rows = (db.query(`SELECT COUNT(*) AS c FROM "${tRow.name}"`).get() as { c: number }).c;
              } catch {
                rows = -1; // virtual table (FTS5) — count via the content table instead
              }
              return {
                name: tRow.name,
                columns: columns.map((c) => ({ name: c.name, type: c.type, pk: c.pk === 1 })),
                rows,
              };
            });
            return { schema_version: schemaVersion(db), tables };
          })

          .post(
            "/api/messages/:id/star",
            { body: t.Object({ starred: t.Boolean() }) },
            ({ params, body }) => {
              const exists = db.query("SELECT id FROM messages WHERE id = ?").get(params.id);
              if (!exists) return Response.json({ error: "not_found", message: "Unknown message." }, { status: 404 });
              if (body.starred) {
                db.query("INSERT OR IGNORE INTO starred_messages (message_id, starred_at) VALUES (?, ?)").run(
                  params.id,
                  nowIso(),
                );
              } else {
                db.query("DELETE FROM starred_messages WHERE message_id = ?").run(params.id);
              }
              return { ok: true, message_id: params.id, starred: body.starred };
            }),
    )

    // ---- static frontend (prod) -------------------------------------------
    .get("/*", ({ params }) => {
      const rel = (params["*"] ?? "").replace(/^\/+/, "");
      if (rel === "api" || rel.startsWith("api/")) {
        return Response.json({ error: "not_found", message: "Unknown API route." }, { status: 404 });
      }
      if (!existsSync(config.frontendDir) || !existsSync(join(config.frontendDir, "index.html"))) {
        return new Response(
          "WhatsApp Digest backend is running, but the frontend has not been built yet.\n" +
            "Run `npm run build` in the repo root, then restart this server.\n" +
            "API is available under /api/* (login required except /api/health).\n",
          { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } },
        );
      }
      // Serve a real file from dist/; SPA fallback to index.html.
      const candidate = join(config.frontendDir, rel);
      const safe = candidate.startsWith(config.frontendDir) ? candidate : join(config.frontendDir, "index.html");
      if (rel !== "" && existsSync(safe) && statSync(safe).isFile()) {
        return new Response(Bun.file(safe));
      }
      return new Response(Bun.file(join(config.frontendDir, "index.html")));
    });

  return app;
}
