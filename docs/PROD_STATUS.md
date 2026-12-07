# Prod status

Deployed on ther12k at `wac.rizeva.my.id` (port 3002, `wac.service` user
unit), schema **v11**, **Elysia 2.0.0-rc.7** (release candidate, pinned
exactly; npm `latest` is still the 1.4.32 stable line). Last verified
**2026-12-07** (live `curl` + login):

- **No network-level access control.** NPM proxy host id 27 has
  `access_list_id = 0` (access list 1 `wac-basic-auth` exists but is
  detached; `auth_basic` is absent from the generated nginx config). The
  app's own session login is the only gate. `/` and `/api/health` answer
  unauthenticated; every `/api/*` data route answers `401` without a
  session.
- The served bundle is the sanitized build — no message bodies, JIDs,
  participant names, or phone numbers.
- `/api/health` discloses reachability only:
  `{status, version, schema_version, gowa:{connected}}`. No store path,
  row counts, or upstream URL.
- `/api/messages` returns `404` — it is not a route.

## Media files (v8)

- Media files are pulled from GOWA by the sync into
  `<DB dir>/media/<chat_jid sha256>/<message_id>-<name>` — one store, next
  to `history.db`. Metadata lives in the `media` table
  (`fetch_state`, `bytes`, `mime`, `local_path`, `error`).
- Bulk fetching runs in a background task and the UI polls
  `GET /api/media`. Reason: NPM sets no `proxy_read_timeout` for this host
  (nginx default 60 s) and one source-expired file makes the gateway wait
  a fixed ~30 s. Single-file fetches stay synchronous and bounded.
- Each backup copies the media tree next to the `.db` as
  `digest-…-media/`; a database-only restore would lose every file that
  WhatsApp no longer serves.
- Files are served **only** behind the session:
  `GET /api/media/:id/file` (inline) and `?download=1` (attachment).
  Unauthenticated calls answer `401`.
- Message JSON never carries `media_url` (a WhatsApp CDN token) or
  `media_path` (a server path) — both are stripped by the server.
- A file WhatsApp no longer lets GOWA re-upload (HTTP 410/403) is
  recorded as `fetch_state = expired` and skipped by bulk runs; a manual
  single-file retry is still allowed. Its message keeps its metadata; no
  file is stored. This is a limit of the source, not a bug in the app.
- Live count on 2026-12-05: 6 of 8 real media items stored; 1 document
  and 1 image expired at the source and cannot be recovered.
- Voice notes are listed only; v1 does not transcribe or re-host audio.

## Exports

- JID fields are SHA-256 hashes. A `sender_name` that is itself a bare
  phone number (WhatsApp shows the raw number before a push name is set)
  is exported as a SHA-256 hash and flagged `sender_name_masked: true` —
  in JSON, Markdown, and chat exports alike. A direct chat whose display
  name is a bare phone number is treated the same way in the chat scope,
  the Markdown title and the download filename (`chat_name_masked: true`).
  Digest Markdown exports follow the same rule (chat header, exhibit
  sender names, download filename — built from the masked chat name,
  never the raw JID): a 2026-12-05 verification found the digest export
  still printing raw bare-phone sender names, fixed in PR #9 and
  re-verified live after deploy.
- Passcodes and tokens in message text are replaced with `[REDACTED]`.
- Masking is not exhaustive: review any export before sharing it.

## Chat-export import (main-number safe path)

Rizky's main number must never touch GOWA. For its chats the operator
exports the chat from the phone ("Export chat → Without media"),
downloads the media files separately, and uploads both at
**Settings → Chat import** (`POST /api/import/chat`, multipart).

- Rows land in the **same single store** (`history.db`) and appear to the
  reader, search and exports as any other chat. Imported chats carry
  `messages.source = 'import'` and a derived chat key (`import:<hash>`),
  because a `.txt` export carries no JID and inventing one would be a guess.
- **Imported rows have no `sender_jid`** (again: an export carries none).
  The browser keys their senders by the stored name instead, and a row with
  no name at all ("You:" when no self name was given) reads as `Unknown`.
  Until 2026-12-06 it hashed the missing JID and threw, so **the first
  import left the whole app on "Could not load the live archive"** — with
  no delete path to undo it. The live store had no imported chat at the
  time, so nobody hit it. Its browser test now imports a chat, reloads,
  and opens it in the reader.
