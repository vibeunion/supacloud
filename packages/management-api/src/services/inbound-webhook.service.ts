import {
  createHash,
  createHmac,
  createVerify,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import {
  projectControlSecretsService,
  readManagedControlSecret,
} from "./project-control-secrets.service";
import { AppError, AuthError, NotFoundError, ValidationError } from "../utils/errors";

export const INBOUND_WEBHOOK_PROVIDERS = [
  "stripe",
  "github",
  "slack",
  "standard_webhooks",
  "feishu",
  "dingtalk",
  "wechat_pay",
  "hmac_sha256",
] as const;
export type InboundWebhookProvider = (typeof INBOUND_WEBHOOK_PROVIDERS)[number];

const ENDPOINT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const DEFAULT_TOLERANCE_SECONDS = 300;

export interface InboundWebhookEndpoint {
  id: string;
  project_ref: string;
  name: string;
  provider: InboundWebhookProvider;
  target_function: string | null;
  pgmq_queue: string;
  secret_name: string;
  signature_header: string | null;
  tolerance_seconds: number;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface InboundWebhookEventRecord {
  id: string;
  project_ref: string;
  endpoint_id: string;
  provider: InboundWebhookProvider;
  external_event_id: string | null;
  event_type: string;
  headers: Record<string, string>;
  raw_body: string;
  payload: unknown;
  signature_valid: boolean;
  status: "queued" | "dispatched" | "failed";
  error_message: string | null;
  received_at: string;
  processed_at: string | null;
}

export interface UpsertInboundWebhookEndpointInput {
  id?: string;
  name: string;
  provider: InboundWebhookProvider;
  signing_secret?: string;
  target_function?: string | null;
  pgmq_queue?: string;
  signature_header?: string | null;
  tolerance_seconds?: number;
  enabled?: boolean;
}

export interface VerifyInboundSignatureInput {
  provider: InboundWebhookProvider;
  secret: string;
  rawBody: string;
  headers: Record<string, string>;
  signatureHeader?: string | null;
  toleranceSeconds?: number;
  nowMs?: number;
}

function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k.toLowerCase()] = v;
  }
  return out;
}

function safeEqualText(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function safeEqualHex(expectedHex: string, providedHex: string): boolean {
  const cleanExpected = expectedHex.trim().toLowerCase();
  const cleanProvided = providedHex.trim().toLowerCase();
  if (!/^[a-f0-9]+$/.test(cleanProvided) || cleanExpected.length !== cleanProvided.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(cleanExpected, "hex"), Buffer.from(cleanProvided, "hex"));
}

function assertTimestampWindow(timestampSec: number, toleranceSeconds: number, nowMs: number): void {
  if (!Number.isFinite(timestampSec)) {
    throw new AuthError("Invalid webhook timestamp", "INVALID_WEBHOOK_TIMESTAMP");
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - timestampSec) > toleranceSeconds) {
    throw new AuthError("Webhook timestamp outside replay tolerance window", "WEBHOOK_REPLAY_EXPIRED");
  }
}

