import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assessMigration } from "./migration-assess";
import { migrationDependencies } from "./migration-policy";
import { GOOD_PROJECT_FILES } from "./fixtures/good-project";
import { writeFixtureProject } from "./fixtures/helpers";

async function writeInstalledTuple(rootDir: string): Promise<void> {
  for (const [name, version] of Object.entries(migrationDependencies())) {
    const directory = join(rootDir, "node_modules", name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ name, version }), "utf8");
  }
}

const OPENAPI_DOCUMENT = {
  openapi: "3.1.0",
  info: { title: "fixture", version: "1" },
  paths: {},
};

test("migration assessment is read-only and does not require SSR", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  await writeInstalledTuple(rootDir);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  const baselinePath = join(rootDir, "openapi-baseline.json");
  const currentPath = join(rootDir, "openapi-current.json");
  await writeFile(baselinePath, JSON.stringify(OPENAPI_DOCUMENT), "utf8");
  await writeFile(currentPath, JSON.stringify(OPENAPI_DOCUMENT), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    baselineOpenApiPath: baselinePath,
    currentOpenApiPath: currentPath,
    renderMode: "browser",
  });

  expect(result.status).toBe("compatible");
  expect(result.ok).toBe(true);
  expect(result.readOnly).toBe(true);
  expect(result.writesPerformed).toBe(false);
  expect(result.rendering).toMatchObject({ selected: "browser", ssrRequired: false });
  expect(result.rendering.supportedModes).toContain("ssr");
  expect(result.artifacts.contractsManifest.features).toBe(0);
  expect(result.artifacts.contractsManifest.jobs).toBe(0);
});

test("migration assessment reports missing evidence without prescribing SSR", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-missing-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "unspecified",
  });

  expect(result.status).toBe("not-proven");
  expect(result.ok).toBe(false);
  expect(result.rendering.ssrRequired).toBe(false);
  expect(result.findings.map((finding) => finding.code)).toContain("openapi-baseline-not-proven");
});

test("migration assessment rejects a contract manifest without Feature Slice inventory", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-feature-manifest-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1, commands: [], queries: [], routes: [], permissions: [],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).toContain("contract-manifest-not-proven");
});

test("migration assessment rejects malformed Feature Slice transitions", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-feature-shape-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1, commands: [], queries: [], routes: [], permissions: [],
    features: [{ name: "case", states: ["draft"], transitions: [{ name: "approve", from: "draft", to: "missing" }] }],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).toContain("contract-manifest-not-proven");
});

test("migration assessment rejects downgraded transition Job metadata", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-job-details-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1, commands: [], queries: [], routes: [], permissions: [],
    jobs: [{
      name: "case.refresh", className: "RefreshCaseJob", module: "case",
      input: "RefreshCaseInput", mode: "task", idempotency: "none", tenantScope: "required",
    }],
    features: [{
      name: "case", states: ["draft", "approved"], tenantField: "tenant_id",
      transitions: [{
        name: "approve", from: "draft", to: "approved", job: "case.refresh",
        jobDetails: {
          name: "case.refresh", className: "RefreshCaseJob",
          mode: "task", idempotency: "none", tenantScope: "required",
        },
      }],
    }],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).toContain("contract-manifest-not-proven");
});

test("migration assessment accepts transition Job bindings by class name", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-job-class-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1, queries: [], routes: [], permissions: [],
    jobs: [{
      name: "case.refresh", className: "RefreshCaseJob", module: "case",
      input: "RefreshCaseInput", inputKind: "declared",
      mode: "task", idempotency: "required", tenantScope: "required",
    }],
    commands: [{
      name: "ApproveCase", className: "ApproveCase", module: "case",
      rpc: "approve_case",
      permission: "case.approve", transaction: "required", idempotency: "required",
      tenantScope: "required", auditEvent: "case.approved",
    }],
    rpc: [{ command: "ApproveCase", adapter: "approve_case" }],
    features: [{
      name: "case", states: ["draft", "approved"], tenantField: "tenant_id",
      transitions: [{
        name: "approve", from: "draft", to: "approved", job: "RefreshCaseJob",
        jobDetails: {
          name: "case.refresh", className: "RefreshCaseJob",
          input: "RefreshCaseInput", inputKind: "declared",
          mode: "task", idempotency: "required", tenantScope: "required",
        },
        command: "ApproveCase",
        permission: "case.approve",
        persistence: {
          boundary: "database", optimisticLock: "required",
          versionField: "version", tenantField: "tenant_id", stateField: "state",
          receipt: "required", reconciliation: "none",
        },
      }],
    }],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).not.toContain("contract-manifest-not-proven");
});

