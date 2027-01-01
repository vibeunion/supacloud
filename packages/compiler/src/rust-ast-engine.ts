/**
 * Coarse-grained multi-threaded Rust Oxc (`oxc_parser 0.158.0`) AST data-plane bridge
 * for `@supacloud/compiler` (`supacloud.app-compiler.ast-batch.v1`).
 *
 * Architectural boundary invariants ("No Chatty Boundary"):
 * - Submits multi-file project batches in ONE JSON payload to `supacloud-app-compiler`
 *   (or `supacloud-platformd app-compiler` / `supacloud app ast-engine`), where each file
 *   is parsed once in arena memory across `std::thread::scope` worker threads.
 * - Maintains a bounded content-addressed SHA-256 + file-mode LRU cache so subsequent
 *   sync/async stages (`code-metrics`, `architecture-governance`, `env-contract`,
 *   `aot-compat-registry`, `aot-compat-lint`, `governance-ratchet`) hit O(1) warm memory.
 * - Cleanly falls back to pure-JS parsers when `SUPACLOUD_DISABLE_RUST_AST=1` or when
 *   no native binary is installed.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  LegacyAotImportAutofixKind,
  LegacyAotPackageAutofix,
  LegacyAotViolation,
  MonomorphicShapeViolation,
  ScanLegacyAotPackageInput,
  ScanMonomorphicShapeInput,
} from "./aot-compat-registry";
import type { SyntaxPatternMatch } from "./syntax-pattern-search";
import type { ZeroEvalBundleViolationCode } from "./zero-eval-bundle";

export const RUST_AST_BATCH_SCHEMA = "supacloud.app-compiler.ast-batch.v1";
const MAX_CACHE_ENTRIES = 4096;

export interface RustBatchSourceFile {
  readonly file: string;
  readonly content: string;
}

export interface RustArchImportRef {
  readonly specifier: string;
  readonly line: number;
  readonly kind: "import" | "export" | "dynamic-import" | "require";
  readonly typeOnly: boolean;
}

export interface RustArchTextChunk {
  readonly text: string;
  readonly line: number;
}

export interface RustArchClassHandlerRoute {
  readonly className: string;
  readonly handlerName: string;
  readonly memberLine: number;
  readonly decoratorLines: Readonly<Record<string, number>>;
}

export interface RustArchSourceSummary {
  readonly parsedOk: boolean;
  readonly imports: readonly RustArchImportRef[];
  readonly stringChunks: readonly RustArchTextChunk[];
  readonly nonExemptServiceRoleLines: readonly number[];
  readonly identifiers: ReadonlyArray<{ readonly name: string; readonly line: number }>;
  readonly dbModelWrites: ReadonlyArray<{ readonly model: string; readonly line: number }>;
  readonly envReads: ReadonlyArray<{ readonly name: string; readonly line: number }>;
  readonly exportedModuleClassName?: string;
  readonly processImmediatelyTrueLine?: number;
  readonly classHandlers?: readonly RustArchClassHandlerRoute[];
  readonly fallbackDecoratorLines?: Readonly<Record<string, number>>;
}

export interface RustMethodMetricsDto {
  readonly line: number;
  readonly linesOfCode: number;
  readonly statements: number;
  readonly cyclomaticComplexity: number;
  readonly parameters: number;
}

export interface RustClassMetricsDto {
  readonly className: string;
  readonly line: number;
  readonly linesOfCode: number;
  readonly constructorParamCount: number;
  readonly methods: Readonly<Record<string, RustMethodMetricsDto>>;
}

export interface RustFileClassMetrics {
  readonly effectiveLinesOfCode: number;
  readonly classes: readonly RustClassMetricsDto[];
}

export interface RustValueImportRef {
  readonly specifier: string;
  readonly line: number;
}

export interface RustTestAssertionMetrics {
  readonly assertions: number;
  readonly skips: number;
}

export type RustConfigAstRawValue =
  | { readonly kind: "object"; readonly props: ReadonlyArray<readonly [string, RustConfigAstRawValue]> }
  | { readonly kind: "array"; readonly items: readonly RustConfigAstRawValue[] }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "other"; readonly raw: string };

export type RustConfigAstMapNode =
  | { readonly kind: "object"; readonly props: ReadonlyMap<string, RustConfigAstMapNode> }
  | { readonly kind: "array"; readonly items: readonly RustConfigAstMapNode[] }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "other"; readonly raw: string };

export interface RustLegacyAotScanOptions {
  readonly allowPackages?: readonly string[];
  readonly extraPackages?: Readonly<Record<string, string>>;
  readonly forbidCjsSyntax?: boolean;
}

export interface RustMonomorphicShapeScanOptions {
  readonly checkDeleteOperator?: boolean;
  readonly checkReturnFieldOrder?: boolean;
}

export interface RustZeroEvalVerifyOptions {
  readonly disallowEval?: boolean;
  readonly disallowDynamicImport?: boolean;
  readonly disallowNativeAddons?: boolean;
  readonly requireSelfContained?: boolean;
  readonly disallowElysiaAdapter?: boolean;
}

export interface RustZeroEvalCheckOutcome {
  readonly ok: boolean;
  readonly violation?: ZeroEvalBundleViolationCode;
  readonly stage2Code?: string;
  readonly runtimeImports: readonly string[];
}

export interface RustPortabilityScanOptions {
  readonly label: string;
  readonly hostPrefixes: readonly string[];
}

export interface RustLinqCompileRequest {
  readonly positionEncoding: "utf-8" | "utf-16";
  readonly catalogError?: string;
  readonly enums: ReadonlyArray<{ readonly name: string; readonly values: readonly string[] }>;
  readonly models: ReadonlyArray<{
    readonly name: string;
    readonly schema: string;
    readonly table: string;
    readonly fields: ReadonlyArray<{
      readonly name: string;
      readonly column: string;
      readonly kind: string;
      readonly typeName: string;
      readonly array: boolean;
      readonly optional: boolean;
      readonly ignored: boolean;
    }>;
  }>;
}

export interface RustLinqOrderByColumnDto {
  readonly column: string;
  readonly direction: string;
  readonly line: number;
}

export interface RustLinqTableAccessPathDto {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly sqlAlias: string;
  readonly isJoined: boolean;
  readonly joinEqColumns: readonly string[];
  readonly whereEqColumns: readonly string[];
  readonly whereRangeColumns: readonly string[];
  readonly groupByColumns?: readonly string[];
  readonly orderByColumns: readonly RustLinqOrderByColumnDto[];
  readonly keysetCursorColumns?: readonly RustLinqOrderByColumnDto[];
  readonly hasDistinct?: boolean;
  readonly hasLimit: boolean;
  readonly line: number;
}

export interface RustCompiledContentMapDto {
  readonly kind: string;
  readonly virtualTypeScript: string;
  readonly runtimeJavaScript: string;
  readonly mappings: ReadonlyArray<readonly number[]>;
  readonly diagnostics: ReadonlyArray<{
    readonly messageText: string;
    readonly start: number;
    readonly length: number;
    readonly code: number;
  }>;
  readonly compiledSql?: string;
  readonly sha256?: string;
  readonly queryAccessPlan?: readonly RustLinqTableAccessPathDto[];
}

export interface RustBatchRequestedOps {
  readonly archSummary?: boolean;
  readonly classMetrics?: boolean;
  readonly valueImports?: boolean;
  readonly testAssertions?: boolean;
  readonly supacloudConfig?: boolean;
  readonly legacyAot?: RustLegacyAotScanOptions;
  readonly monomorphicShapes?: RustMonomorphicShapeScanOptions;
  readonly zeroEval?: RustZeroEvalVerifyOptions;
  readonly portability?: RustPortabilityScanOptions;
  readonly syntaxPattern?: string;
  readonly linqCompile?: RustLinqCompileRequest;
  readonly logdefEncoding?: "utf-8" | "utf-16";
}

interface RawLegacyViolationDto {
  readonly file: string;
  readonly line: number;
  readonly kind: string;
  readonly specifier?: string;
  readonly packageName?: string;
  readonly replacement?: string;
  readonly message: string;
  readonly suggestion: string;
  readonly autofix?: {
    readonly kind: string;
    readonly localIdentifier?: string;
    readonly specifier: string;
  };
}

interface RawMonomorphicViolationDto {
  readonly file: string;
  readonly line: number;
  readonly kind: string;
  readonly message: string;
  readonly suggestion: string;
  readonly canonicalKeys?: readonly string[];
  readonly actualKeys?: readonly string[];
  readonly firstLine?: number;
  readonly pureValues?: boolean;
}

export interface RustBatchFileAstResult {
  readonly file: string;
  readonly sha256: string;
  readonly archSummary?: RustArchSourceSummary;
  readonly classMetrics?: RustFileClassMetrics;
  readonly valueImports?: readonly RustValueImportRef[];
  readonly testAssertions?: RustTestAssertionMetrics;
  readonly supacloudConfig?: ReadonlyArray<readonly [string, RustConfigAstRawValue]> | null;
  readonly legacyAotViolations?: readonly RawLegacyViolationDto[];
  readonly monomorphicShapeViolations?: readonly RawMonomorphicViolationDto[];
  readonly zeroEval?: RustZeroEvalCheckOutcome;
  readonly portabilityError?: string;
  readonly syntaxMatches?: readonly SyntaxPatternMatch[];
  readonly contentMap?: RustCompiledContentMapDto;
}

interface RustBatchAstResponse {
  readonly schema: string;
  readonly requestId?: string;
  readonly files: readonly RustBatchFileAstResult[];
}

interface CachedAstEntry {
  archSummary?: RustArchSourceSummary;
  classMetrics?: RustFileClassMetrics;
  valueImports?: readonly RustValueImportRef[];
  testAssertions?: RustTestAssertionMetrics;
  supacloudConfig?: { readonly tree: ReadonlyMap<string, RustConfigAstMapNode> | undefined };
  legacyByOpts?: Map<string, readonly LegacyAotViolation[]>;
  shapesByOpts?: Map<string, readonly MonomorphicShapeViolation[]>;
}

const astContentCache = new Map<string, CachedAstEntry>();

let cachedCommandKey: string | undefined;
let cachedResolvedCommand: readonly string[] | null = null;

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function fileModeTag(filePath: string): string {
  const clean = (filePath.split(/[?#]/u, 1)[0] ?? "").toLowerCase();
  if (clean.endsWith(".svelte")) return "svelte";
  if (clean.endsWith(".vue")) return "vue";
  if (clean.endsWith(".tsx")) return "tsx";
  if (clean.endsWith(".jsx")) return "jsx";
  if (clean.endsWith(".js") || clean.endsWith(".mjs") || clean.endsWith(".cjs")) return "js";
  return "ts";
}

function contentCacheKey(file: string, content: string): string {
  return `${fileModeTag(file)}:${sha256Hex(content)}`;
}

function legacyOptsCacheKey(opts: RustLegacyAotScanOptions): string {
  const allow = [...(opts.allowPackages ?? [])].sort().join(",");
  const extraEntries = Object.entries(opts.extraPackages ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const extra = extraEntries.map(([k, v]) => `${k}=>${v}`).join(",");
  const cjs = opts.forbidCjsSyntax !== false ? "1" : "0";
  return `${cjs}|${allow}|${extra}`;
}

function shapeOptsCacheKey(opts: RustMonomorphicShapeScanOptions): string {
  const del = opts.checkDeleteOperator !== false ? "1" : "0";
  const ret = opts.checkReturnFieldOrder !== false ? "1" : "0";
  return `${del}|${ret}`;
}

function touchCacheEntry(key: string): CachedAstEntry {
  const existing = astContentCache.get(key);
  if (existing) {
    astContentCache.delete(key);
    astContentCache.set(key, existing);
    return existing;
  }
  if (astContentCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = astContentCache.keys().next().value;
    if (oldest !== undefined) astContentCache.delete(oldest);
  }
  const fresh: CachedAstEntry = {};
  astContentCache.set(key, fresh);
  return fresh;
}

export function clearRustAstEngineCache(): void {
  astContentCache.clear();
  cachedCommandKey = undefined;
  cachedResolvedCommand = null;
  disposeRustAstWorker();
}

export function isRustAstEngineDisabled(): boolean {
  const raw = process.env["SUPACLOUD_DISABLE_RUST_AST"]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function isExecutableFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function whichBinary(name: string): string | null {
  if (typeof Bun !== "undefined" && typeof Bun.which === "function") {
    return Bun.which(name);
  }
  return null;
}

function probeEngineCommand(cmd: readonly string[]): boolean {
  const [exe, ...prefixArgs] = cmd;
  if (!exe) return false;
  try {
    const res = spawnSync(exe, [...prefixArgs, "--version"], {
      encoding: "utf8",
      timeout: 3000,
    });
    return res.status === 0 && typeof res.stdout === "string" && res.stdout.includes(RUST_AST_BATCH_SCHEMA);
  } catch {
    return false;
  }
}

export function resolveRustAstEngineCommand(): readonly string[] | null {
  if (isRustAstEngineDisabled()) return null;
  const envOverride = process.env["SUPACLOUD_APP_COMPILER_BIN"]?.trim() ?? "";
  if (cachedCommandKey === envOverride) {
    return cachedResolvedCommand;
  }

  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const binName = `supacloud-app-compiler${exeSuffix}`;
  const platformdName = `supacloud-platformd${exeSuffix}`;
  const cliName = `supacloud${exeSuffix}`;
  const srcDir = dirname(fileURLToPath(import.meta.url));

  const candidates: Array<readonly string[]> = [];
  if (envOverride) {
    candidates.push([envOverride]);
  }

  // 1. Direct `supacloud-app-compiler` binary (local worktree, root repo target, packaged bin, or PATH)
  const orderPairByMtime = (relPath: string, dbgPath: string): string[] => {
    const hasRel = isExecutableFile(relPath);
    const hasDbg = isExecutableFile(dbgPath);
    if (hasRel && hasDbg) {
      return statSync(dbgPath).mtimeMs > statSync(relPath).mtimeMs ? [dbgPath, relPath] : [relPath, dbgPath];
    }
    return [relPath, dbgPath];
  };
  const directPaths = [
    ...orderPairByMtime(
      resolve(srcDir, "../../../crates/target/release", binName),
      resolve(srcDir, "../../../crates/target/debug", binName),
    ),
    ...orderPairByMtime(
      resolve(srcDir, "../../../../../crates/target/release", binName),
      resolve(srcDir, "../../../../../crates/target/debug", binName),
    ),
    resolve(srcDir, "../bin", binName),
    resolve(srcDir, "../../cli/bin", binName),
  ];
  for (const p of directPaths) {
    if (isExecutableFile(p)) candidates.push([p]);
  }
  const pathAppCompiler = whichBinary("supacloud-app-compiler");
  if (pathAppCompiler) candidates.push([pathAppCompiler]);

  // 2. Unified `supacloud-platformd app-compiler` personality
  const platformdPaths = [
    resolve(srcDir, "../../../crates/target/release", platformdName),
    resolve(srcDir, "../../../crates/target/debug", platformdName),
    resolve(srcDir, "../../cli/bin", platformdName),
  ];
  for (const p of platformdPaths) {
    if (isExecutableFile(p)) candidates.push([p, "app-compiler"]);
  }
  const pathPlatformd = whichBinary("supacloud-platformd");
  if (pathPlatformd) candidates.push([pathPlatformd, "app-compiler"]);

  // 3. `supacloud app ast-engine` CLI subcommand
  const cliPaths = [
    resolve(srcDir, "../../../crates/target/release", cliName),
    resolve(srcDir, "../../../crates/target/debug", cliName),
  ];
  for (const p of cliPaths) {
    if (isExecutableFile(p)) candidates.push([p, "app", "ast-engine"]);
  }

  let resolved: readonly string[] | null = null;
  const seen = new Set<string>();
  for (const cand of candidates) {
    const key = cand.join("\0");
    if (seen.has(key)) continue;
    seen.add(key);
    if (probeEngineCommand(cand)) {
      resolved = cand;
      break;
    }
  }

  cachedCommandKey = envOverride;
  cachedResolvedCommand = resolved;
  return resolved;
}

export function isRustAstEngineAvailable(): boolean {
  return resolveRustAstEngineCommand() !== null;
}

function isAutofixKind(kind: string): kind is LegacyAotImportAutofixKind {
  return (
    kind === "uuid-v4-to-webcrypto"
    || kind === "strip-dotenv-config"
    || kind === "fetch-polyfill-to-globalthis"
  );
}

function normalizeLegacyViolations(rawList: readonly RawLegacyViolationDto[], targetFile: string): LegacyAotViolation[] {
  const out: LegacyAotViolation[] = [];
  for (const raw of rawList) {
    if (raw.kind !== "legacy-package" && raw.kind !== "cjs-syntax") continue;
    let autofix: LegacyAotPackageAutofix | undefined;
    if (raw.autofix && isAutofixKind(raw.autofix.kind)) {
      autofix = {
        kind: raw.autofix.kind,
        specifier: raw.autofix.specifier,
        ...(raw.autofix.localIdentifier !== undefined
          ? { localIdentifier: raw.autofix.localIdentifier }
          : {}),
      };
    }
    out.push({
      file: targetFile,
      line: raw.line,
      kind: raw.kind,
      ...(raw.specifier !== undefined ? { specifier: raw.specifier } : {}),
      ...(raw.packageName !== undefined ? { packageName: raw.packageName } : {}),
      ...(raw.replacement !== undefined ? { replacement: raw.replacement } : {}),
      message: raw.message,
      suggestion: raw.suggestion,
      ...(autofix ? { autofix } : {}),
    });
  }
  return out;
}

function normalizeMonomorphicViolations(
  rawList: readonly RawMonomorphicViolationDto[],
  targetFile: string,
): MonomorphicShapeViolation[] {
  const out: MonomorphicShapeViolation[] = [];
  for (const raw of rawList) {
    if (raw.kind !== "delete-property" && raw.kind !== "divergent-return-shape") continue;
    out.push({
      file: targetFile,
      line: raw.line,
      kind: raw.kind,
      message: raw.message,
      suggestion: raw.suggestion,
      ...(raw.canonicalKeys !== undefined ? { canonicalKeys: raw.canonicalKeys } : {}),
      ...(raw.actualKeys !== undefined ? { actualKeys: raw.actualKeys } : {}),
      ...(raw.firstLine !== undefined ? { firstLine: raw.firstLine } : {}),
      ...(raw.pureValues !== undefined ? { pureValues: raw.pureValues } : {}),
    });
  }
  return out;
}

export function convertRustConfigPropsToMap(
  props: ReadonlyArray<readonly [string, RustConfigAstRawValue]> | null | undefined,
): ReadonlyMap<string, RustConfigAstMapNode> | undefined {
  if (!props) return undefined;
  const convertNode = (val: RustConfigAstRawValue): RustConfigAstMapNode => {
    if (val.kind === "object") {
      const m = new Map<string, RustConfigAstMapNode>();
      for (const [k, child] of val.props) {
        m.set(k, convertNode(child));
      }
      return { kind: "object", props: m };
    }
    if (val.kind === "array") {
      return { kind: "array", items: val.items.map(convertNode) };
    }
    return val;
  };
  const root = new Map<string, RustConfigAstMapNode>();
  for (const [k, child] of props) {
    root.set(k, convertNode(child));
  }
  return root;
}

function ingestBatchResultsIntoCache(
  results: readonly RustBatchFileAstResult[],
  ops: RustBatchRequestedOps,
): void {
  const legacyKey = ops.legacyAot ? legacyOptsCacheKey(ops.legacyAot) : undefined;
  const shapesKey = ops.monomorphicShapes ? shapeOptsCacheKey(ops.monomorphicShapes) : undefined;

  for (const res of results) {
    const key = `${fileModeTag(res.file)}:${res.sha256}`;
    const entry = touchCacheEntry(key);
    if (res.archSummary !== undefined) entry.archSummary = res.archSummary;
    if (res.classMetrics !== undefined) entry.classMetrics = res.classMetrics;
    if (res.valueImports !== undefined) entry.valueImports = res.valueImports;
    if (res.testAssertions !== undefined) entry.testAssertions = res.testAssertions;
    if (ops.supacloudConfig) {
      entry.supacloudConfig = {
        tree: convertRustConfigPropsToMap(res.supacloudConfig),
      };
    }
    if (legacyKey !== undefined && res.legacyAotViolations !== undefined) {
      entry.legacyByOpts ??= new Map();
      entry.legacyByOpts.set(legacyKey, normalizeLegacyViolations(res.legacyAotViolations, res.file));
    }
    if (shapesKey !== undefined && res.monomorphicShapeViolations !== undefined) {
      entry.shapesByOpts ??= new Map();
      entry.shapesByOpts.set(shapesKey, normalizeMonomorphicViolations(res.monomorphicShapeViolations, res.file));
    }
  }
}

function filterUncachedFilesForOps(
  files: readonly RustBatchSourceFile[],
  ops: RustBatchRequestedOps,
): RustBatchSourceFile[] {
  if (ops.zeroEval || ops.portability || ops.syntaxPattern !== undefined || ops.linqCompile || ops.logdefEncoding) {
    return [...files];
  }
  const legacyKey = ops.legacyAot ? legacyOptsCacheKey(ops.legacyAot) : undefined;
  const shapesKey = ops.monomorphicShapes ? shapeOptsCacheKey(ops.monomorphicShapes) : undefined;
  const pending: RustBatchSourceFile[] = [];
  const seenKeys = new Set<string>();

  for (const f of files) {
    const key = contentCacheKey(f.file, f.content);
    if (seenKeys.has(key)) continue;
    const hit = astContentCache.get(key);
    const hasAll =
      hit !== undefined
      && (!ops.archSummary || hit.archSummary !== undefined)
      && (!ops.classMetrics || hit.classMetrics !== undefined)
      && (!ops.valueImports || hit.valueImports !== undefined)
      && (!ops.testAssertions || hit.testAssertions !== undefined)
      && (!ops.supacloudConfig || hit.supacloudConfig !== undefined)
      && (legacyKey === undefined || hit.legacyByOpts?.has(legacyKey) === true)
      && (shapesKey === undefined || hit.shapesByOpts?.has(shapesKey) === true);
    if (!hasAll) {
      seenKeys.add(key);
      pending.push(f);
    }
  }
  return pending;
}

export function runRustAstBatchSync(
  files: readonly RustBatchSourceFile[],
  ops: RustBatchRequestedOps,
): readonly RustBatchFileAstResult[] | null {
  const cmd = resolveRustAstEngineCommand();
  if (!cmd) return null;
  if (files.length === 0) return [];
  const [exe, ...prefixArgs] = cmd;
  if (!exe) return null;

  const payload = JSON.stringify({ files, ops });
  const res = spawnSync(exe, [...prefixArgs, "batch"], {
    input: payload,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (res.status !== 0 || typeof res.stdout !== "string" || res.stdout.trim() === "") {
    return null;
  }
  try {
    const parsed = JSON.parse(res.stdout) as RustBatchAstResponse;
    if (parsed.schema !== RUST_AST_BATCH_SCHEMA || !Array.isArray(parsed.files)) {
      return null;
    }
    ingestBatchResultsIntoCache(parsed.files, ops);
    return parsed.files;
  } catch {
    return null;
  }
}

interface PendingWorkerRequest {
  readonly resolve: (resp: RustBatchAstResponse | null) => void;
  readonly ops: RustBatchRequestedOps;
}

const WORKER_IDLE_TIMEOUT_MS = 2500;
let activeWorkerProc: ChildProcessWithoutNullStreams | null = null;
let activeWorkerCmdKey = "";
let workerBuffer = "";
let workerReqSeq = 0;
let workerIdleTimer: ReturnType<typeof setTimeout> | null = null;
const pendingWorkerReqs = new Map<string, PendingWorkerRequest>();

function touchWorkerIdleTimer(): void {
  if (workerIdleTimer) clearTimeout(workerIdleTimer);
  if (pendingWorkerReqs.size > 0) {
    workerIdleTimer = null;
    return;
  }
  workerIdleTimer = setTimeout(() => {
    if (pendingWorkerReqs.size === 0) disposeRustAstWorker();
  }, WORKER_IDLE_TIMEOUT_MS);
  workerIdleTimer.unref?.();
}

function setPipeRef(stream: unknown, ref: boolean): void {
  if (!stream || typeof stream !== "object") return;
  if (ref) {
    if ("ref" in stream && typeof stream.ref === "function") stream.ref();
  } else if ("unref" in stream && typeof stream.unref === "function") {
    stream.unref();
  }
}

function syncWorkerPipeRefs(): void {
  if (!activeWorkerProc) return;
  const ref = pendingWorkerReqs.size > 0;
  setPipeRef(activeWorkerProc.stdout, ref);
  setPipeRef(activeWorkerProc.stderr, ref);
}

export function disposeRustAstWorker(): void {
  if (workerIdleTimer) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
  const proc = activeWorkerProc;
  activeWorkerProc = null;
  activeWorkerCmdKey = "";
  workerBuffer = "";
  if (proc) {
    try {
      proc.stdin.end();
      proc.kill();
    } catch {
      // Ignore teardown errors.
    }
  }
  for (const pending of pendingWorkerReqs.values()) {
    pending.resolve(null);
  }
  pendingWorkerReqs.clear();
}

process.once("beforeExit", disposeRustAstWorker);

function ensureRustAstWorker(cmd: readonly string[]): ChildProcessWithoutNullStreams | null {
  const key = cmd.join("\0");
  if (activeWorkerProc && activeWorkerCmdKey === key && !activeWorkerProc.killed) {
    return activeWorkerProc;
  }
  disposeRustAstWorker();
  const [exe, ...prefixArgs] = cmd;
  if (!exe) return null;
  try {
    const child = spawn(exe, [...prefixArgs, "worker"], { stdio: ["pipe", "pipe", "pipe"] });
    child.unref();
    setPipeRef(child.stdout, false);
    setPipeRef(child.stderr, false);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      workerBuffer += chunk;
      let nl = workerBuffer.indexOf("\n");
      while (nl !== -1) {
        const line = workerBuffer.slice(0, nl).trim();
        workerBuffer = workerBuffer.slice(nl + 1);
        if (line.length > 0) {
          try {
            const parsed = JSON.parse(line) as RustBatchAstResponse;
            const reqId = parsed.requestId;
            if (reqId && pendingWorkerReqs.has(reqId)) {
              const item = pendingWorkerReqs.get(reqId)!;
              pendingWorkerReqs.delete(reqId);
              if (parsed.schema === RUST_AST_BATCH_SCHEMA && Array.isArray(parsed.files)) {
                ingestBatchResultsIntoCache(parsed.files, item.ops);
                item.resolve(parsed);
              } else {
                item.resolve(null);
              }
            }
          } catch {
            // Malformed line; fail active requests cleanly.
          }
        }
        nl = workerBuffer.indexOf("\n");
      }
      syncWorkerPipeRefs();
      touchWorkerIdleTimer();
    });
    const onExit = () => {
      if (activeWorkerProc === child) {
        disposeRustAstWorker();
      }
    };
    child.on("error", onExit);
    child.on("close", onExit);
    activeWorkerProc = child;
    activeWorkerCmdKey = key;
    touchWorkerIdleTimer();
    return child;
  } catch {
    return null;
  }
}

export async function runRustAstBatchAsync(
  files: readonly RustBatchSourceFile[],
  ops: RustBatchRequestedOps,
): Promise<readonly RustBatchFileAstResult[] | null> {
  const cmd = resolveRustAstEngineCommand();
  if (!cmd) return null;
  if (files.length === 0) return [];

  const worker = ensureRustAstWorker(cmd);
  if (worker) {
    const requestId = `w-${String(++workerReqSeq)}`;
    const line = `${JSON.stringify({ requestId, files, ops })}\n`;
    const workerResp = await new Promise<RustBatchAstResponse | null>((resolvePromise) => {
      pendingWorkerReqs.set(requestId, { resolve: resolvePromise, ops });
      syncWorkerPipeRefs();
      if (workerIdleTimer) {
        clearTimeout(workerIdleTimer);
        workerIdleTimer = null;
      }
      worker.stdin.write(line, "utf8", (err) => {
        if (err) {
          pendingWorkerReqs.delete(requestId);
          syncWorkerPipeRefs();
          resolvePromise(null);
        }
      });
    });
    if (workerResp) return workerResp.files;
  }

  // Fallback to one-shot `batch` subprocess if persistent stdio worker restarted
  return runRustAstBatchSync(files, ops);
}

/** Asynchronously pre-warms the content-addressed AST cache for an entire file batch in ONE spawn. */
export async function primeRustAstBatchAsync(
  files: readonly RustBatchSourceFile[],
  ops: RustBatchRequestedOps,
): Promise<boolean> {
  if (!isRustAstEngineAvailable() || files.length === 0) return false;
  const uncached = filterUncachedFilesForOps(files, ops);
  if (uncached.length === 0) return true;
  const res = await runRustAstBatchAsync(uncached, ops);
  return res !== null;
}

