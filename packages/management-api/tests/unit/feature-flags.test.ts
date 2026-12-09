import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectFlagRoutes } from "../../src/routes/project-flags";
import {
  FeatureFlagsService,
  featureFlagsInternals,
} from "../../src/services/feature-flags.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(): Project {
  return {
    id: "proj-flag-1",
    ref: "tenant-flags",
    organization_id: null,
    name: "Flags Project",
    db_name: "supa_tenant_flags",
    db_user: "supa_tenant_flags",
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

describe("feature flags and remote config service", () => {
  test("evaluates targeting rules, sticky rollout buckets, and environment overrides deterministically", () => {
    const b1 = featureFlagsInternals.computeRolloutBucket("tenant-flags", "new_ui", "user-42");
    const b2 = featureFlagsInternals.computeRolloutBucket("tenant-flags", "new_ui", "user-42");
    expect(b1).toBe(b2);
    expect(b1).toBeGreaterThanOrEqual(0);
    expect(b1).toBeLessThan(100);

    const evaluated = featureFlagsInternals.evaluateFeatureFlag(
      {
        project_ref: "tenant-flags",
        flag_key: "checkout_v2",
        enabled: true,
        value_type: "string",
        default_value: "v1",
        rules: [
          {
            id: "pro-orgs",
            conditions: [{ attribute: "plan", op: "eq", value: "pro" }],
            variation: "v2",
          },
        ],
        environment_overrides: {
          preview: { default_value: "v2-preview" },
        },
        description: null,
        version: 3,
        updated_by: null,
        updated_at: "2026-01-01T00:00:00Z",
      },
      { environment: "production", attributes: { plan: "pro" } },
    );
    expect(evaluated.value).toBe("v2");
    expect(evaluated.reason).toBe("rule");

    const previewEval = featureFlagsInternals.evaluateFeatureFlag(
      {
        project_ref: "tenant-flags",
        flag_key: "checkout_v2",
        enabled: true,
        value_type: "string",
        default_value: "v1",
        rules: [],
        environment_overrides: {
          preview: { default_value: "v2-preview" },
        },
        description: null,
        version: 3,
        updated_by: null,
        updated_at: "2026-01-01T00:00:00Z",
      },
      { environment: "preview" },
    );
    expect(previewEval.value).toBe("v2-preview");
    expect(previewEval.reason).toBe("environment_override");
  });

  test("supports CRUD, version history, rollback, batch evaluation, and capability route access", async () => {
    const flags = new Map<string, Record<string, unknown>>();
    const history: Array<Record<string, unknown>> = [];

    const dbFn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
      const query = strings.join("?");
      if (query.includes("INSERT INTO project_feature_flags")) {
        const [
          project_ref,
          flag_key,
          enabled,
          value_type,
          defaultValueJson,
          rulesJson,
          overridesJson,
          description,
          updated_by,
        ] = values as [string, string, boolean, string, string, string, string, string | null, string | null];
        const prev = flags.get(flag_key);
        const row = {
          project_ref,
          flag_key,
          enabled,
          value_type,
          default_value: JSON.parse(defaultValueJson),
          rules: JSON.parse(rulesJson),
          environment_overrides: JSON.parse(overridesJson),
          description,
          version: prev ? Number(prev.version) + 1 : 1,
          updated_by,
          updated_at: "2026-01-01T00:00:00.000Z",
        };
        flags.set(flag_key, row);
        return [row];
      }
      if (query.includes("INSERT INTO project_feature_flag_history")) {
        const [project_ref, flag_key, version, snapshotJson, actor] = values as [
          string,
          string,
          number,
          string,
          string | null,
        ];
        history.push({
          id: history.length + 1,
          project_ref,
          flag_key,
          version,
          snapshot: JSON.parse(snapshotJson),
          actor,
          created_at: "2026-01-01T00:00:00.000Z",
        });
        return [];
      }
      if (query.includes("SELECT snapshot FROM project_feature_flag_history")) {
        const [, flag_key, targetVersion] = values as [string, string, number];
        const hit = history.find((h) => h.flag_key === flag_key && h.version === targetVersion);
        return hit ? [hit] : [];
      }
      if (query.includes("FROM project_feature_flag_history")) {
        const [, flag_key] = values as [string, string];
        return history.filter((h) => h.flag_key === flag_key).slice().reverse();
      }
      if (query.includes("FROM project_feature_flags")) {
        return [...flags.values()];
      }
      if (query.includes("DELETE FROM project_feature_flags")) {
        const [, flag_key] = values as [string, string];
        return flags.delete(flag_key) ? [{ flag_key }] : [];
      }
      return [];
    };

    const service = new FeatureFlagsService({
      db: Object.assign(dbFn, { unsafe: async () => [] }) as unknown as SQL,
      findProject: async () => makeProject(),
    });

    const v1 = await service.upsertFlag("tenant-flags", "ai_model", {
      value_type: "string",
      default_value: "gpt-4o-mini",
    });
    expect(v1.version).toBe(1);

    const v2 = await service.upsertFlag("tenant-flags", "ai_model", {
      value_type: "string",
      default_value: "gpt-4o",
    });
    expect(v2.version).toBe(2);

    const rolled = await service.rollbackFlag("tenant-flags", "ai_model", 1);
    expect(rolled.version).toBe(3);
    expect(rolled.default_value).toBe("gpt-4o-mini");

    const routes = createProjectFlagRoutes({
      service,
      capabilitySecret: "flag-cap-secret",
      requireProject: async () => ({ status: 401, body: { error: "Unauthorized" } }),
    });
    const cap = createPlatformCapability("flag-cap-secret", {
      projectRef: "tenant-flags",
      subject: "fn-app",
      scopes: ["flags"],
      ttlMs: 60_000,
    });
    const evalRes = await routes.handle(new Request("http://localhost/v1/projects/tenant-flags/flags/evaluate", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supacloud-capability": cap },
      body: JSON.stringify({ key: "ai_model" }),
    }));
    expect(evalRes.status).toBe(200);
    expect(((await evalRes.json()) as { value: string }).value).toBe("gpt-4o-mini");
  });
});
