import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  PLATFORM_CUTOVER_PLAN_SCHEMA,
  PLATFORM_CUTOVER_RECEIPT_SCHEMA,
  PLATFORM_LEGACY_KEY_RETIREMENT_RECEIPT_SCHEMA,
  classifySqlRuntimeCompat,
  computePlatformCutoverPlanSha256,
  parsePlatformCutoverApplyRequest,
  parsePlatformCutoverPlan,
  parsePlatformCutoverReceipt,
  parsePlatformRetireLegacyKeysReceipt,
} from "./index";

describe("SQL runtime compat dollar-body scanner & platform cutover plan contracts", () => {
  test("classifySqlRuntimeCompat conforms 1-to-1 to shared Rust/TS golden vectors", () => {
    const vectorsPath = resolve(
      import.meta.dir,
      "../../../crates/contracts/contracts/sql-runtime-compat.vectors.json",
    );
    const vectors = JSON.parse(readFileSync(vectorsPath, "utf8")) as {
      cases: Array<{
        name: string;
        batches: string[];
        compatible: boolean;
        ruleCodes: string[];
        claims: string[];
      }>;
    };
    expect(vectors.cases.length).toBeGreaterThanOrEqual(4);
    for (const vector of vectors.cases) {
      const actual = classifySqlRuntimeCompat(vector.batches);
      expect(actual.compatible).toBe(vector.compatible);
      expect(actual.findings.map((f) => f.ruleCode)).toEqual(vector.ruleCodes);
      expect(actual.findings.map((f) => f.claimField)).toEqual(vector.claims);
    }
  });

  test("computePlatformCutoverPlanSha256 is deterministic across generatedAt and parsePlatformCutoverPlan enforces integrity", () => {
    const basePlan = {
      schema: PLATFORM_CUTOVER_PLAN_SCHEMA,
      targetVersion: "0.162.0",
      windowHours: 24,
      minSupportedCompatEpoch: 2,
      targetCompatEpoch: 2,
      ready: false,
      totalProjects: 2,
      readyProjects: 1,
      blockedProjects: 1,
      tenants: [
        {
          projectRef: "dglewlzugrtygzysqrce",
          status: "active",
          ready: true,
          autoReactivatableFunctions: ["cards", "tasks-worker"],
          hardBlockedFunctions: [],
          legacyApiKeysEnabled: false,
          legacyApiKeysReadyToRetire: true,
          deprecatedSignals: [],
          catalogGucOffenders: [],
          blockers: [],
        },
        {
          projectRef: "xigufaprodref0000001",
          status: "active",
          ready: false,
          autoReactivatableFunctions: [],
          hardBlockedFunctions: [],
          legacyApiKeysEnabled: true,
          legacyApiKeysReadyToRetire: true,
          deprecatedSignals: [
            {
              signal: "legacy_header_x_project_ref_only" as const,
              plane: "pingap-edge",
              countInWindow: 3,
              lastSeenAt: "2026-12-28T01:00:00.000Z",
            },
          ],
          catalogGucOffenders: [],
          blockers: [
            {
              code: "DEPRECATED_SIGNAL_OBSERVED",
              hard: false,
              message: "Observed 3 legacy_header_x_project_ref_only request(s) in window",
            },
          ],
        },
      ],
    };

    const shaA = computePlatformCutoverPlanSha256({
      ...basePlan,
      generatedAt: "2026-12-28T00:00:00.000Z",
    });
    const shaB = computePlatformCutoverPlanSha256({
      ...basePlan,
      generatedAt: "2026-12-28T05:30:00.000Z",
    });
    expect(shaA).toBe(shaB);
    expect(shaA).toHaveLength(64);

    const parsed = parsePlatformCutoverPlan({
      ...basePlan,
      generatedAt: "2026-12-28T05:30:00.000Z",
      planSha256: shaA,
    });
    expect(parsed.blockedProjects).toBe(1);

    expect(() =>
      parsePlatformCutoverPlan({
        ...basePlan,
        generatedAt: "2026-12-28T05:30:00.000Z",
        planSha256: "0".repeat(64),
      }),
    ).toThrow(/planSha256 mismatch/);

    const applyReq = parsePlatformCutoverApplyRequest({
      targetVersion: "0.162.0",
      expectedPlanSha256: shaA,
      windowHours: 24,
      autoReactivateCompat: true,
      retireLegacyKeys: false,
    });
    expect(applyReq.expectedPlanSha256).toBe(shaA);

    const receipt = parsePlatformCutoverReceipt({
      schema: PLATFORM_CUTOVER_RECEIPT_SCHEMA,
      cutoverId: "88888888-8888-4888-8888-888888888888",
      executedAt: "2026-12-28T06:00:00.000Z",
      targetVersion: "0.162.0",
      verifiedPlanSha256: shaA,
      forced: false,
      reactivatedFunctions: {
        dglewlzugrtygzysqrce: ["cards", "tasks-worker"],
      },
      retiredLegacyKeyProjects: [],
      evaluatedProjects: 2,
    });
    expect(receipt.reactivatedFunctions["dglewlzugrtygzysqrce"]).toEqual(["cards", "tasks-worker"]);

    const retireReceipt = parsePlatformRetireLegacyKeysReceipt({
      schema: PLATFORM_LEGACY_KEY_RETIREMENT_RECEIPT_SCHEMA,
      executedAt: "2026-12-28T06:05:00.000Z",
      windowHours: 24,
      dryRun: false,
      ready: true,
      retiredCount: 1,
      blockedCount: 0,
      projects: [
        {
          projectRef: "dglewlzugrtygzysqrce",
          previousLegacyApiKeysEnabled: true,
          legacyApiKeysEnabled: false,
          retired: true,
          observedLegacyJwtUses: 0,
          blockers: [],
        },
      ],
    });
    expect(retireReceipt.retiredCount).toBe(1);
  });
});
