import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { featureTransitionForRoute } from "./feature";
import type {
  ApplicationGraph,
  AspectEligibilityConfig,
  AspectOrderConfig,
  AspectPolicyConfig,
  AspectPolicyTarget,
  AspectRefNode,
  AspectRulesMap,
  AspectSkipNode,
  DefaultAspectsConfig,
  Diagnostic,
  RouteAuth,
  RouteNode,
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
  const bases = [projectRoot, rootDir];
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
  | {
      readonly kind: "policy";
      readonly policyId: string;
      readonly fabricId?: string;
      readonly target: AspectPolicyTarget;
    };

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
    : origin.fabricId
      ? `fabrics "${origin.fabricId}" policy "${origin.policyId}" (${origin.target})`
      : `aspectPolicies "${origin.policyId}" (${origin.target})`;
  const provenance: Pick<AspectRefNode, "binding" | "declaredBy" | "policyId" | "fabricId"> =
    origin.kind === "default"
      ? { binding: "default", declaredBy: "defaultAspects" }
      : origin.fabricId
        ? {
            binding: "policy",
            declaredBy: "fabrics",
            policyId: origin.policyId,
            fabricId: origin.fabricId,
          }
        : {
            binding: "policy",
            declaredBy: "aspectPolicies",
            policyId: origin.policyId,
          };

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
        : `Check the file path for ${label} in supacloud.config.ts.`,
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

type AspectTargetEligibilityContext =
  | {
      readonly kind: "route";
      readonly method: RouteNode["method"];
      readonly auth?: RouteAuth;
      readonly idempotencyRequired: boolean;
      readonly insideTransaction: boolean;
    }
  | {
      readonly kind: "command";
      readonly idempotencyRequired: boolean;
      readonly insideTransaction: boolean;
    }
  | {
      readonly kind: "job";
      readonly idempotencyRequired: boolean;
      readonly insideTransaction: boolean;
    };

function checkSingleEligibilityRule(
  aspectName: string,
  rule: AspectEligibilityConfig,
  targetCtx: AspectTargetEligibilityContext,
  ownerLabel: string,
  file: string,
  diagnostics: Diagnostic[],
): void {
  const ineligibleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-ineligible-target"];
  const report = (reason: string, suggestion: string) => {
    diagnostics.push({
      severity: "error",
      code: "aspect-ineligible-target",
      errorCode: ineligibleMeta?.code ?? "SC4035",
      ...(ineligibleMeta ? { docsUrl: ineligibleMeta.docsUrl } : {}),
      file,
      message: `Aspect "${aspectName}" is ineligible for ${ownerLabel}: ${reason}`,
      suggestion,
    });
  };

  if (rule.allowedTargets && rule.allowedTargets.length > 0 && !rule.allowedTargets.includes(targetCtx.kind)) {
    report(
      `allowedTargets restricts "${aspectName}" to [${rule.allowedTargets.join(", ")}] boundaries.`,
      `Remove "${aspectName}" from ${ownerLabel} or narrow the policy/fabric selector to [${rule.allowedTargets.join(", ")}].`,
    );
    return;
  }

  if (rule.httpMethods && rule.httpMethods.length > 0) {
    if (targetCtx.kind !== "route") {
      report(
        `httpMethods [${rule.httpMethods.join(", ")}] only permits HTTP route boundaries.`,
        `Target "route" instead of "${targetCtx.kind}", or remove httpMethods from "${aspectName}" eligibility.`,
      );
      return;
    }
    if (!rule.httpMethods.includes(targetCtx.method)) {
      report(
        `HTTP method ${targetCtx.method} is not in allowed httpMethods [${rule.httpMethods.join(", ")}].`,
        `Restrict match.operations to ${rule.httpMethods.join("/")} routes or skip "${aspectName}" on ${ownerLabel}.`,
      );
      return;
    }
  }

  if (rule.readOnlyOnly === true) {
    const isReadOnlyRoute =
      targetCtx.kind === "route"
      && (targetCtx.method === "GET" || targetCtx.method === "HEAD" || targetCtx.method === "OPTIONS")
      && !targetCtx.insideTransaction;
    if (!isReadOnlyRoute) {
      report(
        `readOnlyOnly forbids weaving "${aspectName}" onto mutating or non-GET/HEAD boundaries.`,
        `Apply "${aspectName}" only to read-only GET/HEAD routes without transactional command bindings.`,
      );
      return;
    }
  }

  if (rule.forbidInsideTransaction === true && targetCtx.insideTransaction) {
    report(
      `forbidInsideTransaction forbids weaving "${aspectName}" inside a database transaction (transaction: "required").`,
      `Move "${aspectName}" outside transactional @Command boundaries (e.g. to an outer non-transactional route or external command with transaction: "none").`,
    );
    return;
  }

  if (rule.requireIdempotency === true && !targetCtx.idempotencyRequired) {
    report(
      `requireIdempotency requires idempotency: "required" on the target operation.`,
      `Declare idempotency: "required" on ${ownerLabel} before weaving "${aspectName}".`,
    );
    return;
  }

  if (rule.requireAuth === true && targetCtx.kind === "route" && targetCtx.auth === "public") {
    report(
      `requireAuth forbids weaving "${aspectName}" onto an unauthenticated auth: "public" route.`,
      `Require authentication/permission on ${ownerLabel} or narrow the aspect selector to exclude public routes.`,
    );
  }
}

function extractCycleChain(
  remainingIndices: readonly number[],
  edges: ReadonlyMap<number, ReadonlySet<number>>,
  names: readonly string[],
): string {
  const remainingSet = new Set(remainingIndices);
  const start = remainingIndices[0]!;
  const visitedPos = new Map<number, number>();
  const path: number[] = [];
  let current: number | undefined = start;

  while (current !== undefined) {
    const prevIdx = visitedPos.get(current);
    if (prevIdx !== undefined) {
      const cycleSlice = [...path.slice(prevIdx), current];
      return cycleSlice.map((idx) => names[idx]!).join(" -> ");
    }
    visitedPos.set(current, path.length);
    path.push(current);
    const nextCandidates = [...(edges.get(current) ?? [])]
      .filter((n) => remainingSet.has(n))
      .sort((a, b) => a - b);
    current = nextCandidates[0];
  }

  return remainingIndices.map((idx) => names[idx]!).join(" -> ");
}

/**
 * Deterministic Kahn topological sort preserving natural tier/declaration priority
 * (`default -> policy/fabric -> explicit`) via min-index selection whenever multiple
 * aspects have zero remaining predecessors.
 */
function sortAspectsTopologically(
  combined: readonly AspectRefNode[],
  policyOrderByAspect: ReadonlyMap<string, AspectOrderConfig>,
  aspectRules: AspectRulesMap | undefined,
  ownerLabel: string,
  diagnostics: Diagnostic[],
): AspectRefNode[] {
  if (combined.length <= 1) {
    // Still check for self-referential ordering cycle on single aspect
    if (combined.length === 1) {
      const only = combined[0]!;
      const globalOrder = aspectRules?.[only.name];
      const polOrder = policyOrderByAspect.get(only.name);
      const selfLoop =
        (globalOrder?.before?.includes(only.name) ?? false)
        || (globalOrder?.after?.includes(only.name) ?? false)
        || (polOrder?.before?.includes(only.name) ?? false)
        || (polOrder?.after?.includes(only.name) ?? false);
      if (selfLoop) {
        const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
        diagnostics.push({
          severity: "error",
          code: "aspect-order-cycle",
          errorCode: cycleMeta?.code ?? "SC4034",
          ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
          file: "supacloud.config.ts",
          message: `Aspect topological ordering cycle detected on ${ownerLabel}: ${only.name} -> ${only.name}.`,
          suggestion: `Remove self-referential before/after constraint on "${only.name}" in supacloud.config.ts.`,
        });
      }
    }
    return [...combined];
  }

  // Skip topological sort if SC4033 duplicate policy aspects share the same name on this target
  const indexByName = new Map<string, number>();
  for (let i = 0; i < combined.length; i += 1) {
    const name = combined[i]!.name;
    if (indexByName.has(name)) {
      return [...combined];
    }
    indexByName.set(name, i);
  }

  const edges = new Map<number, Set<number>>();
  const inDegree = new Array<number>(combined.length).fill(0);
  let hasAnyEdge = false;
  let selfCycleName: string | undefined;

  const addDirectedEdge = (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx) {
      selfCycleName ??= combined[fromIdx]!.name;
      return;
    }
    let set = edges.get(fromIdx);
    if (!set) {
      set = new Set<number>();
      edges.set(fromIdx, set);
    }
    if (!set.has(toIdx)) {
      set.add(toIdx);
      inDegree[toIdx]! += 1;
      hasAnyEdge = true;
    }
  };

  for (let i = 0; i < combined.length; i += 1) {
    const name = combined[i]!.name;
    const sources: readonly (AspectOrderConfig | undefined)[] = [
      aspectRules?.[name],
      policyOrderByAspect.get(name),
    ];
    for (const src of sources) {
      if (!src) continue;
      for (const targetBefore of src.before ?? []) {
        const j = indexByName.get(targetBefore);
        if (j !== undefined) addDirectedEdge(i, j);
      }
      for (const targetAfter of src.after ?? []) {
        const j = indexByName.get(targetAfter);
        if (j !== undefined) addDirectedEdge(j, i);
      }
    }
  }

  if (selfCycleName !== undefined) {
    const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
    diagnostics.push({
      severity: "error",
      code: "aspect-order-cycle",
      errorCode: cycleMeta?.code ?? "SC4034",
      ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
      file: "supacloud.config.ts",
      message: `Aspect topological ordering cycle detected on ${ownerLabel}: ${selfCycleName} -> ${selfCycleName}.`,
      suggestion: `Remove self-referential before/after constraint on "${selfCycleName}" in supacloud.config.ts.`,
    });
    return [...combined];
  }

  if (!hasAnyEdge) {
    return [...combined];
  }

  const ready: number[] = [];
  for (let i = 0; i < combined.length; i += 1) {
    if (inDegree[i] === 0) ready.push(i);
  }

  const sortedIndices: number[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => a - b);
    const current = ready.shift()!;
    sortedIndices.push(current);
    for (const neighbor of edges.get(current) ?? []) {
      inDegree[neighbor]! -= 1;
      if (inDegree[neighbor] === 0) {
        ready.push(neighbor);
      }
    }
  }

  if (sortedIndices.length < combined.length) {
    const sortedSet = new Set(sortedIndices);
    const remaining = combined
      .map((_, idx) => idx)
      .filter((idx) => !sortedSet.has(idx));
    const names = combined.map((a) => a.name);
    const cycleChain = extractCycleChain(remaining, edges, names);
    const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
    diagnostics.push({
      severity: "error",
      code: "aspect-order-cycle",
      errorCode: cycleMeta?.code ?? "SC4034",
      ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
      file: "supacloud.config.ts",
      message: `Aspect topological ordering cycle detected on ${ownerLabel}: ${cycleChain}.`,
      suggestion: "Break contradictory before/after ordering constraints in aspectRules, aspectPolicies, or fabrics.",
    });
    return [...combined];
  }

  return sortedIndices.map((idx) => combined[idx]!);
}

