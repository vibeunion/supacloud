import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectMeteringRoutes } from "../../src/routes/project-metering";
import {
  TenantMeteringService,
  tenantMeteringInternals,
} from "../../src/services/tenant-metering.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(ref = "proj-meter"): Project {
  return {
    id: "proj-meter-1",
    ref,
    organization_id: null,
    name: "Meter Project",
    db_name: "supa_meter",
    db_user: "supa_meter",
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: {},
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

function createFakeMeteringDb() {
  const plans = new Map<string, Record<string, unknown>>();
  const subjects = new Map<string, Record<string, unknown>>();
  const events: Array<Record<string, unknown>> = [];

  const fn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const q = strings.join("?");
    if (q.includes("INSERT INTO project_metering_plans")) {
      const [projectRef, planKey, name, entJson] = values as [string, string, string, string];
      const row = {
        project_ref: projectRef,
        plan_key: planKey,
        name,
        entitlements: JSON.parse(entJson),
        updated_at: "2026-06-01T00:00:00Z",
      };
      plans.set(`${projectRef}:${planKey}`, row);
      return [row];
    }
    if (q.includes("INSERT INTO project_metering_subjects")) {
      const [projectRef, subjectId, planKey, overridesJson] = values as [string, string, string, string];
      const row = {
        project_ref: projectRef,
        subject_id: subjectId,
        plan_key: planKey,
        overrides: JSON.parse(overridesJson),
        updated_at: "2026-06-01T00:00:00Z",
      };
      subjects.set(`${projectRef}:${subjectId}`, row);
      return [row];
    }
    if (q.includes("INSERT INTO project_metering_events")) {
      const [id, projectRef, subjectId, featureKey, quantity, idempotencyKey, metadataJson, occurredAt] = values as [
        string,
        string,
        string,
        string,
        number,
        string | null,
        string,
        string,
      ];
      events.push({
        id,
        project_ref: projectRef,
        subject_id: subjectId,
        feature_key: featureKey,
        quantity,
        idempotency_key: idempotencyKey,
        metadata: JSON.parse(metadataJson),
        occurred_at: occurredAt,
      });
      return [];
    }
    if (q.includes("FROM project_metering_plans") && q.includes("plan_key =")) {
      const [projectRef, planKey] = values as [string, string];
      const row = plans.get(`${projectRef}:${planKey}`);
      return row ? [row] : [];
    }
    if (q.includes("FROM project_metering_plans")) {
      const [projectRef] = values as [string];
      return [...plans.values()].filter((p) => p["project_ref"] === projectRef);
    }
    if (q.includes("FROM project_metering_subjects")) {
      const [projectRef, subjectId] = values as [string, string];
      const row = subjects.get(`${projectRef}:${subjectId}`);
      return row ? [row] : [];
    }
    if (q.includes("SELECT COALESCE(SUM(quantity), 0)")) {
      const [projectRef, subjectId, featureKey, startIso] = values as [string, string, string, string | null];
      const total = events
        .filter((e) => {
          if (e["project_ref"] !== projectRef || e["subject_id"] !== subjectId || e["feature_key"] !== featureKey) {
            return false;
          }
          if (startIso && String(e["occurred_at"]) < startIso) return false;
          return true;
        })
        .reduce((acc, e) => acc + Number(e["quantity"]), 0);
      return [{ total }];
    }
    if (q.includes("FROM project_metering_events") && q.includes("idempotency_key =")) {
      const [projectRef, idempotencyKey] = values as [string, string];
      const hit = events.find((e) => e["project_ref"] === projectRef && e["idempotency_key"] === idempotencyKey);
      return hit ? [hit] : [];
    }
    return [];
  };

  return Object.assign(fn, { unsafe: async () => [] }) as unknown as SQL;
}

