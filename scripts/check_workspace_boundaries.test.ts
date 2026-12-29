import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkAgentStructuralGuardrails,
  checkBoundaries,
  checkRustCrateBoundaries,
  type ProjectConfig,
} from "./check_workspace_boundaries";

function project(name: string, tags: string[], dependencies: string[] = []): ProjectConfig {
  return { name, tags, dependencies, path: `/workspace/${name}` };
}

describe("Workspace Boundaries Check", () => {
  test("passes boundary validation for current SupaCloud workspace", () => {
    const scriptPath = join(import.meta.dir, "check_workspace_boundaries.ts");
    const result = spawnSync("bun", ["run", scriptPath], {
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("All workspace architectural boundaries and module tags are respected!");
  });

  test("enforces API, runtime, app, database, and distribution directions", () => {
    const projects = new Map<string, ProjectConfig>([
      ["@supacloud/control-bff", project("@supacloud/control-bff", ["scope:cloud", "type:api"], ["web-console"])],
      ["@supacloud/edge-runtime", project("@supacloud/edge-runtime", ["scope:runtime", "type:runtime"], ["@supacloud/compiler"])],
      ["web-console", project("web-console", ["scope:cloud", "type:app"], ["@supacloud/db"])],
      ["@supacloud/db", project("@supacloud/db", ["scope:core", "type:database"])],
      ["@supacloud/compiler", project("@supacloud/compiler", ["scope:tooling", "type:compiler"])],
      ["supacloud", project("supacloud", ["scope:meta", "type:distribution"], ["@supacloud/control-bff"])],
    ]);

    const result = checkBoundaries(projects);
    const violations = result.errors.filter((error) => error.startsWith("[Boundary Violation]"));
    expect(violations).toHaveLength(4);
    expect(violations.join("\n")).toContain("@supacloud/control-bff");
    expect(violations.join("\n")).toContain("@supacloud/edge-runtime");
    expect(violations.join("\n")).toContain("web-console");
    expect(violations.join("\n")).toContain("supacloud");
  });

  test("fails with actionable replacements on structural guardrail violations", async () => {
    const fakeRepo = await mkdtemp(join(tmpdir(), "supacloud-guardrails-"));
    try {
      await mkdir(join(fakeRepo, "packages/app/src"), { recursive: true });
      await mkdir(join(fakeRepo, "packages/host/src"), { recursive: true });
      await mkdir(join(fakeRepo, "packages/db/src"), { recursive: true });
      await mkdir(join(fakeRepo, "crates/meta-db/sql/sql-modules"), { recursive: true });

      await writeFile(
        join(fakeRepo, "packages/app/src/http.ts"),
        `import "@angular/core";\nexport { HttpClient, provideHttpClient } from "./http_client";\n`,
      );
      await writeFile(
        join(fakeRepo, "packages/host/src/bun-native.ts"),
        `export interface BunNativeApplicationOptions {\n  readonly injector?: unknown;\n}\n`,
      );
      await writeFile(
        join(fakeRepo, "crates/meta-db/sql/sql-modules/commands-public.sql"),
        `CREATE TABLE supacloud_commands.execution_receipts (id text);\n`,
      );
      await writeFile(
        join(fakeRepo, "packages/db/src/command-schema.ts"),
        `export const SQL = "CREATE TABLE IF NOT EXISTS supacloud_commands.receipts (id uuid)";\n`,
      );
      await writeFile(
        join(fakeRepo, "packages/db/src/catalog.ts"),
        `import { createZenStackDatabase } from "@supacloud/db-zenstack";\nexport { createZenStackDatabase };\n`,
      );
      await writeFile(
        join(fakeRepo, "AGENTS.md"),
        `# Rules\nSee [stale](packages/management-api/src/db/sql-modules/commands-public.sql).\n${"x".repeat(200)}`,
      );

      const errors = await checkAgentStructuralGuardrails(fakeRepo, { maxAgentsMdBytes: 120 });
      const joined = errors.join("\n");
      expect(joined).toContain("[App Entrypoint Boundary]");
      expect(joined).toContain("@supacloud/app/runtime");
      expect(joined).toContain("[Static DI Freeze]");
      expect(joined).toContain("[Command Ledger Boundary]");
      expect(joined).toContain("[Database Adapter Boundary]");
      expect(joined).toContain("[Agent Prose Budget]");
      expect(joined).toContain("[Agent Doc Drift]");
      expect(joined).toContain("packages/management-api/src/db/sql-modules/commands-public.sql");
    } finally {
      await rm(fakeRepo, { recursive: true, force: true });
    }
  });

  test("parses Cargo.toml via TOML AST including renamed package and target-specific dependencies", async () => {
    const fakeCrates = await mkdtemp(join(tmpdir(), "supacloud-rust-crates-"));
    try {
      await mkdir(join(fakeCrates, "contracts"), { recursive: true });
      await writeFile(
        join(fakeCrates, "contracts/Cargo.toml"),
        [
          "[package]",
          'name = "supacloud-contracts"',
          'version = "0.1.0"',
          "",
          "# supacloud-opsd = { path = \"../opsd\" }",
          "[dependencies]",
          'ops_alias = { package = "supacloud-opsd", path = "../opsd" }',
          "",
          "[target.'cfg(unix)'.dev-dependencies.supacloud-platformd]",
          'path = "../platformd"',
        ].join("\n"),
      );

      const errors = await checkRustCrateBoundaries(fakeCrates);
      expect(errors).toHaveLength(2);
      expect(errors.join("\n")).toContain('service/daemon crate "supacloud-opsd"');
      expect(errors.join("\n")).toContain('service/daemon crate "supacloud-platformd"');
    } finally {
      await rm(fakeCrates, { recursive: true, force: true });
    }
  });
});
