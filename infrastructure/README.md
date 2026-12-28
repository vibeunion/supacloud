# Platform Infrastructure Units, SLO Rules & Drills (`infrastructure/`)

Production systemd templates, Prometheus/VictoriaMetrics alerting rules, Realtime replication-slot isolation scripts, and PITR restore-drill containers packaged into SupaCloud Linux releases:

- **`infrastructure/systemd/`**: Authoritative systemd service and timer units for `supacloud.service` (`supacloud-platformd`), independent cgroup daemons (`supacloud-opsd.service`, `supacloud-data-gateway.service`, `supacloud-worker-supervisor.service`), `supacloud-edge-gateway.service` (Pingap), `supacloud-edge-runtime.service`, `supacloud-realtime-gateway.service`, `supacloud-image.service`, `supacloud-jit-gateway.service`, `supacloud-victorialogs.service`, per-tenant template units (`supacloud-dataplane@.service`, `supacloud-pipeline@.service`, `supacloud-tenant-user@.service`), and maintenance timers (`supacloud-postrust-watchdog.timer`, `supacloud-task-output-retention.timer`).
- **`infrastructure/monitoring/`**: `supacloud-slo.rules.yml` (and `supacloud-slo.rules.test.yml`) defining the 7 production SLO alerts paired with runbooks in [docs/request-task-tracing.md](../docs/request-task-tracing.md).
- **`infrastructure/realtime/`**: Logical replication slot isolation scripts and explicit `SUPACLOUD_REALTIME_ENGINE=container` rollback helpers.
- **`infrastructure/restore-drill/`**: Isolated container harness for off-host `pgBackRest` and platform logical backup verification drills.

See [docs/platform-operations.md](../docs/platform-operations.md), [docs/observability.md](../docs/observability.md), and [docs/environment-reference.md](../docs/environment-reference.md).
