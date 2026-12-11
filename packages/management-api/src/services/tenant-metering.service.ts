import { randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { NotFoundError, ValidationError } from "../utils/errors";

export const ENTITLEMENT_WINDOWS = ["daily", "monthly", "lifetime", "unlimited"] as const;
export type EntitlementWindow = (typeof ENTITLEMENT_WINDOWS)[number];

export interface PlanEntitlementRule {
  enabled: boolean;
  limit: number | null;
  window: EntitlementWindow;
}

export interface MeteringPlanRecord {
  project_ref: string;
  plan_key: string;
  name: string;
  entitlements: Record<string, PlanEntitlementRule>;
  updated_at: string;
}

export interface MeteringSubjectRecord {
  project_ref: string;
  subject_id: string;
  plan_key: string;
  overrides: Record<string, Partial<PlanEntitlementRule>>;
  updated_at: string;
}

export interface EntitlementDecision {
  allowed: boolean;
  subject_id: string;
  plan_key: string | null;
  feature_key: string;
  enabled: boolean;
  limit: number | null;
  used: number;
  remaining: number | null;
  window: EntitlementWindow;
  reset_at: string | null;
  recorded?: boolean;
  idempotent_replay?: boolean;
}

const KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export function computeEntitlementWindow(
  window: EntitlementWindow,
  nowMs: number = Date.now(),
): { startIso: string | null; resetAtIso: string | null } {
  const now = new Date(nowMs);
  if (window === "daily") {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    return { startIso: start.toISOString(), resetAtIso: reset.toISOString() };
  }
  if (window === "monthly") {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    return { startIso: start.toISOString(), resetAtIso: reset.toISOString() };
  }
  return { startIso: null, resetAtIso: null };
}

function normalizeEntitlements(
  raw: Record<string, unknown>,
): Record<string, PlanEntitlementRule> {
  const out: Record<string, PlanEntitlementRule> = {};
  for (const [featureKey, val] of Object.entries(raw)) {
    const cleanKey = featureKey.trim();
    if (!cleanKey || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const entry = val as Record<string, unknown>;
    const rawWindow = typeof entry["window"] === "string" ? entry["window"] : "monthly";
    const window: EntitlementWindow = ENTITLEMENT_WINDOWS.includes(rawWindow as EntitlementWindow)
      ? (rawWindow as EntitlementWindow)
      : "monthly";
    const rawLimit = entry["limit"];
    const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit >= 0
      ? rawLimit
      : null;
    out[cleanKey] = {
      enabled: entry["enabled"] !== false,
      limit: window === "unlimited" ? null : limit,
      window,
    };
  }
  return out;
}

export interface TenantMeteringDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  now?: () => number;
}

export class TenantMeteringService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: TenantMeteringDependencies;

  constructor(deps: TenantMeteringDependencies = {}) {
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
      CREATE TABLE IF NOT EXISTS project_metering_plans (
        project_ref text NOT NULL,
        plan_key text NOT NULL,
        name text NOT NULL,
        entitlements jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, plan_key)
      );

      CREATE TABLE IF NOT EXISTS project_metering_subjects (
        project_ref text NOT NULL,
        subject_id text NOT NULL,
        plan_key text NOT NULL,
        overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, subject_id)
      );

      CREATE TABLE IF NOT EXISTS project_metering_events (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        subject_id text NOT NULL,
        feature_key text NOT NULL,
        quantity double precision NOT NULL,
        idempotency_key text,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_proj_metering_events_idempotency
        ON project_metering_events (project_ref, idempotency_key)
        WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_proj_metering_events_lookup
        ON project_metering_events (project_ref, subject_id, feature_key, occurred_at DESC);
    `).then(() => undefined).catch((error: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw error;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private mapPlan(row: Record<string, unknown>): MeteringPlanRecord {
    return {
      project_ref: String(row["project_ref"]),
      plan_key: String(row["plan_key"]),
      name: String(row["name"]),
      entitlements: normalizeEntitlements((row["entitlements"] as Record<string, unknown>) ?? {}),
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  private mapSubject(row: Record<string, unknown>): MeteringSubjectRecord {
    return {
      project_ref: String(row["project_ref"]),
      subject_id: String(row["subject_id"]),
      plan_key: String(row["plan_key"]),
      overrides: (row["overrides"] as Record<string, Partial<PlanEntitlementRule>>) ?? {},
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  async listPlans(projectRef: string): Promise<MeteringPlanRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_metering_plans
      WHERE project_ref = ${projectRef}
      ORDER BY plan_key ASC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapPlan(r));
  }

  async upsertPlan(
    projectRef: string,
    planKey: string,
    input: { name: string; entitlements: Record<string, unknown> },
  ): Promise<MeteringPlanRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    if (!KEY_PATTERN.test(planKey.trim())) {
      throw new ValidationError("Invalid plan_key");
    }
    const entitlements = normalizeEntitlements(input.entitlements);
    const rows = await this.db`
      INSERT INTO project_metering_plans (
        project_ref, plan_key, name, entitlements, updated_at
      )
      VALUES (
        ${projectRef},
        ${planKey.trim()},
        ${input.name.trim() || planKey.trim()},
        ${JSON.stringify(entitlements)}::text::jsonb,
        NOW()
      )
      ON CONFLICT (project_ref, plan_key)
      DO UPDATE SET
        name = EXCLUDED.name,
        entitlements = EXCLUDED.entitlements,
        updated_at = NOW()
      RETURNING *
    `;
    return this.mapPlan((rows[0] as Record<string, unknown>) ?? {});
  }

  async assignSubjectPlan(
    projectRef: string,
    subjectId: string,
    input: { plan_key: string; overrides?: Record<string, Partial<PlanEntitlementRule>> },
  ): Promise<MeteringSubjectRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    if (!subjectId.trim() || !KEY_PATTERN.test(input.plan_key.trim())) {
      throw new ValidationError("Invalid subject_id or plan_key");
    }
    const planRows = await this.db`
      SELECT plan_key FROM project_metering_plans
      WHERE project_ref = ${projectRef} AND plan_key = ${input.plan_key.trim()}
      LIMIT 1
    `;
    if (!planRows[0]) {
      throw new NotFoundError("Metering plan", input.plan_key);
    }

    const rows = await this.db`
      INSERT INTO project_metering_subjects (
        project_ref, subject_id, plan_key, overrides, updated_at
      )
      VALUES (
        ${projectRef},
        ${subjectId.trim()},
        ${input.plan_key.trim()},
        ${JSON.stringify(input.overrides ?? {})}::text::jsonb,
        NOW()
      )
      ON CONFLICT (project_ref, subject_id)
      DO UPDATE SET
        plan_key = EXCLUDED.plan_key,
        overrides = EXCLUDED.overrides,
        updated_at = NOW()
      RETURNING *
    `;
    return this.mapSubject((rows[0] as Record<string, unknown>) ?? {});
  }

  private async resolveSubjectAndRule(
    projectRef: string,
    subjectId: string,
    featureKey: string,
  ): Promise<{ planKey: string | null; rule: PlanEntitlementRule }> {
    const subjRows = await this.db`
      SELECT * FROM project_metering_subjects
      WHERE project_ref = ${projectRef} AND subject_id = ${subjectId}
      LIMIT 1
    `;
    const subj = subjRows[0] ? this.mapSubject(subjRows[0] as Record<string, unknown>) : null;
    const planKey = subj?.plan_key ?? null;

    let planRule: PlanEntitlementRule | undefined;
    if (planKey) {
      const planRows = await this.db`
        SELECT * FROM project_metering_plans
        WHERE project_ref = ${projectRef} AND plan_key = ${planKey}
        LIMIT 1
      `;
      const plan = planRows[0] ? this.mapPlan(planRows[0] as Record<string, unknown>) : null;
      planRule = plan?.entitlements[featureKey];
    }

    const override = subj?.overrides?.[featureKey];
    const base: PlanEntitlementRule = planRule ?? {
      enabled: false,
      limit: 0,
      window: "monthly",
    };
    const merged: PlanEntitlementRule = {
      enabled: override?.enabled ?? base.enabled,
      limit: override?.limit !== undefined ? override.limit : base.limit,
      window: override?.window ?? base.window,
    };
    return { planKey, rule: merged };
  }

  private async sumFeatureUsage(
    projectRef: string,
    subjectId: string,
    featureKey: string,
    startIso: string | null,
  ): Promise<number> {
    const rows = await this.db`
      SELECT COALESCE(SUM(quantity), 0)::double precision AS total
      FROM project_metering_events
      WHERE project_ref = ${projectRef}
        AND subject_id = ${subjectId}
        AND feature_key = ${featureKey}
        AND (${startIso}::timestamptz IS NULL OR occurred_at >= ${startIso}::timestamptz)
    `;
    return Number((rows[0] as Record<string, unknown> | undefined)?.["total"] ?? 0);
  }

  async recordUsage(
    projectRef: string,
    input: {
      subject_id: string;
      feature_key: string;
      quantity: number;
      idempotency_key?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<{ id: string; idempotent_replay: boolean; quantity: number }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const subjectId = input.subject_id.trim();
    const featureKey = input.feature_key.trim();
    if (!subjectId || !featureKey) {
      throw new ValidationError("Usage event requires subject_id and feature_key");
    }
    if (typeof input.quantity !== "number" || !Number.isFinite(input.quantity) || input.quantity < 0) {
      throw new ValidationError("Usage quantity must be a non-negative finite number");
    }

    const idempotencyKey = input.idempotency_key?.trim() || null;
    if (idempotencyKey) {
      const existing = await this.db`
        SELECT id, quantity FROM project_metering_events
        WHERE project_ref = ${projectRef} AND idempotency_key = ${idempotencyKey}
        LIMIT 1
      `;
      const hit = existing[0] as Record<string, unknown> | undefined;
      if (hit) {
        return {
          id: String(hit["id"]),
          idempotent_replay: true,
          quantity: Number(hit["quantity"]),
        };
      }
    }

    const eventId = `mevt_${randomUUID().replace(/-/g, "")}`;
    const occurredAt = new Date(this.nowMs()).toISOString();
    await this.db`
      INSERT INTO project_metering_events (
        id, project_ref, subject_id, feature_key, quantity, idempotency_key, metadata, occurred_at
      )
      VALUES (
        ${eventId},
        ${projectRef},
        ${subjectId},
        ${featureKey},
        ${input.quantity},
        ${idempotencyKey},
        ${JSON.stringify(input.metadata ?? {})}::text::jsonb,
        ${occurredAt}::timestamptz
      )
    `;
    return { id: eventId, idempotent_replay: false, quantity: input.quantity };
  }

  async checkEntitlement(
    projectRef: string,
    input: { subject_id: string; feature_key: string; quantity?: number },
  ): Promise<EntitlementDecision> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const subjectId = input.subject_id.trim();
    const featureKey = input.feature_key.trim();
    const requestedQty = Math.max(0, input.quantity ?? 1);

    const { planKey, rule } = await this.resolveSubjectAndRule(projectRef, subjectId, featureKey);
    const { startIso, resetAtIso } = computeEntitlementWindow(rule.window, this.nowMs());
    const used = await this.sumFeatureUsage(projectRef, subjectId, featureKey, startIso);
    const limit = rule.window === "unlimited" ? null : rule.limit;
    const allowed = rule.enabled && (limit === null || used + requestedQty <= limit);
    const remaining = limit === null ? null : Math.max(0, limit - used);

    return {
      allowed,
      subject_id: subjectId,
      plan_key: planKey,
      feature_key: featureKey,
      enabled: rule.enabled,
      limit,
      used,
      remaining,
      window: rule.window,
      reset_at: resetAtIso,
    };
  }

  async consumeEntitlement(
    projectRef: string,
    input: {
      subject_id: string;
      feature_key: string;
      quantity?: number;
      idempotency_key?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<EntitlementDecision> {
    const qty = Math.max(0, input.quantity ?? 1);
    const idempotencyKey = input.idempotency_key?.trim();

    if (idempotencyKey) {
      await this.getProjectOrThrow(projectRef);
      await this.ensureSchema();
      const existing = await this.db`
        SELECT id FROM project_metering_events
        WHERE project_ref = ${projectRef} AND idempotency_key = ${idempotencyKey}
        LIMIT 1
      `;
      if (existing[0]) {
        const current = await this.checkEntitlement(projectRef, {
          subject_id: input.subject_id,
          feature_key: input.feature_key,
          quantity: 0,
        });
        return { ...current, allowed: true, recorded: false, idempotent_replay: true };
      }
    }

    const decision = await this.checkEntitlement(projectRef, {
      subject_id: input.subject_id,
      feature_key: input.feature_key,
      quantity: qty,
    });
    if (!decision.allowed) {
      return { ...decision, recorded: false };
    }

    await this.recordUsage(projectRef, {
      subject_id: input.subject_id,
      feature_key: input.feature_key,
      quantity: qty,
      idempotency_key: idempotencyKey,
      metadata: input.metadata,
    });
    const newUsed = decision.used + qty;
    return {
      ...decision,
      used: newUsed,
      remaining: decision.limit === null ? null : Math.max(0, decision.limit - newUsed),
      recorded: true,
      idempotent_replay: false,
    };
  }

  async getSubjectUsageSummary(
    projectRef: string,
    subjectId: string,
  ): Promise<{
    project_ref: string;
    subject_id: string;
    plan_key: string | null;
    features: Record<string, EntitlementDecision>;
  }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const subjRows = await this.db`
      SELECT * FROM project_metering_subjects
      WHERE project_ref = ${projectRef} AND subject_id = ${subjectId}
      LIMIT 1
    `;
    const subj = subjRows[0] ? this.mapSubject(subjRows[0] as Record<string, unknown>) : null;
    const featureKeys = new Set<string>(Object.keys(subj?.overrides ?? {}));
    if (subj?.plan_key) {
      const planRows = await this.db`
        SELECT * FROM project_metering_plans
        WHERE project_ref = ${projectRef} AND plan_key = ${subj.plan_key}
        LIMIT 1
      `;
      if (planRows[0]) {
        const plan = this.mapPlan(planRows[0] as Record<string, unknown>);
        for (const k of Object.keys(plan.entitlements)) featureKeys.add(k);
      }
    }

    const features: Record<string, EntitlementDecision> = {};
    for (const key of featureKeys) {
      features[key] = await this.checkEntitlement(projectRef, {
        subject_id: subjectId,
        feature_key: key,
        quantity: 0,
      });
    }
    return {
      project_ref: projectRef,
      subject_id: subjectId,
      plan_key: subj?.plan_key ?? null,
      features,
    };
  }
}

export const tenantMeteringService = new TenantMeteringService();

export const tenantMeteringInternals = {
  computeEntitlementWindow,
  normalizeEntitlements,
};
