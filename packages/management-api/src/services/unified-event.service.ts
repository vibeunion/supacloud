import { sql } from "../db";
import {
  buildInboundWebhookEventEnvelope,
  buildMediaEventEnvelope,
  buildNotificationEventEnvelope,
  buildTaskEventEnvelope,
  buildWebhookEventEnvelope,
  type UnifiedEventEnvelope,
} from "./event-envelope";

type EventRow = Record<string, unknown>;

function encodeCursor(event: UnifiedEventEnvelope): string {
  return Buffer.from(JSON.stringify({
    occurred_at: event.occurred_at,
    event_id: event.event_id,
  })).toString("base64url");
}

function decodeCursor(value: string | undefined): { occurredAt: string; eventId: string } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof parsed.occurred_at !== "string" || typeof parsed.event_id !== "string"
      || !parsed.event_id || !Number.isFinite(Date.parse(parsed.occurred_at))) return null;
    return { occurredAt: parsed.occurred_at, eventId: parsed.event_id };
  } catch {
    return null;
  }
}

function text(row: EventRow, key: string): string | null {
  const value = row[key];
  return typeof value === "string" ? value : value === null || value === undefined ? null : String(value);
}

function integer(row: EventRow, key: string, fallback: number): number {
  const value = Number(row[key]);
  return Number.isFinite(value) ? value : fallback;
}

