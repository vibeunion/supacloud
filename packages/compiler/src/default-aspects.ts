import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import type {
  ApplicationGraph,
  AspectPolicyConfig,
  AspectPolicyTarget,
  AspectRefNode,
  AspectSkipNode,
  DefaultAspectsConfig,
  Diagnostic,
  StaticAspectRefSpec,
} from "./types";
import { joinRoutePaths } from "./util";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

function isLocalAspectSpecifier(specifier: string): boolean {
  return specifier.startsWith("./")
    || specifier.startsWith("../")
    || specifier.startsWith("/")
    || specifier.startsWith("src/")
    || /\.(?:ts|mts|js|mjs|cts)$/.test(specifier);
}

function isInsideDir(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath).split(sep).join("/");
  return rel !== ".." && !rel.startsWith("../") && rel !== "";
}

function resolveExistingLocalFile(projectRoot: string, rootDir: string, specifier: string): string | undefined {
  const bases = specifier.startsWith("src/")
    ? [projectRoot, rootDir]
    : [projectRoot, rootDir];
  const suffixes = ["", ".ts", ".mts", ".js", ".mjs"];
  for (const base of bases) {
    for (const suffix of suffixes) {
      const candidate = resolve(base, `${specifier}${suffix}`);
      if (!isInsideDir(projectRoot, candidate) && candidate !== projectRoot) {
        continue;
      }
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

async function fileExportsSymbol(absFile: string, symbolName: string): Promise<boolean> {
  const content = await readFile(absFile, "utf8");
  const ast = await ts.createSourceFile(absFile, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found = false;
  for (const stmt of ast.statements) {
    if (
      ts.isFunctionDeclaration(stmt)
      && stmt.name?.text === symbolName
      && (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    ) {
      found = true;
      break;
    }
    if (
      ts.isVariableStatement(stmt)
      && (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    ) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === symbolName) {
          found = true;
          break;
        }
      }
      if (found) break;
    }
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        if (spec.name.text === symbolName) {
          found = true;
          break;
        }
      }
      if (found) break;
    }
  }
  return found;
}

type AspectConfigOrigin =
  | { readonly kind: "default"; readonly boundary: AspectPolicyTarget }
  | { readonly kind: "policy"; readonly policyId: string; readonly target: AspectPolicyTarget };

export function matchesAspectPolicy(
  policy: AspectPolicyConfig,
  candidate: {
    readonly target: AspectPolicyTarget;
    readonly moduleName: string;
    readonly moduleTags: readonly string[];
    readonly operationName: string;
  },
): boolean {
  if (policy.target !== candidate.target) return false;
  const match = policy.match;
  if (!match) return true;
  if (match.modules !== undefined && !match.modules.includes(candidate.moduleName)) {
    return false;
  }
  if (match.tags !== undefined && !match.tags.some((tag) => candidate.moduleTags.includes(tag))) {
    return false;
  }
  if (match.operations !== undefined && !match.operations.includes(candidate.operationName)) {
    return false;
  }
  return true;
}

async function resolveSpecToAspectRef(
  spec: StaticAspectRefSpec,
  origin: AspectConfigOrigin,
  rootDir: string,
  diagnostics: Diagnostic[],
): Promise<AspectRefNode | undefined> {
  const invalidRefMeta = COMPILER_DIAGNOSTIC_CODES["invalid-aspect-reference"];
  const label = origin.kind === "default"
    ? `defaultAspects.${origin.boundary}`
    : `aspectPolicies "${origin.policyId}" (${origin.target})`;
  const provenance: Pick<AspectRefNode, "binding" | "declaredBy" | "policyId"> =
    origin.kind === "default"
      ? { binding: "default", declaredBy: "defaultAspects" }
      : { binding: "policy", declaredBy: "aspectPolicies", policyId: origin.policyId };

  const name = spec.name.trim();
  const from = spec.from.trim();
  if (!name || !from) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: invalidRefMeta?.code ?? "SC4011",
      ...(invalidRefMeta ? { docsUrl: invalidRefMeta.docsUrl } : {}),
      file: "supacloud.config.ts",
      message: `${label} entry requires non-empty static name and from specifier.`,
      suggestion: "Specify { name: \"otelAspect\", from: \"./src/aspects/otel.ts\" }.",
    });
    return undefined;
  }

  if (!isLocalAspectSpecifier(from)) {
    return {
      name,
      expression: name,
      importModule: from,
      ...provenance,
    };
  }

  const projectRoot = dirname(rootDir);
  const resolved = resolveExistingLocalFile(projectRoot, rootDir, from);
  if (!resolved) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: invalidRefMeta?.code ?? "SC4011",
      ...(invalidRefMeta ? { docsUrl: invalidRefMeta.docsUrl } : {}),
      file: "supacloud.config.ts",
      message: `${label} aspect "${name}" module "${from}" does not exist inside project root.`,
      suggestion: origin.kind === "default"
        ? "Check the file path in supacloud.config.ts defaultAspects."
        : `Check the file path for aspectPolicies "${origin.policyId}" in supacloud.config.ts.`,
    });
    return undefined;
  }

  const exported = await fileExportsSymbol(resolved, name);
  if (!exported) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: invalidRefMeta?.code ?? "SC4011",
      ...(invalidRefMeta ? { docsUrl: invalidRefMeta.docsUrl } : {}),
      file: origin.kind === "policy"
        ? "supacloud.config.ts"
        : relative(rootDir, resolved).split(sep).join("/"),
      message: `${label} module "${from}" does not export static aspect "${name}".`,
      suggestion: `Export \`${name}\` from "${from}" or update ${label} in supacloud.config.ts.`,
    });
    return undefined;
  }

  const relToRoot = relative(rootDir, resolved).split(sep).join("/");
  return {
    name,
    expression: name,
    file: relToRoot,
    importPath: relToRoot.replace(/\.(ts|tsx|js|mts|cts)$/, ""),
    ...provenance,
  };
}

