# `@supacloud/js`

`@supacloud/js` is the official SupaCloud platform SDK built on top of `@supabase/supabase-js`.

It exists for one reason: SupaCloud now has platform semantics that go beyond stock Supabase transport primitives, and business apps should not have to reimplement that glue repeatedly.

Examples:

- background task enqueue
- task detail and retry APIs
- task cancellation
- Realtime status subscription with polling fallback
- task lifecycle webhook correlation metadata
- message queue send / receive / ack / release / fail / retry APIs
- service-role-only durable workflow execution
- project-aware management API routing
- project OAuth/OIDC migration and OAuth client management

## Design Goal

`@supabase/supabase-js` should keep owning:

- auth
- database
- storage
- Realtime transport
- standard Edge Function invocation

`@supacloud/js` should own:

- SupaCloud task semantics
- control-plane task APIs
- platform-specific task observation and fallback behavior
- durable workflow RPC types and worker operations

In short:

- `supabase-js` is the transport and data SDK
- `@supacloud/js` is the platform enhancement layer

`client.tasks.submit(...)` assumes the invoked function path is already covered by the project's `background_routes`.
That keeps frontend calls compatible with strict CORS gateways without any special async headers.

## Package Shape

Current entrypoint:

```ts
import { createSupaCloudClient } from "@supacloud/js";
```

Current first-class API surface:

- `createSupaCloudClient(...)`
- `client.tasks.submit(...)`
- `client.tasks.get(...)`
- `client.tasks.list(...)`
- `client.tasks.cancel(...)`
- `client.tasks.retry(...)`
- `client.tasks.wait(...)`
- `client.tasks.subscribe(...)`
- `client.functions.invokeBackground(...)`
- `client.queue(name).send(...)`
- `client.queue(name).sendBatch(...)`
- `client.queue(name).read(...)`
- `client.queue(name).receive(...)`
- `client.queue(name).pop(...)`
- `client.queue(name).archive(...)`
- `client.queue(name).ack(...)`
- `client.queue(name).delete(...)`
- `client.queue(name).release(...)`
- `client.queue(name).list(...)`
- `client.queue(name).listArchived(...)`
- `client.queue(name).listFailed(...)`
- `client.queue(name).get(...)`
- `client.queue(name).fail(...)`
- `client.queue(name).retry(...)`
- `client.queue(name).stats(...)`
- `client.queue(name).getSettings(...)`
- `client.queue(name).updateSettings(...)`
- `client.queues.list/create/drop(...)`
- `client.workflows.start/claim/advance/complete/retry/fail/cancel/get/events(...)`
- `client.auth.oauthServer.getStatus()`
- `client.auth.oauthServer.migrateToOidc()`
- `client.auth.oauthServer.getDiscovery()`
- `client.auth.oauthServer.getJwks()`
- `client.auth.oauthServer.buildAuthorizeUrl()`
- `client.auth.oauthClients.list()/create()/get()/update()/delete()/regenerateSecret()`

Core queue message operations follow the official Supabase Queues `pgmq_public` RPC API. `client.queues.*`, queue metrics, purge, settings, diagnostics, and `release` are SupaCloud management extensions. See [Queues PGMQ Migration Guide](./queues-pgmq-migration.md).

## Example

```ts
import { createClient } from "@supabase/supabase-js";
import { createSupaCloudClient } from "@supacloud/js";

const supabase = createClient("https://api.example.com", "anon-key");

const supacloud = createSupaCloudClient({
  supabase,
  managementApiUrl: "https://admin.example.com",
  projectRef: "77az24zz7p",
});

const task = await supacloud.tasks.submit("aorist-ai/generate/crop", {
  body: { image_id: "img_123" },
  timeoutSec: 300,
  retries: 2,
  idempotencyKey: "crop-img_123-v1",
  correlationId: "workflow-run-123",
  businessTaskId: "aorist-task-123",
  metadata: {
    workflow_id: "workflow-123",
    billing_subject: "user-123",
  },
});

const finalTask = await task.wait();
console.log(finalTask.status);
```

## AoristCross-Style Integration

For frontends that currently hand-roll:

- `functions.invoke(...)`
- task polling
- task cancellation
- Realtime fallback state

the migration shape is:

```ts
import { createSupaCloudClient } from "@supacloud/js";

const supacloud = createSupaCloudClient({
  supabase,
  managementApiUrl: "https://admin.aorist.net",
  projectRef: "77az24zz7p",
});

const task = await supacloud.tasks.submit("aorist-ai/generate/crop", {
  body: payload,
  idempotencyKey: `crop-${assetId}-v1`,
  timeoutSec: 300,
  retries: 2,
  correlationId: workflowRunId,
  businessTaskId: localTaskId,
  metadata: {
    workflow_id: workflowId,
    billing_subject: userId,
  },
});

const subscription = task.subscribe({
  onUpdate(snapshot) {
    store.applyTaskUpdate(snapshot);
  },
  onStateChange(state) {
    store.connectionState = state;
  },
});
```

This removes the need for each product codebase to keep its own:

- `invokeAsync(...)`
- `waitForTask(...)`
- `cancelTask(...)`
- `CHANNEL_ERROR -> polling` fallback logic

## Realtime Strategy

`client.tasks.subscribe()` is intentionally resilient:

1. try Supabase Realtime on `public.tasks`
2. if the channel becomes unavailable, switch to polling
3. keep task UX alive even when Realtime is degraded

This is important because task correctness should not depend on websocket health.

## Task Lifecycle Webhook

SupaCloud keeps platform execution state in `project_tasks` and internal mirror tables. Product databases can keep their own business tables such as `public.tasks`; they should sync by lifecycle events instead of adopting the platform mirror schema.

Register a project webhook from a trusted backend:

```http
POST /v1/projects/:ref/task-events/webhook
Authorization: Bearer <management-token>
Content-Type: application/json

{
  "url": "https://app.example.com/supacloud/task-events",
  "secret": "shared-hmac-secret"
}
```

Webhook calls contain:

```json
{
  "events": [
    {
      "event_type": "task.succeeded",
      "task_id": "tsk_123",
      "project_ref": "77az24zz7p",
      "task_type": "edge_function",
      "function_slug": "aorist-ai/generate/crop",
      "attempt": 1,
      "max_attempts": 3,
      "status": "succeeded",
      "error": null,
      "correlation_id": "workflow-run-123",
      "business_task_id": "aorist-task-123",
      "metadata": {
        "workflow_id": "workflow-123",
        "billing_subject": "user-123"
      },
      "timestamp": "2026-05-24T00:00:00.000Z"
    }
  ]
}
```

If a secret is configured, SupaCloud signs the JSON body with `X-SupaCloud-Signature: sha256=<hmac>`. Consumers should verify the HMAC, then update their own business tables by `business_task_id` or `correlation_id`.

Lifecycle event types:

- `task.created`
- `task.running`
- `task.succeeded`
- `task.failed`
- `task.retry_scheduled`
- `task.dead_lettered`
- `task.cancelled`

## Message Queues

Queues are project-scoped and built on the Supabase Queues/PGMQ foundation.
Queue names may contain lowercase letters, numbers, `_`, and `-`, and are encoded by the SDK.
Delivery is at-least-once: consumers must make business side effects idempotent.

Producer:

```ts
const queue = supacloud.queue("emails");

const message = await queue.send(
  {
    to: "user@example.com",
    template: "welcome",
  },
  {
    sleepSeconds: 10,
  },
);
```

PGMQ messages are plain JSON payloads. Put trace IDs, correlation IDs, business
IDs and metadata inside the payload or in the application's own command/outbox
records. Queue settings govern consumer retry for governed workers; they are not
stored per message. For enqueue deduplication, use the explicit extension:

```ts
await queue.sendIdempotent(
  {
    operationId: "email-job-123",
    to: "user@example.com",
    template: "welcome",
  },
  "email-job-123",
  { sleepSeconds: 10 },
);
```

`sendIdempotent` deduplicates enqueue submission for the same tenant-local job
key and input. It does not make business execution exactly-once.

Consumer:

```ts
const leased = await queue.receive({ visibilityTimeoutSec: 60 });

if (leased) {
  try {
    await sendEmail(leased.payload);
    await queue.ack(leased.id);
  } catch (error) {
    await queue.release(leased.id, {
      delayMs: 30_000,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
```

Failure and archive inspection:

```ts
await queue.fail(leased.id, { error: "template_missing", deadLetter: true });

const failed = await queue.listFailed(100);
await queue.delete(failed[0].id);
```

`fail()` is a compatibility alias for PGMQ `archive`: the message leaves the live
queue and can be inspected through `listArchived()` / `listFailed()`. PGMQ does
not store a separate failure reason or failed state. Operators can replay
selected archived messages through the management API's DLQ replay endpoint;
the deprecated `retry()` compatibility method is not a supported replay path.
The optional `release(..., { error })` value is caller-facing diagnostic context
for the release request; PGMQ stores the original message and visibility time,
not that error string.

Operations:

```ts
const messages = await queue.list({ status: ["pending", "leased"], limit: 50 });
const stats = await queue.stats();

const settings = await queue.getSettings();
await queue.updateSettings({
  max_in_flight: settings.max_in_flight,
  default_visibility_timeout_sec: 120,
  max_attempts: 5,
  rate_limit_per_minute: 1200,
});
```

Queue settings:

- `max_in_flight`: consumption concurrency/batch bound for this queue. SupaCloud governed workers use it as process-local concurrency, and the Management API receive endpoint also uses it as the maximum batch count for one receive call.
- `default_visibility_timeout_sec`: default lease timeout used by `createGovernedQueueWorker` and the Management API receive endpoint when no override is passed
- `max_attempts`: default total attempt budget used by SupaCloud governed workers
- `rate_limit_per_minute`: process-local consumption pacing used by SupaCloud governed workers

These settings do not change PGMQ itself and are not a distributed producer
quota or cross-process exact in-flight lock. Applications using compiled Jobs
can compose them into the recommended governed worker path with
`createGovernedQueueWorker`:

```ts
import { createGovernedQueueWorker } from "@supacloud/elysia";

const composed = await createGovernedQueueWorker({
  queue,
  modules,
  decodeClaim: message => {
    const payload = message.payload as { jobName: string; input: unknown };
    return {
      id: String(message.msg_id),
      job: payload.jobName,
      payload: payload.input,
      attempt: message.read_ct ?? 1,
    };
  },
  messageId: claim => claim.id,
  mapClaim: claim => ({
    id: claim.id,
    jobName: claim.job,
    input: claim.payload,
    attempt: claim.attempt,
  }),
});

await composed.worker.start();
```

The factory reads `queue.getSettings()` once when it is created. It applies
`max_attempts`, `max_in_flight`, `default_visibility_timeout_sec` and
`rate_limit_per_minute` inside that worker process: early failures are released with a retry delay, terminal failures are
archived through the queue failure operation, and acknowledgement receipts keep
their platform type. This is application worker governance, not a managed
platform worker service or a distributed quota. Updating queue settings does
not mutate an already-created worker; stop it and create a replacement with the
new settings during the normal deployment/restart flow.

Terminal queue states should be treated like task states: archived/dead-lettered
and deleted messages are not in-flight.

## Durable Workflows

`client.workflows` coordinates code-defined, linear steps through the project's PostgreSQL and PGMQ runtime. The workflow RPCs accept only `service_role`, so construct this client in a trusted server or worker process and never expose the key to browser or mobile code.

```ts
import { createClient } from "@supabase/supabase-js";
import { createSupaCloudClient } from "@supacloud/js";

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
);
const supacloud = createSupaCloudClient({
  supabase,
  managementApiUrl: process.env.SUPACLOUD_MANAGEMENT_URL!,
  projectRef: process.env.SUPACLOUD_PROJECT_REF!,
});

await supacloud.workflows.start({
  runId: crypto.randomUUID(),
  workflowName: "invoice.issue",
  workflowVersion: "1",
  firstStepKey: "validate",
  input: { invoiceId: "inv-123" },
});

const claim = await supacloud.workflows.claim({
  workerId: "invoice-worker-1",
  visibilityTimeoutSeconds: 300,
});

if (claim?.status === "claimed") {
  await supacloud.workflows.complete({
    stepId: claim.stepId,
    messageId: claim.messageId,
    attempt: claim.attempt,
    workerId: claim.workerId,
    runOutput: { invoiceId: "inv-123" },
  });
}
```

The typed operations are `start`, `claim`, `advance`, `complete`, `retry`, `fail`, `cancel`, `get`, and `events`. Mutations can be replayed with the same request after a lost response. PostgreSQL message IDs, event cursors, and row versions remain decimal strings to preserve the full `bigint` range. Treat SQLSTATE `40001` from `claim` as transient contention and retry it.

See [Durable Workflows](./durable-workflows.md) for execution semantics, security boundaries, rollback guidance, and the DBOS comparison.

## OAuth/OIDC Helpers

`client.auth.oauthServer` handles project-scoped OAuth 2.1 / OIDC migration, discovery, and client registration workflows.

The SDK stays account-isolated. It does not let callers supply a global account scope; it forwards the normal Management API Bearer token and the server decides project access.

## Why This Package Exists

Without `@supacloud/js`, every frontend ends up hand-writing the same glue:

- browser-safe background route invocation
- task status polling
- cancel/retry fetches
- Realtime-to-polling fallback
- project ref and management API URL wiring

That is exactly the kind of platform contract that should live in one maintained SDK instead of leaking into every product codebase.
