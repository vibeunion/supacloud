import { createHash } from "node:crypto";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { NotFoundError, ValidationError } from "../utils/errors";

export const FLAG_VALUE_TYPES = ["boolean", "string", "number", "json"] as const;
export type FeatureFlagValueType = (typeof FLAG_VALUE_TYPES)[number];

export const FLAG_OPERATORS = [
  "eq",
  "neq",
  "in",
  "contains",
  "starts_with",
  "gt",
  "lt",
] as const;
export type FeatureFlagOperator = (typeof FLAG_OPERATORS)[number];

export interface FeatureFlagCondition {
  attribute: string;
  op: FeatureFlagOperator;
  value: unknown;
}

export interface FeatureFlagRule {
  id?: string;
  conditions: FeatureFlagCondition[];
  rollout_percentage?: number;
  variation: unknown;
}

export interface FeatureFlagEnvironmentOverride {
  enabled?: boolean;
  default_value?: unknown;
  rules?: FeatureFlagRule[];
}

export interface FeatureFlagRecord {
  project_ref: string;
  flag_key: string;
  enabled: boolean;
  value_type: FeatureFlagValueType;
  default_value: unknown;
  rules: FeatureFlagRule[];
  environment_overrides: Record<string, FeatureFlagEnvironmentOverride>;
  description: string | null;
  version: number;
  updated_by: string | null;
  updated_at: string;
}

export interface FeatureFlagHistoryRecord {
  id: number;
  project_ref: string;
  flag_key: string;
  version: number;
  snapshot: Record<string, unknown>;
  actor: string | null;
  created_at: string;
}

export interface FlagEvaluationContext {
  user_id?: string;
  org_id?: string;
  key?: string;
  environment?: string;
  attributes?: Record<string, unknown>;
}

export interface FlagEvaluationResult {
  key: string;
  value: unknown;
  value_type: FeatureFlagValueType;
  reason: "disabled" | "environment_override" | "rule" | "default" | "not_found";
  rule_id: string | null;
  version: number | null;
}

export interface UpsertFeatureFlagInput {
  enabled?: boolean;
  value_type?: FeatureFlagValueType;
  default_value: unknown;
  rules?: Array<
    | FeatureFlagRule
    | {
        id?: string;
        attribute: string;
        op: FeatureFlagOperator;
        value: unknown;
        rollout_percentage?: number;
        variation: unknown;
      }
  >;
  environment_overrides?: Record<string, FeatureFlagEnvironmentOverride>;
  description?: string | null;
}

const FLAG_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const CACHE_TTL_MS = 10_000;

export function computeRolloutBucket(projectRef: string, flagKey: string, bucketKey: string): number {
  const hex = createHash("sha256")
    .update(`${projectRef}:${flagKey}:${bucketKey}`)
    .digest("hex")
    .slice(0, 8);
  return (Number.parseInt(hex, 16) % 10_000) / 100;
}

function resolveAttribute(context: FlagEvaluationContext, attribute: string): unknown {
  if (attribute === "user_id") return context.user_id ?? context.attributes?.["user_id"];
  if (attribute === "org_id") return context.org_id ?? context.attributes?.["org_id"];
  if (attribute === "environment") return context.environment ?? context.attributes?.["environment"];
  if (attribute === "key") return context.key ?? context.attributes?.["key"];
  return context.attributes?.[attribute];
}

function matchesCondition(actual: unknown, op: FeatureFlagOperator, expected: unknown): boolean {
  switch (op) {
    case "eq":
      return actual === expected;
    case "neq":
      return actual !== expected;
    case "in":
      return Array.isArray(expected) ? expected.includes(actual) : false;
    case "contains":
      if (typeof actual === "string" && typeof expected === "string") return actual.includes(expected);
      if (Array.isArray(actual)) return actual.includes(expected);
      return false;
    case "starts_with":
      return typeof actual === "string" && typeof expected === "string" && actual.startsWith(expected);
    case "gt":
      return typeof actual === "number" && typeof expected === "number" && actual > expected;
    case "lt":
      return typeof actual === "number" && typeof expected === "number" && actual < expected;
  }
}