describe("tenant metering & entitlements service", () => {
  test("computeEntitlementWindow calculates UTC daily/monthly boundaries cleanly", () => {
    const nowMs = Date.parse("2026-06-15T14:30:00.000Z");
    expect(tenantMeteringInternals.computeEntitlementWindow("daily", nowMs)).toEqual({
      startIso: "2026-06-15T00:00:00.000Z",
      resetAtIso: "2026-06-16T00:00:00.000Z",
    });
    expect(tenantMeteringInternals.computeEntitlementWindow("monthly", nowMs)).toEqual({
      startIso: "2026-06-01T00:00:00.000Z",
      resetAtIso: "2026-07-01T00:00:00.000Z",
    });
    expect(tenantMeteringInternals.computeEntitlementWindow("unlimited", nowMs)).toEqual({
      startIso: null,
      resetAtIso: null,
    });
  });

  test("enforces quotas, supports per-subject overrides and idempotent event/consume replay", async () => {
    const db = createFakeMeteringDb();
    const service = new TenantMeteringService({
      db,
      findProject: async (ref) => makeProject(ref),
      now: () => Date.parse("2026-06-15T12:00:00.000Z"),
    });

    await service.upsertPlan("proj-meter", "pro", {
      name: "Pro Plan",
      entitlements: {
        ai_credits: { enabled: true, limit: 100, window: "monthly" },
        export_jobs: { enabled: true, limit: 5, window: "daily" },
      },
    });

    await service.assignSubjectPlan("proj-meter", "org_acme", {
      plan_key: "pro",
      overrides: {
        ai_credits: { limit: 120 },
      },
    });

    const first = await service.consumeEntitlement("proj-meter", {
      subject_id: "org_acme",
      feature_key: "ai_credits",
      quantity: 80,
      idempotency_key: "charge-1",
    });
    expect(first.allowed).toBe(true);
    expect(first.recorded).toBe(true);
    expect(first.used).toBe(80);
    expect(first.remaining).toBe(40);
    expect(first.limit).toBe(120);

    const replay = await service.consumeEntitlement("proj-meter", {
      subject_id: "org_acme",
      feature_key: "ai_credits",
      quantity: 80,
      idempotency_key: "charge-1",
    });
    expect(replay.idempotent_replay).toBe(true);
    expect(replay.recorded).toBe(false);
    expect(replay.used).toBe(80);

    const blocked = await service.consumeEntitlement("proj-meter", {
      subject_id: "org_acme",
      feature_key: "ai_credits",
      quantity: 50,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.recorded).toBe(false);
    expect(blocked.remaining).toBe(40);

    const summary = await service.getSubjectUsageSummary("proj-meter", "org_acme");
    expect(summary.plan_key).toBe("pro");
    expect(summary.features["ai_credits"]?.used).toBe(80);
    expect(summary.features["export_jobs"]?.limit).toBe(5);
  });

  test("project-metering routes authenticate check/consume/events with capability scope 'metering'", async () => {
    const db = createFakeMeteringDb();
    const service = new TenantMeteringService({
      db,
      findProject: async (ref) => makeProject(ref),
    });
    await service.upsertPlan("proj-meter", "starter", {
      name: "Starter",
      entitlements: { seats: { enabled: true, limit: 3, window: "lifetime" } },
    });
    await service.assignSubjectPlan("proj-meter", "user_1", { plan_key: "starter" });

    const secret = "metering-cap-secret";
    const app = createProjectMeteringRoutes({
      service,
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "unauthorized" } }),
    });

    const cap = createPlatformCapability(secret, {
      projectRef: "proj-meter",
      subject: "fn-metering",
      scopes: ["metering"],
      ttlMs: 60_000,
    });

    const consumeRes = await app.handle(
      new Request("http://localhost/v1/projects/proj-meter/metering/consume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-supacloud-capability": cap,
        },
        body: JSON.stringify({ subject_id: "user_1", feature_key: "seats", quantity: 2 }),
      }),
    );
    expect(consumeRes.status).toBe(200);
    const json = (await consumeRes.json()) as { allowed: boolean; remaining: number };
    expect(json.allowed).toBe(true);
    expect(json.remaining).toBe(1);
  });
});