- **An import is its own chat.** The key is derived from the chat name
  alone, so every month an export covers lands in one chat row. Nothing is
  merged with a chat the GOWA sync collects: an export of a chat that GOWA
  also syncs becomes a second chat holding the same messages, and the
  report says so when the names match. (PR #11 documented the opposite —
  that an export of a synced chat adds 0 rows. Its test passed only
  because it seeded the GOWA row under the importer's key.) The name is
  normalised before it is hashed — case, surrounding space, runs of
  whitespace inside it — because it is typed by hand each time: `My  Group`
  and `My Group` are one chat. Two different chats given one name are one
  chat too; the form says so. The key scheme changed from PR #11's (month
  + name) with **no migration**: the live store held 0 import runs and 0
  imported rows when it changed (read before the deploy), nothing deletes
  imported rows, so no backup holds any either, and a sweep could not tell
  an old-scheme row from a new one (a phone-named chat stores its name
  hashed).
- **Dedup is by content hash** (`timestamp + sender + body + attachment
  marker`) inside the imported chat: re-importing the same export adds 0
  rows, whatever self name is typed the second time.
- **Masking happens at import**, not at export: a bare-phone sender or
  chat name is hashed before the row is written. A line the parser refuses
  is reported with its line number and reason only — its text is never
  stored, not even in the import report tables. A notification line is
  reported the same way, by **line number**, so the count can be checked
  against the export; what it said is neither stored nor returned.
- **A failed run stores nothing — rows or files.** Media files are written
  inside the run's transaction. A run that fails after writing one removes
  it again (a rollback cannot reach the filesystem), and so does a file
  whose database rows cannot be written; that message's media row then
  says `failed` and points nowhere.
- **The GOWA paths leave imported rows alone.** The sync pulls only
  `chats.source = 'gowa'` and the media fetch only
  `messages.source = 'gowa'`. (PR #11 shipped without that: after the
  first import every sync asked GOWA for each imported chat and retried
  every imported `missing` file against it, on every run.) "Fetch" on an
  imported placeholder with no file answers that the gateway has no copy;
  on one whose file is stored it says the file is there and asks the
  gateway for nothing.
- The size rules (8 MB of text, 25 MB per file, 300 files) run **after**
  the framework has parsed the multipart body and before the handler copies
  a part out of it. They cannot run earlier: a part's size exists only
  after the parse, and a chunked upload carries no `Content-Length` for a
  pre-parse hook to read. What bounds memory before that point is Bun's own
  request limit (about 128 MB), which Bun enforces before the app is called
  whenever the request states its size. From the internet the proxy's limit
  is the same 128 MB and answers first (since 2026-12-07; see the next
  bullet).
