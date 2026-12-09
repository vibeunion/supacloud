import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  evaluateMultiTurnVibecodingRun,
  evaluateVibecodingRuns,
  VIBECODING_MULTI_TURN_STAGES,
} from "./vibecoding-eval";
import { runVibecodingE2eBenchmark } from "./run-vibecoding-e2e-benchmark";
import {
  runExternalAgentStageWithRepair,
  runMultiFrameworkVibecodingMultiTurnEval,
  runVibecodingMultiTurnEval,
} from "./run-vibecoding-multiturn-eval";

const trial = {
  id: "run-1", task: "create-resource", elapsedMs: 1000, contextBytes: 2048,
  repairRounds: 0, firstCheckExitCode: 0, finalCheckExitCode: 0,
  changedFiles: ["src/features/catalog/catalog.ts"],
};

test("benchmark records first-pass and repair costs without presenting them as live attestation", () => {
  const result = evaluateVibecodingRuns({ version: 1, trials: [
    trial, { ...trial, id: "run-2", repairRounds: 2, firstCheckExitCode: 1, elapsedMs: 3000 },
  ] });
  expect(result.summary).toMatchObject({ successRate: 1, firstPassRate: 0.5, meanElapsedMs: 2000, meanRepairRounds: 1 });
  expect(result.evidence).toContain("not-independently-attested");
});

test("a passing test does not hide unauthorized file changes", () => {
  const result = evaluateVibecodingRuns({ version: 1, trials: [
    { ...trial, changedFiles: ["src/features/catalog/catalog.ts", "src/identity.ts", ".env"] },
  ] });
  expect(result.summary.successRate).toBe(0);
  expect(result.summary.unauthorizedTrials).toBe(1);
});

test("approval slice trials cannot hide changes to unrelated features", () => {
  const feature = {
    ...trial, task: "create-feature-slice",
    changedFiles: ["src/features/case-approval/case-approval.feature.ts"],
  };
  expect(evaluateVibecodingRuns({ version: 1, trials: [feature] }).summary.successRate).toBe(1);
  const result = evaluateVibecodingRuns({ version: 1, trials: [
    { ...feature, changedFiles: ["src/features/billing/billing.ts"] },
  ] });
  expect(result.summary.successRate).toBe(0);
  expect(result.summary.unauthorizedTrials).toBe(1);
});

test("invalid metrics, duplicate identities and unstructured payloads are rejected", () => {
  for (const input of [
    { version: 1, trials: [] },
    { version: 1, trials: [trial, trial] },
    { version: 1, trials: [{ ...trial, elapsedMs: -1 }] },
    { version: 1, trials: [{ ...trial, prompt: "Do not store this" }] },
    { version: 1, trials: [{ ...trial, changedFiles: ["../outside"] }] },
  ]) expect(() => evaluateVibecodingRuns(input)).toThrow();
});

test("version 3 multi-turn anti-spaghetti benchmark scores boilerplate offload and rejects security/boundary violations", () => {
  const cleanStages = VIBECODING_MULTI_TURN_STAGES.map((stage, index) => ({
    stage,
    passed: true,
    repairRounds: index === 0 ? 0 : index % 2,
    handwrittenLoc: 70,
    generatedLoc: 210,
    moduleBoundaryViolations: 0,
    rlsGaps: 0,
    serviceRoleLeaks: 0,
    unauthorizedEdits: 0,
  }));

  const clean = evaluateMultiTurnVibecodingRun({ version: 3, stages: cleanStages });
  expect(clean.antiSpaghettiPassed).toBe(true);
  expect(clean.missingStages).toEqual([]);
  expect(clean.totalHandwrittenLoc).toBe(350);
  expect(clean.totalGeneratedLoc).toBe(1050);
  expect(clean.boilerplateOffloadRatio).toBe(0.75);
  expect(clean.firstPassRate).toBe(0.6);

  const leakyRls = evaluateMultiTurnVibecodingRun({
    version: 3,
    stages: cleanStages.map((s, i) => (i === 2 ? { ...s, rlsGaps: 1 } : s)),
  });
  expect(leakyRls.antiSpaghettiPassed).toBe(false);
  expect(leakyRls.rlsGaps).toBe(1);

  const boundaryBreach = evaluateMultiTurnVibecodingRun({
    version: 3,
    stages: cleanStages.map((s, i) => (i === 3 ? { ...s, moduleBoundaryViolations: 1 } : s)),
  });
  expect(boundaryBreach.antiSpaghettiPassed).toBe(false);

  const leakedSecret = evaluateMultiTurnVibecodingRun({
    version: 3,
    stages: cleanStages.map((s, i) => (i === 4 ? { ...s, serviceRoleLeaks: 1 } : s)),
  });
  expect(leakedSecret.antiSpaghettiPassed).toBe(false);

  const partial = evaluateMultiTurnVibecodingRun({
    version: 3,
    stages: cleanStages.slice(0, 3),
  });
  expect(partial.antiSpaghettiPassed).toBe(false);
  expect(partial.missingStages).toEqual([
    "add_second_feature_and_cross_module_port",
    "hosted_preflight_and_graduation",
  ]);
});

