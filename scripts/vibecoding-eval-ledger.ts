import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ExtendedMultiTurnEvaluation } from "./vibecoding-eval";

/**
 * Plain serialized shape of an extended eval run. Lives in the ledger module
 * (rather than the heavy eval driver) so the workspace tooling typecheck does
 * not pull the lite runtime and cli internals into its graph.
 */
export interface ExtendedMultiTurnReport {
  readonly version: 4;
  readonly provenance: "scripted-reference-baseline-not-live-llm" | "external-agent-command";
  readonly bareBaselineSource?: "measured-local-bare-project";
  readonly frontend: "react" | "vue" | "svelte";
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly evaluation: ExtendedMultiTurnEvaluation;
  readonly notes: readonly string[];
}

export interface ExtendedEvalLedgerEntry {
  readonly schemaVersion: 1;
  readonly timestamp: string;
  readonly modelLabel: string;
  readonly gitCommit?: string;
  readonly provenance: ExtendedMultiTurnReport["provenance"];
  readonly bareBaselineSource?: ExtendedMultiTurnReport["bareBaselineSource"];
  readonly frontend: ExtendedMultiTurnReport["frontend"];
  readonly ok: boolean;
  readonly antiSpaghettiPassed: boolean;
  readonly firstPassRate: number;
  readonly meanRepairRounds: number;
  readonly handwrittenLoc: number;
  readonly generatedLoc: number;
  readonly boilerplateOffloadRatio: number;
  readonly goodFrictionTotal: number;
  readonly badFrictionTotal: number;
  readonly goodFrictionRatio: number;
  readonly totalViolations: number;
  readonly bareViolationsBlocked?: number;
  readonly bareViolationsPresent?: number;
  readonly locOverheadRatio?: number;
}

export interface EvalLedgerRegressionReport {
  readonly regressed: boolean;
  readonly provenanceMismatch: boolean;
  readonly reasons: readonly string[];
  readonly deltas: {
    readonly firstPassRateDelta: number;
    readonly meanRepairRoundsDelta: number;
    readonly boilerplateOffloadDelta: number;
    readonly badFrictionDelta: number;
    readonly totalViolationDelta: number;
  };
}

function sumViolations(entry: ExtendedEvalLedgerEntry): number {
  return entry.totalViolations;
}

export function createEvalLedgerEntry(
  report: ExtendedMultiTurnReport,
  meta?: {
    readonly modelLabel?: string;
    readonly gitCommit?: string;
    readonly timestamp?: string;
  },
): ExtendedEvalLedgerEntry {
  const e = report.evaluation;
  const totalViolations =
    e.moduleBoundaryViolations
    + e.rlsGaps
    + e.serviceRoleLeaks
    + e.unauthorizedEdits
    + e.ratchetViolations
    + e.hygieneViolations;
  const fallbackLabel = report.provenance === "scripted-reference-baseline-not-live-llm"
    ? "scripted-baseline"
    : "external-agent";

  return {
    schemaVersion: 1,
    timestamp: meta?.timestamp ?? new Date().toISOString(),
    modelLabel: meta?.modelLabel?.trim() || fallbackLabel,
    ...(meta?.gitCommit?.trim() ? { gitCommit: meta.gitCommit.trim() } : {}),
    provenance: report.provenance,
    ...(report.bareBaselineSource ? { bareBaselineSource: report.bareBaselineSource } : {}),
    frontend: report.frontend,
    ok: report.ok,
    antiSpaghettiPassed: e.antiSpaghettiPassed,
    firstPassRate: e.firstPassRate,
    meanRepairRounds: e.meanRepairRounds,
    handwrittenLoc: e.totalHandwrittenLoc,
    generatedLoc: e.totalGeneratedLoc,
    boilerplateOffloadRatio: e.boilerplateOffloadRatio,
    goodFrictionTotal: e.goodFrictionTotal,
    badFrictionTotal: e.badFrictionTotal,
    goodFrictionRatio: e.goodFrictionRatio,
    totalViolations,
    ...(e.bareBaselineComparison
      ? {
          bareViolationsBlocked: e.bareBaselineComparison.supacloudViolationsBlocked,
          bareViolationsPresent: e.bareBaselineComparison.bareViolationsPresent,
          locOverheadRatio: e.bareBaselineComparison.locOverheadRatio,
        }
      : {}),
  };
}

export async function appendEvalLedgerEntry(
  ledgerPath: string,
  entry: ExtendedEvalLedgerEntry,
): Promise<void> {
  await mkdir(dirname(ledgerPath), { recursive: true });
  await writeFile(ledgerPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", flag: "a" });
}

export async function readEvalLedger(ledgerPath: string): Promise<ExtendedEvalLedgerEntry[]> {
  if (!existsSync(ledgerPath)) return [];
  const raw = await readFile(ledgerPath, "utf8");
  const entries: ExtendedEvalLedgerEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    entries.push(JSON.parse(trimmed) as ExtendedEvalLedgerEntry);
  }
  return entries;
}

/**
 * Returns the latest passing ledger entry sharing the exact same provenance so
 * scripted reference runs are never mixed with live external-agent benchmarks.
 */
