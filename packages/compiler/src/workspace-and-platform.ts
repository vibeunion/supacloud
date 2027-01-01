/**
 * `Metalama.Framework.Workspaces` multi-application aspect introspection aggregator,
 * `Metalama 2027.0` `LAMA0600`–`LAMA0604` (`MetalamaPlatformRequirement`) platform compatibility
 * matrix gate (`SC4058` `unsupported-platform-matrix`),
 * `MetalamaVcsCheck=FailOnChange` hermetic clean-source gate (`--vcs-clean`),
 * and `Metalama.Mcp` (`2027.0` `#2377`) programmatic & CLI MCP query handlers.
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { analyzeProject } from "./analyze";
import { formatAspectAdeReviewMarkdown, renderAspectDiffPreview } from "./aspect-diff";
import {
  buildAspectIntrospectionManifest,
  queryAspectIntrospectionManifest,
  type AspectIntrospectionManifest,
  type AspectIntrospectionQueryFilter,
  type AspectIntrospectionTargetEntry,
} from "./aspect-introspection";
import { checkProject } from "./compile";
import { compileOptionsFromConfig, loadSupacloudConfig, lowerFabricsConfig } from "./config";
import { resolveDefaultAspects } from "./default-aspects";
import { createSarifReportWithFixes } from "./sarif-report";
import { searchProjectSyntaxPattern, type SyntaxPatternMatch } from "./syntax-pattern-search";
export {
  SUPACLOUD_COMPILER_VERSION,
  validatePlatformRequirements,
  validatePlatformRequirementsConfig,
  type PlatformRequirementsConfig,
  type PlatformRuntimeActuals,
} from "./platform-requirements";

export interface VcsCleanCheckResult {
  readonly ok: boolean;
  readonly insideWorkTree: boolean;
  readonly modifiedTrackedFiles: readonly string[];
}

/**
 * `Metalama 2027.0` `MetalamaVcsCheck=FailOnChange` (`#957`) hermetic build check:
 * Verifies that tracked files in the Git working tree have zero content modifications.
 * Untracked files do not fail the check, matching Metalama's `FailOnChange` contract.
 */
