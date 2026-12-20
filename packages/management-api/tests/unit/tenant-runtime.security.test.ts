import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const rustEnv = readFileSync(new URL("../../../../crates/opsd/src/tenant_runtime_env.rs", import.meta.url), "utf8");
const rustLifecycle = readFileSync(new URL("../../../../crates/opsd/src/tenant_runtime.rs", import.meta.url), "utf8");
const rustSql = readFileSync(new URL("../../../../crates/opsd/src/tenant_runtime_sql.rs", import.meta.url), "utf8");
const rustTemplates = readFileSync(new URL("../../../../crates/opsd/src/systemd_templates.rs", import.meta.url), "utf8");
const tsBridge = readFileSync(new URL("../../src/services/rust-opsd-runtime.ts", import.meta.url), "utf8");

describe("TenantRuntimeService secret handling (Rust opsd + TS RPC bridge)", () => {
  test("never puts a password-bearing database URI in psql argv", () => {
    expect(rustSql).not.toMatch(/psql\s+\$\{dbUrl\}/);
    expect(rustSql).toContain("build_tenant_psql_invocation");
    expect(rustSql).toContain("PGPASSWORD");
  });

  test("writes tenant runtime files as tenant-owned 0600 files under a 0700 private directory", () => {
    expect(rustTemplates).toContain("User=supacloud-%i");
    expect(rustTemplates).toContain("Group=supacloud-%i");
    expect(rustEnv).toContain("0o600");
    expect(rustEnv).toContain("0o700");
    expect(rustEnv).toContain("chown");
    expect(rustEnv).toContain("fs::rename");
  });

  test("separates the pgredis owner connection from the Edge Function environment", () => {
    const pgredisCalls = rustEnv.match(/render_systemd_env_line\("PGREDIS_DATABASE_URL"/g);
    expect(pgredisCalls).toHaveLength(1);
    expect(rustEnv).toContain('format!("tenant_{project_ref}")');
    expect(rustEnv).toContain('format!("{project_ref}_pgredis.env")');
    expect(rustEnv).toContain("explicit_owner: Option<&str>");

    const pgrstStart = rustEnv.indexOf("let mut pgrst_lines = vec![");
    const pgrstEnd = rustEnv.indexOf('format!("{project_ref}.env")', pgrstStart);
    const pgrstBlock = rustEnv.slice(pgrstStart, pgrstEnd);
    expect(pgrstBlock).not.toContain("PGREDIS_DATABASE_URL");
  });

  test("missing binary guidance points only to the pinned verified runtime installer", () => {
    expect(rustEnv).not.toContain("releases/latest");
    expect(rustEnv).not.toContain("Install it manually: curl");
    expect(rustEnv).toContain("tenant_runtime.sh");
    expect(rustEnv).toContain("ensure_postrust");
    expect(rustEnv).toContain("ensure_gotrue");
  });

  test("requires the configured Postrust path instead of accepting any PATH binary", () => {
    expect(rustEnv).toContain("if !Path::new(&p).is_file()");
    expect(rustEnv).not.toContain('.arg("postrust")');
  });

  test("injects third-party issuer keys into the tenant Postrust verifier", () => {
    expect(tsBridge).toContain("resolveProjectJwtVerificationMaterial(projectConfig, project.jwt_secret)");
    expect(rustEnv).toContain("jwt-aud =");
    expect(rustSql).toContain("client_id_claim");
    expect(rustSql).toContain("third-party JWT claims rejected");
  });

  test("shared auth keeps owner private signing material out and rejects non-user owner roles", () => {
    expect(tsBridge).toContain("buildSharedProjectJwtVerificationMaterial");
    expect(rustEnv).toContain('render_systemd_env_line("SUPACLOUD_AUTH_ISSUER", iss)');
    expect(rustEnv).toContain('if !shared_auth {');
    expect(rustEnv).toContain('render_systemd_env_line("JWT_SECRET"');
    expect(rustLifecycle).toContain('let jwt_aud = if shared_auth {');
    expect(rustSql).toContain("SupAuth owner tokens may only use the authenticated role");
    expect(rustSql).toContain("Dependent legacy user sessions are disabled while SupAuth is active");
  });
});
