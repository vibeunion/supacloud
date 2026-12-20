import { normalizeJobPolicy, retryDelaySeconds, type JobPolicyInput, type JobRetryPolicy } from "./job-policy.js";
import {
  evaluateNativeOutboxOutcomes,
  planNativeOutboxBatch,
  type NativeOutboxDispatchOutcomeInput,
  type NativeSupervisorClientConfig,
} from "./native.js";

export interface OutboxCloudEventEnvelope {
  readonly specversion: string;
  readonly id?: string;
  readonly type: string;
  readonly source: string;
  readonly subject?: string;
  readonly time?: string;
  readonly data: Readonly<Record<string, unknown>>;
}

/** Row shape matching `public.supacloud_outbox_events` emitted by `@supacloud/db`. */
export interface SupacloudOutboxEventRow {
  readonly id: string | number;
  readonly queue_name: string;
  readonly event_type: string;
  readonly source_table: string;
  readonly record_pk: string;
  readonly tenant_id: string | null;
  readonly actor_id: string | null;
  readonly payload: OutboxCloudEventEnvelope;
  readonly created_at: string;
}

export type OutboxDeliveryStatus = "pending" | "delivered" | "dlq";

export interface OutboxDeliveryRecord {
  readonly eventId: string;
  readonly queueName: string;
  readonly eventType: string;
  readonly status: OutboxDeliveryStatus;
  readonly attempts: number;
  readonly nextAttemptAtIso: string;
  readonly lastError: string | null;
  readonly deliveredAtIso: string | null;
}

export interface ClaimedOutboxItem {
  readonly event: SupacloudOutboxEventRow;
  readonly delivery: OutboxDeliveryRecord;
}

export interface OutboxRelayStore {
  claimDueBatch(options: {
    readonly queueName?: string;
    readonly nowIso: string;
    readonly limit: number;
  }): Promise<readonly ClaimedOutboxItem[]>;
  markDelivered(input: {
    readonly eventId: string;
    readonly nowIso: string;
    readonly attempts: number;
  }): Promise<void>;
  markFailedAttempt(input: {
    readonly eventId: string;
    readonly nowIso: string;
    readonly attempts: number;
    readonly nextStatus: "pending" | "dlq";
    readonly nextAttemptAtIso: string;
    readonly errorMessage: string;
  }): Promise<void>;
  replayDeadLetters(options: {
    readonly queueName?: string;
    readonly eventIds?: readonly string[];
    readonly nowIso: string;
    readonly limit?: number;
  }): Promise<number>;
}

/** Companion DDL tracking delivery attempts and dead-letter state for `public.supacloud_outbox_events`. */
export const OUTBOX_RELAY_STATE_DDL = [
  `CREATE TABLE IF NOT EXISTS "public"."supacloud_outbox_deliveries" (`,
  `  "event_id" bigint PRIMARY KEY REFERENCES "public"."supacloud_outbox_events"("id") ON DELETE CASCADE,`,
  `  "queue_name" text NOT NULL,`,
  `  "status" text NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'delivered', 'dlq')),`,
  `  "attempts" integer NOT NULL DEFAULT 0,`,
  `  "next_attempt_at" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,`,
  `  "last_error" text,`,
  `  "delivered_at" timestamptz,`,
  `  "updated_at" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP`,
  `);`,
  `ALTER TABLE "public"."supacloud_outbox_deliveries" ENABLE ROW LEVEL SECURITY;`,
  `CREATE INDEX IF NOT EXISTS "idx_supacloud_outbox_deliveries_due" ON "public"."supacloud_outbox_deliveries" ("status", "next_attempt_at", "queue_name");`,
].join("\n");

export interface OutboxSqlExecutor {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: readonly TRow[] }>;
}

interface JoinedOutboxClaimRow extends SupacloudOutboxEventRow {
  readonly delivery_status: OutboxDeliveryStatus;
  readonly delivery_attempts: number;
  readonly delivery_next_attempt_at: string;
  readonly delivery_last_error: string | null;
  readonly delivery_delivered_at: string | null;
}

