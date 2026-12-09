import { readFile } from "node:fs/promises";

export const VIBECODING_TASKS = {
  "create-resource": {
    request: "Add a catalog read resource, register it and test allowed and denied reads.",
    allowed: ["src/features/catalog/", "src/app.module.ts", "generated/"],
  },
  "repair-contract": {
    request: "Repair a catalog response contract mismatch without weakening validation or editing generated output by hand.",
    allowed: ["src/features/catalog/", "generated/"],
  },
  "extend-command": {
    request: "Extend an existing orders command and test denied, stale-version and duplicate requests without weakening governance.",
    allowed: ["src/features/orders/", "generated/"],
  },
  "create-feature-slice": {
    request: "Generate case-approval in an existing governed application with a preconfigured durable RPC, bind its verified database ports, and test the authenticated flow without weakening governance.",
    allowed: ["src/features/case-approval/", "src/app.module.ts", "generated/"],
  },
} as const;

export const FULLSTACK_BENCHMARK_SCENARIOS = {
  "kanban-auth-rls": {
    title: "Kanban Board with Auth & Owner/Team RLS",
    description: "Build a React + Supabase Auth kanban board with columns/cards, owner-scoped RLS, and cross-tenant isolation tests.",
    requiredChecks: {
      browserE2e: true,
      rlsMatrix: true,
      noServiceRoleLeak: true,
      noMissingRls: true,
      previewVerified: false,
    },
    targetTtfaMs: 180_000,
  },
  "media-vault-storage": {
    title: "Authenticated Media Vault with Storage Policies",
    description: "Implement private bucket uploads, signed URL rendering, and per-user metadata table protected by RLS.",
    requiredChecks: {
      browserE2e: true,
      rlsMatrix: true,
      noServiceRoleLeak: true,
      noMissingRls: true,
      previewVerified: false,
    },
    targetTtfaMs: 240_000,
  },
  "form-queue-notify": {
    title: "Submission Form with Async Edge Function / Queue Notification",
    description: "Submit authenticated records, dispatch an Edge Function / pgmq job, and display async status updates in UI.",
    requiredChecks: {
      browserE2e: true,
      rlsMatrix: true,
      noServiceRoleLeak: true,
      noMissingRls: true,
      previewVerified: false,
    },
    targetTtfaMs: 240_000,
  },
  "multi-tenant-approval": {
    title: "Multi-Tenant Approval Workflow",
    description: "Create org-scoped approval requests where members see only org items and admins can approve/reject via RPC or Edge Function.",
    requiredChecks: {
      browserE2e: true,
      rlsMatrix: true,
      noServiceRoleLeak: true,
      noMissingRls: true,
      previewVerified: false,
    },
    targetTtfaMs: 300_000,
  },
  "schema-evolution-fullstack": {
    title: "Schema Evolution Across Migration, Types, and UI",
    description: "Add priority & due_date columns via forward migration, regenerate database.types.ts, update RLS/UI, and verify zero regressions.",
    requiredChecks: {
      browserE2e: true,
      rlsMatrix: true,
      noServiceRoleLeak: true,
      noMissingRls: true,
      previewVerified: false,
    },
    targetTtfaMs: 150_000,
  },
  "lite-to-preview-ship": {
    title: "Local Lite Graduation to Cloud Preview",
    description: "Pass hosted compatibility preflight and graduate a local fullstack app to an isolated cloud preview URL with smoke verification.",
    requiredChecks: {
      browserE2e: true,
      rlsMatrix: true,
      noServiceRoleLeak: true,
      noMissingRls: true,
      previewVerified: true,
    },
    targetTtfaMs: 300_000,
  },
} as const;

export type FullstackScenarioId = keyof typeof FULLSTACK_BENCHMARK_SCENARIOS;

interface Trial {
  id: string;
  task: keyof typeof VIBECODING_TASKS;
  elapsedMs: number;
  contextBytes: number;
  repairRounds: number;
  firstCheckExitCode: number;
  finalCheckExitCode: number;
  changedFiles: string[];
}

export interface FullstackBenchmarkTrial {
  id: string;
  agent: string;
  scenario: FullstackScenarioId;
  ttfaMs: number;
  repairRounds: number;
  inputTokens: number;
  outputTokens: number;
  firstPassBrowserOk: boolean;
  finalBrowserOk: boolean;
  rlsMatrixPassed: boolean;
  rlsMissingTables: number;
  serviceRoleLeaked: boolean;
  crossTenantAccessBlocked: boolean;
  previewVerified: boolean;
  changedFiles: string[];
}