test("migration assessment rejects Feature transitions with unregistered commands", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-command-binding-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1, commands: [], queries: [], routes: [], permissions: [], jobs: [],
    features: [{
      name: "case", states: ["draft", "approved"], tenantField: "tenant_id",
      transitions: [{
        name: "approve", from: "draft", to: "approved",
        command: "ApproveCase", permission: "case.approve",
        persistence: {
          boundary: "database", optimisticLock: "required",
          versionField: "version", tenantField: "tenant_id", stateField: "state",
          receipt: "required", reconciliation: "none",
        },
      }],
    }],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).toContain("contract-manifest-not-proven");
});

test("migration assessment rejects an ungoverned top-level command", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-command-inventory-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1,
    commands: [{
      name: "UnprotectedCommand", className: "UnprotectedCommand", module: "case",
      transaction: "none", idempotency: "none",
    }],
    queries: [], routes: [], permissions: [], jobs: [], rpc: [], features: [],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).toContain("contract-manifest-not-proven");
});

test("migration assessment rejects Feature routes bound to another command", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-route-binding-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1,
    commands: [{
      name: "ApproveCase", className: "ApproveCase", module: "case",
      rpc: "approve_case",
      permission: "case.approve", transaction: "required", idempotency: "required",
      tenantScope: "required", auditEvent: "case.approved",
    }],
    queries: [], permissions: [], jobs: [], rpc: [{ command: "ApproveCase", adapter: "approve_case" }],
    routes: [{ method: "POST", path: "/cases/:id/approve", command: "OtherCommand" }],
    features: [{
      name: "case", states: ["draft", "approved"], tenantField: "tenant_id",
      transitions: [{
        name: "approve", from: "draft", to: "approved",
        command: "ApproveCase", permission: "case.approve", route: "POST /cases/:id/approve",
        persistence: {
          boundary: "database", optimisticLock: "required",
          versionField: "version", tenantField: "tenant_id", stateField: "state",
          receipt: "required", reconciliation: "none",
        },
      }],
    }],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).toContain("contract-manifest-not-proven");
});

test("migration assessment accepts controller-owned Feature route bindings", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-controller-route-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1,
    commands: [{
      name: "ApproveCase", className: "ApproveCase", module: "case",
      rpc: "approve_case", permission: "case.approve",
      transaction: "required", idempotency: "required", tenantScope: "required",
      auditEvent: "case.approved",
    }],
    queries: [], permissions: [], jobs: [],
    rpc: [{ command: "ApproveCase", adapter: "approve_case" }],
    routes: [{
      method: "POST", path: "/cases/:id/approve",
      permission: "case.approve", idempotency: "required",
    }],
    features: [{
      name: "case", states: ["draft", "approved"], tenantField: "tenant_id",
      transitions: [{
        name: "approve", from: "draft", to: "approved",
        command: "ApproveCase", permission: "case.approve",
        route: "POST /cases/:id/approve", routeBinding: "controller",
        persistence: {
          boundary: "database", optimisticLock: "required",
          versionField: "version", tenantField: "tenant_id", stateField: "state",
          receipt: "required", reconciliation: "none",
        },
      }],
    }],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).not.toContain("contract-manifest-not-proven");
});

test("migration assessment rejects downgraded Feature route governance", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-route-governance-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1,
    commands: [{
      name: "ApproveCase", className: "ApproveCase", module: "case",
      rpc: "approve_case", permission: "case.approve",
      transaction: "required", idempotency: "required", tenantScope: "required",
      auditEvent: "case.approved",
    }],
    queries: [], permissions: [], jobs: [],
    rpc: [{ command: "ApproveCase", adapter: "approve_case" }],
    routes: [{
      method: "POST", path: "/cases/:id/approve", command: "ApproveCase",
      permission: "case.approve", idempotency: "none",
    }],
    features: [{
      name: "case", states: ["draft", "approved"], tenantField: "tenant_id",
      transitions: [{
        name: "approve", from: "draft", to: "approved",
        command: "ApproveCase", permission: "case.approve",
        idempotency: "required", route: "POST /cases/:id/approve",
        persistence: {
          boundary: "database", optimisticLock: "required",
          versionField: "version", tenantField: "tenant_id", stateField: "state",
          receipt: "required", reconciliation: "none",
        },
      }],
    }],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).toContain("contract-manifest-not-proven");
});