interface ResolvedPolicyEntry {
  readonly policy: AspectPolicyConfig;
  readonly ref: AspectRefNode;
}

function weaveAspects(
  defaults: readonly AspectRefNode[],
  matchedPolicies: readonly ResolvedPolicyEntry[],
  explicit: readonly AspectRefNode[] | undefined,
  skips: readonly AspectSkipNode[] | undefined,
  configuredNames: ReadonlySet<string>,
  diagnostics: Diagnostic[],
  ownerLabel: string,
  fallbackFile: string,
): AspectRefNode[] | undefined {
  const skipSet = new Set<string>();
  for (const skip of skips ?? []) {
    skipSet.add(skip.name);
    if (!configuredNames.has(skip.name)) {
      diagnostics.push({
        severity: "warn",
        code: "unknown-skip-aspect",
        errorCode: "SC4032",
        file: skip.file ?? fallbackFile,
        ...(skip.line === undefined ? {} : { line: skip.line }),
        message: `${ownerLabel} declares skipAspects for "${skip.name}", which is not configured in defaultAspects or aspectPolicies.`,
        suggestion: "Remove obsolete skipAspects entries or verify the aspect name in supacloud.config.ts.",
        fix: {
          type: "remove_obsolete_skip_aspect",
          targetFile: skip.file ?? fallbackFile,
          aspect: skip.name,
        },
      });
    }
  }

  const conflictMeta = COMPILER_DIAGNOSTIC_CODES["aspect-policy-conflict"];
  const seenPolicyByAspect = new Map<string, string>();
  for (const entry of matchedPolicies) {
    if (skipSet.has(entry.ref.name)) continue;
    const firstPolicyId = seenPolicyByAspect.get(entry.ref.name);
    if (firstPolicyId !== undefined) {
      diagnostics.push({
        severity: "error",
        code: "aspect-policy-conflict",
        errorCode: conflictMeta?.code ?? "SC4033",
        ...(conflictMeta ? { docsUrl: conflictMeta.docsUrl } : {}),
        file: "supacloud.config.ts",
        message: `${ownerLabel} matched conflicting aspectPolicies "${firstPolicyId}" and "${entry.policy.id}" that both weave aspect "${entry.ref.name}".`,
        suggestion: `Narrow match selectors on aspectPolicies "${firstPolicyId}" and "${entry.policy.id}" in supacloud.config.ts so at most one policy weaves "${entry.ref.name}" onto ${ownerLabel}, or consolidate them into a single policy.`,
        fix: {
          type: "remove_aspect_policy",
          targetFile: "supacloud.config.ts",
          policyId: entry.policy.id,
        },
      });
    } else {
      seenPolicyByAspect.set(entry.ref.name, entry.policy.id);
    }
  }

  const explicitNames = new Set((explicit ?? []).map((item) => item.name));
  const prependedDefaults = defaults.filter((ref) => !skipSet.has(ref.name) && !explicitNames.has(ref.name));
  const defaultWovenNames = new Set(prependedDefaults.map((ref) => ref.name));
  const prependedPolicies = matchedPolicies
    .map((entry) => entry.ref)
    .filter((ref) => !skipSet.has(ref.name) && !explicitNames.has(ref.name) && !defaultWovenNames.has(ref.name));
  const combined = [...prependedDefaults, ...prependedPolicies, ...(explicit ?? [])];
  return combined.length > 0 ? combined : undefined;
}

/**
 * Statically weaves configured `defaultAspects` and declarative `aspectPolicies`
 * into route, command, and job boundaries (`defaultAspects` -> `aspectPolicies` -> explicit)
 * while honoring explicit `skipAspects: [{ name, reason }]` and detecting policy conflicts (`SC4033`).
 * Zero runtime reflection or pointcut scanning; results emit directly into
 * `generated/application.ts` and `executionPlan`.
 */