/** Synchronously pre-warms the content-addressed AST cache for an entire file batch in ONE spawn. */
export function primeRustAstBatchSync(
  files: readonly RustBatchSourceFile[],
  ops: RustBatchRequestedOps,
): boolean {
  if (!isRustAstEngineAvailable() || files.length === 0) return false;
  const uncached = filterUncachedFilesForOps(files, ops);
  if (uncached.length === 0) return true;
  const res = runRustAstBatchSync(uncached, ops);
  return res !== null;
}

export function getRustArchSourceSummarySync(
  file: string,
  content: string,
): RustArchSourceSummary | null {
  if (!isRustAstEngineAvailable()) return null;
  const key = contentCacheKey(file, content);
  const cached = astContentCache.get(key)?.archSummary;
  if (cached !== undefined) return cached;
  const res = runRustAstBatchSync([{ file, content }], { archSummary: true });
  return res?.[0]?.archSummary ?? null;
}

export function getCachedRustClassMetrics(
  file: string,
  content: string,
): RustFileClassMetrics | null {
  if (isRustAstEngineDisabled()) return null;
  return astContentCache.get(contentCacheKey(file, content))?.classMetrics ?? null;
}

export function getCachedRustValueImports(
  file: string,
  content: string,
): readonly RustValueImportRef[] | null {
  if (isRustAstEngineDisabled()) return null;
  return astContentCache.get(contentCacheKey(file, content))?.valueImports ?? null;
}

