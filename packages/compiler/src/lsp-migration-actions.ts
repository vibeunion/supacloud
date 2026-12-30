import { materializeProjectAspects, type MaterializeAspectsResult } from "./aspect-diff";
import {
  falsifyGovernancePermissionMatrix,
  type GovernanceFalsificationReport,
} from "./mechanized-falsification";
import type { ApplicationGraph, CompileOptions } from "./types";

export interface LspAspectDivorcePreviewResult {
  readonly subject: string;
  readonly operationsMaterialized: number;
  readonly changedFiles: readonly string[];
  readonly diff: string;
}

export async function runLspAspectDivorcePreview(
  analyzeRoot: string,
  projectOptions: CompileOptions | null,
  subject = "",
  projectDir?: string,
): Promise<LspAspectDivorcePreviewResult> {
  const mat: MaterializeAspectsResult = await materializeProjectAspects({
    rootDir: analyzeRoot,
    ...(projectDir ? { projectDir } : {}),
    ...(projectOptions?.outDir ? { outDir: projectOptions.outDir } : {}),
    ...(projectOptions?.defaultAspects ? { defaultAspects: projectOptions.defaultAspects } : {}),
    ...(projectOptions?.aspectPolicies ? { aspectPolicies: projectOptions.aspectPolicies } : {}),
    ...(projectOptions?.aspectRules ? { aspectRules: projectOptions.aspectRules } : {}),
    ...(projectOptions?.fabrics ? { fabrics: projectOptions.fabrics } : {}),
    ...(projectOptions?.contracts ? { contracts: projectOptions.contracts } : {}),
    stripConfigPolicies: true,
    dryRun: true,
  });
  const needle = subject.trim().toLowerCase();
  const changed = mat.files.filter((file) => {
    if (!file.changed) return false;
    if (!needle) return true;
    return (
      file.file.toLowerCase().includes(needle)
      || file.unifiedDiff.toLowerCase().includes(needle)
    );
  });
  const header = [
    `# Static Aspect Divorce Preview (dry-run, stripConfigPolicies=true)`,
    `# Materialized operations: ${mat.operationsMaterialized} | Matching changed files: ${changed.length}`,
  ].join("\n");
  const diffBody = changed.length > 0
    ? changed.map((file) => file.unifiedDiff).join("\n\n")
    : "# No implicit aspect policies or fabrics require materialization for this target.";
  return {
    subject,
    operationsMaterialized: mat.operationsMaterialized,
    changedFiles: changed.map((file) => file.file),
    diff: `${header}\n\n${diffBody}\n`,
  };
}

export interface LspFalsificationInspectionResult {
  readonly subject: string;
  readonly ok: boolean;
  readonly checkedRoutes: number;
  readonly checkedCommands: number;
  readonly counterexampleCount: number;
  readonly markdown: string;
}

export function runLspFalsificationInspection(
  graph: ApplicationGraph,
  subject = "",
): LspFalsificationInspectionResult {
  const report: GovernanceFalsificationReport = falsifyGovernancePermissionMatrix(graph);
  const needle = subject.trim().toLowerCase();
  const filtered = needle
    ? report.counterexamples.filter(
        (item) =>
          item.module.toLowerCase().includes(needle)
          || item.operation.toLowerCase().includes(needle)
          || (item.requiredPermission?.toLowerCase().includes(needle) ?? false),
      )
    : report.counterexamples;
  const ok = filtered.length === 0;
  const lines: string[] = [
    "# Mechanized Governance Falsification Report",
    "",
    `- **Scope**: \`${subject || "workspace"}\``,
    `- **Checked Routes**: **${report.checkedRoutes}** | **Checked Commands**: **${report.checkedCommands}**`,
    `- **Verdict**: ${ok ? "**PASS** (0 counterexamples)" : `**FALSIFIED** (${filtered.length} counterexample(s))`}`,
    "",
  ];
  if (filtered.length === 0) {
    lines.push("All mutating HTTP routes and durable commands resisted anonymous and least-privilege escalation probes.");
  } else {
    lines.push("| Kind | Module | Operation | Actor / Permission | Counterexample Reason |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const cx of filtered) {
      const actorPerm = [
        cx.actorId ? `actor=${cx.actorId}` : "",
        cx.requiredPermission ? `perm=${cx.requiredPermission}` : "",
      ].filter(Boolean).join(", ") || "-";
      lines.push(
        `| \`${cx.kind}\` | \`${cx.module}\` | \`${cx.operation}\` | ${actorPerm} | ${cx.reason} |`,
      );
    }
  }
  lines.push("");
  return {
    subject,
    ok,
    checkedRoutes: report.checkedRoutes,
    checkedCommands: report.checkedCommands,
    counterexampleCount: filtered.length,
    markdown: lines.join("\n"),
  };
}
