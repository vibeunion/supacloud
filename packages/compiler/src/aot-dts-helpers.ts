import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import type { BunPlugin } from "bun";
import * as ts from "@supacloud/db/typescript";

/**
 * Architectural boundary for `aot-dts-helpers.ts`:
 * - Performs strictly zero-runtime type-boundary erasure and package deduplication so
 *   `Bun.build({ conditions: ["aot"], dts: true })` can emit self-contained `index.aot.ts`
 *   inside an isolated zero-`node_modules` sandbox.
 * - Never mutates runtime semantics or masks `eval` / `Function` calls; mandatory platform
 *   zero-eval shims live in `zero-eval-package-shims.ts`, and incompatible third-party
 *   dependencies are gated by `SC4108` in `aot-compat-lint.ts`.
 * - First-party packages should ship exact monomorphic types via `"aot": "./dist/index.aot.ts"`
 *   exports rather than relying on erased external stubs.
 *
 * Normalize untyped `.js`/`.mjs`/`.cjs` dependency parameters as optional (`= globalThis.__scAotUndef`)
 * when bundling type-preserving Stage-1 `index.aot.ts` (`Bun.build({ dts: true })`), preventing
 * TypeScript `TS2554` arity mismatches at TS -> JS dependency boundaries while preserving
 * identical JavaScript runtime semantics (`undefined` default, unchanged `arguments.length`).
 */
export async function normalizeUntypedJsOptionalParametersForAotDts(
  sourceText: string,
  filePath: string,
): Promise<string> {
  const sf = await ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const edits: Array<{ readonly pos: number; readonly order: number; readonly insert: string }> = [];

  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node)
        || ts.isFunctionExpression(node)
        || ts.isArrowFunction(node)
        || ts.isMethodDeclaration(node)
        || ts.isConstructorDeclaration(node))
      && node.body !== undefined
      && node.parameters.length > 0
    ) {
      if (ts.isArrowFunction(node) && node.parameters.length === 1) {
        const onlyParam = node.parameters[0]!;
        if (
          !onlyParam.dotDotDotToken
          && !onlyParam.initializer
          && !onlyParam.questionToken
          && !onlyParam.type
        ) {
          const headerStart = node.modifiers ? node.modifiers.end : node.getStart(sf);
          const paramStart = onlyParam.getStart(sf);
          const paramEnd = onlyParam.getEnd();
          const prefixSlice = sourceText.slice(headerStart, paramStart);
          if (!prefixSlice.includes("(")) {
            edits.push({ pos: paramStart, order: 0, insert: "(" });
            edits.push({ pos: paramEnd, order: 1, insert: " = globalThis.__scAotUndef)" });
          } else {
            edits.push({ pos: paramEnd, order: 1, insert: " = globalThis.__scAotUndef" });
          }
        }
      } else {
        for (const param of node.parameters) {
          if (!param.dotDotDotToken && !param.initializer && !param.questionToken && !param.type) {
            edits.push({ pos: param.getEnd(), order: 1, insert: " = globalThis.__scAotUndef" });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  if (edits.length === 0) return sourceText;

  edits.sort((a, b) => (b.pos !== a.pos ? b.pos - a.pos : b.order - a.order));
  let out = sourceText;
  for (const edit of edits) {
    out = `${out.slice(0, edit.pos)}${edit.insert}${out.slice(edit.pos)}`;
  }
  return out;
}

export function createAotDtsJsOptionalParamsPlugin(): BunPlugin {
  return {
    name: "supacloud-aot-js-optional-params",
    setup(build) {
      build.onLoad({ filter: /\.[cm]?js$/iu }, async (args) => {
        const raw = await readFile(args.path, "utf8");
        return {
          contents: await normalizeUntypedJsOptionalParametersForAotDts(raw, args.path),
          loader: "js",
        };
      });
    },
  };
}

export interface AotPackageDedupePluginOptions {
  readonly cwd?: string;
}

interface ResolvedPackageInfo {
  readonly root: string;
  readonly pkg: Readonly<Record<string, unknown>>;
}

function parseBarePackageName(specifier: string): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || specifier.startsWith("bun:")) {
    return undefined;
  }
  const parts = specifier.split("/");
  if (specifier.startsWith("@")) {
    return parts.length >= 2 && parts[0] && parts[1] ? `${parts[0]}/${parts[1]}` : undefined;
  }
  return parts[0] || undefined;
}

function resolveAotExportTarget(
  pkg: Readonly<Record<string, unknown>>,
  pkgRoot: string,
  specifier: string,
  pkgName: string,
): string | undefined {
  const exportsField = pkg["exports"];
  if (!exportsField || typeof exportsField !== "object" || Array.isArray(exportsField)) {
    return undefined;
  }
  const subpath = specifier === pkgName ? "." : `./${specifier.slice(pkgName.length + 1)}`;
  const entry = (exportsField as Readonly<Record<string, unknown>>)[subpath];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }
  const aotEntry = (entry as Readonly<Record<string, unknown>>)["aot"];
  let rawTarget: string | undefined;
  if (typeof aotEntry === "string") {
    rawTarget = aotEntry;
  } else if (aotEntry && typeof aotEntry === "object" && !Array.isArray(aotEntry)) {
    const nested = aotEntry as Readonly<Record<string, unknown>>;
    if (typeof nested["default"] === "string") {
      rawTarget = nested["default"];
    } else if (typeof nested["import"] === "string") {
      rawTarget = nested["import"];
    }
  }
  if (!rawTarget) return undefined;
  const abs = resolve(pkgRoot, rawTarget);
  return existsSync(abs) ? abs : undefined;
}

