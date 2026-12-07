# WhatsApp Digest — Production Runbook

How to run, back up, restore, and recover the WhatsApp Digest app on
ther12k. Companion to the design doc
(`whatsapp-digest-design.md`, §9 Operations) and `README.md`.

> **Status note (2026-12-05, updated):** the backend is **live** on ther12k
> (`wac.service`, user unit, port 3002, schema v11), verified by `curl`
> and a real login — the entry point, routes, real server-side login,
> sync/backup CLIs, authenticated media delivery, and the health endpoint
> all exist and are verified. What is still **PENDING** is the scheduler
> (sync every 3h, daily backup cron — both need operator approval; the CLI
> hooks exist, no cron is created) and the digest model/provider decision.
> Anything depending on those is marked **PENDING** below. See §11 for the
> remaining list.
>
> **Single store (Dec 2026):** `/home/opc/wac/server/data/history.db`
> is the only store for messages, media metadata, digests, jobs, and
> settings on ther12k. Settings live in the `app_settings` table
> (migration 0007) and are read/written only via `GET`/`PUT
> /api/settings`; the frontend's old browser-localStorage settings copy
> is retired, as are the bundled sample-message rows, the static
> chat/participant registers, demo jobs, and the frozen log. Media file
> state lives in the `media` table (migration 0008: `fetch_state`,
> `bytes`, `mime`, `local_path`, `error`); the files themselves stay on
> disk under `server/data/media/`. The one live DB file is that path — no
> second live copy exists on ther12k. Dev copies (`server/data/history.db`
> on the Muse VM, `server/backups/` there) are dev-only and never opened
> in place on the live host.

## ⚠️ Read this first — access control

**The app's own session login is the only gate. No network-level auth.**

- The backend implements server-side login and requires
  `APP_SESSION_SECRET` in production (see §6). Verify the deployed
  configuration; this repository does not prove its current state.
- The backend binds to `127.0.0.1`; NPM is the public entry point.
- **State as of 2026-12-05:** NPM proxy host id 27
  (`wac.rizeva.my.id` → `127.0.0.1:3002`) has `access_list_id = 0`. Access
  list 1 `wac-basic-auth` still exists but is detached, and `auth_basic` is
  absent from the generated nginx config. Unauthenticated `/` and
  `/api/health` answer `200`; every `/api/*` data route answers `401` until
  a session exists.
- **Since 2026-12-07:** proxy host 27's Advanced configuration holds two
  lines, `proxy_request_buffering off;` and `client_max_body_size 128m;`,
  so the proxy forwards a request body as it arrives instead of buffering
  it, and refuses more than 128 MB itself. Check:
  `sudo grep -nE "proxy_request_buffering|client_max_body_size" /opt/nginx-proxy-manager/data/nginx/proxy_host/27.conf`
  — expect both. Change it only through NPM (its UI, or
  `PUT /api/nginx/proxy-hosts/27` with `advanced_config`), for the reason
  in the next bullet.
- To restore Basic Auth: attach access list 1 to proxy host 27 in NPM (or
  `PUT /api/nginx/proxy-hosts/27` with `{"access_list_id":1}`). Detaching
  requires the same PUT — editing the DB row directly leaves the generated
  `27.conf` stale and nginx keeps enforcing the old rules.
- The RUNBOOK checklist in §10 previously assumed Basic Auth was on. Treat
  any `[x]` on an access-control line as unverified unless the generated
  config was checked.

## 1. Deployment map