export function normalizeFlagRules(
  rawRules: UpsertFeatureFlagInput["rules"],
): FeatureFlagRule[] {
  if (!Array.isArray(rawRules)) return [];
  return rawRules.map((raw) => {
    if ("conditions" in raw && Array.isArray(raw.conditions)) {
      return {
        ...(raw.id ? { id: raw.id } : {}),
        conditions: raw.conditions,
        ...(raw.rollout_percentage !== undefined ? { rollout_percentage: raw.rollout_percentage } : {}),
        variation: raw.variation,
      };
    }
    const single = raw as {
      id?: string;
      attribute: string;
      op: FeatureFlagOperator;
      value: unknown;
      rollout_percentage?: number;
      variation: unknown;
    };
    return {
      ...(single.id ? { id: single.id } : {}),
      conditions: [{ attribute: single.attribute, op: single.op, value: single.value }],
      ...(single.rollout_percentage !== undefined ? { rollout_percentage: single.rollout_percentage } : {}),
      variation: single.variation,
    };
  });
}

export function evaluateFeatureFlag(
  flag: FeatureFlagRecord,
  context: FlagEvaluationContext = {},
): FlagEvaluationResult {
  if (!flag.enabled) {
    return {
      key: flag.flag_key,
      value: flag.default_value,
      value_type: flag.value_type,
      reason: "disabled",
      rule_id: null,
      version: flag.version,
    };
  }

  const envOverride = context.environment
    ? flag.environment_overrides?.[context.environment]
    : undefined;
  if (envOverride && envOverride.enabled === false) {
    return {
      key: flag.flag_key,
      value: envOverride.default_value !== undefined ? envOverride.default_value : flag.default_value,
      value_type: flag.value_type,
      reason: "environment_override",
      rule_id: null,
      version: flag.version,
    };
  }

  const activeRules = envOverride?.rules ?? flag.rules;
  const bucketKey = context.user_id
    ?? context.org_id
    ?? context.key
    ?? (typeof context.attributes?.["user_id"] === "string" ? String(context.attributes["user_id"]) : undefined)
    ?? (typeof context.attributes?.["org_id"] === "string" ? String(context.attributes["org_id"]) : undefined);

  for (const rule of activeRules) {
    const conditionsMatch = rule.conditions.every((cond) =>
      matchesCondition(resolveAttribute(context, cond.attribute), cond.op, cond.value),
    );
    if (!conditionsMatch) continue;

    if (rule.rollout_percentage !== undefined) {
      const pct = Math.max(0, Math.min(100, rule.rollout_percentage));
      if (pct <= 0) continue;
      if (pct < 100) {
        if (!bucketKey) continue;
        const bucket = computeRolloutBucket(flag.project_ref, flag.flag_key, bucketKey);
        if (bucket >= pct) continue;
      }
    }

    return {
      key: flag.flag_key,
      value: rule.variation,
      value_type: flag.value_type,
      reason: "rule",
      rule_id: rule.id ?? null,
      version: flag.version,
    };
  }

  if (envOverride && envOverride.default_value !== undefined) {
    return {
      key: flag.flag_key,
      value: envOverride.default_value,
      value_type: flag.value_type,
      reason: "environment_override",
      rule_id: null,
      version: flag.version,
    };
  }

  return {
    key: flag.flag_key,
    value: flag.default_value,
    value_type: flag.value_type,
    reason: "default",
    rule_id: null,
    version: flag.version,
  };
}

export interface FeatureFlagsDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  now?: () => number;
}