/**
 * Deduplicate nested copies of `@supacloud/*` and `"aot"`-exported packages when Bun emits
 * Stage-1 `index.aot.ts` (`Bun.build({ conditions: ["aot"], dts: true })`), preventing
 * `TS2300` duplicate identifier errors from shared internal `.aot.ts` chunks across nested
 * `node_modules` installs.
 */
export function createAotPackageDedupePlugin(options?: AotPackageDedupePluginOptions): BunPlugin {
  const builtinSet = new Set<string>([
    "bun",
    ...builtinModules,
    ...builtinModules.map((modName) => `node:${modName}`),
  ]);
  const pkgCache = new Map<string, ResolvedPackageInfo | null>();
  const canonicalRootByPkg = new Map<string, ResolvedPackageInfo>();
  const preferredCwd = options?.cwd;

  const findPackageRootForName = (filePath: string, expectedName: string): ResolvedPackageInfo | null => {
    const visited: string[] = [];
    let cur = dirname(filePath);
    while (true) {
      const cacheKey = `${expectedName}::${cur}`;
      if (pkgCache.has(cacheKey)) {
        const hit = pkgCache.get(cacheKey) ?? null;
        for (const dir of visited) pkgCache.set(`${expectedName}::${dir}`, hit);
        return hit;
      }
      visited.push(cur);
      const pkgPath = join(cur, "package.json");
      if (existsSync(pkgPath)) {
        try {
          const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
          if (
            parsed
            && typeof parsed === "object"
            && !Array.isArray(parsed)
            && (parsed as Readonly<Record<string, unknown>>)["name"] === expectedName
          ) {
            let root = cur;
            try {
              root = realpathSync(cur);
            } catch {
              root = cur;
            }
            const info: ResolvedPackageInfo = {
              root,
              pkg: parsed as Readonly<Record<string, unknown>>,
            };
            for (const dir of visited) pkgCache.set(`${expectedName}::${dir}`, info);
            return info;
          }
        } catch {
          // Ignore malformed package.json while walking up.
        }
      }
      const parent = dirname(cur);
      if (parent === cur) {
        for (const dir of visited) pkgCache.set(`${expectedName}::${dir}`, null);
        return null;
      }
      cur = parent;
    }
  };

  return {
    name: "supacloud-aot-package-dedupe",
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.namespace && args.namespace !== "file") return undefined;
        const pkgName = parseBarePackageName(args.path);
        if (!pkgName || builtinSet.has(args.path) || builtinSet.has(pkgName)) {
          return undefined;
        }
        const importerDir = args.importer ? dirname(args.importer) : (preferredCwd ?? process.cwd());
        let resolved: string | undefined;
        if (preferredCwd !== undefined && pkgName.startsWith("@supacloud/")) {
          try {
            resolved = Bun.resolveSync(args.path, preferredCwd);
          } catch {
            resolved = undefined;
          }
        }
        if (resolved === undefined) {
          try {
            resolved = Bun.resolveSync(args.path, importerDir);
          } catch {
            return undefined;
          }
        }
        if (!resolved.startsWith("/") && !/^[A-Za-z]:[\\/]/u.test(resolved)) {
          return undefined;
        }
        const info = findPackageRootForName(resolved, pkgName);
        if (!info) return undefined;
        const isFirstParty = pkgName.startsWith("@supacloud/");
        const resolvedAot = resolveAotExportTarget(info.pkg, info.root, args.path, pkgName);
        if (!isFirstParty && resolvedAot === undefined) {
          return undefined;
        }
        const version = typeof info.pkg["version"] === "string" ? info.pkg["version"] : "";
        const pkgKey = isFirstParty ? pkgName : `${pkgName}@${version}`;
        let canonical = canonicalRootByPkg.get(pkgKey);
        if (!canonical) {
          canonical = info;
          canonicalRootByPkg.set(pkgKey, canonical);
        }
        const canonicalAot = resolveAotExportTarget(canonical.pkg, canonical.root, args.path, pkgName);
        if (canonicalAot !== undefined) {
          return { path: canonicalAot };
        }
        const rel = relative(info.root, resolved);
        if (rel && !rel.startsWith("..")) {
          const mapped = join(canonical.root, rel);
          if (existsSync(mapped)) {
            return { path: mapped };
          }
        }
        return { path: resolved };
      });
    },
  };
}

