import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";
import {
  classifyDiagnosticFriction,
  evaluateExtendedMultiTurnRun,
  evaluateMultiTurnVibecodingRun,
  evaluateVibecodingRuns,
  EXTENDED_MULTI_TURN_STAGES,
  VIBECODING_MULTI_TURN_STAGES,
} from "./vibecoding-eval";
import {
  formatExtendedMultiTurnMarkdownReport,
  runExtendedVibecodingEval,
} from "./run-vibecoding-extended-eval";
import { runVibecodingE2eBenchmark } from "./run-vibecoding-e2e-benchmark";
import {
  compareMultiTurnReports,
  formatMultiTurnMarkdownReport,
  runExternalAgentStageWithRepair,
  runMultiFrameworkVibecodingMultiTurnEval,
  type MultiFrameworkMultiTurnReport,
  type MultiTurnBaselineReport,
} from "./run-vibecoding-multiturn-eval";
import { buildStageAgentPrompt, resolveAdapterCommand } from "./vibecoding-agent-driver";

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

test("compareMultiTurnReports detects clean equivalence and security/offload regressions", () => {
  const makeReport = (overrides?: Partial<MultiTurnBaselineReport> & { rlsGaps?: number; offloadDelta?: number }): MultiTurnBaselineReport => {
    const cleanStages = VIBECODING_MULTI_TURN_STAGES.map((stage) => ({
      stage,
      passed: true,
      repairRounds: 0,
      handwrittenLoc: overrides?.offloadDelta ? 300 : 50,
      generatedLoc: 250,
      moduleBoundaryViolations: 0,
      rlsGaps: stage === "add_rls_tenant_isolation" ? (overrides?.rlsGaps ?? 0) : 0,
      serviceRoleLeaks: 0,
      unauthorizedEdits: 0,
    }));
    const evaluation = evaluateMultiTurnVibecodingRun({ version: 3, stages: cleanStages });
    return {
      version: 3,
      provenance: "scripted-reference-baseline-not-live-llm",
      frontend: "react",
      ok: evaluation.antiSpaghettiPassed,
      elapsedMs: 1200,
      evaluation,
      notes: [],
      ...overrides,
    };
  };

  const baseSingle = makeReport();
  const identical = compareMultiTurnReports(baseSingle, baseSingle);
  expect(identical.regressed).toBe(false);
  expect(identical.regressions).toEqual([]);

  const regressedSingle = makeReport({ rlsGaps: 1, offloadDelta: 250 });
  const diffSingle = compareMultiTurnReports(baseSingle, regressedSingle);
  expect(diffSingle.regressed).toBe(true);
  expect(diffSingle.metrics.rlsGapsDelta).toBe(1);
  expect(diffSingle.regressions.some((r) => r.includes("RLS gaps"))).toBe(true);
  expect(diffSingle.regressions.some((r) => r.includes("Boilerplate offload ratio dropped"))).toBe(true);

  const makeMulti = (single: MultiTurnBaselineReport): MultiFrameworkMultiTurnReport => ({
    version: 3,
    provenance: "scripted-reference-baseline-not-live-llm",
    mode: "all",
    ok: single.ok,
    elapsedMs: single.elapsedMs,
    frameworks: { react: single, vue: single, svelte: single },
    aggregate: {
      meanBoilerplateOffloadRatio: single.evaluation.boilerplateOffloadRatio,
      maxModuleBoundaryViolations: single.evaluation.moduleBoundaryViolations,
      totalRlsGaps: single.evaluation.rlsGaps * 3,
      totalServiceRoleLeaks: single.evaluation.serviceRoleLeaks * 3,
    },
    notes: [],
  });

  const multiClean = compareMultiTurnReports(makeMulti(baseSingle), makeMulti(baseSingle));
  expect(multiClean.regressed).toBe(false);
  const multiRegressed = compareMultiTurnReports(makeMulti(baseSingle), makeMulti(regressedSingle));
  expect(multiRegressed.regressed).toBe(true);
});

