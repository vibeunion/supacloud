# SLO Alert Runbooks & Request/Task Tracing

[English](request-task-tracing.md) | [简体中文](request-task-tracing.zh-CN.md)

This reference documents end-to-end correlation propagation across HTTP, durable Commands, and background queues, followed by actionable operator runbooks for every alert in `infrastructure/monitoring/supacloud-slo.rules.yml`.

## 1. Correlation & Fencing Propagation

1. **Edge Ingress (`Pingap` -> `data-gateway` / `platformd`)**: Validates incoming W3C `traceparent` and `x-request-id` headers (minting a fresh request ID when absent) and echoes `x-request-id` on every HTTP response and structured error envelope.
2. **Compiled Application & `@Command` Ledger**: `@supacloud/host` binds `requestId`, `traceparent`, and verified identity into `REQUEST_CONTEXT` (and exports OTLP spans when `telemetry` is mounted). `@Command` commits the correlation ID atomically inside `supacloud_commands.execution_receipts` and `execution_audit`.
3. **Async Tasks, Cron & Outbox (`worker-supervisor`)**: `202 Accepted` background admissions, PGMQ messages, `scheduled_function_runs`, and `webhook_deliveries` carry `correlation_id`, attempt index, and monotonic `fencing_token` values into `JOB_CONTEXT` and VictoriaLogs fields.

## 2. Prometheus SLO Incident Runbooks

<a id="management-errors"></a>
### Management Errors (`#management-errors`)

- **Trigger**: 5xx error ratio on `supacloud-platformd` or `supacloud-opsd` exceeds SLO budget.
- **Triage & Recovery**:
  1. Run `npx @supacloud/admin status` and `npx @supacloud/admin platform logs --unit supacloud --limit 100`.
  2. Verify metadata PostgreSQL availability and disk headroom (`df -h /pg/data /var/lib/supacloud`).
  3. Inspect `project_mutations` for blocked `outcome_unknown` or expired fencing leases before re-issuing failed control-plane writes.

<a id="management-latency"></a>
### Management Latency (`#management-latency`)

- **Trigger**: Control-plane P95/P99 HTTP duration exceeds threshold.
- **Triage & Recovery**:
  1. Distinguish metadata DB lock contention (`pg_stat_activity` waiting queries) from long Release Saga steps (`postrust_schema_synced` or candidate preheating in `supacloud-opsd :9110`).
  2. Confirm live tenant traffic on `supacloud-data-gateway` (`127.0.0.1:9112`) and Postrust (`:310x`) remains unaffected.

<a id="background-failures"></a>
### Background Failures (`#background-failures`)

- **Trigger**: Elevated failure, quarantine, or `dead_lettered` rate in `supacloud-worker-supervisor` (`:9114`).
- **Triage & Recovery**:
  1. Pull function error logs via `supacloud project logs --log_type edge_function --limit 100`.
  2. Check whether workers were `Quarantined` by `SIGKILL` due to OOM or runaway timeouts, or rejected by `503 COMPAT_EPOCH_RETIRED` / egress host blocks.
  3. Deploy the fixed bundle and replay DLQ tasks only after confirming handler idempotency.

<a id="queue-delay"></a>
### Queue Delay (`#queue-delay`)

- **Trigger**: PGMQ oldest unarchived message age or `scheduled_jobs` dispatch lag breaches threshold.
- **Triage & Recovery**:
  1. Inspect `worker-supervisor` active slot utilization and `429` fair-share backpressure counters.
  2. Check `supacloud queue list` for a single tenant monopolizing slow external I/O or holding long PostgreSQL row locks.
  3. Increase worker pool concurrency or split oversized batch jobs into smaller idempotent PGMQ messages.

<a id="backup-freshness"></a>
### Backup Freshness (`#backup-freshness`)

- **Trigger**: Age of the latest verified `pgBackRest` physical backup or `supacloud-opsd` scheduled platform backup exceeds RPO target.
- **Triage & Recovery**:
  1. Check `pgbackrest info`, PostgreSQL `pg_stat_archiver` (`failed_count`), and backup target disk/S3 reachability.
  2. Trigger an immediate verified backup via `npx @supacloud/admin platform create_backup` once repository connectivity is healthy, and confirm the freshness gauge resets.

<a id="restore-failure"></a>
### Restore Failure (`#restore-failure`)

- **Trigger**: Logical restore or automated off-host recovery verification failed schema, checksum, or health validation.
- **Triage & Recovery**:
  1. Keep live DNS/Pingap routes pointed away from any incomplete restore target.
  2. Review the restore receipt deviation log, verify `SECRETS_ENCRYPTION_KEY` parity, PostgreSQL 19 extension versions (`pgvector`, `pgmq`) plus native `pgoutput` logical replication parameters, and S3 object counts, then re-run recovery into a clean database.