export function scanLegacyAotWithRustSync(
  input: ScanLegacyAotPackageInput,
): LegacyAotViolation[] | null {
  if (!isRustAstEngineAvailable()) return null;
  const opts: RustLegacyAotScanOptions = {
    allowPackages: input.allowPackages ? [...input.allowPackages] : [],
    ...(input.extraPackages ? { extraPackages: input.extraPackages } : {}),
    forbidCjsSyntax: input.forbidCjsSyntax !== false,
  };
  const key = contentCacheKey(input.file, input.content);
  const optsKey = legacyOptsCacheKey(opts);
  const cached = astContentCache.get(key)?.legacyByOpts?.get(optsKey);
  if (cached !== undefined) {
    return cached.map((v) => (v.file === input.file ? v : { ...v, file: input.file }));
  }
  const res = runRustAstBatchSync([{ file: input.file, content: input.content }], { legacyAot: opts });
  const raw = res?.[0]?.legacyAotViolations;
  return raw ? normalizeLegacyViolations(raw, input.file) : null;
}

export function scanMonomorphicShapesWithRustSync(
  input: ScanMonomorphicShapeInput,
): MonomorphicShapeViolation[] | null {
  if (!isRustAstEngineAvailable()) return null;
  const opts: RustMonomorphicShapeScanOptions = {
    checkDeleteOperator: input.checkDeleteOperator !== false,
    checkReturnFieldOrder: input.checkReturnFieldOrder !== false,
  };
  const key = contentCacheKey(input.file, input.content);
  const optsKey = shapeOptsCacheKey(opts);
  const cached = astContentCache.get(key)?.shapesByOpts?.get(optsKey);
  if (cached !== undefined) {
    return cached.map((v) => (v.file === input.file ? v : { ...v, file: input.file }));
  }
  const res = runRustAstBatchSync([{ file: input.file, content: input.content }], { monomorphicShapes: opts });
  const raw = res?.[0]?.monomorphicShapeViolations;
  return raw ? normalizeMonomorphicViolations(raw, input.file) : null;
}