function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function listUnifiedEvents(input: {
  projectRef: string;
  kind?: string;
  status?: string;
  limit?: number;
  cursor?: string;
}): Promise<{ events: UnifiedEventEnvelope[]; next_cursor: string | null }> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const cursor = decodeCursor(input.cursor);
  const kind = input.kind ?? null;
  const eventStatus = input.status ?? null;
  const rows = await sql`
    SELECT source_kind, source_id, event_id, project_ref, task_type, function_slug, status, occurred_at, attempt, max_attempts, next_attempt_at, error, correlation_id, idempotency_key, metadata, event_type, webhook_payload, signature_version, signature_timestamp, secret_version, audit_action, audit_actor, request_id
    FROM (
      SELECT
        'task'::text AS source_kind, id::text AS source_id, id::text || ':' || status AS event_id,
        project_ref, task_type, function_slug, status, updated_at AS occurred_at,
        attempt, max_attempts, next_run_at AS next_attempt_at, error,
        correlation_id, idempotency_key, metadata, NULL::text AS event_type,
        NULL::jsonb AS webhook_payload, NULL::text AS signature_version,
        NULL::text AS signature_timestamp, NULL::int AS secret_version,
        NULL::text AS audit_action, NULL::text AS audit_actor, NULL::text AS request_id
      FROM project_tasks
      WHERE project_ref = ${input.projectRef}
        AND (${eventStatus}::text IS NULL OR status = ${eventStatus})
        AND (${kind}::text IS NULL OR (
          CASE
            WHEN task_type = 'cron' OR task_type LIKE 'cron:%' OR function_slug LIKE 'cron%' THEN 'cron'
            WHEN task_type = 'pgflow' OR task_type LIKE 'workflow:%' OR task_type LIKE 'pgflow:%' THEN 'workflow'
            WHEN task_type = 'queue' OR task_type LIKE 'queue:%' THEN 'queue'
            ELSE 'database'
          END
        ) = ${kind})
      UNION ALL
      SELECT
        'task'::text, task.id::text, task.id::text || ':attempt:' || attempts.attempt_no::text
          || ':' || attempts.status,
        task.project_ref, task.task_type, task.function_slug, attempts.status,
        COALESCE(attempts.completed_at, attempts.started_at), attempts.attempt_no,
        task.max_attempts, task.next_run_at, attempts.error, task.correlation_id,
        task.idempotency_key, jsonb_build_object(
          'attempt_id', attempts.id,
          'response_status', attempts.response_status
        ) || COALESCE(task.metadata, '{}'::jsonb), NULL::text,
        NULL::jsonb, NULL::text, NULL::text, NULL::int,
        NULL::text, NULL::text, NULL::text
      FROM project_tasks task
      JOIN project_task_attempts attempts ON attempts.task_id = task.id
      WHERE task.project_ref = ${input.projectRef}
        AND (${eventStatus}::text IS NULL OR attempts.status = ${eventStatus})
        AND (${kind}::text IS NULL OR (
          CASE
            WHEN task.task_type = 'cron' OR task.task_type LIKE 'cron:%' OR task.function_slug LIKE 'cron%' THEN 'cron'
            WHEN task.task_type = 'pgflow' OR task.task_type LIKE 'workflow:%' OR task.task_type LIKE 'pgflow:%' THEN 'workflow'
            WHEN task.task_type = 'queue' OR task.task_type LIKE 'queue:%' THEN 'queue'
            ELSE 'database'
          END
        ) = ${kind})
      UNION ALL
      SELECT
        'webhook'::text, outbox.id::text, outbox.event_id::text, outbox.project_ref,
        NULL::text, NULL::text, outbox.status, outbox.occurred_at,
        outbox.attempt_count, outbox.max_attempts, outbox.next_attempt_at, outbox.last_error,
        NULL::text, outbox.idempotency_key, '{}'::jsonb, outbox.event_type,
        outbox.payload, deliveries.signature_version, deliveries.signature_timestamp,
        deliveries.secret_version, 'webhook.delivery', outbox.created_by, NULL::text
      FROM webhook_outbox outbox
      LEFT JOIN LATERAL (
        SELECT signature_version, signature_timestamp, secret_version
        FROM webhook_deliveries
        WHERE outbox_id = outbox.id
        ORDER BY attempt DESC
        LIMIT 1
      ) deliveries ON true
      WHERE outbox.project_ref = ${input.projectRef}
        AND (${eventStatus}::text IS NULL OR outbox.status = ${eventStatus})
        AND (${kind}::text IS NULL OR ${kind} = 'webhook')
      UNION ALL
      SELECT
        'cron_run'::text, run.id::text, 'cron:' || run.id::text, run.project_ref,
        COALESCE(run.trigger_source, 'schedule')::text, run.schedule_name, run.status,
        COALESCE(run.finished_at, run.started_at, run.scheduled_for),
        run.attempt, run.max_attempts, run.next_attempt_at, run.error,
        run.schedule_id::text, run.schedule_id::text || ':' || to_char(run.scheduled_for AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        jsonb_build_object(
          'schedule_id', run.schedule_id,
          'schedule_name', run.schedule_name,
          'scheduled_for', run.scheduled_for,
          'trigger_source', run.trigger_source,
          'timezone', run.timezone,
          'http_status', run.http_status,
          'misfire_delay_ms', run.misfire_delay_ms
        ),
        'scheduled_function.run'::text, NULL::jsonb, NULL::text, NULL::text, NULL::int,
        'scheduled_function.run', NULL::text, NULL::text
      FROM scheduled_function_runs run
      WHERE run.project_ref = ${input.projectRef}
        AND (${eventStatus}::text IS NULL OR run.status = ${eventStatus})
        AND (${kind}::text IS NULL OR ${kind} = 'cron')
    ) events
    WHERE (
      ${cursor?.occurredAt ?? null}::timestamptz IS NULL
      OR occurred_at < ${cursor?.occurredAt ?? null}::timestamptz
      OR (occurred_at = ${cursor?.occurredAt ?? null}::timestamptz AND event_id < ${cursor?.eventId ?? null})
    )
    ORDER BY occurred_at DESC, event_id DESC
    LIMIT ${Math.min(limit + 1, 201)}
  ` as EventRow[];

  const events = rows
    .map((row) => {
      const sourceKind = text(row, "source_kind");
      if (sourceKind === "cron_run") {
        const meta = jsonObject(row.metadata);
        return {
          schema: "supacloud.event.v1" as const,
          event_id: text(row, "event_id") ?? "",
          project_ref: text(row, "project_ref") ?? input.projectRef,
          kind: "cron" as const,
          type: `scheduled_function.${text(row, "status") ?? "pending"}`,
          status: text(row, "status") ?? "pending",
          occurred_at: text(row, "occurred_at") ?? new Date(0).toISOString(),
          source_id: text(row, "source_id") ?? "",
          correlation_id: text(row, "correlation_id"),
          idempotency_key: text(row, "idempotency_key"),
          retry: {
            attempt: integer(row, "attempt", 0),
            max_attempts: integer(row, "max_attempts", 3),
            next_attempt_at: text(row, "next_attempt_at"),
            dead_lettered: text(row, "status") === "dead_lettered",
            last_error: text(row, "error"),
          },
          signature: { version: null, timestamp: null, secret_version: null },
          audit: { action: "scheduled_function.run", actor: null, request_id: null },
          data: meta,
        };
      }
      if (sourceKind === "webhook") {
        return buildWebhookEventEnvelope({
          eventId: text(row, "event_id") ?? "",
          projectRef: text(row, "project_ref") ?? input.projectRef,
          outboxId: text(row, "source_id") ?? "",
          eventType: text(row, "event_type") ?? "webhook.delivery",
          status: text(row, "status") ?? "failed",
          occurredAt: text(row, "occurred_at") ?? new Date(0).toISOString(),
          attempt: integer(row, "attempt", 0),
          maxAttempts: integer(row, "max_attempts", 0),
          nextAttemptAt: text(row, "next_attempt_at"),
          error: text(row, "error"),
          idempotencyKey: text(row, "idempotency_key"),
          signatureVersion: text(row, "signature_version"),
          signatureTimestamp: text(row, "signature_timestamp"),
          secretVersion: row.secret_version === null ? null : integer(row, "secret_version", 0),
          payload: jsonObject(row.webhook_payload),
        });
      }
      return buildTaskEventEnvelope({
        eventId: text(row, "event_id") ?? "",
        projectRef: text(row, "project_ref") ?? input.projectRef,
        taskId: text(row, "source_id") ?? "",
        taskType: text(row, "task_type") ?? "unknown",
        functionSlug: text(row, "function_slug"),
        status: text(row, "status") ?? "unknown",
        occurredAt: text(row, "occurred_at") ?? new Date(0).toISOString(),
        attempt: integer(row, "attempt", 0),
        maxAttempts: integer(row, "max_attempts", 0),
        nextAttemptAt: text(row, "next_attempt_at"),
        error: text(row, "error"),
        correlationId: text(row, "correlation_id"),
        idempotencyKey: text(row, "idempotency_key"),
        metadata: jsonObject(row.metadata),
      });
    })
    ;

  const extraEvents: UnifiedEventEnvelope[] = [];
  const wantsKind = (target: string) => !kind || kind === target;
  const cursorOccurredMs = cursor ? Date.parse(cursor.occurredAt) : null;
  const withinCursor = (occurredAt: string, eventId: string): boolean => {
    if (!cursor || cursorOccurredMs === null) return true;
    const ms = Date.parse(occurredAt);
    if (ms < cursorOccurredMs) return true;
    return ms === cursorOccurredMs && eventId < cursor.eventId;
  };

  if (wantsKind("notification")) {
    try {
      const notifRows = await sql`
        SELECT id, project_ref, channel, provider, recipient, subject, template_id,
               status, mode, idempotency_key, provider_message_id, error_message, created_at
        FROM project_notification_deliveries
        WHERE project_ref = ${input.projectRef}
          AND (${eventStatus}::text IS NULL OR status = ${eventStatus})
        ORDER BY created_at DESC, id DESC
        LIMIT ${Math.min(limit + 1, 100)}
      ` as EventRow[];
      for (const row of notifRows) {
        const rawStatus = text(row, "status") ?? "succeeded";
        const mappedStatus = (rawStatus === "intercepted" ? "succeeded" : rawStatus) as
          | "succeeded"
          | "failed"
          | "queued"
          | "cancelled";
        const envelope = buildNotificationEventEnvelope({
          notificationId: text(row, "id") ?? "",
          projectRef: text(row, "project_ref") ?? input.projectRef,
          channel: (text(row, "channel") === "sms" ? "sms" : "email"),
          provider: text(row, "provider") ?? "dev_inbox",
          status: mappedStatus,
          occurredAt: text(row, "created_at") ?? new Date(0).toISOString(),
          idempotencyKey: text(row, "idempotency_key"),
          lastError: text(row, "error_message"),
          data: {
            mode: text(row, "mode"),
            intercepted: rawStatus === "intercepted",
            recipient: text(row, "recipient"),
            subject: text(row, "subject"),
            template_id: text(row, "template_id"),
            provider_message_id: text(row, "provider_message_id"),
          },
        });
        if (withinCursor(envelope.occurred_at, envelope.event_id)) {
          extraEvents.push(envelope);
        }
      }
    } catch {
      // Optional table: ignore when notification schema is not initialized yet
    }
  }

  if (wantsKind("media")) {
    try {
      const mediaRows = await sql`
        SELECT id, project_ref, source_bucket, source_path, status, scan_verdict,
               error_message, attempt, updated_at
        FROM project_media_pipeline_jobs
        WHERE project_ref = ${input.projectRef}
          AND (${eventStatus}::text IS NULL OR status = ${eventStatus})
        ORDER BY updated_at DESC, id DESC
        LIMIT ${Math.min(limit + 1, 100)}
      ` as EventRow[];
      for (const row of mediaRows) {
        const envelope = buildMediaEventEnvelope({
          jobId: text(row, "id") ?? "",
          projectRef: text(row, "project_ref") ?? input.projectRef,
          status: text(row, "status") ?? "queued",
          occurredAt: text(row, "updated_at") ?? new Date(0).toISOString(),
          attempt: integer(row, "attempt", 1),
          lastError: text(row, "error_message"),
          data: {
            source_bucket: text(row, "source_bucket"),
            source_path: text(row, "source_path"),
            scan_verdict: text(row, "scan_verdict"),
          },
        });
        if (withinCursor(envelope.occurred_at, envelope.event_id)) {
          extraEvents.push(envelope);
        }
      }
    } catch {
      // Optional table: ignore when media pipeline schema is not initialized yet
    }
  }

  if (wantsKind("inbound_webhook")) {
    try {
      const inboundRows = await sql`
        SELECT id, project_ref, endpoint_id, provider, external_event_id, event_type,
               status, error_message, received_at
        FROM project_inbound_webhook_events
        WHERE project_ref = ${input.projectRef}
          AND (${eventStatus}::text IS NULL OR status = ${eventStatus})
        ORDER BY received_at DESC, id DESC
        LIMIT ${Math.min(limit + 1, 100)}
      ` as EventRow[];
      for (const row of inboundRows) {
        const envelope = buildInboundWebhookEventEnvelope({
          eventId: text(row, "id") ?? "",
          projectRef: text(row, "project_ref") ?? input.projectRef,
          provider: text(row, "provider") ?? "hmac_sha256",
          eventType: text(row, "event_type") ?? "webhook.received",
          status: text(row, "status") ?? "queued",
          occurredAt: text(row, "received_at") ?? new Date(0).toISOString(),
          idempotencyKey: text(row, "external_event_id"),
          lastError: text(row, "error_message"),
          data: {
            endpoint_id: text(row, "endpoint_id"),
            external_event_id: text(row, "external_event_id"),
          },
        });
        if (withinCursor(envelope.occurred_at, envelope.event_id)) {
          extraEvents.push(envelope);
        }
      }
    } catch {
      // Optional table: ignore when inbound webhook schema is not initialized yet
    }
  }

  const combined = [...events, ...extraEvents].sort((a, b) => {
    const timeDiff = Date.parse(b.occurred_at) - Date.parse(a.occurred_at);
    if (timeDiff !== 0) return timeDiff;
    return b.event_id.localeCompare(a.event_id);
  });

  const page = combined.slice(0, limit);
  return {
    events: page,
    next_cursor: combined.length > limit && page.length > 0 ? encodeCursor(page.at(-1)!) : null,
  };
}
