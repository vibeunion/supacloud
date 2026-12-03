# Postrust Runtime Lifecycle

SupaCloud keeps the current per-project Postrust model, but treats each Postrust process as a managed runtime component instead of an unmanaged side effect of project provisioning.

This keeps request-path performance unchanged:

- provisioning still starts Postrust immediately after project creation
- active projects are not idle-paused automatically
- only explicit operator actions, project pause/delete cleanup, and background reconciliation stop or repair units

## State Model

Postrust desired and observed state is stored as dedicated metadata columns on the project record, not inside the JSON project config:

| Column | Example |
|--------|---------|
| `postrust_desired` | `running` |
| `postrust_actual` | `running` |
| `postrust_health` | `healthy` |
| `postrust_port` | `3101` |
| `postrust_last_error` | `null` |
| `postrust_updated_at` | `2026-05-16T00:00:00.000Z` |
| `postrust_last_reconciled_at` | `2026-05-16T00:00:00.000Z` |

Valid desired states:

| Value | Meaning |
|-------|---------|
| `running` | Postrust should be enabled, started, and healthy for the project |
| `stopped` | Postrust should be stopped and disabled for the project |

If no explicit desired state exists, active projects default to `running`; inactive, paused, deleted, or failed projects default to `stopped`.

Observed fields are best-effort operational telemetry:

| Field | Meaning |
|-------|---------|
| `actual` | `running`, `starting`, `stopped`, or `error` |
| `health` | HTTP probe result: `healthy`, `unhealthy`, or `unknown` |
| `port` | resolved tenant Postrust port |
| `last_error` | most recent Postrust-only control/probe error |
| `last_reconciled_at` | last background reconcile write |

## Management API

Postrust can be controlled without touching GoTrue or other project services:

| Method | Endpoint | Effect |
|--------|----------|--------|
| `GET` | `/v1/projects/:ref/services/postrust/status` | Read desired state, actual state, health, port, unit, and last error |
| `POST` | `/v1/projects/:ref/services/postrust/start` | Set desired `running` and start or repair Postrust |
| `POST` | `/v1/projects/:ref/services/postrust/stop` | Set desired `stopped` and stop/disable Postrust |
| `POST` | `/v1/projects/:ref/services/postrust/restart` | Set desired `running` and restart Postrust |
| `POST` | `/v1/projects/:ref/services/postrust/pause` | Alias of stop |
| `POST` | `/v1/projects/:ref/services/postrust/resume` | Alias of start |
| `POST` | `/v1/projects/:ref/services/postrust/status` | Action-style status read for service-control clients |

`rest` is accepted as a compatibility alias for `postrust` in the service-control route.

`GET /v1/projects/:ref/services` and `GET /v1/projects/:ref` include Postrust observability fields alongside the existing Supabase Studio-compatible service status shape.

## Reconciliation

The runtime reconcile worker periodically compares desired state with systemd actual state:

- project missing from metadata but a `supacloud-postrust@*` unit exists: stop runtime cleanup
- project status is not active/creating: stop project runtime
- desired `stopped` but Postrust is running: stop only Postrust
- desired `running` and project is active but Postrust is unhealthy or stopped: prepare config and repair/start Postrust
- no drift: refresh observation fields and `last_reconciled_at`

The worker does not implement idle auto-shrink. That is intentional for the first version because it avoids request-path cold starts and avoids per-tenant access-time tracking complexity.

### Application Permissions

Runtime preparation and the existing-tenant schema maintenance script only ensure
`service_role` has `USAGE` on `public`. They must not grant privileges on all
application tables, sequences, or routines. Application migrations own those
object-level `GRANT` and `REVOKE` decisions; `BYPASSRLS` is not a substitute for
object privileges or authorization through command functions.

This change prevents future runtime maintenance from broadening application
permissions. It does not infer or revoke grants introduced by older releases:
operators must review their application's expected ACLs and restore them through
an explicit forward migration. Keep intentionally authorized RPCs and direct data
access working. New-project bootstrap and branch-restore privilege policies are
separate from this runtime-maintenance change.

## Systemd Units

Postrust remains one physical systemd unit per project:

```bash
systemctl status supacloud-postrust@<project_ref>
```

GoTrue is intentionally separate:

```bash
systemctl status supacloud-gotrue@<project_ref>
```

Postrust-only pause/resume/restart does not stop or restart GoTrue.

## Operational Guidance

Use Postrust-only controls when:

- a project REST endpoint is unhealthy but Auth is healthy
- you changed Postrust config and do not need to restart GoTrue
- a paused/deleted/failed project left a stale Postrust unit behind
- you need status/error evidence before deciding whether to restart the whole project runtime

Use full project runtime controls when:

- both Postrust and GoTrue need regenerated config
- project provisioning, restore, or OAuth/OIDC migration changed shared runtime credentials
- you are cleaning up an entire project
