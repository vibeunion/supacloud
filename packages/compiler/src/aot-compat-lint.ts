import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { resolveEffectiveAotGovernanceProfile } from "./config";
import type { ApplicationGraph, CompileOptions, Diagnostic } from "./types";

export interface AotDependencyPolicyConfig {
  /**
   * Require every external value-imported package to declare explicit AOT
   * compatibility (`"aot"` `.aot.ts` export condition, `aotCompatible: true`,
   * `supacloud.aotCompatible: true`, safe runtime builtin, or `allow` entry).
   */
  readonly requireExplicitCompat?: boolean;
  /** Explicit package names allowed under AOT governance (e.g. `["jose"]`). */
  readonly allow?: readonly string[];
  /** Additional package names explicitly forbidden under AOT governance. */
  readonly forbid?: readonly string[];
}

export type AotDependencyClassification =
  | "aot-native-exports"
  | "declared-compatible"
  | "runtime-builtin"
  | "first-party-compatible"
  | "allowed-by-policy"
  | "known-incompatible"
  | "declared-incompatible"
  | "forbidden-by-policy"
  | "unverified-third-party";

export interface AotDependencyInspectionEntry {
  readonly packageName: string;
  readonly specifier: string;
  readonly file: string;
  readonly line: number;
  readonly classification: AotDependencyClassification;
  readonly compatible: boolean;
  readonly reason: string;
}

const AOT_INCOMPATIBLE_CODE = "aot-incompatible-dependency";
const AOT_INCOMPATIBLE_ERROR_CODE = "SC4108";
const AOT_INCOMPATIBLE_DOCS_URL = "https://supacloud.dev/errors/SC4108";

const KNOWN_INCOMPATIBLE_PACKAGES: Readonly<Record<string, string>> = Object.freeze({
  "reflect-metadata": "Requires runtime decorator reflection metadata incompatible with static AOT.",
  tsyringe: "Relies on reflect-metadata runtime DI container resolution.",
  inversify: "Relies on reflect-metadata runtime DI container resolution.",
  typedi: "Relies on reflect-metadata runtime DI container resolution.",
  awilix: "Relies on dynamic runtime container lookup/proxying.",
  "routing-controllers": "Relies on runtime reflection metadata for route discovery.",
  "@nestjs/core": "Relies on reflect-metadata runtime DI container resolution.",
  "@nestjs/common": "Relies on reflect-metadata decorator metadata.",
  "class-validator": "Relies on runtime reflection metadata and dynamic validation traversal.",
  "class-transformer": "Relies on runtime reflection metadata and dynamic instantiation.",
  ajv: "Compiles JSON Schemas at runtime via new Function/eval codegen.",
  "ajv-formats": "Companion to AJV runtime JIT schema compilation.",
  elysia: "Legacy dynamic HTTP adapter; use pure @supacloud/host (bun-native) for AOT builds.",
  "@supacloud/elysia": "Legacy Elysia compatibility adapter; use pure @supacloud/host (bun-native) for AOT builds.",
  typeorm: "Relies on runtime reflection metadata and dynamic entity registration outside the compiler lane.",
  sequelize: "Relies on dynamic runtime model reflection outside the compiler lane.",
  vm: "Dynamic code evaluation via vm is forbidden in zero-eval AOT bundles.",
  "node:vm": "Dynamic code evaluation via node:vm is forbidden in zero-eval AOT bundles.",
  vm2: "Dynamic sandbox code evaluation is forbidden in zero-eval AOT bundles.",
  "isolated-vm": "Dynamic runtime isolate compilation is incompatible with zero-eval AOT bundles.",
  "bun:ffi": "Native FFI bindings are excluded from portable zero-eval Stage-2 AOT sandboxes.",
  repl: "Interactive dynamic evaluation via repl is forbidden in zero-eval AOT bundles.",
  "node:repl": "Interactive dynamic evaluation via node:repl is forbidden in zero-eval AOT bundles.",
});

const FIRST_PARTY_KNOWN_COMPATIBLE: ReadonlySet<string> = new Set([
  "@supabase/supabase-js",
  "effect",
  "typebox",
  "@sinclair/typebox",
]);

const UNSAFE_BUILTINS: ReadonlySet<string> = new Set([
  "vm",
  "node:vm",
  "bun:ffi",
  "repl",
  "node:repl",
]);

const NODE_BUILTIN_MODULES: ReadonlySet<string> = new Set([
  "assert",
  "assert/strict",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "dns/promises",
  "domain",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "readline/promises",
  "stream",
  "stream/consumers",
  "stream/promises",
  "stream/web",
  "string_decoder",
  "sys",
  "timers",
  "timers/promises",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "util/types",
  "v8",
  "worker_threads",
  "zlib",
]);

