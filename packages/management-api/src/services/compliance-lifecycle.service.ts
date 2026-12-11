import { createHash, randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { getProjectDb, resolveDbName, sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { StorageService } from "./storage.service";
import { NotFoundError, ValidationError } from "../utils/errors";

export const PII_CATEGORIES = [
  "email",
  "phone",
  "cn_id_card",
  "ssn",
  "credit_card",
  "ipv4",
  "secret_token",
] as const;
export type PiiCategory = (typeof PII_CATEGORIES)[number];

export type PiiRedactionMode = "mask" | "partial" | "hash";

export interface PiiRedactionFinding {
  category: PiiCategory;
  count: number;
}

export interface StorageLifecycleRule {
  id: string;
  project_ref: string;
  bucket: string;
  prefix: string;
  expire_after_days: number;
  enabled: boolean;
  last_run_at: string | null;
  last_deleted_count: number;
  created_at: string;
  updated_at: string;
}

export interface ErasureRequestInput {
  subject_id: string;
  emails?: string[];
  tables?: Array<{ schema?: string; table: string; column: string }>;
  storage_prefixes?: Array<{ bucket: string; prefix: string }>;
  search_collections?: string[];
  scrub_notifications?: boolean;
  dry_run?: boolean;
}

export interface ErasureRequestRecord {
  id: string;
  project_ref: string;
  subject_id: string;
  targets: Record<string, unknown>;
  dry_run: boolean;
  status: "completed" | "failed";
  summary: Record<string, unknown>;
  created_at: string;
  completed_at: string | null;
}

const SQL_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const COLLECTION_NAME_PATTERN = /^[a-z][a-z0-9_]{1,48}$/;

function validateSqlIdentifier(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SQL_IDENTIFIER_PATTERN.test(trimmed)) {
    throw new ValidationError(`Invalid SQL identifier for ${label}: '${value}'`);
  }
  return trimmed;
}

export function luhnCheck(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function formatPiiReplacement(category: PiiCategory, rawMatch: string, mode: PiiRedactionMode): string {
  const tag = category.toUpperCase();
  if (mode === "hash") {
    const hex = createHash("sha256").update(rawMatch).digest("hex").slice(0, 8);
    return `[HASH:${tag}:${hex}]`;
  }
  if (mode === "partial") {
    if (category === "email") {
      const atIdx = rawMatch.indexOf("@");
      if (atIdx > 0) return `${rawMatch[0]}***${rawMatch.slice(atIdx)}`;
    }
    if (category === "phone") {
      return rawMatch.length >= 7
        ? `${rawMatch.slice(0, 3)}****${rawMatch.slice(-4)}`
        : "***";
    }
    if (category === "cn_id_card" || category === "ssn" || category === "credit_card") {
      return rawMatch.length > 4 ? `****${rawMatch.slice(-4)}` : "****";
    }
    if (category === "secret_token") {
      return rawMatch.length > 8 ? `${rawMatch.slice(0, 4)}***${rawMatch.slice(-2)}` : "***";
    }
  }
  return `[REDACTED:${tag}]`;
}

export function redactPiiText(
  text: string,
  options: { categories?: readonly PiiCategory[]; mode?: PiiRedactionMode } = {},
): { redacted: string; findings: PiiRedactionFinding[] } {
  const active = new Set<PiiCategory>(
    options.categories && options.categories.length > 0 ? options.categories : PII_CATEGORIES,
  );
  const mode: PiiRedactionMode = options.mode ?? "mask";
  const counts = new Map<PiiCategory, number>();
  let result = text;

  const bump = (category: PiiCategory, raw: string): string => {
    counts.set(category, (counts.get(category) ?? 0) + 1);
    return formatPiiReplacement(category, raw, mode);
  };

  if (active.has("secret_token")) {
    // JWT tokens & common API key prefixes (sk-, ghp_, AKIA...)
    result = result.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, (m) =>
      bump("secret_token", m),
    );
    result = result.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, (m) =>
      bump("secret_token", m),
    );
  }

  if (active.has("email")) {
    result = result.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, (m) =>
      bump("email", m),
    );
  }

  if (active.has("cn_id_card")) {
    result = result.replace(/\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g, (m) =>
      bump("cn_id_card", m),
    );
  }

  if (active.has("ssn")) {
    result = result.replace(/\b\d{3}-\d{2}-\d{4}\b/g, (m) => bump("ssn", m));
  }

  if (active.has("credit_card")) {
    result = result.replace(/\b(?:\d[ -]*?){13,19}\b/g, (m) => {
      const digits = m.replace(/\D/g, "");
      if (digits.length >= 13 && digits.length <= 19 && luhnCheck(digits)) {
        return bump("credit_card", m);
      }
      return m;
    });
  }

  if (active.has("phone")) {
    result = result.replace(/(?:\+86[-\s]?)?1[3-9]\d{9}\b|\+[1-9]\d{1,2}[-\s]?\d{6,12}\b/g, (m) =>
      bump("phone", m),
    );
  }

  if (active.has("ipv4")) {
    result = result.replace(/\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g, (m) =>
      bump("ipv4", m),
    );
  }

  const findings: PiiRedactionFinding[] = [...counts.entries()].map(([category, count]) => ({
    category,
    count,
  }));
  return { redacted: result, findings };
}

