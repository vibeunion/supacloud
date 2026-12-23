import { expect, test } from "bun:test";
import { Value } from "typebox/value";
import {
  ApplicationDeployRequestSchema,
  ApplicationReleasePruneResultSchema,
  parseApplicationDeployResult,
} from "./application-deploy-operation";

test("deploy request and result validate optional cutover receipt binding", () => {
  const request = {
    mutation_id: "11111111-1111-4111-8111-111111111111",
    release_id: "a".repeat(64),
    configuration_id: "22222222-2222-4222-8222-222222222222",
    cutover: {
      retire_frontend_ids: ["dd197688"],
      strip_api_domains: ["fa.ai.xigu.team"],
      disable_schedules: ["fa-worker-every-minute"],
      managed_gateway_routes: [{
        id: "fa-app-runtime-functions",
        hosts: ["fa.api.supacloud.dev"],
        path: "/functions/v1/*",
        managed_upstream: "application:fa:production:api",
        priority: 20,
        enabled: true,
      }],
    },
  };
  expect(Value.Check(ApplicationDeployRequestSchema, request)).toBe(true);

  const result = {
    schema: "supacloud.application-deploy.v1" as const,
    project_ref: "vxmnblbzsxzutzrjntyu",
    application_id: "fa",
    environment_id: "production",
    mutation_id: request.mutation_id,
    release_id: request.release_id,
    configuration_id: request.configuration_id,
    activation_id: "33333333-3333-4333-8333-333333333333",
    expected_activation_id: null,
    plan_sha256: "b".repeat(64),
    action: "activate" as const,
    replayed: false,
    execution_performed: true,
    backend_receipt: {
      schema: "supacloud.application-backend-receipt.v1" as const,
      project_ref: "vxmnblbzsxzutzrjntyu",
      application_id: "fa",
      environment_id: "production",
      release_id: request.release_id,
      manifest_sha256: "c".repeat(64),
      mutation_id: request.mutation_id,
      plan_sha256: "b".repeat(64),
      backup_id: null,
      before_ledger_digest: "d".repeat(64),
      after_ledger_digest: "d".repeat(64),
      applied_versions: [],
      schema_reloaded: false,
      postrust_healthy: true,
    },
    cutover: {
      archived_frontends: ["dd197688"],
      stripped_api_domains: ["fa.ai.xigu.team"],
      disabled_schedules: ["fa-worker-every-minute"],
      upserted_route_ids: ["fa-app-runtime-functions"],
      gateway_config_hash: "e".repeat(64),
    },
  };

  const parsed = parseApplicationDeployResult(result, {
    project_ref: "vxmnblbzsxzutzrjntyu",
    application_id: "fa",
    environment_id: "production",
    request,
  });
  expect(parsed.cutover?.archived_frontends).toEqual(["dd197688"]);

  // Missing cutover receipt when cutover was requested must fail closed
  const { cutover: _omitted, ...withoutCutover } = result;
  expect(() => parseApplicationDeployResult(withoutCutover, {
    project_ref: "vxmnblbzsxzutzrjntyu",
    application_id: "fa",
    environment_id: "production",
    request,
  })).toThrow();
});

test("prune result schema validates closed release and runtime GC receipt", () => {
  expect(Value.Check(ApplicationReleasePruneResultSchema, {
    schema: "supacloud.application-release-prune.v1",
    project_ref: "ezyhkgrygtxhchiwvpdz",
    application_id: "nocr",
    environment_id: "staging",
    keep: 5,
    dry_run: true,
    kept_release_ids: ["a".repeat(64)],
    pruned_release_ids: ["b".repeat(64)],
    retired_activation_ids: ["11111111-1111-4111-8111-111111111111"],
    pruned_runtime_activation_ids: ["11111111-1111-4111-8111-111111111111"],
  })).toBe(true);
});
