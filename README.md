# WhatsApp Digest

A read-only WhatsApp conversation ledger with traceable monthly digests.

This repository holds the **frontend UI** (Vite + React + TypeScript,
Tailwind) and the **production backend** (Bun + Elysia, SQLite) under `server/`.
The UI reads messages, chats, participants, jobs, schema, and settings
from the backend API (`/api/*`) and its SQLite store, `history.db`.
Archive-specific message excerpts and identifiers have been removed from
the current frontend. Digest generation is not configured, and the current
tree contains no real WhatsApp history database. Git history was rewritten
on 2026-12-05 to drop earlier commits that carried message bodies, JIDs, and
participant names; the repository now starts from a single sanitized commit.

## Single store — the rule

**On ther12k, `/home/opc/wac/server/data/history.db` is the only store**
for messages, media metadata, digests, jobs, and settings. There is no
second live copy anywhere:

- **Settings** live in the `app_settings` table (migration `0007`),
  read/written only through `GET`/`PUT /api/settings`. The old browser
  `localStorage` settings copy is retired. (Theme + accent stay
  device-local in `localStorage`: a pre-login display preference, not
  workspace data or policy.)
- **Media files** stay on disk (`server/data/media/`), never inside the
  `.db`; the `media` table holds their state (`fetch_state`, `bytes`,
  `mime`, `local_path`, `error`). They are served only behind the session.
- **Dev copies are dev-only:** if using a copy of a history store for local
  development, never open or modify the live file in place. Tests use an
  isolated temporary database with synthetic data.
- **Exports** are built server-side from `history.db` (see "Export" below).
  Some passcodes and tokens in message text are masked as `[REDACTED]`;
  review exports before sharing because masking is not exhaustive.

The production runbook is [`docs/RUNBOOK.md`](docs/RUNBOOK.md).
[CI](.github/workflows/ci.yml) checks the frontend and backend on pushes
and pull requests to `main`.

## Screens

- **Overview** — archive health, stat cards, recent digests, logbook
- **Chats** — WhatsApp-style reader (All / Media / Cited / Starred, sender filter,
  in-chat search, jump-to-date, chat info, media lightbox, export)
- **Digests** — monthly readers and authenticated exports; generation is not
  configured
- **Search** — archive search with highlighting and exhibit drawer
- **Sync & Jobs** — worker lease, reconciliation, Pause / Resume / Retry, job detail
- **Data model** — schema register (20 tables in 3 layers)
- **Settings & Policy** — General / Appearance / Digest policy / Privacy / Connection / Export & backup / Account; settings are stored in `history.db`, exports and the backup download live here
- **Login gate** — server-side password setup and session authentication.

Also: sidebar + topbar, ⌘K command palette, Light / Dark / System ×
Lime / Ocean / Violet themes.

## Stack

- Frontend: Vite 7 + React 19 + TypeScript + Tailwind 4 + lucide-react
- Backend: Bun 1.4 + Elysia 2.0.0-rc.7 (release candidate, pinned exactly) + SQLite (`bun:sqlite`, Turso-ready)
  — see "Backend" below. (The design doc says "Elysia 2"; no Elysia 2.x
  exists on npm yet — latest is 1.4.x, which is what is pinned.)
- WhatsApp source: GOWA (go-whatsapp-web-multidevice), read-only — status,
  chat list, chat messages, group info, group participants, media download
- Deployment target: ther12k, subdomain `wac.rizeva.my.id`

## Run locally

Use Node.js 22.12 or later (CI uses Node 22) and Bun 1.4 or later.

```bash
npm install
npm run dev     # Vite dev server
npm run build   # production build (single-file output)
npm run preview
```

The frontend calls `/api/*` on the same origin. For a local run, build the
frontend and open `http://127.0.0.1:3002` through the backend; the Vite dev
server does not proxy API requests. Keep local configuration in `server/.env`
when starting Bun from `server/`.

## Backend