export async function resolveDefaultAspects(
  graph: ApplicationGraph,
  defaultAspects: DefaultAspectsConfig | undefined,
  rootDir: string,
  aspectPolicies?: readonly AspectPolicyConfig[],
): Promise<{ graph: ApplicationGraph; diagnostics: Diagnostic[] }> {
  const diagnostics: Diagnostic[] = [];
  const routeSpecs = defaultAspects?.route ?? [];
  const commandSpecs = defaultAspects?.command ?? [];
  const jobSpecs = defaultAspects?.job ?? [];
  const policies = aspectPolicies ?? [];

  const hasAnySkip = graph.modules.some((mod) =>
    mod.controllers.some((c) => c.routes.some((r) => (r.skipAspects?.length ?? 0) > 0))
    || mod.commands.some((cmd) => (cmd.skipAspects?.length ?? 0) > 0)
    || (mod.jobs ?? []).some((job) => (job.skipAspects?.length ?? 0) > 0),
  );

  if (
    routeSpecs.length === 0
    && commandSpecs.length === 0
    && jobSpecs.length === 0
    && policies.length === 0
    && !hasAnySkip
  ) {
    return { graph, diagnostics };
  }

  const resolvedRouteDefaults: AspectRefNode[] = [];
  for (const spec of routeSpecs) {
    const ref = await resolveSpecToAspectRef(spec, { kind: "default", boundary: "route" }, rootDir, diagnostics);
    if (ref) resolvedRouteDefaults.push(ref);
  }
  const resolvedCommandDefaults: AspectRefNode[] = [];
  for (const spec of commandSpecs) {
    const ref = await resolveSpecToAspectRef(spec, { kind: "default", boundary: "command" }, rootDir, diagnostics);
    if (ref) resolvedCommandDefaults.push(ref);
  }
  const resolvedJobDefaults: AspectRefNode[] = [];
  for (const spec of jobSpecs) {
    const ref = await resolveSpecToAspectRef(spec, { kind: "default", boundary: "job" }, rootDir, diagnostics);
    if (ref) resolvedJobDefaults.push(ref);
  }

  const resolvedPolicies: ResolvedPolicyEntry[] = [];
  for (const policy of policies) {
    const ref = await resolveSpecToAspectRef(
      policy.aspect,
      { kind: "policy", policyId: policy.id.trim(), target: policy.target },
      rootDir,
      diagnostics,
    );
    if (ref) {
      resolvedPolicies.push({ policy, ref });
    }
  }

  const configuredNamesForTarget = (
    target: AspectPolicyTarget,
    defaultSpecs: readonly StaticAspectRefSpec[],
  ): Set<string> => {
    const names = new Set(defaultSpecs.map((s) => s.name.trim()).filter(Boolean));
    for (const policy of policies) {
      if (policy.target === target) {
        const trimmed = policy.aspect.name.trim();
        if (trimmed) names.add(trimmed);
      }
    }
    return names;
  };

  const routeConfiguredNames = configuredNamesForTarget("route", routeSpecs);
  const commandConfiguredNames = configuredNamesForTarget("command", commandSpecs);
  const jobConfiguredNames = configuredNamesForTarget("job", jobSpecs);

  const modules = graph.modules.map((mod) => {
    const moduleTags = mod.tags ?? [];
    return {
      ...mod,
      controllers: mod.controllers.map((ctrl) => ({
        ...ctrl,
        routes: ctrl.routes.map((route) => {
          const operationName = `${route.method} ${joinRoutePaths(ctrl.path, route.path)}`;
          const matchedPolicies = resolvedPolicies.filter((entry) =>
            matchesAspectPolicy(entry.policy, {
              target: "route",
              moduleName: mod.name,
              moduleTags,
              operationName,
            }),
          );
          const woven = weaveAspects(
            resolvedRouteDefaults,
            matchedPolicies,
            route.aspects,
            route.skipAspects,
            routeConfiguredNames,
            diagnostics,
            `route ${operationName}`,
            ctrl.file,
          );
          return {
            ...route,
            ...(woven === undefined ? {} : { aspects: woven }),
          };
        }),
      })),
      commands: mod.commands.map((cmd) => {
        const matchedPolicies = resolvedPolicies.filter((entry) =>
          matchesAspectPolicy(entry.policy, {
            target: "command",
            moduleName: mod.name,
            moduleTags,
            operationName: cmd.name,
          }),
        );
        const woven = weaveAspects(
          resolvedCommandDefaults,
          matchedPolicies,
          cmd.aspects,
          cmd.skipAspects,
          commandConfiguredNames,
          diagnostics,
          `command ${cmd.name}`,
          cmd.file ?? mod.file,
        );
        return {
          ...cmd,
          ...(woven === undefined ? {} : { aspects: woven }),
        };
      }),
      ...(mod.jobs === undefined
        ? {}
        : {
            jobs: mod.jobs.map((job) => {
              const matchedPolicies = resolvedPolicies.filter((entry) =>
                matchesAspectPolicy(entry.policy, {
                  target: "job",
                  moduleName: mod.name,
                  moduleTags,
                  operationName: job.name,
                }),
              );
              const woven = weaveAspects(
                resolvedJobDefaults,
                matchedPolicies,
                job.aspects,
                job.skipAspects,
                jobConfiguredNames,
                diagnostics,
                `job ${job.name}`,
                mod.file,
              );
              return {
                ...job,
                ...(woven === undefined ? {} : { aspects: woven }),
              };
            }),
          }),
    };
  });

  return {
    graph: {
      ...graph,
      modules,
    },
    diagnostics,
  };
}