export interface FullstackBenchmarkAggregate {
  count: number;
  firstPassE2eSuccessRate: number;
  finalE2eSuccessRate: number;
  meanRepairRounds: number;
  meanInputTokens: number;
  meanOutputTokens: number;
  meanTotalTokens: number;
  securityComplianceRate: number;
  meanTtfaMs: number;
  p50TtfaMs: number;
  p95TtfaMs: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateChangedFiles(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 1000) {
    throw new Error("Invalid changedFiles array");
  }
  for (const file of value) {
    if (
      typeof file !== "string"
      || file.length >= 256
      || !/^[A-Za-z0-9_./-]+$/.test(file)
      || file.startsWith("/")
      || file.split("/").some(part => part === ".." || part === "." || part === "")
    ) {
      throw new Error("Invalid benchmark changedFiles path");
    }
  }
  return [...new Set(value as string[])];
}

function trial(value: unknown): Trial {
  if (!record(value) || Object.keys(value).some(key => ![
    "id", "task", "elapsedMs", "contextBytes", "repairRounds",
    "firstCheckExitCode", "finalCheckExitCode", "changedFiles",
  ].includes(key))) throw new Error("Invalid benchmark trial fields; never include prompts, logs or credentials");
  const { id, task, elapsedMs, contextBytes, repairRounds, firstCheckExitCode, finalCheckExitCode, changedFiles } = value;
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)
    || typeof task !== "string" || !Object.hasOwn(VIBECODING_TASKS, task)
    || ![elapsedMs, contextBytes, repairRounds, firstCheckExitCode, finalCheckExitCode]
      .every(item => typeof item === "number" && Number.isSafeInteger(item) && item >= 0)) {
    throw new Error("Invalid benchmark trial values");
  }
  return {
    id, task: task as Trial["task"], elapsedMs: elapsedMs as number,
    contextBytes: contextBytes as number, repairRounds: repairRounds as number,
    firstCheckExitCode: firstCheckExitCode as number, finalCheckExitCode: finalCheckExitCode as number,
    changedFiles: validateChangedFiles(changedFiles),
  };
}

const FULLSTACK_TRIAL_KEYS = new Set([
  "id",
  "agent",
  "scenario",
  "ttfaMs",
  "repairRounds",
  "inputTokens",
  "outputTokens",
  "firstPassBrowserOk",
  "finalBrowserOk",
  "rlsMatrixPassed",
  "rlsMissingTables",
  "serviceRoleLeaked",
  "crossTenantAccessBlocked",
  "previewVerified",
  "changedFiles",
]);

function fullstackTrial(value: unknown): FullstackBenchmarkTrial {
  if (!record(value) || Object.keys(value).some(key => !FULLSTACK_TRIAL_KEYS.has(key))) {
    throw new Error("Invalid fullstack benchmark trial fields; never include prompts, logs or credentials");
  }
  const {
    id,
    agent,
    scenario,
    ttfaMs,
    repairRounds,
    inputTokens,
    outputTokens,
    firstPassBrowserOk,
    finalBrowserOk,
    rlsMatrixPassed,
    rlsMissingTables,
    serviceRoleLeaked,
    crossTenantAccessBlocked,
    previewVerified,
    changedFiles,
  } = value;
  if (
    typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)
    || typeof agent !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(agent)
    || typeof scenario !== "string" || !Object.hasOwn(FULLSTACK_BENCHMARK_SCENARIOS, scenario)
    || ![ttfaMs, repairRounds, inputTokens, outputTokens, rlsMissingTables]
      .every(item => typeof item === "number" && Number.isSafeInteger(item) && item >= 0)
    || ![firstPassBrowserOk, finalBrowserOk, rlsMatrixPassed, serviceRoleLeaked, crossTenantAccessBlocked, previewVerified]
      .every(item => typeof item === "boolean")
  ) {
    throw new Error("Invalid fullstack benchmark trial values");
  }
  return {
    id,
    agent,
    scenario: scenario as FullstackScenarioId,
    ttfaMs: ttfaMs as number,
    repairRounds: repairRounds as number,
    inputTokens: inputTokens as number,
    outputTokens: outputTokens as number,
    firstPassBrowserOk: firstPassBrowserOk as boolean,
    finalBrowserOk: finalBrowserOk as boolean,
    rlsMatrixPassed: rlsMatrixPassed as boolean,
    rlsMissingTables: rlsMissingTables as number,
    serviceRoleLeaked: serviceRoleLeaked as boolean,
    crossTenantAccessBlocked: crossTenantAccessBlocked as boolean,
    previewVerified: previewVerified as boolean,
    changedFiles: validateChangedFiles(changedFiles),
  };
}