| Piece | Where / what |
|---|---|
| Host | ther12k (Oracle Linux, ARM) — SSH as `opc@ther12k` |
| App service | `wac.service` (systemd **user** unit, enabled at boot), port **3002**, bound to **127.0.0.1 only** |
| Public URL | `https://wac.rizeva.my.id` → NPM target `http://127.0.0.1:3002` (no NPM auth; app session login only) |
| WhatsApp source | GOWA (go-whatsapp-web-multidevice), Podman container `gowa`, port **3001**, `127.0.0.1` only, logged in as **Kira** |
| App database | SQLite, one file, WAL mode: `/home/opc/wac/server/data/history.db` (`DB_PATH` env) — **the single store** for messages, media metadata, digests, jobs, and settings. Owner-only permissions; `data/` is never committed to Git. On ther12k there is exactly one live DB file; the Muse VM's `server/data/history.db` is a dev-only copy |
| Media files | On disk alongside the database (`server/data/media/<chat SHA-256>/<message_id>-<filename>`) — **not** inside the `.db`, never committed. Row state (`fetch_state`, `bytes`, `mime`, `local_path`, `error`) is in the `media` table. Served only behind the session: `GET /api/media/:id/file` (`?download=1` for attachment); unauthenticated → `401`. Bulk fetches run in the background and the UI polls `/api/media`, because one source-expired file costs the gateway ~30 s and NPM's read timeout is 60 s |
| Backups | Dated copies under `server/backups/` (`BACKUP_DIR` env), outside the live data path, never committed. Taken on server start if none today, before migrations, and on demand (see §4). Each run copies the media tree next to the `.db` as `digest-…-media/` — restore both or the media files are lost |
| Ports in use on ther12k | 3000 = another node app · 3001 = GOWA · 3002 = this app |
| Timezone | All windows, filing times, and scheduler times are **Asia/Jakarta (WIB)** |
| Digest AI | **Out of scope for this pass.** Model/provider TBD, no AI calls. The Settings screen shows model/provider as "Not decided yet". |

Design source: digest windows are one per chat per Jakarta calendar
month; open months rebuild, closed months are **Sealed** (immutable —
a correction is a new version, never an edit). The app is read-only
against WhatsApp: it never sends, pairs, or changes groups. The only
GOWA reads allowed are connection status, chat list, chat messages,
group info, and group participants.

## 2. Start, stop, restart, status

All commands run on ther12k over SSH. The unit is a **user** unit:

```bash
ssh opc@ther12k

# Status — is it running, and since when?
systemctl --user status wac.service

# Start / stop / restart
systemctl --user start wac.service
systemctl --user stop wac.service
systemctl --user restart wac.service

# Enable at boot (so a ther12k reboot brings the app back)
systemctl --user enable wac.service
```

**Start order matters:** GOWA first, then this app. The app checks the
database version on start, takes inventory, and offers resume for any
job left `running` by the shutdown (its lease will have expired, so
resume follows the normal lease path). It does **not** silently restart
a build or a backfill on boot.

**Stop order for maintenance:** stop this app first, then GOWA only if
the work is also about the WhatsApp session. For a database restore,
leave GOWA running (§5).

## 3. Health checks and logs

```bash
# Service + recent logs (user unit)
systemctl --user status wac.service
journalctl --user -u wac.service -n 100 --no-pager        # recent lines
journalctl --user -u wac.service -f                       # follow live

# Is the port actually listening, on localhost only?
ss -tlnp | grep 3002        # expect 127.0.0.1:3002, never 0.0.0.0:3002

# Is GOWA up? (the app cannot sync without it)
curl -s http://127.0.0.1:3001/ | head -c 200   # exact path per GOWA; see §7
ss -tlnp | grep 3001

# Health endpoint (no login needed)
curl -s http://127.0.0.1:3002/api/health | head -c 500
```

Two `[api]` lines mean different things.
`[api] request body could not be read (SyntaxError)` is a client's mistake
— a malformed login request, an upload cut off before its closing boundary
— answered `400`; nothing ran, and the line names only the parser's error
class, never the body. `[api] unhandled error:` is a real fault: answered
`500`, and what follows it is the error to read.

"Healthy" means: service `active (running)` + port 3002 listening on
127.0.0.1 + `GET /api/health` returns 200 with the real DB counts +
the UI loads through `https://wac.rizeva.my.id` + the header shows
**GOWA connected**.

What to check in the UI (Overview page):

