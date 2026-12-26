import { expect, test } from "bun:test";
import { parseApplicationConfigurationView, parseApplicationConfigurationWrite } from "./application-configuration";

function input() {
  return {
    configuration_id: "01234567-89ab-4def-8123-456789abcdef", expected_configuration_id: null,
    configuration: { bun_version: "1.4.3", targets: [
      { name: "api", kind: "http", hosts: ["reviews.example.test"], environment: { APP_SETTING: "value" } },
      { name: "jobs", kind: "worker", hosts: [], environment: {} },
    ] },
  };
}
test("configuration parsing returns an isolated, systemd-compatible value and accepts inherit_project_runtime_env", () => {
  const original = { ...input(), inherit_project_runtime_env: true };
  const parsed = parseApplicationConfigurationWrite(original);
  expect(parsed.inherit_project_runtime_env).toBe(true);
  parsed.configuration.targets[0]!.environment.APP_SETTING = "changed";
  expect(original.configuration.targets[0]!.environment.APP_SETTING).toBe("value");
});
test("configuration write and view accept js-bundle, native-aot, and auto delivery_tier and reject retired tiers", () => {
  for (const tier of ["js-bundle", "native-aot", "auto"] as const) {
    const write = {
      configuration_id: "01234567-89ab-4def-8123-456789abcdef",
      expected_configuration_id: null,
      configuration: {
        bun_version: "1.5.0",
        delivery_tier: tier,
        targets: [
          { name: "api", kind: "http", hosts: ["reviews.example.test"], delivery_tier: tier, environment: {} },
          { name: "jobs", kind: "worker", hosts: [], environment: {} },
        ],
      },
    };
    const parsedWrite = parseApplicationConfigurationWrite(write);
    expect(parsedWrite.configuration.delivery_tier).toBe(tier);
    expect(parsedWrite.configuration.targets[0]!.delivery_tier).toBe(tier);

    const view = parseApplicationConfigurationView({
      schema: "supacloud.application-configuration.v1",
      project_ref: "demo-project",
      application_id: "reviews",
      environment_id: "prod",
      configuration_id: write.configuration_id,
      created_at: "2026-12-26T00:00:00.000Z",
      bun_version: "1.5.0",
      delivery_tier: tier,
      targets: [
        { name: "api", kind: "http", hosts: ["reviews.example.test"], delivery_tier: tier, environment_names: [] },
        { name: "jobs", kind: "worker", hosts: [], environment_names: [] },
      ],
    });
    expect(view.delivery_tier).toBe(tier);
    expect(view.targets[0]!.delivery_tier).toBe(tier);
  }

  for (const badTier of ["l1-balanced", "l2-strict", "l3-native-aot", "compatible"]) {
    expect(() => parseApplicationConfigurationWrite({
      ...input(),
      configuration: { ...input().configuration, delivery_tier: badTier },
    })).toThrow();
    expect(() => parseApplicationConfigurationWrite({
      ...input(),
      configuration: {
        ...input().configuration,
        targets: [
          { ...input().configuration.targets[0]!, delivery_tier: badTier },
          input().configuration.targets[1]!,
        ],
      },
    })).toThrow();
  }
  expect(() => parseApplicationConfigurationWrite({
    ...input(),
    configuration: { ...input().configuration, unknown_key: true },
  })).toThrow();
});
test("invalid targets, domains, identity, runtime-owned and libpq PG* values are rejected", () => {
  for (const change of [
    (value: ReturnType<typeof input>) => { value.configuration.targets[1]!.name = "api"; },
    (value: ReturnType<typeof input>) => { value.configuration.targets[1]!.hosts = ["worker.example.test"]; },
    (value: ReturnType<typeof input>) => { value.configuration.targets[0]!.hosts = []; },
    (value: ReturnType<typeof input>) => { value.configuration.targets[0]!.hosts = ["UPPER.example.test"]; },
    (value: ReturnType<typeof input>) => { value.configuration.targets[0]!.hosts = ["*.example.test"]; },
    (value: ReturnType<typeof input>) => { value.configuration.targets[0]!.environment = { APP_SETTING: "\n" }; },
    (value: ReturnType<typeof input>) => { value.configuration_id = "../outside"; },
  ]) {
    const value = input();
    change(value);
    expect(() => parseApplicationConfigurationWrite(value)).toThrow();
  }
  for (const name of [
    "PORT", "NODE_OPTIONS", "SUPACLOUD_TARGET", "SUPACLOUD_WORKER_SHARD", "WORKER_SUPERVISOR_UDS_PATH",
    "PGDATABASE", "PGUSER", "PGHOST", "PGPORT", "PGPASSFILE", "PGSERVICE", "PGSSLMODE",
    "lowercase", "BAD-NAME",
  ]) {
    const value = input();
    value.configuration.targets[0]!.environment = { [name]: "bad" } as { APP_SETTING: string };
    expect(() => parseApplicationConfigurationWrite(value)).toThrow();
  }
});