export function primeRustRatchetBatchSync(input: {
  readonly baseConfigSource?: string;
  readonly currentConfigSource?: string;
  readonly baseTestSourcesByFile?: Readonly<Record<string, string>>;
  readonly currentTestSourcesByFile?: Readonly<Record<string, string>>;
}): void {
  if (!isRustAstEngineAvailable()) return;
  const configFiles: RustBatchSourceFile[] = [];
  if (input.baseConfigSource && input.baseConfigSource.trim() !== "") {
    configFiles.push({ file: "supacloud.config.ts", content: input.baseConfigSource });
  }
  if (input.currentConfigSource && input.currentConfigSource.trim() !== "") {
    configFiles.push({ file: "supacloud.config.ts", content: input.currentConfigSource });
  }
  if (configFiles.length > 0) {
    primeRustAstBatchSync(configFiles, { supacloudConfig: true });
  }

  const testFiles: RustBatchSourceFile[] = [];
  for (const [file, content] of Object.entries(input.baseTestSourcesByFile ?? {})) {
    if (content.trim() !== "") testFiles.push({ file, content });
  }
  for (const [file, content] of Object.entries(input.currentTestSourcesByFile ?? {})) {
    if (content.trim() !== "") testFiles.push({ file, content });
  }
  if (testFiles.length > 0) {
    primeRustAstBatchSync(testFiles, { testAssertions: true });
  }
}

