/**
 * Symbol-level inbound architectural visibility contract (`Metalama.Extensions.Architecture`
 * `CanOnlyBeUsedFrom` / `InternalsVisibleTo` / `ReferenceKinds` parity -> enforced by `SC4257`).
 */
import * as ts from "@supacloud/db/typescript";
import {
  classifyModuleProviderBoundaryRole,
  scanSourceSymbolReferenceKindsSync,
  type ArchitectureReferenceKind,
  type InternalBoundaryRole,
} from "./architecture-reference-predicates";
import { collectModuleConsumers, collectModuleWovenAspects, dependencyFlags, resolveDependency } from "./di-resolution";
import type {
  ApplicationGraph,
  Diagnostic,
  DiagnosticFix,
  InternalVisibilityContract,
  ModuleNode,
  Scope,
} from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

const VALID_BOUNDARY_ROLES = new Set<InternalBoundaryRole>([
  "controller",
  "command",
  "job",
  "provider",
  "aspect",
]);

const VALID_REFERENCE_KINDS = new Set<ArchitectureReferenceKind>([
  "module-import",
  "di-inject",
  "value-import",
  "type-import",
  "new-instantiation",
  "inheritance",
]);

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function propNameOf(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function getObjProp(obj: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && propNameOf(prop.name) === key) {
      return unwrapExpr(prop.initializer);
    }
  }
  return undefined;
}

function readStringProp(obj: ts.ObjectLiteralExpression, key: string): string | undefined {
  const val = getObjProp(obj, key);
  if (val && (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val))) {
    return val.text;
  }
  return undefined;
}

function readStringArrayProp(obj: ts.ObjectLiteralExpression, key: string): string[] | undefined {
  const val = getObjProp(obj, key);
  if (!val || !ts.isArrayLiteralExpression(val)) return undefined;
  const items: string[] = [];
  for (const el of val.elements) {
    if (ts.isSpreadElement(el)) continue;
    const unwrapped = unwrapExpr(el);
    if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
      const trimmed = unwrapped.text.trim();
      if (trimmed.length > 0) items.push(trimmed);
    }
  }
  return items;
}

export function parseInternalVisibilityExpression(
  expr: ts.Expression | undefined,
): InternalVisibilityContract | undefined {
  if (!expr) return undefined;
  const unwrapped = unwrapExpr(expr);
  if (unwrapped.kind === ts.SyntaxKind.FalseKeyword) return undefined;
  if (unwrapped.kind === ts.SyntaxKind.TrueKeyword) return {};
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    const reason = unwrapped.text.trim();
    return reason.length > 0 ? { reason } : {};
  }
  if (ts.isObjectLiteralExpression(unwrapped)) {
    const reason = readStringProp(unwrapped, "reason")?.trim();
    const allowModules = readStringArrayProp(unwrapped, "allowModules");
    const allowTags = readStringArrayProp(unwrapped, "allowTags");
    const rawBoundaries = readStringArrayProp(unwrapped, "allowBoundaries");
    const allowBoundaries = rawBoundaries?.filter((b): b is InternalBoundaryRole =>
      VALID_BOUNDARY_ROLES.has(b as InternalBoundaryRole),
    );
    const rawRefKinds = readStringArrayProp(unwrapped, "allowReferenceKinds");
    const allowReferenceKinds = rawRefKinds?.filter((k): k is ArchitectureReferenceKind =>
      VALID_REFERENCE_KINDS.has(k as ArchitectureReferenceKind),
    );
    return {
      ...(reason && reason.length > 0 ? { reason } : {}),
      ...(allowModules && allowModules.length > 0 ? { allowModules } : {}),
      ...(allowTags && allowTags.length > 0 ? { allowTags } : {}),
      ...(allowBoundaries && allowBoundaries.length > 0 ? { allowBoundaries } : {}),
      ...(allowReferenceKinds && allowReferenceKinds.length > 0 ? { allowReferenceKinds } : {}),
    };
  }
  return undefined;
}