`server/` contains the Bun + Elysia + SQLite (`bun:sqlite`) backend.
It serves the API under `/api/*` and the built frontend statically from
`dist/` when present (otherwise pages answer 503 telling you to run
`npm run build` first).

### Run it

```bash
cd server
bun install

# Optional: place a COPY of an existing history store at server/data/history.db.
# Never open or modify the live file in place. If absent, startup creates an empty DB.

cp ../.env.example .env      # fill in APP_SESSION_SECRET (required in prod)
bun run src/index.ts          # API on http://127.0.0.1:3002
```

On first start the server applies numbered migrations (`server/src/migrations/`,
0001 core adopted as-is → 0007 settings) and takes a dated backup before migrating
a non-empty database. A live store that drifted from `schema.sql` gets its
missing core columns added (currently `chats.earliest_message_time`,
`chats.backfill_done`) — additive only, logged, never a rewrite. It also
takes a startup backup if none exists for today yet (see "Backup").

### Auth (real, server-side)

- `POST /api/auth/setup` — first run only; sets the admin password.
  **The first admin password is set by the operator on first run; there
  is no default password anywhere.** Returns 409 once set.
- `POST /api/auth/login` — session cookie (`wd_session`, httpOnly,
  SameSite=Lax, HMAC-signed with `APP_SESSION_SECRET`). Sessions are
  stored server-side in SQLite; the cookie is only a signed token.
  Login is rate-limited: 5 failed attempts per 15 minutes per IP, then
  429. A successful login clears that IP's failures.
- `POST /api/auth/logout` — deletes the server-side session, clears the cookie.
- `POST /api/auth/change-password` — requires a session; verifies the
  current password and invalidates all other sessions.
- `APP_SESSION_SECRET` unset + `NODE_ENV=production` → the server
  refuses to start. In development, an ephemeral secret is generated and
  sessions are invalidated on restart.

### API

All routes except `/api/health` and `/api/auth/*` require a session.

| Route | Purpose |
|---|---|
| `GET /api/health` | Status, schema version, DB counts, GOWA reachability |
| `GET /api/auth/status` | `setup_required`, `authenticated` |
| `GET /api/chats` | Chat list with coverage + inclusion state |
| `GET /api/chats/:jid` | Chat detail, participants, months |
| `GET /api/chats/:jid/messages?limit=&cursor=&direction=&sender=&q=&view=` | Timeline, cursor-paginated; `view` = `all` \| `media` \| `cited` \| `starred` |
| `GET /api/search?q=&type=&chat=` | FTS5 search across messages (+ digest sections) |
| `GET /api/digests` | Stored digest windows + what generation would call, and why it cannot (`generation`) |
| `POST /api/digests/generate` | Start a digest run for one chat+month (background; poll `/api/digests`) |
| `POST /api/digests/probe` | One tiny call per configured model — measures which answer, stores nothing |
| `GET /api/digests/:windowId` | Stored sections + citations + provenance; `?format=md` exports masked Markdown |
| `POST /api/import/chat` | Upload a phone chat export (`.txt`) + media files (multipart: `file`, `chat_name`, optional `self_name`, `date_order`, `period`). Same store, same masking. An import is its own chat — nothing is merged across sources |
| `GET /api/import/runs` | Import reports: imported / duplicates / parked lines (line + reason, never text) / media matched and unmatched |
| `GET /api/jobs` | Real `digest_jobs` + `sync_state` + leases + recent `ops_log` |
| `POST /api/sync/run` | Manual incremental sync (see below) |
| `POST /api/backup` | Dated database backup (see below) |
| `GET /api/settings` | Workspace settings from `history.db` (`app_settings`) |
| `PUT /api/settings` | Store a partial settings update (known keys, right types only; unknown/invalid keys reported as `ignored`) |
| `GET /api/export/chat/:jid?format=json\|md` | Export one chat's messages (JSON or Markdown, masked — see "Export" below) |
| `GET /api/export/month/:yyyymm?format=json\|md` | Export one Jakarta-calendar month's messages, e.g. `202611` (Nov 2026), `202612` (Dec 2026) |
| `GET /api/export/backup` | Download a fresh `VACUUM INTO` copy of `history.db` with a dated filename (never the live file) |
| `GET /api/schema` | Schema register (tables, columns, row counts) |
| `POST /api/messages/:id/star` | Star / unstar a message (reader state, never a WhatsApp write) |