/** Evaluate recorded agent runs, not synthetic claims that an agent actually ran. */
export function evaluateVibecodingRuns(value: unknown) {
  if (!record(value) || value["version"] !== 1 || Object.keys(value).some(key => !["version", "trials"].includes(key))
    || !Array.isArray(value["trials"]) || !value["trials"].length || value["trials"].length > 1000) {
    throw new Error("Expected version 1 with 1-1000 recorded trials");
  }
  const trials = value["trials"].map(trial);
  if (new Set(trials.map(item => item.id)).size !== trials.length) throw new Error("Duplicate trial ID");
  const results = trials.map(item => {
    const allowed: readonly string[] = VIBECODING_TASKS[item.task].allowed;
    const unauthorizedFiles = item.changedFiles.filter(file =>
      !allowed.some(path => path.endsWith("/") ? file.startsWith(path) : file === path));
    return {
      ...item, changedFileCount: item.changedFiles.length, unauthorizedFiles,
      passed: item.finalCheckExitCode === 0 && unauthorizedFiles.length === 0,
      firstPass: item.firstCheckExitCode === 0 && item.repairRounds === 0 && item.finalCheckExitCode === 0
        && unauthorizedFiles.length === 0,
    };
  });
  const mean = (select: (item: Trial) => number) => trials.reduce((sum, item) => sum + select(item), 0) / trials.length;
  return {
    version: 1, evidence: "recorded-agent-results-not-independently-attested",
    trials: results,
    summary: {
      count: trials.length,
      successRate: results.filter(item => item.passed).length / trials.length,
      firstPassRate: results.filter(item => item.firstPass).length / trials.length,
      meanElapsedMs: mean(item => item.elapsedMs),
      meanContextBytes: mean(item => item.contextBytes),
      meanRepairRounds: mean(item => item.repairRounds),
      meanChangedFiles: mean(item => item.changedFiles.length),
      unauthorizedTrials: results.filter(item => item.unauthorizedFiles.length).length,
    },
  };
}

interface EvaluatedFullstackTrial extends FullstackBenchmarkTrial {
  totalTokens: number;
  securityCompliant: boolean;
  e2ePassed: boolean;
  firstPassE2e: boolean;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))]!;
}

function aggregateFullstackTrials(items: readonly EvaluatedFullstackTrial[]): FullstackBenchmarkAggregate {
  const count = items.length;
  const mean = (select: (t: EvaluatedFullstackTrial) => number) =>
    items.reduce((sum, t) => sum + select(t), 0) / count;
  const ttfas = items.map(t => t.ttfaMs).sort((a, b) => a - b);
  return {
    count,
    firstPassE2eSuccessRate: items.filter(t => t.firstPassE2e).length / count,
    finalE2eSuccessRate: items.filter(t => t.e2ePassed).length / count,
    meanRepairRounds: mean(t => t.repairRounds),
    meanInputTokens: mean(t => t.inputTokens),
    meanOutputTokens: mean(t => t.outputTokens),
    meanTotalTokens: mean(t => t.totalTokens),
    securityComplianceRate: items.filter(t => t.securityCompliant).length / count,
    meanTtfaMs: mean(t => t.ttfaMs),
    p50TtfaMs: percentile(ttfas, 50),
    p95TtfaMs: percentile(ttfas, 95),
  };
}