export function extractInternalVisibilityFromMetaObject(
  metaObj: ts.ObjectLiteralExpression | undefined,
  propName = "internal",
): InternalVisibilityContract | undefined {
  if (!metaObj) return undefined;
  return parseInternalVisibilityExpression(getObjProp(metaObj, propName));
}

function extractJsDocInternalTag(node: ts.Node): InternalVisibilityContract | undefined {
  const tags = ts.getJSDocTags(node);
  for (const tag of tags) {
    if (tag.tagName.text === "internal") {
      const commentVal: unknown = tag.comment;
      const rawComment = typeof commentVal === "string"
        ? commentVal.trim()
        : Array.isArray(commentVal)
          ? commentVal.map((part: { readonly text?: string }) => part.text ?? "").join("").trim()
          : "";
      return rawComment.length > 0 ? { reason: rawComment } : {};
    }
  }
  return undefined;
}

/**
 * Extracts `@Internal(...)`, `@Injectable({ internal })`, or JSDoc `@internal`
 * visibility contract from a class declaration.
 */
export function extractInternalVisibilityFromClass(
  cls: ts.ClassDeclaration,
): InternalVisibilityContract | undefined {
  const decorators = ts.canHaveDecorators(cls) ? (ts.getDecorators(cls) ?? []) : [];
  for (const dec of decorators) {
    const expr = dec.expression;
    if (ts.isIdentifier(expr) && expr.text === "Internal") {
      return {};
    }
    if (ts.isCallExpression(expr)) {
      const callee = expr.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      if (name === "Internal") {
        if (expr.arguments.length === 0) return {};
        return parseInternalVisibilityExpression(expr.arguments[0]) ?? {};
      }
      if ((name === "Injectable" || name === "Controller" || name === "Command" || name === "Job") && expr.arguments[0]) {
        const arg0 = unwrapExpr(expr.arguments[0]);
        if (ts.isObjectLiteralExpression(arg0)) {
          const fromDecorator = extractInternalVisibilityFromMetaObject(arg0, "internal");
          if (fromDecorator !== undefined) return fromDecorator;
        }
      }
    }
  }
  return extractJsDocInternalTag(cls);
}

function normalizeDirOf(filePath: string | undefined): string {
  if (!filePath) return "";
  const norm = filePath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^src\//, "");
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? "" : norm.slice(0, idx);
}

function isSameFeatureDirectory(moduleFile: string | undefined, targetFile: string | undefined): boolean {
  const modDir = normalizeDirOf(moduleFile);
  const targetDir = normalizeDirOf(targetFile);
  if (!modDir || !targetDir) return modDir === targetDir;
  return targetDir === modDir || targetDir.startsWith(`${modDir}/`);
}

function isConsumerModuleAuthorized(
  consumer: ModuleNode,
  contract: InternalVisibilityContract,
): boolean {
  if (contract.allowModules && contract.allowModules.length > 0) {
    if (
      contract.allowModules.includes("*")
      || contract.allowModules.includes(consumer.name)
      || contract.allowModules.includes(consumer.className)
    ) {
      return true;
    }
  }
  if (contract.allowTags && contract.allowTags.length > 0) {
    const consumerTags = consumer.tags ?? [];
    if (consumerTags.some((tag) => contract.allowTags!.includes(tag))) {
      return true;
    }
  }
  return false;
}

function formatAllowedClause(contract: InternalVisibilityContract, ownerModuleLabel: string): string {
  const parts: string[] = [`owning module "${ownerModuleLabel}"`];
  if (contract.allowModules && contract.allowModules.length > 0) {
    parts.push(`allowModules: [${contract.allowModules.map((m) => JSON.stringify(m)).join(", ")}]`);
  }
  if (contract.allowTags && contract.allowTags.length > 0) {
    parts.push(`allowTags: [${contract.allowTags.map((t) => JSON.stringify(t)).join(", ")}]`);
  }
  if (contract.allowBoundaries && contract.allowBoundaries.length > 0) {
    parts.push(`allowBoundaries: [${contract.allowBoundaries.map((b) => JSON.stringify(b)).join(", ")}]`);
  }
  if (contract.allowReferenceKinds && contract.allowReferenceKinds.length > 0) {
    parts.push(`allowReferenceKinds: [${contract.allowReferenceKinds.map((k) => JSON.stringify(k)).join(", ")}]`);
  }
  return parts.join(" / ");
}

