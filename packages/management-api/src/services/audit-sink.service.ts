import { createHash, createHmac, randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { appendAuditEvent } from "./audit.service";
import { sanitizeStorageTarget } from "./document-render.service";
import { egressProxyService, EgressPolicyError } from "./egress-proxy.service";
import {
  projectControlSecretsService,
  readManagedControlSecret,
} from "./project-control-secrets.service";
import { StorageService } from "./storage.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";

export const AUDIT_SINK_KINDS = ["webhook", "siem_cef", "storage_archive"] as const;
export type AuditSinkKind = (typeof AUDIT_SINK_KINDS)[number];

export interface ProjectAuditSinkRecord {
  id: string;
  project_ref: string;
  name: string;
  kind: AuditSinkKind;
  destination: string;
  secret_name: string | null;
  enabled: boolean;
  last_flushed_sequence: number;
  last_flushed_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface UpsertAuditSinkInput {
  id?: string;
  name: string;
  kind: AuditSinkKind;
  destination: string;
  signing_secret?: string;
  enabled?: boolean;
}

export interface AppAuditEventInput {
  actor: string;
  actor_type?: string;
  action: string;
  resource_type: string;
  resource_id: string;
  request_id?: string;
  details?: Record<string, unknown>;
}

export interface AuditChainEventRow {
  id: string;
  project_ref: string | null;
  actor: string;
  actor_type: string;
  action: string;
  method: string;
  path: string;
  status: number | null;
  request_id: string | null;
  source: string;
  metadata: Record<string, unknown>;
  previous_hash: string | null;
  event_hash: string | null;
  chain_sequence: number;
  created_at: string;
}

const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function sanitizeCefField(value: string): string {
  return value.replace(/[\\|]/g, "\\$&").replace(/[\r\n]/g, " ");
}

function sanitizeCefExtensionValue(value: string): string {
  return value.replace(/[=\\]/g, "\\$&").replace(/[\r\n]/g, " ");
}

export function formatCefLine(entry: AuditChainEventRow): string {
  const severity = entry.status && entry.status >= 400 ? 7 : 3;
  const sigId = sanitizeCefField(entry.action);
  const name = sanitizeCefField(`${entry.method} ${entry.path}`);
  const ext = [
    `rt=${Date.parse(entry.created_at) || Date.now()}`,
    `suser=${sanitizeCefExtensionValue(entry.actor)}`,
    `cs1=${sanitizeCefExtensionValue(entry.project_ref ?? "")}`,
    "cs1Label=projectRef",
    `cs2=${sanitizeCefExtensionValue(entry.event_hash ?? "")}`,
    "cs2Label=eventHash",
    `cn1=${entry.chain_sequence}`,
    "cn1Label=chainSeq",
  ].join(" ");
  return `CEF:0|SupaCloud|PlatformAudit|1.0|${sigId}|${name}|${severity}|${ext}`;
}

export interface AuditSinkDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  appendAudit?: typeof appendAuditEvent;
  upsertSecret?: (projectRef: string, name: string, value: string) => Promise<unknown>;
  readSecret?: (projectRef: string, name: string) => Promise<string | null>;
  egressFetch?: (projectRef: string, url: string, init: RequestInit) => Promise<Response>;
  uploadToStorage?: (projectRef: string, bucket: string, path: string, data: Uint8Array, contentType: string) => Promise<boolean>;
  now?: () => number;
}

export class AuditSinkService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: AuditSinkDependencies;

  constructor(deps: AuditSinkDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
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
      CREATE TABLE IF NOT EXISTS project_audit_sinks (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        name text NOT NULL,
        kind text NOT NULL CHECK (kind IN ('webhook', 'siem_cef', 'storage_archive')),
        destination text NOT NULL,
        secret_name text,
        enabled boolean NOT NULL DEFAULT true,
        last_flushed_sequence bigint NOT NULL DEFAULT 0,
        last_flushed_at timestamptz,
        last_error text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (project_ref, name)
      );
      CREATE INDEX IF NOT EXISTS idx_proj_audit_sinks_project
        ON project_audit_sinks (project_ref, enabled);
    `).then(() => undefined).catch((err: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw err;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private mapSink(row: Record<string, unknown>): ProjectAuditSinkRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      name: String(row["name"]),
      kind: row["kind"] as AuditSinkKind,
      destination: String(row["destination"]),
      secret_name: typeof row["secret_name"] === "string" ? row["secret_name"] : null,
      enabled: row["enabled"] !== false,
      last_flushed_sequence: Number(row["last_flushed_sequence"] ?? 0),
      last_flushed_at: row["last_flushed_at"]
        ? new Date(row["last_flushed_at"] as string | number | Date).toISOString()
        : null,
      last_error: typeof row["last_error"] === "string" ? row["last_error"] : null,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  private mapAuditRow(row: Record<string, unknown>): AuditChainEventRow {
    const rawMeta = row["metadata"];
    const metadata = rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
      ? (rawMeta as Record<string, unknown>)
      : typeof rawMeta === "string" && rawMeta.trim()
        ? (JSON.parse(rawMeta) as Record<string, unknown>)
        : {};
    return {
      id: String(row["id"]),
      project_ref: typeof row["project_ref"] === "string" ? row["project_ref"] : null,
      actor: String(row["actor"] ?? "system"),
      actor_type: String(row["actor_type"] ?? "service"),
      action: String(row["action"] ?? ""),
      method: String(row["method"] ?? "EVENT"),
      path: String(row["path"] ?? ""),
      status: typeof row["status"] === "number" ? row["status"] : null,
      request_id: typeof row["request_id"] === "string" ? row["request_id"] : null,
      source: String(row["source"] ?? "application"),
      metadata,
      previous_hash: typeof row["previous_hash"] === "string" ? row["previous_hash"] : null,
      event_hash: typeof row["event_hash"] === "string" ? row["event_hash"] : null,
      chain_sequence: Number(row["chain_sequence"] ?? 0),
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
    };
  }

  async appendAppAuditEvent(projectRef: string, input: AppAuditEventInput): Promise<Record<string, unknown>> {
    await this.getProjectOrThrow(projectRef);
    const actor = input.actor?.trim();
    const action = input.action?.trim();
    const resourceType = input.resource_type?.trim();
    const resourceId = input.resource_id?.trim();
    if (!actor || !action || !resourceType || !resourceId) {
      throw new ValidationError("Audit event requires actor, action, resource_type, and resource_id");
    }
    const appendFn = this.deps.appendAudit ?? appendAuditEvent;
    return await appendFn({
      projectRef,
      actor,
      actorType: input.actor_type?.trim() || "app_service",
      action,
      method: "EVENT",
      path: `/v1/projects/${projectRef}/audit-sinks/record`,
      status: 200,
      requestId: input.request_id?.trim() || `aud_${randomUUID().replace(/-/g, "")}`,
      source: "supacloud:app-audit",
      metadata: {
        resource_type: resourceType,
        resource_id: resourceId,
        details: input.details ?? {},
      },
    });
  }

  async listSinks(projectRef: string): Promise<ProjectAuditSinkRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_audit_sinks
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapSink(r));
  }

  async upsertSink(projectRef: string, input: UpsertAuditSinkInput): Promise<ProjectAuditSinkRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const name = input.name.trim();
    if (!NAME_PATTERN.test(name)) {
      throw new ValidationError("Invalid audit sink name");
    }
    if (!AUDIT_SINK_KINDS.includes(input.kind)) {
      throw new ValidationError(`Unsupported audit sink kind: ${input.kind}`);
    }
    const destination = input.destination.trim();
    if (!destination) {
      throw new ValidationError("Audit sink requires destination (HTTPS URL or 'bucket/prefix')");
    }
    if (input.kind === "storage_archive") {
      const slashIdx = destination.indexOf("/");
      const bucket = slashIdx > 0 ? destination.slice(0, slashIdx) : destination;
      const prefix = slashIdx > 0 ? destination.slice(slashIdx + 1) : "audit-archive";
      sanitizeStorageTarget(bucket, `${prefix.replace(/\/+$/, "") || "audit"}/probe.jsonl`);
    } else {
      let parsed: URL;
      try {
        parsed = new URL(destination);
      } catch {
        throw new ValidationError("Webhook / SIEM audit sink destination must be a valid HTTP(S) URL");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new ValidationError("Audit sink URL must use http or https");
      }
    }

    const sinkId = input.id?.trim() || `asink_${randomUUID().replace(/-/g, "")}`;
    const secretName = `audit_sink_${name.replace(/[^a-z0-9_.-]/gi, "_").toLowerCase()}`;
    const hasSecretWrite = typeof input.signing_secret === "string" && input.signing_secret.trim().length > 0;
    if (hasSecretWrite) {
      if (this.deps.upsertSecret) {
        await this.deps.upsertSecret(projectRef, secretName, input.signing_secret!.trim());
      } else {
        await projectControlSecretsService.upsert(projectRef, "audit-sink", secretName, input.signing_secret!.trim());
      }
    }

    const rows = await this.db`
      INSERT INTO project_audit_sinks (
        id, project_ref, name, kind, destination, secret_name, enabled, updated_at
      )
      VALUES (
        ${sinkId},
        ${projectRef},
        ${name},
        ${input.kind},
        ${destination},
        ${hasSecretWrite ? secretName : null},
        ${input.enabled !== false},
        NOW()
      )
      ON CONFLICT (project_ref, name)
      DO UPDATE SET
        kind = EXCLUDED.kind,
        destination = EXCLUDED.destination,
        secret_name = COALESCE(EXCLUDED.secret_name, project_audit_sinks.secret_name),
        enabled = EXCLUDED.enabled,
        updated_at = NOW()
      RETURNING *
    `;
    return this.mapSink((rows[0] as Record<string, unknown>) ?? {});
  }

  async deleteSink(projectRef: string, sinkId: string): Promise<{ deleted: boolean }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      DELETE FROM project_audit_sinks
      WHERE project_ref = ${projectRef} AND id = ${sinkId}
      RETURNING id
    `;
    return { deleted: rows.length > 0 };
  }

  private async readSinkSecret(projectRef: string, secretName: string | null): Promise<string | null> {
    if (!secretName) return null;
    if (this.deps.readSecret) {
      return await this.deps.readSecret(projectRef, secretName);
    }
    return await readManagedControlSecret(this.db, {
      projectRef,
      scope: "audit-sink",
      name: secretName,
    });
  }

  async flushProjectSinks(
    projectRef: string,
    options: { batchSize?: number } = {},
  ): Promise<{
    project_ref: string;
    sinks_processed: number;
    events_exported: number;
    results: Array<{ sink_id: string; name: string; kind: AuditSinkKind; exported: number; checkpoint_hash: string | null }>;
  }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const batchSize = Math.max(1, Math.min(1000, Math.trunc(options.batchSize ?? 250)));
    const sinks = (await this.listSinks(projectRef)).filter((s) => s.enabled);

    const results: Array<{
      sink_id: string;
      name: string;
      kind: AuditSinkKind;
      exported: number;
      checkpoint_hash: string | null;
    }> = [];
    let totalExported = 0;

    for (const sink of sinks) {
      const eventRows = await this.db`
        SELECT id, project_ref, actor, actor_type, action, method, path, status,
               request_id, source, metadata, previous_hash, event_hash, chain_sequence, created_at
        FROM audit_logs
        WHERE project_ref = ${projectRef}
          AND chain_sequence IS NOT NULL
          AND chain_sequence > ${sink.last_flushed_sequence}
        ORDER BY chain_sequence ASC
        LIMIT ${batchSize}
      `;
      const events = (eventRows as unknown as Array<Record<string, unknown>>).map((r) => this.mapAuditRow(r));
      if (events.length === 0) {
        results.push({
          sink_id: sink.id,
          name: sink.name,
          kind: sink.kind,
          exported: 0,
          checkpoint_hash: null,
        });
        continue;
      }

      const lastEvent = events[events.length - 1]!;
      const checkpointHash = lastEvent.event_hash ?? null;

      try {
        if (sink.kind === "storage_archive") {
          const slashIdx = sink.destination.indexOf("/");
          const bucket = slashIdx > 0 ? sink.destination.slice(0, slashIdx) : sink.destination;
          const prefix = (slashIdx > 0 ? sink.destination.slice(slashIdx + 1) : "audit-archive").replace(/\/+$/, "");
          const stamp = new Date(this.nowMs()).toISOString().replace(/[:.]/g, "-");
          const fileBase = `${prefix}/${stamp}_${events[0]!.chain_sequence}-${lastEvent.chain_sequence}`;
          const jsonl = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
          const jsonlBytes = Buffer.from(jsonl, "utf8");
          const sha = createHash("sha256").update(jsonlBytes).digest("hex");
          const manifestBytes = Buffer.from(
            JSON.stringify(
              {
                project_ref: projectRef,
                from_sequence: events[0]!.chain_sequence,
                to_sequence: lastEvent.chain_sequence,
                count: events.length,
                checkpoint_hash: checkpointHash,
                jsonl_sha256: sha,
              },
              null,
              2,
            ),
            "utf8",
          );

          const uploadFn = this.deps.uploadToStorage
            ? this.deps.uploadToStorage
            : (ref: string, b: string, p: string, d: Uint8Array, ct: string) =>
                StorageService.uploadFile(ref, b, p, Buffer.from(d), ct);
          const jsonlTarget = sanitizeStorageTarget(bucket, `${fileBase}.jsonl`);
          const manifestTarget = sanitizeStorageTarget(bucket, `${fileBase}.manifest.json`);
          const okA = await uploadFn(projectRef, jsonlTarget.bucket, jsonlTarget.path, jsonlBytes, "application/x-ndjson");
          const okB = await uploadFn(projectRef, manifestTarget.bucket, manifestTarget.path, manifestBytes, "application/json");
          if (!okA || !okB) {
            throw new AppError("Failed writing immutable audit archive to storage", 502, "AUDIT_SINK_ARCHIVE_FAILED");
          }
        } else {
          const payload = sink.kind === "siem_cef"
            ? `${events.map(formatCefLine).join("\n")}\n`
            : JSON.stringify({
                project_ref: projectRef,
                sink_id: sink.id,
                from_sequence: events[0]!.chain_sequence,
                to_sequence: lastEvent.chain_sequence,
                checkpoint_hash: checkpointHash,
                events,
              });
          const headers: Record<string, string> = {
            "content-type": sink.kind === "siem_cef" ? "text/plain; charset=utf-8" : "application/json",
            "x-supacloud-audit-checkpoint": checkpointHash ?? "",
          };
          const secret = await this.readSinkSecret(projectRef, sink.secret_name);
          if (secret) {
            headers["x-supacloud-signature-256"] = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
          }

          let res: Response;
          try {
            const init: RequestInit = { method: "POST", headers, body: payload };
            res = this.deps.egressFetch
              ? await this.deps.egressFetch(projectRef, sink.destination, init)
              : await egressProxyService.fetch(projectRef, "log_drain", sink.destination, init, { timeoutMs: 10_000 });
          } catch (error: unknown) {
            if (error instanceof EgressPolicyError) {
              throw new AppError(error.message, error.statusCode, error.code);
            }
            throw error;
          }
          if (!res.ok) {
            throw new AppError(`Audit sink destination rejected flush (HTTP ${res.status})`, 502, "AUDIT_SINK_DELIVERY_FAILED");
          }
        }

        await this.db`
          UPDATE project_audit_sinks
          SET last_flushed_sequence = ${lastEvent.chain_sequence},
              last_flushed_at = NOW(),
              last_error = NULL,
              updated_at = NOW()
          WHERE project_ref = ${projectRef} AND id = ${sink.id}
        `;
        totalExported += events.length;
        results.push({
          sink_id: sink.id,
          name: sink.name,
          kind: sink.kind,
          exported: events.length,
          checkpoint_hash: checkpointHash,
        });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        await this.db`
          UPDATE project_audit_sinks
          SET last_error = ${msg.slice(0, 500)}, updated_at = NOW()
          WHERE project_ref = ${projectRef} AND id = ${sink.id}
        `.catch(() => undefined);
        throw error;
      }
    }

    return {
      project_ref: projectRef,
      sinks_processed: sinks.length,
      events_exported: totalExported,
      results,
    };
  }

  async flushDueSinks(limitProjects = 25): Promise<{ projects_checked: number; events_exported: number }> {
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(100, Math.trunc(limitProjects)));
    const rows = await this.db`
      SELECT DISTINCT project_ref
      FROM project_audit_sinks
      WHERE enabled = true
      LIMIT ${bounded}
    `;
    let eventsExported = 0;
    for (const row of rows as unknown as Array<Record<string, unknown>>) {
      const ref = String(row["project_ref"]);
      try {
        const res = await this.flushProjectSinks(ref);
        eventsExported += res.events_exported;
      } catch {
        // Recorded in last_error on sink row
      }
    }
    return { projects_checked: rows.length, events_exported: eventsExported };
  }
}

export const auditSinkService = new AuditSinkService();

export const auditSinkInternals = {
  formatCefLine,
};
