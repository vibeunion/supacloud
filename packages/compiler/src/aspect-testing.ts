import { existsSync, readdirSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderAspectDiffPreview, type AspectDiffReport } from "./aspect-diff";
import { compileProject } from "./compile";
import { compileOptionsFromConfig, defineSupacloudConfig, type SupaCloudConfig } from "./config";
import { collectEffectiveContractSpecs, type ContractValidatorSpec } from "./contract-codegen";
import { canonical } from "./delivery-files";
import { createExecutionPlans } from "./inspect";
import type {
  ApplicationGraph,
  AspectDeclaredBy,
  AspectEffectKind,
  AspectPolicyTarget,
  AspectRefNode,
  AspectSemanticRole,
  ControllerFabricNode,
  ControllerNode,
  Diagnostic,
  ModuleFabricNode,
  ModuleNode,
  Scope,
  StaticAspectJsonValue,
} from "./types";
import { joinRoutePaths } from "./util";

export type AspectPipelineExecutionMode = "monomorphic-unrolled" | "strict-ledger" | "direct";

export interface AspectTestWovenAspectReport {
  readonly name: string;
  readonly binding: "default" | "policy" | "explicit";
  readonly declaredBy: AspectDeclaredBy;
  readonly boundary: "module" | "route" | "command" | "job";
  readonly policyId?: string;
  readonly fabricId?: string;
  readonly requiredBy?: string;
  readonly effectKind?: AspectEffectKind;
  readonly role?: AspectSemanticRole;
  readonly diScope?: Scope;
  readonly deps?: readonly string[];
  readonly factoryArgs?: readonly StaticAspectJsonValue[];
}

export interface AspectTestTargetReport {
  readonly module: string;
  readonly kind: AspectPolicyTarget;
  readonly operation: string;
  readonly executionMode: AspectPipelineExecutionMode;
  readonly aspects: readonly AspectTestWovenAspectReport[];
  readonly stages: readonly string[];
  readonly skippedAspects: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
}

export interface AspectTestModuleFabricSummary {
  readonly module: string;
  readonly fabric: ModuleFabricNode;
}

export interface AspectTestControllerFabricSummary {
  readonly module: string;
  readonly controller: string;
  readonly fabric: ControllerFabricNode;
}

export interface AspectTestScenarioInput {
  /** Virtual project files keyed by relative path (e.g. `"src/orders.module.ts"`). */
  readonly files: Readonly<Record<string, string>>;
  /** Optional `SupaCloudConfig` overrides (`fabrics`, `defaultAspects`, `aspectPolicies`, `aspectRules`, `governance`, etc.). */
  readonly config?: SupaCloudConfig;
  /** Optional filter restricting `targets` and `snapshot` to matching module or operation names. */
  readonly targetFilter?: string;
}

export interface AspectTestScenarioResult {
  readonly ok: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly graph: ApplicationGraph;
  readonly targets: readonly AspectTestTargetReport[];
  readonly moduleFabrics: readonly AspectTestModuleFabricSummary[];
  readonly controllerFabrics: readonly AspectTestControllerFabricSummary[];
  readonly effectiveContracts: readonly ContractValidatorSpec[];
  readonly applicationCode?: string;
  readonly contractsCode?: string;
  readonly aspectDiff: AspectDiffReport;
  readonly snapshot: string;
}

function resolveWorkspacePkgRoot(pkgName: "app" | "contracts" | "db" | "delivery"): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, `../../${pkgName}`),
    resolve(process.cwd(), `node_modules/@supacloud/${pkgName}`),
    resolve(process.cwd(), `packages/${pkgName}`),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "package.json"))) {
      return dir;
    }
  }
  return undefined;
}

function resolveExternalNodeModulesDirs(): readonly string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../node_modules"),
    resolve(here, "../../../node_modules"),
    resolve(process.cwd(), "node_modules"),
  ];
  return [...new Set(candidates)].filter((dir) => existsSync(dir));
}

function buildScenarioTsconfig(): string {
  return JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        experimentalDecorators: true,
        skipLibCheck: true,
        noEmit: true,
        types: [],
      },
      include: ["**/*.ts"],
      exclude: ["generated", "dist", "node_modules"],
    },
    null,
    2,
  );
}