/**
 * Enforces `SC4257` (`internal-dependency-usage`) across cross-module DI providers,
 * intra-module boundary roles (`allowBoundaries`), `ReferenceKinds` (`allowReferenceKinds`),
 * static aspects, and cross-feature `@Internal` controllers/commands/jobs.
 */
export function validateInternalDependencies(
  graph: ApplicationGraph,
  docsPrefix: string,
  sourceFiles?: ReadonlyArray<{ readonly file: string; readonly content: string }>,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const docsUrl = `${docsPrefix}SC4257`;
  const reported = new Set<string>();

  const emitViolation = (
    pairKey: string,
    message: string,
    suggestion: string,
    file: string,
    line?: number,
  ): void => {
    if (reported.has(pairKey)) return;
    reported.add(pairKey);
    diagnostics.push({
      severity: "error",
      code: "internal-dependency-usage",
      errorCode: "SC4257",
      docsUrl,
      file,
      ...(line !== undefined ? { line } : {}),
      message,
      suggestion,
    });
  };

  const restrictedRefSymbols = new Map<
    string,
    {
      readonly ownerMod: ModuleNode;
      readonly contract: InternalVisibilityContract;
    }
  >();
  for (const mod of graph.modules) {
    for (const prov of mod.providers) {
      if (prov.internal?.allowReferenceKinds && prov.internal.allowReferenceKinds.length > 0) {
        restrictedRefSymbols.set(prov.useClass ?? prov.token, { ownerMod: mod, contract: prov.internal });
      }
    }
  }

  for (const consumer of graph.modules) {
    if (consumer.className === "SupaCloudRootProviders") continue;

    const checkInternalDep = (
      token: string,
      scope: Scope,
      flags: { self?: boolean; skipSelf?: boolean },
      callerBoundary: InternalBoundaryRole,
      callerLabel: string,
      ownerFile: string,
      ownerLine?: number,
    ): void => {
      const res = resolveDependency(graph, consumer, token, scope, flags);
      if (res.kind !== "provider") return;
      const targetProv = res.target.provider;
      const targetMod = res.target.module;
      const contract = targetProv.internal;
      if (!contract) return;

      const ownerLabel = targetMod.className === "SupaCloudRootProviders"
        ? (normalizeDirOf(targetProv.file) || "root")
        : targetMod.name;
      const reasonSuffix = contract.reason ? ` (${contract.reason})` : "";

      // 1. Intra-module & cross-module boundary-role check (`allowBoundaries`)
      if (
        contract.allowBoundaries
        && contract.allowBoundaries.length > 0
        && !contract.allowBoundaries.includes(callerBoundary)
      ) {
        emitViolation(
          `prov-role:${consumer.name}:${callerLabel}->${targetProv.token}`,
          `${callerLabel} (${callerBoundary}) in module "${consumer.name}" injects @Internal provider "${targetProv.token}"${reasonSuffix}, which restricts consumption to boundary roles [${contract.allowBoundaries.map((b) => JSON.stringify(b)).join(", ")}].`,
          `Route this operation through an authorized ${contract.allowBoundaries.join(" or ")} boundary, or add ${JSON.stringify(callerBoundary)} to @Internal({ allowBoundaries }).`,
          ownerFile,
          ownerLine,
        );
        return;
      }

      // 2. ReferenceKind check (`allowReferenceKinds`) on DI injection
      if (
        contract.allowReferenceKinds
        && contract.allowReferenceKinds.length > 0
        && !contract.allowReferenceKinds.includes("di-inject")
      ) {
        emitViolation(
          `prov-refkind:${consumer.name}:${callerLabel}->${targetProv.token}`,
          `${callerLabel} in module "${consumer.name}" injects @Internal provider "${targetProv.token}"${reasonSuffix} via DI, which restricts reference kinds to [${contract.allowReferenceKinds.map((k) => JSON.stringify(k)).join(", ")}].`,
          `Reference "${targetProv.token}" only via [${contract.allowReferenceKinds.join(", ")}] or include "di-inject" in allowReferenceKinds.`,
          ownerFile,
          ownerLine,
        );
        return;
      }

      // 3. Cross-module visibility check (`allowModules` / `allowTags`)
      const isSameModule =
        targetMod.name === consumer.name
        || (targetMod.className === "SupaCloudRootProviders"
          && isSameFeatureDirectory(consumer.file, targetProv.file));
      if (isSameModule || isConsumerModuleAuthorized(consumer, contract)) {
        return;
      }

      emitViolation(
        `prov:${consumer.name}->${targetProv.token}`,
        `Module "${consumer.name}" injects @Internal provider "${targetProv.token}"${reasonSuffix} owned by "${ownerLabel}". Cross-module access is restricted to ${formatAllowedClause(contract, ownerLabel)}.`,
        `Consume "${ownerLabel}" through its public non-@Internal facade/port, or authorize "${consumer.name}" via @Internal({ allowModules: [${JSON.stringify(consumer.name)}] }).`,
        ownerFile,
        ownerLine,
      );
    };

    for (const prov of consumer.providers) {
      const clsOrToken = prov.useClass ?? prov.token;
      const role = classifyModuleProviderBoundaryRole(consumer, clsOrToken);
      const label = role === "command"
        ? `Command "${clsOrToken}"`
        : role === "job"
          ? `Job "${clsOrToken}"`
          : `Provider "${prov.token}"`;
      for (const [idx, dep] of prov.deps.entries()) {
        checkInternalDep(dep, prov.scope, dependencyFlags(prov, dep, idx), role, label, prov.file, prov.line);
      }
      if (prov.useExisting) {
        checkInternalDep(prov.useExisting, prov.scope, {}, role, label, prov.file, prov.line);
      }
    }

    for (const ctrl of consumer.controllers) {
      const label = `Controller "${ctrl.className}"`;
      for (const [idx, dep] of ctrl.deps.entries()) {
        checkInternalDep(dep, ctrl.scope, dependencyFlags(ctrl, dep, idx), "controller", label, ctrl.file, undefined);
      }
    }

    for (const aspect of collectModuleWovenAspects(consumer)) {
      const aspectScope = aspect.diScope ?? "application";
      for (const [idx, dep] of (aspect.deps ?? []).entries()) {
        checkInternalDep(
          dep,
          aspectScope,
          dependencyFlags({ dependencyOptions: aspect.dependencyOptions }, dep, idx),
          "aspect",
          `Aspect "${aspect.name}"`,
          consumer.file,
          consumer.line,
        );
      }
      const contract = aspect.internal;
      if (!contract) continue;

      if (contract.allowBoundaries && contract.allowBoundaries.length > 0) {
        const wovenOnControllerRoute = consumer.controllers.some((c) =>
          (c.aspects ?? []).some((a) => a.name === aspect.name)
          || c.routes.some((r) => (r.aspects ?? []).some((a) => a.name === aspect.name)),
        );
        const wovenOnCommand = consumer.commands.some((c) => (c.aspects ?? []).some((a) => a.name === aspect.name));
        const wovenOnJob = (consumer.jobs ?? []).some((j) => (j.aspects ?? []).some((a) => a.name === aspect.name));
        const violatedRoles: InternalBoundaryRole[] = [];
        if (wovenOnControllerRoute && !contract.allowBoundaries.includes("controller")) violatedRoles.push("controller");
        if (wovenOnCommand && !contract.allowBoundaries.includes("command")) violatedRoles.push("command");
        if (wovenOnJob && !contract.allowBoundaries.includes("job")) violatedRoles.push("job");
        for (const badRole of violatedRoles) {
          const reasonSuffix = contract.reason ? ` (${contract.reason})` : "";
          emitViolation(
            `asp-role:${consumer.name}:${badRole}->${aspect.name}`,
            `Module "${consumer.name}" weaves @Internal static aspect "${aspect.name}"${reasonSuffix} onto ${badRole} boundary, but allowBoundaries restricts weaving to [${contract.allowBoundaries.map((b) => JSON.stringify(b)).join(", ")}].`,
            `Weave "${aspect.name}" only onto [${contract.allowBoundaries.join(", ")}] boundaries or widen internal.allowBoundaries.`,
            consumer.file,
            consumer.line,
          );
        }
      }

      const aspectLocalFile = aspect.file ?? (aspect.importPath ? `${aspect.importPath}.ts` : undefined);
      const isSameSliceAspect = aspect.importModule === undefined && isSameFeatureDirectory(consumer.file, aspectLocalFile);
      if (isSameSliceAspect || isConsumerModuleAuthorized(consumer, contract)) continue;

      const ownerLabel = aspect.importModule ?? (normalizeDirOf(aspectLocalFile) || "internal");
      const reasonSuffix = contract.reason ? ` (${contract.reason})` : "";
      emitViolation(
        `asp:${consumer.name}->${aspect.name}`,
        `Module "${consumer.name}" weaves @Internal static aspect "${aspect.name}"${reasonSuffix} from "${ownerLabel}". Cross-module weaving is restricted to ${formatAllowedClause(contract, ownerLabel)}.`,
        `Remove "${aspect.name}" from "${consumer.name}" or authorize "${consumer.name}" via internal: { allowModules: [${JSON.stringify(consumer.name)}] }.`,
        consumer.file,
        consumer.line,
      );
    }

    const checkOwnedBoundarySymbol = (
      kindLabel: "controller" | "command" | "job",
      symbolName: string,
      contract: InternalVisibilityContract | undefined,
      symbolFile: string | undefined,
      symbolLine: number | undefined,
    ): void => {
      if (!contract) return;
      const hasExplicitAllowlist =
        (contract.allowModules !== undefined && contract.allowModules.length > 0)
        || (contract.allowTags !== undefined && contract.allowTags.length > 0);
      if (!hasExplicitAllowlist) return;
      if (isSameFeatureDirectory(consumer.file, symbolFile) || isConsumerModuleAuthorized(consumer, contract)) {
        return;
      }
      const ownerLabel = normalizeDirOf(symbolFile) || "internal";
      const reasonSuffix = contract.reason ? ` (${contract.reason})` : "";
      emitViolation(
        `${kindLabel}:${consumer.name}->${symbolName}`,
        `Module "${consumer.name}" registers @Internal ${kindLabel} "${symbolName}"${reasonSuffix} across boundaries without matching ${formatAllowedClause(contract, ownerLabel)}.`,
        `Register "${symbolName}" only inside an authorized module or update @Internal({ allowModules }) on "${symbolName}".`,
        consumer.file,
        symbolLine ?? consumer.line,
      );
    };

    for (const ctrl of consumer.controllers) {
      checkOwnedBoundarySymbol("controller", ctrl.className, ctrl.internal, ctrl.file, undefined);
    }
    for (const cmd of consumer.commands) {
      checkOwnedBoundarySymbol("command", cmd.className, cmd.internal, cmd.file, cmd.line);
    }
    for (const job of consumer.jobs ?? []) {
      checkOwnedBoundarySymbol("job", job.className, job.internal, job.file, undefined);
    }
  }

  // 4. Optional source-level ReferenceKinds check (`new-instantiation` / `inheritance`) for @Internal({ allowReferenceKinds })
  if (sourceFiles && sourceFiles.length > 0 && restrictedRefSymbols.size > 0) {
    for (const diag of validateInternalReferenceKindsFromSources(graph, sourceFiles, docsPrefix)) {
      emitViolation(
        `src:${diag.file ?? ""}:${String(diag.line ?? 0)}:${diag.message}`,
        diag.message,
        diag.suggestion ?? "Inject via governed DI or update @Internal({ allowReferenceKinds }).",
        diag.file ?? "",
        diag.line,
      );
    }
  }

  return diagnostics;
}