test("migration assessment rejects downgraded Feature command governance", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-command-governance-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1,
    commands: [{
      name: "ApproveCase", className: "ApproveCase", module: "case",
      rpc: "approve_case", permission: "case.approve",
      transaction: "none", idempotency: "none", tenantScope: "none",
    }],
    queries: [], permissions: [], jobs: [],
    rpc: [{ command: "ApproveCase", adapter: "approve_case" }],
    features: [{
      name: "case", states: ["draft", "approved"], tenantField: "tenant_id",
      transitions: [{
        name: "approve", from: "draft", to: "approved",
        command: "ApproveCase", permission: "case.approve",
        persistence: {
          boundary: "database", optimisticLock: "required",
          versionField: "version", tenantField: "tenant_id", stateField: "state",
          receipt: "required", reconciliation: "none",
        },
      }],
    }],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).toContain("contract-manifest-not-proven");
});

test("migration assessment rejects Feature transition governance drift", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-transition-governance-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1,
    commands: [{
      name: "ApproveCase", className: "ApproveCase", module: "case",
      rpc: "approve_case", permission: "case.approve",
      transaction: "required", idempotency: "required", tenantScope: "required",
      auditEvent: "case.approved",
    }],
    queries: [], permissions: [], jobs: [],
    rpc: [{ command: "ApproveCase", adapter: "approve_case" }],
    features: [{
      name: "case", states: ["draft", "approved"], tenantField: "tenant_id",
      transitions: [{
        name: "approve", from: "draft", to: "approved",
        command: "ApproveCase", permission: "case.approve",
        transaction: "none", idempotency: "required", audit: "case.approved",
        persistence: {
          boundary: "database", optimisticLock: "required",
          versionField: "version", tenantField: "tenant_id", stateField: "state",
          receipt: "required", reconciliation: "none",
        },
      }],
    }],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).toContain("contract-manifest-not-proven");
});

test("migration assessment rejects duplicate Job inventory identities", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-job-duplicates-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1, commands: [], queries: [], routes: [], permissions: [],
    jobs: [
      { name: "case.refresh", className: "RefreshCaseJob", module: "case" },
      { name: "case.refresh", className: "OtherRefreshJob", module: "case" },
    ],
    features: [],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).toContain("contract-manifest-not-proven");
});

test("migration assessment rejects duplicate RPC inventory identities", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-rpc-duplicates-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1, commands: [], queries: [], routes: [], permissions: [], jobs: [],
    rpc: [
      { command: "ApproveCase", adapter: "approve_case" },
      { command: "ApproveCase", adapter: "approve_case_v2" },
    ],
    features: [],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).toContain("contract-manifest-not-proven");
});

test("CLI exposes the read-only assessment with an explicit non-SSR boundary", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-cli-"));
  const child = Bun.spawn([
    process.execPath,
    "--no-env-file",
    join(import.meta.dir, "cli.ts"),
    "migration-assess",
    "--json",
    "--render-mode",
    "browser",
  ], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
  const [status, stdout] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  expect(status).toBe(0);
  const result = JSON.parse(stdout) as {
    status: string;
    rendering: { selected: string; ssrRequired: boolean };
  };
  expect(result.status).toBe("not-proven");
  expect(result.rendering).toMatchObject({ selected: "browser", ssrRequired: false });
});

test("migration assessment accepts N:1 shared persistent RPC adapters across multiple commands and branches", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-shared-rpc-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  await writeInstalledTuple(rootDir);
  const outDir = join(rootDir, "generated");
  const { compileProject } = await import("./compile");
  await compileProject({ rootDir, outDir });
  const baselinePath = join(rootDir, "openapi-baseline.json");
  const currentPath = join(rootDir, "openapi-current.json");
  await writeFile(baselinePath, JSON.stringify(OPENAPI_DOCUMENT), "utf8");
  await writeFile(currentPath, JSON.stringify(OPENAPI_DOCUMENT), "utf8");

  await writeFile(join(outDir, "contracts.manifest.json"), JSON.stringify({
    version: 1,
    commands: [
      {
        name: "case.create",
        className: "CreateCaseCommand",
        module: "case",
        permission: "case.create",
        rpc: "shared-zenstack",
        transaction: "required",
        idempotency: "required",
        tenantScope: "required",
        auditEvent: "case.command",
      },
      {
        name: "case.archive",
        className: "ArchiveCaseCommand",
        module: "case",
        permission: "case.archive",
        rpc: "shared-zenstack",
        transaction: "required",
        idempotency: "required",
        tenantScope: "required",
        auditEvent: "case.command",
        branches: [
          {
            when: "cold-storage",
            adapter: "shared-zenstack",
            transaction: "required",
            idempotency: "required",
            auditEvent: "case.command",
          },
        ],
      },
    ],
    queries: [],
    routes: [],
    permissions: ["case.create", "case.archive"],
    jobs: [],
    rpc: [
      { command: "case.create", adapter: "shared-zenstack" },
      { command: "case.archive", adapter: "shared-zenstack" },
      { command: "case.archive [cold-storage]", adapter: "shared-zenstack" },
    ],
    features: [],
  }), "utf8");

  const result = await assessMigration({
    projectDir: rootDir,
    compile: { rootDir, outDir },
    baselineOpenApiPath: baselinePath,
    currentOpenApiPath: currentPath,
    renderMode: "browser",
  });

  expect(result.findings.map((finding) => finding.code)).not.toContain("contract-manifest-not-proven");
  expect(result.artifacts.contractsManifest.present).toBe(true);
  expect(result.artifacts.contractsManifest.commands).toBe(2);
  expect(result.ok).toBe(true);
});

