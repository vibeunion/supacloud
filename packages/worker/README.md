# SupaCloud Worker

Optional, private process integration with the published `@pgflow/edge-worker`
and `@pgflow/dsl` 0.16.0 packages. Not yet a published or deployed platform
service. This package does not reimplement polling, retry, concurrency, queue
acknowledgement or DAG execution.

## Optional Document Conversion

The independent `@supacloud/worker/document-conversion` entry point provides a
default-off, project-bound Collabora Online adapter for DOCX/XLSX to PDF.
It does not install an engine, start a worker or change existing exports.
See [configuration and acceptance](../../docs/image-service-imgproxy-compatibility.zh-CN.md)
and `examples/document-conversion-worker.ts` for the authorization/private
artifact integration boundary. Run `bun run test:document-conversion` for
focused local transport tests; real document layout acceptance is separate.

## Optional Legacy Office Conversion

The independent `@supacloud/worker/office-conversion` entry point provides a
default-off Rust/`office_oxide` adapter for `.doc`/`.xls`/`.ppt` to
`.docx`/`.xlsx`/`.pptx`. It uses a short-lived helper process, not a native
Node binding or a daemon. Build/install it explicitly with
`scripts/build_supacloud_office.sh` and `scripts/install_supacloud_office.sh`;
the Worker still owns queue authorization, idempotency and private artifact
publication. See [configuration and acceptance](../../docs/image-service-imgproxy-compatibility.zh-CN.md)
and `examples/office-conversion-worker.ts`.

## Optional OpenXML Template Processing

The independent `@supacloud/worker/openxml-template` entry point provides a
default-off pure-Rust (`supacloud-openxml-helper` in `crates/office-converter`)
adapter for high-fidelity `.docx`/`.xlsx`/`.pptx` template filling, validation,
sanitization, extraction, and `.xlsx` export. It uses a short-lived static
helper process built in CI (zero `.NET` runtime required on hosts); the Worker
still owns queue authorization, idempotency and private artifact publication.
See [configuration and acceptance](../../docs/image-service-imgproxy-compatibility.zh-CN.md)
and `examples/openxml-template-worker.ts`. Run `bun run test:openxml-template`
for focused local adapter tests.

## Resource Delivery

Use the optional `@supacloud/worker/delivery` entry point to bootstrap a queue
worker from explicit environment limits. `bun run delivery:render` renders a
dedicated Linux systemd unit with CPU/memory/process limits; it does not install
or start it. `bun run performance:check` evaluates supplied baseline/mixed-load
measurements, not synthetic capacity claims. See
[`worker-resource-delivery.md`](../../docs/edge-runtime-guide.md) for
manifests, deployment/readback, rollback and the unaccepted live gates.
The companion [runtime recipes](../../docs/edge-runtime-guide.md) include
health/metrics, optional native Go and scriptc runtimes, and delivery
verification. Managed admission and report export are documented in
[`worker-execution-groups.md`](../../docs/edge-runtime-guide.md).

## Managed Execution Groups

Managed execution groups add versioned routing, bounded resources, atomic
admission and a report-export integration sample. See
[`worker-execution-groups.md`](../../docs/edge-runtime-guide.md) for the
systemd backend, operator budgets, migration/grants, limits and local acceptance.
Publication of this package is not a production capacity claim.

## Ownership

- Application HTTP/RPC: authenticate, authorize the entity, validate revision,
  commit the business intent and return an operation receipt.
- `@supacloud/js`: existing remote task/queue/workflow protocol clients.
- `@supacloud/worker`: start a project-scoped, dedicated Node/Bun worker process.
  Delivery also supports opt-in native Go and scriptc Worker executables under
  the same supervisor and resource contract.
- pgflow: queue or native Flow execution, retry scheduling and worker lifecycle.
- Domain commands: side-effect idempotency, artifact storage, business state.

Do not add this package to the browser SDK, management API request process,
or the SupaCloud request-scoped Edge Runtime. Upstream installs process signal
handlers and can exit the process. One project and one queue/flow per process;
after stop/failure, let the process supervisor restart a new process.

## Queue Worker

The adapter exposes policy primitives on the existing PGMQ/Workflow boundary:

