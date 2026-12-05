# Prod status

Deployed on ther12k at `wac.rizeva.my.id` (port 3002, `wac.service` user
unit), schema v7. Verified 2026-12-05: `/api/health` answers, the served
bundle is the sanitized build (no message bodies, JIDs, or participant
names), and `/api/*` requires a session.

Two things are **not** done and should not be assumed live:

- **Network-level access control.** The RUNBOOK calls for an NPM Basic Auth
  access list in front of this host. The NPM proxy host (id 27) currently has
  `access_list_id = 0`. Application login gates the data, but the login page
  and `/api/health` are reachable by anyone.
- **Scheduling.** No cron/systemd timer exists for the 3h sync or the daily
  backup. They run only when invoked by hand.

See `docs/RUNBOOK.md` for the operational detail.