export function createPostgresOutboxRelayStore(executor: OutboxSqlExecutor): OutboxRelayStore {
  return {
    async claimDueBatch(options): Promise<readonly ClaimedOutboxItem[]> {
      const limit = Math.max(1, Math.min(options.limit, 200));
      // Seed missing delivery tracking rows idempotently before claiming with SKIP LOCKED.
      await executor.query(
        `INSERT INTO "public"."supacloud_outbox_deliveries" ("event_id", "queue_name", "status", "attempts", "next_attempt_at")
         SELECT e."id", e."queue_name", 'pending', 0, $1::timestamptz
         FROM "public"."supacloud_outbox_events" e
         LEFT JOIN "public"."supacloud_outbox_deliveries" d ON d."event_id" = e."id"
         WHERE d."event_id" IS NULL
           AND ($2::text IS NULL OR e."queue_name" = $2::text)
         ORDER BY e."id" ASC
         LIMIT $3::integer
         ON CONFLICT ("event_id") DO NOTHING`,
        [options.nowIso, options.queueName ?? null, limit * 2],
      );

      const res = await executor.query<JoinedOutboxClaimRow>(
        `SELECT e."id", e."queue_name", e."event_type", e."source_table", e."record_pk",
                e."tenant_id", e."actor_id", e."payload", e."created_at"::text AS "created_at",
                d."status" AS "delivery_status",
                d."attempts" AS "delivery_attempts",
                d."next_attempt_at"::text AS "delivery_next_attempt_at",
                d."last_error" AS "delivery_last_error",
                d."delivered_at"::text AS "delivery_delivered_at"
         FROM "public"."supacloud_outbox_deliveries" d
         JOIN "public"."supacloud_outbox_events" e ON e."id" = d."event_id"
         WHERE d."status" = 'pending'
           AND d."next_attempt_at" <= $1::timestamptz
           AND ($2::text IS NULL OR d."queue_name" = $2::text)
         ORDER BY e."id" ASC
         LIMIT $3::integer
         FOR UPDATE OF d SKIP LOCKED`,
        [options.nowIso, options.queueName ?? null, limit],
      );

      return res.rows.map((row): ClaimedOutboxItem => ({
        event: {
          id: String(row.id),
          queue_name: row.queue_name,
          event_type: row.event_type,
          source_table: row.source_table,
          record_pk: row.record_pk,
          tenant_id: row.tenant_id,
          actor_id: row.actor_id,
          payload: row.payload,
          created_at: row.created_at,
        },
        delivery: {
          eventId: String(row.id),
          queueName: row.queue_name,
          eventType: row.event_type,
          status: row.delivery_status,
          attempts: Number(row.delivery_attempts),
          nextAttemptAtIso: row.delivery_next_attempt_at,
          lastError: row.delivery_last_error,
          deliveredAtIso: row.delivery_delivered_at,
        },
      }));
    },

    async markDelivered(input): Promise<void> {
      await executor.query(
        `UPDATE "public"."supacloud_outbox_deliveries"
         SET "status" = 'delivered',
             "attempts" = $2::integer,
             "delivered_at" = $3::timestamptz,
             "updated_at" = $3::timestamptz,
             "last_error" = NULL
         WHERE "event_id" = $1::bigint`,
        [input.eventId, input.attempts, input.nowIso],
      );
    },

    async markFailedAttempt(input): Promise<void> {
      await executor.query(
        `UPDATE "public"."supacloud_outbox_deliveries"
         SET "status" = $2::text,
             "attempts" = $3::integer,
             "next_attempt_at" = $4::timestamptz,
             "last_error" = $5::text,
             "updated_at" = $6::timestamptz
         WHERE "event_id" = $1::bigint`,
        [
          input.eventId,
          input.nextStatus,
          input.attempts,
          input.nextAttemptAtIso,
          input.errorMessage.slice(0, 512),
          input.nowIso,
        ],
      );
    },

    async replayDeadLetters(options): Promise<number> {
      const limit = Math.max(1, Math.min(options.limit ?? 100, 1000));
      const ids = options.eventIds && options.eventIds.length > 0 ? options.eventIds : null;
      const res = await executor.query<{ event_id: string }>(
        `WITH candidates AS (
           SELECT "event_id"
           FROM "public"."supacloud_outbox_deliveries"
           WHERE "status" = 'dlq'
             AND ($1::text IS NULL OR "queue_name" = $1::text)
             AND ($2::bigint[] IS NULL OR "event_id" = ANY($2::bigint[]))
           ORDER BY "event_id" ASC
           LIMIT $3::integer
         )
         UPDATE "public"."supacloud_outbox_deliveries" d
         SET "status" = 'pending',
             "attempts" = 0,
             "next_attempt_at" = $4::timestamptz,
             "updated_at" = $4::timestamptz
         FROM candidates c
         WHERE d."event_id" = c."event_id"
         RETURNING d."event_id"::text AS "event_id"`,
        [options.queueName ?? null, ids, limit, options.nowIso],
      );
      return res.rows.length;
    },
  };
}

