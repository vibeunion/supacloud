# Scheduled Functions

Scheduled Functions run a tenant Edge Function on a cron expression without the
tenant writing `pg_cron` + `pg_net` SQL. This page is the contract: what a
schedule is, what each field means, how an occurrence becomes a run, and which
mature system each decision came from.

## Producer and consumer are separate

A schedule does not execute anything. It is a producer that records one
occurrence, and a consumer picks that occurrence up and invokes the function.

```
cron expression ──► scheduled_jobs (next_run_at, projected desired state)
                        │  compare-and-swap advance
                        ▼
                 scheduled_function_runs (one row per occurrence)
                        │  claim: FOR UPDATE SKIP LOCKED + lease
                        ▼
                 edge runtime (foreground lane or background lane)
                        │
                        ▼
              succeeded / retry_scheduled / dead_lettered / skipped
```

Two properties follow from that shape and are not negotiable:

- **An occurrence is identified by `(project_ref, schedule_id, scheduled_for)`**
  and is unique. Any number of Management API instances, ticks, or backfills may
  race for it; only one row exists.
- **Delivery is at-least-once.** A run is retried when it fails, and a run whose
  lease expires is reclaimed. Handlers must be idempotent.

`docs/background-functions.md` covers the task queue that long-running work
uses; this page covers the schedule that feeds it.

## API surface

All routes are under `/v1/projects/:ref/scheduled-functions` and require project
or admin auth.

| Route | Purpose |
| --- | --- |
| `GET /` | List schedules with their public contract |
| `POST /` | Create a schedule (`request_id` makes the write idempotent) |
| `PATCH /:scheduleId` | Update a schedule (`expected_updated_at` is optimistic concurrency) |
| `DELETE /:scheduleId` | Remove a schedule |
| `POST /:scheduleId/trigger` | Run one occurrence now through the same ledger |
| `GET /:scheduleId/runs` | Run history: status, attempt, http status, `error_class`, error |
| `POST /:scheduleId/runs/:runId/redrive` | Requeue a `dead_lettered` or `skipped` run |
| `POST /:scheduleId/backfill` | Enqueue the occurrences in `[from, to]`, bounded by `max_runs` |
| `GET /delayed` | List pending one-shot delayed jobs |
| `POST /delayed` | Enqueue a one-shot invocation, idempotent by `idempotency_key` |
| `DELETE /delayed/:jobId` | Cancel a pending one-shot job |

Every mutating route is idempotent under its `request_id`/`idempotency_key`, and
every schedule mutation carries a revision (`updated_at`) so two operators
cannot silently overwrite each other.

## Schedule contract

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `id` | UUIDv4 | generated | Stable schedule identity; also the ledger key |
| `name` | string (1..120) | required | Human label, unique per project |
| `slug` | string (1..128) | required | Target Function; unique per project |
| `cron` | 5-field expression | required | Bounded `*`, ranges, steps, comma lists |
| `method` | `GET` / `POST` | required | Invocation verb |
| `body` | JSON object | none | ≤ 1 MiB after serialization |
| `headers` | string map | none | Platform headers cannot be overridden |
| `enabled` | boolean | `true` | `false` stops firing without deleting history |
| `timezone` | IANA identifier | `UTC` | Cron evaluation zone |
| `timeout_seconds` | integer 1..300 | `60` | One invocation's wall-clock budget and run lease |
| `overlap_policy` | `skip` / `buffer_one` / `allow` | `allow` | What a firing occurrence does when earlier runs are unfinished |
| `max_attempts` | integer 1..10 | `3` | Retry budget for one occurrence |
| `misfire_policy` | `skip` / `fire_once` / `catch_up` | `fire_once` | What happens to an occurrence missed while the scheduler was down |
| `misfire_grace_seconds` | integer 10..86400 | `300` | How late an occurrence may start and still count as on time |
| `max_catch_up` | integer 1..50 | `5` | Upper bound on occurrences recovered by `catch_up` |

Values outside these ranges are rejected at the API boundary, and an invalid
stored value normalizes to the default rather than running with a surprising
budget.

### Occurrence identity and backfill

`scheduled_for` is the bucket that identifies the occurrence: the scheduled
minute for a cron schedule, the target instant for a delayed job. Backfill
re-enqueues occurrences in that same identity space, so a backfill can never
duplicate a run the scheduler already owns — it either inserts the missing
occurrence or reports `duplicate`.

### Overlap policy

`overlap_policy` is evaluated when an occurrence is enqueued, not when it is
executed:

- `skip` — enqueue only when the schedule has no unfinished run
  (`pending`, `running`, `retry_scheduled`). The skipped occurrence is kept in
  the ledger with `error = overlap_skipped_(skip)`.
- `buffer_one` — allow one unfinished run plus one queued behind it.
- `allow` — never look at the backlog (the default, because `catch_up` relies on
  enqueueing several occurrences at once).

`buffer_one` is the right setting for a queue-draining worker: it keeps the
pipeline full across a slow invocation without piling up a backlog it cannot
serve. `skip` is the right setting for a worker that must never run twice
concurrently.

`docs/background-functions.md#scheduled-functions` describes the execution lanes
and budgets that a run is dispatched to.

### Failure classification and alerting

A failed run keeps two fields: the bounded message in `error`, and a closed
`error_class` that says who owns the failure. Classification is mechanical
because it decides both whether a redrive can help and whether anyone should be
paged.

