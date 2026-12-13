import { createHash } from "node:crypto";
import type { SQL } from "bun";
import { sql as defaultSql } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { mergeProjectConfig, normalizeProjectConfig } from "../utils/project-config";
import { validateOutboundHttpUrl } from "../utils/outbound-http";
import {
  computeErrorFingerprint,
  parseStackFrames,
  sanitizeErrorContext,
  type StackFrame,
} from "../utils/error-fingerprint";
import { redactAuditText } from "./audit.service";
import { egressProxyService, type EgressProxyService } from "./egress-proxy.service";
import { victoriaLogsService, type VictoriaLogsService, type VictoriaLogWrite } from "./victorialogs.service";

export type ErrorSource = "edge_function" | "worker" | "frontend" | "management_api" | "database";
export type ErrorLevel = "fatal" | "error" | "warning";
export type ErrorGroupStatus = "open" | "resolved" | "ignored";

export type ErrorIngestInput = {
  source?: ErrorSource;
  service?: string;
  level?: ErrorLevel;
  error_type?: string;
  message: string;
  stack?: string;
  trace_id?: string;
  request_id?: string;
  release?: string;
  environment?: string;
  user_id?: string;
  tags?: Record<string, string>;
  context?: Record<string, unknown>;
  occurred_at?: string;
};

export type ErrorAlertConfig = {
  enabled: boolean;
  webhook_url: string | null;
  cooldown_seconds: number;
  min_level: ErrorLevel;
  notify_on_regression: boolean;
};

export const DEFAULT_ERROR_ALERT_CONFIG: ErrorAlertConfig = {
  enabled: false,
  webhook_url: null,
  cooldown_seconds: 300,
  min_level: "error",
  notify_on_regression: true,
};

const LEVEL_RANK: Record<ErrorLevel, number> = {
  warning: 1,
  error: 2,
  fatal: 3,
};

function normalizeAlertConfig(raw: unknown): ErrorAlertConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_ERROR_ALERT_CONFIG };
  }
  const obj = raw as Record<string, unknown>;
  const cooldown = typeof obj.cooldown_seconds === "number" && Number.isFinite(obj.cooldown_seconds)
    ? Math.max(30, Math.min(86_400, Math.trunc(obj.cooldown_seconds)))
    : DEFAULT_ERROR_ALERT_CONFIG.cooldown_seconds;
  const minLevel: ErrorLevel = obj.min_level === "fatal" || obj.min_level === "warning"
    ? obj.min_level
    : "error";
  return {
    enabled: obj.enabled === true,
    webhook_url: typeof obj.webhook_url === "string" && obj.webhook_url.trim() ? obj.webhook_url.trim() : null,
    cooldown_seconds: cooldown,
    min_level: minLevel,
    notify_on_regression: obj.notify_on_regression !== false,
  };
}

function hashUserId(userId: string | undefined): string | null {
  if (!userId || !userId.trim()) return null;
  return createHash("sha256").update(`supacloud:err-user:${userId.trim()}`, "utf8").digest("hex");
}

function asIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim()) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

export class ErrorTrackingService {
  private readonly db: SQL;
  private readonly logs: Pick<VictoriaLogsService, "ingest" | "queryProjectLogs">;
  private readonly egress: Pick<EgressProxyService, "fetch">;

  constructor(options: {
    db?: SQL;
    logs?: Pick<VictoriaLogsService, "ingest" | "queryProjectLogs">;
    egress?: Pick<EgressProxyService, "fetch">;
  } = {}) {
    this.db = options.db ?? defaultSql;
    this.logs = options.logs ?? victoriaLogsService;
    this.egress = options.egress ?? egressProxyService;
  }

  async getAlertConfig(projectRef: string, db: SQL = this.db): Promise<ErrorAlertConfig> {
    if (db !== defaultSql) {
      const [row] = await db`
        SELECT config FROM projects WHERE ref = ${projectRef} AND deleted_at IS NULL LIMIT 1
      ` as Array<{ config: unknown }>;
      const cfg = normalizeProjectConfig(row?.config as Record<string, unknown> | undefined);
      return normalizeAlertConfig(cfg.error_alerts);
    }
    const project = await projectRepository.findByRef(projectRef);
    const cfg = normalizeProjectConfig(project?.config);
    return normalizeAlertConfig(cfg.error_alerts);
  }

