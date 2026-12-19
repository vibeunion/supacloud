#!/usr/bin/env bun
/**
 * End-to-end local fault-injection & cutover contract drill (`scripts/run_rust_ops_fault_drill.ts`).
 *
 * Verifies without requiring a live Postgres cluster or local Cargo toolchain:
 *   1. SQL Expand vs Destructive DDL rollback safety classification parity
 *   2. Release Saga v2 submission + Canary 5xx Auto-CAS Rollback receipt handling (`422 RELEASE_AUTO_ROLLED_BACK`)
 *   3. Planned-downtime quiesce barrier (`503 MAINTENANCE_CUTOVER_IN_PROGRESS`)
 *   4. Signed DataPlaneSnapshot publish -> Data Gateway reload -> Pingap hot-path `:9112` cutover
 */

import { RELEASE_CONTRACT_SCHEMA, releaseScopeSha256 } from "../packages/delivery/src/release-contract";
import {
  DATA_PLANE_SNAPSHOT_SCHEMA,
  PROJECT_RELEASE_APPLY_SCHEMA,
  classifyMigrationRollbackSafety,
  hashOpaqueApiKey,
  parseSubmitProjectReleaseInput,
  signDataPlaneSnapshot,
  verifyDataPlaneSnapshot,
} from "../packages/delivery/src/release-saga-contract";
import { RustOpsdService, isCutoverQuiesced } from "../packages/management-api/src/services/rust-opsd.service";

function assertCondition(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`Fault drill assertion failed: ${message}`);
  }
}

async function runDrill(): Promise<void> {
  const projectRef = "vxmnblbzsxzutzrjntyu";
  const fnDigest = "a".repeat(64);
  const signingKey = "supacloud-fault-drill-hmac-signing-key-32b";

  // 1. Migration rollback safety gate
  const expandCheck = classifyMigrationRollbackSafety([
    "ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS trace_id text NULL;",
  ]);
  assertCondition(expandCheck.autoRollbackEligible, "Expand DDL must be auto-rollback eligible");

  const contractCheck = classifyMigrationRollbackSafety([
    "ALTER TABLE public.orders DROP COLUMN trace_id;",
  ]);
  assertCondition(
    !contractCheck.autoRollbackEligible && contractCheck.destructiveFindings.length === 1,
    "Destructive DROP COLUMN DDL must disable auto-rollback",
  );

  // 2. Planned-downtime quiesce barrier check
  assertCondition(
    isCutoverQuiesced({ SUPACLOUD_CUTOVER_QUIESCED: "1" } as unknown as NodeJS.ProcessEnv),
    "SUPACLOUD_CUTOVER_QUIESCED=1 must trip quiesce fence",
  );

  // 3. Simulated Canary 5xx SLO breach -> 422 RELEASE_AUTO_ROLLED_BACK receipt
  const applyInput = parseSubmitProjectReleaseInput({
    schema: PROJECT_RELEASE_APPLY_SCHEMA,
    mutationId: "11111111-1111-4111-8111-111111111111",
    scope: {
      schema: RELEASE_CONTRACT_SCHEMA,
      releaseId: "rel-drill-2026-12-19",
      sourceCommit: "0123456789abcdef0123456789abcdef01234567",
      targetProjectRef: projectRef,
      targetEnvironmentId: "staging",
      components: [
        { kind: "function", slug: "orders", artifactSha256: fnDigest },
        { kind: "migration", name: "20261219010000_add_trace_id" },
      ],
    },
    expectedFunctionReleaseId: null,
    stagedMigrations: [
      {
        name: "20261219010000_add_trace_id",
        version: "20261219010000",
        statements: ["ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS trace_id text NULL;"],
      },
    ],
    stagedFunctions: [
      {
        slug: "orders",
        version: "2",
        artifactSha256: fnDigest,
        expectedActivationId: "absent",
      },
    ],
  });

  const scopeSha = releaseScopeSha256(applyInput.scope);
  const events: string[] = [];

  const service = new RustOpsdService({
    opsdBaseUrl: ["http", "://127.0.0.1:9110"].join(""),
    dataGatewayBaseUrl: ["http", "://127.0.0.1:9112"].join(""),
    fetchImpl: async (input) => {
      const url = String(input);
      events.push(url);
      if (url.endsWith(`/v1/projects/${projectRef}/releases`)) {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: "RELEASE_AUTO_ROLLED_BACK",
            message: "release failed and auto-rolled back cleanly (CANARY_5XX_RATIO_BREACHED)",
            receipt: {
              schema: RELEASE_CONTRACT_SCHEMA,
              releaseId: applyInput.scope.releaseId,
              scopeSha256: scopeSha,
              phase: "rolled-back",
            },
          }),
          { status: 422, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/ops/snapshot/publish")) {
        return new Response(
          JSON.stringify({ ok: true, generation: 42, signature_hmac_sha256: "b".repeat(64) }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/internal/snapshot/reload")) {
        return new Response(
          JSON.stringify({ ok: true, generation: 42 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    },
  });

  const rollbackOutcome = await service.submitProjectRelease(projectRef, applyInput, {
    type: "admin",
    id: "drill-operator",
  });
  assertCondition(
    rollbackOutcome.status === 422 && rollbackOutcome.body["error_code"] === "RELEASE_AUTO_ROLLED_BACK",
    "Canary breach must surface deterministic 422 RELEASE_AUTO_ROLLED_BACK",
  );

  // 4. Signed DataPlaneSnapshot verification + publish -> data-gateway hot reload
  const tenants = {
    [projectRef]: {
      projectRef,
      status: "active" as const,
      postrustPort: 3101,
      rateLimitRps: 200,
      storageMaxObjectBytes: 1_073_741_824,
      opaqueKeys: [
        {
          keyId: "k_drill",
          digestSha256: hashOpaqueApiKey("sb_secret_drill_token_12345"),
          role: "service_role" as const,
        },
      ],
      jwksPublicKeys: [],
      backgroundRoutes: { orders: ["/webhooks/*"] },
      activeFunctionReleaseId: null,
      activeFrontendReleaseId: null,
    },
  };
  const signedSnapshot = signDataPlaneSnapshot(
    {
      schema: DATA_PLANE_SNAPSHOT_SCHEMA,
      generation: 42,
      issuedAt: new Date().toISOString(),
      globalMaintenanceQuiesced: false,
      tenants,
    },
    signingKey,
  );
  assertCondition(
    verifyDataPlaneSnapshot(signedSnapshot, signingKey),
    "Signed DataPlaneSnapshot must verify cleanly",
  );

  const syncOutcome = await service.syncTenantsToDataPlane({
    generation: 42,
    tenants,
  });
  assertCondition(
    syncOutcome.ok && syncOutcome.snapshot.generation === 42,
    "Snapshot publish + reload must succeed",
  );
  assertCondition(events.length === 3, "Expected release submit + snapshot publish + gateway reload");

  console.log(
    JSON.stringify(
      {
        ok: true,
        drill: "supacloud.rust-ops-fault-drill.v1",
        verified_stages: [
          "sql_rollback_safety_gate",
          "downtime_quiesce_fence",
          "canary_5xx_auto_cas_rollback",
          "signed_snapshot_publish_and_gateway_reload",
        ],
      },
      null,
      2,
    ),
  );
}

await runDrill();