- Health card: "Archive is healthy", last pull time, chunks reconciled.
- Header pill: **GOWA connected** (Kira, `ther12k:3001 · read-only`).
- A red/Disconnected state anywhere means §7, not this section.

## 4. Backup

The SQLite file **is** the history. If it is lost, backfill can only
re-pull what GOWA can still return, and a closed digest's provenance
goes with it.

### 4.1 What, when

| When | What |
|---|---|
| On server start, if none exists for today yet | Dated copy (`daily-startup` reason) — the no-cron daily backup (see §4.4) |
| Daily, in the quiet window before the open-month rebuild (§8) | Dated copy of `server/data/history.db` — **PENDING: daily cron needs operator approval** |
| Before every migration | Dated copy, taken **before** the migration transaction starts; the migration does not run if the copy fails |
| Before closing a month | Dated copy, taken **before** `status` is set to `closed`; the close does not proceed if the copy fails |
| On demand | Settings → Export & backup → Download backup, or `POST /api/backup` / `bun run backup` |

### 4.2 How — consistent copy, not a raw file copy

Never `cp` a live WAL database. Use SQLite's online backup so the
copy includes committed WAL content and opens cleanly on its own:

```bash
cd /path/to/whatsapp-digest          # app dir on ther12k
mkdir -p server/backups
sqlite3 server/data/history.db "VACUUM INTO 'server/backups/digest-2026-12-05-0215-before-daily.db';"
ls -l server/backups/digest-2026-12-05-0215-before-daily.db
sqlite3 server/backups/digest-2026-12-05-0215-before-daily.db "PRAGMA integrity_check;"
# expect: ok
```

File names carry the date and the reason, e.g.
`digest-2026-12-04-0215-before-close.db`. Keep backups outside the
live `data/` path and never commit them to Git (`*.db` is git-ignored).

**Media is not in the `.db`.** The database backup protects message
text, metadata, digests, and provenance. Restoring media needs the
matching `data/media/` copy. The backup run therefore also records,
in `ops_log`, the media file count and total size at backup time, so a
short media restore is detectable. A combined database + media backup
is the intended end state; if only the database is copied in v1, say
so plainly in the UI — do not claim media is backed up when it is not.

The backup CLI exists: `bun run backup [reason]` → `src/backup-cli.ts`.
`POST /api/backup` (authed) and the Settings "Run backup now" button do
the same thing. `GET /api/export/backup` (authed) downloads a fresh
dated copy instead of only leaving it in `server/backups/`.

### 4.4 Daily backup without a cron — and the cron still pending

No cron is created for the daily backup (it needs operator approval).
What exists instead, since Dec 2026:

- **Backup on server start:** if no dated backup exists for today yet
  (Jakarta date), the server takes one on start (`daily-startup`
  reason) and logs it. A restart therefore never silently skips a day.
- **Manual:** Settings → Export & backup → Download backup, or
  `POST /api/backup`, or `bun run backup daily`.

**Still pending approval:** a daily scheduled backup (cron or systemd
timer) in the quiet window before the open-month rebuild, and the
retention / off-host destination (§4.3). Until approved, do not create
it — the startup backup + manual download are the daily cover, and the
runbook says so plainly.

### 4.3 Retention and off-host copy — still open