export interface MemoryOutboxRelayStoreHandle extends OutboxRelayStore {
  enqueue(event: SupacloudOutboxEventRow): void;
  inspectDeliveries(): readonly OutboxDeliveryRecord[];
}

export function createMemoryOutboxRelayStore(
  initialEvents: readonly SupacloudOutboxEventRow[] = [],
): MemoryOutboxRelayStoreHandle {
  const eventsById = new Map<string, SupacloudOutboxEventRow>();
  const deliveriesById = new Map<string, OutboxDeliveryRecord>();

  const enqueue = (event: SupacloudOutboxEventRow): void => {
    const id = String(event.id);
    eventsById.set(id, { ...event, id });
    if (!deliveriesById.has(id)) {
      deliveriesById.set(id, {
        eventId: id,
        queueName: event.queue_name,
        eventType: event.event_type,
        status: "pending",
        attempts: 0,
        nextAttemptAtIso: event.created_at,
        lastError: null,
        deliveredAtIso: null,
      });
    }
  };

  for (const ev of initialEvents) enqueue(ev);

  return {
    enqueue,
    inspectDeliveries(): readonly OutboxDeliveryRecord[] {
      return [...deliveriesById.values()];
    },
    async claimDueBatch(options): Promise<readonly ClaimedOutboxItem[]> {
      const nowMs = Date.parse(options.nowIso);
      const claimed: ClaimedOutboxItem[] = [];
      for (const [id, del] of deliveriesById.entries()) {
        if (claimed.length >= options.limit) break;
        if (del.status !== "pending") continue;
        if (options.queueName && del.queueName !== options.queueName) continue;
        if (Date.parse(del.nextAttemptAtIso) > nowMs) continue;
        const ev = eventsById.get(id);
        if (!ev) continue;
        claimed.push({ event: ev, delivery: del });
      }
      return claimed;
    },
    async markDelivered(input): Promise<void> {
      const existing = deliveriesById.get(input.eventId);
      if (!existing) return;
      deliveriesById.set(input.eventId, {
        ...existing,
        status: "delivered",
        attempts: input.attempts,
        deliveredAtIso: input.nowIso,
        lastError: null,
      });
    },
    async markFailedAttempt(input): Promise<void> {
      const existing = deliveriesById.get(input.eventId);
      if (!existing) return;
      deliveriesById.set(input.eventId, {
        ...existing,
        status: input.nextStatus,
        attempts: input.attempts,
        nextAttemptAtIso: input.nextAttemptAtIso,
        lastError: input.errorMessage.slice(0, 512),
      });
    },
    async replayDeadLetters(options): Promise<number> {
      const idFilter = options.eventIds ? new Set(options.eventIds) : null;
      const limit = options.limit ?? 100;
      let count = 0;
      for (const [id, del] of deliveriesById.entries()) {
        if (count >= limit) break;
        if (del.status !== "dlq") continue;
        if (options.queueName && del.queueName !== options.queueName) continue;
        if (idFilter && !idFilter.has(id)) continue;
        deliveriesById.set(id, {
          ...del,
          status: "pending",
          attempts: 0,
          nextAttemptAtIso: options.nowIso,
        });
        count += 1;
      }
      return count;
    },
  };
}

