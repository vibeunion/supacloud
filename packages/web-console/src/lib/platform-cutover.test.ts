import { describe, expect, test } from "bun:test";
import {
  applyPlatformCutover,
  clampCutoverWindowHours,
  loadPlatformCutoverPlan,
  retirePlatformLegacyApiKeys,
} from "./platform-cutover";

const samplePlan = {
  schema: "supacloud.platform-cutover-plan.v1",
  generatedAt: "2026-12-30T01:00:00Z",
  targetVersion: "2.0.0",
  windowHours: 24,
  minSupportedCompatEpoch: 2,
  targetCompatEpoch: 2,
  ready: false,
  totalProjects: 2,
  readyProjects: 1,
  blockedProjects: 1,
  planSha256: "a".repeat(64),
  tenants: [
    {
      projectRef: "tenant_alpha",
      status: "ACTIVE_HEALTHY",
      ready: false,
      autoReactivatableFunctions: ["sync-orders"],
      hardBlockedFunctions: ["legacy-eval"],
      legacyApiKeysEnabled: true,
      legacyApiKeysReadyToRetire: false,
      deprecatedSignals: [
        {
          signal: "legacy_jwt_api_key",
          plane: "data-plane",
          countInWindow: 14,
          lastSeenAt: "2026-12-30T00:55:00Z",
        },
      ],
      catalogGucOffenders: [
        {
          objectKind: "policy",
          schemaName: "public",
          objectName: "orders_rls",
          claimField: "request.jwt.claim.sub",
          ruleCode: "SC-GUC-001",
        },
      ],
      blockers: [
        {
          code: "EDGE_FUNCTION_HARD_BLOCKED",
          hard: true,
          message: "Edge function legacy-eval requires recompilation",
        },
      ],
    },
  ],
};

describe("platform cutover & bulk legacy key retirement contracts", () => {
  test("encodes snake_case query parameters and parses camelCase cutover plan", async () => {
    let seenUrl = "";
    const plan = await loadPlatformCutoverPlan(
      { targetVersion: "2.0.0", windowHours: 48, projectRef: "tenant_alpha" },
      async (url) => {
        seenUrl = url;
        return Response.json(samplePlan);
      },
    );

    expect(seenUrl).toBe(
      "/v1/platform/cutover-plan?target_version=2.0.0&window_hours=48&project_ref=tenant_alpha",
    );
    expect(plan.planSha256).toBe("a".repeat(64));
    expect(plan.tenants[0]?.deprecatedSignals[0]?.countInWindow).toBe(14);
    expect(plan.tenants[0]?.catalogGucOffenders[0]?.ruleCode).toBe("SC-GUC-001");
  });

  test("surfaces refreshed currentPlan on 409 PLAN_STALE_CONFLICT and parses 200 receipt", async () => {
    const refreshedPlan = { ...samplePlan, ready: true, blockedProjects: 0, planSha256: "b".repeat(64) };
    const conflict = await applyPlatformCutover(
      {
        targetVersion: "2.0.0",
        expectedPlanSha256: "a".repeat(64),
        windowHours: 24,
        autoReactivateCompat: true,
        retireLegacyKeys: true,
        force: false,
      },
      async () =>
        Response.json(
          {
            code: "PLAN_STALE_CONFLICT",
            message: "Cutover plan changed; re-evaluate",
            currentPlan: refreshedPlan,
          },
          { status: 409 },
        ),
    );

    expect(conflict.kind).toBe("conflict");
    if (conflict.kind === "conflict") {
      expect(conflict.code).toBe("PLAN_STALE_CONFLICT");
      expect(conflict.currentPlan?.planSha256).toBe("b".repeat(64));
    }

    const applied = await applyPlatformCutover(
      {
        targetVersion: "2.0.0",
        expectedPlanSha256: "b".repeat(64),
        windowHours: 24,
        autoReactivateCompat: true,
        retireLegacyKeys: true,
        force: false,
      },
      async () =>
        Response.json({
          schema: "supacloud.platform-cutover-receipt.v1",
          cutoverId: "cut_01",
          executedAt: "2026-12-30T01:05:00Z",
          targetVersion: "2.0.0",
          verifiedPlanSha256: "b".repeat(64),
          forced: false,
          reactivatedFunctions: { tenant_alpha: ["sync-orders"] },
          retiredLegacyKeyProjects: ["tenant_alpha"],
          evaluatedProjects: 2,
        }),
    );

    expect(applied.kind).toBe("applied");
    if (applied.kind === "applied") {
      expect(applied.receipt.cutoverId).toBe("cut_01");
      expect(applied.receipt.retiredLegacyKeyProjects).toEqual(["tenant_alpha"]);
    }
  });

  test("parses bulk legacy key retirement dry-run and 409 blocked receipt", async () => {
    expect(clampCutoverWindowHours(0)).toBe(1);
    expect(clampCutoverWindowHours(99999)).toBe(8760);

    const receiptPayload = {
      schema: "supacloud.platform-legacy-key-retirement-receipt.v1",
      executedAt: "2026-12-30T01:10:00Z",
      windowHours: 24,
      dryRun: false,
      ready: false,
      retiredCount: 0,
      blockedCount: 1,
      projects: [
        {
          projectRef: "tenant_alpha",
          previousLegacyApiKeysEnabled: true,
          legacyApiKeysEnabled: true,
          retired: false,
          observedLegacyJwtUses: 9,
          blockers: [
            {
              code: "LEGACY_TRAFFIC_OBSERVED",
              hard: false,
              message: "Observed 9 legacy JWT requests",
            },
          ],
        },
      ],
    };

    const blocked = await retirePlatformLegacyApiKeys(
      { windowHours: 24, dryRun: false, force: false },
      async () =>
        Response.json(
          {
            code: "LEGACY_API_KEY_RETIREMENT_BLOCKED",
            message: "Blocked by active legacy traffic",
            receipt: receiptPayload,
          },
          { status: 409 },
        ),
    );

    expect(blocked.kind).toBe("blocked");
    if (blocked.kind === "blocked") {
      expect(blocked.receipt?.blockedCount).toBe(1);
      expect(blocked.receipt?.projects[0]?.observedLegacyJwtUses).toBe(9);
    }
  });
});