Retention period and an off-host copy destination are **undecided**
(design §7 #9, Gate 1). Until they are decided, no retention or
off-host claim is made here. A copy on the same disk as the original
does **not** protect against losing that disk.

## 5. Restore

1. **Stop this app.** Leave GOWA running unless the restore is also
   about the session.
   ```bash
   systemctl --user stop wac.service
   ```
2. **Keep the damaged/wrong database.** Rename it under a dated
   `-broken` name. A restore never overwrites the only copy of the
   current state without keeping it first.
   ```bash
   mv server/data/history.db "server/data/history.db-broken-2026-12-05"
   mv server/data/history.db-wal "server/data/history.db-wal-broken-2026-12-05" 2>/dev/null || true
   mv server/data/history.db-shm "server/data/history.db-shm-broken-2026-12-05" 2>/dev/null || true
   ```
3. **Copy the chosen dated backup into place** as
   `server/data/history.db`, owner-only permissions, and restore the
   matching media copy if media is in scope for this restore.
   ```bash
   cp server/backups/digest-2026-12-04-0215-before-close.db server/data/history.db
   chmod 600 server/data/history.db
   ```
4. **Integrity-check before writing anything to it.**
   ```bash
   sqlite3 server/data/history.db "PRAGMA integrity_check;"
   # expect: ok — if it fails, stop and try the next older backup.
   # Do not migrate or write to a failing file.
   ```
5. **Compare restored counts** against the nearest
   `inventory_snapshots` row: chats, messages per chat, earliest and
   latest message times. A mismatch is shown as a `Gap`, with the
   range — never hidden.
6. **Restart the app normally, re-run reconciliation** for the current
   open month, and only then resume sync or builds.
   ```bash
   systemctl --user start wac.service
   ```

## 6. Rotating `APP_SESSION_SECRET`

`APP_SESSION_SECRET` is the secret for real server-side login. It
lives in environment/secret storage only — never in the repo, never in
the database, never in an export.

**Rotating it invalidates all existing sessions.** Every login will
need to sign in again. That is expected, not a bug.

```bash
# 1. On ther12k, generate a new secret (do NOT reuse the old value)
openssl rand -base64 48

# 2. Put the new value in the app's environment on ther12k
#    (the .env file there, or the GitHub Actions secret if deploys
#    inject it — update whichever one is the source of truth, and
#    keep the other in sync). Never paste the value into chat, a
#    ticket, or the repo.

# 3. Restart so the app picks it up
systemctl --user restart wac.service

# 4. Confirm the app is up (§3), then sign in again. If the login
#    screen rejects the old session, that confirms the rotation worked.
```

Rotate immediately if the secret may have leaked (pasted somewhere,
committed by mistake, shared). If a real value was ever committed to
the public repo, rotate it and treat the old value as compromised —
rewriting Git history does not un-leak a public-repo secret.

In production the server **refuses to start** without
`APP_SESSION_SECRET` (it throws at boot), so a missing secret after
rotation shows up as a failed start, not a silent fallback. In dev an
ephemeral secret is generated instead and all sessions die on restart
— that warning in the logs means the real secret is not set.

Real server-side login is live (`POST /api/auth/login`, session cookie
`wd_session`, server-side sessions in `history.db`). NPM Basic Auth was
detached from proxy host 27 on 2026-12-05 by operator decision — the app
session login is now the single gate.

## 7. When GOWA disconnects

The WhatsApp Web session (Kira) can drop: phone offline, WhatsApp
logging the web session out, the container restarting into a bad
state, or another GOWA instance taking the session over. Treat it as
a normal event, not a crash.

### What the app does on its own

- The next scheduled or manual sync detects it through the
  connection-status read, records the failure in `ops_log`, and marks
  the account `is_connected = false`.
- No messages are fetched while disconnected. Nothing is marked as
  synced, covered, or complete on the basis of a failed read.
- An in-progress backfill stops at its last committed checkpoint in
  `sync_state`. The job moves to `paused` with reason
  `source_disconnected` — it does not loop retrying against a dead
  session.
- A digest build from messages already in the store can finish, but
  its reconciliation is recorded as `source_unavailable` — never as
  `ok` — and the month **cannot be closed** until reconciliation is
  re-run after reconnect.

### What you do

1. **Check status first** — in the UI (Overview banner / header pill
   shows `Disconnected`, account name, last seen connected, last
   successful sync) or on ther12k:
   ```bash
   sudo podman ps --filter name=gowa     # is the container running?
   sudo podman logs gowa --tail 50       # why did it stop, if it did?
   ```
2. **Do not start a second GOWA instance.** One live GOWA instance
   for this account — ther12k. The Muse VM and InstaBox copies stay
   stopped / standby; a second instance has been seen to steal the
   session back.
3. **The operator reconnects, manually, outside this app.** There is no
   QR, pairing, or login control inside WhatsApp Digest, by design. The
   operator
   re-scans a fresh QR code through GOWA itself on ther12k (GOWA's
   own login route / dashboard) for the Kira account, when he is
   ready to scan. A QR is short-lived: fetch a fresh one at scan
   time (`GET /devices/main/login` returns a PNG, ~30s validity).
   Do not store it, screenshot it for later, or show it inside this
   app. Nobody and nothing else re-pairs the account — not the
   scheduler, not a retry job, not a second GOWA instance.
4. **Recover, in order, after the operator confirms the re-scan:**
   connection status reads connected again → **Resume backfill**
   from the stored checkpoint → a fresh inventory snapshot →
   reconciliation re-run for any window left at
   `source_unavailable`. Only then can a pending month be closed.
5. The banner clears only when a connection-status read succeeds
   again — not when a QR is merely displayed.

While disconnected, Sync and Build buttons that need GOWA are
disabled with the reason next to them. Reading stored history,
built digests, search, and export stay available — a disconnect
stops new data; it does not lock the operator out of what is already stored.

## 8. Scheduler (proposed — confirm at Gate 1)

All times Asia/Jakarta. Proposed timings, **not yet approved** (design
§7 #11). The scheduler creates jobs in the same tables as manual
actions, guarded by the same leases — a scheduled run and a manual
run look identical in Jobs and cannot double-run the same chat/month.
A missed run is caught up once at the next opportunity and recorded
as missed, not back-filled in a burst.

| Job | Proposed timing (WIB) | Notes |
|---|---|---|
| Incremental sync | Every 3 hours while GOWA is connected | New messages only, since the last checkpoint; a disconnect pauses it under §7 |
| Open-month digest rebuild | Daily, after the last sync of the day | Only the open month, only if new messages arrived since the last build |
| Scheduled database backup | Daily, in a quiet window before the rebuild | Per §4; exact clock time set with the rebuild time at Gate 1 |
| Monthly build for the month just ended | On the 1st of the next month, after a final sync of the previous month | Builds and reconciles the finished month, then stops at `closing` — it does **not** auto-close |
| Close a month | Manual only, by the operator | After the operator sees the reconciliation result |

No scheduler job sends anything, pairs anything, or closes a month.
Those stay manual by design.

**PENDING — scheduler:** no scheduler exists yet. The CLI hooks exist
(`bun run src/sync-cli.ts` for the proposed every-3h sync,
`bun run src/backup-cli.ts` for backups), but no cron or timer is
created — both need operator approval. Until then, sync and rebuild are
manual actions from the UI, and the daily backup is the startup backup
(§4.4) plus manual download.

## 9. Troubleshooting

| Symptom | Likely cause / check | Action |
|---|---|---|
| `wac.rizeva.my.id` unreachable | NPM down, or app down, or the proxy host is disabled | Check NPM first, then §3 on ther12k. If the site is up but every `/api/*` call is 401, the app session is missing — log in, do not touch NPM |
| App up but header shows **Disconnected** | GOWA session dropped | §7 — do not restart the app to fix a WhatsApp session |
| Sync job stuck `Running` after a reboot | Lease from the crashed run | Lease expires; resume from Jobs. Do not delete the lease row by hand |
| Backfill will not start: "no anchor" | Chat has no stored message yet | Expected: one new message in that chat unblocks it. No retry button can fix this |
| Digest shows **Gap** | Reconciliation found missing messages / source unavailable | See the missing range in the reader's Coverage rail; sealing requires explicitly accepting the gap |
| Month will not close | Reconciliation is `source_unavailable` or `gap` | Re-run reconciliation after reconnect (§7); a gap close needs the operator's explicit acceptance |
| `dist/` build fails in CI | Frontend regression | Fix in the working copy; CI runs `npm ci`, `tsc --noEmit`, `npm run build` |
| Port 3002 already in use | Another process took the port | `ss -tlnp \| grep 3002` — stop the squatter, do not move the app to another port without updating NPM |
| Disk filling up | Media accumulation (no quota set yet) | Check `du -sh data/media`; media limits are TBD (design §7 #13) — pruning is manual, named, and recorded in `ops_log`, never automatic |

## 10. Pre-production checklist

Before treating this as the live deployment, every box must be true:

- [x] Backend landed in `server/`; CI backend job green (see `.github/workflows/ci.yml`)
- [x] `wac.service` unit installed on ther12k, enabled at boot (user unit; start order GOWA → app — reboot test still to do)
- [x] Frontend built (`dist/` exists — the server serves it statically in prod and answers 503 for pages if it is absent)
- [x] `APP_SESSION_SECRET` set to a long random value on ther12k (and in GitHub secrets if deploys inject it)
- [x] Real server-side login implemented and verified
- [ ] NPM Basic Auth **off** since 2026-12-05 (proxy host 27, `access_list_id = 0`) — app session login is the only gate; re-attach access list 1 to restore
- [ ] NPM proxy host 27 carries `proxy_request_buffering off;` and `client_max_body_size 128m;` (since 2026-12-07) — the proxy forwards a body as it arrives and refuses more than 128 MB; check the generated `27.conf` (§2)
- [ ] `data/` owner-only permissions; no `.env`, no `*.db`, no media in the repo (CI guard step enforces this)
- [x] Backup run end-to-end: `VACUUM INTO` copy taken, `integrity_check` passes (restore rehearsal per §5 still to do on a copy, not on the live file)
- [ ] GOWA disconnect drill: banner shows, jobs pause with reason, operator re-scan + resume sequence works
- [ ] Scheduler timings confirmed at Gate 1 (§8); backup retention + off-host destination decided (§4.3)
- [ ] Digest model/provider decided at Gate 1; November 2026 smoke test measured before any live build

## 11. Exports (server-side, authenticated, masked)

| Endpoint | Returns |
|---|---|
| `GET /api/export/chat/:jid?format=json\|md` | One chat's stored messages, oldest first |
| `GET /api/export/month/:yyyymm?format=json\|md` | One Jakarta-calendar month's messages, e.g. `202611`, `202612` |
| `GET /api/export/backup` | A fresh `VACUUM INTO` copy of `history.db`, dated filename (never the live file) |

All three require a session (401 otherwise) and are exposed in the UI in
Settings → Export & backup (chat/month picker, format, download button,
backup download) and in Digests (one-click month export).

**Masking rule** (code: `server/src/export.ts`): certain labelled secrets
(`passcode:`, `pwd=`, `password:`, `token:`, `api-key=`, `secret:`) and
join-URL parameters (`?pwd=`, `?p=`, `signature=`) in message text are
replaced with `[REDACTED]`. `Meeting ID:` lines are not masked. Masking
is not exhaustive; message content may contain other secrets or sensitive
information. Review exports before sharing. Sender and chat JIDs are
SHA-256 hashes: pseudonyms, not anonymization. Chat and month exports do
not read authentication tables or environment variables. The `.db`
backup download is a full copy of `history.db`, including message and
authentication data, and requires appropriate protection.

### 11.1 Imported chats (chat-export importer)

Settings → Chat import uploads a phone's `Export chat` `.txt` plus its
media files (`POST /api/import/chat`). It is the only allowed path for a
number that must not be linked to GOWA. What an operator needs to know:

- **An import is its own chat.** It never merges with a chat the GOWA sync
  collects, even under the same name; the report warns when both exist.
  Re-importing the same file adds 0 rows. Every month the file covers goes
  into the one chat row, unless a `period` filter was given. The chat is
  keyed on the **name as typed** (case and whitespace runs ignored), so one
  chat must be given the same name every time — and two different chats
  given one name become one chat. Type the name the same way on each
  import.
- **The key changed once, with no migration — leave it so.** PR #11 keyed a
  chat on month + name, PR #12 on the name alone. Nothing was swept or
  re-keyed, on purpose: the live store held 0 import runs and 0 imported
  rows when the key changed (2026-12-06, read before the deploy), nothing
  deletes imported rows, so no backup holds any either, and a sweep could
  not tell an old-scheme row from a new one — a phone-named chat stores
  its name hashed. Do not add detection code or a migration for it.
- **Imported rows are invisible to GOWA.** The sync pulls only
  `chats.source = 'gowa'`; the media fetch only `messages.source = 'gowa'`.
  A placeholder with no uploaded file is `missing` and stays that way —
  "Fetch" on it answers that the gateway has no copy. Supply the file by
  re-importing the chat with it. On an imported file that **is** stored,
  "Fetch" answers that the file is there; the gateway is not asked.
- **Imported rows have no sender JID** — an export carries none — so the
  reader knows a sender by the name the importer stored. "You:" lines read
  as `Unknown` unless a self name was typed on the form.
- **A failed run stores nothing, files included.** Media files are written
  inside the run's transaction and are removed again if the run fails
  after writing them, or if their database rows cannot be written (that
  message then shows its media as `failed`). Nothing on disk is left
  without a row.
- **A media file only attaches to a placeholder of its kind** (an image
  placeholder takes an image file, a video a video), by name first, then by
  order. A file that fits no placeholder is listed as unmatched — never
  attached elsewhere.
- **A re-import leaves a stored file alone.** A placeholder whose file is
  already stored is not rewritten and takes no file from the new upload, so
  a file meant for a placeholder that is still `missing` goes to that one.
  The report counts a file that arrived for an already-stored placeholder
  as matched, not as stored.
- **Nothing refused is stored.** A line the parser cannot place is reported
  with its line number and reason; its text is not written to the store.
  Open the export at that line to see what it was. A **notification line**
  (a timestamp with no sender) is counted the same way: the report after
  the import lists its line number so the count can be checked in the
  export, and what it said is neither stored nor returned. Those numbers
  are in the report on screen only; they are not written to
  `import_run_items`.
- **Date order** is read from the file's own unambiguous dates; if the file
  has none, day-first applies and the report says so. Pick *Month first* on
  the form for a phone that writes `m/d/y`.
- **One upload is capped at about 128 MB** — since 2026-12-07 by the
  proxy, and below that by the server's request-body limit; either is
  below the importer's own 300-file / 25 MB-per-file rules. The
  browser says so on `413`. Split the media over several uploads of the
  same export; each re-import only adds the files still missing. The
  importer's own size rules cannot be enforced ahead of that limit: they
  are per part, and a part's size exists only after the multipart body has
  been parsed. The app asks for the session ahead of the parse on every
  authed route that is not a GET — this upload included — and since
  2026-12-07 the proxy no longer buffers a body first, so from the
  internet a request without a session is refused within milliseconds.
  See `docs/PROD_STATUS.md`, "Chat-export import".
- Reports live in `import_runs` / `import_run_items` (counts, reasons, line
  numbers) and are listed by `GET /api/import/runs`.

Verified against synthetic fixtures only; the first real export is the
test that matters.

## 12. Still open

1. `wac.service` unit file is a systemd user unit (`~/.config/systemd/user/wac.service`,
   `WorkingDirectory=/home/opc/wac`, `EnvironmentFile=/home/opc/wac/.env`,
   `Restart=on-failure`); whether it becomes a Quadlet per design §7 #10
   is still open. Reboot test (GOWA → app start order) still to do.
2. Scheduler implementation and the confirmed timings from §8 —
   **needs operator approval** (CLI hooks exist, no cron created).
3. Daily backup cron — **needs operator approval**; startup backup +
   manual download are the cover until then (§4.4).
4. The exact GOWA status-check command/endpoint used by the app.
5. Digest model/provider, cost, token budget, chunk size (Gate 1) —
   digest generation stays out of scope until then.
6. Media storage quota and retention (design §7 #13).
7. Backup retention period and off-host copy destination (design
   §7 #9).
8. Restore rehearsal per §5 on a copy (not on the live file), and the
   GOWA disconnect drill.
