/**
 * Symbol-level inbound architectural visibility contract (`Metalama.Extensions.Architecture`
 * `CanOnlyBeUsedFrom` / `InternalsVisibleTo` parity -> enforced by `SC4257`).
 */
import * as ts from "@supacloud/db/typescript";
import { collectModuleWovenAspects, dependencyFlags, resolveDependency } from "./di-resolution";
import type {
  ApplicationGraph,
  Diagnostic,
  InternalVisibilityContract,
  ModuleNode,
  Scope,
} from "./types";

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
    return {
      ...(reason && reason.length > 0 ? { reason } : {}),
      ...(allowModules && allowModules.length > 0 ? { allowModules } : {}),
      ...(allowTags && allowTags.length > 0 ? { allowTags } : {}),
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

function isConsumerAuthorized(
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
  return parts.join(" or ");
}

/**
 * Enforces `SC4257` (`internal-dependency-usage`) across cross-module DI providers,
 * static aspects, and cross-feature `@Internal` controllers/commands/jobs.
 */
export function validateInternalDependencies(
  graph: ApplicationGraph,
  docsPrefix: string,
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

  for (const consumer of graph.modules) {
    if (consumer.className === "SupaCloudRootProviders") continue;

    const checkInternalDep = (
      token: string,
      scope: Scope,
      flags: { self?: boolean; skipSelf?: boolean },
      ownerFile: string,
      ownerLine?: number,
    ): void => {
      const res = resolveDependency(graph, consumer, token, scope, flags);
      if (res.kind !== "provider") return;
      const targetProv = res.target.provider;
      const targetMod = res.target.module;
      const contract = targetProv.internal;
      if (!contract) return;
      if (targetMod.name === consumer.name) return;
      if (
        targetMod.className === "SupaCloudRootProviders"
        && isSameFeatureDirectory(consumer.file, targetProv.file)
      ) {
        return;
      }
      if (isConsumerAuthorized(consumer, contract)) return;

      const ownerLabel = targetMod.className === "SupaCloudRootProviders"
        ? (normalizeDirOf(targetProv.file) || "root")
        : targetMod.name;
      const reasonSuffix = contract.reason ? ` (${contract.reason})` : "";
      emitViolation(
        `prov:${consumer.name}->${targetProv.token}`,
        `Module "${consumer.name}" injects @Internal provider "${targetProv.token}"${reasonSuffix} owned by "${ownerLabel}". Cross-module access is restricted to ${formatAllowedClause(contract, ownerLabel)}.`,
        `Consume "${ownerLabel}" through its public non-@Internal facade/port, or authorize "${consumer.name}" via @Internal({ allowModules: [${JSON.stringify(consumer.name)}] }).`,
        ownerFile,
        ownerLine,
      );
    };

    for (const owner of [...consumer.providers, ...consumer.controllers]) {
      const ownerLine = "line" in owner ? owner.line : undefined;
      for (const [idx, dep] of owner.deps.entries()) {
        checkInternalDep(dep, owner.scope, dependencyFlags(owner, dep, idx), owner.file, ownerLine);
      }
      if ("useExisting" in owner && owner.useExisting) {
        checkInternalDep(owner.useExisting, owner.scope, {}, owner.file, ownerLine);
      }
    }

    for (const aspect of collectModuleWovenAspects(consumer)) {
      const aspectScope = aspect.diScope ?? "application";
      for (const [idx, dep] of (aspect.deps ?? []).entries()) {
        checkInternalDep(
          dep,
          aspectScope,
          dependencyFlags({ dependencyOptions: aspect.dependencyOptions }, dep, idx),
          consumer.file,
          consumer.line,
        );
      }
      const contract = aspect.internal;
      if (!contract) continue;
      const aspectLocalFile = aspect.file ?? (aspect.importPath ? `${aspect.importPath}.ts` : undefined);
      const isSameSliceAspect = aspect.importModule === undefined && isSameFeatureDirectory(consumer.file, aspectLocalFile);
      if (isSameSliceAspect || isConsumerAuthorized(consumer, contract)) continue;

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
      if (isSameFeatureDirectory(consumer.file, symbolFile) || isConsumerAuthorized(consumer, contract)) {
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

  return diagnostics;
}