function validateGlobalAspectRuleCycles(
  aspectRules: AspectRulesMap | undefined,
  diagnostics: Diagnostic[],
): void {
  if (!aspectRules) return;
  const names = Object.keys(aspectRules).sort();
  if (names.length === 0) return;

  // Include referenced aspect names so transitive cycles A -> B -> A are caught even when one side only uses `after`
  const allNamesSet = new Set<string>(names);
  for (const rule of Object.values(aspectRules)) {
    for (const b of rule.before ?? []) allNamesSet.add(b);
    for (const a of rule.after ?? []) allNamesSet.add(a);
  }
  const allNames = [...allNamesSet].sort();
  const idxByName = new Map(allNames.map((n, i) => [n, i]));
  const edges = new Map<number, Set<number>>();
  const inDegree = new Array<number>(allNames.length).fill(0);

  for (const [name, rule] of Object.entries(aspectRules)) {
    const i = idxByName.get(name)!;
    for (const b of rule.before ?? []) {
      const j = idxByName.get(b)!;
      if (i === j) {
        const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
        diagnostics.push({
          severity: "error",
          code: "aspect-order-cycle",
          errorCode: cycleMeta?.code ?? "SC4034",
          ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
          file: "supacloud.config.ts",
          message: `Aspect topological ordering cycle detected in aspectRules: ${name} -> ${name}.`,
          suggestion: `Remove self-referential before/after constraint on "${name}" in aspectRules.`,
        });
        return;
      }
      let set = edges.get(i);
      if (!set) {
        set = new Set();
        edges.set(i, set);
      }
      if (!set.has(j)) {
        set.add(j);
        inDegree[j]! += 1;
      }
    }
    for (const a of rule.after ?? []) {
      const j = idxByName.get(a)!;
      if (i === j) {
        const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
        diagnostics.push({
          severity: "error",
          code: "aspect-order-cycle",
          errorCode: cycleMeta?.code ?? "SC4034",
          ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
          file: "supacloud.config.ts",
          message: `Aspect topological ordering cycle detected in aspectRules: ${name} -> ${name}.`,
          suggestion: `Remove self-referential before/after constraint on "${name}" in aspectRules.`,
        });
        return;
      }
      let set = edges.get(j);
      if (!set) {
        set = new Set();
        edges.set(j, set);
      }
      if (!set.has(i)) {
        set.add(i);
        inDegree[i]! += 1;
      }
    }
  }

  const ready: number[] = [];
  for (let i = 0; i < allNames.length; i += 1) {
    if (inDegree[i] === 0) ready.push(i);
  }
  const visited: number[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => a - b);
    const curr = ready.shift()!;
    visited.push(curr);
    for (const next of edges.get(curr) ?? []) {
      inDegree[next]! -= 1;
      if (inDegree[next] === 0) ready.push(next);
    }
  }

  if (visited.length < allNames.length) {
    const visitedSet = new Set(visited);
    const remaining = allNames.map((_, idx) => idx).filter((idx) => !visitedSet.has(idx));
    const cycleChain = extractCycleChain(remaining, edges, allNames);
    const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
    diagnostics.push({
      severity: "error",
      code: "aspect-order-cycle",
      errorCode: cycleMeta?.code ?? "SC4034",
      ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
      file: "supacloud.config.ts",
      message: `Aspect topological ordering cycle detected in aspectRules: ${cycleChain}.`,
      suggestion: "Break contradictory before/after ordering constraints in supacloud.config.ts aspectRules.",
    });
  }
}

