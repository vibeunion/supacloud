import type { SQL } from "bun";
import { sql as defaultSql } from "../db";
import {
  DEFAULT_PROJECT_EGRESS_POLICY,
  evaluateEgressTarget,
  normalizedEgressHostname,
  normalizeProjectEgressPolicy,
  type EgressChannel,
  type EgressEvaluationResult,
  type ProjectEgressPolicy,
} from "../utils/egress-policy";
import {
  safeOutboundFetch,
  type SafeOutboundFetchOptions,
} from "../utils/outbound-http";

export class EgressPolicyError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly statusCode = 403,
  ) {
    super(message);
    this.name = "EgressPolicyError";
  }
}

export type EgressAuditRecord = {
  id?: string;
  project_ref: string;
  channel: EgressChannel;
  method: string;
  target_host: string;
  target_port: number | null;
  resolved_ip: string | null;
  decision: "allowed" | "blocked";
  block_reason: string | null;
  http_status: number | null;
  response_bytes: number | null;
  duration_ms: number | null;
  created_at?: string;
};

type CachedPolicy = {
  policy: ProjectEgressPolicy;
  expiresAt: number;
};

const POLICY_CACHE_TTL_MS = 5_000;

export type EgressFetchExecutor = (
  url: string,
  init: RequestInit,
  options: SafeOutboundFetchOptions,
) => Promise<Response>;

export class EgressProxyService {
  private readonly db: SQL;
  private readonly executor: EgressFetchExecutor;
  private readonly policyCache = new Map<string, CachedPolicy>();
  private readonly activeConcurrency = new Map<string, number>();

  constructor(options: { db?: SQL; executor?: EgressFetchExecutor } = {}) {
    this.db = options.db ?? defaultSql;
    this.executor = options.executor ?? safeOutboundFetch;
  }

  invalidatePolicyCache(projectRef?: string): void {
    if (projectRef) {
      this.policyCache.delete(projectRef);
    } else {
      this.policyCache.clear();
    }
  }