/**
 * Source-level syntax enforcement for `@Internal({ allowReferenceKinds })` (`SC4257`):
 * detects direct `new Service(...)` instantiation or `extends`/`implements` bypassing DI
 * across governed module files during deep-governance and LSP checks.
 */
export function validateInternalReferenceKindsFromSources(
  graph: ApplicationGraph,
  sourceFiles: ReadonlyArray<{ readonly file: string; readonly content: string }>,
  docsPrefix?: string,
): Diagnostic[] {
  if (sourceFiles.length === 0) return [];
  const restrictedRefSymbols = new Map<
    string,
    {
      readonly ownerMod: ModuleNode;
      readonly contract: InternalVisibilityContract;
    }
  >();
  for (const mod of graph.modules) {
    for (const prov of mod.providers) {
      if (prov.internal?.allowReferenceKinds && prov.internal.allowReferenceKinds.length > 0) {
        restrictedRefSymbols.set(prov.useClass ?? prov.token, { ownerMod: mod, contract: prov.internal });
      }
    }
  }
  if (restrictedRefSymbols.size === 0) return [];

  const docsUrl = docsPrefix
    ? `${docsPrefix}SC4257`
    : (COMPILER_DIAGNOSTIC_CODES["internal-dependency-usage"]?.docsUrl ?? "");
  const symbolSet = new Set(restrictedRefSymbols.keys());
  const sourceMap = new Map(sourceFiles.map((s) => [s.file.replaceAll("\\", "/"), s.content] as const));
  const lookup = (filePath: string): string | undefined => {
    const norm = filePath.replaceAll("\\", "/");
    return (
      sourceMap.get(norm)
      ?? sourceMap.get(norm.replace(/^\.\//, ""))
      ?? [...sourceMap.entries()].find(([k]) => k.endsWith(`/${norm}`) || norm.endsWith(`/${k}`))?.[1]
    );
  };

  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  for (const mod of graph.modules) {
    if (mod.className === "SupaCloudRootProviders") continue;
    const files = new Set<string>([
      mod.file,
      ...mod.providers.map((p) => p.file),
      ...mod.controllers.map((c) => c.file),
      ...mod.commands.map((c) => c.file ?? mod.file),
      ...(mod.jobs ?? []).map((j) => j.file ?? mod.file),
    ]);
    for (const file of files) {
      const content = lookup(file);
      if (!content) continue;
      for (const usage of scanSourceSymbolReferenceKindsSync(file, content, symbolSet, mod)) {
        const target = restrictedRefSymbols.get(usage.symbol);
        if (!target?.contract.allowReferenceKinds) continue;
        if (target.contract.allowReferenceKinds.includes(usage.kind)) continue;
        const dedupKey = `${file}:${String(usage.line)}:${usage.symbol}:${usage.kind}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        const reasonSuffix = target.contract.reason ? ` (${target.contract.reason})` : "";
        const verb = usage.kind === "new-instantiation"
          ? `directly instantiates "new ${usage.symbol}(...)" bypassing DI`
          : `extends or implements "${usage.symbol}"`;
        diagnostics.push({
          severity: "error",
          code: "internal-dependency-usage",
          errorCode: "SC4257",
          docsUrl,
          file,
          line: usage.line,
          message: `Module "${mod.name}" ${verb} on @Internal symbol "${usage.symbol}"${reasonSuffix}, which restricts allowReferenceKinds to [${target.contract.allowReferenceKinds.map((k) => JSON.stringify(k)).join(", ")}].`,
          suggestion: `Inject "${usage.symbol}" via governed DI or update @Internal({ allowReferenceKinds }).`,
        });
      }
    }
  }
  return diagnostics;
}

export function validateExperimentalDependencies(graph: ApplicationGraph, docsPrefix: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const error = (code: string, message: string, file: string, line?: number, suggestion?: string, fix?: DiagnosticFix): void => {
    diagnostics.push({
      severity: "error",
      code,
      errorCode: "SC4039",
      docsUrl: `${docsPrefix}SC4039`,
      message,
      file,
      ...(line !== undefined ? { line } : {}),
      ...(suggestion !== undefined ? { suggestion } : {}),
      ...(fix !== undefined ? { fix } : {}),
    });
  };
  const consumerAllowsExperimental = (
    consumer: ModuleNode,
    identifiers: readonly (string | undefined)[],
  ): boolean => {
    const allow = consumer.allowExperimental;
    if (!allow || allow.length === 0) return false;
    if (allow.includes("*")) return true;
    return identifiers.some((id) => Boolean(id && allow.includes(id)));
  };

  const isAspectConsumedOnlyByExperimentalTargets = (consumer: ModuleNode, aspectName: string): boolean => {
    if (consumer.experimental) return true;
    if ((consumer.aspects ?? []).some((a) => a.name === aspectName)) return false;
    for (const ctrl of consumer.controllers) {
      if ((ctrl.aspects ?? []).some((a) => a.name === aspectName)) return false;
      for (const r of ctrl.routes) {
        if ((r.aspects ?? []).some((a) => a.name === aspectName)) return false;
      }
    }
    let matchedAny = false;
    for (const cmd of consumer.commands) {
      if ((cmd.aspects ?? []).some((a) => a.name === aspectName)) {
        matchedAny = true;
        if (!cmd.experimental) return false;
      }
    }
    for (const job of consumer.jobs ?? []) {
      if ((job.aspects ?? []).some((a) => a.name === aspectName)) {
        matchedAny = true;
        if (!job.experimental) return false;
      }
    }
    return matchedAny;
  };

  const reportedExperimentalPairs = new Set<string>();
  for (const targetModule of graph.modules) {
    if (!targetModule.experimental) continue;
    for (const edge of collectModuleConsumers(graph, targetModule)) {
      const consumer = edge.consumer;
      if (consumer.className === "SupaCloudRootProviders") continue;
      // Viral @Experimental (Metalama [Experimental]): experimental modules may depend on experimental modules.
      if (consumer.experimental) continue;
      if (consumerAllowsExperimental(consumer, [targetModule.name, targetModule.className])) continue;
      const pairKey = `mod:${consumer.name}->${targetModule.name}`;
      if (reportedExperimentalPairs.has(pairKey)) continue;
      reportedExperimentalPairs.add(pairKey);
      error(
        "experimental-dependency-usage",
        `Module "${consumer.name}" depends on experimental module "${targetModule.name}" (${targetModule.experimental}) without opting in via allowExperimental.`,
        consumer.file,
        consumer.line,
        `Add allowExperimental: [${JSON.stringify(targetModule.name)}] to @Module("${consumer.name}") to explicitly opt in.`,
        {
          type: "allow_experimental_dependency",
          targetFile: consumer.file,
          targetModule: consumer.name,
          dependency: targetModule.name,
        },
      );
    }
  }

  for (const consumer of graph.modules) {
    if (consumer.className === "SupaCloudRootProviders") continue;
    const experimentalCommandClasses = new Map<string, string>();
    for (const cmd of consumer.commands) {
      if (cmd.experimental) experimentalCommandClasses.set(cmd.className, cmd.experimental);
    }
    const experimentalJobClasses = new Map<string, string>();
    for (const job of consumer.jobs ?? []) {
      if (job.experimental) experimentalJobClasses.set(job.className, job.experimental);
    }
    const checkExperimentalDep = (
      token: string,
      scope: Scope,
      flags: { self?: boolean; skipSelf?: boolean },
      ownerFile: string,
      ownerLine?: number,
      ownerExperimental?: string,
    ): void => {
      // Viral @Experimental: an experimental module, provider, command, job, or aspect can consume experimental deps.
      if (consumer.experimental || ownerExperimental) return;
      const res = resolveDependency(graph, consumer, token, scope, flags);
      if (res.kind !== "provider") return;
      const targetProv = res.target.provider;
      const targetMod = res.target.module;
      if (!targetProv.experimental) return;
      if (targetMod.name === consumer.name) return;
      if (targetMod.className === "SupaCloudRootProviders" && isSameFeatureDirectory(consumer.file, targetProv.file)) {
        return;
      }
      if (consumerAllowsExperimental(consumer, [targetProv.token, targetProv.useClass, targetMod.name, targetMod.className])) {
        return;
      }
      const pairKey = `prov:${consumer.name}->${targetProv.token}`;
      if (reportedExperimentalPairs.has(pairKey)) return;
      reportedExperimentalPairs.add(pairKey);
      error(
        "experimental-dependency-usage",
        `Module "${consumer.name}" injects experimental provider "${targetProv.token}" (${targetProv.experimental}) from "${targetMod.name}" without opting in via allowExperimental.`,
        ownerFile,
        ownerLine,
        `Add allowExperimental: [${JSON.stringify(targetProv.token)}] to @Module("${consumer.name}") to explicitly opt in.`,
        {
          type: "allow_experimental_dependency",
          targetFile: consumer.file,
          targetModule: consumer.name,
          dependency: targetProv.token,
        },
      );
    };

    for (const owner of [...consumer.providers, ...consumer.controllers]) {
      const ownerLine = "line" in owner ? owner.line : undefined;
      const ownerExperimental =
        "token" in owner
          ? owner.experimental
            ?? experimentalCommandClasses.get(owner.token)
            ?? (owner.useClass ? experimentalCommandClasses.get(owner.useClass) : undefined)
            ?? experimentalJobClasses.get(owner.token)
            ?? (owner.useClass ? experimentalJobClasses.get(owner.useClass) : undefined)
          : undefined;
      for (const [idx, dep] of owner.deps.entries()) {
        checkExperimentalDep(dep, owner.scope, dependencyFlags(owner, dep, idx), owner.file, ownerLine, ownerExperimental);
      }
      if ("useExisting" in owner && owner.useExisting) {
        checkExperimentalDep(owner.useExisting, owner.scope, {}, owner.file, ownerLine, ownerExperimental);
      }
    }

    for (const aspect of collectModuleWovenAspects(consumer)) {
      const aspectScope = aspect.diScope ?? "application";
      for (const [idx, dep] of (aspect.deps ?? []).entries()) {
        checkExperimentalDep(
          dep,
          aspectScope,
          dependencyFlags({ dependencyOptions: aspect.dependencyOptions }, dep, idx),
          consumer.file,
          consumer.line,
          aspect.experimental,
        );
      }
      if (!aspect.experimental) continue;
      if (isAspectConsumedOnlyByExperimentalTargets(consumer, aspect.name)) continue;
      const aspectLocalFile = aspect.file ?? (aspect.importPath ? `${aspect.importPath}.ts` : undefined);
      const isSameModuleAspect = aspect.importModule === undefined && isSameFeatureDirectory(consumer.file, aspectLocalFile);
      if (isSameModuleAspect) continue;
      if (consumerAllowsExperimental(consumer, [aspect.name, aspect.importModule])) continue;
      const pairKey = `asp:${consumer.name}->${aspect.name}`;
      if (reportedExperimentalPairs.has(pairKey)) continue;
      reportedExperimentalPairs.add(pairKey);
      error(
        "experimental-dependency-usage",
        `Module "${consumer.name}" weaves experimental aspect "${aspect.name}" (${aspect.experimental}) without opting in via allowExperimental.`,
        consumer.file,
        consumer.line,
        `Add allowExperimental: [${JSON.stringify(aspect.name)}] to @Module("${consumer.name}") to explicitly opt in.`,
        {
          type: "allow_experimental_dependency",
          targetFile: consumer.file,
          targetModule: consumer.name,
          dependency: aspect.name,
        },
      );
    }
  }

  return diagnostics;
}