test("migration assessment --baseline-ref compares committed git OpenAPI baseline against current generated openapi.ts without disk writes", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-migration-assess-git-ref-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  await writeInstalledTuple(rootDir);
  const outDir = join(rootDir, "generated");
  const { exportGeneratedOpenApiJson } = await import("./openapi-tools");
  const cliCompile = Bun.spawn([
    process.execPath,
    "--no-env-file",
    join(import.meta.dir, "cli.ts"),
    "compile",
    rootDir,
    "--out",
    outDir,
    "--openapi",
  ], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
  expect(await cliCompile.exited).toBe(0);
  await exportGeneratedOpenApiJson({
    modulePath: join(outDir, "openapi.ts"),
    outputPath: join(outDir, "openapi.json"),
  });

  const runGit = async (gitArgs: string[]) => {
    const proc = Bun.spawn(["git", ...gitArgs], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
    if ((await proc.exited) !== 0) {
      throw new Error(await new Response(proc.stderr).text());
    }
  };
  await runGit(["init"]);
  await runGit(["config", "user.email", "test@supacloud.local"]);
  await runGit(["config", "user.name", "SupaCloud Test"]);
  await runGit(["add", "generated/openapi.json"]);
  await runGit(["commit", "-m", "baseline openapi"]);

  // 1. Identical contract via CLI --baseline-ref HEAD --openapi
  const cliOk = Bun.spawn([
    process.execPath,
    "--no-env-file",
    join(import.meta.dir, "cli.ts"),
    "migration-assess",
    rootDir,
    "--out",
    outDir,
    "--openapi",
    "--baseline-ref",
    "HEAD",
    "--json",
    "--render-mode",
    "browser",
  ], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
  const [okStatus, okStdout] = await Promise.all([
    cliOk.exited,
    new Response(cliOk.stdout).text(),
  ]);
  expect(okStatus).toBe(0);
  const okParsed = JSON.parse(okStdout) as {
    ok: boolean;
    status: string;
    writesPerformed: boolean;
    artifacts: { openApi?: { baselinePath: string; diff: { ok: boolean; changes: unknown[] } } };
  };
  expect(okParsed.ok).toBe(true);
  expect(okParsed.status).toBe("compatible");
  expect(okParsed.writesPerformed).toBe(false);
  expect(okParsed.artifacts.openApi?.baselinePath).toBe("HEAD:generated/openapi.json");
  expect(okParsed.artifacts.openApi?.diff.ok).toBe(true);
  expect(okParsed.artifacts.openApi?.diff.changes).toHaveLength(0);

  // 2. Breaking change against HEAD baseline fails with status "breaking" and exit code 1
  const emptyCurrentPath = join(rootDir, "breaking-current.json");
  await writeFile(emptyCurrentPath, JSON.stringify({
    openapi: "3.1.0",
    info: { title: "fixture", version: "1" },
    paths: {},
  }), "utf8");
  // Baseline with an existing GET /items route so emptyCurrentPath is a breaking path removal
  await writeFile(join(outDir, "openapi.json"), JSON.stringify({
    openapi: "3.1.0",
    info: { title: "fixture", version: "1" },
    paths: {
      "/items": {
        get: { responses: { "200": { description: "ok" } } },
      },
    },
  }), "utf8");
  await runGit(["add", "generated/openapi.json"]);
  await runGit(["commit", "-m", "baseline with /items"]);

  const cliBreak = Bun.spawn([
    process.execPath,
    "--no-env-file",
    join(import.meta.dir, "cli.ts"),
    "migration-assess",
    rootDir,
    "--out",
    outDir,
    "--openapi",
    "--baseline-ref",
    "HEAD",
    "--current-openapi",
    emptyCurrentPath,
    "--json",
  ], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
  const [breakStatus, breakStdout] = await Promise.all([
    cliBreak.exited,
    new Response(cliBreak.stdout).text(),
  ]);
  expect(breakStatus).toBe(1);
  const breakParsed = JSON.parse(breakStdout) as { status: string; findings: Array<{ code: string }> };
  expect(breakParsed.status).toBe("breaking");
  expect(breakParsed.findings.map((f) => f.code)).toContain("openapi-breaking-change");
});