| `error_class` | Owner | Typical source |
| --- | --- | --- |
| `auth_rejected` | project | 401/403 from the function or its gateway |
| `function_not_found` | project | 404 — wrong slug or undeployed version |
| `payload_rejected` | project | 400/413/422 from the function |
| `rate_limited` | project | 429 — the function throttled itself |
| `function_error` | project | 5xx raised while the function ran |
| `target_timeout` | network | 408/504 or a timed-out invocation |
| `target_unreachable` | network | refused/reset/DNS failure or a blocked egress port |
| `platform_internal` | platform | project missing, invalid config, ledger unavailable |
| `lease_expired` | platform | the claim was reclaimed before completion |
| `unknown` | — | nothing matched; treat as a gap in this table |

A run that exhausts `max_attempts` becomes `dead_lettered` and is forwarded to
the project's existing error groups (`source = management_api`,
`service = scheduled-functions`), with the classification, the HTTP status, and
the number of consecutive dead-lettered occurrences in the event context.
Project-caused classes are recorded at `warning`, so a project's own 404 does not
page an operator while still appearing in the group list; the transport and
platform classes are `error` and respect the project's
`error_alerts.min_level` / `cooldown_seconds`.

Two deliberate properties:

- **No second ledger or notification pipeline.** `scheduled_function_runs`
  remains the only record of what happened, and `ErrorTrackingService` keeps
  dedupe, grouping, the webhook and the cooldown. The reporter throttles to one
  report per schedule and class per 15 minutes.
- **Stalled schedules are reported separately.** A schedule whose projection
  (`scheduled_jobs.next_run_at`) stops advancing produces no run at all, so no
  dead letter exists to alert on. The scheduler tick reports such a schedule once
  per cooldown (`ScheduledFunctionStalled`) when its next occurrence is more than
  its misfire grace plus 15 minutes overdue.

## How this maps to mature systems

SupaCloud adopts the established contract instead of inventing one. Each row is
a decision already made by a widely deployed scheduler or queue.

| Concern | SupaCloud | Reference behaviour |
| --- | --- | --- |
| Schedule definition | `cron`, `timezone`, `body`, `headers`, `enabled` | Supabase `cron.schedule()` stores exactly this in `cron.job`; Quartz `CronTrigger` carries zone + misfire instruction |
| Config vs run history | `scheduled_function_runs` ledger | Oban `oban_jobs`, River `river_job`, pg-boss `job`, Graphile Worker `_private_jobs`: config and executions are separate tables |
| Occurrence identity | unique `(project_ref, schedule_id, scheduled_for)` | Cloudflare Cron triggers are one event per fire; Oban/River unique jobs key on args + period |
| Claiming | `FOR UPDATE SKIP LOCKED` + lease + `locked_by` | Graphile Worker, pg-boss and River all claim with `SKIP LOCKED`; SQS calls the same idea a visibility timeout |
| Lease vs execution | lease = `timeout_seconds` + 30s | SQS visibility timeout must exceed consumer work time; Oban/River hold a job while its worker runs |
| Retry | bounded attempts, 60s/300s/1800s backoff, `dead_lettered` terminal state | SQS `maxReceiveCount` + DLQ, EventBridge Scheduler `RetryPolicy`, Oban `max_attempts` |
| DLQ redrive | `POST /runs/:runId/redrive` resets attempt and requeues | SQS `StartMessageMoveTask`, EventBridge `DeadLetterConfig` |
| Failure classification | ledger `error_class` (owner: project / network / platform) drives alert level | SQS `ApproximateReceiveCount` metrics, Oban `state` + telemetry, Temporal `ApplicationFailure.type` |
| Missed occurrences | `misfire_policy` + `misfire_grace_seconds` + `max_catch_up` | Quartz misfire instructions, Temporal `catchup_window` |
| Overlap | `overlap_policy` | Temporal `SchedulePolicies.overlap` (SKIP / BUFFER_ONE / BUFFER_ALL / CANCEL_OTHER), Quartz `@DisallowConcurrentExecution`, Inngest `concurrency` |
| Execution budget | `timeout_seconds`, lane selection | Cloudflare Queues `max_batch_timeout`, SQS visibility timeout, EventBridge `MaximumEventAgeInSeconds` |
| Pause | `enabled: false` keeps the schedule and its history | EventBridge Scheduler `State`, Temporal pause/unpause |
| Trigger now | `POST /:scheduleId/trigger` | Temporal `trigger`, EventBridge one-time schedule |
| Backfill | `POST /:scheduleId/backfill` with `max_runs` | Temporal backfill, Airflow `backfill` |
| Optimistic concurrency | `expected_updated_at` | Temporal `Schedule.Update` with conflict token, Kubernetes `resourceVersion` |
| Idempotent create | `request_id` / `idempotency_key` | Stripe-style idempotency keys, Temporal `request_id` |

### Deliberate non-goals

- **No `buffer_all` overlap policy.** A CRON schedule with an unbounded backlog
  is a queue with no backpressure; use `buffer_one` and a larger
  `timeout_seconds`, or drain a batch inside one invocation.
- **No per-occurrence `max_in_flight` across schedules.** The dispatch pool is
  bounded globally (`SUPACLOUD_SCHEDULER_POLL_MS`, 10 runs per tick, 4 in
  parallel). Per-project fairness is a separate concern from schedule overlap.
- **No runtime pointcuts or second scheduler.** The projection
  (`scheduled_jobs`) is the only desired-state cache, and every write still goes
  through the run ledger.
- **A budget is not a throughput target.** `timeout_seconds` is an upper bound.
  A schedule that needs more wall-clock time than its lane allows must split the
  work into bounded, resumable invocations instead of holding one invocation
  open.