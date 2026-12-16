import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../../../..");

function readRepoFile(path: string): string {
  return readFileSync(resolve(repoRoot, path), "utf8");
}

describe("Pigsty version defaults", () => {
  test("pins every installation entrypoint to v4.7.0 and fresh native PG_VERSION=19", () => {
    expect(readRepoFile("config.env")).toContain('PIGSTY_VERSION="v4.7.0"');
    expect(readRepoFile("config.env")).toContain("PG_VERSION=19");

    const installer = readRepoFile("install.sh");
    expect(installer).toContain('${PIGSTY_VERSION:-v4.7.0}');
    expect(installer).toContain('${PG_VERSION:-19}');
    expect(installer).toContain('-c "${PIGSTY_CONFIG_TEMPLATE:-supabase}" -v "$target_pg_version"');
    expect(installer).toContain("validate_pigsty_pg_version_compatibility || return 1");
    const mainStart = installer.indexOf("\nmain() {");
    expect(installer.indexOf("validate_pigsty_pg_version_compatibility || return 1", mainStart))
      .toBeLessThan(installer.indexOf("install_base_dependencies", mainStart));

    const installConfig = readRepoFile("scripts/lib/install_config.sh");
    expect(installConfig).toContain('${PIGSTY_VERSION:-v4.7.0}');
    expect(installConfig).toContain('${PG_VERSION:-19}');

    const upgradeScript = readRepoFile("scripts/upgrade_pigsty.sh");
    expect(upgradeScript).toContain('PIGSTY_VERSION="${PIGSTY_VERSION:-v4.7.0}"');
    expect(upgradeScript).toContain('-c "${PIGSTY_CONFIG_TEMPLATE}" -v "${RESOLVED_PG_VERSION}"');
    expect(upgradeScript).toContain("ansible-playbook -i pigsty.yml deploy.yml");

    const managementInstall = readRepoFile("packages/management-api/src/install.ts");
    expect(managementInstall).toContain('configured.PIGSTY_VERSION || "v4.7.0"');
    expect(managementInstall).toContain('configured.PG_VERSION || "19"');

    const pigstyInfra = readRepoFile("packages/management-api/src/infra/pigsty.ts");
    expect(pigstyInfra).toContain('process.env.PIGSTY_VERSION || "v4.7.0"');
    expect(pigstyInfra).toContain('process.env.PG_VERSION || "19"');
    expect(pigstyInfra).toContain("-c ${template} -v ${pgVersion}");

    for (const path of ["README.md", "README.zh-CN.md", "README.es-ES.md"]) {
      expect(readRepoFile(path)).toContain("`v4.7.0`");
    }
  });

  test("keeps historical Pigsty 4.4 migration identifiers stable", () => {
    const compatibility = readRepoFile("scripts/upgrade_pigsty_4_4_compat.sh");
    expect(compatibility).toContain(
      'ANALYTICS_MIGRATION_ID="pigsty-4.4-postgres-analytics-to-${ANALYTICS_DB}"',
    );
    expect(compatibility).toContain("supacloud:pigsty-4.4-auth-jwt-helpers:v1");
    expect(compatibility).toContain("supacloud:pigsty-4.4-background-task-mirror:v3");
  });

  test("documents the current pin separately from historical migrations", () => {
    const index = readRepoFile("docs/README.md");
    const current = readRepoFile("docs/upgrade-to-pigsty-4.7.md");
    const previous46 = readRepoFile("docs/upgrade-to-pigsty-4.6.md");
    const previous45 = readRepoFile("docs/upgrade-to-pigsty-4.5.md");
    const historical44 = readRepoFile("docs/upgrade-to-pigsty-4.4.md");

    expect(index).toContain("./upgrade-to-pigsty-4.7.md");
    expect(current).toContain("PIGSTY_VERSION=v4.7.0");
    expect(current).toContain("PG_VERSION=19");
    expect(current).toContain("upgrade_pigsty_4_4_compat.sh --check");
    expect(current).toContain("## OS and PostgreSQL 19 boundary");
    expect(previous46).toContain("Historical upgrade guide");
    expect(previous45).toContain("Historical upgrade guide");
    expect(historical44).toContain("Historical migration guide");
  });
});