export function verifyVcsCleanSourceTree(projectDir: string): VcsCleanCheckResult {
  const dir = resolve(projectDir);
  const probe = Bun.spawnSync(["git", "-C", dir, "rev-parse", "--is-inside-work-tree"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((probe.exitCode ?? 1) !== 0) {
    return { ok: true, insideWorkTree: false, modifiedTrackedFiles: [] };
  }
  const diff = Bun.spawnSync(["git", "-C", dir, "diff", "--name-only", "HEAD", "--", "."], {
    stdout: "pipe",
    stderr: "pipe",
  });
  let rawOut = diff.stdout.toString();
  if ((diff.exitCode ?? 1) !== 0) {
    // Fallback for repos without an initial HEAD commit yet: check unstaged + staged tracked modifications
    const status = Bun.spawnSync(["git", "-C", dir, "status", "--porcelain", "--untracked-files=no", "--", "."], {
      stdout: "pipe",
      stderr: "pipe",
    });
    rawOut = status.stdout
      .toString()
      .split(/\r?\n/)
      .filter((line) => line.length > 3 && (line[0] === "M" || line[1] === "M"))
      .map((line) => line.slice(3).trim())
      .join("\n");
  }
  const modifiedTrackedFiles = rawOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();
  return {
    ok: modifiedTrackedFiles.length === 0,
    insideWorkTree: true,
    modifiedTrackedFiles,
  };
}

export interface WorkspaceApplicationAspectEntry {
  readonly id: string;
  readonly path: string;
  readonly manifest: AspectIntrospectionManifest;
}

export interface WorkspaceAspectIntrospectionReport {
  readonly schema: "supacloud.workspace.aspects.introspection.v1";
  readonly workspaceDir: string;
  readonly summary: {
    readonly applications: number;
    readonly modules: number;
    readonly targets: number;
    readonly routes: number;
    readonly commands: number;
    readonly jobs: number;
    readonly wovenAspectBindings: number;
    readonly directRoutes: number;
    readonly pipelineRoutes: number;
    readonly activeSuppressions: number;
  };
  /** Cross-application reverse index (`aspectName -> ["<appId>::<targetId>", ...]`). */
  readonly aspectUsageIndex: Readonly<Record<string, readonly string[]>>;
  readonly applications: readonly WorkspaceApplicationAspectEntry[];
}

async function discoverWorkspaceApplicationEntries(
  workspaceDir: string,
  workspaceFile?: string,
): Promise<Array<{ readonly id: string; readonly path: string; readonly absDir: string }>> {
  const root = resolve(workspaceDir);
  const candidateJson = workspaceFile
    ? resolve(root, workspaceFile)
    : join(root, "supacloud.workspace.json");
  if (existsSync(candidateJson)) {
    const parsed = JSON.parse(await readFile(candidateJson, "utf8")) as {
      readonly applications?: ReadonlyArray<{ readonly id?: unknown; readonly path?: unknown }>;
    };
    if (Array.isArray(parsed.applications) && parsed.applications.length > 0) {
      return parsed.applications
        .filter(
          (a): a is { readonly id: string; readonly path: string } =>
            typeof a.id === "string" && a.id.trim().length > 0 && typeof a.path === "string" && a.path.trim().length > 0,
        )
        .map((a) => ({
          id: a.id.trim(),
          path: a.path.trim(),
          absDir: resolve(root, a.path.trim()),
        }));
    }
  }

  // Fallback discovery: `apps/*` subdirectories containing `supacloud.config.ts` or `src/`
  const appsDir = join(root, "apps");
  if (existsSync(appsDir)) {
    const entries = await readdir(appsDir, { withFileTypes: true }).catch(() => []);
    const discovered: Array<{ readonly id: string; readonly path: string; readonly absDir: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const appAbs = join(appsDir, entry.name);
      if (existsSync(join(appAbs, "supacloud.config.ts")) || existsSync(join(appAbs, "src"))) {
        discovered.push({
          id: entry.name,
          path: `apps/${entry.name}`,
          absDir: appAbs,
        });
      }
    }
    if (discovered.length > 0) {
      return discovered.sort((a, b) => a.id.localeCompare(b.id));
    }
  }

  // Single-project workspace fallback
  return [{ id: "default", path: ".", absDir: root }];
}

async function buildAppWovenGraphAndConfig(appDir: string) {
  const cfg = await loadSupacloudConfig(appDir);
  const compileOpts = compileOptionsFromConfig(cfg, appDir);
  const raw = await analyzeProject(
    compileOpts.rootDir,
    compileOpts.include,
    undefined,
    undefined,
    compileOpts.effect,
    compileOpts.outDir,
  );
  const loweredPolicies = compileOpts.fabrics
    ? lowerFabricsConfig(compileOpts.fabrics).aspectPolicies
    : [];
  const seenIds = new Set((compileOpts.aspectPolicies ?? []).map((p) => p.id));
  const effectivePolicies = [
    ...(compileOpts.aspectPolicies ?? []),
    ...loweredPolicies.filter((p) => !seenIds.has(p.id)),
  ];
  const woven = await resolveDefaultAspects(
    raw,
    compileOpts.defaultAspects,
    compileOpts.rootDir,
    effectivePolicies,
    compileOpts.aspectRules,
    {
      ...(compileOpts.strictExplicitAspectOrder !== undefined
        ? { strictExplicitAspectOrder: compileOpts.strictExplicitAspectOrder }
        : {}),
      ...(compileOpts.contracts ? { contracts: compileOpts.contracts } : {}),
    },
  );
  return { graph: woven.graph, compileOpts };
}

/**
 * `Metalama.Framework.Workspaces` multi-application `.mlsym` aspect introspection aggregator.
 */
export async function aggregateWorkspaceAspectIntrospection(input: {
  readonly workspaceDir: string;
  readonly workspaceFile?: string;
  readonly filter?: AspectIntrospectionQueryFilter;
}): Promise<WorkspaceAspectIntrospectionReport> {
  const root = resolve(input.workspaceDir);
  const apps = await discoverWorkspaceApplicationEntries(root, input.workspaceFile);
  const appEntries: WorkspaceApplicationAspectEntry[] = [];
  const crossUsage = new Map<string, Set<string>>();

  let modules = 0;
  let targets = 0;
  let routes = 0;
  let commands = 0;
  let jobs = 0;
  let wovenAspectBindings = 0;
  let directRoutes = 0;
  let pipelineRoutes = 0;
  let activeSuppressions = 0;

  for (const app of apps) {
    const { graph, compileOpts } = await buildAppWovenGraphAndConfig(app.absDir);
    const fullManifest = buildAspectIntrospectionManifest(
      graph,
      compileOpts.contracts ? { contracts: compileOpts.contracts } : {},
    );
    const filteredTargets: readonly AspectIntrospectionTargetEntry[] = input.filter
      ? queryAspectIntrospectionManifest(fullManifest, input.filter)
      : fullManifest.targets;
    const manifest: AspectIntrospectionManifest = input.filter
      ? { ...fullManifest, targets: filteredTargets }
      : fullManifest;

    appEntries.push({
      id: app.id,
      path: app.path,
      manifest,
    });

    modules += manifest.summary.modules;
    targets += manifest.targets.length;
    routes += manifest.summary.routes;
    commands += manifest.summary.commands;
    jobs += manifest.summary.jobs;
    wovenAspectBindings += manifest.summary.wovenAspectBindings;
    directRoutes += manifest.summary.directRoutes;
    pipelineRoutes += manifest.summary.pipelineRoutes;
    activeSuppressions += manifest.summary.activeSuppressions;

    for (const [aspectName, targetIds] of Object.entries(manifest.aspectUsageIndex)) {
      let bucket = crossUsage.get(aspectName);
      if (!bucket) {
        bucket = new Set<string>();
        crossUsage.set(aspectName, bucket);
      }
      for (const tid of targetIds) {
        bucket.add(`${app.id}::${tid}`);
      }
    }
  }

  const sortedCrossUsage = [...crossUsage.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => [k, [...v].sort()] as const);

  return {
    schema: "supacloud.workspace.aspects.introspection.v1",
    workspaceDir: root,
    summary: {
      applications: appEntries.length,
      modules,
      targets,
      routes,
      commands,
      jobs,
      wovenAspectBindings,
      directRoutes,
      pipelineRoutes,
      activeSuppressions,
    },
    aspectUsageIndex: Object.fromEntries(sortedCrossUsage),
    applications: appEntries,
  };
}

export function formatWorkspaceAspectIntrospectionText(
  report: WorkspaceAspectIntrospectionReport,
): string {
  const lines: string[] = [
    `WORKSPACE ASPECT INTROSPECTION (${report.schema})`,
    `summary: ${report.summary.applications} application(s), ${report.summary.modules} module(s), ${report.summary.targets} target(s), ${report.summary.wovenAspectBindings} binding(s)`,
  ];
  for (const app of report.applications) {
    lines.push(`  [app] ${app.id} (${app.path}): ${app.manifest.summary.modules} module(s), ${app.manifest.targets.length} target(s)`);
    for (const t of app.manifest.targets) {
      const chain = t.aspects.length === 0
        ? "(none)"
        : t.aspects.map((a) => a.name).join(" -> ");
      lines.push(`    - [${t.kind}] ${t.module} :: ${t.name} => ${chain}`);
    }
  }
  return lines.join("\n");
}

export interface CompilerMcpToolDefinition {
  readonly name:
    | "app_aspect_introspect"
    | "app_aspect_preview_diff"
    | "app_syntax_pattern_search"
    | "app_compiler_diagnostics_sarif";
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export const COMPILER_MCP_TOOL_DEFINITIONS: readonly CompilerMcpToolDefinition[] = Object.freeze([
  {
    name: "app_aspect_introspect",
    description: "Query .mlsym build-time aspect provenance, merged factoryArgs, AOT direct/pipeline executionMode, and O(1) reverse aspectUsageIndex (single app or multi-app workspace)",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        module: { type: "string" },
        aspect: { type: "string" },
        kind: { type: "string", enum: ["route", "command", "job"] },
        workspace: { type: "boolean" },
      },
    },
  },
  {
    name: "app_aspect_preview_diff",
    description: "Preview Authored vs Woven aspect pipeline transformations without mutating files or running a full build (metalama preview parity)",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        adeMarkdown: { type: "boolean" },
      },
    },
  },
  {
    name: "app_syntax_pattern_search",
    description: "Search governed project TypeScript ASTs using $(var) metavariable syntax patterns and optional regex capture filters",
    inputSchema: {
      type: "object",
      required: ["pattern"],
      properties: {
        pattern: { type: "string" },
        where: { type: "object", additionalProperties: { type: "string" } },
      },
    },
  },
  {
    name: "app_compiler_diagnostics_sarif",
    description: "Run read-only SupaCloud compiler & Roslyn semantic checks and emit OASIS SARIF 2.1.0 JSON with dry-run QuickFix patches",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
]);