function toWovenAspectReport(
  boundary: "module" | "route" | "command" | "job",
  ref: AspectRefNode,
): AspectTestWovenAspectReport {
  const binding = ref.binding ?? "explicit";
  const declaredBy =
    ref.declaredBy
    ?? (binding === "default" ? "defaultAspects" : binding === "policy" ? "aspectPolicies" : boundary);
  return {
    name: ref.name,
    binding,
    declaredBy,
    boundary,
    ...(ref.policyId !== undefined ? { policyId: ref.policyId } : {}),
    ...(ref.fabricId !== undefined ? { fabricId: ref.fabricId } : {}),
    ...(ref.requiredBy !== undefined ? { requiredBy: ref.requiredBy } : {}),
    ...(ref.effectKind !== undefined ? { effectKind: ref.effectKind } : {}),
    ...(ref.role !== undefined ? { role: ref.role } : {}),
    ...(ref.diScope !== undefined ? { diScope: ref.diScope } : {}),
    ...(ref.deps !== undefined ? { deps: [...ref.deps] } : {}),
    ...(ref.factoryArgs !== undefined ? { factoryArgs: [...ref.factoryArgs] } : {}),
  };
}

/**
 * Classifies how `@supacloud/compiler` emits the static aspect invocation pipeline
 * for a given operation boundary in `generated/application.ts`.
 */
export function classifyAspectPipelineExecutionMode(input: {
  readonly kind: AspectPolicyTarget;
  readonly moduleAspects: readonly AspectRefNode[] | undefined;
  readonly targetAspects: readonly AspectRefNode[] | undefined;
  readonly boundCommandAspects?: readonly AspectRefNode[] | undefined;
  readonly isCommandBoundRoute?: boolean;
}): AspectPipelineExecutionMode {
  const modCount = input.moduleAspects?.length ?? 0;
  const targetCount = input.targetAspects?.length ?? 0;
  const boundCmdCount = input.boundCommandAspects?.length ?? 0;
  if (modCount === 0 && targetCount === 0 && boundCmdCount === 0) {
    return "direct";
  }
  if (
    input.kind === "command"
    || input.isCommandBoundRoute === true
    || modCount > 0
    || targetCount === 0
  ) {
    return "strict-ledger";
  }
  const allObserverOrGuard = (input.targetAspects ?? []).every(
    (aspect) => aspect.effectKind === "observer" || aspect.effectKind === "guard",
  );
  return allObserverOrGuard ? "monomorphic-unrolled" : "strict-ledger";
}