  async updateAlertConfig(
    projectRef: string,
    input: Partial<ErrorAlertConfig>,
  ): Promise<ErrorAlertConfig> {
    const project = await projectRepository.findByRef(projectRef);
    if (!project) {
      throw new Error(`Project not found: ${projectRef}`);
    }
    const current = normalizeAlertConfig(normalizeProjectConfig(project.config).error_alerts);
    const nextUrl = input.webhook_url !== undefined ? input.webhook_url : current.webhook_url;
    if (nextUrl) {
      const check = validateOutboundHttpUrl(nextUrl);
      if (!check.ok) {
        throw new Error(`Invalid error alert webhook URL: ${check.error}`);
      }
    }
    const merged = normalizeAlertConfig({ ...current, ...input, webhook_url: nextUrl });
    const nextConfig = mergeProjectConfig(project.config, { error_alerts: merged });
    await projectRepository.updateConfig(projectRef, nextConfig);
    return merged;
  }

  private async maybeDispatchAlert(options: {
    projectRef: string;
    groupId: string;
    fingerprint: string;
    title: string;
    service: string;
    source: string;
    level: ErrorLevel;
    release: string | null;
    traceId: string | null;
    isNew: boolean;
    isRegression: boolean;
    lastAlertedAt: string | null;
    eventCount: number;
    db: SQL;
  }): Promise<{ alerted: boolean; status?: "sent" | "failed" | "suppressed" }> {
    let alertCfg: ErrorAlertConfig;
    try {
      alertCfg = await this.getAlertConfig(options.projectRef, options.db);
    } catch {
      return { alerted: false };
    }
    if (!alertCfg.enabled || !alertCfg.webhook_url) return { alerted: false };
    if (LEVEL_RANK[options.level] < LEVEL_RANK[alertCfg.min_level]) return { alerted: false };

    const shouldTrigger = options.isNew
      || (options.isRegression && alertCfg.notify_on_regression)
      || options.eventCount % 25 === 0;
    if (!shouldTrigger) return { alerted: false };

    if (options.lastAlertedAt && !options.isNew && !options.isRegression) {
      const elapsedSec = (Date.now() - new Date(options.lastAlertedAt).getTime()) / 1000;
      if (elapsedSec < alertCfg.cooldown_seconds) {
        await options.db`
          INSERT INTO project_error_alert_receipts (
            project_ref, group_id, channel, target, status, payload
          ) VALUES (
            ${options.projectRef}, ${options.groupId}, 'webhook', ${alertCfg.webhook_url},
            'suppressed', ${JSON.stringify({ reason: "cooldown", cooldown_seconds: alertCfg.cooldown_seconds })}::text::jsonb
          )
        `.catch(() => undefined);
        return { alerted: false, status: "suppressed" };
      }
    }

    const payload = {
      event: options.isRegression ? "error.regression" : options.isNew ? "error.created" : "error.spike",
      project_ref: options.projectRef,
      group_id: options.groupId,
      fingerprint: options.fingerprint,
      title: options.title,
      service: options.service,
      source: options.source,
      level: options.level,
      release: options.release,
      trace_id: options.traceId,
      event_count: options.eventCount,
      occurred_at: new Date().toISOString(),
    };

    try {
      const response = await this.egress.fetch(
        options.projectRef,
        "webhook",
        alertCfg.webhook_url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": "SupaCloud-ErrorTracking/1" },
          body: JSON.stringify(payload),
        },
      );
      const statusVal = response.ok ? "sent" : "failed";
      await options.db`
        INSERT INTO project_error_alert_receipts (
          project_ref, group_id, channel, target, status, http_status, error, payload
        ) VALUES (
          ${options.projectRef}, ${options.groupId}, 'webhook', ${alertCfg.webhook_url},
          ${statusVal}, ${response.status}, ${response.ok ? null : `HTTP ${response.status}`},
          ${JSON.stringify(payload)}::text::jsonb
        )
      `.catch(() => undefined);
      if (response.ok) {
        await options.db`
          UPDATE project_error_groups SET last_alerted_at = NOW(), updated_at = NOW()
          WHERE id = ${options.groupId}
        `.catch(() => undefined);
      }
      return { alerted: response.ok, status: statusVal };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      await options.db`
        INSERT INTO project_error_alert_receipts (
          project_ref, group_id, channel, target, status, error, payload
        ) VALUES (
          ${options.projectRef}, ${options.groupId}, 'webhook', ${alertCfg.webhook_url},
          'failed', ${message.slice(0, 500)}, ${JSON.stringify(payload)}::text::jsonb
        )
      `.catch(() => undefined);
      return { alerted: false, status: "failed" };
    }
  }

  async ingest(
    projectRef: string,
    input: ErrorIngestInput,
    options: { skipLogForward?: boolean; db?: SQL } = {},
  ): Promise<{
    group_id: string;
    event_id: string;
    fingerprint: string;
    status: ErrorGroupStatus;
    is_new: boolean;
    is_regression: boolean;
    event_count: number;
    alert_status?: "sent" | "failed" | "suppressed";
  }> {
    const db = options.db ?? this.db;
    const source: ErrorSource = input.source ?? "edge_function";
    const service = (input.service || "functions").trim().slice(0, 120);
    const level: ErrorLevel = input.level ?? "error";
    const errorType = (input.error_type || "Error").trim().slice(0, 120);
    const rawMessage = redactAuditText(input.message || "Unknown error").slice(0, 4_000);
    const frames: StackFrame[] = parseStackFrames(input.stack);
    const { fingerprint, title, culprit } = computeErrorFingerprint({
      source,
      service,
      errorType,
      message: rawMessage,
      frames,
    });
    const safeStack = input.stack ? redactAuditText(input.stack).slice(0, 16_384) : null;
    const traceId = input.trace_id?.trim() || null;
    const requestId = input.request_id?.trim() || null;
    const release = input.release?.trim() || null;
    const environment = input.environment?.trim() || null;
    const userHash = hashUserId(input.user_id);
    const occurredAt = asIso(input.occurred_at);
    const safeTags = sanitizeErrorContext(input.tags ?? {});
    const safeContext = sanitizeErrorContext(input.context ?? {});

    const [existing] = await db`
      SELECT id, status, event_count, resolved_release, last_alerted_at
      FROM project_error_groups
      WHERE project_ref = ${projectRef} AND fingerprint = ${fingerprint}
      LIMIT 1
    ` as Array<{
      id: string;
      status: ErrorGroupStatus;
      event_count: number;
      resolved_release: string | null;
      last_alerted_at: string | Date | null;
    }>;

    let groupId: string;
    let isNew = false;
    let isRegression = false;
    let finalStatus: ErrorGroupStatus = "open";
    let eventCount: number;
    let lastAlertedAt: string | null = null;

    if (!existing) {
      isNew = true;
      const [inserted] = await db`
        INSERT INTO project_error_groups (
          project_ref, fingerprint, source, service, error_type, title, culprit,
          status, level, first_seen_at, last_seen_at, first_release, last_release,
          event_count, affected_users_count, sample_trace_id, sample_stack
        ) VALUES (
          ${projectRef}, ${fingerprint}, ${source}, ${service}, ${errorType}, ${title}, ${culprit},
          'open', ${level}, ${occurredAt}, ${occurredAt}, ${release}, ${release},
          1, ${userHash ? 1 : 0}, ${traceId}, ${safeStack}
        )
        RETURNING id, status, event_count
      ` as Array<{ id: string; status: ErrorGroupStatus; event_count: number }>;
      groupId = String(inserted.id);
      eventCount = Number(inserted.event_count ?? 1);
    } else {
      groupId = String(existing.id);
      isRegression = existing.status === "resolved";
      finalStatus = isRegression ? "open" : existing.status;
      lastAlertedAt = existing.last_alerted_at ? asIso(existing.last_alerted_at) : null;
      const [updated] = await db`
        UPDATE project_error_groups SET
          status = ${finalStatus},
          level = CASE WHEN ${level} = 'fatal' THEN 'fatal' ELSE level END,
          last_seen_at = GREATEST(last_seen_at, ${occurredAt}::timestamptz),
          last_release = COALESCE(${release}, last_release),
          sample_trace_id = COALESCE(${traceId}, sample_trace_id),
          sample_stack = COALESCE(${safeStack}, sample_stack),
          event_count = event_count + 1,
          updated_at = NOW()
        WHERE id = ${groupId}
        RETURNING status, event_count
      ` as Array<{ status: ErrorGroupStatus; event_count: number }>;
      finalStatus = (updated?.status ?? finalStatus) as ErrorGroupStatus;
      eventCount = Number(updated?.event_count ?? (Number(existing.event_count) + 1));
    }

    const [eventRow] = await db`
      INSERT INTO project_error_events (
        project_ref, group_id, trace_id, request_id, release, environment,
        source, service, level, error_type, message, stack_frames, tags, context,
        user_hash, occurred_at
      ) VALUES (
        ${projectRef}, ${groupId}, ${traceId}, ${requestId}, ${release}, ${environment},
        ${source}, ${service}, ${level}, ${errorType}, ${rawMessage},
        ${JSON.stringify(frames)}::text::jsonb, ${JSON.stringify(safeTags)}::text::jsonb,
        ${JSON.stringify(safeContext)}::text::jsonb, ${userHash}, ${occurredAt}
      )
      RETURNING id
    ` as Array<{ id: string }>;

    if (!options.skipLogForward) {
      const logEntry: VictoriaLogWrite = {
        timestamp: occurredAt,
        message: `[error_tracking] ${title}`,
        service,
        projectRef,
        releaseId: release ?? undefined,
        severity: level === "warning" ? "warning" : "error",
        metadata: {
          error_group_id: groupId,
          error_fingerprint: fingerprint,
          ...(traceId ? { trace_id: traceId } : {}),
          ...(requestId ? { request_id: requestId } : {}),
          source,
          error_type: errorType,
        },
      };
      void this.logs.ingest([logEntry]).catch(() => undefined);
    }

    const alertOutcome = finalStatus === "ignored"
      ? { alerted: false }
      : await this.maybeDispatchAlert({
        projectRef,
        groupId,
        fingerprint,
        title,
        service,
        source,
        level,
        release,
        traceId,
        isNew,
        isRegression,
        lastAlertedAt,
        eventCount,
        db,
      });

    return {
      group_id: groupId,
      event_id: String(eventRow.id),
      fingerprint,
      status: finalStatus,
      is_new: isNew,
      is_regression: isRegression,
      event_count: eventCount,
      ...(alertOutcome.status ? { alert_status: alertOutcome.status } : {}),
    };
  }

  async ingestFromCollectorEvent(event: VictoriaLogWrite): Promise<void> {
    if (!event.projectRef || event.severity !== "error") return;
    if (event.message.startsWith("[error_tracking]")) return;
    const metadata = event.metadata ?? {};
    const traceId = typeof metadata.trace_id === "string"
      ? metadata.trace_id
      : typeof metadata["x-supacloud-trace-id"] === "string"
        ? metadata["x-supacloud-trace-id"]
        : undefined;
    await this.ingest(
      event.projectRef,
      {
        source: event.service === "functions" ? "edge_function" : "worker",
        service: event.service,
        level: "error",
        error_type: "RuntimeError",
        message: event.message,
        trace_id: traceId,
        release: event.releaseId,
        occurred_at: event.timestamp,
      },
      { skipLogForward: true },
    );
  }

  async syncFromVictoriaLogs(
    projectRef: string,
    options: { service?: string; limit?: number; db?: SQL } = {},
  ): Promise<{ scanned: number; grouped: number }> {
    const logs = await this.logs.queryProjectLogs(projectRef, {
      service: options.service,
      limit: Math.min(200, Math.max(1, options.limit ?? 100)),
    });
    const errorRows = logs.filter((row) => {
      const msg = typeof row.event_message === "string" ? row.event_message : "";
      return row.severity === "error" && msg.length > 0 && !msg.startsWith("[error_tracking]");
    });
    let grouped = 0;
    for (const row of errorRows) {
      const metadata = row.metadata ?? {};
      const traceId = typeof metadata.trace_id === "string"
        ? metadata.trace_id
        : typeof metadata["x-supacloud-trace-id"] === "string"
          ? metadata["x-supacloud-trace-id"]
          : undefined;
      await this.ingest(
        projectRef,
        {
          source: row.service === "functions" ? "edge_function" : "worker",
          service: row.service || "unknown",
          level: "error",
          error_type: "LogError",
          message: row.event_message,
          trace_id: traceId,
          release: typeof metadata.release_id === "string" ? metadata.release_id : undefined,
          occurred_at: row.timestamp,
        },
        { skipLogForward: true, db: options.db },
      );
      grouped += 1;
    }
    return { scanned: logs.length, grouped };
  }

  async listGroups(
    projectRef: string,
    filters: {
      status?: ErrorGroupStatus;
      source?: string;
      service?: string;
      release?: string;
      search?: string;
      limit?: number;
      offset?: number;
    } = {},
    db: SQL = this.db,
  ) {
    const limit = Math.max(1, Math.min(100, Math.trunc(filters.limit ?? 25)));
    const offset = Math.max(0, Math.trunc(filters.offset ?? 0));
    const statusFilter = filters.status ?? null;
    const sourceFilter = filters.source ?? null;
    const serviceFilter = filters.service ?? null;
    const releaseFilter = filters.release ?? null;
    const searchFilter = filters.search?.trim() ? `%${filters.search.trim()}%` : null;

    const rows = await db`
      SELECT id, project_ref, fingerprint, source, service, error_type, title, culprit,
             status, level, first_seen_at, last_seen_at, first_release, last_release,
             event_count, affected_users_count, sample_trace_id, resolved_at, resolved_by
      FROM project_error_groups
      WHERE project_ref = ${projectRef}
        AND (${statusFilter}::text IS NULL OR status = ${statusFilter})
        AND (${sourceFilter}::text IS NULL OR source = ${sourceFilter})
        AND (${serviceFilter}::text IS NULL OR service = ${serviceFilter})
        AND (${releaseFilter}::text IS NULL OR last_release = ${releaseFilter})
        AND (${searchFilter}::text IS NULL OR title ILIKE ${searchFilter} OR culprit ILIKE ${searchFilter})
      ORDER BY last_seen_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
    return rows;
  }

  async getGroupDetail(projectRef: string, groupId: string, db: SQL = this.db) {
    const [group] = await db`
      SELECT * FROM project_error_groups
      WHERE project_ref = ${projectRef} AND id = ${groupId}
      LIMIT 1
    `;
    if (!group) return null;
    const events = await db`
      SELECT id, trace_id, request_id, release, environment, source, service, level,
             error_type, message, stack_frames, tags, context, user_hash, occurred_at
      FROM project_error_events
      WHERE project_ref = ${projectRef} AND group_id = ${groupId}
      ORDER BY occurred_at DESC
      LIMIT 25
    `;
    const receipts = await db`
      SELECT id, channel, target, status, http_status, error, created_at
      FROM project_error_alert_receipts
      WHERE project_ref = ${projectRef} AND group_id = ${groupId}
      ORDER BY created_at DESC
      LIMIT 20
    `;
    return { group, events, receipts };
  }

  async updateGroupStatus(
    projectRef: string,
    groupId: string,
    nextStatus: ErrorGroupStatus,
    actor = "system",
    db: SQL = this.db,
  ) {
    const [row] = await db`
      UPDATE project_error_groups SET
        status = ${nextStatus},
        resolved_at = CASE WHEN ${nextStatus} = 'resolved' THEN NOW() ELSE NULL END,
        resolved_by = CASE WHEN ${nextStatus} = 'resolved' THEN ${actor} ELSE NULL END,
        resolved_release = CASE WHEN ${nextStatus} = 'resolved' THEN last_release ELSE resolved_release END,
        updated_at = NOW()
      WHERE project_ref = ${projectRef} AND id = ${groupId}
      RETURNING *
    `;
    return row ?? null;
  }

  async listReceipts(projectRef: string, groupId?: string, limit = 50, db: SQL = this.db) {
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    return db`
      SELECT id, project_ref, group_id, channel, target, status, http_status, error, payload, created_at
      FROM project_error_alert_receipts
      WHERE project_ref = ${projectRef}
        AND (${groupId ?? null}::uuid IS NULL OR group_id = ${groupId ?? null}::uuid)
      ORDER BY created_at DESC
      LIMIT ${bounded}
    `;
  }

  async getSummary(projectRef: string, db: SQL = this.db) {
    const [counts] = await db`
      SELECT
        COUNT(*) FILTER (WHERE status = 'open')::int AS open_groups,
        COUNT(*) FILTER (WHERE status = 'resolved')::int AS resolved_groups,
        COUNT(*) FILTER (WHERE status = 'ignored')::int AS ignored_groups,
        COALESCE(SUM(event_count), 0)::int AS total_events,
        COUNT(*) FILTER (WHERE last_seen_at >= NOW() - INTERVAL '24 hours')::int AS active_24h_groups
      FROM project_error_groups
      WHERE project_ref = ${projectRef}
    ` as Array<Record<string, unknown>>;
    const topServices = await db`
      SELECT service, COUNT(*)::int AS groups, COALESCE(SUM(event_count), 0)::int AS events
      FROM project_error_groups
      WHERE project_ref = ${projectRef} AND status = 'open'
      GROUP BY service
      ORDER BY events DESC
      LIMIT 10
    `;
    return {
      project_ref: projectRef,
      open_groups: Number(counts?.open_groups ?? 0),
      resolved_groups: Number(counts?.resolved_groups ?? 0),
      ignored_groups: Number(counts?.ignored_groups ?? 0),
      total_events: Number(counts?.total_events ?? 0),
      active_24h_groups: Number(counts?.active_24h_groups ?? 0),
      top_services: topServices,
    };
  }
}

export const errorTrackingService = new ErrorTrackingService();
