# Prod status

Deployed on ther12k at `wac.rizeva.my.id` (port 3002, `wac.service` user
unit), schema **v8**. Last verified **2026-12-05** (live `curl` + login):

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
- Passcodes and tokens in message text are replaced with `[REDACTED]`.
- Masking is not exhaustive: review any export before sharing it.

## Digest generation

**Not implemented, by decision.** No model or provider is configured, no
AI call is made, and no money is spent. `/api/digests` returns
`generation: "not_configured"` and labels every month
"Not yet generated". The month readers are a stored-message index, not a
model summary. `digest_windows`, `digest_sections`,
`digest_citations`, and `model_provenance` are all empty.

## Not done

- **Scheduling.** No cron/systemd timer exists for the 3-hour sync or the
  daily backup. Backups run on server start (if none exists for the
  Jakarta date) and on demand. A timer needs operator approval.
- **Voice-note transcription.** Out of scope for v1.
- **GitHub object purge.** History was rewritten to root `14d2746`, but
  old commits (`477d1c3`, `0ea29c0`, `210b218`) are still served by
  GitHub's cached views. Only GitHub support can purge them; a ticket is
  needed at https://support.github.com/contact.

See `docs/RUNBOOK.md` for operational detail.