function weaveAspects(
  defaults: readonly AspectRefNode[],
  matchedPolicies: readonly ResolvedPolicyEntry[],
  explicit: readonly AspectRefNode[] | undefined,
  skips: readonly AspectSkipNode[] | undefined,
  configuredNames: ReadonlySet<string>,
  aspectRules: AspectRulesMap | undefined,
  targetCtx: AspectTargetEligibilityContext,
  diagnostics: Diagnostic[],
  ownerLabel: string,
  fallbackFile: string,
  suppressTargetOrderCycles: boolean,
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
        message: `${ownerLabel} declares skipAspects for "${skip.name}", which is not configured in defaultAspects, aspectPolicies, or fabrics.`,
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
        suggestion: `Narrow match selectors on "${firstPolicyId}" and "${entry.policy.id}" in supacloud.config.ts so at most one policy weaves "${entry.ref.name}" onto ${ownerLabel}, or consolidate them into a single policy.`,
        ...(entry.policy.fabricId
          ? {}
          : {
              fix: {
                type: "remove_aspect_policy",
                targetFile: "supacloud.config.ts",
                policyId: entry.policy.id,
              },
            }),
      });
    } else {
      seenPolicyByAspect.set(entry.ref.name, entry.policy.id);
    }
  }

  const explicitNames = new Set((explicit ?? []).map((item) => item.name));
  const prependedDefaults = defaults.filter((ref) => !skipSet.has(ref.name) && !explicitNames.has(ref.name));
  const defaultWovenNames = new Set(prependedDefaults.map((ref) => ref.name));
  const activePolicyEntries = matchedPolicies.filter(
    (entry) => !skipSet.has(entry.ref.name) && !explicitNames.has(entry.ref.name) && !defaultWovenNames.has(entry.ref.name),
  );
  const prependedPolicies = activePolicyEntries.map((entry) => entry.ref);
  const combined = [...prependedDefaults, ...prependedPolicies, ...(explicit ?? [])];
  if (combined.length === 0) return undefined;

  // 1. Verify Metalama-style compile-time target eligibility (`SC4035`)
  const policyByAspect = new Map<string, AspectPolicyConfig>();
  const policyOrderByAspect = new Map<string, AspectOrderConfig>();
  for (const entry of activePolicyEntries) {
    if (!policyByAspect.has(entry.ref.name)) {
      policyByAspect.set(entry.ref.name, entry.policy);
    }
    if (entry.policy.before !== undefined || entry.policy.after !== undefined) {
      policyOrderByAspect.set(entry.ref.name, {
        ...(entry.policy.before !== undefined ? { before: entry.policy.before } : {}),
        ...(entry.policy.after !== undefined ? { after: entry.policy.after } : {}),
      });
    }
  }

  for (const ref of combined) {
    const globalElig = aspectRules?.[ref.name]?.eligibility;
    const pol = policyByAspect.get(ref.name);
    const polElig = pol?.eligibility;
    const diagFile = ref.binding === "explicit" ? fallbackFile : "supacloud.config.ts";
    if (globalElig) {
      checkSingleEligibilityRule(ref.name, globalElig, targetCtx, ownerLabel, diagFile, diagnostics);
    }
    if (polElig) {
      checkSingleEligibilityRule(ref.name, polElig, targetCtx, ownerLabel, "supacloud.config.ts", diagnostics);
    }
  }

  // 2. Apply deterministic Kahn topological sort over `before` / `after` constraints (`SC4034` on cycle)
  const localOrderDiags: Diagnostic[] = [];
  const ordered = sortAspectsTopologically(
    combined,
    policyOrderByAspect,
    aspectRules,
    ownerLabel,
    localOrderDiags,
  );
  if (!suppressTargetOrderCycles) {
    diagnostics.push(...localOrderDiags);
  }
  return ordered;
}