export function findLatestBaselineEntry(
  entries: readonly ExtendedEvalLedgerEntry[],
  provenance: ExtendedMultiTurnReport["provenance"],
): ExtendedEvalLedgerEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry && entry.provenance === provenance && entry.ok && entry.antiSpaghettiPassed) {
      return entry;
    }
  }
  return undefined;
}

export function compareEvalAgainstBaseline(
  baseline: ExtendedEvalLedgerEntry,
  candidate: ExtendedEvalLedgerEntry,
): EvalLedgerRegressionReport {
  const provenanceMismatch = baseline.provenance !== candidate.provenance;
  const firstPassRateDelta = candidate.firstPassRate - baseline.firstPassRate;
  const meanRepairRoundsDelta = candidate.meanRepairRounds - baseline.meanRepairRounds;
  const boilerplateOffloadDelta = candidate.boilerplateOffloadRatio - baseline.boilerplateOffloadRatio;
  const badFrictionDelta = candidate.badFrictionTotal - baseline.badFrictionTotal;
  const totalViolationDelta = sumViolations(candidate) - sumViolations(baseline);

  const reasons: string[] = [];
  if (provenanceMismatch) {
    reasons.push(
      `Provenance mismatch: baseline "${baseline.provenance}" cannot be equated with candidate "${candidate.provenance}".`,
    );
  }
  if (!candidate.ok || !candidate.antiSpaghettiPassed) {
    reasons.push("Candidate failed antiSpaghettiPassed.");
  }
  if (totalViolationDelta > 0) {
    reasons.push(`Anti-spaghetti violations increased by +${totalViolationDelta}.`);
  }
  if (firstPassRateDelta < -0.05) {
    reasons.push(`First-pass rate regressed by ${(firstPassRateDelta * 100).toFixed(1)}%.`);
  }
  if (badFrictionDelta > 0) {
    reasons.push(`Bad friction increased by +${badFrictionDelta}.`);
  }
  if (boilerplateOffloadDelta < -0.02) {
    reasons.push(`Boilerplate offload ratio dropped by ${(boilerplateOffloadDelta * 100).toFixed(2)}%.`);
  }

  return {
    regressed: reasons.length > 0,
    provenanceMismatch,
    reasons,
    deltas: {
      firstPassRateDelta,
      meanRepairRoundsDelta,
      boilerplateOffloadDelta,
      badFrictionDelta,
      totalViolationDelta,
    },
  };
}

function renderLedgerTable(entries: readonly ExtendedEvalLedgerEntry[]): string[] {
  const lines = [
    "| Timestamp | Model | Frontend | Passed | First-Pass | Mean Repairs | Offload | Good/Bad Friction | Violations |",
    "| --- | --- | --- | :---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const item of entries) {
    lines.push(
      `| \`${item.timestamp.slice(0, 19)}\` | \`${item.modelLabel}\` | \`${item.frontend}\` | ${item.ok ? "yes" : "no"} | ${(item.firstPassRate * 100).toFixed(1)}% | ${item.meanRepairRounds.toFixed(2)} | ${(item.boilerplateOffloadRatio * 100).toFixed(1)}% | ${item.goodFrictionTotal}/${item.badFrictionTotal} | ${item.totalViolations} |`,
    );
  }
  return lines;
}

export function formatEvalLedgerMarkdown(
  entries: readonly ExtendedEvalLedgerEntry[],
  comparison?: EvalLedgerRegressionReport,
): string {
  const liveEntries = entries.filter((e) => e.provenance === "external-agent-command");
  const scriptedEntries = entries.filter((e) => e.provenance === "scripted-reference-baseline-not-live-llm");
  const lines: string[] = [
    "# SupaCloud Vibecoding Evaluation Ledger",
    "",
  ];

  if (liveEntries.length > 0) {
    lines.push("## Live External LLM Runs (`external-agent-command`)", "", ...renderLedgerTable(liveEntries), "");
  } else {
    lines.push(
      "## Live External LLM Runs (`external-agent-command`)",
      "",
      "_No live external-agent runs recorded in this ledger yet._",
      "",
    );
  }

  lines.push("## Scripted Reference Baselines (`scripted-reference-baseline-not-live-llm`)", "");
  if (scriptedEntries.length > 0) {
    lines.push(...renderLedgerTable(scriptedEntries), "");
  } else {
    lines.push("_No scripted baseline runs recorded yet._", "");
  }

  if (comparison) {
    lines.push(
      "## Regression Check",
      "",
      `- Regressed: \`${comparison.regressed}\` (provenanceMismatch=\`${comparison.provenanceMismatch}\`)`,
      `- Deltas: firstPass=${(comparison.deltas.firstPassRateDelta * 100).toFixed(1)}%, repairs=${comparison.deltas.meanRepairRoundsDelta.toFixed(2)}, offload=${(comparison.deltas.boilerplateOffloadDelta * 100).toFixed(2)}%, badFriction=${comparison.deltas.badFrictionDelta}, violations=${comparison.deltas.totalViolationDelta}`,
      ...(comparison.reasons.length > 0 ? comparison.reasons.map((r) => `- Reason: ${r}`) : ["- All ledger regression gates passed."]),
      "",
    );
  }

  return `${lines.join("\n")}\n`;
}