export function redactPiiValue<T>(
  value: T,
  options: { categories?: readonly PiiCategory[]; mode?: PiiRedactionMode } = {},
): { redacted: T; findings: PiiRedactionFinding[] } {
  const aggregate = new Map<PiiCategory, number>();

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      const res = redactPiiText(node, options);
      for (const f of res.findings) {
        aggregate.set(f.category, (aggregate.get(f.category) ?? 0) + f.count);
      }
      return res.redacted;
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = walk(v);
      }
      return out;
    }
    return node;
  };

  const redacted = walk(value) as T;
  const findings: PiiRedactionFinding[] = [...aggregate.entries()].map(([category, count]) => ({
    category,
    count,
  }));
  return { redacted, findings };
}

export interface ComplianceLifecycleDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  getTenantDb?: (projectRef: string) => Promise<SQL>;
  deleteStorageFile?: (projectRef: string, bucket: string, path: string) => Promise<boolean>;
}

export class ComplianceLifecycleService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: ComplianceLifecycleDependencies;

  constructor(deps: ComplianceLifecycleDependencies = {}) {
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

  private async tenantDb(projectRef: string): Promise<SQL> {
    if (this.deps.getTenantDb) return await this.deps.getTenantDb(projectRef);
    return getProjectDb(await resolveDbName(projectRef));
  }

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_storage_lifecycle_rules (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        bucket text NOT NULL,
        prefix text NOT NULL DEFAULT '',
        expire_after_days integer NOT NULL CHECK (expire_after_days >= 1 AND expire_after_days <= 3650),
        enabled boolean NOT NULL DEFAULT true,
        last_run_at timestamptz,
        last_deleted_count integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS idx_proj_storage_lifecycle_project
        ON project_storage_lifecycle_rules (project_ref, bucket);

      CREATE TABLE IF NOT EXISTS project_erasure_requests (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        subject_id text NOT NULL,
        targets jsonb NOT NULL DEFAULT '{}'::jsonb,
        dry_run boolean NOT NULL DEFAULT false,
        status text NOT NULL CHECK (status IN ('completed', 'failed')),
        summary jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        completed_at timestamptz
      );
      CREATE INDEX IF NOT EXISTS idx_proj_erasure_project
        ON project_erasure_requests (project_ref, created_at DESC);
    `).then(() => undefined).catch((error: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw error;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private mapRule(row: Record<string, unknown>): StorageLifecycleRule {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      bucket: String(row["bucket"]),
      prefix: String(row["prefix"] ?? ""),
      expire_after_days: Number(row["expire_after_days"]),
      enabled: row["enabled"] !== false,
      last_run_at: row["last_run_at"] ? new Date(row["last_run_at"] as string | number | Date).toISOString() : null,
      last_deleted_count: Number(row["last_deleted_count"] ?? 0),
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  private mapErasure(row: Record<string, unknown>): ErasureRequestRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      subject_id: String(row["subject_id"]),
      targets: (row["targets"] as Record<string, unknown>) ?? {},
      dry_run: Boolean(row["dry_run"]),
      status: row["status"] as "completed" | "failed",
      summary: (row["summary"] as Record<string, unknown>) ?? {},
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
      completed_at: row["completed_at"]
        ? new Date(row["completed_at"] as string | number | Date).toISOString()
        : null,
    };
  }

  async redact(
    projectRef: string,
    input: { text?: string; value?: unknown; categories?: PiiCategory[]; mode?: PiiRedactionMode },
  ): Promise<{ redacted: unknown; findings: PiiRedactionFinding[] }> {
    await this.getProjectOrThrow(projectRef);
    if (typeof input.text === "string") {
      return redactPiiText(input.text, { categories: input.categories, mode: input.mode });
    }
    if (input.value !== undefined) {
      return redactPiiValue(input.value, { categories: input.categories, mode: input.mode });
    }
    throw new ValidationError("PII redaction requires text or value");
  }

  async listLifecycleRules(projectRef: string): Promise<StorageLifecycleRule[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_storage_lifecycle_rules
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapRule(r));
  }

  async upsertLifecycleRule(
    projectRef: string,
    input: { id?: string; bucket: string; prefix?: string; expire_after_days: number; enabled?: boolean },
  ): Promise<StorageLifecycleRule> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bucket = input.bucket.trim();
    if (!bucket) throw new ValidationError("Lifecycle rule requires bucket");
    const days = Math.trunc(input.expire_after_days);
    if (!Number.isFinite(days) || days < 1 || days > 3650) {
      throw new ValidationError("expire_after_days must be between 1 and 3650");
    }
    const ruleId = input.id?.trim() || `life_${randomUUID().replace(/-/g, "")}`;
    const prefix = (input.prefix ?? "").trim().replace(/^\/+/, "");

    const rows = await this.db`
      INSERT INTO project_storage_lifecycle_rules (
        id, project_ref, bucket, prefix, expire_after_days, enabled, updated_at
      )
      VALUES (
        ${ruleId}, ${projectRef}, ${bucket}, ${prefix}, ${days}, ${input.enabled !== false}, NOW()
      )
      ON CONFLICT (id)
      DO UPDATE SET
        bucket = EXCLUDED.bucket,
        prefix = EXCLUDED.prefix,
        expire_after_days = EXCLUDED.expire_after_days,
        enabled = EXCLUDED.enabled,
        updated_at = NOW()
      RETURNING *
    `;
    return this.mapRule((rows[0] as Record<string, unknown>) ?? {});
  }

  async deleteLifecycleRule(projectRef: string, ruleId: string): Promise<{ deleted: boolean }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      DELETE FROM project_storage_lifecycle_rules
      WHERE project_ref = ${projectRef} AND id = ${ruleId}
      RETURNING id
    `;
    return { deleted: rows.length > 0 };
  }

  async runLifecycleSweep(
    projectRef: string,
    options: { dry_run?: boolean } = {},
  ): Promise<{
    dry_run: boolean;
    rules_evaluated: number;
    matched_objects: number;
    deleted_objects: number;
    details: Array<{ rule_id: string; bucket: string; prefix: string; matched: number; deleted: number }>;
  }> {
    const rules = (await this.listLifecycleRules(projectRef)).filter((r) => r.enabled);
    const dryRun = Boolean(options.dry_run);
    const tenant = await this.tenantDb(projectRef);

    let totalMatched = 0;
    let totalDeleted = 0;
    const details: Array<{ rule_id: string; bucket: string; prefix: string; matched: number; deleted: number }> = [];

    for (const rule of rules) {
      const rows = (await tenant.unsafe(
        `SELECT id, name
         FROM storage.objects
         WHERE bucket_id = $1
           AND ($2 = '' OR name LIKE $2 || '%')
           AND created_at < NOW() - make_interval(days => $3)
         LIMIT 500`,
        [rule.bucket, rule.prefix, rule.expire_after_days],
      )) as Array<{ id: string; name: string }>;

      let ruleDeleted = 0;
      if (!dryRun) {
        for (const obj of rows) {
          const removed = this.deps.deleteStorageFile
            ? await this.deps.deleteStorageFile(projectRef, rule.bucket, obj.name)
            : await StorageService.deleteFile(projectRef, rule.bucket, obj.name).catch(() => false);
          if (removed) {
            await tenant.unsafe("DELETE FROM storage.objects WHERE bucket_id = $1 AND id = $2", [
              rule.bucket,
              obj.id,
            ]);
            ruleDeleted += 1;
          }
        }
        await this.db`
          UPDATE project_storage_lifecycle_rules
          SET last_run_at = NOW(), last_deleted_count = ${ruleDeleted}, updated_at = NOW()
          WHERE project_ref = ${projectRef} AND id = ${rule.id}
        `;
      }

      totalMatched += rows.length;
      totalDeleted += ruleDeleted;
      details.push({
        rule_id: rule.id,
        bucket: rule.bucket,
        prefix: rule.prefix,
        matched: rows.length,
        deleted: ruleDeleted,
      });
    }

    return {
      dry_run: dryRun,
      rules_evaluated: rules.length,
      matched_objects: totalMatched,
      deleted_objects: totalDeleted,
      details,
    };
  }

  async executeErasure(projectRef: string, input: ErasureRequestInput): Promise<ErasureRequestRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const subjectId = input.subject_id?.trim();
    if (!subjectId) throw new ValidationError("Erasure requires subject_id");
    const dryRun = Boolean(input.dry_run);
    const tenant = await this.tenantDb(projectRef);

    const tableSummary: Record<string, number> = {};
    for (const target of input.tables ?? []) {
      const schemaName = validateSqlIdentifier(target.schema ?? "public", "schema");
      const tableName = validateSqlIdentifier(target.table, "table");
      const colName = validateSqlIdentifier(target.column, "column");
      const key = `${schemaName}.${tableName}`;
      if (dryRun) {
        const rows = (await tenant.unsafe(
          `SELECT COUNT(*)::int AS count FROM "${schemaName}"."${tableName}" WHERE "${colName}"::text = $1`,
          [subjectId],
        )) as Array<{ count: number }>;
        tableSummary[key] = Number(rows[0]?.count ?? 0);
      } else {
        const rows = (await tenant.unsafe(
          `DELETE FROM "${schemaName}"."${tableName}" WHERE "${colName}"::text = $1 RETURNING "${colName}"`,
          [subjectId],
        )) as Array<unknown>;
        tableSummary[key] = rows.length;
      }
    }

    const storageSummary: Record<string, number> = {};
    for (const item of input.storage_prefixes ?? []) {
      const bucket = item.bucket.trim();
      const prefix = item.prefix.trim().replace(/^\/+/, "");
      const objs = (await tenant.unsafe(
        `SELECT id, name FROM storage.objects WHERE bucket_id = $1 AND name LIKE $2 || '%'`,
        [bucket, prefix],
      )) as Array<{ id: string; name: string }>;
      if (dryRun) {
        storageSummary[`${bucket}/${prefix}`] = objs.length;
      } else {
        let deleted = 0;
        for (const obj of objs) {
          const ok = this.deps.deleteStorageFile
            ? await this.deps.deleteStorageFile(projectRef, bucket, obj.name)
            : await StorageService.deleteFile(projectRef, bucket, obj.name).catch(() => false);
          if (ok) {
            await tenant.unsafe("DELETE FROM storage.objects WHERE bucket_id = $1 AND id = $2", [bucket, obj.id]);
            deleted += 1;
          }
        }
        storageSummary[`${bucket}/${prefix}`] = deleted;
      }
    }

    const searchSummary: Record<string, number> = {};
    for (const collection of input.search_collections ?? []) {
      const validCol = collection.trim();
      if (!COLLECTION_NAME_PATTERN.test(validCol)) {
        throw new ValidationError(`Invalid search collection name: ${collection}`);
      }
      if (dryRun) {
        const rows = (await tenant.unsafe(
          `SELECT COUNT(*)::int AS count FROM supacloud_search."chunks_${validCol}" WHERE source_id = $1 OR metadata->>'user_id' = $1`,
          [subjectId],
        )) as Array<{ count: number }>;
        searchSummary[validCol] = Number(rows[0]?.count ?? 0);
      } else {
        const rows = (await tenant.unsafe(
          `DELETE FROM supacloud_search."chunks_${validCol}" WHERE source_id = $1 OR metadata->>'user_id' = $1 RETURNING id`,
          [subjectId],
        )) as Array<unknown>;
        searchSummary[validCol] = rows.length;
      }
    }

    let notificationsScrubbed = 0;
    if (input.scrub_notifications) {
      const recipients = [subjectId, ...(input.emails ?? [])].filter(Boolean);
      if (!dryRun) {
        for (const rec of recipients) {
          const rows = await this.db`
            DELETE FROM project_notification_inbox
            WHERE project_ref = ${projectRef} AND recipient = ${rec}
            RETURNING id
          `.catch(() => [] as Array<unknown>);
          notificationsScrubbed += rows.length;
        }
      } else {
        for (const rec of recipients) {
          const rows = await this.db`
            SELECT COUNT(*)::int AS count FROM project_notification_inbox
            WHERE project_ref = ${projectRef} AND recipient = ${rec}
          `.catch(() => [{ count: 0 }] as Array<{ count: number }>);
          notificationsScrubbed += Number(rows[0]?.count ?? 0);
        }
      }
    }

    const erasureId = `erase_${randomUUID().replace(/-/g, "")}`;
    const summary = {
      tables: tableSummary,
      storage: storageSummary,
      search: searchSummary,
      notifications_scrubbed: notificationsScrubbed,
    };

    const inserted = await this.db`
      INSERT INTO project_erasure_requests (
        id, project_ref, subject_id, targets, dry_run, status, summary, completed_at
      )
      VALUES (
        ${erasureId},
        ${projectRef},
        ${subjectId},
        ${JSON.stringify({
          tables: input.tables ?? [],
          storage_prefixes: input.storage_prefixes ?? [],
          search_collections: input.search_collections ?? [],
          scrub_notifications: Boolean(input.scrub_notifications),
        })}::text::jsonb,
        ${dryRun},
        'completed',
        ${JSON.stringify(summary)}::text::jsonb,
        NOW()
      )
      RETURNING *
    `;
    return this.mapErasure((inserted[0] as Record<string, unknown>) ?? {});
  }

  async listErasureRequests(projectRef: string, limit = 50): Promise<ErasureRequestRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = await this.db`
      SELECT * FROM project_erasure_requests
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapErasure(r));
  }

  async runDueLifecycleSweeps(
    options: { minIntervalMs?: number; limitProjects?: number } = {},
  ): Promise<{ projects_swept: number; deleted_objects: number }> {
    await this.ensureSchema();
    const minIntervalSec = Math.max(60, Math.trunc((options.minIntervalMs ?? 3_600_000) / 1000));
    const bounded = Math.max(1, Math.min(100, Math.trunc(options.limitProjects ?? 25)));
    const rows = await this.db`
      SELECT DISTINCT project_ref
      FROM project_storage_lifecycle_rules
      WHERE enabled = true
        AND (last_run_at IS NULL OR last_run_at <= NOW() - make_interval(secs => ${minIntervalSec}))
      LIMIT ${bounded}
    `;
    let deletedObjects = 0;
    for (const row of rows as unknown as Array<Record<string, unknown>>) {
      const ref = String(row["project_ref"]);
      try {
        const res = await this.runLifecycleSweep(ref, { dry_run: false });
        deletedObjects += res.deleted_objects;
      } catch {
        // Non-fatal per-project sweep failure
      }
    }
    return { projects_swept: rows.length, deleted_objects: deletedObjects };
  }
}

export const complianceLifecycleService = new ComplianceLifecycleService();

export const complianceLifecycleInternals = {
  luhnCheck,
  redactPiiText,
  redactPiiValue,
};