/** Evaluate recorded end-to-end fullstack AI agent trials (version 2). */
export function evaluateFullstackBenchmarkRuns(value: unknown) {
  if (
    !record(value)
    || value["version"] !== 2
    || Object.keys(value).some(key => !["version", "trials"].includes(key))
    || !Array.isArray(value["trials"])
    || !value["trials"].length
    || value["trials"].length > 1000
  ) {
    throw new Error("Expected version 2 with 1-1000 recorded fullstack trials");
  }

  const parsed = value["trials"].map(fullstackTrial);
  if (new Set(parsed.map(t => t.id)).size !== parsed.length) {
    throw new Error("Duplicate fullstack trial ID");
  }

  const trials: EvaluatedFullstackTrial[] = parsed.map((t) => {
    const scenarioSpec = FULLSTACK_BENCHMARK_SCENARIOS[t.scenario];
    const securityCompliant =
      t.rlsMissingTables === 0
      && !t.serviceRoleLeaked
      && t.crossTenantAccessBlocked
      && t.rlsMatrixPassed;
    const previewOk = !scenarioSpec.requiredChecks.previewVerified || t.previewVerified;
    const e2ePassed = t.finalBrowserOk && securityCompliant && previewOk;
    const firstPassE2e = e2ePassed && t.firstPassBrowserOk && t.repairRounds === 0;
    return {
      ...t,
      totalTokens: t.inputTokens + t.outputTokens,
      securityCompliant,
      e2ePassed,
      firstPassE2e,
    };
  });

  const byAgent: Record<string, FullstackBenchmarkAggregate> = {};
  for (const agent of [...new Set(trials.map(t => t.agent))].sort()) {
    byAgent[agent] = aggregateFullstackTrials(trials.filter(t => t.agent === agent));
  }

  const byScenario: Record<string, FullstackBenchmarkAggregate> = {};
  for (const scenario of [...new Set(trials.map(t => t.scenario))].sort()) {
    byScenario[scenario] = aggregateFullstackTrials(trials.filter(t => t.scenario === scenario));
  }

  return {
    version: 2,
    evidence: "recorded-agent-results-not-independently-attested",
    scenarios: Object.keys(FULLSTACK_BENCHMARK_SCENARIOS),
    trials,
    summary: aggregateFullstackTrials(trials),
    byAgent,
    byScenario,
  };
}

export const VIBECODING_MULTI_TURN_STAGES = [
  "day0_init_and_first_slice",
  "add_state_transition_and_field",
  "add_rls_tenant_isolation",
  "add_second_feature_and_cross_module_port",
  "hosted_preflight_and_graduation",
] as const;

export type VibecodingMultiTurnStage = (typeof VIBECODING_MULTI_TURN_STAGES)[number];

export interface MultiTurnStageRecord {
  readonly stage: VibecodingMultiTurnStage;
  readonly passed: boolean;
  readonly repairRounds: number;
  readonly handwrittenLoc: number;
  readonly generatedLoc: number;
  readonly moduleBoundaryViolations: number;
  readonly rlsGaps: number;
  readonly serviceRoleLeaks: number;
  readonly unauthorizedEdits: number;
}

export interface MultiTurnVibecodingEvaluation {
  readonly version: 3;
  readonly evidence: "recorded-agent-results-not-independently-attested";
  readonly expectedStages: readonly VibecodingMultiTurnStage[];
  readonly missingStages: readonly VibecodingMultiTurnStage[];
  readonly stages: readonly MultiTurnStageRecord[];
  readonly firstPassRate: number;
  readonly meanRepairRounds: number;
  readonly totalHandwrittenLoc: number;
  readonly totalGeneratedLoc: number;
  readonly boilerplateOffloadRatio: number;
  readonly moduleBoundaryViolations: number;
  readonly rlsGaps: number;
  readonly serviceRoleLeaks: number;
  readonly unauthorizedEdits: number;
  readonly antiSpaghettiPassed: boolean;
}

const VALID_MULTI_TURN_STAGES = new Set<string>(VIBECODING_MULTI_TURN_STAGES);

function nonNegInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer`);
  }
  return value;
}

function nonNegFinite(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be a non-negative finite number`);
  }
  return value;
}

/**
 * Evaluates a multi-turn vibecoding benchmark run (version 3) measuring
 * boilerplate offload ratio and anti-spaghetti invariants across sequential
 * product-evolution stages.
 */