- **A request without a session is refused before the app reads its body,
  on every authed route that is not a GET.** Elysia parses a request body
  ahead of `beforeHandle`, where the session guard lives, and the guard
  takes the whole context, so the framework assumes every authed route
  reads a body whether or not its handler does. An unauthenticated request
  used to be read and parsed in full before it got its 401 (measured
  2026-12-06 against the app directly: 129 MB pulled from a client that
  never stopped sending, then Bun's bare `413`). An `onRequest` hook — the
  only one ahead of the parse — now asks for the session first, through
  the same lookup the guard uses, and the guard still runs after it. PR
  #14 scoped that to the import upload; since 2026-12-07 it covers
  everything under `/api` that is not a GET and not one of the three auth
  routes (`setup`, `login`, `logout`), so a route added later is covered
  without being remembered. A path that cannot be percent-decoded is
  refused as well: the router still matches such a path through a
  parameter (`/api/media/:id/fetch`), so the check must not take it for
  something else. In the tests, each of the ten authed routes answers a
  body that is still open in about a millisecond.
  **From the internet it holds since 2026-12-07.** Until then NPM, the
  reverse proxy in front of the app, read a whole request body before it
  forwarded anything (`client_max_body_size 2000m` from NPM's own defaults,
  request buffering on). Measured through NPM: a stream held open got no
  answer for 10 s, and a 32 MB body got its `401` only after 6.3 s, once
  all of it had arrived. The proxy host now carries
  `proxy_request_buffering off;` and `client_max_body_size 128m;` in its
  Advanced configuration (applied 2026-12-07 04:14 UTC through NPM's API,
  which is what saving in its UI does; nginx was reloaded, not restarted).
  Measured from outside afterwards, without a session: a chunked stream
  with 1 KB sent and then held open got its `401` in 76 ms; a 32 MB body
  got its `401` in 65 ms, with about 2 MB on the wire; a request that
  declares 128 MB + 1 byte is refused by the proxy with `413` before any
  of its body arrives. In a real browser both reach the page as statuses:
  a 5 MB upload as `401`, a 129 MB one as the proxy's `413` once the upload
  has run (23 s here), which the upload form words as "too large" because
  it goes by the status. A logged-in request body still arrives intact:
  through the proxy on the box, a login sent in a 1 MB body and a 3 MB
  multipart body were each read in full. The two lines live in the host's
  `advanced_config`, so NPM keeps them when it regenerates its config;
  removing them is the same edit with an empty box.
- **A request the app cannot read is answered as the client's mistake.**
  A body that cannot be parsed — not JSON where JSON was promised, a
  multipart body with no closing boundary — is `400 {error:"bad_request"}`,
  and a `Content-Type` that does not fit a typed body (`text/plain` to a
  JSON route) is `415 {error:"unsupported_media_type"}`. Until 2026-12-07
  both were `500 {error:"internal_error"}` with a stack trace in the
  journal, on every route that reads a body, and no handler of ours ran
  for either. That is with a session. Without one such a body is not read
  at all: the answer is `401` before the parse (the previous bullet). The
  journal now gets one line per
  unreadable body naming the parser's error class
  (`[api] request body could not be read (SyntaxError)`) and never the
  body: a parser's message may quote its input, and an upload here is a
  chat export. Bun's bare `413` for a request over its limit is unchanged.
- Parsing handles Android (`[1/11/24, 09.00.12]`, `1/11/24, 09.00 -`) and
  iOS (`[01/11/2024, 09:00:12]`, 12-hour with AM/PM) timestamps,
  multi-line bodies, media placeholders, and lines the phone prefixes with
  a direction mark. A timestamped line with no sender is a notification in
  any language — unless it has a separator that cannot be a sender (a name
  of 65 characters or more, an empty one): that line stays a **message
  without a sender**, because a notification's text is never stored and a
  real message from someone with a long name must not be lost that way.
  **Anything ambiguous is parked** with its line number — never guessed.
- Date order (`d/m/y` vs `m/d/y`) is read from the file's own unambiguous
  dates, else day-first, and the report says which applied. The form can
  force either order. An optional month filter parks every other month.
- Media files match placeholders by name when the export names one, else
  by order **among files of the same kind** — an image placeholder never
  takes a video. An iOS marker that does not say its type takes the type of
  the matched file. Extra files are listed as unmatched; a placeholder with
  no uploaded file is recorded as `missing` until the chat is re-imported
  with it.
- **A stored file is never rewritten by a re-import.** A placeholder whose
  file is already stored is left alone: it takes no file from the new
  upload, so a file meant for a placeholder that is still `missing` goes to
  that one. A file the upload carries for an already-stored placeholder is
  counted as matched, not as stored. (Until 2026-12-07 a re-import rewrote
  every stored file, counted each as stored again, and let a stored
  placeholder take the file a missing one was waiting for.)
- **Status: synthetic verification only.** The parser and importer are
  covered by 63 backend tests against synthetic fixtures (41 parser +
  engine, 16 API, 6 proving the GOWA paths never touch imported rows) and
  3 browser tests (the report and its notification line numbers, the
  `413` message, and the app loading with an imported chat in the store).
  They have **not** been run against a real phone export — that needs
  Rizky's `.txt` plus media folder.

## Digest generation

**Implemented; off by default and never scheduled.** A run happens only
when an operator POSTs `/api/digests/generate` (or clicks Generate in a
month reader), and only with Settings → Digest policy → "Generation
enabled". Model resolution is **app setting → environment → built-in
default**: what is saved in Settings always wins, a `DIGEST_*` env var
applies only while the matching field is empty, and `/api/digests` reports
which source won per field. The base URL is restricted to allowlisted
https hosts (`DIGEST_ALLOWED_API_HOSTS` is the complete list — it replaces,
does not add to, the default `9router.halotec.my.id`; plain http to loopback
only) because the API key and the month's message
text are sent there, and a redirect from the endpoint is refused rather than
followed. The key is the server environment variable
`DIGEST_API_KEY` (`OPENAI_API_KEY` counts only when the base URL host is
`api.openai.com`) and is never stored in `history.db` or sent to the
browser.

- A stored digest records the model that actually answered, its provider,
  the prompt version, the input message count, and the provider's own token
  usage (`model_provenance`, `digest_jobs`). A chunked month additionally
  records which model wrote each chunk summary (`chunk_summaries`) and
  keeps the ordered log of every model attempt, including fallbacks
  (`digest_jobs.attempts`).
- Citations resolve to stored message ids of that chat and month. A
  reference outside the input is dropped; with `citationsRequired` on, a
  section left with no valid citation is dropped. Refusals store nothing:
  generation off, no key, no messages, input over the 60 000-character cap,
  or a closed month.
- A past month's window is immutable once written; the current month's
  window is rebuilt in place at version +1.
- A month with no stored window is reported as `not-yet-generated`,
  including a window row left with no sections by a failed run.
- The Markdown export of a digest is built server-side from stored rows and
  goes through the same masking as message exports.

Live state on 2026-12-05 (verified by `curl` + a real browser login):

| Month | Chat | State | Version | Sections | Citations | Model |
|---|---|---|---|---|---|---|
| 2026-11 | M2MPD Team | Sealed (closed) | v1 | 4 | 43 | `ccs/gpt-6-luna` |
| 2026-12 | M2MPD Team | Open (rebuildable) | v2 | 3 | 10 | `ccs/gpt-6-luna` |

- The November run stored 4 sections citing 43 of the 57 stored messages;
  every citation resolves to a message of that chat and month (checked
  against the store) and every exhibit code matches its message position.
- December was generated, then rebuilt once to prove the open-month path:
  same window row, version 2, sections replaced. November v1 was untouched.
- `glm/glm-5.4` (the configured orchestrator) answered a probe but hit its
  five-hour quota cap on the real November payload, so the fallback
  `ccs/gpt-6-luna` wrote both digests. The run rows record that honestly:
  `digest_jobs.provider = ccs`, `model = ccs/gpt-6-luna`.
- Measured cost of the November payload: 57 messages, 13 862 characters of
  message text, 5 694 prompt + 681 completion tokens, 17.7 s (via Luna).
  December: 15 messages, 2 265 + 379 tokens.
- Older months for the other chats (IM3, Meta AI, the direct chats) have
  no digest and remain labelled "Not yet generated".

## Digest provenance (verified 2026-12-05)

Both stored digests are **real model summaries**, not placeholders:

| Month | Status | Version | Sections | Citations | Distinct messages cited | Model |
|---|---|---|---|---|---|---|
| 2026-11 | closed | 1 | 4 | 43 | 32 of 57 | `ccs/gpt-6-luna` |
| 2026-12 | open | 2 | 3 | 10 | 9 of 15 | `ccs/gpt-6-luna` |

- `model_provenance` carries the model, provider, prompt version
  (`digest-p1`), input message count and generation time for each window;
  `digest_jobs` carries the run's token usage (Nov: 5 814 prompt + 681
  completion; Dec: 2 265 + 376 and + 429 across two builds).