export function verifyInboundSignature(input: VerifyInboundSignatureInput): { valid: true; timestampSec?: number } {
  const headers = normalizeHeaders(input.headers);
  const secret = input.secret;
  if (!secret) {
    throw new AppError("Inbound webhook signing secret is not configured", 500, "WEBHOOK_SECRET_MISSING");
  }
  const tolerance = Math.max(10, Math.min(3600, Math.trunc(input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS)));
  const nowMs = input.nowMs ?? Date.now();

  switch (input.provider) {
    case "stripe": {
      const sigHeader = headers["stripe-signature"];
      if (!sigHeader) throw new AuthError("Missing stripe-signature header", "INVALID_WEBHOOK_SIGNATURE");
      let timestampRaw = "";
      const v1Signatures: string[] = [];
      for (const part of sigHeader.split(",")) {
        const eqIdx = part.indexOf("=");
        if (eqIdx <= 0) continue;
        const k = part.slice(0, eqIdx).trim();
        const v = part.slice(eqIdx + 1).trim();
        if (k === "t") timestampRaw = v;
        if (k === "v1") v1Signatures.push(v);
      }
      const ts = Number(timestampRaw);
      assertTimestampWindow(ts, tolerance, nowMs);
      const expected = createHmac("sha256", secret).update(`${timestampRaw}.${input.rawBody}`).digest("hex");
      if (!v1Signatures.some((sig) => safeEqualHex(expected, sig))) {
        throw new AuthError("Stripe webhook signature mismatch", "INVALID_WEBHOOK_SIGNATURE");
      }
      return { valid: true, timestampSec: ts };
    }

    case "github": {
      const sigHeader = headers["x-hub-signature-256"];
      if (!sigHeader || !sigHeader.startsWith("sha256=")) {
        throw new AuthError("Missing or malformed x-hub-signature-256", "INVALID_WEBHOOK_SIGNATURE");
      }
      const provided = sigHeader.slice("sha256=".length);
      const expected = createHmac("sha256", secret).update(input.rawBody).digest("hex");
      if (!safeEqualHex(expected, provided)) {
        throw new AuthError("GitHub webhook signature mismatch", "INVALID_WEBHOOK_SIGNATURE");
      }
      return { valid: true };
    }

    case "slack": {
      const tsRaw = headers["x-slack-request-timestamp"];
      const sigHeader = headers["x-slack-signature"];
      if (!tsRaw || !sigHeader || !sigHeader.startsWith("v0=")) {
        throw new AuthError("Missing Slack signature headers", "INVALID_WEBHOOK_SIGNATURE");
      }
      const ts = Number(tsRaw);
      assertTimestampWindow(ts, tolerance, nowMs);
      const expected = `v0=${createHmac("sha256", secret).update(`v0:${tsRaw}:${input.rawBody}`).digest("hex")}`;
      if (!safeEqualText(expected, sigHeader.trim())) {
        throw new AuthError("Slack webhook signature mismatch", "INVALID_WEBHOOK_SIGNATURE");
      }
      return { valid: true, timestampSec: ts };
    }

    case "standard_webhooks": {
      const msgId = headers["webhook-id"];
      const tsRaw = headers["webhook-timestamp"];
      const sigHeader = headers["webhook-signature"];
      if (!msgId || !tsRaw || !sigHeader) {
        throw new AuthError("Missing Standard Webhooks headers", "INVALID_WEBHOOK_SIGNATURE");
      }
      const ts = Number(tsRaw);
      assertTimestampWindow(ts, tolerance, nowMs);
      const keyBytes = secret.startsWith("whsec_")
        ? Buffer.from(secret.slice("whsec_".length), "base64")
        : Buffer.from(secret, "utf8");
      const expected = createHmac("sha256", keyBytes)
        .update(`${msgId}.${tsRaw}.${input.rawBody}`)
        .digest("base64");
      const candidates = sigHeader
        .split(/\s+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry.startsWith("v1,"))
        .map((entry) => entry.slice(3));
      if (!candidates.some((sig) => safeEqualText(expected, sig))) {
        throw new AuthError("Standard Webhooks signature mismatch", "INVALID_WEBHOOK_SIGNATURE");
      }
      return { valid: true, timestampSec: ts };
    }

    case "feishu": {
      const tsRaw = headers["x-lark-request-timestamp"];
      const nonce = headers["x-lark-request-nonce"];
      const sig = headers["x-lark-signature"];
      if (!tsRaw || nonce === undefined || !sig) {
        throw new AuthError("Missing Feishu/Lark signature headers", "INVALID_WEBHOOK_SIGNATURE");
      }
      const ts = Number(tsRaw);
      assertTimestampWindow(ts, tolerance, nowMs);
      const expected = createHash("sha256")
        .update(`${tsRaw}${nonce}${secret}${input.rawBody}`)
        .digest("hex");
      if (!safeEqualHex(expected, sig)) {
        throw new AuthError("Feishu webhook signature mismatch", "INVALID_WEBHOOK_SIGNATURE");
      }
      return { valid: true, timestampSec: ts };
    }

    case "dingtalk": {
      const tsRaw = headers["timestamp"];
      const sign = headers["sign"];
      if (!tsRaw || !sign) {
        throw new AuthError("Missing DingTalk timestamp/sign headers", "INVALID_WEBHOOK_SIGNATURE");
      }
      const tsMs = Number(tsRaw);
      assertTimestampWindow(Math.floor(tsMs / 1000), tolerance, nowMs);
      const expected = createHmac("sha256", secret).update(`${tsRaw}\n${secret}`).digest("base64");
      const decodedSign = decodeURIComponent(sign.trim());
      if (!safeEqualText(expected, sign.trim()) && !safeEqualText(expected, decodedSign)) {
        throw new AuthError("DingTalk webhook signature mismatch", "INVALID_WEBHOOK_SIGNATURE");
      }
      return { valid: true, timestampSec: Math.floor(tsMs / 1000) };
    }

    case "wechat_pay": {
      const tsRaw = headers["wechatpay-timestamp"];
      const nonce = headers["wechatpay-nonce"];
      const sig = headers["wechatpay-signature"];
      if (!tsRaw || !nonce || !sig) {
        throw new AuthError("Missing WeChat Pay signature headers", "INVALID_WEBHOOK_SIGNATURE");
      }
      const ts = Number(tsRaw);
      assertTimestampWindow(ts, tolerance, nowMs);
      const message = `${tsRaw}\n${nonce}\n${input.rawBody}\n`;
      if (secret.includes("BEGIN ")) {
        const verifier = createVerify("RSA-SHA256");
        verifier.update(message);
        if (!verifier.verify(secret, sig.trim(), "base64")) {
          throw new AuthError("WeChat Pay RSA signature mismatch", "INVALID_WEBHOOK_SIGNATURE");
        }
      } else {
        const expected = createHmac("sha256", secret).update(message).digest("base64");
        if (!safeEqualText(expected, sig.trim())) {
          throw new AuthError("WeChat Pay HMAC signature mismatch", "INVALID_WEBHOOK_SIGNATURE");
        }
      }
      return { valid: true, timestampSec: ts };
    }

    case "hmac_sha256": {
      const headerName = (input.signatureHeader || "x-supacloud-signature-256").toLowerCase();
      const sigHeader = headers[headerName] ?? headers["x-signature"];
      if (!sigHeader) {
        throw new AuthError(`Missing ${headerName} signature header`, "INVALID_WEBHOOK_SIGNATURE");
      }
      const trimmed = sigHeader.trim();
      const rawSig = trimmed.startsWith("sha256=") ? trimmed.slice("sha256=".length) : trimmed;
      const expectedHex = createHmac("sha256", secret).update(input.rawBody).digest("hex");
      const expectedBase64 = createHmac("sha256", secret).update(input.rawBody).digest("base64");
      if (!safeEqualHex(expectedHex, rawSig) && !safeEqualText(expectedBase64, rawSig)) {
        throw new AuthError("HMAC-SHA256 webhook signature mismatch", "INVALID_WEBHOOK_SIGNATURE");
      }
      return { valid: true };
    }
  }
}

