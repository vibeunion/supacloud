# Observability, VictoriaLogs & Prometheus Metrics

[English](observability.md) | [简体中文](observability.zh-CN.md)

SupaCloud builds log persistence, Prometheus metrics, real-time SSE log tailing, and external log drains directly into the platform without depending on Supabase Analytics or Logflare.

## 1. Observability Stack & Scrape Topology

| Telemetry Surface | Owner & Endpoint | Operational Scope |
| --- | --- | --- |
| **Persistent Logs** | **VictoriaLogs** + in-process & systemd journal collector | Stores structured platform and per-project logs (`database`, `auth`, `rest`, `storage`, `edge_function`, `gateway`); queried via Web Console or `supacloud project logs` |
| **Live Log Tail (SSE)** | `GET /v1/projects/:ref/logs/stream` & `data-gateway` `GET /v1/projects/:ref/tail` | Real-time `text/event-stream` tailing with per-tenant concurrency caps and automatic Bearer/secret redaction |
| **Control & Saga Metrics** | `supacloud-platformd` (`:8080/metrics`) & `supacloud-opsd` (`:9110/metrics`) | `supacloud_management_http_*` RPS/5xx/duration histograms, active `project_mutations` leases, `supacloud_release_saga_*` outcomes, `supacloud_backup_*` freshness, and `supacloud_restore_drill_*` status |
| **Data & Worker Metrics** | `supacloud-data-gateway` (`:9112`), `worker-supervisor` (`:9114/metrics`), `realtime-gateway` (`:4000/metrics`), `image-gateway` (`/metrics`) | `pgredis` L1 hit/miss/evictions, `supacloud_background_*` attempts/failures/queue-wait histograms, `supacloud_worker_pool_workers` quarantine gauges, `supacloud_log_ingestion_delay_seconds`, `supacloud_realtime_lagging_drops_total`, and media render durations |
| **Database & Gateway Metrics** | Pigsty PostgreSQL / Patroni exporters & Pingap metrics | Connection saturation, replication lag, WAL archive freshness, TLS handshakes, and upstream 5xx ratios |

Note: Docker Compose (`docker/self-host`) captures Edge Function and container stdout streams rather than host-level per-tenant `supacloud-postrust@<ref>` systemd unit journals; Grafana is an optional read-only dashboard consumer over VictoriaLogs and Prometheus. Set `SUPACLOUD_METRICS_TOKEN` to require Bearer authentication on `/metrics`, and adapt `infrastructure/monitoring/alertmanager.supacloud.yml.example` for critical/warning webhook routing.

## 2. CLI Log Inspection & Retention Governance

```bash
# Project-scoped log queries (developer CLI)
supacloud project logs --log_type edge_function --limit 100
supacloud project logs --log_type database --limit 50

# Host systemd unit logs & disk-watermark GC preview (operator CLI)
npx @supacloud/admin platform logs --unit edge_runtime --limit 100
npx @supacloud/admin platform gc_plan
```

`supacloud-platformd task-output-retention` and periodic low-disk watermark GC automatically prune expired task-output journals and superseded function artifact generations while preserving active release pointers and audit ledgers.

## 3. External Log Drains

Projects can configure outbound Log Drains through Web Console **Project → Logs → Drains** to forward batched, secret-redacted JSON log records to external SIEM/observability backends:

- **Generic HTTPS Webhook**: Batched NDJSON/JSON `POST` with configurable custom headers and retry backoff.
- **Datadog Logs**: Direct HTTP intake (`ddsource=supacloud`, `service=<component>`, project tags).
- **Grafana Loki**: `/loki/api/v1/push` stream labels (`project_ref`, `log_type`, `level`).
- **Elasticsearch / OpenSearch**: `/_bulk` NDJSON index ingestion.

All outbound Log Drain targets enforce SSRF private/loopback CIDR blocks so tenant drain configurations cannot probe internal localhost daemons (`:9110`, `:9112`, `:9114`, `:2019`).

## 4. Zero-Usage Deprecation Telemetry

Before retiring compatibility shims (such as legacy JWT API keys or storage prefix layouts), monitor Prometheus counters such as `supacloud_legacy_api_key_uses_total` across a full business cycle; see [compatibility-and-deprecation-policy.md](compatibility-and-deprecation-policy.md) and the alert runbooks in [request-task-tracing.md](request-task-tracing.md).
