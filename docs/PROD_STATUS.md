# Prod status

Deployed on ther12k at `wac.rizeva.my.id` (port 3002, `wac.service` user
unit), schema v7. Verified 2026-12-05:

- **No network-level access control.** NPM proxy host id 27 has
  `access_list_id = 0` (access list 1 `wac-basic-auth` exists but is
  detached; `auth_basic` is absent from the generated nginx config). The
  app's own session login is the only gate. Consequence: `/` and
  `/api/health` answer unauthenticated.
- The served bundle is the sanitized build — no message bodies, JIDs, or
  participant names.
- `/api/health` discloses reachability only (no store path, row counts, or
  upstream URL).
- `/api/*` data routes require a session; unauthenticated calls get `401`.
  `/api/messages` returns `404` because it is not a route.

One thing is **not** done and should not be assumed live:

- **Scheduling.** No cron/systemd timer exists for the 3h sync or the daily
  backup. They run only when invoked by hand.

See `docs/RUNBOOK.md` for the operational detail.