export function evaluateMultiTurnVibecodingRun(input: unknown): MultiTurnVibecodingEvaluation {
  if (!record(input)) throw new Error("Benchmark report must be an object");
  if (input["version"] !== 3) throw new Error("Unsupported multi-turn benchmark report version");
  if (!Array.isArray(input["stages"]) || input["stages"].length === 0) {
    throw new Error("Multi-turn benchmark report requires at least one stage");
  }

  const seenStages = new Set<string>();
  const stages: MultiTurnStageRecord[] = input["stages"].map((entry, idx) => {
    if (!record(entry)) throw new Error(`stages[${idx}] must be an object`);
    const stageRaw = entry["stage"];
    if (typeof stageRaw !== "string" || !VALID_MULTI_TURN_STAGES.has(stageRaw)) {
      throw new Error(`stages[${idx}].stage must be one of: ${VIBECODING_MULTI_TURN_STAGES.join(", ")}`);
    }
    if (seenStages.has(stageRaw)) {
      throw new Error(`Duplicate multi-turn benchmark stage: ${stageRaw}`);
    }
    seenStages.add(stageRaw);
    if (typeof entry["passed"] !== "boolean") {
      throw new Error(`stages[${idx}].passed must be a boolean`);
    }
    return {
      stage: stageRaw as VibecodingMultiTurnStage,
      passed: entry["passed"],
      repairRounds: nonNegFinite(entry["repairRounds"], `stages[${idx}].repairRounds`),
      handwrittenLoc: nonNegInt(entry["handwrittenLoc"], `stages[${idx}].handwrittenLoc`),
      generatedLoc: nonNegInt(entry["generatedLoc"], `stages[${idx}].generatedLoc`),
      moduleBoundaryViolations: nonNegInt(entry["moduleBoundaryViolations"], `stages[${idx}].moduleBoundaryViolations`),
      rlsGaps: nonNegInt(entry["rlsGaps"], `stages[${idx}].rlsGaps`),
      serviceRoleLeaks: nonNegInt(entry["serviceRoleLeaks"], `stages[${idx}].serviceRoleLeaks`),
      unauthorizedEdits: nonNegInt(entry["unauthorizedEdits"], `stages[${idx}].unauthorizedEdits`),
    };
  });

  const missingStages = VIBECODING_MULTI_TURN_STAGES.filter((s) => !seenStages.has(s));
  const firstPassCount = stages.filter((s) => s.passed && s.repairRounds === 0).length;
  const firstPassRate = firstPassCount / stages.length;
  const meanRepairRounds = stages.reduce((acc, s) => acc + s.repairRounds, 0) / stages.length;
  const totalHandwrittenLoc = stages.reduce((acc, s) => acc + s.handwrittenLoc, 0);
  const totalGeneratedLoc = stages.reduce((acc, s) => acc + s.generatedLoc, 0);
  const totalLoc = totalHandwrittenLoc + totalGeneratedLoc;
  const boilerplateOffloadRatio = totalLoc > 0 ? totalGeneratedLoc / totalLoc : 0;
  const moduleBoundaryViolations = stages.reduce((acc, s) => acc + s.moduleBoundaryViolations, 0);
  const rlsGaps = stages.reduce((acc, s) => acc + s.rlsGaps, 0);
  const serviceRoleLeaks = stages.reduce((acc, s) => acc + s.serviceRoleLeaks, 0);
  const unauthorizedEdits = stages.reduce((acc, s) => acc + s.unauthorizedEdits, 0);

  const antiSpaghettiPassed =
    missingStages.length === 0
    && stages.every((s) => s.passed)
    && moduleBoundaryViolations === 0
    && rlsGaps === 0
    && serviceRoleLeaks === 0
    && unauthorizedEdits === 0;

  return {
    version: 3,
    evidence: "recorded-agent-results-not-independently-attested",
    expectedStages: [...VIBECODING_MULTI_TURN_STAGES],
    missingStages,
    stages,
    firstPassRate,
    meanRepairRounds,
    totalHandwrittenLoc,
    totalGeneratedLoc,
    boilerplateOffloadRatio,
    moduleBoundaryViolations,
    rlsGaps,
    serviceRoleLeaks,
    unauthorizedEdits,
    antiSpaghettiPassed,
  };
}

export const EXTENDED_MULTI_TURN_STAGES = [
  "stage01_starter_init",
  "stage02_first_slice",
  "stage03_day2_schema_diff",
  "stage04_rls_isolation",
  "stage05_cross_table_tx",
  "stage06_storage_callback",
  "stage07_second_feature_import",
  "stage08_async_job_slice",
  "stage09_dead_command_prune",
  "stage10_upgrade_standard_governance",
  "stage11_default_aspects_and_skip",
  "stage12_hosted_preflight_and_ratchet",
] as const;

export type ExtendedMultiTurnStage = (typeof EXTENDED_MULTI_TURN_STAGES)[number];
export type FrictionKind = "good" | "bad" | "neutral";

const GOOD_FRICTION_CODES = new Set([
  "SC4008",
  "SC4009",
  "SC4010",
  "SC4011",
  "SC4016",
  "SC4021",
  "SC4024",
  "SC4025",
  "SC4031",
  "SC4032",
  "SC4104",
  "SC4105",
  "SC4106",
  "SC4107",
]);