function collectBindingIdentifiers(name: ts.BindingName, target: Set<string>): void {
  if (ts.isIdentifier(name)) {
    target.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (!ts.isOmittedExpression(element) && element.name) {
      collectBindingIdentifiers(element.name, target);
    }
  }
}

function leftmostEntityIdentifier(entity: ts.EntityName): string {
  let current: ts.EntityName = entity;
  while (ts.isQualifiedName(current)) {
    current = current.left;
  }
  return current.text;
}

function collectTopLevelInputCandidateNames(sf: ts.SourceFile, target: Set<string>): void {
  for (const stmt of sf.statements) {
    if (
      ts.isInterfaceDeclaration(stmt)
      || ts.isTypeAliasDeclaration(stmt)
      || ts.isClassDeclaration(stmt)
      || ts.isEnumDeclaration(stmt)
      || ts.isFunctionDeclaration(stmt)
    ) {
      if (stmt.name) target.add(stmt.name.text);
    } else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
      target.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingIdentifiers(decl.name, target);
      }
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const clause = stmt.importClause;
      if (clause.name) target.add(clause.name.text);
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          target.add(clause.namedBindings.name.text);
        } else {
          for (const spec of clause.namedBindings.elements) {
            target.add(spec.name.text);
            if (spec.propertyName) target.add(spec.propertyName.text);
          }
        }
      }
    }
  }
}

interface DeclaredGenericSignature {
  readonly min: number;
  readonly max: number;
  readonly paramsText: string;
  readonly argsText: string;
}

function computeGenericSignature(
  sf: ts.SourceFile,
  typeParameters: readonly ts.TypeParameterDeclaration[] | undefined,
): DeclaredGenericSignature | undefined {
  if (!typeParameters || typeParameters.length === 0) {
    return undefined;
  }
  let min = 0;
  const paramTexts: string[] = [];
  const argNames: string[] = [];
  for (const param of typeParameters) {
    if (param.defaultType === undefined) {
      min += 1;
    }
    const name = param.name.text;
    argNames.push(name);
    const parts = [name];
    if (param.constraint !== undefined) {
      parts.push(`extends ${param.constraint.getText(sf)}`);
    }
    if (param.defaultType !== undefined) {
      parts.push(`= ${param.defaultType.getText(sf)}`);
    }
    paramTexts.push(parts.join(" "));
  }
  return {
    min,
    max: typeParameters.length,
    paramsText: paramTexts.join(", "),
    argsText: argNames.join(", "),
  };
}

/**
 * Synthesize zero-runtime ambient type stubs for external `.d.ts`-only imports and
 * tree-shaken classes/constants erased when `Bun.build({ packages: "bundle", dts: true })`
 * inlines `.js` dependencies into Stage-1 `index.aot.ts`, ensuring Stage-2 `--compile --aot`
 * succeeds inside an isolated zero-`node_modules` sandbox.
 */