function buildTargetReports(
  graph: ApplicationGraph,
  targetFilter?: string,
): AspectTestTargetReport[] {
  const filter = targetFilter?.trim().toLowerCase();
  const matchesFilter = (moduleName: string, opName: string): boolean => {
    if (!filter) return true;
    return (
      moduleName.toLowerCase().includes(filter)
      || opName.toLowerCase().includes(filter)
    );
  };

  const plans = createExecutionPlans(graph);
  const planByKey = new Map(plans.map((p) => [`${p.kind}:${p.module}:${p.name}`, p]));
  const targets: AspectTestTargetReport[] = [];

  for (const mod of graph.modules) {
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const opName = `${route.method} ${fullPath}`;
        if (!matchesFilter(mod.name, opName)) continue;
        const boundCommand = route.command === undefined
          ? undefined
          : mod.commands.find((c) => c.className === route.command || c.name === route.command);
        const plan = planByKey.get(`route:${mod.name}:${opName}`);
        const aspects: AspectTestWovenAspectReport[] = [
          ...(mod.aspects ?? []).map((a) => toWovenAspectReport("module", a)),
          ...(route.aspects ?? []).map((a) => toWovenAspectReport("route", a)),
          ...(boundCommand?.aspects ?? []).map((a) => toWovenAspectReport("command", a)),
        ];
        targets.push({
          module: mod.name,
          kind: "route",
          operation: opName,
          executionMode: classifyAspectPipelineExecutionMode({
            kind: "route",
            moduleAspects: mod.aspects,
            targetAspects: route.aspects,
            boundCommandAspects: boundCommand?.aspects,
            isCommandBoundRoute: route.command !== undefined,
          }),
          aspects,
          stages: plan?.stages ?? ["handler"],
          skippedAspects: (route.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
        });
      }
    }

    for (const cmd of mod.commands) {
      if (!matchesFilter(mod.name, cmd.name)) continue;
      const plan = planByKey.get(`command:${mod.name}:${cmd.name}`);
      const aspects: AspectTestWovenAspectReport[] = [
        ...(mod.aspects ?? []).map((a) => toWovenAspectReport("module", a)),
        ...(cmd.aspects ?? []).map((a) => toWovenAspectReport("command", a)),
      ];
      targets.push({
        module: mod.name,
        kind: "command",
        operation: cmd.name,
        executionMode: classifyAspectPipelineExecutionMode({
          kind: "command",
          moduleAspects: mod.aspects,
          targetAspects: cmd.aspects,
        }),
        aspects,
        stages: plan?.stages ?? ["handler"],
        skippedAspects: (cmd.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
      });
    }

    for (const job of mod.jobs ?? []) {
      if (!matchesFilter(mod.name, job.name)) continue;
      const plan = planByKey.get(`job:${mod.name}:${job.name}`);
      const aspects: AspectTestWovenAspectReport[] = [
        ...(mod.aspects ?? []).map((a) => toWovenAspectReport("module", a)),
        ...(job.aspects ?? []).map((a) => toWovenAspectReport("job", a)),
      ];
      targets.push({
        module: mod.name,
        kind: "job",
        operation: job.name,
        executionMode: classifyAspectPipelineExecutionMode({
          kind: "job",
          moduleAspects: mod.aspects,
          targetAspects: job.aspects,
        }),
        aspects,
        stages: plan?.stages ?? ["jobExecutor", "handler"],
        skippedAspects: (job.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
      });
    }
  }

  return targets;
}

function formatWovenAspectLine(item: AspectTestWovenAspectReport): string {
  const argsPart = item.factoryArgs !== undefined
    ? `(${item.factoryArgs.map((a) => canonical(a)).join(", ")})`
    : "";
  const baseOrigin = item.fabricId
    ? `${item.binding}/${item.declaredBy}:${item.fabricId}${item.policyId ? `(${item.policyId})` : ""}`
    : item.policyId
      ? `${item.binding}/${item.declaredBy}:${item.policyId}`
      : `${item.binding}/${item.declaredBy}`;
  const origin = item.requiredBy ? `${baseOrigin} <- ${item.requiredBy}` : baseOrigin;
  const traits: string[] = [];
  if (item.effectKind) traits.push(`effect=${item.effectKind}`);
  if (item.role) traits.push(`role=${item.role}`);
  if (item.diScope || (item.deps && item.deps.length > 0)) {
    traits.push(`di=${item.diScope ?? "application"}[${(item.deps ?? []).join(", ")}]`);
  }
  const traitSuffix = traits.length > 0 ? ` {${traits.join(", ")}}` : "";
  return `${item.name}${argsPart} [${origin}]${traitSuffix}`;
}

/**
 * Formats an `AspectTestScenarioResult` (or subset) into a deterministic, diff-friendly
 * golden snapshot string (Metalama `AspectTesting` `.t.cs` snapshot equivalent).
 */
export function formatAspectTestSnapshot(input: {
  readonly diagnostics: readonly Diagnostic[];
  readonly targets: readonly AspectTestTargetReport[];
  readonly moduleFabrics?: readonly AspectTestModuleFabricSummary[];
  readonly controllerFabrics?: readonly AspectTestControllerFabricSummary[];
}): string {
  const lines: string[] = ["=== SupaCloud Static Aspect Scenario ==="];

  const sortedDiags = [...input.diagnostics].sort(
    (a, b) =>
      (a.file ?? "").localeCompare(b.file ?? "")
      || (a.line ?? 0) - (b.line ?? 0)
      || (a.errorCode ?? a.code).localeCompare(b.errorCode ?? b.code)
      || a.message.localeCompare(b.message),
  );

  lines.push(`Diagnostics (${sortedDiags.length}):`);
  if (sortedDiags.length === 0) {
    lines.push("  (none)");
  } else {
    for (const d of sortedDiags) {
      const loc = d.file ? `${d.file}${d.line ? `:${d.line}` : ""}` : "<project>";
      lines.push(`  [${d.severity.toUpperCase()} ${d.errorCode ?? d.code} @ ${loc}] ${d.message}`);
    }
  }

  if (input.moduleFabrics && input.moduleFabrics.length > 0) {
    lines.push(`Colocated Module Fabrics (${input.moduleFabrics.length}):`);
    for (const mf of input.moduleFabrics) {
      const parts: string[] = [];
      if (mf.fabric.importers) {
        const impParts: string[] = [];
        if (mf.fabric.importers.onlyModules) {
          impParts.push(`onlyModules=[${mf.fabric.importers.onlyModules.join(", ")}]`);
        }
        if (mf.fabric.importers.forbidModules) {
          impParts.push(`forbidModules=[${mf.fabric.importers.forbidModules.join(", ")}]`);
        }
        if (mf.fabric.importers.onlyModulesWithTags) {
          impParts.push(`onlyTags=[${mf.fabric.importers.onlyModulesWithTags.join(", ")}]`);
        }
        if (mf.fabric.importers.forbidModulesWithTags) {
          impParts.push(`forbidTags=[${mf.fabric.importers.forbidModulesWithTags.join(", ")}]`);
        }
        if (mf.fabric.importers.includeTransitive) {
          impParts.push("includeTransitive=true");
        }
        parts.push(`importers(${impParts.join("; ")})`);
      }
      if (mf.fabric.verify) {
        parts.push(`verify(scope=${mf.fabric.verify.scope ?? "module"})`);
      }
      if (mf.fabric.weave) {
        parts.push(`weave(${mf.fabric.weave.length} rule(s))`);
      }
      lines.push(`  - module "${mf.module}": ${parts.join(" | ")}`);
    }
  }

  if (input.controllerFabrics && input.controllerFabrics.length > 0) {
    lines.push(`Colocated Controller Fabrics (${input.controllerFabrics.length}):`);
    for (const cf of input.controllerFabrics) {
      const parts: string[] = [];
      if (cf.fabric.verify) parts.push("verify");
      if (cf.fabric.weave) parts.push(`weave(${cf.fabric.weave.length} rule(s))`);
      lines.push(`  - controller "${cf.module}.${cf.controller}": ${parts.join(" | ")}`);
    }
  }

  lines.push(`Targets (${input.targets.length}):`);
  if (input.targets.length === 0) {
    lines.push("  (none)");
  } else {
    for (const target of input.targets) {
      lines.push(`  [${target.module}] ${target.kind} ${target.operation} (mode=${target.executionMode})`);
      if (target.aspects.length === 0) {
        lines.push(`    aspects: (none)`);
      } else {
        for (const [idx, asp] of target.aspects.entries()) {
          lines.push(`    aspect[${idx}]: ${formatWovenAspectLine(asp)}`);
        }
      }
      lines.push(`    stages: ${target.stages.join(" -> ")}`);
      if (target.skippedAspects.length > 0) {
        lines.push(
          `    skipped: ${target.skippedAspects.map((s) => `${s.name} ("${s.reason}")`).join(", ")}`,
        );
      }
    }
  }

  return lines.join("\n");
}

/**
 * Executes a self-contained compile-time AOP & architecture test scenario in an isolated
 * workspace (Metalama `Metalama.Testing.AspectTesting` equivalent), returning diagnostics,
 * expanded target aspect pipelines, generated static TypeScript code, and a golden snapshot.
 */
export async function runAspectTestScenario(
  input: AspectTestScenarioInput,
): Promise<AspectTestScenarioResult> {
  const tempRoot = await mkdtemp(join(tmpdir(), "supacloud-aspect-scenario-"));
  try {
    const fileEntries = Object.entries(input.files);
    const hasSrcPrefixedFiles = fileEntries.some(([relPath]) => {
      const clean = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
      return clean.startsWith("src/");
    });
    const defaultRoot = hasSrcPrefixedFiles ? "src" : ".";

    const tempNodeModules = join(tempRoot, "node_modules");
    await mkdir(tempNodeModules, { recursive: true });
    for (const nmDir of resolveExternalNodeModulesDirs()) {
      let entries;
      try {
        entries = readdirSync(nmDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name === "@supacloud" || entry.name.startsWith(".")) continue;
        const dst = join(tempNodeModules, entry.name);
        if (existsSync(dst)) continue;
        try {
          symlinkSync(join(nmDir, entry.name), dst);
        } catch {
          // Ignore racing or duplicate entries across candidate node_modules dirs.
        }
      }
    }
    const scopeDir = join(tempNodeModules, "@supacloud");
    await mkdir(scopeDir, { recursive: true });
    for (const pkgName of ["app", "contracts", "db", "delivery"] as const) {
      const pkgRoot = resolveWorkspacePkgRoot(pkgName);
      const dst = join(scopeDir, pkgName);
      if (pkgRoot && !existsSync(dst)) {
        try {
          symlinkSync(pkgRoot, dst);
        } catch {
          // Ignore duplicate symlink attempts.
        }
      }
    }

    if (!Object.hasOwn(input.files, "tsconfig.json")) {
      await writeFile(join(tempRoot, "tsconfig.json"), buildScenarioTsconfig(), "utf8");
    }

    for (const [rawRel, content] of fileEntries) {
      const cleanRel = rawRel.replaceAll("\\", "/").replace(/^\/+/, "");
      const absPath = join(tempRoot, cleanRel);
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, content, "utf8");
    }

    const normalizedConfig = defineSupacloudConfig({
      root: defaultRoot,
      outDir: "generated",
      governance: "starter",
      requireRouteContracts: false,
      detectOrphanModules: false,
      generateClient: false,
      generateOpenApi: false,
      generatePermissions: false,
      ...(input.config ?? {}),
    });
    const compileOpts = compileOptionsFromConfig(normalizedConfig, tempRoot);
    const compiled = await compileProject(compileOpts);

    const appPath = join(compileOpts.outDir, "application.ts");
    const applicationCode = existsSync(appPath)
      ? await readFile(appPath, "utf8")
      : undefined;
    const contractsPath = join(compileOpts.outDir, "contracts.ts");
    const contractsCode = existsSync(contractsPath)
      ? await readFile(contractsPath, "utf8")
      : undefined;
    const aspectDiff = renderAspectDiffPreview(
      compiled.graph,
      input.targetFilter ? { target: input.targetFilter } : {},
    );

    const targets = buildTargetReports(compiled.graph, input.targetFilter);
    const moduleFabrics: AspectTestModuleFabricSummary[] = compiled.graph.modules
      .filter((m): m is ModuleNode & { fabric: ModuleFabricNode } => m.fabric !== undefined)
      .map((m) => ({ module: m.name, fabric: m.fabric }));
    const controllerFabrics: AspectTestControllerFabricSummary[] = compiled.graph.modules.flatMap((m) =>
      m.controllers
        .filter((c): c is ControllerNode & { fabric: ControllerFabricNode } => c.fabric !== undefined)
        .map((c) => ({ module: m.name, controller: c.className, fabric: c.fabric })),
    );
    const effectiveContracts = collectEffectiveContractSpecs(compiled.graph, compileOpts.contracts);

    const errors = compiled.diagnostics.filter((d) => d.severity === "error");
    const snapshot = formatAspectTestSnapshot({
      diagnostics: compiled.diagnostics,
      targets,
      moduleFabrics,
      controllerFabrics,
    });

    return {
      ok: errors.length === 0,
      diagnostics: compiled.diagnostics,
      graph: compiled.graph,
      targets,
      moduleFabrics,
      controllerFabrics,
      effectiveContracts,
      ...(applicationCode !== undefined ? { applicationCode } : {}),
      ...(contractsCode !== undefined ? { contractsCode } : {}),
      aspectDiff,
      snapshot,
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export {
  parseDeclarativeAspectTestFile,
  runAspectTestDirectory,
  runDeclarativeAspectTest,
} from "./aspect-snapshot-harness";
export type {
  AspectTestDirectoryInput,
  AspectTestDirectoryReport,
  DeclarativeAspectTestInput,
  DeclarativeAspectTestResult,
  ExpectedInlineDiagnostic,
  ParsedDeclarativeAspectTest,
} from "./aspect-snapshot-harness";