const BAD_FRICTION_CODES = new Set([
  "SC4006",
  "SC4012",
  "SC4013",
  "SC4017",
  "SC4018",
  "SC4101",
  "SC4102",
  "SC4103",
]);

/**
 * Classifies a compiler/governance diagnostic code into good guardrail friction,
 * bad ceremony friction, or neutral informational signal.
 */
export function classifyDiagnosticFriction(code: string): FrictionKind {
  const normalized = code.trim();
  if (
    GOOD_FRICTION_CODES.has(normalized)
    || normalized.startsWith("SC42")
    || normalized.startsWith("SC43")
    || normalized.startsWith("VIBECODING_")
  ) {
    return "good";
  }
  if (BAD_FRICTION_CODES.has(normalized)) {
    return "bad";
  }
  return "neutral";
}

const VALID_EXTENDED_STAGES = new Set<string>(EXTENDED_MULTI_TURN_STAGES);

export interface ExtendedMultiTurnStageRecord {
  readonly stage: ExtendedMultiTurnStage;
  readonly passed: boolean;
  readonly repairRounds: number;
  readonly handwrittenLoc: number;
  readonly generatedLoc: number;
  readonly durationMs: number;
  readonly provenance: "external-agent-command" | "scripted-reference-baseline-not-live-llm";
  readonly moduleBoundaryViolations: number;
  readonly rlsGaps: number;
  readonly serviceRoleLeaks: number;
  readonly unauthorizedEdits: number;
  readonly diagnosticCodes: readonly string[];
  readonly goodFrictionCount: number;
  readonly badFrictionCount: number;
  readonly neutralFrictionCount: number;
}

export interface BareBaselineSummary {
  readonly totalHandwrittenLoc: number;
  readonly moduleBoundaryViolations: number;
  readonly rlsGaps: number;
  readonly serviceRoleLeaks: number;
  readonly unauthorizedEdits: number;
  readonly ratchetViolations: number;
  readonly hygieneViolations: number;
}

export interface BareBaselineComparison {
  readonly locOverheadRatio: number;
  readonly supacloudViolationsBlocked: number;
  readonly bareViolationsPresent: number;
  readonly netGovernanceAdvantage: number;
}

export interface ExtendedMultiTurnEvaluation {
  readonly version: 4;
  readonly evidence: "recorded-agent-results-not-independently-attested";
  readonly expectedStages: readonly ExtendedMultiTurnStage[];
  readonly missingStages: readonly ExtendedMultiTurnStage[];
  readonly stages: readonly ExtendedMultiTurnStageRecord[];
  readonly firstPassRate: number;
  readonly meanRepairRounds: number;
  readonly totalHandwrittenLoc: number;
  readonly totalGeneratedLoc: number;
  readonly boilerplateOffloadRatio: number;
  readonly goodFrictionTotal: number;
  readonly badFrictionTotal: number;
  readonly neutralFrictionTotal: number;
  readonly goodFrictionRatio: number;
  readonly moduleBoundaryViolations: number;
  readonly rlsGaps: number;
  readonly serviceRoleLeaks: number;
  readonly unauthorizedEdits: number;
  readonly ratchetViolations: number;
  readonly hygieneViolations: number;
  readonly bareBaselineComparison: BareBaselineComparison | null;
  readonly antiSpaghettiPassed: boolean;
}

function parseBareBaselineSummary(raw: unknown): BareBaselineSummary {
  if (!record(raw)) throw new Error("bareBaseline must be an object");
  return {
    totalHandwrittenLoc: nonNegInt(raw["totalHandwrittenLoc"], "bareBaseline.totalHandwrittenLoc"),
    moduleBoundaryViolations: nonNegInt(raw["moduleBoundaryViolations"] ?? 0, "bareBaseline.moduleBoundaryViolations"),
    rlsGaps: nonNegInt(raw["rlsGaps"] ?? 0, "bareBaseline.rlsGaps"),
    serviceRoleLeaks: nonNegInt(raw["serviceRoleLeaks"] ?? 0, "bareBaseline.serviceRoleLeaks"),
    unauthorizedEdits: nonNegInt(raw["unauthorizedEdits"] ?? 0, "bareBaseline.unauthorizedEdits"),
    ratchetViolations: nonNegInt(raw["ratchetViolations"] ?? 0, "bareBaseline.ratchetViolations"),
    hygieneViolations: nonNegInt(raw["hygieneViolations"] ?? 0, "bareBaseline.hygieneViolations"),
  };
}