function isRelativeOrAbsolutePath(specifier: string): boolean {
  return (
    specifier.startsWith("./")
    || specifier.startsWith("../")
    || specifier.startsWith("/")
    || specifier === "."
    || specifier === ".."
    || /^[A-Za-z]:[\\/]/.test(specifier)
  );
}

function extractPackageName(specifier: string): string {
  if (specifier.startsWith("node:") || specifier.startsWith("bun:")) {
    return specifier;
  }
  if (specifier === "bun") {
    return "bun";
  }
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const slashIdx = specifier.indexOf("/");
  return slashIdx === -1 ? specifier : specifier.slice(0, slashIdx);
}

function isSafeRuntimeBuiltin(specifier: string, packageName: string): boolean {
  if (UNSAFE_BUILTINS.has(specifier) || UNSAFE_BUILTINS.has(packageName)) {
    return false;
  }
  return (
    specifier === "bun"
    || specifier.startsWith("bun:")
    || specifier.startsWith("node:")
    || NODE_BUILTIN_MODULES.has(specifier)
    || NODE_BUILTIN_MODULES.has(packageName)
  );
}

interface PackageJsonAotMeta {
  readonly aotCompatible?: unknown;
  readonly aot?: unknown;
  readonly supacloud?: {
    readonly aotCompatible?: unknown;
  };
  readonly exports?: unknown;
}

function hasAotTsExportCondition(node: unknown): boolean {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return false;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "aot" && typeof value === "string" && /\.aot\.ts$/i.test(value.trim())) {
      return true;
    }
    if (key === "aot" && value && typeof value === "object" && hasAotTsExportCondition(value)) {
      return true;
    }
    if (value && typeof value === "object" && hasAotTsExportCondition(value)) {
      return true;
    }
  }
  return false;
}

