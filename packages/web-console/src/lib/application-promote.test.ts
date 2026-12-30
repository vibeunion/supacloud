import { describe, expect, test } from "bun:test";
import {
  APPLICATION_BUNDLE_MEDIA_TYPE,
  executeApplicationPromotion,
  exportApplicationReleaseTarZst,
  loadApplicationPromotionPlan,
  loadApplicationPromotionStatus,
  loadApplicationRollbackSnapshot,
  loadReleaseTransferPlan,
  uploadApplicationReleaseTarZst,
} from "./application-promote";

const relA = "a".repeat(64);
const manifestSha = "b".repeat(64);
const planSha = "c".repeat(64);

describe("application .tar.zst bundle & cross-environment promotion contracts", () => {
  test("exports and uploads .tar.zst release bundles with SHA-256 verification headers", async () => {
    const exported = await exportApplicationReleaseTarZst(
      { ref: "proj-prod", application: "orders-app" },
      relA,
      async () =>
        new Response(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]), {
          status: 200,
          headers: {
            "content-type": APPLICATION_BUNDLE_MEDIA_TYPE,
            "x-supacloud-release-id": relA,
            "x-supacloud-manifest-sha256": manifestSha,
            "x-supacloud-bundle-sha256": "d".repeat(64),
          },
        }),
    );

    expect(exported.bytes.byteLength).toBe(4);
    expect(exported.manifestSha256).toBe(manifestSha);
    expect(exported.fileName).toBe(`orders-app-${relA.slice(0, 12)}.tar.zst`);

    let uploadedHeaders: Headers | null = null;
    const uploaded = await uploadApplicationReleaseTarZst(
      { ref: "proj-prod", application: "orders-app" },
      new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]),
      async (_url, init) => {
        uploadedHeaders = new Headers(init.headers);
        return Response.json(
          {
            project_ref: "proj-prod",
            application_id: "orders-app",
            release: {
              release_id: relA,
              manifest_sha256: manifestSha,
              created_at: "2026-12-30T01:00:00Z",
            },
          },
          { status: 201 },
        );
      },
      manifestSha,
    );

    expect(uploadedHeaders?.get("content-type")).toBe(APPLICATION_BUNDLE_MEDIA_TYPE);
    expect(uploadedHeaders?.get("x-supacloud-expected-manifest-sha256")).toBe(manifestSha);
    expect(uploaded.release_id).toBe(relA);
  });

  test("validates cross-project transfer plan and rejects identical source/target promotion scope", async () => {
    const transferPlan = await loadReleaseTransferPlan(
      { ref: "proj-prod", application: "orders-app" },
      "proj-staging",
      relA,
      async () =>
        Response.json({
          schema: "supacloud.application-release-transfer-plan.v1",
          project_ref: "proj-prod",
          application_id: "orders-app",
          source: {
            project_ref: "proj-staging",
            release_id: relA,
            manifest_sha256: manifestSha,
          },
          candidate_release_id: relA,
          action: "materialize",
        }),
    );
    expect(transferPlan.action).toBe("materialize");

    await expect(
      loadApplicationPromotionPlan(
        { ref: "proj-prod", application: "orders-app", environment: "prod" },
        { sourceProjectRef: "proj-prod", sourceEnvironmentId: "prod" },
        async () => Response.json({}),
      ),
    ).rejects.toThrow("identical");
  });

  test("parses promotion plan, pre-cutover backup_id receipt, promotion status, and rollback snapshot", async () => {
    const scope = { ref: "proj-prod", application: "orders-app", environment: "prod" };
    const plan = await loadApplicationPromotionPlan(
      scope,
      { sourceProjectRef: "proj-staging", sourceEnvironmentId: "staging" },
      async () =>
        Response.json({
          schema: "supacloud.application-promotion-plan.v1",
          plan_sha256: planSha,
          project_ref: "proj-prod",
          application_id: "orders-app",
          environment_id: "prod",
          manifest_sha256: manifestSha,
          source: {
            project_ref: "proj-staging",
            environment_id: "staging",
            release_id: relA,
            activation_id: "act_src_1",
            receipt_confirmed: true,
            ready: true,
            smoke_verified: true,
            evidence_sha256: "e".repeat(64),
            migration_ledger_digest: "f".repeat(64),
          },
          target: {
            candidate_release_id: relA,
            current_release_id: null,
            artifact_action: "materialize",
            configuration_id: "cfg_1",
            activation_id: null,
            receipt_confirmed: false,
            ready: false,
            smoke_verified: false,
          },
          migrations: {
            ledger_digest: "f".repeat(64),
            ledger_compatible: true,
            project_migrations_applied: true,
            pending_versions: [],
            operator_provisioning_required: false,
          },
          backup: { required: true, confirmed: true },
          action: "promote",
          blockers: [],
          steps: ["materialize_release", "pre_cutover_storage_snapshot", "activate_targets"],
          data_recovery: "opsd_pre_cutover_snapshot",
        }),
    );
    expect(plan.plan_sha256).toBe(planSha);
    expect(plan.backup.confirmed).toBe(true);

    const receipt = await executeApplicationPromotion(
      scope,
      {
        sourceProjectRef: "proj-staging",
        sourceEnvironmentId: "staging",
        expectedPlanSha256: planSha,
      },
      async () =>
        Response.json({
          schema: "supacloud.application-deploy.v1",
          mutation_id: "mut_0192",
          project_ref: "proj-prod",
          application_id: "orders-app",
          environment_id: "prod",
          release_id: relA,
          configuration_id: "cfg_1",
          activation_id: "act_prod_1",
          plan_sha256: planSha,
          action: "promoted",
          promoted_from: {
            project_ref: "proj-staging",
            environment_id: "staging",
            release_id: relA,
            activation_id: "act_src_1",
          },
          backend_receipt: {
            schema: "supacloud.application-backend-receipt.v1",
            backup_id: "snap_pre_cutover_20261230_01",
            before_ledger_digest: "1".repeat(64),
            after_ledger_digest: "f".repeat(64),
          },
        }),
    );
    expect(receipt.pre_cutover_backup_id).toBe("snap_pre_cutover_20261230_01");
    expect(receipt.promoted_from?.project_ref).toBe("proj-staging");

    const status = await loadApplicationPromotionStatus(scope, "mut_0192", async () =>
      Response.json({
        schema: "supacloud.application-promotion-status.v1",
        mutation_id: "mut_0192",
        status: "completed",
        phase: "cutover_confirmed",
        project_ref: "proj-prod",
        application_id: "orders-app",
        environment_id: "prod",
        failure_code: null,
        receipt: {
          backend_receipt: { backup_id: "snap_pre_cutover_20261230_01" },
        },
      }),
    );
    expect(status.pre_cutover_backup_id).toBe("snap_pre_cutover_20261230_01");

    const rollback = await loadApplicationRollbackSnapshot(scope, async () =>
      Response.json({
        schema: "supacloud.application-rollback-snapshot.v1",
        project_ref: "proj-prod",
        application_id: "orders-app",
        environment_id: "prod",
        active: { release_id: relA, configuration_id: "cfg_1", activation_id: "act_prod_1" },
        previous: null,
      }),
    );
    expect(rollback.active?.activation_id).toBe("act_prod_1");
  });
});
