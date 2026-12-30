import { describe, expect, test } from "bun:test";
import {
  loadProjectLegacyApiKeyPolicy,
  updateProjectLegacyApiKeyPolicy,
} from "./legacy-api-key-policy";

const samplePolicy = {
  project_ref: "proj_demo123",
  legacy_api_keys_enabled: true,
  ready_to_retire: false,
  checks: {
    es256_jwt_keys_active: true,
    auth_runtime_mode: "shared_native",
    authority_project_ref: "proj_demo123",
    publishable_key_configured: true,
    secret_key_configured: true,
    zero_observed_legacy_traffic: false,
    observed_legacy_uses_total: 7,
    observed_by_surface: {
      rest: 5,
      realtime: 2,
    },
  },
  blockers: [
    {
      code: "OBSERVED_LEGACY_JWT_TRAFFIC",
      hard: false,
      message: "Observed 7 legacy JWT API key calls across rest, realtime",
    },
  ],
};

describe("project legacy API key policy contract", () => {
  test("validates GET response and fences project_ref mismatch", async () => {
    const report = await loadProjectLegacyApiKeyPolicy("proj_demo123", async () =>
      Response.json(samplePolicy),
    );
    expect(report.checks.observed_by_surface.rest).toBe(5);
    expect(report.blockers[0]?.hard).toBe(false);

    await expect(
      loadProjectLegacyApiKeyPolicy("other_proj", async () => Response.json(samplePolicy)),
    ).rejects.toThrow();
  });

  test("handles 409 prerequisite block with inline policy snapshot and 200 retirement receipt", async () => {
    let sentBody: unknown = null;
    const blocked = await updateProjectLegacyApiKeyPolicy(
      "proj_demo123",
      { legacy_api_keys_enabled: false, force: false },
      async (_url, init) => {
        sentBody = JSON.parse(String(init.body));
        return Response.json(
          {
            code: "LEGACY_API_KEY_RETIREMENT_BLOCKED",
            message: "Cannot retire while legacy traffic is active",
            policy: samplePolicy,
          },
          { status: 409 },
        );
      },
    );

    expect(sentBody).toEqual({ legacy_api_keys_enabled: false, force: false });
    expect(blocked.kind).toBe("blocked");
    if (blocked.kind === "blocked") {
      expect(blocked.policy?.checks.observed_legacy_uses_total).toBe(7);
    }

    const updated = await updateProjectLegacyApiKeyPolicy(
      "proj_demo123",
      { legacy_api_keys_enabled: false, force: true },
      async () =>
        Response.json({
          ...samplePolicy,
          legacy_api_keys_enabled: false,
          ready_to_retire: true,
          blockers: [],
        }),
    );

    expect(updated.kind).toBe("updated");
    if (updated.kind === "updated") {
      expect(updated.policy.legacy_api_keys_enabled).toBe(false);
    }
  });
});