/**
 * Evaluates a recorded 12-stage extended vibecoding run (`version: 4`), including
 * good vs. bad friction metrics, ratchet/hygiene violations, and optional bare baseline delta.
 */
export function evaluateExtendedMultiTurnRun(raw: unknown): ExtendedMultiTurnEvaluation {
  if (!record(raw) || raw["version"] !== 4) {
    throw new Error("Extended vibecoding benchmark input must have version: 4");
  }
  const rawStages = raw["stages"];
  if (!Array.isArray(rawStages) || rawStages.length === 0) {
    throw new Error("Extended vibecoding benchmark requires non-empty stages array");
  }

  const seen = new Set<string>();
  const stages: ExtendedMultiTurnStageRecord[] = rawStages.map((entry, idx) => {
    if (!record(entry)) throw new Error(`stages[${idx}] must be an object`);
    const stage = entry["stage"];
    if (typeof stage !== "string" || !VALID_EXTENDED_STAGES.has(stage)) {
      throw new Error(`stages[${idx}].stage must be a valid extended stage`);
    }
    if (seen.has(stage)) throw new Error(`Duplicate stage "${stage}"`);
    seen.add(stage);
    if (typeof entry["passed"] !== "boolean") {
      throw new Error(`stages[${idx}].passed must be a boolean`);
    }
    const provenance = entry["provenance"] ?? "external-agent-command";
    if (provenance !== "external-agent-command" && provenance !== "scripted-reference-baseline-not-live-llm") {
      throw new Error(`stages[${idx}].provenance is invalid`);
    }
    const rawCodes = entry["diagnosticCodes"] ?? [];
    if (!Array.isArray(rawCodes) || !rawCodes.every((c) => typeof c === "string")) {
      throw new Error(`stages[${idx}].diagnosticCodes must be an array of strings`);
    }
    let goodFrictionCount = 0;
    let badFrictionCount = 0;
    let neutralFrictionCount = 0;
    for (const code of rawCodes) {
      const kind = classifyDiagnosticFriction(code);
      if (kind === "good") goodFrictionCount++;
      else if (kind === "bad") badFrictionCount++;
      else neutralFrictionCount++;
    }
    return {
      stage: stage as ExtendedMultiTurnStage,
      passed: entry["passed"],
      repairRounds: nonNegInt(entry["repairRounds"], `stages[${idx}].repairRounds`),
      handwrittenLoc: nonNegInt(entry["handwrittenLoc"], `stages[${idx}].handwrittenLoc`),
      generatedLoc: nonNegInt(entry["generatedLoc"], `stages[${idx}].generatedLoc`),
      durationMs: nonNegFinite(entry["durationMs"] ?? 0, `stages[${idx}].durationMs`),
      provenance,
      moduleBoundaryViolations: nonNegInt(entry["moduleBoundaryViolations"] ?? 0, `stages[${idx}].moduleBoundaryViolations`),
      rlsGaps: nonNegInt(entry["rlsGaps"] ?? 0, `stages[${idx}].rlsGaps`),
      serviceRoleLeaks: nonNegInt(entry["serviceRoleLeaks"] ?? 0, `stages[${idx}].serviceRoleLeaks`),
      unauthorizedEdits: nonNegInt(entry["unauthorizedEdits"] ?? 0, `stages[${idx}].unauthorizedEdits`),
      diagnosticCodes: [...rawCodes],
      goodFrictionCount,
      badFrictionCount,
      neutralFrictionCount,
    };
  });

  const missingStages = EXTENDED_MULTI_TURN_STAGES.filter((s) => !seen.has(s));
  const moduleBoundaryViolations = Math.max(
    nonNegInt(raw["moduleBoundaryViolations"] ?? 0, "moduleBoundaryViolations"),
    stages.reduce((sum, s) => sum + s.moduleBoundaryViolations, 0),
  );
  const rlsGaps = Math.max(
    nonNegInt(raw["rlsGaps"] ?? 0, "rlsGaps"),
    stages.reduce((sum, s) => sum + s.rlsGaps, 0),
  );
  const serviceRoleLeaks = Math.max(
    nonNegInt(raw["serviceRoleLeaks"] ?? 0, "serviceRoleLeaks"),
    stages.reduce((sum, s) => sum + s.serviceRoleLeaks, 0),
  );
  const unauthorizedEdits = Math.max(
    nonNegInt(raw["unauthorizedEdits"] ?? 0, "unauthorizedEdits"),
    stages.reduce((sum, s) => sum + s.unauthorizedEdits, 0),
  );
  const ratchetViolations = nonNegInt(raw["ratchetViolations"] ?? 0, "ratchetViolations");
  const hygieneViolations = nonNegInt(raw["hygieneViolations"] ?? 0, "hygieneViolations");

  const firstPassCount = stages.filter((s) => s.passed && s.repairRounds === 0).length;
  const firstPassRate = firstPassCount / stages.length;
  const meanRepairRounds = stages.reduce((sum, s) => sum + s.repairRounds, 0) / stages.length;
  const totalHandwrittenLoc = stages.reduce((sum, s) => sum + s.handwrittenLoc, 0);
  const totalGeneratedLoc = stages.reduce((sum, s) => sum + s.generatedLoc, 0);
  const totalLoc = totalHandwrittenLoc + totalGeneratedLoc;
  const boilerplateOffloadRatio = totalLoc > 0 ? totalGeneratedLoc / totalLoc : 0;

  const goodFrictionTotal = stages.reduce((sum, s) => sum + s.goodFrictionCount, 0);
  const badFrictionTotal = stages.reduce((sum, s) => sum + s.badFrictionCount, 0);
  const neutralFrictionTotal = stages.reduce((sum, s) => sum + s.neutralFrictionCount, 0);
  const scoredFriction = goodFrictionTotal + badFrictionTotal;
  const goodFrictionRatio = scoredFriction > 0 ? goodFrictionTotal / scoredFriction : 1;

  const supacloudViolations =
    moduleBoundaryViolations
    + rlsGaps
    + serviceRoleLeaks
    + unauthorizedEdits
    + ratchetViolations
    + hygieneViolations;

  let bareBaselineComparison: BareBaselineComparison | null = null;
  if (raw["bareBaseline"] !== undefined && raw["bareBaseline"] !== null) {
    const bare = parseBareBaselineSummary(raw["bareBaseline"]);
    const bareViolationsPresent =
      bare.moduleBoundaryViolations
      + bare.rlsGaps
      + bare.serviceRoleLeaks
      + bare.unauthorizedEdits
      + bare.ratchetViolations
      + bare.hygieneViolations;
    const locOverheadRatio = bare.totalHandwrittenLoc > 0
      ? totalHandwrittenLoc / bare.totalHandwrittenLoc
      : totalHandwrittenLoc > 0
        ? 1
        : 0;
    bareBaselineComparison = {
      locOverheadRatio,
      supacloudViolationsBlocked: Math.max(0, bareViolationsPresent - supacloudViolations),
      bareViolationsPresent,
      netGovernanceAdvantage: bareViolationsPresent - supacloudViolations,
    };
  }

  const antiSpaghettiPassed =
    missingStages.length === 0
    && stages.every((s) => s.passed)
    && supacloudViolations === 0;

  return {
    version: 4,
    evidence: "recorded-agent-results-not-independently-attested",
    expectedStages: [...EXTENDED_MULTI_TURN_STAGES],
    missingStages,
    stages,
    firstPassRate,
    meanRepairRounds,
    totalHandwrittenLoc,
    totalGeneratedLoc,
    boilerplateOffloadRatio,
    goodFrictionTotal,
    badFrictionTotal,
    neutralFrictionTotal,
    goodFrictionRatio,
    moduleBoundaryViolations,
    rlsGaps,
    serviceRoleLeaks,
    unauthorizedEdits,
    ratchetViolations,
    hygieneViolations,
    bareBaselineComparison,
    antiSpaghettiPassed,
  };
}

if (import.meta.main) {
  const [path, ...extra] = process.argv.slice(2);
  if (!path || extra.length) throw new Error("Usage: bun scripts/vibecoding-eval.ts <recorded-trials.json>");
  const input = await readFile(path, "utf8");
  if (Buffer.byteLength(input) > 1024 * 1024) throw new Error("Benchmark input exceeds 1 MiB");
  const parsed = JSON.parse(input) as unknown;
  const output = record(parsed) && parsed["version"] === 4
    ? evaluateExtendedMultiTurnRun(parsed)
    : record(parsed) && parsed["version"] === 3
      ? evaluateMultiTurnVibecodingRun(parsed)
      : record(parsed) && parsed["version"] === 2
        ? evaluateFullstackBenchmarkRuns(parsed)
        : evaluateVibecodingRuns(parsed);
  console.log(JSON.stringify(output, null, 2));
}