- Every citation resolves to a stored message of that chat and month
  (0 unresolvable). Exhibit codes match the message's stored position.
- The configured orchestrator is `glm/glm-5.4`, but it hit its 9Router
  five-hour quota on every real run, so the fallback `ccs/gpt-6-luna`
  wrote both digests. The rows say so; nothing claims GLM produced them.

## GOWA hardening audit (read-only, 2026-12-06)

Inspected before changing anything. The audit itself changed nothing; the
flags it recommended were applied later the same day (see below).

Already in place:

- **One session, one replica.** Container `gowa` (image
  `aldinokemal2104/go-whatsapp-web-multidevice:v9.12.0`, the latest
  upstream release at audit time); the unprivileged `podman` view hides it
  — it runs as root under Podman. `RestartCount: 0`, no restart loop.
- **Session persisted on disk:** bind mount `/home/opc/gowa/storages` →
  `/app/storages` (mode 600). **`whatsapp.db` (+ `-wal`/`-shm`) is the
  session and encryption state**; `chatstorage.db` is chat history, and
  `history-*.json` are history-sync dumps (message history — the JID is in
  the file name). A container recreate keeps all of them, so no re-scan is
  needed on upgrade. (An earlier version of this section named
  `chatstorage.db` as the session file. It is not.)