test("vibecoding-agent-driver builds prompt, resolves adapters, and supports --dry-run-prompt", () => {
  const prompt = buildStageAgentPrompt({
    stage: "day0_init_and_first_slice",
    objective: "Initialize react app and generate Order slice",
    root: "/tmp/demo-app",
    frontend: "react",
    round: 1,
    lastError: "SC4020 missing transaction capability",
  });
  expect(prompt).toContain("day0_init_and_first_slice");
  expect(prompt).toContain("app_generate_slice");
  expect(prompt).toContain("Prove empirically");
  expect(prompt).toContain("Fix Root Cause First");
  expect(prompt).toContain("SC4020 missing transaction capability");

  expect(resolveAdapterCommand("claude", prompt).bin).toBe("claude");
  expect(resolveAdapterCommand("codex", prompt).bin).toBe("codex");
  expect(resolveAdapterCommand("gemini", prompt).bin).toBe("gemini");
  expect(resolveAdapterCommand("agy", prompt).bin).toBe("agy");
  expect(resolveAdapterCommand("omp", prompt)).toEqual({
    bin: "omp",
    args: ["-p", "--no-session", prompt],
  });
  expect(resolveAdapterCommand("custom", prompt, "my-agent --run").args).toEqual(["-lc", "my-agent --run"]);

  const dryProc = Bun.spawnSync(
    [process.execPath, "run", "scripts/vibecoding-agent-driver.ts", "--adapter", "codex", "--dry-run-prompt"],
    {
      env: {
        ...process.env,
        SUPACLOUD_EVAL_STAGE: "day2_zmodel_schema_evolution",
        SUPACLOUD_EVAL_OBJECTIVE: "Evolve Order model",
        SUPACLOUD_EVAL_ROOT: "/tmp/eval-root",
        SUPACLOUD_EVAL_FRONTEND: "svelte",
        SUPACLOUD_EVAL_ROUND: "2",
        SUPACLOUD_EVAL_LAST_ERROR: "migration drift detected",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(dryProc.exitCode).toBe(0);
  const parsed = JSON.parse(dryProc.stdout.toString()) as {
    adapter: string;
    command: { bin: string; args: string[] };
    prompt: string;
    context: { stage: string; frontend: string; round: number; lastError: string };
  };
  expect(parsed.adapter).toBe("codex");
  expect(parsed.command.bin).toBe("codex");
  expect(parsed.context).toMatchObject({
    stage: "day2_zmodel_schema_evolution",
    frontend: "svelte",
    round: 2,
    lastError: "migration drift detected",
  });
  expect(parsed.prompt).toContain("migration drift detected");
});

test("formatMultiTurnMarkdownReport renders single/multi-framework scorecards and regression summaries", () => {
  const stages = VIBECODING_MULTI_TURN_STAGES.map((stage) => ({
    stage,
    passed: true,
    repairRounds: 0,
    handwrittenLoc: 60,
    generatedLoc: 240,
    moduleBoundaryViolations: 0,
    rlsGaps: 0,
    serviceRoleLeaks: 0,
    unauthorizedEdits: 0,
  }));
  const evaluation = evaluateMultiTurnVibecodingRun({ version: 3, stages });
  const single: MultiTurnBaselineReport = {
    version: 3,
    provenance: "scripted-reference-baseline-not-live-llm",
    frontend: "react",
    ok: true,
    elapsedMs: 1000,
    evaluation,
    notes: ["Reference baseline"],
  };

  const singleMd = formatMultiTurnMarkdownReport(single);
  expect(singleMd).toContain("# SupaCloud Vibecoding Multi-Turn Scorecard");
  expect(singleMd).toContain("Boilerplate Offload Ratio | 0.8000");
  expect(singleMd).toContain("`day0_init_and_first_slice`");

  const regressedSingle: MultiTurnBaselineReport = {
    ...single,
    ok: false,
    evaluation: {
      ...evaluation,
      firstPassRate: 0.4,
      rlsGaps: 1,
    },
  };
  const multi: MultiFrameworkMultiTurnReport = {
    version: 3,
    provenance: "scripted-reference-baseline-not-live-llm",
    mode: "all",
    ok: false,
    elapsedMs: 2500,
    frameworks: {
      react: single,
      vue: { ...single, frontend: "vue" },
      svelte: { ...regressedSingle, frontend: "svelte" },
    },
    aggregate: {
      meanBoilerplateOffloadRatio: 0.8,
      maxModuleBoundaryViolations: 0,
      totalRlsGaps: 1,
      totalServiceRoleLeaks: 0,
    },
    notes: ["Multi-framework comparison test"],
  };
  const baselineMulti: MultiFrameworkMultiTurnReport = {
    ...multi,
    ok: true,
    frameworks: {
      react: single,
      vue: { ...single, frontend: "vue" },
      svelte: { ...single, frontend: "svelte" },
    },
    aggregate: { ...multi.aggregate, totalRlsGaps: 0 },
  };
  const cmp = compareMultiTurnReports(baselineMulti, multi);
  const multiMd = formatMultiTurnMarkdownReport(multi, cmp);
  expect(multiMd).toContain("## Framework Breakdown");
  expect(multiMd).toContain("`svelte`");
  expect(multiMd).toContain("## Regression Comparison");
  expect(multiMd).toContain("- **Regressed**: YES");
  expect(multiMd).toContain("RLS gaps increased by 1");
});

test("runExternalAgentStageWithRepair drives vibecoding-agent-driver --adapter custom across bounded repair", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "supacloud-driver-e2e-"));
  try {
    const customWorkerPath = join(workDir, "mock-agent.mjs");
    await writeFile(
      customWorkerPath,
      [
        "import { writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "const prompt = process.env.SUPACLOUD_AGENT_PROMPT || '';",
        "const root = process.env.SUPACLOUD_EVAL_ROOT || process.cwd();",
        "if (prompt.includes('Previous Attempt Failure')) {",
        "  writeFileSync(join(root, 'repaired.txt'), prompt, 'utf8');",
        "} else {",
        "  writeFileSync(join(root, 'initial.txt'), prompt, 'utf8');",
        "}",
      ].join("\n"),
      "utf8",
    );

    const driverPath = resolve(import.meta.dir, "vibecoding-agent-driver.ts");
    const cmd = `${JSON.stringify(process.execPath)} run ${JSON.stringify(driverPath)} --adapter custom --cmd ${JSON.stringify(`${process.execPath} ${customWorkerPath}`)}`;

    const res = await runExternalAgentStageWithRepair({
      cmd,
      stage: "day0_init_and_first_slice",
      root: workDir,
      frontend: "svelte",
      maxRepairRounds: 2,
      objective: "Repair missing artifact on feedback",
      verify: async () => {
        if (!existsSync(join(workDir, "repaired.txt"))) {
          throw new Error("missing repaired.txt after attempt");
        }
      },
    });

    expect(res.provenance).toBe("external-agent-command");
    expect(res.repairRounds).toBe(1);
    const repairedPrompt = await readFile(join(workDir, "repaired.txt"), "utf8");
    expect(repairedPrompt).toContain("Target Frontend Framework: svelte");
    expect(repairedPrompt).toContain("missing repaired.txt after attempt");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("classifyDiagnosticFriction and evaluateExtendedMultiTurnRun track 12 stages and bare baseline comparison", () => {
  expect(classifyDiagnosticFriction("SC4204")).toBe("good");
  expect(classifyDiagnosticFriction("SC4230")).toBe("good");
  expect(classifyDiagnosticFriction("SC4101")).toBe("bad");
  expect(classifyDiagnosticFriction("UNKNOWN_INFO")).toBe("neutral");

  const stages = EXTENDED_MULTI_TURN_STAGES.map((stage, idx) => ({
    stage,
    passed: true,
    repairRounds: idx === 0 ? 1 : 0,
    handwrittenLoc: 20,
    generatedLoc: 80,
    durationMs: 12,
    diagnosticCodes: idx === 1 ? ["SC4204", "SC4101", "MISC"] : ["SC4222"],
  }));

  const evalResult = evaluateExtendedMultiTurnRun({
    version: 4,
    stages,
    bareBaseline: {
      totalHandwrittenLoc: 300,
      moduleBoundaryViolations: 3,
      rlsGaps: 2,
      serviceRoleLeaks: 1,
      unauthorizedEdits: 0,
      ratchetViolations: 1,
      hygieneViolations: 2,
    },
  });

  expect(evalResult.version).toBe(4);
  expect(evalResult.antiSpaghettiPassed).toBe(true);
  expect(evalResult.missingStages).toEqual([]);
  expect(evalResult.goodFrictionTotal).toBe(12);
  expect(evalResult.badFrictionTotal).toBe(1);
  expect(evalResult.neutralFrictionTotal).toBe(1);
  expect(evalResult.goodFrictionRatio).toBeCloseTo(12 / 13, 5);
  expect(evalResult.bareBaselineComparison).toMatchObject({
    supacloudViolationsBlocked: 9,
    bareViolationsPresent: 9,
    netGovernanceAdvantage: 9,
  });

  const failedRatchet = evaluateExtendedMultiTurnRun({
    version: 4,
    stages,
    ratchetViolations: 1,
  });
  expect(failedRatchet.antiSpaghettiPassed).toBe(false);
});

test("vibecoding-agent-driver builds 12-stage guidance for extended governance stages", () => {
  const s11Prompt = buildStageAgentPrompt({
    stage: "stage11_default_aspects_and_skip",
    objective: "Configure defaultAspects",
    root: "/tmp/demo",
    frontend: "react",
    round: 0,
  });
  expect(s11Prompt).toContain("@supacloud/app/aspects");
  expect(s11Prompt).toContain("app explain --aspects");

  const s12Prompt = buildStageAgentPrompt({
    stage: "stage12_hosted_preflight_and_ratchet",
    objective: "Run preflight and ratchet",
    root: "/tmp/demo",
    frontend: "react",
    round: 0,
  });
  expect(s12Prompt).toContain("SC4207");
  expect(s12Prompt).toContain("SC4230");
});

test("runExtendedVibecodingEval passes all 12 stages and renders markdown report", async () => {
  const report = await runExtendedVibecodingEval({ compareBare: true });
  expect(report.version).toBe(4);
  expect(report.provenance).toBe("scripted-reference-baseline-not-live-llm");
  expect(report.bareBaselineSource).toBe("measured-local-bare-project");
  expect(report.ok).toBe(true);
  expect(report.evaluation.missingStages).toEqual([]);
  expect(report.evaluation.stages).toHaveLength(12);
  expect(report.evaluation.antiSpaghettiPassed).toBe(true);
  expect(report.evaluation.badFrictionTotal).toBe(0);
  expect(report.evaluation.goodFrictionTotal).toBeGreaterThanOrEqual(3);
  const s12 = report.evaluation.stages.find((s) => s.stage === "stage12_hosted_preflight_and_ratchet");
  expect(s12?.diagnosticCodes).toEqual(expect.arrayContaining(["SC4207", "SC4208", "SC4209", "SC4214", "SC4215", "SC4230", "SC4233"]));
  expect(report.evaluation.bareBaselineComparison).not.toBeNull();
  expect(report.evaluation.bareBaselineComparison!.bareViolationsPresent).toBeGreaterThan(0);
  expect(report.evaluation.bareBaselineComparison!.supacloudViolationsBlocked).toBe(
    report.evaluation.bareBaselineComparison!.bareViolationsPresent,
  );

  const md = formatExtendedMultiTurnMarkdownReport(report);
  expect(md).toContain("SupaCloud Extended 12-Stage Vibecoding Eval Report");
  expect(md).toContain("stage12_hosted_preflight_and_ratchet");
}, 120_000);

test("vibecoding-eval-ledger tracks multi-model JSONL runs, enforces provenance matching, and detects regressions", async () => {
  const {
    appendEvalLedgerEntry,
    compareEvalAgainstBaseline,
    createEvalLedgerEntry,
    findLatestBaselineEntry,
    formatEvalLedgerMarkdown,
    readEvalLedger,
  } = await import("./vibecoding-eval-ledger");
  const dir = await mkdtemp(join(tmpdir(), "supacloud-eval-ledger-"));
  try {
    const ledgerPath = join(dir, "eval.jsonl");
    const baseEval = evaluateExtendedMultiTurnRun({
      version: 4,
      stages: EXTENDED_MULTI_TURN_STAGES.map((stage) => ({
        stage,
        passed: true,
        repairRounds: 0,
        handwrittenLoc: 15,
        generatedLoc: 3000,
        durationMs: 10,
        provenance: "external-agent-command",
        moduleBoundaryViolations: 0,
        rlsGaps: 0,
        serviceRoleLeaks: 0,
        unauthorizedEdits: 0,
        diagnosticCodes: [],
      })),
    });
    const baselineEntry = createEvalLedgerEntry(
      {
        version: 4,
        provenance: "external-agent-command",
        bareBaselineSource: "measured-local-bare-project",
        frontend: "react",
        ok: true,
        elapsedMs: 1000,
        evaluation: baseEval,
        notes: [],
      },
      { modelLabel: "claude-opus-eval", gitCommit: "abc1234", timestamp: "2026-12-09T10:00:00.000Z" },
    );
    await appendEvalLedgerEntry(ledgerPath, baselineEntry);
    const readBack = await readEvalLedger(ledgerPath);
    expect(readBack).toHaveLength(1);
    expect(findLatestBaselineEntry(readBack, "external-agent-command")?.modelLabel).toBe("claude-opus-eval");
    expect(findLatestBaselineEntry(readBack, "scripted-reference-baseline-not-live-llm")).toBeUndefined();

    const cleanCheck = compareEvalAgainstBaseline(baselineEntry, { ...baselineEntry, modelLabel: "gpt-codex-eval" });
    expect(cleanCheck.regressed).toBe(false);
    expect(cleanCheck.provenanceMismatch).toBe(false);

    const regressedCandidate = {
      ...baselineEntry,
      modelLabel: "weak-model",
      totalViolations: 2,
      badFrictionTotal: 1,
      firstPassRate: 0.75,
    };
    const regCheck = compareEvalAgainstBaseline(baselineEntry, regressedCandidate);
    expect(regCheck.regressed).toBe(true);
    expect(regCheck.reasons.length).toBeGreaterThanOrEqual(3);

    const mismatchCheck = compareEvalAgainstBaseline(baselineEntry, {
      ...baselineEntry,
      provenance: "scripted-reference-baseline-not-live-llm",
    });
    expect(mismatchCheck.provenanceMismatch).toBe(true);
    expect(mismatchCheck.regressed).toBe(true);

    const md = formatEvalLedgerMarkdown([...readBack, regressedCandidate], regCheck);
    expect(md).toContain("Live External LLM Runs");
    expect(md).toContain("claude-opus-eval");
    expect(md).toContain("Regressed: `true`");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
