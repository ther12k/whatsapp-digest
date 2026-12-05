# Prod status

Deployed on ther12k at `wac.rizeva.my.id` (port 3002, `wac.service` user
unit), schema v7. Verified 2026-12-05:

- NPM proxy host id 27 is behind access list 1 `wac-basic-auth`; requests
  without credentials get `401`. The app's own session login sits behind it.
- The served bundle is the sanitized build — no message bodies, JIDs, or
  participant names.
- `/api/health` is reachable only behind Basic Auth and discloses
  reachability only (no store path, row counts, or upstream URL).
- `/api/*` data routes require a session; unauthenticated calls get `401`.

One thing is **not** done and should not be assumed live:

- **Scheduling.** No cron/systemd timer exists for the 3h sync or the daily
  backup. They run only when invoked by hand.

See `docs/RUNBOOK.md` for the operational detail.