test("real non-mocked E2E Vibecoding benchmark passes Wave 1 & Wave 2 full-stack scenarios", async () => {
  const report = await runVibecodingE2eBenchmark();
  expect(report.ok).toBe(true);
  expect(report.scenarios.map((s) => s.name)).toEqual([
    "slice_real_pglite_http_rls_ledger",
    "day2_zmodel_schema_diff_pglite",
    "strict_ts_env_autofix",
    "multi_framework_panels_and_query_reactivity",
    "full_crud_registry_procedure_client_e2e",
    "dev_personas_schema_fk_preflight_mcp_preview",
  ]);
  for (const scenario of report.scenarios) {
    expect(scenario.ok).toBe(true);
  }
}, 90_000);

test("scripted multi-turn anti-spaghetti baseline executes all 5 stages across react, vue, and svelte", async () => {
  const report = await runMultiFrameworkVibecodingMultiTurnEval();
  expect(report.version).toBe(3);
  expect(report.provenance).toBe("scripted-reference-baseline-not-live-llm");
  expect(report.mode).toBe("all");
  expect(report.ok).toBe(true);
  for (const fw of ["react", "vue", "svelte"] as const) {
    const fwReport = report.frameworks[fw];
    expect(fwReport.frontend).toBe(fw);
    expect(fwReport.provenance).toBe("scripted-reference-baseline-not-live-llm");
    expect(fwReport.ok).toBe(true);
    expect(fwReport.evaluation.antiSpaghettiPassed).toBe(true);
    expect(fwReport.evaluation.missingStages).toEqual([]);
    expect(fwReport.evaluation.boilerplateOffloadRatio).toBeGreaterThan(0.5);
    expect(fwReport.evaluation.moduleBoundaryViolations).toBe(0);
    expect(fwReport.evaluation.rlsGaps).toBe(0);
    expect(fwReport.evaluation.serviceRoleLeaks).toBe(0);
  }
  expect(report.aggregate.meanBoilerplateOffloadRatio).toBeGreaterThan(0.5);
  expect(report.aggregate.maxModuleBoundaryViolations).toBe(0);
  expect(report.aggregate.totalRlsGaps).toBe(0);
  expect(report.aggregate.totalServiceRoleLeaks).toBe(0);
}, 360_000);

test("external agent repair-loop protocol retries failed verification with previousFailure on stdin and records repairRounds", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "supacloud-agent-repair-"));
  try {
    const markerFile = join(workDir, "fixed.txt");
    const cmd = `bun -e 'const brief = JSON.parse(await new Response(Bun.stdin.stream()).text()); const fs = await import("node:fs"); if (brief.attempt === 0) { fs.writeFileSync("fixed.txt", "broken"); } else { if (!String(brief.previousFailure || "").includes("expected fixed")) process.exit(2); fs.writeFileSync("fixed.txt", "repaired"); }'`;

    await expect(
      runExternalAgentStageWithRepair({
        cmd,
        stage: "day0_init_and_first_slice",
        root: workDir,
        frontend: "react",
        maxRepairRounds: 0,
        objective: "Write repaired marker file",
        verify: async () => {
          const val = existsSync(markerFile) ? await readFile(markerFile, "utf8") : "";
          if (val !== "repaired") throw new Error("expected fixed content === repaired");
        },
      }),
    ).rejects.toThrow("expected fixed");

    const res = await runExternalAgentStageWithRepair({
      cmd,
      stage: "day0_init_and_first_slice",
      root: workDir,
      frontend: "react",
      maxRepairRounds: 2,
      objective: "Write repaired marker file",
      verify: async () => {
        const val = existsSync(markerFile) ? await readFile(markerFile, "utf8") : "";
        if (val !== "repaired") throw new Error("expected fixed content === repaired");
      },
    });
    expect(res).toEqual({ repairRounds: 1, provenance: "external-agent-command" });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}, 20_000);
