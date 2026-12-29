import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileProject } from "./compile";
import {
  DEPRECATION_REGISTRY,
  collectDeprecationDiagnostics,
  compareSemver,
  currentCompilerVersion,
  evaluateDeprecationLifecycle,
  findOverdueDeprecations,
  type DeprecationEntry,
} from "./deprecations";
import { GOOD_PROJECT_FILES } from "./fixtures/good-project";
import { writeFixtureProject } from "./fixtures/helpers";
import {
  migrateDeprecatedCompilerConfig,
  migrateElysiaHostTarget,
} from "./migrations";

describe("compiler deprecation registry and version-gated auto-retirement", () => {
  test("compares SemVer 2.0.0 versions including prereleases", () => {
    expect(compareSemver("0.92.2", "0.94.0")).toBe(-1);
    expect(compareSemver("0.94.0", "0.94.0")).toBe(0);
    expect(compareSemver("0.94.1", "0.94.0")).toBe(1);
    expect(compareSemver("1.0.0", "0.94.0")).toBe(1);
    expect(compareSemver("0.94.0-alpha.1", "0.94.0")).toBe(-1);
    expect(compareSemver("0.94.0-alpha.2", "0.94.0-alpha.10")).toBe(-1);
    expect(compareSemver("1.0.0-alpha-1", "1.0.0-alpha-2")).toBe(-1);
    expect(compareSemver("1.0.0-alpha-2", "1.0.0-alpha-1")).toBe(1);
    expect(compareSemver("v1.0.0-alpha-1+build.10", "1.0.0-alpha-1+build.99")).toBe(0);
    expect(() => compareSemver("not-a-version", "1.0.0")).toThrow("Invalid SemVer string: not-a-version");
  });

  test("escalates active-warning to error under strictDeprecations and auto-retires at removeIn", () => {
    const syntheticEntry: DeprecationEntry = {
      id: "synthetic-option",
      diagnosticCode: "deprecated-synthetic-option",
      errorCode: "SC9099",
      docsUrl: "/errors/SC9099",
      introducedIn: "0.105.0",
      removeIn: "2.0.0",
      migrationId: "remove-deprecated-compiler-config",
      summary: "Synthetic test deprecation.",
      remediation: "Use canonicalOption instead.",
    };

    const active = evaluateDeprecationLifecycle(syntheticEntry, { compilerVersion: "0.105.0" });
    expect(active.stage).toBe("active-warning");
    expect(active.severity).toBe("warn");

    const strictActive = evaluateDeprecationLifecycle(syntheticEntry, {
      compilerVersion: "0.105.0",
      strictDeprecations: true,
    });
    expect(strictActive.stage).toBe("active-warning");
    expect(strictActive.severity).toBe("error");

    const retired = evaluateDeprecationLifecycle(syntheticEntry, { compilerVersion: syntheticEntry.removeIn });
    expect(retired.stage).toBe("auto-retired");
    expect(retired.severity).toBe("error");
  });

  test("CI dead-code gate: SC9001-SC9009 are physically retired and registry has zero overdue entries", () => {
    expect(DEPRECATION_REGISTRY).toEqual([]);
    expect(findOverdueDeprecations(currentCompilerVersion())).toEqual([]);
    expect(collectDeprecationDiagnostics({ modules: [], externalTokens: [] })).toEqual([]);
  });

  test("physically retired single-schema HTTP route response fails closed with SC3026", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-retired-response-"));
    const outDir = join(rootDir, "generated");
    try {
      const legacyController = GOOD_PROJECT_FILES["src/features/case/case.controller.ts"]!.replace(
        "responses: { 200: AcceptResult },",
        "response: AcceptResult,",
      );
      await writeFixtureProject(rootDir, {
        ...GOOD_PROJECT_FILES,
        "src/features/case/case.controller.ts": legacyController,
      });

      const res = await compileProject({
        rootDir,
        outDir,
        strict: true,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
      });
      expect(res.diagnostics.some((d) => d.errorCode === "SC3026")).toBe(true);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  test("CLI bundle-edge rejects physically retired --legacy-allow-eval flag", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-retired-eval-flag-"));
    try {
      const entry = join(rootDir, "index.ts");
      const out = join(rootDir, "bundle.js");
      await writeFile(entry, "export default { fetch: () => new Response('ok') };\n", "utf8");

      const proc = Bun.spawn([
        process.execPath,
        join(import.meta.dir, "cli.ts"),
        "bundle-edge",
        entry,
        "--out",
        out,
        "--legacy-allow-eval",
      ], { stdout: "pipe", stderr: "pipe" });
      const [exitCode, , stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("--legacy-allow-eval");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  test("codemods remain available to migrate downstream configs and imports from retired patterns", async () => {
    const configSource = `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  root: "./src",
  hostTarget: "elysia",
  aotProfile: "balanced",
  openApi: {
    snapshots: true,
  },
  typeSafety: {
    noAnyInGenerated: false,
    scanProductionSource: true,
    exclude: ["src/legacy/**"],
  },
  permissions: {
    syntax: "dot",
  },
  databaseGovernance: {
    mode: "check",
    databaseUrlEnv: "DATABASE_URL",
    rpcBoundary: {
      registry: "rpc.json",
      legacy: "legacy.json",
    },
  },
  delivery: {
    version: 1,
    build: {
      legacyAllowRuntimeEval: true,
    },
  },
});
`;
    const step1 = await migrateDeprecatedCompilerConfig(configSource, "supacloud.config.ts");
    expect(step1.changed).toBe(true);
    expect(step1.content).not.toContain("noAnyInGenerated");
    expect(step1.content).not.toContain("scanProductionSource");
    expect(step1.content).toContain('aotProfile: "compatible"');
    expect(step1.content).not.toContain('"balanced"');
    expect(step1.content).toContain("snapshots: false");
    expect(step1.issues.map((item) => item.code)).toEqual([
      "deprecated-dot-permission-syntax-manual",
      "deprecated-database-url-env-manual",
      "deprecated-legacy-rpc-boundary-manual",
      "deprecated-delivery-legacy-allow-runtime-eval-manual",
    ]);

    const step2 = await migrateElysiaHostTarget(step1.content, "supacloud.config.ts");
    expect(step2.changed).toBe(true);
    expect(step2.content).not.toContain("hostTarget");
    expect(step2.content).not.toContain('"elysia"');

    const importSource = `import { createHost } from "@supacloud/elysia/bun-native";
export { createRouter } from '@supacloud/elysia/bun-native/router';
import type { DevToolsEvent } from "@supacloud/devtools-contract";
import { reportDefinition } from "@supacloud/approval/example";
export { createHost, reportDefinition };
export type { DevToolsEvent };
`;
    const importResult = await migrateElysiaHostTarget(importSource, "src/app.ts");
    expect(importResult.changed).toBe(true);
    expect(importResult.replacements).toBe(3);
    expect(importResult.content).toContain('from "@supacloud/host"');
    expect(importResult.content).toContain("from '@supacloud/host/router'");
    expect(importResult.content).toContain('from "@vibeunion/devtools-protocol"');
    expect(importResult.issues).toMatchObject([
      { code: "deprecated-approval-example-import", file: "src/app.ts" },
    ]);
  });
});
