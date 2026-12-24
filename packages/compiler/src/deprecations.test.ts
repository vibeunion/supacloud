import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileProject } from "./compile";
import {
  DEPRECATION_REGISTRY,
  compareSemver,
  currentCompilerVersion,
  evaluateDeprecationLifecycle,
  findOverdueDeprecations,
  getDeprecationEntry,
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
  });

  test("escalates active-warning to error under strictDeprecations and auto-retires at removeIn", () => {
    const entry = getDeprecationEntry("route-response-field");
    expect(entry).toBeDefined();
    if (!entry) return;

    const active = evaluateDeprecationLifecycle(entry, { compilerVersion: "0.92.2" });
    expect(active.stage).toBe("active-warning");
    expect(active.severity).toBe("warn");

    const strictActive = evaluateDeprecationLifecycle(entry, {
      compilerVersion: "0.92.2",
      strictDeprecations: true,
    });
    expect(strictActive.stage).toBe("active-warning");
    expect(strictActive.severity).toBe("error");

    const retired = evaluateDeprecationLifecycle(entry, { compilerVersion: entry.removeIn });
    expect(retired.stage).toBe("auto-retired");
    expect(retired.severity).toBe("error");
  });

  test("CI dead-code gate: no registered deprecation is overdue at the current compiler version", () => {
    expect(DEPRECATION_REGISTRY.map((item) => item.errorCode)).toEqual([
      "SC9001",
      "SC9002",
      "SC9003",
      "SC9004",
      "SC9005",
    ]);
    expect(findOverdueDeprecations(currentCompilerVersion())).toEqual([]);
    expect(findOverdueDeprecations("0.93.0")).toEqual([]);
    expect(findOverdueDeprecations("0.94.0")).toEqual([]);
    expect(findOverdueDeprecations("0.95.0")).toEqual([]);
    expect(findOverdueDeprecations("0.96.0")).toEqual([]);
    expect(findOverdueDeprecations("0.97.0")).toEqual([]);
    expect(findOverdueDeprecations("0.98.0").map((item) => item.errorCode)).toEqual([
      "SC9001",
      "SC9002",
      "SC9003",
      "SC9005",
    ]);
    expect(findOverdueDeprecations("0.99.0").map((item) => item.errorCode)).toEqual([
      "SC9001",
      "SC9002",
      "SC9003",
      "SC9004",
      "SC9005",
    ]);
  });

  test("emits SC9001 warning by default under strict:true and error under strictDeprecations:true", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-deprecation-"));
    const outDir = join(rootDir, "generated");
    try {
      await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);

      const defaultStrict = await compileProject({
        rootDir,
        outDir,
        strict: true,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
      });
      const warnDiags = defaultStrict.diagnostics.filter((d) => d.errorCode === "SC9001");
      expect(warnDiags).toHaveLength(1);
      expect(warnDiags[0]?.severity).toBe("warn");
      expect(warnDiags[0]?.code).toBe("deprecated-route-response");
      expect(defaultStrict.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);

      const strictDep = await compileProject({
        rootDir,
        outDir,
        strict: true,
        strictDeprecations: true,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
      });
      const errorDiags = strictDep.diagnostics.filter((d) => d.errorCode === "SC9001");
      expect(errorDiags).toHaveLength(1);
      expect(errorDiags[0]?.severity).toBe("error");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  test("emits SC9002, SC9003, SC9004 warnings for deprecated compiler options and escalates under strictDeprecations", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-deprecation-opts-"));
    const outDir = join(rootDir, "generated");
    try {
      await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);

      const result = await compileProject({
        rootDir,
        outDir,
        strict: true,
        hostTarget: "elysia",
        typeSafety: {
          noAnyInGenerated: false,
          scanProductionSource: false,
        },
        databaseGovernance: {
          mode: "off",
          databaseUrlEnv: "DATABASE_URL",
        },
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
      });
      expect(result.diagnostics.filter((d) => d.errorCode === "SC9002")).toMatchObject([{ severity: "warn" }]);
      expect(result.diagnostics.filter((d) => d.errorCode === "SC9003")).toMatchObject([{ severity: "warn" }]);
      expect(result.diagnostics.filter((d) => d.errorCode === "SC9004")).toMatchObject([{ severity: "warn" }]);

      const strictResult = await compileProject({
        rootDir,
        outDir,
        strict: true,
        strictDeprecations: true,
        hostTarget: "elysia",
        typeSafety: {
          noAnyInGenerated: false,
        },
        databaseGovernance: {
          mode: "off",
          databaseUrlEnv: "DATABASE_URL",
        },
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
      });
      expect(strictResult.diagnostics.filter((d) => d.errorCode === "SC9002")).toMatchObject([{ severity: "error" }]);
      expect(strictResult.diagnostics.filter((d) => d.errorCode === "SC9003")).toMatchObject([{ severity: "error" }]);
      expect(strictResult.diagnostics.filter((d) => d.errorCode === "SC9004")).toMatchObject([{ severity: "error" }]);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  test("CLI bundle-edge --legacy-allow-eval emits SC9005 warning and fails under --strict-deprecations", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-sc9005-"));
    try {
      const entry = join(rootDir, "index.ts");
      const out = join(rootDir, "bundle.js");
      await writeFile(entry, "export default { fetch: () => new Response('ok') };\n", "utf8");

      const warnRun = Bun.spawn([
        process.execPath,
        join(import.meta.dir, "cli.ts"),
        "bundle-edge",
        entry,
        "--out",
        out,
        "--legacy-allow-eval",
      ], { stdout: "pipe", stderr: "pipe" });
      const [warnExit, , warnStderr] = await Promise.all([
        warnRun.exited,
        new Response(warnRun.stdout).text(),
        new Response(warnRun.stderr).text(),
      ]);
      expect(warnExit).toBe(0);
      expect(warnStderr).toContain("SC9005");
      expect(warnStderr).toContain("deprecated-legacy-allow-eval");

      const strictRun = Bun.spawn([
        process.execPath,
        join(import.meta.dir, "cli.ts"),
        "bundle-edge",
        entry,
        "--out",
        out,
        "--legacy-allow-eval",
        "--strict-deprecations",
      ], { stdout: "pipe", stderr: "pipe" });
      const [strictExit, , strictStderr] = await Promise.all([
        strictRun.exited,
        new Response(strictRun.stdout).text(),
        new Response(strictRun.stderr).text(),
      ]);
      expect(strictExit).not.toBe(0);
      expect(strictStderr).toContain("SC9005");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  test("codemods remove deprecated typeSafety no-ops, flag databaseUrlEnv, and migrate hostTarget: elysia", async () => {
    const configSource = `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  root: "./src",
  hostTarget: "elysia",
  typeSafety: {
    noAnyInGenerated: false,
    scanProductionSource: true,
    exclude: ["src/legacy/**"],
  },
  databaseGovernance: {
    mode: "check",
    databaseUrlEnv: "DATABASE_URL",
  },
});
`;
    const step1 = await migrateDeprecatedCompilerConfig(configSource, "supacloud.config.ts");
    expect(step1.changed).toBe(true);
    expect(step1.replacements).toBe(2);
    expect(step1.content).not.toContain("noAnyInGenerated");
    expect(step1.content).not.toContain("scanProductionSource");
    expect(step1.content).toContain('exclude: ["src/legacy/**"]');
    expect(step1.issues).toMatchObject([{ code: "deprecated-database-url-env-manual", file: "supacloud.config.ts" }]);

    const step2 = await migrateElysiaHostTarget(step1.content, "supacloud.config.ts");
    expect(step2.changed).toBe(true);
    expect(step2.replacements).toBe(1);
    expect(step2.content).toContain('hostTarget: "bun-native"');
    expect(step2.content).not.toContain('"elysia"');
  });

  test("does not duplicate SC9001 when both response and responses are declared (SC3026 owns the conflict)", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-deprecation-conflict-"));
    const outDir = join(rootDir, "generated");
    try {
      const controller = GOOD_PROJECT_FILES["src/features/case/case.controller.ts"].replace(
        "response: AcceptResult,",
        "response: AcceptResult, responses: { 200: AcceptResult },",
      );
      await writeFixtureProject(rootDir, {
        ...GOOD_PROJECT_FILES,
        "src/features/case/case.controller.ts": controller,
      });

      const result = await compileProject({
        rootDir,
        outDir,
        strict: true,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
      });
      expect(result.diagnostics.some((d) => d.errorCode === "SC3026")).toBe(true);
      expect(result.diagnostics.some((d) => d.errorCode === "SC9001")).toBe(false);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});