/**
 * Statically weaves configured `defaultAspects`, declarative `aspectPolicies` / `fabrics`,
 * topological `before` / `after` ordering (`SC4034`), and compile-time target `eligibility`
 * guards (`SC4035`) into route, command, and job boundaries while honoring audited
 * `skipAspects: [{ name, reason }]` and detecting policy conflicts (`SC4033`).
 * Zero runtime reflection or pointcut scanning; results emit directly into
 * `generated/application.ts` and `executionPlan`.
 */
export async function resolveDefaultAspects(
  graph: ApplicationGraph,
  defaultAspects: DefaultAspectsConfig | undefined,
  rootDir: string,
  aspectPolicies?: readonly AspectPolicyConfig[],
  aspectRules?: AspectRulesMap,
): Promise<{ graph: ApplicationGraph; diagnostics: Diagnostic[] }> {
  const diagnostics: Diagnostic[] = [];
  const routeSpecs = defaultAspects?.route ?? [];
  const commandSpecs = defaultAspects?.command ?? [];
  const jobSpecs = defaultAspects?.job ?? [];
  const policies = aspectPolicies ?? [];
  const hasAspectRules = aspectRules !== undefined && Object.keys(aspectRules).length > 0;

  if (hasAspectRules) {
    validateGlobalAspectRuleCycles(aspectRules, diagnostics);
  }
  const hasGlobalRuleCycle = diagnostics.some((d) => d.code === "aspect-order-cycle");

  const hasAnySkip = graph.modules.some((mod) =>
    mod.controllers.some((c) => c.routes.some((r) => (r.skipAspects?.length ?? 0) > 0))
    || mod.commands.some((cmd) => (cmd.skipAspects?.length ?? 0) > 0)
    || (mod.jobs ?? []).some((job) => (job.skipAspects?.length ?? 0) > 0),
  );
  const hasAnyExplicitAspect = graph.modules.some((mod) =>
    (mod.aspects?.length ?? 0) > 0
    || mod.controllers.some((c) => c.routes.some((r) => (r.aspects?.length ?? 0) > 0))
    || mod.commands.some((cmd) => (cmd.aspects?.length ?? 0) > 0)
    || (mod.jobs ?? []).some((job) => (job.aspects?.length ?? 0) > 0),
  );

  if (
    routeSpecs.length === 0
    && commandSpecs.length === 0
    && jobSpecs.length === 0
    && policies.length === 0
    && !hasAnySkip
    && !(hasAspectRules && hasAnyExplicitAspect)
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
      {
        kind: "policy",
        policyId: policy.id.trim(),
        ...(policy.fabricId !== undefined ? { fabricId: policy.fabricId } : {}),
        target: policy.target,
      },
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
          const featureTransition = featureTransitionForRoute(mod, ctrl, route);
          const effectiveCommandRef = route.command ?? featureTransition?.command;
          const boundCommand = effectiveCommandRef === undefined
            ? undefined
            : mod.commands.find((c) => c.className === effectiveCommandRef || c.name === effectiveCommandRef);
          const targetCtx: AspectTargetEligibilityContext = {
            kind: "route",
            method: route.method,
            ...(route.auth !== undefined ? { auth: route.auth } : {}),
            idempotencyRequired:
              route.idempotency === "required"
              || featureTransition?.idempotency === "required"
              || boundCommand?.idempotency === "required",
            insideTransaction:
              route.command !== undefined && boundCommand?.transaction === "required",
          };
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
            aspectRules,
            targetCtx,
            diagnostics,
            `route ${operationName}`,
            ctrl.file,
            hasGlobalRuleCycle,
          );
          return {
            ...route,
            ...(woven === undefined ? {} : { aspects: woven }),
          };
        }),
      })),
      commands: mod.commands.map((cmd) => {
        const targetCtx: AspectTargetEligibilityContext = {
          kind: "command",
          idempotencyRequired: cmd.idempotency === "required",
          insideTransaction:
            cmd.transaction === "required"
            || (cmd.branches?.some((b) => b.transaction === "required") ?? false),
        };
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
          aspectRules,
          targetCtx,
          diagnostics,
          `command ${cmd.name}`,
          cmd.file ?? mod.file,
          hasGlobalRuleCycle,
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
              const targetCtx: AspectTargetEligibilityContext = {
                kind: "job",
                idempotencyRequired: job.idempotency === "required",
                insideTransaction: false,
              };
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
                aspectRules,
                targetCtx,
                diagnostics,
                `job ${job.name}`,
                mod.file,
                hasGlobalRuleCycle,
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
