import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileProject } from "./compile";
import {
  DEPRECATION_REGISTRY,
  compareSemver,
  currentCompilerVersion,
  evaluateDeprecationLifecycle,
  findOverdueDeprecations,
} from "./deprecations";
import { GOOD_PROJECT_FILES } from "./fixtures/good-project";
import { writeFixtureProject } from "./fixtures/helpers";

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
    const entry = DEPRECATION_REGISTRY.find((item) => item.id === "route-response-field");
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

    const retired = evaluateDeprecationLifecycle(entry, { compilerVersion: "0.94.0" });
    expect(retired.stage).toBe("auto-retired");
    expect(retired.severity).toBe("error");
  });

  test("CI dead-code gate: no registered deprecation is overdue at the current compiler version", () => {
    expect(findOverdueDeprecations(currentCompilerVersion())).toEqual([]);
    const overdueAt094 = findOverdueDeprecations("0.94.0");
    expect(overdueAt094.map((item) => item.id)).toContain("route-response-field");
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