<a id="log-ingestion-delay"></a>
### Log Ingestion Delay (`#log-ingestion-delay`)

- **Trigger**: Collector-to-VictoriaLogs write lag or dropped-log counter rises, or external Log Drain queues stall.
- **Triage & Recovery**:
  1. Check VictoriaLogs process health and disk space; run `npx @supacloud/admin platform gc_plan` if retention watermarks are full.
  2. Disable or fix unreachable external Log Drain webhook/Loki/Datadog endpoints returning 4xx/5xx or timing out.

<a id="release-saga-unknown"></a>
### Release Saga Outcome Unknown (`#release-saga-unknown`)

- **Trigger**: `supacloud_release_saga_outcome_unknown_active > 0` for 5 minutes on `supacloud-opsd` (`:9110/metrics`).
- **Triage & Recovery**:
  1. Freeze new releases for the affected project until the original `mutation_id` is reconciled; never force-clear active leases blindly.
  2. Query `GET /v1/projects/:ref/releases/:mutation_id` on `opsd` (`:9110`) and inspect `project_mutations` plus `/var/lib/supacloud` release pointers (`active-release.json`, `.project-release.json`).
  3. Confirm live Postrust schema and Pingap route state, then re-submit reconciliation with the **same** `mutation_id` or execute an explicit operator rollback once observed state matches.

<a id="worker-quarantine"></a>
### Worker Quarantined (`#worker-quarantine`)

- **Trigger**: `supacloud_worker_pool_workers{state="quarantined"} > 0` for 5 minutes on `supacloud-worker-supervisor` (`:9114/metrics`).
- **Triage & Recovery**:
  1. Pull function logs via `supacloud project logs --log_type edge_function --limit 100` and inspect `GET /internal/pool-metrics` on `:9114`.
  2. Identify runaway memory allocations, tight CPU loops, or stuck native handles triggering `SIGKILL` quarantine isolation.
  3. Retire the quarantined slot (`POST /internal/retire-worker`) after deploying a bounded fix and confirm `quarantined` returns to `0`.

<a id="realtime-lagging-drops"></a>
### Realtime Lagging Drops (`#realtime-lagging-drops`)

- **Trigger**: `rate(supacloud_realtime_lagging_drops_total[5m]) > 1` on `supacloud-realtime-gateway` (`:4000/metrics`).
- **Triage & Recovery**:
  1. Inspect active connections and topics at `http://127.0.0.1:4000/healthcheck` and check tenant broadcast frequency.
  2. Narrow overly broad Postgres CDC publications or reduce payload fan-out on noisy channels so slow mobile/browser clients keep up.
  3. If the Rust gateway itself shows abnormal drop growth or stalled `pgoutput` slots across healthy clients, run the Realtime slot & unit recovery procedure in Section 3.

## 3. Top-5 Emergency 3-Command Stop-Bleeding Runbooks

### 1. Realtime `:4000` Fault → `pgoutput` Replication Slot Audit & Gateway Restart

```bash
sudo -u postgres psql -c "SELECT slot_name, plugin, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal FROM pg_replication_slots;"
sudo systemctl restart supacloud-realtime-gateway.service
curl -fsS http://127.0.0.1:4000/healthcheck
```

### 2. Platform Upgrade Observation Timeout Triage

Observation timeout does **not** terminate the background transient systemd unit and does **not** mean the upgrade failed. Inspect before retrying or removing staging directories:

```bash
systemctl list-units 'supacloud-upgrade*' --all --no-pager
sudo journalctl -u 'supacloud-upgrade*' -n 120 --no-pager
ls -la /var/lib/supacloud/upgrade* /run/supacloud* 2>/dev/null || true
```

### 3. Pigsty `pg_hba.conf` Regeneration & `samerole` Lockout Prevention

```bash
sudo -u postgres psql -c "SELECT rolname, member::regrole FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid WHERE r.rolname LIKE 'supa_%' ORDER BY 1;"
PIGSTY_PATH="${PIGSTY_PATH:-$HOME/pigsty}" bash -c 'source ./install.sh && ensure_pigsty_tenant_hba_rule'
curl -fsS -H "Authorization: Bearer $MASTER_TOKEN" http://127.0.0.1:8080/v1/system/cluster-login-audit
```

### 4. Noisy-Neighbor / Runaway Tenant Emergency Throttle & Pause

```bash
npx @supacloud/admin gateway config --project_ref "$PROJECT_REF" --rate_limit_rps 10
npx @supacloud/admin project pause --project_ref "$PROJECT_REF"
curl -fsS http://127.0.0.1:9112/health
```

### 5. Disk Watermark (`> 80%`) Emergency Reclamation

```bash
df -h /pg/data /var/lib/supacloud /var/log
npx @supacloud/admin platform gc_plan && npx @supacloud/admin platform gc_apply
sudo bash scripts/lib/platformd_exec.sh task-output-retention
```