  async getPolicy(projectRef: string, db: SQL = this.db): Promise<ProjectEgressPolicy> {
    const cached = this.policyCache.get(projectRef);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.policy;
    }
    try {
      const [row] = await db`
        SELECT policy
        FROM project_egress_policies
        WHERE project_ref = ${projectRef}
        LIMIT 1
      ` as Array<{ policy: unknown }>;
      const normalized = normalizeProjectEgressPolicy(row?.policy);
      this.policyCache.set(projectRef, { policy: normalized, expiresAt: Date.now() + POLICY_CACHE_TTL_MS });
      return normalized;
    } catch {
      return { ...DEFAULT_PROJECT_EGRESS_POLICY, channel_overrides: {} };
    }
  }

  async upsertPolicy(
    projectRef: string,
    rawPolicy: unknown,
    actor = "system",
    db: SQL = this.db,
  ): Promise<ProjectEgressPolicy> {
    const policy = normalizeProjectEgressPolicy(rawPolicy);
    // Bind the JSON text as text first. A bare `::jsonb` cast makes the driver
    // infer a jsonb parameter and JSON-encode this already-serialized string a
    // second time, which stores a JSON string instead of a JSON object.
    await db`
      INSERT INTO project_egress_policies (project_ref, policy, updated_by, updated_at)
      VALUES (${projectRef}, ${JSON.stringify(policy)}::text::jsonb, ${actor}, NOW())
      ON CONFLICT (project_ref)
      DO UPDATE SET policy = EXCLUDED.policy, updated_by = EXCLUDED.updated_by, updated_at = NOW()
    `;
    this.policyCache.set(projectRef, { policy, expiresAt: Date.now() + POLICY_CACHE_TTL_MS });
    return policy;
  }

  async evaluateUrl(
    projectRef: string,
    channel: EgressChannel,
    url: string,
    resolvedAddresses?: ReadonlyArray<{ address: string }>,
  ): Promise<EgressEvaluationResult> {
    const policy = await this.getPolicy(projectRef);
    return evaluateEgressTarget(url, channel, policy, resolvedAddresses);
  }

  private acquireSlot(projectRef: string, maxConcurrent: number): void {
    const current = this.activeConcurrency.get(projectRef) ?? 0;
    if (current >= maxConcurrent) {
      throw new EgressPolicyError(
        `Project ${projectRef} exceeded outbound concurrency limit (${maxConcurrent})`,
        "egress_concurrency_exceeded",
        429,
      );
    }
    this.activeConcurrency.set(projectRef, current + 1);
  }

  private releaseSlot(projectRef: string): void {
    const current = this.activeConcurrency.get(projectRef) ?? 0;
    if (current <= 1) {
      this.activeConcurrency.delete(projectRef);
    } else {
      this.activeConcurrency.set(projectRef, current - 1);
    }
  }

  private async recordAudit(entry: EgressAuditRecord, db: SQL = this.db): Promise<void> {
    try {
      await db`
        INSERT INTO project_egress_audit_logs (
          project_ref, channel, method, target_host, target_port,
          resolved_ip, decision, block_reason, http_status,
          response_bytes, duration_ms
        ) VALUES (
          ${entry.project_ref},
          ${entry.channel},
          ${entry.method},
          ${entry.target_host},
          ${entry.target_port},
          ${entry.resolved_ip},
          ${entry.decision},
          ${entry.block_reason},
          ${entry.http_status},
          ${entry.response_bytes},
          ${entry.duration_ms}
        )
      `;
    } catch {
      // Non-fatal if audit table is unavailable in unit tests
    }
  }

  async fetch(
    projectRef: string,
    channel: EgressChannel,
    urlValue: string,
    init: RequestInit = {},
    options: { timeoutMs?: number; maxResponseBytes?: number; maxRedirects?: number } = {},
  ): Promise<Response> {
    const startedAt = Date.now();
    const method = (init.method || "GET").toUpperCase();
    const policy = await this.getPolicy(projectRef);
    const preflight = evaluateEgressTarget(urlValue, channel, policy);
    if (!preflight.allowed) {
      await this.recordAudit({
        project_ref: projectRef,
        channel,
        method,
        target_host: preflight.hostname ?? "invalid",
        target_port: preflight.port ?? null,
        resolved_ip: null,
        decision: "blocked",
        block_reason: `${preflight.code}: ${preflight.reason}`,
        http_status: null,
        response_bytes: null,
        duration_ms: Date.now() - startedAt,
      });
      throw new EgressPolicyError(preflight.reason, preflight.code, 403);
    }

    const effectiveTimeoutMs = Math.min(
      options.timeoutMs ?? preflight.effectiveTimeoutMs,
      policy.timeout_ms,
    );
    const effectiveMaxBytes = Math.min(
      options.maxResponseBytes ?? preflight.effectiveMaxResponseBytes,
      policy.max_response_bytes,
    );
    const maxRedirects = options.maxRedirects ?? policy.max_redirects;

    this.acquireSlot(projectRef, policy.max_concurrent_requests);
    let lastResolvedIp: string | null = null;
    try {
      const response = await this.executor(preflight.url, init, {
        timeoutMs: effectiveTimeoutMs,
        maxResponseBytes: effectiveMaxBytes,
        maxRedirects,
        allowPrivateAddresses: policy.allow_private_addresses,
        policyCheck: (resolvedUrl, addresses) => {
          lastResolvedIp = addresses[0]?.address ?? null;
          const decision = evaluateEgressTarget(resolvedUrl.toString(), channel, policy, addresses);
          if (!decision.allowed) {
            throw new EgressPolicyError(decision.reason, decision.code, 403);
          }
        },
      });
      const contentLengthHeader = response.headers.get("content-length");
      const parsedLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : null;
      await this.recordAudit({
        project_ref: projectRef,
        channel,
        method,
        target_host: preflight.hostname,
        target_port: preflight.port,
        resolved_ip: lastResolvedIp,
        decision: "allowed",
        block_reason: null,
        http_status: response.status,
        response_bytes: Number.isFinite(parsedLength) ? parsedLength : null,
        duration_ms: Date.now() - startedAt,
      });
      return response;
    } catch (error: unknown) {
      if (error instanceof EgressPolicyError) {
        await this.recordAudit({
          project_ref: projectRef,
          channel,
          method,
          target_host: preflight.hostname,
          target_port: preflight.port,
          resolved_ip: lastResolvedIp,
          decision: "blocked",
          block_reason: `${error.code}: ${error.message}`,
          http_status: null,
          response_bytes: null,
          duration_ms: Date.now() - startedAt,
        });
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      const isPolicyMessage = message.includes("private or local address") || message.includes("url host is not allowed");
      await this.recordAudit({
        project_ref: projectRef,
        channel,
        method,
        target_host: normalizedEgressHostname(new URL(preflight.url).hostname),
        target_port: preflight.port,
        resolved_ip: lastResolvedIp,
        decision: isPolicyMessage ? "blocked" : "allowed",
        block_reason: message.slice(0, 512),
        http_status: null,
        response_bytes: null,
        duration_ms: Date.now() - startedAt,
      });
      throw error;
    } finally {
      this.releaseSlot(projectRef);
    }
  }

  async listAuditLogs(
    projectRef: string,
    filters: { channel?: EgressChannel; decision?: "allowed" | "blocked"; limit?: number } = {},
    db: SQL = this.db,
  ): Promise<EgressAuditRecord[]> {
    const limit = Math.max(1, Math.min(200, Math.trunc(filters.limit ?? 50)));
    const channelFilter = filters.channel ?? null;
    const decisionFilter = filters.decision ?? null;
    const rows = await db`
      SELECT id, project_ref, channel, method, target_host, target_port,
             resolved_ip, decision, block_reason, http_status,
             response_bytes, duration_ms, created_at
      FROM project_egress_audit_logs
      WHERE project_ref = ${projectRef}
        AND (${channelFilter}::text IS NULL OR channel = ${channelFilter})
        AND (${decisionFilter}::text IS NULL OR decision = ${decisionFilter})
      ORDER BY created_at DESC
      LIMIT ${limit}
    ` as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      channel: String(row["channel"]) as EgressChannel,
      method: String(row["method"]),
      target_host: String(row["target_host"]),
      target_port: typeof row["target_port"] === "number" ? row["target_port"] : null,
      resolved_ip: row["resolved_ip"] ? String(row["resolved_ip"]) : null,
      decision: (row["decision"] === "blocked" ? "blocked" : "allowed"),
      block_reason: row["block_reason"] ? String(row["block_reason"]) : null,
      http_status: typeof row["http_status"] === "number" ? row["http_status"] : null,
      response_bytes: typeof row["response_bytes"] === "number" ? row["response_bytes"] : null,
      duration_ms: typeof row["duration_ms"] === "number" ? row["duration_ms"] : null,
      created_at: new Date(String(row["created_at"])).toISOString(),
    }));
  }
}

export const egressProxyService = new EgressProxyService();