- SDK `sendIdempotent` adds `pgmq_public.send_idempotent`. It binds a tenant-local
  `(queue_name, job_key)` to the original JSON input and delay in the enqueue
  transaction. Reusing a key with different input/delay fails. A deduplicated
  receipt does not claim the old job is still pending or completed. Keys and
  their input identity survive archive/delete and require an explicit, reviewed
  administrator retention policy; no automatic cleanup or exactly-once business
  execution is implied. Existing key-only records fail closed rather than invent
  input identity. Official PGMQ RPC contracts are unchanged.
- `serial: true` defaults concurrency and batch size to one **per process**. An
  explicit conflicting concurrency is rejected. This is not a cross-process
  mutex and does not serialize replicas or expired visibility leases.
- `normalizeJobPolicy` uses `maxRetries` (retries after the first attempt, matching
  pgflow); the existing `retryLimit` remains supported with its previous bounds.
  `priority` is handler metadata, not priority dequeue ordering.
- `runTaskListOnce` is a finite local fixture runner, not a database queue drain.
  It reuses the worker's authorization, cancellation and error-redaction boundary.
- `createPgmqWakeup` creates bounded hashed notification channels. The transport
  owns LISTEN registration/connection cleanup; notifications are advisory and
  require polling/reconciliation. Notify only after enqueue commit, register the
  listener before checking for queued work, and never put secrets in a notification.
- `backfillOccurrences` calculates bounded fixed-interval occurrences from an
  explicit `anchor` (Unix epoch by default), so overlapping polling windows retain
  the same scheduled keys. It is not a cron scheduler or timezone/DST engine.
- `createQueueJobMetrics` is explicit instrumentation, not automatically collected
  queue telemetry. Supply `observePending(oldestTimestamp)` from an authoritative
  queue query, or `null` for an empty queue. The age gauge is absent until observed;
  completion counters alone cannot determine the oldest pending message.

```ts
import { createPgflowQueueWorker } from '@supacloud/worker';

const worker = createPgflowQueueWorker({
  projectRef: 'project-a',
  connectionString: process.env.EDGE_WORKER_DB_URL!,
  queueName: 'scw_reports',
  taskKey: 'report.generate',
  concurrency: 4,
  visibilityTimeoutSeconds: 300,
}, {
  decode: decodeReportRequest,
  authorize: authorizeCurrentReportRequest,
  execute: generateReportIdempotently,
});
await worker.start();
// On an application-owned shutdown: await worker.stop().
```

Execution groups may set `shardCount` to create deterministic physical queues.
Use the same `orderingKey` for messages that must remain ordered; unrelated
keys are routed independently. `workerShardQueue()` and `workerShardForKey()`
resolve the queue without exposing physical names to application code.

See `examples/report-worker.ts` for a typed domain integration factory. The
decoder and authorization policy are mandatory. The handler context exposes
project, queue, task, message ID, idempotency key, attempt and shutdown signal,
not database connections, service keys or environment variables. This context
restriction is not a sandbox: handlers are trusted server code.

The already-authorized producer uses the existing queue SDK's `send` method:

```ts
await supacloud.queue('scw_reports').send({
  schemaVersion: 1,
  projectRef: 'project-a',
  taskKey: 'report.generate',
  idempotencyKey: 'report:42:revision:3',
  input: { reportId: '42', revision: '3', sourceFileId: 'file-17' },
});
```

This call is message submission, not durable task result storage. Use the
application command receipt/outbox for atomic business intent and return its
operation ID to the caller. A queue message ID is not a report/task ID.
An idempotency key in the envelope alone does not deduplicate effects.

Only `scw_` queues are accepted to avoid taking over existing platform,
approval or `supacloud_internal_*` queues. Do not run the old queue worker and
pgflow worker against the same queue.

RabbitMQ is an external optional adapter; it is not a
package or deployment dependency of this worker. It uses manual acknowledgements
and the same at-least-once/idempotency contract as PGMQ.

## Native Flow Worker

Use the native DSL rather than a second DSL translating every pgflow feature:

