import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function sourceFile(pathname: string): string {
  return readFileSync(resolve(import.meta.dir, "../..", pathname), "utf8");
}

describe("TenantRuntimeService port synchronization (Rust opsd)", () => {
  test("uses persisted tenant ports before hash-based allocation", () => {
    const source = sourceFile("../../crates/opsd/src/tenant_runtime_env.rs");

    const persistedLookup = source.indexOf("self.read_persisted_tenant_port(project_ref, kind).await");
    const hashAllocation = source.indexOf("let digest = Sha256::digest(project_ref.as_bytes());");

    expect(persistedLookup).toBeGreaterThan(0);
    expect(hashAllocation).toBeGreaterThan(persistedLookup);
    expect(source).toContain("Ignoring persisted {kind} port {persisted}");
  });

  test("persists generated runtime ports after tenant config is written", () => {
    const source = sourceFile("../../crates/opsd/src/tenant_runtime_env.rs");

    const gotrueConfigDirWrite = source.indexOf('gotrue_dir.join("runtime.env")');
    const gotrueEnvWrite = source.indexOf('dir.join(format!("{project_ref}_gotrue.env"))');
    const persistPorts = source.indexOf(
      "self.persist_tenant_port_config(project_ref, pgrst_port, gotrue_port)",
      gotrueEnvWrite,
    );

    expect(gotrueConfigDirWrite).toBeGreaterThan(0);
    expect(gotrueEnvWrite).toBeGreaterThan(gotrueConfigDirWrite);
    expect(persistPorts).toBeGreaterThan(gotrueEnvWrite);
  });

  test("checks both GoTrue env and Postrust conf files for port conflicts", () => {
    const source = sourceFile("../../crates/opsd/src/tenant_runtime_env.rs");

    expect(source).toContain('file.ends_with("_gotrue.env")');
    expect(source).toContain("GOTRUE_API_PORT={port}");
    expect(source).toContain('file.ends_with(".conf")');
    expect(source).toContain("server-port\\s*=\\s*{port}");
  });

  test("starts GoTrue with a watched config directory for hot reload", () => {
    const envSource = sourceFile("../../crates/opsd/src/tenant_runtime_env.rs");
    const tmplSource = sourceFile("../../crates/opsd/src/systemd_templates.rs");

    expect(envSource).toContain("GOTRUE_RELOADING_SIGNAL_ENABLED=true");
    expect(envSource).toContain("GOTRUE_RELOADING_POLLER_ENABLED=true");
    expect(tmplSource).toContain("--config-dir");
    expect(tmplSource).toContain("ExecReload=/bin/kill -USR1 $MAINPID");
    expect(envSource).toContain('!current_gotrue.contains("--config-dir")');
  });

  test("OAuth edits reload GoTrue and keep runtime config dir in sync", () => {
    const source = sourceFile("src/services/tenant-oauth.service.ts");

    expect(source).toContain('return path.join(this.gotrueConfigDir(ref), "runtime.env");');
    expect(source).toContain("stageTenantEnvFile(runtimePath, durableContent, runtimeUser)");
    expect(source).toContain("stageTenantEnvFile(legacyPath, durableContent, runtimeUser)");
    expect(source).toContain("await fs.rename(runtimeTemporaryPath, runtimePath);");
    expect(source).toContain("await fs.rename(legacyTemporaryPath, legacyPath);");
    expect(source).toContain("await this.chownPath(runtimeDirectory, runtimeUser);");
    expect(source).toContain("systemctl reload supacloud-gotrue@${ref}");
    expect(source).toContain("systemctl restart supacloud-gotrue@${ref}");
    expect(source).toContain("updatedLines.push(`${enabledKey}=false`);");
  });
});