/**
 * Programmatic `Metalama.Mcp` (`2027.0` `#2377`) tool dispatcher over a project or workspace directory.
 */
export async function executeCompilerMcpTool(input: {
  readonly projectDir: string;
  readonly toolName: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
}): Promise<{ readonly isError?: boolean; readonly payload: unknown }> {
  const projectDir = resolve(input.projectDir);
  const args = input.arguments ?? {};

  if (input.toolName === "app_aspect_introspect") {
    const filter: AspectIntrospectionQueryFilter = {
      ...(typeof args["target"] === "string" && args["target"].trim() ? { target: args["target"].trim() } : {}),
      ...(typeof args["module"] === "string" && args["module"].trim() ? { module: args["module"].trim() } : {}),
      ...(typeof args["aspect"] === "string" && args["aspect"].trim() ? { aspect: args["aspect"].trim() } : {}),
      ...(args["kind"] === "route" || args["kind"] === "command" || args["kind"] === "job"
        ? { kind: args["kind"] }
        : {}),
    };
    if (args["workspace"] === true) {
      const wsReport = await aggregateWorkspaceAspectIntrospection({
        workspaceDir: projectDir,
        ...(Object.keys(filter).length > 0 ? { filter } : {}),
      });
      return { payload: wsReport };
    }
    const { graph, compileOpts } = await buildAppWovenGraphAndConfig(projectDir);
    const manifest = buildAspectIntrospectionManifest(
      graph,
      compileOpts.contracts ? { contracts: compileOpts.contracts } : {},
    );
    const matched = Object.keys(filter).length > 0
      ? queryAspectIntrospectionManifest(manifest, filter)
      : manifest.targets;
    return {
      payload: {
        ...manifest,
        targets: matched,
      },
    };
  }

  if (input.toolName === "app_aspect_preview_diff") {
    const { graph } = await buildAppWovenGraphAndConfig(projectDir);
    const target = typeof args["target"] === "string" && args["target"].trim() ? args["target"].trim() : undefined;
    const report = renderAspectDiffPreview(graph, target ? { target } : {});
    if (args["adeMarkdown"] === true) {
      return {
        payload: {
          ...report,
          adeMarkdown: formatAspectAdeReviewMarkdown(report),
        },
      };
    }
    return { payload: report };
  }

  if (input.toolName === "app_syntax_pattern_search") {
    const pattern = typeof args["pattern"] === "string" ? args["pattern"].trim() : "";
    if (!pattern) {
      return { isError: true, payload: { error: "app_syntax_pattern_search requires a non-empty string 'pattern'." } };
    }
    const cfg = await loadSupacloudConfig(projectDir);
    const compileOpts = compileOptionsFromConfig(cfg, projectDir);
    const searchRoot = existsSync(compileOpts.rootDir) ? compileOpts.rootDir : projectDir;
    const whereRaw = args["where"];
    const whereFilters: Array<readonly [string, RegExp]> = [];
    if (whereRaw && typeof whereRaw === "object" && !Array.isArray(whereRaw)) {
      for (const [varName, regexStr] of Object.entries(whereRaw as Record<string, unknown>)) {
        if (typeof regexStr !== "string") continue;
        try {
          whereFilters.push([varName, new RegExp(regexStr)] as const);
        } catch (err) {
          return {
            isError: true,
            payload: {
              error: `Invalid regex in where.${varName}: ${err instanceof Error ? err.message : String(err)}`,
            },
          };
        }
      }
    }
    const rawMatches = await searchProjectSyntaxPattern(searchRoot, pattern);
    const matches: readonly SyntaxPatternMatch[] =
      whereFilters.length === 0
        ? rawMatches
        : rawMatches.filter((m) =>
            whereFilters.every(([varName, rx]) => {
              const bound = m.bindings[varName];
              return bound !== undefined && rx.test(bound);
            }),
          );
    return {
      payload: {
        ok: true,
        pattern,
        matchCount: matches.length,
        matches,
      },
    };
  }

  if (input.toolName === "app_compiler_diagnostics_sarif") {
    const cfg = await loadSupacloudConfig(projectDir);
    const compileOpts = compileOptionsFromConfig(cfg, projectDir);
    const checked = await checkProject(compileOpts);
    const sarif = await createSarifReportWithFixes(checked.diagnostics, { rootDir: compileOpts.rootDir });
    const hasErrors = checked.diagnostics.some((d) => d.severity === "error");
    return {
      isError: hasErrors,
      payload: sarif,
    };
  }

  return {
    isError: true,
    payload: { error: `Unknown compiler MCP tool "${input.toolName}".` },
  };
}