export type OutboxEventDispatcher = (
  event: SupacloudOutboxEventRow,
  meta: { readonly attempt: number; readonly idempotencyKey: string },
) => Promise<void>;

export interface OutboxRelayPumpResult {
  readonly claimed: number;
  readonly delivered: number;
  readonly retried: number;
  readonly deadLettered: number;
}

export interface CreateOutboxRelayEngineOptions {
  readonly store: OutboxRelayStore;
  readonly handlers: Readonly<Record<string, OutboxEventDispatcher>>;
  readonly defaultHandler?: OutboxEventDispatcher;
  readonly queueName?: string;
  readonly batchSize?: number;
  /** Maximum total delivery attempts before moving to DLQ. Default: `4`. */
  readonly maxAttempts?: number;
  readonly retryPolicy?: JobPolicyInput;
  readonly clock?: () => Date;
  /** Optional Rust `supacloud-worker-supervisor` offload for batch routing & backoff/DLQ transitions. */
  readonly nativeSupervisor?: NativeSupervisorClientConfig;
}

export interface OutboxRelayEngine {
  readonly policy: JobRetryPolicy;
  readonly maxAttempts: number;
  pumpOnce(): Promise<OutboxRelayPumpResult>;
  replayDeadLetters(options?: {
    readonly eventIds?: readonly string[];
    readonly limit?: number;
  }): Promise<number>;
}

function sanitizeOutboxError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim().slice(0, 512);
  }
  return "OUTBOX_DISPATCH_FAILED";
}