function extractEventMetadata(
  provider: InboundWebhookProvider,
  headers: Record<string, string>,
  payload: unknown,
): { externalEventId: string | null; eventType: string } {
  const h = normalizeHeaders(headers);
  const record = payload && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};

  const headerEventId = h["webhook-id"] || h["x-github-delivery"] || h["x-event-id"] || h["x-request-id"];
  const bodyId = typeof record.id === "string"
    ? record.id
    : typeof record.event_id === "string"
      ? record.event_id
      : typeof record.uuid === "string"
        ? record.uuid
        : null;
  const externalEventId = headerEventId || bodyId || null;

  const eventType =
    h["x-github-event"]
    || (typeof record.type === "string" ? record.type : undefined)
    || (typeof record.event_type === "string" ? record.event_type : undefined)
    || (typeof record.event === "string" ? record.event : undefined)
    || `${provider}.event`;

  return { externalEventId, eventType };
}

export interface InboundWebhookDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  upsertSecret?: (projectRef: string, name: string, value: string) => Promise<unknown>;
  readSecret?: (projectRef: string, name: string) => Promise<string | null>;
  enqueuePgmq?: (queue: string, payload: Record<string, unknown>) => Promise<void>;
  dispatchFetch?: (url: string, init: RequestInit) => Promise<Response>;
  edgeFunctionBaseUrl?: string;
  now?: () => number;
}