function findPackageJson(startDir: string, packageName: string, cache: Map<string, PackageJsonAotMeta | null>): PackageJsonAotMeta | null {
  const cacheKey = `${startDir}::${packageName}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  let current = resolve(startDir);
  while (true) {
    const candidate = join(current, "node_modules", ...packageName.split("/"), "package.json");
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as PackageJsonAotMeta;
        cache.set(cacheKey, parsed);
        return parsed;
      } catch {
        cache.set(cacheKey, null);
        return null;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  cache.set(cacheKey, null);
  return null;
}

function lineAtPosition(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

interface ValueImportRef {
  readonly specifier: string;
  readonly line: number;
}

function extractValueImportRefs(sf: ts.SourceFile): ValueImportRef[] {
  const refs: ValueImportRef[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (!clause) {
        // Side-effect import: `import "reflect-metadata"`
        refs.push({ specifier: node.moduleSpecifier.text, line: lineAtPosition(sf, node.getStart(sf)) });
      } else if (clause.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
        const hasValueDefault = clause.name !== undefined;
        const bindings = clause.namedBindings;
        const hasValueBindings = bindings !== undefined && (
          ts.isNamespaceImport(bindings)
          || bindings.elements.some((el) => !el.isTypeOnly)
        );
        if (hasValueDefault || hasValueBindings) {
          refs.push({ specifier: node.moduleSpecifier.text, line: lineAtPosition(sf, node.getStart(sf)) });
        }
      }
      return;
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause;
      const hasValueExport = !clause
        || ts.isNamespaceExport(clause)
        || clause.elements.some((el) => !el.isTypeOnly);
      if (hasValueExport) {
        refs.push({ specifier: node.moduleSpecifier.text, line: lineAtPosition(sf, node.getStart(sf)) });
      }
      return;
    }
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "require"
      && node.arguments.length === 1
      && ts.isStringLiteral(node.arguments[0]!)
    ) {
      refs.push({ specifier: node.arguments[0].text, line: lineAtPosition(sf, node.getStart(sf)) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return refs;
}

function isExcludedServerFile(absPath: string, rootDir: string, outDir: string): boolean {
  const normOut = resolve(outDir);
  if (absPath === normOut || absPath.startsWith(`${normOut}${sep}`)) return true;
  const rel = relative(resolve(rootDir), absPath).split(sep).join("/");
  if (!/\.(?:ts|mts|cts|tsx)$/.test(rel) || rel.endsWith(".d.ts")) return true;
  if (/\.(?:test|spec)\.(?:ts|mts|cts|tsx)$/.test(rel)) return true;
  if (rel.startsWith("client/") || rel.startsWith("web/") || rel.includes("/client/") || rel.includes("/web/")) {
    return true;
  }
  return false;
}

async function collectServerSourceFiles(
  graph: ApplicationGraph,
  rootDir: string,
  outDir: string,
): Promise<string[]> {
  const seen = new Set<string>();
  const addFile = (candidate: string | undefined): void => {
    if (!candidate) return;
    const abs = resolve(rootDir, candidate);
    if (!isExcludedServerFile(abs, rootDir, outDir) && existsSync(abs)) {
      seen.add(abs);
    }
  };

  for (const mod of graph.modules) {
    addFile(mod.file);
    for (const ctrl of mod.controllers) addFile(ctrl.file);
    for (const cmd of mod.commands) addFile(cmd.file);
    for (const job of mod.jobs ?? []) addFile(job.file);
    for (const prov of mod.providers) addFile(prov.file);
  }

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name === "node_modules"
          || entry.name === ".git"
          || entry.name === "client"
          || entry.name === "web"
          || full === resolve(outDir)
        ) {
          continue;
        }
        await walk(full);
      } else if (entry.isFile() && !isExcludedServerFile(full, rootDir, outDir)) {
        seen.add(full);
      }
    }
  };
  await walk(resolve(rootDir));
  return [...seen].sort((a, b) => a.localeCompare(b));
}

function classifyPackage(
  specifier: string,
  packageName: string,
  importingDir: string,
  policy: AotDependencyPolicyConfig | undefined,
  allowSet: ReadonlySet<string>,
  forbidSet: ReadonlySet<string>,
  pkgCache: Map<string, PackageJsonAotMeta | null>,
): Pick<AotDependencyInspectionEntry, "classification" | "compatible" | "reason"> {
  if (forbidSet.has(packageName) || forbidSet.has(specifier)) {
    return {
      classification: "forbidden-by-policy",
      compatible: false,
      reason: `Package "${packageName}" is explicitly forbidden by aotDependencies.forbid.`,
    };
  }
  if (allowSet.has(packageName) || allowSet.has(specifier)) {
    return {
      classification: "allowed-by-policy",
      compatible: true,
      reason: `Package "${packageName}" is explicitly allowed by aotDependencies.allow.`,
    };
  }
  const knownReason = KNOWN_INCOMPATIBLE_PACKAGES[specifier] ?? KNOWN_INCOMPATIBLE_PACKAGES[packageName];
  if (knownReason !== undefined) {
    return {
      classification: "known-incompatible",
      compatible: false,
      reason: knownReason,
    };
  }
  const pkgMeta = isSafeRuntimeBuiltin(specifier, packageName)
    ? null
    : findPackageJson(importingDir, packageName, pkgCache);
  if (pkgMeta !== null) {
    if (pkgMeta.aotCompatible === false || pkgMeta.supacloud?.aotCompatible === false) {
      return {
        classification: "declared-incompatible",
        compatible: false,
        reason: `Package "${packageName}" explicitly declares aotCompatible: false in package.json.`,
      };
    }
    if (
      (typeof pkgMeta.aot === "string" && /\.aot\.ts$/i.test(pkgMeta.aot.trim()))
      || hasAotTsExportCondition(pkgMeta.exports)
    ) {
      return {
        classification: "aot-native-exports",
        compatible: true,
        reason: `Package "${packageName}" exposes an "aot" .aot.ts entry condition.`,
      };
    }
    if (pkgMeta.aotCompatible === true || pkgMeta.supacloud?.aotCompatible === true) {
      return {
        classification: "declared-compatible",
        compatible: true,
        reason: `Package "${packageName}" explicitly declares aotCompatible: true in package.json.`,
      };
    }
  }
  if (isSafeRuntimeBuiltin(specifier, packageName)) {
    return {
      classification: "runtime-builtin",
      compatible: true,
      reason: `Runtime builtin "${specifier}" is supported in Bun AOT builds.`,
    };
  }
  if (
    (packageName.startsWith("@supacloud/") && packageName !== "@supacloud/elysia")
    || FIRST_PARTY_KNOWN_COMPATIBLE.has(packageName)
  ) {
    return {
      classification: "first-party-compatible",
      compatible: true,
      reason: `Package "${packageName}" is in the SupaCloud AOT-compatible core set.`,
    };
  }
  if (policy?.requireExplicitCompat === true) {
    return {
      classification: "unverified-third-party",
      compatible: false,
      reason: `Package "${packageName}" lacks explicit AOT compatibility metadata ("aot" .aot.ts exports, aotCompatible: true, or aotDependencies.allow).`,
    };
  }
  return {
    classification: "unverified-third-party",
    compatible: true,
    reason: `Package "${packageName}" is not on the known-incompatible list (enable aotDependencies.requireExplicitCompat to require explicit attestation).`,
  };
}

/**
 * Inspects external value imports across server TypeScript files in `graph` / `rootDir`
 * and classifies each package's Bun AOT compatibility (`IsAotCompatible` equivalent).
 */
export async function inspectProjectAotDependencies(input: {
  readonly graph: ApplicationGraph;
  readonly options: CompileOptions;
}): Promise<AotDependencyInspectionEntry[]> {
  const { graph, options } = input;
  const policy = options.aotDependencies;
  const allowSet = new Set(policy?.allow ?? []);
  const forbidSet = new Set(policy?.forbid ?? []);
  const pkgCache = new Map<string, PackageJsonAotMeta | null>();
  const files = await collectServerSourceFiles(graph, options.rootDir, options.outDir);
  const results: AotDependencyInspectionEntry[] = [];
  const dedupe = new Set<string>();

  for (const absPath of files) {
    let sourceText: string;
    try {
      sourceText = await readFile(absPath, "utf8");
    } catch {
      continue;
    }
    const sf = await ts.createSourceFile(absPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const refs = extractValueImportRefs(sf);
    const relFile = relative(resolve(options.rootDir), absPath).split(sep).join("/");
    for (const ref of refs) {
      if (isRelativeOrAbsolutePath(ref.specifier)) continue;
      if (ref.specifier.startsWith("data:") || ref.specifier.startsWith("http:") || ref.specifier.startsWith("https:")) {
        continue;
      }
      const packageName = extractPackageName(ref.specifier);
      const dedupeKey = `${relFile}::${ref.specifier}`;
      if (dedupe.has(dedupeKey)) continue;
      dedupe.add(dedupeKey);
      const classified = classifyPackage(
        ref.specifier,
        packageName,
        dirname(absPath),
        policy,
        allowSet,
        forbidSet,
        pkgCache,
      );
      results.push({
        packageName,
        specifier: ref.specifier,
        file: relFile,
        line: ref.line,
        ...classified,
      });
    }
  }
  return results;
}

/**
 * Emits `SC4108` (`aot-incompatible-dependency`, Roslyn `IL3050` equivalent)
 * diagnostics for value-imported dependencies incompatible with Bun AOT builds.
 */
export async function lintAotDependencyCompatibility(input: {
  readonly graph: ApplicationGraph;
  readonly options: CompileOptions;
}): Promise<Diagnostic[]> {
  const { options } = input;
  const effectiveProfile = resolveEffectiveAotGovernanceProfile(options);
  const active =
    effectiveProfile !== undefined
    || options.pureAot === true
    || options.requireStaticAot === true
    || options.warnOnAotFallback === true
    || options.aotDependencies !== undefined;
  if (!active) return [];

  const entries = await inspectProjectAotDependencies(input);
  const strictMode =
    effectiveProfile === "strict"
    || options.pureAot === true
    || options.requireStaticAot === true
    || options.aotDependencies?.requireExplicitCompat === true;

  const diagnostics: Diagnostic[] = [];
  for (const entry of entries) {
    if (entry.compatible) continue;
    const severity: "error" | "warn" =
      strictMode || entry.classification === "forbidden-by-policy" ? "error" : "warn";
    diagnostics.push({
      severity,
      code: AOT_INCOMPATIBLE_CODE,
      errorCode: AOT_INCOMPATIBLE_ERROR_CODE,
      docsUrl: AOT_INCOMPATIBLE_DOCS_URL,
      file: entry.file,
      line: entry.line,
      message: `Dependency "${entry.specifier}" (${entry.packageName}) is not AOT-compatible: ${entry.reason}`,
      suggestion:
        entry.classification === "unverified-third-party"
          ? `Add an "aot" .aot.ts export condition or "supacloud": { "aotCompatible": true } to "${entry.packageName}", explicitly allow it in aotDependencies.allow, keep publishAot: false (compatible JSC FTL JIT mode), or scope-suppress SC4108 with an audit reason.`
          : `Replace "${entry.packageName}" with a static zero-eval alternative (or convert to "import type" if type-only). If intentionally relying on dynamic third-party behavior, keep publishAot: false (compatible JSC FTL JIT mode) or suppress SC4108 with an explicit audit reason.`,
    });
  }
  return diagnostics;
}