export function createOutboxRelayEngine(
  options: CreateOutboxRelayEngineOptions,
): OutboxRelayEngine {
  const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? 4, 15));
  const policy = normalizeJobPolicy({
    ...options.retryPolicy,
    maxRetries: Math.max(0, maxAttempts - 1),
  });
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 25, 200));
  const nowFn = options.clock ?? (() => new Date());

  const resolveDispatcher = (event: SupacloudOutboxEventRow): OutboxEventDispatcher | undefined =>
    options.handlers[event.event_type]
    ?? options.handlers[`queue:${event.queue_name}`]
    ?? options.handlers["*"]
    ?? options.defaultHandler;

  return {
    policy,
    maxAttempts,
    async pumpOnce(): Promise<OutboxRelayPumpResult> {
      const now = nowFn();
      const nowIso = now.toISOString();
      const batch = await options.store.claimDueBatch({
        ...(options.queueName !== undefined ? { queueName: options.queueName } : {}),
        nowIso,
        limit: batchSize,
      });

      if (options.nativeSupervisor) {
        if (batch.length === 0) {
          return { claimed: 0, delivered: 0, retried: 0, deadLettered: 0 };
        }
        const plan = await planNativeOutboxBatch(options.nativeSupervisor, {
          nowIso,
          maxAttempts,
          retryPolicy: policy,
          registeredHandlers: Object.keys(options.handlers),
          hasDefaultHandler: Boolean(options.defaultHandler),
          items: batch.map((item) => ({
            eventId: String(item.event.id),
            queueName: item.event.queue_name,
            eventType: item.event.event_type,
            attempts: item.delivery.attempts,
          })),
        });

        const outcomes: NativeOutboxDispatchOutcomeInput[] = [];
        for (let idx = 0; idx < batch.length; idx += 1) {
          const item = batch[idx]!;
          const planned = plan.items[idx]!;
          const dispatcher =
            planned.routeKind === "unroutable"
              ? undefined
              : (planned.handlerKey !== null
                  ? options.handlers[planned.handlerKey]
                  : undefined) ?? resolveDispatcher(item.event);

          if (!dispatcher) {
            outcomes.push({
              eventId: planned.eventId,
              attempt: planned.attempt,
              delivered: false,
              unroutable: true,
              errorMessage:
                planned.immediateDlqError ??
                `No outbox handler registered for event_type=${item.event.event_type}`,
            });
            continue;
          }

          try {
            await dispatcher(item.event, {
              attempt: planned.attempt,
              idempotencyKey: planned.idempotencyKey,
            });
            outcomes.push({
              eventId: planned.eventId,
              attempt: planned.attempt,
              delivered: true,
              unroutable: false,
            });
          } catch (err) {
            outcomes.push({
              eventId: planned.eventId,
              attempt: planned.attempt,
              delivered: false,
              unroutable: false,
              errorMessage: sanitizeOutboxError(err),
            });
          }
        }

        const evaluated = await evaluateNativeOutboxOutcomes(options.nativeSupervisor, {
          nowIso,
          maxAttempts: plan.maxAttempts,
          policy: plan.policy,
          outcomes,
        });

        for (const tr of evaluated.transitions) {
          if (tr.nextStatus === "delivered") {
            await options.store.markDelivered({
              eventId: tr.eventId,
              nowIso,
              attempts: tr.attempt,
            });
          } else {
            await options.store.markFailedAttempt({
              eventId: tr.eventId,
              nowIso,
              attempts: tr.attempt,
              nextStatus: tr.nextStatus,
              nextAttemptAtIso: tr.nextAttemptAtIso,
              errorMessage: tr.errorMessage ?? "OUTBOX_DISPATCH_FAILED",
            });
          }
        }

        return {
          claimed: evaluated.claimed,
          delivered: evaluated.delivered,
          retried: evaluated.retried,
          deadLettered: evaluated.deadLettered,
        };
      }

      let delivered = 0;
      let retried = 0;
      let deadLettered = 0;

      for (const item of batch) {
        const attempt = item.delivery.attempts + 1;
        const eventId = String(item.event.id);
        const idempotencyKey = `supacloud-outbox:${item.event.queue_name}:${eventId}`;
        const dispatcher = resolveDispatcher(item.event);

        if (!dispatcher) {
          deadLettered += 1;
          await options.store.markFailedAttempt({
            eventId,
            nowIso,
            attempts: attempt,
            nextStatus: "dlq",
            nextAttemptAtIso: nowIso,
            errorMessage: `No outbox handler registered for event_type=${item.event.event_type}`,
          });
          continue;
        }

        try {
          await dispatcher(item.event, { attempt, idempotencyKey });
          delivered += 1;
          await options.store.markDelivered({
            eventId,
            nowIso,
            attempts: attempt,
          });
        } catch (err) {
          const isExhausted = attempt >= maxAttempts;
          const delaySec = isExhausted ? 0 : retryDelaySeconds(policy, attempt);
          const nextIso = new Date(now.getTime() + delaySec * 1000).toISOString();
          const nextStatus: "pending" | "dlq" = isExhausted ? "dlq" : "pending";
          if (isExhausted) deadLettered += 1;
          else retried += 1;

          await options.store.markFailedAttempt({
            eventId,
            nowIso,
            attempts: attempt,
            nextStatus,
            nextAttemptAtIso: nextIso,
            errorMessage: sanitizeOutboxError(err),
          });
        }
      }

      return {
        claimed: batch.length,
        delivered,
        retried,
        deadLettered,
      };
    },

    async replayDeadLetters(replayOpts): Promise<number> {
      return options.store.replayDeadLetters({
        ...(options.queueName !== undefined ? { queueName: options.queueName } : {}),
        ...(replayOpts?.eventIds !== undefined ? { eventIds: replayOpts.eventIds } : {}),
        ...(replayOpts?.limit !== undefined ? { limit: replayOpts.limit } : {}),
        nowIso: nowFn().toISOString(),
      });
    },
  };
}