export async function synthesizeSelfContainedAotTsTypeStubs(
  rawAotText: string,
  inputPaths: readonly string[],
): Promise<string> {
  const candidateInputNames = new Set<string>();
  for (const inputPath of inputPaths) {
    if (!/\.[cm]?tsx?$/iu.test(inputPath) || !existsSync(inputPath)) continue;
    try {
      const inputText = await readFile(inputPath, "utf8");
      const inputSf = await ts.createSourceFile(inputPath, inputText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      collectTopLevelInputCandidateNames(inputSf, candidateInputNames);
    } catch {
      // Ignore unreadable transient inputs.
    }
  }
  if (candidateInputNames.size === 0) return rawAotText;

  const isCandidateSymbol = (ident: string): boolean => {
    if (ident === "const" || /^(?:Int|Uint|Float|BigInt|BigUint)\d+Array$/u.test(ident)) return false;
    if (candidateInputNames.has(ident)) return true;
    const base = ident.replace(/[0-9]+$/u, "");
    return base.length > 0 && candidateInputNames.has(base);
  };

  const sf = await ts.createSourceFile("index.aot.ts", rawAotText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaredTypes = new Set<string>();
  const declaredValues = new Set<string>();

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
      declaredTypes.add(stmt.name.text);
    } else if (ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
      if (stmt.name) {
        declaredTypes.add(stmt.name.text);
        declaredValues.add(stmt.name.text);
      }
    } else if (ts.isFunctionDeclaration(stmt)) {
      if (stmt.name) declaredValues.add(stmt.name.text);
    } else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
      declaredTypes.add(stmt.name.text);
      declaredValues.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingIdentifiers(decl.name, declaredValues);
      }
    }
  }

  const builtinRuntimeModules = new Set<string>([
    "bun",
    ...builtinModules,
    ...builtinModules.map((modName) => `node:${modName}`),
  ]);
  const isBuiltinRuntimeSpecifier = (spec: string): boolean =>
    spec.startsWith("node:") || spec.startsWith("bun:") || builtinRuntimeModules.has(spec);
  const strippedImportRanges: Array<{ readonly start: number; readonly end: number }> = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const clause = stmt.importClause;
      const clauseTypeOnly = clause.phaseModifier === ts.SyntaxKind.TypeKeyword;
      const allNamedTypeOnly =
        !clause.name
        && Boolean(
          clause.namedBindings
          && ts.isNamedImports(clause.namedBindings)
          && clause.namedBindings.elements.length > 0
          && clause.namedBindings.elements.every((spec) => spec.isTypeOnly),
        );
      const modSpec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";
      if ((clauseTypeOnly || allNamedTypeOnly) && !isBuiltinRuntimeSpecifier(modSpec)) {
        strippedImportRanges.push({ start: stmt.getStart(sf), end: stmt.getEnd() });
        continue;
      }
      if (clause.name) {
        declaredTypes.add(clause.name.text);
        if (!clauseTypeOnly) declaredValues.add(clause.name.text);
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          declaredTypes.add(clause.namedBindings.name.text);
          if (!clauseTypeOnly) declaredValues.add(clause.namedBindings.name.text);
        } else {
          for (const spec of clause.namedBindings.elements) {
            declaredTypes.add(spec.name.text);
            if (!clauseTypeOnly && !spec.isTypeOnly) declaredValues.add(spec.name.text);
          }
        }
      }
    }
  }

  const missingTypes = new Map<string, number>();
  const missingHeritageTypes = new Map<string, number>();
  const missingNamespaces = new Map<string, Map<string, number>>();
  const missingValueQueries = new Set<string>();
  const activeTypeParams = new Set<string>();

  const visit = (node: ts.Node): void => {
    const addedParams: string[] = [];
    const maybeTypeParams = (node as { readonly typeParameters?: readonly ts.TypeParameterDeclaration[] }).typeParameters;
    if (maybeTypeParams) {
      for (const tp of maybeTypeParams) {
        if (!activeTypeParams.has(tp.name.text)) {
          activeTypeParams.add(tp.name.text);
          addedParams.push(tp.name.text);
        }
      }
    }
    if (ts.isInferTypeNode(node)) {
      const tpName = node.typeParameter.name.text;
      if (!activeTypeParams.has(tpName)) {
        activeTypeParams.add(tpName);
        addedParams.push(tpName);
      }
    }
    if (ts.isMappedTypeNode(node) && node.typeParameter) {
      const tpName = node.typeParameter.name.text;
      if (!activeTypeParams.has(tpName)) {
        activeTypeParams.add(tpName);
        addedParams.push(tpName);
      }
    }

    if (ts.isTypeQueryNode(node)) {
      const root = leftmostEntityIdentifier(node.exprName);
      if (!declaredValues.has(root) && isCandidateSymbol(root)) {
        missingValueQueries.add(root);
      }
    } else if (ts.isTypeReferenceNode(node)) {
      const arity = node.typeArguments?.length ?? 0;
      if (ts.isQualifiedName(node.typeName)) {
        const root = leftmostEntityIdentifier(node.typeName);
        if (!declaredTypes.has(root) && !declaredValues.has(root) && isCandidateSymbol(root)) {
          if (ts.isIdentifier(node.typeName.left)) {
            const members = missingNamespaces.get(root) ?? new Map<string, number>();
            const memberName = node.typeName.right.text;
            members.set(memberName, Math.max(members.get(memberName) ?? 0, arity));
            missingNamespaces.set(root, members);
          }
        }
      } else {
        const ident = node.typeName.text;
        if (!activeTypeParams.has(ident) && !declaredTypes.has(ident) && isCandidateSymbol(ident)) {
          missingTypes.set(ident, Math.max(missingTypes.get(ident) ?? 0, arity));
        }
      }
    } else if (ts.isExpressionWithTypeArguments(node) && ts.isIdentifier(node.expression)) {
      const ident = node.expression.text;
      const arity = node.typeArguments?.length ?? 0;
      if (!activeTypeParams.has(ident) && !declaredTypes.has(ident) && isCandidateSymbol(ident)) {
        missingHeritageTypes.set(ident, Math.max(missingHeritageTypes.get(ident) ?? 0, arity));
      }
    }

    ts.forEachChild(node, visit);
    for (const p of addedParams) activeTypeParams.delete(p);
  };

  visit(sf);

  const renderGenericParams = (arity: number): string =>
    arity <= 0
      ? ""
      : `<${Array.from({ length: arity }, (_, idx) => `__T${String(idx)} = unknown`).join(", ")}>`;

  const stubs: string[] = [];
  let needsErasedExternalHelper = false;
  for (const valName of [...missingValueQueries].sort()) {
    needsErasedExternalHelper = true;
    stubs.push(`declare const ${valName}: __ScAotErasedExternal;`);
  }
  for (const [ns, members] of [...missingNamespaces.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    needsErasedExternalHelper = true;
    const body = [...members.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([memberName, arity]) => `type ${memberName}${renderGenericParams(arity)} = __ScAotErasedExternal;`)
      .join(" ");
    stubs.push(`declare namespace ${ns} { ${body} }`);
  }

  const nonGenericDeclaredTypes = new Set<string>();
  const declaredGenerics = new Map<string, DeclaredGenericSignature>();
  for (const stmt of sf.statements) {
    if (
      (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isClassDeclaration(stmt))
      && stmt.name
    ) {
      const sig = computeGenericSignature(sf, stmt.typeParameters);
      if (sig === undefined) {
        nonGenericDeclaredTypes.add(stmt.name.text);
      } else {
        const existing = declaredGenerics.get(stmt.name.text);
        if (existing === undefined || sig.max > existing.max) {
          declaredGenerics.set(stmt.name.text, sig);
        }
      }
    }
  }

  const allTypeNames = new Set<string>([...missingTypes.keys(), ...missingHeritageTypes.keys()]);
  for (const typeName of [...allTypeNames].sort()) {
    if (missingNamespaces.has(typeName)) continue;
    const arity = Math.max(missingTypes.get(typeName) ?? 0, missingHeritageTypes.get(typeName) ?? 0);
    const baseName = typeName.replace(/[0-9]+$/u, "");
    const genericSig = baseName.length > 0 ? declaredGenerics.get(baseName) : undefined;
    if (arity === 0 && !missingHeritageTypes.has(typeName) && baseName.length > 0 && nonGenericDeclaredTypes.has(baseName)) {
      stubs.push(`type ${typeName} = ${baseName};`);
    } else if (
      !missingHeritageTypes.has(typeName)
      && genericSig !== undefined
      && arity >= genericSig.min
      && arity <= genericSig.max
    ) {
      stubs.push(`type ${typeName}<${genericSig.paramsText}> = ${baseName}<${genericSig.argsText}>;`);
    } else if (missingHeritageTypes.has(typeName)) {
      needsErasedExternalHelper = true;
      stubs.push(`interface ${typeName}${renderGenericParams(arity)} { readonly [key: string]: __ScAotErasedExternal; }`);
    } else {
      needsErasedExternalHelper = true;
      stubs.push(`type ${typeName}${renderGenericParams(arity)} = __ScAotErasedExternal;`);
    }
  }
  if (stubs.length === 0 && strippedImportRanges.length === 0) return rawAotText;
  if (needsErasedExternalHelper && !declaredTypes.has("__ScAotErasedExternal")) {
    stubs.unshift("type __ScAotErasedExternal = ReturnType<typeof JSON.parse>;");
  }

  let cleanedAotText = rawAotText;
  if (strippedImportRanges.length > 0) {
    strippedImportRanges.sort((a, b) => b.start - a.start);
    for (const range of strippedImportRanges) {
      cleanedAotText = `${cleanedAotText.slice(0, range.start)}${cleanedAotText.slice(range.end)}`;
    }
  }
  if (stubs.length === 0) return cleanedAotText;

  const headerMatch = /^\/\/ @bun\r?\n/u.exec(cleanedAotText);
  if (headerMatch) {
    return `${headerMatch[0]}${stubs.join("\n")}\n${cleanedAotText.slice(headerMatch[0].length)}`;
  }
  return `${stubs.join("\n")}\n${cleanedAotText}`;
}
