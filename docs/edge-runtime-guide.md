# Edge Runtime, Background Functions, Schedules & Realtime Guide

[English](edge-runtime-guide.md) | [简体中文](edge-runtime-guide.zh-CN.md)

SupaCloud separates synchronous low-latency HTTP execution (`@supacloud/edge-runtime`) from durable asynchronous background tasks, cron schedules, webhook delivery (`crates/worker-supervisor`), and Realtime WebSocket streaming (`crates/realtime-gateway`).

## 1. Synchronous Edge Runtime (`@supacloud/edge-runtime`)

Edge Functions execute inside a bounded **Bun Worker Thread Pool** (default `127.0.0.1:9005`). Coordinated host upgrades require external mode (`EDGE_RUNTIME_MODE=external`, managed by `supacloud-edge-runtime.service`); embedded mode inside `supacloud.service` is reserved for single-service evaluation.

### Bundle & Attestation Invariants

- **Zero-Eval Bundle Gate**: `supacloud-compiler bundle-edge` enforces `verifyZeroEval` across bundled application and dependency code (forbidding `eval`, `new Function`, `node:vm`, and dynamic runtime code generation).
- **2-Epoch Compatibility Window (`compat_epoch >= 2`)**: Both `@supacloud/edge-runtime` and `supacloud-worker-supervisor` enforce the `[N-1, N]` sliding floor (`EDGE_RUNTIME_MIN_COMPAT_EPOCH >= 2`), rejecting retired Epoch-1 bundles with `503 COMPAT_EPOCH_RETIRED` and enforcing standard `Response` returns and `redirect: "error"` semantics without legacy coercion shims.
- **Linux `/proc/self/fd` Inode Attestation**: On Linux hosts, `crates/fs-authority` opens activated bundles with `O_NOFOLLOW | O_CLOEXEC`, verifies SHA-256 digests against the authoritative activation record, and workers import directly from `/proc/self/fd/<fd>` so symlink swaps or post-check file replacements fail closed.
- **Per-Function Guardrails**: Enforces wall-clock execution timeouts, `30 MiB` ingress body caps (`data-gateway`), outbound egress host allowlists (`/v1/projects/:ref/egress-policies`), explicit secret allowlists, and `waitUntil` structured draining.

## 2. Asynchronous Background Functions & Task State Machine (`crates/worker-supervisor`)

Long-running work (AI pipelines, report generation, batch imports) runs asynchronously through `supacloud-data-gateway` (`:9112`) and `supacloud-worker-supervisor` (`:9114`):

### Admission & Wire Headers

Trigger asynchronous admission either by matching a configured `backgroundRoutes` pattern on the function (`supacloud edge_functions config --background_routes "/jobs/*"`), calling `@supacloud/js` `supacloud.tasks.invoke(...)`, or sending async invocation headers:

| Header | Direction | Meaning |
| --- | --- | --- |
| `Prefer: respond-async` | Request | Requests asynchronous PGMQ / `project_tasks` admission instead of synchronous HTTP wait |
| `Idempotency-Key` | Request | Deduplicates repeated async admissions within the project task window |
| `202 Accepted` (`{ "taskId", "status": "queued" }`) | Response | Returned immediately by `data-gateway` once the encrypted task row commits |

### Task Lifecycle & DLQ Recovery

```text
queued -> running (fenced attempt in project_task_attempts)
            ├─> succeeded (output & mirror recorded)
            ├─> cancelled (cooperative AbortSignal / operator cancel)
            ├─> queued (exponential backoff retry while attempt < maxAttempts)
            └─> dead_lettered (parked in DLQ when attempt == maxAttempts or non-retryable)
```

- Task payloads at rest are encrypted with `enc:v2:` AES-256-GCM (HKDF-SHA256 + table/column/row AAD; legacy `enc:v1:` envelopes are auto-rewrapped during `init-db`) and decrypted in memory by `worker-supervisor` right before worker dispatch.
- Workers exceeding memory watermarks or uncooperative hard timeouts receive `SIGKILL` and transition the worker slot to `Quarantined` without crashing sibling tenants.
- Progress events stream over WebSocket `/ws/tasks` (`@supacloud/js/task-events`), and terminal transitions optionally emit signed lifecycle webhooks.

## 3. Scheduled Functions, PGMQ Queues & Outbound Webhooks

### Declarative Cron & One-Shot Schedules

```ts
import { Job, Schedule } from "@supacloud/app";
import { Type } from "typebox";

@Schedule({ cron: "0 * * * *", overlapPolicy: "skip" })
@Job({
  name: "billing.reconcileHourly",
  mode: "pgmq",
  idempotency: "required",
  maxAttempts: 3,
  timeoutSec: 120,
  input: Type.Object({ windowIso: Type.String() }),
})
export class ReconcileHourlyJob { /* ... */ }
```

- `@Schedule` + `@Job` declarations compile directly into `supacloud.json` (`backend.schedules`) and converge atomically during `supacloud-opsd` Release Sagas.
- `overlapPolicy` supports `skip` (drop tick if previous run is still active), `queue` (serialize one pending run), and `allow`. Every run is audited in `scheduled_function_runs`.

### PGMQ Static Governance (`SC4048`, `SC4049`, `SC4245`)

- Compiler checks verify `@Job({ queue })` bindings against declared `queueGovernance` topologies (`SC4048`), cross-check ZModel `@@meta("supacloud:outbox", ...)` event schemas—including `[REDACTED]` `@pii` field masking—against consumer job schemas (`SC4049`), and enforce queue governance presence (`SC4245`).

### Verifying Outbound Webhook Signatures (`v1=` HMAC-SHA256)

`worker-supervisor` drains `webhook_outbox` with outbound SSRF private-CIDR blocking and signs deliveries with `x-supacloud-signature: v1=<hex>` and `x-supacloud-timestamp`:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifySupaCloudWebhook(rawBody: string, timestamp: string, signatureHeader: string, secret: string): boolean {
  const expected = `v1=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

<a id="realtime-gateway-model"></a>
## 4. Published Realtime Gateway Model (`crates/realtime-gateway`)

- `@supabase/supabase-js` connects to `wss://<project-api-host>/realtime/v1/websocket`.
- The sole Realtime engine on `:4000` is the pure-Rust **`supacloud-realtime-gateway`** (`crates/realtime-gateway` + `crates/realtime-core`), using built-in PostgreSQL `pgoutput` (`CopyBoth`) streaming logical replication (0 idle SQL QPS, no `wal2json` C plugin) to emit row-free `table_invalidated` Broadcast ticks (paired with `x-supacloud-min-lsn` causal GraphQL/REST refetch), Local-First Shapes (`/realtime/v1/shapes`), `yrs` CRDT rooms (`/realtime/v1/crdt`), private-channel RLS, Broadcast, and Presence.
- Legacy `SUPACLOUD_REALTIME_ENGINE=container` (Elixir OTP rollback) and `postgres_changes` (`realtime.subscription` / `realtime.apply_rls`) are retired; upstream socket close terminates the client socket cleanly with zero fallback to Bun `LISTEN/NOTIFY`.
- Private Broadcast and Presence topics authorize against `realtime.messages` RLS policies in `supa_<ref>`:

```sql
CREATE POLICY "tenant_topic_read" ON realtime.messages
  FOR SELECT TO authenticated
  USING (realtime.topic() LIKE 'org:' || (SELECT auth.jwt() ->> 'org_id') || ':%');
```