### Sync (real)

`POST /api/sync/run` (authed) or the CLI `bun run src/sync-cli.ts`
runs one incremental sync: connection-status check first, then per chat
`GET /chat/:jid/messages` → `INSERT OR IGNORE` (dedupe by message id),
`sync_state` checkpoints, group participants refresh, inventory snapshot.
A scheduler hook for the proposed every-3h run is the CLI itself — no cron
is created here; run `bun run src/sync-cli.ts` from your scheduler when
approved (exit 0 = ok, 1 = GOWA unavailable/disconnected, 2 = other failure).

- If GOWA is unreachable or logged out, nothing is marked synced: the job
  moves to `paused` with `source_disconnected`, the endpoint answers
  503 `source_unavailable`, and no messages are invented. Reconnect is
  manual QR re-scan on the gateway outside this app; the next run resumes from
  the stored checkpoint. A month is never auto-closed by sync.
- Backfill of older history (`POST /chat/:jid/history`) is **not** used:
  it is outside the read allowlist (six reads — see "Stack"), so sync
  pulls only what `GET /chat/:jid/messages` returns. Older history already in
  the store stays untouched.

### Backup

`POST /api/backup` (authed) or `bun run src/backup-cli.ts [reason]`
takes a dated copy via `VACUUM INTO` (a consistent copy, not a raw WAL
file copy) into `server/backups/`, named
`digest-YYYY-MM-DD-HHMMSS-<reason>.db`. Media files are not inside the
`.db`, and for a file WhatsApp no longer serves they are the only copy
that will ever exist — so the same run copies the media tree next to the
database as `digest-…-media/` (returned as `mediaPath`, recorded in
`ops_log`). Restore both together: the `.db` alone cannot recover a media
file. `GET /api/export/backup` still downloads only the `.db`; the media
copy stays in `BACKUP_DIR` on the server.
Backups are also taken automatically before migrations on a non-empty
database and (by design) before closing a month. The server also takes a
backup on start if none exists for today yet (`daily-startup` reason) —
no cron is created for this; a daily scheduled backup still needs
operator approval (see runbook §4). Retention and off-host
copies are still open decisions (design §7 #9).

### Export (server-side, authenticated, masked)

`GET /api/export/chat/:jid` and `GET /api/export/month/:yyyymm`
(`?format=json|md`, default JSON) export stored messages from
`history.db`; `GET /api/export/backup` downloads a fresh `VACUUM INTO`
copy of the database with a dated filename. The UI exposes these in
Settings → Export & backup (chat/month picker, format, download button,
backup download) and in Digests (one-click month export). All three
endpoints require a session (401 otherwise).

**Masking rule** (in `server/src/export.ts`, applied to every message
body in every JSON/Markdown export):
1. Labelled secrets — `passcode: …`, `pwd=…`, `password: …`,
   `token: …`, `api-key=…`, `secret: …` (case-insensitive) — label kept,
   value replaced with `[REDACTED]`.
2. Join-URL parameters — `?pwd=…`, `&pwd=…`, `?p=…` (Teams),
   `signature=…` in any URL — value replaced with `[REDACTED]`.
3. `Meeting ID:` lines are **not** masked (an ID alone joins nothing
   without the passcode, which rules 1–2 remove).

**Export limitations:** chat and month exports read message and chat data,
not `auth_settings`, `sessions`, `login_attempts`, or environment variables.
The masking rules above are not guaranteed to catch every credential or
sensitive detail in message content. Sender and chat JIDs are replaced with
SHA-256 hashes; these are pseudonyms, not anonymization. A `sender_name`
or chat name that is itself a bare phone number is hashed too and flagged
(`sender_name_masked` / `chat_name_masked`). Review exports before
sharing. The database backup download is a complete database copy,
including message and authentication data, and must be protected accordingly.

### Tests

```bash
cd server
bun test
```

The smoke suite starts the server with a temporary database containing
synthetic data and points GOWA at an unreachable local port. It exercises
authentication, search, sync failure, settings, exports, and backup.

## Fonts note

The frontend loads IBM Plex Sans, IBM Plex Mono, and Source Serif 4 from
the `@fontsource/*` packages installed by `npm ci`. Vite bundles the
Latin-subset font files into the single-file build; no font binaries need
to be committed.

## Secrets — read this

**This repo is public. Never commit a secret.**

- No `.env`, real API keys, passwords, tokens, SSH keys, `history.db`,
  or real WhatsApp message data.
- `.env.example` contains placeholders only.
- Real credentials live in **GitHub repository secrets** (Settings →
  Secrets and variables → Actions), never in the repo, and are injected
  into GitHub Actions / deployment environments only.
- Secret names to set when the backend / deployment needs them (values
  intentionally not listed here — set them in GitHub, never in a file):
  - `GOWA_BASE_URL` — GOWA gateway URL (not a secret value, set as a variable)
  - `GOWA_API_KEY` — GOWA API key, if/when the gateway requires one
  - `DIGEST_API_KEY` — API key for the configured digest endpoint. The
    model ids and base URL are ordinary configuration (env or Settings),
    not secrets.
  - `APP_SESSION_SECRET` — session secret for real server-side login
    (required before any public deployment with real auth)

## Test layers (adopted from the StandBoard review)

Three layers, so a paid or networked check can never fail CI for the wrong
reason:

1. **Unit + API contract tests — default, no network.** `cd server && bun
   test` runs everything against a temp SQLite file and a **stub**
   OpenAI-compatible endpoint (`server/test/digest-models.test.ts`). No real
   key, no external call. This is what CI runs.
2. **Browser smoke tests — loopback, synthetic data.**
   `npx playwright test --config playwright.config.ts` (12 tests across two
   specs) starts the real backend on a random loopback port with a temp DB
   and the fictional fixtures, then drives the built bundle in Chromium:
   the first-run setup form (own spec, own backend — `setup.spec.ts`), then
   sign-in, wrong password, dashboard, chat reader, media filter, search,
   digests empty state, settings, saving an unrelated setting without
   pinning the digest fields, 401 media URLs, logout. Every test also passes
   alone (`-g <name>`), and each backend removes its temp directory. CI runs
   this too; it needs no key and touches no real archive.
3. **Live QA smoke — opt-in only.** `DIGEST_LIVE_TEST=1 DIGEST_API_KEY=…
   bun test test/live-digest.test.ts` calls the real 9Router endpoint and
   measures which models answer, latency and token cost. It is skipped unless
   `DIGEST_LIVE_TEST=1`; CI never sets that flag, so a quota reset can never
   redden a build. It writes only to a temp database.

Model names are configuration, not code: `DIGEST_ORCHESTRATOR_MODEL`,
`DIGEST_SUBAGENT_MODEL`, `DIGEST_FALLBACK_MODELS`, `DIGEST_MODEL_PROVIDER`
and `DIGEST_API_BASE_URL` (defaults in `.env.example`). Resolution order
is **app setting → environment → built-in default**: what is saved in
Settings → Digest policy always wins, a `DIGEST_*` env var applies only
while the matching field is empty, and `/api/digests` reports which source
won per field (`generation.sources`). `GET /api/settings` reports the
effective digest values (not the built-in defaults standing in for an
unstored field), and a save sends only the keys that changed — so saving an
unrelated setting can never pin a default over an env var. A refused value
comes back under `rejected` with a reason the screen shows. The base URL is
restricted to allowlisted https hosts (`DIGEST_ALLOWED_API_HOSTS` is the
complete list — it replaces, does not add to, the default
`9router.halotec.my.id`; plain http to loopback only) because the key and
the month's message text are sent there, and a redirect from the endpoint is
refused rather than followed. Every digest records the model
that answered: `model_provenance` for the stored text, per-chunk
attribution on `chunk_summaries`, and the full attempt log (including
fallbacks) on `digest_jobs.attempts`.

## Framework version (Elysia 2 RC)

The backend runs `elysia@2.0.0-rc.7` — a **release candidate**, pinned to an
exact version (no `^`), published 2026-12-04. `latest` on npm is still the
1.4.32 stable line. Recorded here so nobody assumes production is on a
stable framework.

What the upgrade changed in this codebase:

- Route registration is `(path, hook, handler)`. The 1.x
  `(path, handler, hook)` order now **throws at startup**; rc.7's TypeScript
  types still accept it, so a half-migrated route would only fail on the
  first request. `server/test/elysia2.test.ts` asserts both orders.
- `.onError` no longer receives a `code` string; errors dispatch by class
  (`.onError(ValidationError, fn)`, `.onError(NotFound, fn)`).
- Elysia 2's own defaults are 422 + `application/problem+json` for a
  validation failure and problem+json for 404. This app keeps its existing
  contract (400 `{error:"validation_error"}`, 404 `{error:"not_found"}`) via
  the class handlers in `server/src/app.ts`.
- Two more of the framework's own errors are the client's doing and are
  answered as such instead of falling into the generic handler (which
  answers 500 and logs): a body that cannot be parsed is
  400 `{error:"bad_request"}` (`ParseError`), and a `Content-Type` that
  does not fit a typed body is 415 `{error:"unsupported_media_type"}`.
  `ElysiaStatus` is not an `Error` subclass, so the typed
  `.onError(Class, fn)` overloads reject it; the generic handler checks for
  it with `instanceof`.
- Everything else the app uses is unchanged: cookies (`cookie[...].set/remove`
  with HttpOnly/SameSite/Secure), `.guard({beforeHandle})` short-circuiting,
  typed `t.Object`/`t.Record`/`t.Optional`, wildcard `*` params, `listen()`
  and `server.requestIP`.
- Elysia 2 declares `typebox`, `exact-mirror`, `openapi-types` and
  `typescript` as peer dependencies; they are installed explicitly so
  `bun install --frozen-lockfile` in CI resolves them.

Rollback, if the RC misbehaves: revert commit `e362a1f` ("Upgrade backend
to Elysia 2.0.0-rc.7", merged via `2ca6a3a` — it is the only commit that
touches `server/package.json`'s elysia line), then `cd server &&
bun install --frozen-lockfile`, `npm run build`, and redeploy the bundle.
That restores the 1.4.32 tree.

**Rehearsed on 2026-12-06** in an isolated worktree: `git revert --no-commit
e362a1f` conflicts only in `README.md` and `docs/PROD_STATUS.md` (this
section); the server files revert cleanly, `bun install --frozen-lockfile`
installs 1.4.32, and `cd server && bun test` gives 90 pass / 0 fail / 2 skip
on 1.4.32. Typecheck, fresh-DB start, the browser suite, and the deploy step
itself were not part of the rehearsal.

## Status

**Deployment status recorded on 2026-12-05:** backend v0.1.0 on ther12k
(`wac.service`, port 3002, schema v11), verified live by `curl` and a real
login. Single store: `history.db` holds messages, media metadata, digests,
jobs, and settings, with media files on disk next to it under
`server/data/media/` (never inside the `.db`). Server-side masked exports
(chat/month JSON+Markdown, backup download) live in Settings and Digests.
Daily backup currently = backup-on-server-start if none today + manual
backup/download; a daily cron still needs operator approval.**

- Frontend UI, production runbook ([`docs/RUNBOOK.md`](docs/RUNBOOK.md)),
  and [CI](.github/workflows/ci.yml): typecheck, frontend build, and backend
  tests; lint and extra smoke tests run when configured.
- The Bun + Elysia backend (`server/`) provides server-side login,
  read-only GOWA sync with checkpoints, FTS5 search, stored-digest reads,
  jobs, VACUUM INTO backups, settings, masked exports, and authenticated
  media delivery (`/api/media`, `/api/media/:id/file`). Still to come: the
  approved every-3h scheduler (CLI hook exists, no cron created) and the
  approved daily backup cron (startup backup + manual download exist; no
  cron created).
- **Media files** are pulled from GOWA by sync (and by
  `POST /api/media/fetch`) into `<DB dir>/media/<chat sha256>/`, recorded
  in the `media` table with `fetch_state`, and served only behind the
  session at `GET /api/media/:id/file` (`?download=1` for attachment).
  Bulk fetching runs in the background and the UI polls `/api/media`:
  one source-expired file costs the gateway a fixed ~30 s, which would
  otherwise outlive the reverse proxy's 60 s read timeout. A file WhatsApp
  no longer lets GOWA re-upload (410/403) is recorded as `expired` and
  skipped by bulk runs; a single-file fetch can retry it. Turning
  Settings → Privacy → "Store media bodies" off blocks new downloads.
  Voice notes are listed only — no transcription in v1.
- **Chat-export import** is the path for a number that must never touch
  GOWA (the main number): upload the phone's "Export chat → Without media"
  `.txt` plus its media files at Settings → Chat import. Rows land in the
  same `history.db` with `source = 'import'`, and bare-phone names are
  hashed **at import**. **An import is its own chat.** An export carries no
  JID, so the chat lives under a key derived from its name: every month the
  export covers lands in that one chat row, and nothing is ever merged with
  a chat the GOWA sync collects (the report says so when both share a name).
  Re-importing the same export adds 0 rows — dedup is by content hash
  (`timestamp + sender + body + attachment marker`) inside the imported
  chat. The GOWA sync and the media fetch leave imported rows alone; a
  placeholder with no uploaded file stays `missing` until the chat is
  re-imported with it. Date order (`d/m/y` vs `m/d/y`) is read from the
  file's own unambiguous dates, or chosen on the form. Lines the parser
  cannot place are parked with a line number and a reason — their text is
  never stored — and notification lines (a timestamp with no sender) are
  counted and listed by line number the same way. Unmatched media is
  listed, never guessed. One upload is
  capped by the server's request limit (about 128 MB); a re-import with the
  remaining files only adds what is missing. Verified against synthetic
  fixtures only; a real export is needed before it can be called
  real-data verified.
- Storage: **SQLite first, one file, WAL mode** (`server/data/history.db`,
  via `DB_PATH` — a copy of the live gowa-history store, never opened in
  place) — **Turso / libSQL-ready later, NOT PGlite.** Same schema,
  driver change only, when that move happens.
- **Digest generation** runs only when an operator asks for one month, and
  only with Settings → Digest policy → "Generation enabled". The model set
  (orchestrator, submodel, fallbacks) and the API base URL are settings —
  changeable without a redeploy; the API key is a server environment
  variable (`DIGEST_API_KEY`; `OPENAI_API_KEY` counts only when the base
  URL host is `api.openai.com`), never stored in the database or sent to
  the browser. Every stored digest records the model
  that actually answered (`model_provenance`), its prompt version, input
  message count, and the provider's own token usage. Refusals are explicit:
  generation off, no key, no messages, input over the 60 000-character cap,
  or a closed month. A month with no stored window stays
  `not-yet-generated`; a run that fails stores nothing. There is no
  scheduler — a run happens when someone starts it.
- **Export masking:** JIDs are SHA-256 hashes; a `sender_name` that is a
  bare phone number is hashed too and flagged `sender_name_masked: true`.
  Passcodes and tokens are `[REDACTED]`. Masking is not exhaustive —
  review an export before sharing it.
- Deployment target: ther12k, `wac.service` on port 3002 (127.0.0.1
  only), subdomain `wac.rizeva.my.id` via NPM. Real server-side login is
  the only gate: NPM Basic Auth was detached from the proxy host on
  2026-12-05, so `/` and `/api/health` answer unauthenticated and every
  data route needs a session. See the runbook §"Read this first" and §10
  (pre-production checklist) before treating any deployment as live.