export function parseSupacloudConfigTreeWithRustSync(
  source: string,
): { readonly ok: true; readonly tree: ReadonlyMap<string, RustConfigAstMapNode> | undefined } | null {
  if (!isRustAstEngineAvailable()) return null;
  if (source.trim() === "") return { ok: true, tree: undefined };
  const key = contentCacheKey("supacloud.config.ts", source);
  const cached = astContentCache.get(key)?.supacloudConfig;
  if (cached !== undefined) return { ok: true, tree: cached.tree };
  const res = runRustAstBatchSync([{ file: "supacloud.config.ts", content: source }], {
    supacloudConfig: true,
  });
  if (!res || !res[0]) return null;
  return { ok: true, tree: convertRustConfigPropsToMap(res[0].supacloudConfig) };
}

export function countTestAssertionsWithRustSync(
  source: string,
  fileHint = "ratchet.test.ts",
): RustTestAssertionMetrics | null {
  if (!isRustAstEngineAvailable()) return null;
  if (source.trim() === "") return { assertions: 0, skips: 0 };
  const key = contentCacheKey(fileHint, source);
  const cached = astContentCache.get(key)?.testAssertions;
  if (cached !== undefined) return cached;
  const res = runRustAstBatchSync([{ file: fileHint, content: source }], { testAssertions: true });
  return res?.[0]?.testAssertions ?? null;
}