```ts
import { Flow } from '@pgflow/dsl';
import { createPgflowWorker } from '@supacloud/worker';

const flow = new Flow<{ fileId: string }>({ slug: 'scw_report_v1' })
  .step({ slug: 'extract' }, extractText)
  .step({ slug: 'analyze', dependsOn: ['extract'] }, analyzeText);
const worker = createPgflowWorker(flow, {
  projectRef: 'project-a',
  connectionString: process.env.EDGE_WORKER_DB_URL!,
  polling: { minIntervalMs: 25, maxIntervalMs: 1000, idleBackoffFactor: 1.5 },
});
await worker.start();
```

Flow handlers are native upstream handlers, not the queue-envelope wrapper:
they receive upstream resources and must perform their own decoding,
authorization, error redaction and idempotent domain commands. Flow input,
dependencies and results stay under the native pgflow contract. This package
does not make `supacloud.workflows.start()` start a pgflow DAG; that existing
method still targets SupaCloud's linear workflow RPC.

Version flow slugs when execution semantics change. Do not rewrite an active
slug and assume existing runs are isolated from handler changes.

Queue and native Flow workers use the same runtime adaptive polling policy:
empty reads back off to `maxIntervalMs`, while a non-empty read immediately
returns to `minIntervalMs`. The patched upstream poller keeps the handler
context's `pollIntervalMs` numeric; only the internal read loop sees the
provider. This avoids a fixed polling interval under horizontal load without
changing the pgflow queue or retry contract.

## Process And Database Prerequisites

Host environment:

- `SUPACLOUD_PROJECT_REF`: must equal the configured project reference.
- `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`: required by upstream's process
  adapter even for ordinary queue mode. SQL-only workers use a nonprivileged
  placeholder key; never inject a real platform-wide service credential.
- Explicit `connectionString`: credentials for this project's database.
  The operator must verify it and the Supabase URL refer to the same project;
  matching a process label cannot prove database ownership.

Provision the upstream **0.16.0** database migrations and compatible PGMQ first.
Even queue mode uses `pgflow.workers` and worker-management functions. The
full upstream migration set also installs pg_cron/pg_net and references
Supabase Realtime/Vault functions; a plain PGMQ database is insufficient.
Review grants, search paths and scheduled jobs before installation.

Worker startup deliberately does not run DDL. An explicit `db:install` command
installs the pinned upstream migrations and private task projection, with
project binding, checksum receipts, an advisory lock and atomic rollback.
See `../../docs/edge-runtime-guide.md` for dedicated/shared installation and
native Flow least-privilege roles. Process mode uses the external supervisor for restarts;
the installer removes the upstream HTTP worker wakeup job.

## Guarantees And Limits

- Decode/project/task/authorization failures never enter the queue handler.
- Handler errors become bounded codes before reaching upstream retry logs.
  Upstream infrastructure logging needs a separate secret-redaction review.
- Queue mode retries and eventually archives according to upstream policy;
  archive is **not** a SupaCloud task-result record or a new dead-letter API.
- Shutdown is cooperative; cancellation cannot undo an external side effect.
- Leases permit repeat execution. Use idempotent external APIs or a domain
  outbox and reconcile unknown results. Never imply exactly-once effects.
- Queue jobs must fit within their visibility timeout. This adapter adds no
  lease renewal. Long OCR/GPU jobs should submit an external job and poll it in
  later steps, or use a separately verified lease-renewing executor.
- npm 0.16.0 declares numeric PGMQ message IDs, while the database driver can
  return bigint text. The queue boundary accepts exact positive int8 strings
  or safe integers and exposes text without changing upstream settlement IDs.
  Unsafe numeric values are refused; this cannot repair precision already lost
  by a custom database parser. Keep the upstream default int8 text parser.
  Native Flow mode retains upstream ID semantics.
- Artifact URLs, content and secrets do not belong in unbounded queue payloads;
  pass immutable object IDs/revisions and fetch through domain authorization.

Validation: `bun test tests/worker.test.ts` includes strict typing, emitted
artifact checks, pinned-package imports and local boundary/lifecycle tests.
Set `PGFLOW_DATABASE_ACCEPTANCE=1` to additionally exercise the full migrations,
task API projection and actual process kill/restart recovery in a disposable
database. This does not prove Supabase Edge compatibility, OCR throughput,
Realtime network delivery, or production rollout. The package is published for evaluation, not as a production rollout guarantee.
