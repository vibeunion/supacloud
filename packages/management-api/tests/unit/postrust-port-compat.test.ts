import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolvePostrustPort, resolveTenantPorts } from "../../src/utils/project-routing";

function sourceFile(pathname: string): string {
  return readFileSync(resolve(import.meta.dir, "../..", pathname), "utf8");
}

describe("legacy postgrest_port compatibility", () => {
  test("resolves the canonical port and falls back to the pre-0.146.0 key", () => {
    expect(resolvePostrustPort({ postrust_port: 3101 })).toBe(3101);
    expect(resolvePostrustPort({ postgrest_port: 3102 })).toBe(3102);
    expect(resolvePostrustPort({ postrust_port: 3101, postgrest_port: 3102 })).toBe(3101);
    expect(resolvePostrustPort('{"postgrest_port":3103,"gotrue_port":4103}')).toBe(3103);
    expect(resolvePostrustPort({ postrust_port: 0, postgrest_port: 3104 })).toBe(3104);
    expect(resolvePostrustPort({ postrust_port: 0, postgrest_port: "invalid" })).toBeUndefined();
    expect(resolvePostrustPort({})).toBeUndefined();
  });

  test("resolves tenant ports from a legacy routing config", () => {
    expect(resolveTenantPorts({ postgrest_port: 3102, gotrue_port: 4102 })).toEqual({
      pgrstPort: 3102,
      gotruePort: 4102,
    });
  });

  test("Rust edge gateway truth-source resolves legacy postgrest_port before rejecting a tenant", () => {
    const source = sourceFile("../../crates/pingap-edge/src/truth_source.rs");
    expect(source).toContain('"postrust_port"');
    expect(source).toContain('"postgrest_port"');
  });

  test("tenant runtime reads legacy ports and keeps the canonical write", () => {
    const envSource = sourceFile("../../crates/opsd/src/tenant_runtime_env.rs");
    const dpSource = sourceFile("../../crates/opsd/src/dataplane_runtime.rs");
    expect(envSource).toContain("resolve_postrust_port(&cfg)");
    expect(dpSource).toContain('"postgrest_port"');
    expect(envSource).toContain('"postrust_port": pgrst_port');
  });

  test("application port allocation avoids legacy tenant ports", () => {
    expect(sourceFile("src/services/application-runtime-allocation.ts"))
      .toContain('"postgrest_port"');
  });

  test("database migration backfills the canonical config key idempotently", () => {
    const source = sourceFile("src/db/init.ts");
    expect(source).toContain("jsonb_build_object('postrust_port', config->'postgrest_port')");
    expect(source).toContain("WHERE config ? 'postgrest_port' AND NOT config ? 'postrust_port'");
  });
});