export async function runRustSyntaxPatternBatchAsync(
  files: readonly RustBatchSourceFile[],
  pattern: string,
): Promise<readonly SyntaxPatternMatch[] | null> {
  if (!isRustAstEngineAvailable()) return null;
  const trimmed = pattern.trim();
  if (trimmed === "" || files.length === 0) return [];
  const res = await runRustAstBatchAsync(files, { syntaxPattern: trimmed });
  if (!res) return null;
  const matches: SyntaxPatternMatch[] = [];
  for (const item of res) {
    for (const m of item.syntaxMatches ?? []) {
      matches.push(m);
    }
  }
  return matches;
}

export function runRustSyntaxPatternBatchSync(
  files: readonly RustBatchSourceFile[],
  pattern: string,
): readonly SyntaxPatternMatch[] | null {
  if (!isRustAstEngineAvailable()) return null;
  const trimmed = pattern.trim();
  if (trimmed === "" || files.length === 0) return [];
  const res = runRustAstBatchSync(files, { syntaxPattern: trimmed });
  if (!res) return null;
  const matches: SyntaxPatternMatch[] = [];
  for (const item of res) {
    for (const m of item.syntaxMatches ?? []) {
      matches.push(m);
    }
  }
  return matches;
}

export function verifyZeroEvalWithRustSync(
  code: string,
  options: RustZeroEvalVerifyOptions & { readonly label?: string },
): RustZeroEvalCheckOutcome | null {
  if (!isRustAstEngineAvailable()) return null;
  const file = options.label && /\.[cm]?[jt]sx?$/iu.test(options.label) ? options.label : "bundle.js";
  const res = runRustAstBatchSync([{ file, content: code }], {
    zeroEval: {
      disallowEval: options.disallowEval !== false,
      disallowDynamicImport: options.disallowDynamicImport !== false,
      disallowNativeAddons: options.disallowNativeAddons !== false,
      requireSelfContained: options.requireSelfContained !== false,
      disallowElysiaAdapter: options.disallowElysiaAdapter !== false,
    },
  });
  return res?.[0]?.zeroEval ?? null;
}

export function checkPortabilityWithRustSync(
  code: string,
  label: string,
  hostPrefixes: readonly string[],
): { readonly ok: boolean; readonly error?: string } | null {
  if (!isRustAstEngineAvailable()) return null;
  const res = runRustAstBatchSync([{ file: "bundle.js", content: code }], {
    portability: { label, hostPrefixes: [...hostPrefixes] },
  });
  if (!res || !res[0]) return null;
  const err = res[0].portabilityError;
  return err !== undefined ? { ok: false, error: err } : { ok: true };
}

export function compileLinqWithRustSync(
  fileName: string,
  content: string,
  request: RustLinqCompileRequest,
): RustCompiledContentMapDto | null {
  if (!isRustAstEngineAvailable()) return null;
  const res = runRustAstBatchSync([{ file: fileName, content }], { linqCompile: request });
  return res?.[0]?.contentMap ?? null;
}

export function compileLogdefWithRustSync(
  content: string,
  encoding: "utf-8" | "utf-16",
): RustCompiledContentMapDto | null {
  if (!isRustAstEngineAvailable()) return null;
  const res = runRustAstBatchSync([{ file: "events.logdef", content }], { logdefEncoding: encoding });
  return res?.[0]?.contentMap ?? null;
}
