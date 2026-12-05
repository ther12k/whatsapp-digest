# Prod status

Deployed on ther12k at `wac.rizeva.my.id` (port 3002, `wac.service` user
unit), schema **v11**, **Elysia 2.0.0-rc.7** (release candidate, pinned
exactly; npm `latest` is still the 1.4.32 stable line). Last verified
**2026-12-05** (live `curl` + login):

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
- **Masking happens at import**, not at export: a bare-phone sender or
  chat name is hashed before the row is written, so the raw number never
  enters the database.
- **Dedup is by content hash** (`timestamp + sender + body + attachment
  marker`), not message id. The GOWA sync writes the same hash, so an
  export of a chat that was already synced adds 0 rows and is reported as
  a duplicate (`from_gowa` in the report). Re-importing the same export
  also adds 0. Stored rows keep their original `source`.
- Parsing handles Android (`[1/11/24, 09.00.12]`, `1/11/24, 09.00 -`),
  and iOS (`[01/11/2024, 09:00:12]`, 12-hour with AM/PM) formats,
  multi-line bodies, media placeholders, and system lines. **Anything
  ambiguous is parked** in the import report with its line number — never
  guessed. Ambiguous `d/m/yy` dates are read day-first and the report says
  so; messages outside the chosen month are parked too.
- Media files match placeholders by name when the export names one, else
  by order. Extra files are listed as unmatched; a placeholder with no
  uploaded file is recorded as `missing` media on the message row.
- **Status: synthetic verification only.** The parser and importer are
  covered by 23 tests against synthetic fixtures (multi-line, media
  matched/unmatched, re-import, second chat isolation, masking, parked
  lines). They have **not** been run against a real phone export — that
  needs Rizky's `.txt` plus media folder.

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

Inspected before changing anything. **No changes were made** — this is the
before-state, with what already holds and what should change.

Already in place:

- **One session, one replica.** Container `gowa` (image
  `aldinokemal2104/go-whatsapp-web-multidevice:v9.12.0`, the latest
  upstream release), unprivileged `podman` view hides it — it runs as root
  under Podman. `RestartCount: 0`, started 2026-12-04, no restart loop.
- **Session persisted on disk:** bind mount `/home/opc/gowa/storages` →
  `/app/storages` (mode 600). The session DB is `chatstorage.db`; a
  container recreate keeps it, so no re-scan is needed on upgrade.
- **Loopback only:** `3001/tcp` bound to `127.0.0.1:3001`. NPM Basic Auth
  on `gowa.rizeva.my.id` is kept (separate from the app's removed auth).
- **Zero sending from this app.** The backend calls only `GET /app/status`
  and `GET /chats` (plus chat messages and media downloads). No `/send`,
  no presence call, no read-receipt call anywhere in `server/src`.
- **No ban-risk signals in 48 h of logs:** 0× HTTP 463, 0× 429, 0×
  "logged out"/`LoggedOut`, 0 conflict/stream-replaced events. (Three
  literal "463" hits are digits inside media paths, not statuses.)

What should change (needs Rizky's go-ahead — a container recreate):

- `--auto-download-media` **defaults to true** and the container passes no
  flags, so every incoming media message is downloaded to GOWA's own
  storage: server-visible activity this app does not need, because the app
  fetches the files it wants through `/message/:id/download`.
- `--presence-pulse-enabled` **defaults to true**, 24 h interval, and
  `--presence-on-connect` defaults to `unavailable`. Neither is used by
  this app.
- `--auto-mark-read` is **off** (default false) — already correct.
- `--auto-reject-call` defaults to false — leave as is.
- Turning auto-download off only stops GOWA's own copy; the app's media
  sync keeps working (it downloads on demand). Existing files under
  `storages/statics` stay on disk either way.

Suggested flags for the one recreate that applies this:
`rest --auto-download-media=false --presence-pulse-enabled=false
--presence-on-connect=unavailable`. One restart, no re-pair, no session
move.

## Test layers

1. `cd server && bun test` — 124 pass, 0 fail, 2 skipped (the opt-in live
   tests). Stub model endpoint, temp SQLite, no network.
2. `npx playwright test --config playwright.config.ts` — 13 pass across
   three specs, and each test also passes in isolation (`-g <name>`):
   setup happens once in `beforeAll` through the API, every test gets its
   own page fixture, and each backend removes its temp directory on
   shutdown. `setup.spec.ts` owns the first-run form, the chat-import panel has its
   own browser test in `app.spec.ts`, `delta-save.spec.ts`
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