export class FeatureFlagsService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly cache = new Map<string, { flags: Map<string, FeatureFlagRecord>; expiresAt: number }>();
  private readonly deps: FeatureFlagsDependencies;

  constructor(deps: FeatureFlagsDependencies = {}) {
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
      CREATE TABLE IF NOT EXISTS project_feature_flags (
        project_ref text NOT NULL,
        flag_key text NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        value_type text NOT NULL CHECK (value_type IN ('boolean', 'string', 'number', 'json')),
        default_value jsonb NOT NULL,
        rules jsonb NOT NULL DEFAULT '[]'::jsonb,
        environment_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
        description text,
        version integer NOT NULL DEFAULT 1,
        updated_by text,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, flag_key)
      );

      CREATE TABLE IF NOT EXISTS project_feature_flag_history (
        id bigserial PRIMARY KEY,
        project_ref text NOT NULL,
        flag_key text NOT NULL,
        version integer NOT NULL,
        snapshot jsonb NOT NULL,
        actor text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS idx_proj_flag_history_lookup
        ON project_feature_flag_history (project_ref, flag_key, version DESC);
    `).then(() => undefined).catch((error: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw error;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private mapRow(row: Record<string, unknown>): FeatureFlagRecord {
    return {
      project_ref: String(row["project_ref"]),
      flag_key: String(row["flag_key"]),
      enabled: row["enabled"] !== false,
      value_type: row["value_type"] as FeatureFlagValueType,
      default_value: row["default_value"],
      rules: Array.isArray(row["rules"]) ? (row["rules"] as FeatureFlagRule[]) : [],
      environment_overrides: (row["environment_overrides"] as Record<string, FeatureFlagEnvironmentOverride>) ?? {},
      description: typeof row["description"] === "string" ? row["description"] : null,
      version: Number(row["version"] ?? 1),
      updated_by: typeof row["updated_by"] === "string" ? row["updated_by"] : null,
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  private invalidateCache(projectRef: string): void {
    this.cache.delete(projectRef);
  }

  private async loadFlagMap(projectRef: string): Promise<Map<string, FeatureFlagRecord>> {
    const cached = this.cache.get(projectRef);
    const now = this.nowMs();
    if (cached && cached.expiresAt > now) {
      return cached.flags;
    }
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_feature_flags
      WHERE project_ref = ${projectRef}
      ORDER BY flag_key ASC
    `;
    const flags = new Map<string, FeatureFlagRecord>();
    for (const row of rows as unknown as Array<Record<string, unknown>>) {
      const mapped = this.mapRow(row);
      flags.set(mapped.flag_key, mapped);
    }
    this.cache.set(projectRef, { flags, expiresAt: now + CACHE_TTL_MS });
    return flags;
  }

  async listFlags(projectRef: string): Promise<FeatureFlagRecord[]> {
    await this.getProjectOrThrow(projectRef);
    const map = await this.loadFlagMap(projectRef);
    return [...map.values()];
  }

  async getFlag(projectRef: string, flagKey: string): Promise<FeatureFlagRecord | null> {
    await this.getProjectOrThrow(projectRef);
    const map = await this.loadFlagMap(projectRef);
    return map.get(flagKey) ?? null;
  }

  async upsertFlag(
    projectRef: string,
    flagKey: string,
    input: UpsertFeatureFlagInput,
    actor: string | null = null,
  ): Promise<FeatureFlagRecord> {
    await this.getProjectOrThrow(projectRef);
    if (!FLAG_KEY_PATTERN.test(flagKey.trim())) {
      throw new ValidationError("Invalid feature flag key");
    }
    const inferredType: FeatureFlagValueType = input.value_type ?? (
      typeof input.default_value === "boolean"
        ? "boolean"
        : typeof input.default_value === "number"
          ? "number"
          : typeof input.default_value === "string"
            ? "string"
            : "json"
    );
    if (!FLAG_VALUE_TYPES.includes(inferredType)) {
      throw new ValidationError(`Unsupported flag value_type: ${inferredType}`);
    }

    await this.ensureSchema();
    const rules = normalizeFlagRules(input.rules);
    const overrides = input.environment_overrides ?? {};

    const rows = await this.db`
      INSERT INTO project_feature_flags (
        project_ref, flag_key, enabled, value_type, default_value,
        rules, environment_overrides, description, version, updated_by, updated_at
      )
      VALUES (
        ${projectRef},
        ${flagKey.trim()},
        ${input.enabled !== false},
        ${inferredType},
        ${JSON.stringify(input.default_value)}::text::jsonb,
        ${JSON.stringify(rules)}::text::jsonb,
        ${JSON.stringify(overrides)}::text::jsonb,
        ${input.description ?? null},
        1,
        ${actor},
        NOW()
      )
      ON CONFLICT (project_ref, flag_key)
      DO UPDATE SET
        enabled = EXCLUDED.enabled,
        value_type = EXCLUDED.value_type,
        default_value = EXCLUDED.default_value,
        rules = EXCLUDED.rules,
        environment_overrides = EXCLUDED.environment_overrides,
        description = EXCLUDED.description,
        version = project_feature_flags.version + 1,
        updated_by = EXCLUDED.updated_by,
        updated_at = NOW()
      RETURNING *
    `;
    const updated = this.mapRow((rows[0] as Record<string, unknown>) ?? {});

    await this.db`
      INSERT INTO project_feature_flag_history (
        project_ref, flag_key, version, snapshot, actor
      )
      VALUES (
        ${projectRef},
        ${updated.flag_key},
        ${updated.version},
        ${JSON.stringify(updated)}::text::jsonb,
        ${actor}
      )
    `;

    this.invalidateCache(projectRef);
    return updated;
  }

  async deleteFlag(projectRef: string, flagKey: string): Promise<{ deleted: boolean }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      DELETE FROM project_feature_flags
      WHERE project_ref = ${projectRef} AND flag_key = ${flagKey}
      RETURNING flag_key
    `;
    this.invalidateCache(projectRef);
    return { deleted: rows.length > 0 };
  }

  async getHistory(projectRef: string, flagKey: string, limit = 20): Promise<FeatureFlagHistoryRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = await this.db`
      SELECT * FROM project_feature_flag_history
      WHERE project_ref = ${projectRef} AND flag_key = ${flagKey}
      ORDER BY version DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      id: Number(row["id"]),
      project_ref: String(row["project_ref"]),
      flag_key: String(row["flag_key"]),
      version: Number(row["version"]),
      snapshot: (row["snapshot"] as Record<string, unknown>) ?? {},
      actor: typeof row["actor"] === "string" ? row["actor"] : null,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
    }));
  }

  async rollbackFlag(
    projectRef: string,
    flagKey: string,
    targetVersion: number,
    actor: string | null = null,
  ): Promise<FeatureFlagRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT snapshot FROM project_feature_flag_history
      WHERE project_ref = ${projectRef} AND flag_key = ${flagKey} AND version = ${targetVersion}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      throw new NotFoundError("Feature flag version", `${flagKey}@v${targetVersion}`);
    }
    const snapshot = (row["snapshot"] as Record<string, unknown>) ?? {};
    return await this.upsertFlag(
      projectRef,
      flagKey,
      {
        enabled: snapshot["enabled"] !== false,
        value_type: snapshot["value_type"] as FeatureFlagValueType,
        default_value: snapshot["default_value"],
        rules: (snapshot["rules"] as FeatureFlagRule[]) ?? [],
        environment_overrides: (snapshot["environment_overrides"] as Record<string, FeatureFlagEnvironmentOverride>) ?? {},
        description: typeof snapshot["description"] === "string" ? snapshot["description"] : null,
      },
      actor,
    );
  }

  async evaluate(
    projectRef: string,
    input: { key?: string; keys?: string[]; context?: FlagEvaluationContext; fallback?: unknown },
  ): Promise<FlagEvaluationResult | { results: Record<string, FlagEvaluationResult> }> {
    await this.getProjectOrThrow(projectRef);
    const flagMap = await this.loadFlagMap(projectRef);
    const ctx = input.context ?? {};

    if (input.keys && Array.isArray(input.keys)) {
      const results: Record<string, FlagEvaluationResult> = {};
      for (const flagKey of input.keys) {
        const flag = flagMap.get(flagKey);
        results[flagKey] = flag
          ? evaluateFeatureFlag(flag, ctx)
          : {
              key: flagKey,
              value: null,
              value_type: "json",
              reason: "not_found",
              rule_id: null,
              version: null,
            };
      }
      return { results };
    }

    if (!input.key) {
      const results: Record<string, FlagEvaluationResult> = {};
      for (const [flagKey, flag] of flagMap.entries()) {
        results[flagKey] = evaluateFeatureFlag(flag, ctx);
      }
      return { results };
    }

    const flag = flagMap.get(input.key);
    if (!flag) {
      return {
        key: input.key,
        value: input.fallback ?? null,
        value_type: "json",
        reason: "not_found",
        rule_id: null,
        version: null,
      };
    }
    return evaluateFeatureFlag(flag, ctx);
  }
}

export const featureFlagsService = new FeatureFlagsService();

export const featureFlagsInternals = {
  computeRolloutBucket,
  normalizeFlagRules,
  evaluateFeatureFlag,
};