- **Loopback only:** `3001/tcp` bound to `127.0.0.1:3001`. NPM Basic Auth
  on `gowa.rizeva.my.id` is kept (separate from the app's removed auth).
- **Zero sending from this app.** The backend calls only `GET /app/status`
  and `GET /chats` (plus chat messages and media downloads). No `/send`,
  no presence call, no read-receipt call anywhere in `server/src`.
- **No ban-risk signals in the 48 h of log the audit read:** 0× HTTP 463,
  0× 429, 0 "logged out"/`LoggedOut`, 0 conflict/stream-replaced events.
  (Three literal "463" hits are digits inside media paths, not statuses.)
  The audit's notes also record 14 recovered panics in that log — mostly
  re-upload timeouts that the app's own expired-media fetches trigger, four
  `phone: cannot be blank` from development probing, and one rejected
  "already logged in" request it could not attribute. None is a session
  event, and the log itself is gone (see below), so that count cannot be
  rechecked.

Flags (checked against the upstream README at `v9.12.0`):

- `--auto-download-media` defaults to **true**: every incoming media
  message is downloaded to GOWA's own storage, which this app does not
  need — it fetches the files it wants through `/message/:id/download`.
- `--presence-pulse-enabled` defaults to **true** (every 24 h, for 5 min):
  the linked number briefly shows as `available` once a day. Unused here.
- `--presence-on-connect` defaults to `unavailable` (register the push
  name without going online); `--auto-mark-read` and `--auto-reject-call`
  default to false. All already right.

Applied since the audit (verified live 2026-12-06):

- The container was recreated at **2026-12-05 23:36 UTC** by **Dudut**,
  after Rizky's approval, and now runs
  `rest --auto-download-media=false --presence-pulse-enabled=false`.
- The session survived the recreate: it auto-connected, health reports GOWA
  connected, `RestartCount: 0`, no re-pair. Files already under
  `storages/` stay. (Re-read 2026-12-06: the container was created at
  23:36:25 UTC and has not restarted since.)
- **Any future recreate must use `:Z` on the `./storages` and `./statics`
  bind mounts.** The host runs SELinux enforcing, and without `:Z` the
  container crash-loops on the labels (per Rizky's note, the first recreate
  without it looped 261 times). As of 2026-12-06 both directories carry the
  private label `:Z` produces (`container_file_t` with per-container
  categories); `podman inspect` lists only `rbind` for them, so the label
  on the directory — not the inspect output — is what confirms it.
- Upstream `docs/media-storage.md`: with auto-download off, explicit REST
  media downloads "do not stop", so the app's on-demand fetch should keep
  working. **Not yet exercised on the live pair** — nothing was pending
  (6 stored, 2 expired) at verification. The next incoming media message is
  the first real test.
- Container logs are not durable: `podman logs` dies with the container
  and journald kept about three hours. Capture counts before a recreate.

## Test layers

1. `cd server && bun test` — 199 pass, 0 fail, 2 skipped (the opt-in live
   tests). `session-before-body.test.ts` takes the routes that take a body
   from the app's own route table and checks each authed one three ways: a
   body left open is refused unread, one that cannot be parsed is `401`
   rather than `400`, and with a session the body reaches its handler. A
   route added later fails those tests until the check covers it. Stub model endpoint, temp SQLite, no network.
2. `npx playwright test --config playwright.config.ts` — 15 pass across
   three specs, and each test also passes in isolation (`-g <name>`):
   setup happens once in `beforeAll` through the API, every test gets its
   own page fixture, and each backend removes its temp directory on
   shutdown. `setup.spec.ts` owns the first-run form; `app.spec.ts` has
   three chat-import browser tests (the report with its notification line
   numbers, the `413` message, and the app loading with an imported chat
   in the store); `delta-save.spec.ts`
   spawns a backend with `DIGEST_ORCHESTRATOR_MODEL` set and proves a UI
   save of an unrelated field leaves the env value in charge. Loopback,
   synthetic fixtures, real backend + built bundle in Chromium.
3. `DIGEST_LIVE_TEST=1 … bun test test/live-digest.test.ts` — opt-in only,
   real 9Router, never in CI.

## Not done

- **Scheduling.** No cron/systemd timer exists for the 3-hour sync, the
  daily backup, or a monthly digest run. Backups run on server start (if
  none exists for the Jakarta date) and on demand. A timer needs operator
  approval.
- **Voice-note transcription.** Out of scope for v1.
- **GitHub object purge.** History was rewritten to root `14d2746`, but
  old commits (`477d1c3`, `0ea29c0`, `210b218`) are still served by
  GitHub's cached views. Only GitHub support can purge them; a ticket is
  needed at https://support.github.com/contact.

See `docs/RUNBOOK.md` for operational detail.