export class InboundWebhookService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: InboundWebhookDependencies;

  constructor(deps: InboundWebhookDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_inbound_webhook_endpoints (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        name text NOT NULL,
        provider text NOT NULL CHECK (provider IN ('stripe', 'github', 'slack', 'standard_webhooks', 'feishu', 'dingtalk', 'wechat_pay', 'hmac_sha256')),
        target_function text,
        pgmq_queue text NOT NULL,
        secret_name text NOT NULL,
        signature_header text,
        tolerance_seconds integer NOT NULL DEFAULT 300,
        enabled boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS idx_inbound_webhook_endpoints_project
        ON project_inbound_webhook_endpoints (project_ref, name);

      CREATE TABLE IF NOT EXISTS project_inbound_webhook_events (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        endpoint_id text NOT NULL,
        provider text NOT NULL,
        external_event_id text,
        event_type text NOT NULL,
        headers jsonb NOT NULL DEFAULT '{}'::jsonb,
        raw_body text NOT NULL,
        payload jsonb,
        signature_valid boolean NOT NULL DEFAULT true,
        status text NOT NULL CHECK (status IN ('queued', 'dispatched', 'failed')),
        error_message text,
        received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        processed_at timestamptz
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_inbound_webhook_events_dedup
        ON project_inbound_webhook_events (project_ref, endpoint_id, external_event_id)
        WHERE external_event_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_inbound_webhook_events_project_time
        ON project_inbound_webhook_events (project_ref, received_at DESC);
    `).then(() => undefined).catch((error: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw error;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private mapEndpoint(row: Record<string, unknown>): InboundWebhookEndpoint {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      name: String(row["name"]),
      provider: row["provider"] as InboundWebhookProvider,
      target_function: typeof row["target_function"] === "string" ? row["target_function"] : null,
      pgmq_queue: String(row["pgmq_queue"]),
      secret_name: String(row["secret_name"]),
      signature_header: typeof row["signature_header"] === "string" ? row["signature_header"] : null,
      tolerance_seconds: Number(row["tolerance_seconds"] ?? DEFAULT_TOLERANCE_SECONDS),
      enabled: row["enabled"] !== false,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  private mapEvent(row: Record<string, unknown>): InboundWebhookEventRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      endpoint_id: String(row["endpoint_id"]),
      provider: row["provider"] as InboundWebhookProvider,
      external_event_id: typeof row["external_event_id"] === "string" ? row["external_event_id"] : null,
      event_type: String(row["event_type"]),
      headers: (row["headers"] as Record<string, string>) ?? {},
      raw_body: String(row["raw_body"]),
      payload: row["payload"] ?? null,
      signature_valid: row["signature_valid"] !== false,
      status: row["status"] as InboundWebhookEventRecord["status"],
      error_message: typeof row["error_message"] === "string" ? row["error_message"] : null,
      received_at: new Date(row["received_at"] as string | number | Date).toISOString(),
      processed_at: row["processed_at"]
        ? new Date(row["processed_at"] as string | number | Date).toISOString()
        : null,
    };
  }

  private async upsertSecret(projectRef: string, name: string, value: string): Promise<void> {
    if (this.deps.upsertSecret) {
      await this.deps.upsertSecret(projectRef, name, value);
      return;
    }
    await projectControlSecretsService.upsert(projectRef, "inbound-webhook", name, value);
  }

  private async readSecret(projectRef: string, name: string): Promise<string | null> {
    if (this.deps.readSecret) {
      return await this.deps.readSecret(projectRef, name);
    }
    return await readManagedControlSecret(this.db, {
      projectRef,
      scope: "inbound-webhook",
      name,
    });
  }

  private async enqueueEvent(queue: string, payload: Record<string, unknown>): Promise<void> {
    if (this.deps.enqueuePgmq) {
      await this.deps.enqueuePgmq(queue, payload);
      return;
    }
    try {
      await this.db`
        SELECT CASE
          WHEN to_regprocedure('pgmq.send(text,jsonb)') IS NOT NULL
          THEN pgmq.send(${queue}, ${JSON.stringify(payload)}::text::jsonb)
          ELSE NULL
        END
      `;
    } catch {
      // Optional PGMQ best-effort enqueue; event table preserves full receipt
    }
  }

  async listEndpoints(projectRef: string): Promise<InboundWebhookEndpoint[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_inbound_webhook_endpoints
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapEndpoint(r));
  }

  async upsertEndpoint(
    projectRef: string,
    input: UpsertInboundWebhookEndpointInput,
  ): Promise<InboundWebhookEndpoint> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    if (!ENDPOINT_NAME_PATTERN.test(input.name?.trim() || "")) {
      throw new ValidationError("Invalid inbound webhook endpoint name");
    }
    if (!INBOUND_WEBHOOK_PROVIDERS.includes(input.provider)) {
      throw new ValidationError(`Unsupported inbound webhook provider: ${input.provider}`);
    }
    const endpointId = input.id?.trim() || `inwh_${randomUUID().replace(/-/g, "")}`;
    const secretName = `endpoint_${endpointId}_signing_secret`;
    const pgmqQueue = input.pgmq_queue?.trim() || `inbound_webhooks_${projectRef.replace(/[^a-zA-Z0-9_]/g, "_")}`;
    const tolerance = Math.max(10, Math.min(3600, Math.trunc(input.tolerance_seconds ?? DEFAULT_TOLERANCE_SECONDS)));

    if (typeof input.signing_secret === "string" && input.signing_secret.trim().length > 0) {
      await this.upsertSecret(projectRef, secretName, input.signing_secret.trim());
    }

    const rows = await this.db`
      INSERT INTO project_inbound_webhook_endpoints (
        id, project_ref, name, provider, target_function, pgmq_queue,
        secret_name, signature_header, tolerance_seconds, enabled, updated_at
      )
      VALUES (
        ${endpointId},
        ${projectRef},
        ${input.name.trim()},
        ${input.provider},
        ${input.target_function?.trim() || null},
        ${pgmqQueue},
        ${secretName},
        ${input.signature_header?.trim() || null},
        ${tolerance},
        ${input.enabled !== false},
        NOW()
      )
      ON CONFLICT (id)
      DO UPDATE SET
        name = EXCLUDED.name,
        provider = EXCLUDED.provider,
        target_function = EXCLUDED.target_function,
        pgmq_queue = EXCLUDED.pgmq_queue,
        signature_header = EXCLUDED.signature_header,
        tolerance_seconds = EXCLUDED.tolerance_seconds,
        enabled = EXCLUDED.enabled,
        updated_at = NOW()
      RETURNING *
    `;
    return this.mapEndpoint((rows[0] as Record<string, unknown>) ?? {});
  }

  async deleteEndpoint(projectRef: string, endpointId: string): Promise<{ deleted: boolean }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      DELETE FROM project_inbound_webhook_endpoints
      WHERE project_ref = ${projectRef} AND id = ${endpointId}
      RETURNING id
    `;
    return { deleted: rows.length > 0 };
  }

  async ingestWebhook(
    projectRef: string,
    endpointId: string,
    input: { rawBody: string; headers: Record<string, string> },
  ): Promise<{
    accepted: true;
    duplicate: boolean;
    event_id: string;
    external_event_id: string | null;
    event_type: string;
    pgmq_queue: string;
  }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();

    const endpointRows = await this.db`
      SELECT * FROM project_inbound_webhook_endpoints
      WHERE project_ref = ${projectRef} AND id = ${endpointId}
      LIMIT 1
    `;
    const endpointRow = endpointRows[0] as Record<string, unknown> | undefined;
    if (!endpointRow) {
      throw new NotFoundError("Inbound webhook endpoint", endpointId);
    }
    const endpoint = this.mapEndpoint(endpointRow);
    if (!endpoint.enabled) {
      throw new AppError("Inbound webhook endpoint is disabled", 403, "ENDPOINT_DISABLED");
    }

    const secret = await this.readSecret(projectRef, endpoint.secret_name);
    if (!secret) {
      throw new AppError("Inbound webhook endpoint signing secret is missing", 500, "WEBHOOK_SECRET_MISSING");
    }

    const headers = normalizeHeaders(input.headers);
    verifyInboundSignature({
      provider: endpoint.provider,
      secret,
      rawBody: input.rawBody,
      headers,
      signatureHeader: endpoint.signature_header,
      toleranceSeconds: endpoint.tolerance_seconds,
      nowMs: this.deps.now ? this.deps.now() : undefined,
    });

    let parsedPayload: unknown = null;
    if (input.rawBody.trim()) {
      try {
        parsedPayload = JSON.parse(input.rawBody);
      } catch {
        parsedPayload = null;
      }
    }
    const { externalEventId, eventType } = extractEventMetadata(endpoint.provider, headers, parsedPayload);

    if (externalEventId) {
      const existing = await this.db`
        SELECT id, event_type FROM project_inbound_webhook_events
        WHERE project_ref = ${projectRef}
          AND endpoint_id = ${endpointId}
          AND external_event_id = ${externalEventId}
        LIMIT 1
      `;
      const hit = existing[0] as Record<string, unknown> | undefined;
      if (hit) {
        return {
          accepted: true,
          duplicate: true,
          event_id: String(hit["id"]),
          external_event_id: externalEventId,
          event_type: String(hit["event_type"]),
          pgmq_queue: endpoint.pgmq_queue,
        };
      }
    }

    const eventId = `inwevt_${randomUUID().replace(/-/g, "")}`;
    await this.db`
      INSERT INTO project_inbound_webhook_events (
        id, project_ref, endpoint_id, provider, external_event_id, event_type,
        headers, raw_body, payload, signature_valid, status
      )
      VALUES (
        ${eventId},
        ${projectRef},
        ${endpointId},
        ${endpoint.provider},
        ${externalEventId},
        ${eventType},
        ${JSON.stringify(headers)}::text::jsonb,
        ${input.rawBody},
        ${parsedPayload === null ? null : JSON.stringify(parsedPayload)}::text::jsonb,
        true,
        'queued'
      )
    `;

    await this.enqueueEvent(endpoint.pgmq_queue, {
      event_id: eventId,
      endpoint_id: endpointId,
      project_ref: projectRef,
      provider: endpoint.provider,
      event_type: eventType,
      external_event_id: externalEventId,
      target_function: endpoint.target_function,
    });

    return {
      accepted: true,
      duplicate: false,
      event_id: eventId,
      external_event_id: externalEventId,
      event_type: eventType,
      pgmq_queue: endpoint.pgmq_queue,
    };
  }

  async listEvents(projectRef: string, limit = 50): Promise<InboundWebhookEventRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.min(Math.max(Math.trunc(limit), 1), 200);
    const rows = await this.db`
      SELECT * FROM project_inbound_webhook_events
      WHERE project_ref = ${projectRef}
      ORDER BY received_at DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapEvent(r));
  }

  async replayEvent(projectRef: string, eventId: string): Promise<{ replayed: true; event_id: string; pgmq_queue: string }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT e.*, ep.pgmq_queue, ep.target_function
      FROM project_inbound_webhook_events e
      JOIN project_inbound_webhook_endpoints ep
        ON ep.project_ref = e.project_ref AND ep.id = e.endpoint_id
      WHERE e.project_ref = ${projectRef} AND e.id = ${eventId}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("Inbound webhook event", eventId);

    const queue = String(row["pgmq_queue"]);
    await this.db`
      UPDATE project_inbound_webhook_events
      SET status = 'queued', error_message = NULL
      WHERE project_ref = ${projectRef} AND id = ${eventId}
    `;
    await this.enqueueEvent(queue, {
      event_id: eventId,
      endpoint_id: String(row["endpoint_id"]),
      project_ref: projectRef,
      provider: String(row["provider"]),
      event_type: String(row["event_type"]),
      external_event_id: row["external_event_id"] ?? null,
      target_function: row["target_function"] ?? null,
      replay: true,
    });
    return { replayed: true, event_id: eventId, pgmq_queue: queue };
  }

  async claimQueuedEvents(limit = 10): Promise<Array<InboundWebhookEventRecord & { target_function: string | null }>> {
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(50, Math.trunc(limit)));
    const rows = await this.db`
      SELECT e.*, ep.target_function
      FROM project_inbound_webhook_events e
      JOIN project_inbound_webhook_endpoints ep
        ON ep.project_ref = e.project_ref AND ep.id = e.endpoint_id
      WHERE e.status = 'queued'
        AND ep.target_function IS NOT NULL
        AND ep.target_function != ''
      ORDER BY e.received_at ASC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      ...this.mapEvent(row),
      target_function: typeof row["target_function"] === "string" ? row["target_function"] : null,
    }));
  }

  async dispatchQueuedEvent(
    event: InboundWebhookEventRecord & { target_function: string | null },
  ): Promise<{ dispatched: boolean; status: number }> {
    await this.ensureSchema();
    if (!event.target_function) {
      await this.db`
        UPDATE project_inbound_webhook_events
        SET status = 'dispatched', processed_at = NOW()
        WHERE project_ref = ${event.project_ref} AND id = ${event.id}
      `;
      return { dispatched: true, status: 204 };
    }
    const baseUrl = (
      this.deps.edgeFunctionBaseUrl
      ?? process.env.EDGE_RUNTIME_URL?.trim()
      ?? "http://127.0.0.1:9000"
    ).replace(/\/+$/, "");
    const targetUrl = `${baseUrl}/${encodeURIComponent(event.project_ref)}/${encodeURIComponent(event.target_function)}`;
    const fetcher = this.deps.dispatchFetch ?? fetch;
    try {
      const res = await fetcher(targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-supacloud-inbound-event-id": event.id,
          "x-supacloud-inbound-provider": event.provider,
          "x-supacloud-inbound-type": event.event_type,
        },
        body: event.raw_body || JSON.stringify(event.payload ?? {}),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        await this.db`
          UPDATE project_inbound_webhook_events
          SET status = 'failed',
              error_message = ${`Target function returned HTTP ${res.status}`},
              processed_at = NOW()
          WHERE project_ref = ${event.project_ref} AND id = ${event.id}
        `;
        return { dispatched: false, status: res.status };
      }
      await this.db`
        UPDATE project_inbound_webhook_events
        SET status = 'dispatched',
            error_message = NULL,
            processed_at = NOW()
        WHERE project_ref = ${event.project_ref} AND id = ${event.id}
      `;
      return { dispatched: true, status: res.status };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.db`
        UPDATE project_inbound_webhook_events
        SET status = 'failed',
            error_message = ${msg.slice(0, 500)},
            processed_at = NOW()
        WHERE project_ref = ${event.project_ref} AND id = ${event.id}
      `.catch(() => undefined);
      return { dispatched: false, status: 502 };
    }
  }
}

export const inboundWebhookService = new InboundWebhookService();

export const inboundWebhookInternals = {
  verifyInboundSignature,
  extractEventMetadata,
};
