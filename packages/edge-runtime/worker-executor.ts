import { heapStats } from "bun:jsc";
import {
  LEGACY_EDGE_RUNTIME_COMPAT_EPOCH,
  edgeRuntimeCompatFingerprint,
  edgeRuntimeCompatWindowFromEnv,
  parseEdgeRuntimeCompatConfig,
  resolveEdgeRuntimeCompat,
  resolveEdgeRuntimeCompatFlagsForEpoch,
  type EdgeRuntimeCompatConfig,
  type EdgeRuntimeCompatFlag,
  type ResolvedEdgeRuntimeCompat,
  type ResolvedEdgeRuntimeCompatFlags,
} from "@supacloud/delivery/runtime-compat";
import { BodyLimitError, positiveBytes, prepareResponseBody } from "./body-transfer";
import path from "path";
import { fileURLToPath } from "node:url";
import { isFrameworkRouterHandler, toFunctionLocalUrl } from "./function-routing";
import {
  init as initModuleLexer,
  parse as parseModuleImports,
} from "es-module-lexer";
import {
  assertPathInProject,
  assertRuntimeDependencyPath,
  DYNAMIC_CODE_DISABLED_MESSAGE,
  guardDynamicCodeApis,
  disableSubprocessApis,
  FILESYSTEM_DISABLED_MESSAGE,
  initializeProjectRootControl,
  isKnownRuntimeBuiltinSpecifier,
  NATIVE_LOADER_DISABLED_MESSAGE,
  SUBPROCESS_DISABLED_MESSAGE,
  tenantBuiltinSpecifier,
} from "./runtime-sandbox";
import {
  createEdgeOutboundFetch,
  trustedOriginsFromEnv,
  type EdgeProjectEgressPolicy,
} from "./outbound-egress-policy";
import { installEdgeFetchTlsPolicy, resolveEdgeFetchTlsPolicy } from "./fetch-tls-policy";
import { createFunctionTrace, installFunctionTracingFetch, runFunctionTrace, setTraceSpanSink, traceHeaders } from "./tracing";

installFunctionTracingFetch();
import type { EdgeFetchTlsPolicy } from "./fetch-tls-policy";
import {
  runWithPlatformBindings,
  type PgredisRuntimeBindingConfig,
  type PlatformRuntimeBindingConfig,
} from "./internal-bindings";
import {
  isCanonicalArtifactSha256,
  isEdgeRuntimePreheatIdentity,
  type EdgeRuntimePreheatIdentity,
} from "./preheat-attestation";
import { parentPort, type MessagePort } from "node:worker_threads";
import {
  assertTrustedFunctionArtifact,
  withTrustedFunctionArtifact,
} from "./trusted-function-files";
import { isFunctionBytecodeArtifact, type FunctionBytecodeArtifact } from "./function-bytecode-contract";

const runtimeBunFile = Bun.file.bind(Bun);
const setProjectRoot = initializeProjectRootControl();

export function getInjectedEnv(): Record<string, string> {
  return currentInjectedEnv;
}

if (!parentPort) throw new Error("This file must be run as a Worker");
await initModuleLexer();
disableSubprocessApis();
guardDynamicCodeApis((source) => {
  const [generatedImports] = parseModuleImports(source);
  if (generatedImports.length > 0) throw new Error(DYNAMIC_CODE_DISABLED_MESSAGE);
});

const MAX_MODULE_CACHE = 20;

type ModuleCacheEntry = {
  handler: unknown;
  functionId: string;
  projectRef: string;
  lastUsed: number;
};

type LoadModuleResult = {
  handler: unknown;
  cacheHit: boolean;
  moduleCacheSize: number;
};

type InvalidateModuleMessage = { type: "invalidate_module"; functionId: string };
type InvalidateProjectMessage = { type: "invalidate_project"; projectRef: string };
type WorkerLifecycleMessage = { type: "cancel_current"; executionKey: string } | { type: "retire" };
type PreheatMessage = {
  type: "preheat";
  functionId: string;
  functionPath: string;
  projectRoot: string;
  projectRef: string;
  moduleVersion?: string;
  envProof?: string;
  artifactSha256?: string;
  compat?: EdgeRuntimeCompatConfig;
  bytecode?: "off" | "auto" | "required";
  bytecodeArtifact?: FunctionBytecodeArtifact;
  attestation?: EdgeRuntimePreheatIdentity;
  maxHeapBytes?: number;
  env: Record<string, string>;
  tlsPolicy?: EdgeFetchTlsPolicy;
  trustedEgressOrigins?: string[];
  egressPolicy?: EdgeProjectEgressPolicy;
  capabilities?: {
    secrets?: string[];
    outbound_hosts?: string[];
    bindings?: string[];
    background?: boolean;
  };
};
type ExecuteMessage = Omit<PreheatMessage, "type"> & {
  type?: undefined;
  executionKey?: string;
  traceSampleRate?: number;
  url: string;
  method: string;
  headers: Record<string, string | string[]>;
  body?: ArrayBuffer | null;
  internalBindings?: Omit<PgredisRuntimeBindingConfig, "signal">;
  platformBindings?: Omit<PlatformRuntimeBindingConfig, "signal">;
  egressPolicy?: EdgeProjectEgressPolicy;
  framework?: "fetch" | "elysia" | "hono" | "sveltekit-function";
  capabilities?: {
    secrets?: string[];
    outbound_hosts?: string[];
    bindings?: string[];
    background?: boolean;
  };
  limits?: {
    timeout_ms?: number;
    max_request_body_bytes?: number;
    max_response_body_bytes?: number;
    wait_until_timeout_ms?: number;
    max_heap_bytes?: number;
  };
};
type ParentMessage =
  | InvalidateModuleMessage
  | InvalidateProjectMessage
  | WorkerLifecycleMessage
  | PreheatMessage
  | ExecuteMessage;

const moduleCache = new Map<string, ModuleCacheEntry>();
// Engine imports outlive LRU entries. Track lifetime imports until Worker retirement.
const importedModules = new Set<string>();
let importedModuleBytes = 0;
const collectWorkerHeap = Bun.gc.bind(Bun);
const workerHeapBudget = positiveBytes(process.env.EDGE_WORKER_HEAP_BUDGET_BYTES, 128 * 1024 * 1024);
// `Bun.jsc.heapStats()` walks the heap: it costs hundreds of microseconds on a
// warm worker and milliseconds once a tenant has live data. Reporting live heap
// on every execution made that walk the most expensive part of a small request,
// so the snapshot is sampled on an interval and reused in between. Retirement
// decisions and the pool gauges only need eventually-fresh numbers.
const memorySampleIntervalMs = (() => {
  const raw = process.env.EDGE_WORKER_MEMORY_SAMPLE_INTERVAL_MS;
  const parsed = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 250;
})();
let sampledHeap = { heapSize: 0, heapCapacity: 0, extraMemorySize: 0 };
let sampledHeapAt = Number.NEGATIVE_INFINITY;
let sampledHeapBudget = workerHeapBudget;
function memorySnapshot(force = false, heapBudget = workerHeapBudget) {
  const now = performance.now();
  // A completed sample only describes the budget that produced it. Switching
  // between per-Function budgets must not reuse a stale pass/fail decision.
  if (force || heapBudget !== sampledHeapBudget || now - sampledHeapAt >= memorySampleIntervalMs) {
    let stats = heapStats();
    // A sampled heap includes collectible buffers. Reclaim only above the soft
    // budget before deciding whether the completed worker actually needs retirement.
    if (stats.heapSize > heapBudget) {
      collectWorkerHeap(true);
      stats = heapStats();
    }
    sampledHeap = {
      heapSize: stats.heapSize,
      heapCapacity: stats.heapCapacity,
      extraMemorySize: stats.extraMemorySize,
    };
    sampledHeapAt = performance.now();
    sampledHeapBudget = heapBudget;
  }
  return { ...sampledHeap, importedModuleBytes, importedModuleCount: importedModules.size };
}

function evictOldestModule() {
  while (moduleCache.size >= MAX_MODULE_CACHE) {
    let oldestKey: string = "";
    let oldestTime = Infinity;
    for (const [key, entry] of moduleCache) {
      if (entry.lastUsed < oldestTime) {
        oldestTime = entry.lastUsed;
        oldestKey = key;
      }
    }
    if (oldestKey) {
      moduleCache.delete(oldestKey);
    } else {
      break;
    }
  }
}

type ModuleIdentity = {
  functionId: string;
  functionPath: string;
  moduleVersion: string;
  envProof: string;
  artifactSha256: string;
  compatFingerprint: string;
};

function buildModuleCacheKey(identity: ModuleIdentity): string {
  return [
    identity.functionId,
    identity.functionPath,
    identity.moduleVersion,
    identity.envProof,
    identity.artifactSha256,
    identity.compatFingerprint,
  ].join("\n");
}

function buildModuleImportUrl(identity: ModuleIdentity): string {
  const query = new URLSearchParams({
    version: identity.moduleVersion,
    env_proof: identity.envProof,
    artifact_sha256: identity.artifactSha256,
    compat: identity.compatFingerprint,
  });
  return `${identity.functionPath}?${query.toString()}`;
}

function invalidateCachedModules(predicate: (entry: ModuleCacheEntry) => boolean): number {
  let invalidated: number = 0;
  for (const [key, entry] of moduleCache) {
    if (predicate(entry)) {
      moduleCache.delete(key);
      invalidated++;
    }
  }
  return invalidated;
}

/**
 * Bytecode-only host runtime isolation boundary:
 * `worker-executor.ts` runs inside the isolated Edge Runtime Worker thread (`--compile --bytecode`)
 * and dynamically loads SHA-256-attested tenant Function bundles (`file://` or cached bytecode
 * entries) after installing OS/global capability guards. Generated Function and Application
 * bundles themselves remain 100% zero-eval and zero-dynamic-import.
 */
async function importModuleHandler(importUrl: string): Promise<unknown> {
  const moduleNamespace = await import(importUrl) as Record<string, unknown>;
  return moduleNamespace.default
    || moduleNamespace.handler
    || moduleNamespace;
}

async function assertAttestedArtifact(
  functionPath: string,
  identity: EdgeRuntimePreheatIdentity | undefined,
): Promise<void> {
  if (!identity) return;
  await assertTrustedFunctionArtifact(functionPath, identity.artifact_sha256);
}

async function assertExpectedArtifact(
  functionPath: string,
  expectedSha256: string | undefined,
): Promise<void> {
  if (expectedSha256 === undefined) return;
  await assertTrustedFunctionArtifact(functionPath, expectedSha256);
}

const DISABLED_TENANT_MODULES = new Map([
  ["bun:ffi", SUBPROCESS_DISABLED_MESSAGE],
  ["child_process", SUBPROCESS_DISABLED_MESSAGE],
  ["cluster", SUBPROCESS_DISABLED_MESSAGE],
  ["node:child_process", SUBPROCESS_DISABLED_MESSAGE],
  ["node:cluster", SUBPROCESS_DISABLED_MESSAGE],
  ["node:worker_threads", SUBPROCESS_DISABLED_MESSAGE],
  ["worker_threads", SUBPROCESS_DISABLED_MESSAGE],
  ["fs", FILESYSTEM_DISABLED_MESSAGE],
  ["fs/promises", FILESYSTEM_DISABLED_MESSAGE],
  ["node:fs", FILESYSTEM_DISABLED_MESSAGE],
  ["node:fs/promises", FILESYSTEM_DISABLED_MESSAGE],
  ["bun:jsc", NATIVE_LOADER_DISABLED_MESSAGE],
  ["inspector", NATIVE_LOADER_DISABLED_MESSAGE],
  ["module", NATIVE_LOADER_DISABLED_MESSAGE],
  ["node:inspector", NATIVE_LOADER_DISABLED_MESSAGE],
  ["node:module", NATIVE_LOADER_DISABLED_MESSAGE],
  ["node:v8", NATIVE_LOADER_DISABLED_MESSAGE],
  ["node:vm", NATIVE_LOADER_DISABLED_MESSAGE],
  ["v8", NATIVE_LOADER_DISABLED_MESSAGE],
  ["vm", NATIVE_LOADER_DISABLED_MESSAGE],
]);

const COMPUTED_DYNAMIC_IMPORT_DISABLED_MESSAGE =
  "Computed dynamic imports are disabled in the multi-tenant Edge Runtime.";
const UNSUPPORTED_MODULE_PROTOCOL_MESSAGE =
  "Unsupported module URL protocol in the multi-tenant Edge Runtime.";
const RUNTIME_RESOLVED_MODULE_PREFIXES = [
  "node:",
  "bun:",
  "npm:",
];

function moduleLoader(filePath: string): "js" | "jsx" | "ts" | "tsx" | null {
  if (filePath.endsWith(".tsx")) return "tsx";
  if (filePath.endsWith(".jsx")) return "jsx";
  if (filePath.endsWith(".ts") || filePath.endsWith(".mts") || filePath.endsWith(".cts")) return "ts";
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs") || filePath.endsWith(".cjs")) return "js";
  return null;
}

function isDynamicImportLiteral(source: string, start: number, end: number): boolean {
  const expression = source.slice(start, end).trim();
  const quote = expression[0];
  if ((quote !== "\"" && quote !== "'" && quote !== "`") || expression.length < 2) {
    return false;
  }

  for (let index: number = 1; index < expression.length; index++) {
    const character = expression[index];
    if (character === "\\") {
      index++;
      continue;
    }
    if (quote === "`" && character === "$" && expression[index + 1] === "{") {
      return false;
    }
    if (character === quote) {
      return expression.slice(index + 1).trim() === "";
    }
  }
  return false;
}

async function assertTenantModuleGraphSafe(
  entryPath: string,
  visited = new Set<string>(),
  requireSingleFile = false,
): Promise<void> {
  const resolvedEntry = path.resolve(entryPath);
  if (visited.has(resolvedEntry)) return;
  visited.add(resolvedEntry);

  assertPathInProject(resolvedEntry);
  const loader = moduleLoader(resolvedEntry);
  if (!loader) return;
  const source = await Bun.file(resolvedEntry).text();
  const [moduleImports] = parseModuleImports(source);
  if (moduleImports.some((imported) => (
    imported.type === "dynamic" && !isDynamicImportLiteral(source, imported.start, imported.end)
  ))) {
    throw new Error(COMPUTED_DYNAMIC_IMPORT_DISABLED_MESSAGE);
  }
  const imports = new Bun.Transpiler({ loader })
    .scanImports(source);
  for (const imported of imports) {
    const disabledMessage = DISABLED_TENANT_MODULES.get(imported.path);
    if (disabledMessage) {
      throw new Error(disabledMessage);
    }
    if (tenantBuiltinSpecifier(imported.path)) {
      continue;
    }
    if (
      isKnownRuntimeBuiltinSpecifier(imported.path)
      || imported.path.startsWith("node:")
      || imported.path.startsWith("bun:")
    ) {
      throw new Error(NATIVE_LOADER_DISABLED_MESSAGE);
    }
    if (requireSingleFile) {
      throw new Error("Attested Function artifact must be a self-contained module");
    }
    let dependencyPath = imported.path;
    if (dependencyPath.startsWith("file:")) {
      dependencyPath = fileURLToPath(dependencyPath);
    } else if (/^[A-Za-z][A-Za-z\d+.-]*:/.test(dependencyPath)) {
      if (RUNTIME_RESOLVED_MODULE_PREFIXES.some((prefix) => dependencyPath.startsWith(prefix))) {
        continue;
      }
      throw new Error(UNSUPPORTED_MODULE_PROTOCOL_MESSAGE);
    } else if (!dependencyPath.startsWith(".") && !path.isAbsolute(dependencyPath)) {
      continue;
    } else if (!path.isAbsolute(dependencyPath)) {
      try {
        dependencyPath = Bun.resolveSync(imported.path, path.dirname(resolvedEntry));
      } catch {
        continue;
      }
    }
    try {
      assertPathInProject(dependencyPath);
    } catch {
      try {
        assertRuntimeDependencyPath(dependencyPath);
      } catch {
        throw new Error(`Access denied: module "${imported.path}" is outside the project directory`);
      }
      continue;
    }
    await assertTenantModuleGraphSafe(dependencyPath, visited, requireSingleFile);
  }
}

const originalProcessEnv = process.env;
const hostProcessEnv: Record<string, string | undefined> = { ...process.env };
const workerCompatWindow = edgeRuntimeCompatWindowFromEnv(hostProcessEnv);
const defaultCompatFingerprint = edgeRuntimeCompatFingerprint(
  LEGACY_EDGE_RUNTIME_COMPAT_EPOCH,
  resolveEdgeRuntimeCompatFlagsForEpoch(LEGACY_EDGE_RUNTIME_COMPAT_EPOCH),
);
const bunRuntime = (globalThis as unknown as { Bun?: { env: Record<string, string | undefined> } }).Bun;
const originalBunEnv = bunRuntime ? { ...bunRuntime.env } : null;
let envSnapshotActive: boolean = false;
let currentAbortController: AbortController | null = null;
let currentExecutionKey: string | undefined;
let currentInjectedEnv: Record<string, string> = {};
let currentWaitUntilTasks: Promise<unknown>[] = [];
let retiring: boolean = false;

async function resolveMessageTlsPolicy(
  tlsPolicy: EdgeFetchTlsPolicy | undefined,
): Promise<EdgeFetchTlsPolicy> {
  return tlsPolicy ?? await resolveEdgeFetchTlsPolicy(
    currentInjectedEnv,
    hostProcessEnv,
    (caFile) => runtimeBunFile(caFile).text(),
  );
}

function injectEnv(env: Record<string, string>) {
  if (envSnapshotActive) restoreEnv();
  currentInjectedEnv = { ...env };
  process.env = { ...env } as NodeJS.ProcessEnv;
  if (bunRuntime) {
    for (const key of Object.keys(bunRuntime.env)) {
      delete bunRuntime.env[key];
    }
    for (const [key, value] of Object.entries(env)) {
      bunRuntime.env[key] = value;
    }
  }
  envSnapshotActive = true;
}

function restoreEnv() {
  if (!envSnapshotActive) return;
  process.env = originalProcessEnv;
  if (bunRuntime && originalBunEnv) {
    for (const key of Object.keys(bunRuntime.env)) {
      delete bunRuntime.env[key];
    }
    for (const [key, value] of Object.entries(originalBunEnv)) {
      bunRuntime.env[key] = value;
    }
  }
  currentInjectedEnv = {};
  envSnapshotActive = false;
}

const originalConsole = {
  log: console.log,
  warn: console.warn,
  error: console.error,
  info: console.info,
  debug: console.debug,
};

const edgeRuntimeGlobal = globalThis as typeof globalThis & {
  EdgeRuntime?: {
    waitUntil(promise: unknown): void;
    readonly compat: {
      readonly epoch: number;
      readonly flags: ResolvedEdgeRuntimeCompatFlags;
      readonly rawFlags: readonly EdgeRuntimeCompatFlag[];
    };
  };
};

function setupConsoleCapture(functionId: string) {
  const sendLog = (stream: "stdout" | "stderr", level: string, ...args: unknown[]) => {
    try {
      postToParent({
        type: "log",
        timestamp: new Date().toISOString(),
        stream,
        level,
        message: args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" "),
        functionId,
      });
    } catch {}
  };

  console.log = (...args: unknown[]) => { originalConsole.log(...args); sendLog("stdout", "info", ...args); };
  console.warn = (...args: unknown[]) => { originalConsole.warn(...args); sendLog("stderr", "warn", ...args); };
  console.error = (...args: unknown[]) => { originalConsole.error(...args); sendLog("stderr", "error", ...args); };
  console.info = (...args: unknown[]) => { originalConsole.info(...args); sendLog("stdout", "info", ...args); };
  console.debug = (...args: unknown[]) => { originalConsole.debug(...args); sendLog("stdout", "debug", ...args); };
}

function restoreConsole() {
  console.log = originalConsole.log;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;
  console.info = originalConsole.info;
  console.debug = originalConsole.debug;
}

function runCleanup(cleanup: () => void): void {
  try {
    cleanup();
  } catch {
  }
}

function setupEdgeRuntimeCompat(
  backgroundAllowed = true,
  resolvedCompat: ResolvedEdgeRuntimeCompat,
) {
  currentWaitUntilTasks = [];
  const compatDescriptor = Object.freeze({
    epoch: resolvedCompat.compatEpoch,
    flags: Object.freeze({ ...resolvedCompat.resolvedFlags }),
    rawFlags: Object.freeze([...resolvedCompat.compatFlags]),
  });
  edgeRuntimeGlobal.EdgeRuntime = {
    compat: compatDescriptor,
    waitUntil(promise: PromiseLike<unknown> | unknown) {
      if (!backgroundAllowed) {
        throw new Error("EdgeRuntime.waitUntil is not enabled by the Function capability policy");
      }
      const task = Promise.resolve(promise).catch((error) => {
        console.error("[EdgeRuntime.waitUntil] background task failed", error);
      });
      currentWaitUntilTasks.push(task);
    },
  };
}

async function flushWaitUntilTasks(functionId: string) {
  if (currentWaitUntilTasks.length === 0) return;
  while (currentWaitUntilTasks.length > 0) {
    const tasks = currentWaitUntilTasks.splice(0);
    await Promise.allSettled(tasks);
  }
  postToParent({
    type: "wait_until_done",
    functionId,
  });
}

function clearEdgeRuntimeCompat() {
  currentWaitUntilTasks = [];
  delete edgeRuntimeGlobal.EdgeRuntime;
}

async function loadModule(input: {
  functionId: string;
  functionPath: string;
  projectRoot: string;
  moduleVersion?: string;
  projectRef: string;
  envProof?: string;
  artifactSha256?: string;
  compatFingerprint?: string;
  bytecodeArtifact?: FunctionBytecodeArtifact;
  bytecode?: "off" | "auto" | "required";
}): Promise<LoadModuleResult> {
  const derived = input.bytecodeArtifact;
  if (input.bytecode === "required" && !derived) {
    throw new Error("Required Function bytecode is not prepared");
  }
  if (derived) {
    if (!input.artifactSha256 || derived.sourceSha256 !== input.artifactSha256
      || input.bytecode === "off") throw new Error("Function bytecode source identity mismatch");
    assertPathInProject(derived.path);
    await assertExpectedArtifact(derived.path, derived.sha256);
    await assertExpectedArtifact(`${derived.path}.jsc`, derived.bytecodeSha256);
  }
  const identity: ModuleIdentity = {
    functionId: input.functionId,
    functionPath: input.functionPath,
    moduleVersion: input.moduleVersion || "unversioned",
    envProof: input.envProof || "unverified-env",
    artifactSha256: input.artifactSha256 || "unverified-artifact",
    compatFingerprint: input.compatFingerprint || defaultCompatFingerprint,
  };
  const cacheKey = `${buildModuleCacheKey(identity)}\n${derived?.path ?? ""}\n${derived?.sha256 ?? ""}`;
  const cached = moduleCache.get(cacheKey);
  if (cached) {
    try {
      await assertExpectedArtifact(input.functionPath, input.artifactSha256);
    } catch (error: unknown) {
      moduleCache.delete(cacheKey);
      throw error;
    }
    cached.lastUsed = Date.now();
    return { handler: cached.handler, cacheHit: true, moduleCacheSize: moduleCache.size };
  }

  evictOldestModule();

  await assertTenantModuleGraphSafe(
    input.functionPath,
    new Set<string>(),
    input.artifactSha256 !== undefined,
  );
  if (derived) await assertTenantModuleGraphSafe(derived.path, new Set<string>(), true);
  const importDerived = () => withTrustedFunctionArtifact(
    derived!.path, derived!.sha256,
    (jsPath) => withTrustedFunctionArtifact(
      `${derived!.path}.jsc`, derived!.bytecodeSha256,
      () => importModuleHandler(buildModuleImportUrl({ ...identity, functionPath: jsPath })),
    ),
  );
  if (!importedModules.has(cacheKey)) {
    importedModules.add(cacheKey);
    importedModuleBytes += runtimeBunFile(input.functionPath).size;
    if (derived) importedModuleBytes += runtimeBunFile(derived.path).size + runtimeBunFile(`${derived.path}.jsc`).size;
  }
  const handler = input.artifactSha256 === undefined
    ? await importModuleHandler(buildModuleImportUrl(identity))
    : await withTrustedFunctionArtifact(
        input.functionPath,
        input.artifactSha256,
        (descriptorPath) => derived ? importDerived()
          : importModuleHandler(buildModuleImportUrl({ ...identity, functionPath: descriptorPath })),
      );
  moduleCache.set(cacheKey, {
    handler,
    functionId: input.functionId,
    projectRef: input.projectRef,
    lastUsed: Date.now(),
  });
  return { handler, cacheHit: false, moduleCacheSize: moduleCache.size };
}

function coerceFunctionResult(result: unknown, strictResponseType: boolean): Response {
  if (result instanceof Response) return result;
  if (strictResponseType) {
    throw new TypeError("Function handler must return a Response instance");
  }
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
}

async function executeFunction(
  handler: unknown,
  request: Request,
  compatFlags: ResolvedEdgeRuntimeCompatFlags,
): Promise<Response> {
  if (typeof handler === "function") {
    const result = await handler(request);
    return coerceFunctionResult(result, compatFlags.strictResponseType);
  }

  if (handler && typeof handler === "object") {
    const objectHandler = handler as Record<string, unknown>;
    if (typeof objectHandler.handle === "function") {
      const result = await objectHandler.handle(request);
      return coerceFunctionResult(result, compatFlags.strictResponseType);
    }

    if (typeof objectHandler.fetch === "function") {
      const result = await objectHandler.fetch(request);
      return coerceFunctionResult(result, compatFlags.strictResponseType);
    }
  }

  throw new Error(
    "Function must export a default function or an object with handle()/fetch().",
  );
}


function isStringRecord(candidate: unknown): candidate is Record<string, string> {
  if (!candidate || typeof candidate !== "object") return false;
  return Object.values(candidate).every((entry) => typeof entry === "string");
}

function isHeaderRecord(candidate: unknown): candidate is Record<string, string | string[]> {
  if (!candidate || typeof candidate !== "object") return false;
  return Object.values(candidate).every((header) =>
    typeof header === "string"
      || Array.isArray(header) && header.every((entry) => typeof entry === "string")
  );
}

function isTlsPolicy(candidate: unknown): candidate is EdgeFetchTlsPolicy {
  if (!candidate || typeof candidate !== "object") return false;
  const policy = candidate as Record<string, unknown>;
  return typeof policy.source === "string"
    && ["none", "ca-inline", "ca-file", "insecure"].includes(policy.source)
    && (policy.ca === undefined || typeof policy.ca === "string")
    && (policy.rejectUnauthorized === undefined || typeof policy.rejectUnauthorized === "boolean");
}

function isValidCompatConfig(candidate: unknown): candidate is EdgeRuntimeCompatConfig {
  try {
    parseEdgeRuntimeCompatConfig(candidate);
    return true;
  } catch {
    return false;
  }
}

function hasPreheatArtifactFields(candidate: Record<string, unknown>): boolean {
  if (candidate.artifactSha256 !== undefined
    && !isCanonicalArtifactSha256(candidate.artifactSha256)) return false;
  if (candidate.attestation === undefined) return true;
  return isEdgeRuntimePreheatIdentity(candidate.attestation)
    && candidate.artifactSha256 === candidate.attestation.artifact_sha256;
}

function hasPreheatFields(candidate: Record<string, unknown>): boolean {
  return typeof candidate.functionId === "string"
    && typeof candidate.functionPath === "string"
    && typeof candidate.projectRoot === "string"
    && typeof candidate.projectRef === "string"
    && (candidate.moduleVersion === undefined || typeof candidate.moduleVersion === "string")
    && (candidate.envProof === undefined || typeof candidate.envProof === "string")
    && (candidate.compat === undefined || isValidCompatConfig(candidate.compat))
    && (candidate.bytecode === undefined || candidate.bytecode === "off"
      || candidate.bytecode === "auto" || candidate.bytecode === "required")
    && (candidate.bytecodeArtifact === undefined || isFunctionBytecodeArtifact(candidate.bytecodeArtifact))
    && (candidate.maxHeapBytes === undefined
      || typeof candidate.maxHeapBytes === "number"
      && Number.isSafeInteger(candidate.maxHeapBytes)
      && candidate.maxHeapBytes > 0)
    && hasPreheatArtifactFields(candidate)
    && isStringRecord(candidate.env)
    && (candidate.tlsPolicy === undefined || isTlsPolicy(candidate.tlsPolicy))
    && (candidate.egressPolicy === undefined || isEgressPolicy(candidate.egressPolicy))
    && (candidate.trustedEgressOrigins === undefined
      || (Array.isArray(candidate.trustedEgressOrigins)
        && candidate.trustedEgressOrigins.every((origin) => typeof origin === "string")));
}

function isExecuteMessage(candidate: Record<string, unknown>): boolean {
  return candidate.type === undefined
    && (candidate.executionKey === undefined || typeof candidate.executionKey === "string")
    && (candidate.traceSampleRate === undefined || typeof candidate.traceSampleRate === "number")
    && hasPreheatFields(candidate)
    && typeof candidate.url === "string"
    && typeof candidate.method === "string"
    && isHeaderRecord(candidate.headers)
    && (candidate.body == null || candidate.body instanceof ArrayBuffer)
    && (candidate.internalBindings === undefined || isInternalBindings(candidate.internalBindings))
    && (candidate.platformBindings === undefined || isPlatformBindings(candidate.platformBindings))
    && (candidate.egressPolicy === undefined || isEgressPolicy(candidate.egressPolicy));
}

function isEgressPolicy(candidate: unknown): candidate is EdgeProjectEgressPolicy {
  if (!candidate || typeof candidate !== "object") return false;
  const value = candidate as Record<string, unknown>;
  return typeof value.enabled === "boolean"
    && (value.mode === "allowlist" || value.mode === "denylist_private_only")
    && Array.isArray(value.allowed_domains)
    && Array.isArray(value.denied_domains)
    && Array.isArray(value.allowed_ports)
    && typeof value.allow_private_addresses === "boolean"
    && typeof value.max_redirects === "number";
}

function isInternalBindings(candidate: unknown): candidate is Omit<PgredisRuntimeBindingConfig, "signal"> {
  if (!candidate || typeof candidate !== "object") return false;
  const value = candidate as Record<string, unknown>;
  return typeof value.baseUrl === "string"
    && typeof value.capabilityToken === "string"
    && typeof value.timeoutMs === "number";
}

function isPlatformBindings(candidate: unknown): candidate is Omit<PlatformRuntimeBindingConfig, "signal"> {
  if (!candidate || typeof candidate !== "object") return false;
  const value = candidate as Record<string, unknown>;
  return typeof value.managementApiUrl === "string"
    && typeof value.projectRef === "string"
    && typeof value.capabilityToken === "string"
    && typeof value.timeoutMs === "number";
}

function isParentMessage(message: unknown): message is ParentMessage {
  if (!message || typeof message !== "object") return false;
  const candidate = message as Record<string, unknown>;
  if (candidate.type === "retire") return true;
  if (candidate.type === "cancel_current") return typeof candidate.executionKey === "string";
  if (candidate.type === "invalidate_module") return typeof candidate.functionId === "string";
  if (candidate.type === "invalidate_project") return typeof candidate.projectRef === "string";
  if (candidate.type === "preheat") return hasPreheatFields(candidate);
  return isExecuteMessage(candidate);
}

function postToParent(message: unknown, transferList: (ArrayBuffer | MessagePort)[] = []) {
  if (retiring) return;
  parentPort!.postMessage(message, transferList);
}

/**
 * Combine trusted origins derived from the tenant dispatch env with the
 * host-only allowlist of additional egress origins. Host entries are resolved
 * in the main process and passed through the dispatch message because Bun
 * workers do not reliably inherit the parent process env. Keeping the host
 * list out of the tenant env prevents tenants from widening their own egress
 * surface by setting the same variable in project env.
 */
function mergeTrustedOrigins(
  env: Record<string, string>,
  hostTrustedOrigins: readonly string[] | undefined,
): string[] {
  const merged = new Set<string>(trustedOriginsFromEnv(env));
  for (const origin of hostTrustedOrigins ?? []) {
    merged.add(origin);
  }
  return [...merged];
}

function installOutboundHostPolicy(
  allowedHosts: string[] | undefined,
  env: Record<string, string>,
  egressPolicy?: EdgeProjectEgressPolicy,
  hostTrustedOrigins?: readonly string[],
  compatFlags?: ResolvedEdgeRuntimeCompatFlags,
): () => void {
  const originalFetch = globalThis.fetch;
  const envAllowPrivate = hostProcessEnv.SUPACLOUD_EDGE_ALLOW_PRIVATE_EGRESS === "true"
    || env.SUPACLOUD_EDGE_ALLOW_PRIVATE_EGRESS === "true";
  const activePolicy = egressPolicy?.enabled ? egressPolicy : undefined;
  const allowPrivate = envAllowPrivate || Boolean(activePolicy?.allow_private_addresses);
  globalThis.fetch = createEdgeOutboundFetch(originalFetch, {
    allowedHosts,
    ...(activePolicy
      ? {
          mode: activePolicy.mode,
          policyAllowedHosts: activePolicy.allowed_domains,
          deniedHosts: activePolicy.denied_domains,
          allowedPorts: activePolicy.allowed_ports,
          maxRedirects: activePolicy.max_redirects,
        }
      : {}),
    trustedOrigins: mergeTrustedOrigins(env, hostTrustedOrigins),
    allowPrivate,
    strictFetchRedirectError: compatFlags?.strictFetchRedirectError === true,
    strictFetchCacheMode: compatFlags?.strictFetchCacheMode === true,
  });
  return () => {
    globalThis.fetch = originalFetch;
  };
}

async function onParentMessage(msg: unknown): Promise<void> {
  if (!isParentMessage(msg)) {
    console.warn("[Worker] Ignoring invalid parent message");
    return;
  }

  if (msg.type === "retire") {
    if (retiring) return;
    retiring = true;
    currentAbortController?.abort(new DOMException("Worker retiring", "AbortError"));
    parentPort!.off("message", onParentMessage);
    parentPort!.close();
    return;
  }

  if (retiring) return;

  if (msg.type === "invalidate_module") {
    const invalidated = invalidateCachedModules((entry) => entry.functionId === msg.functionId);
    postToParent({
      type: "invalidate_done",
      functionId: msg.functionId,
      invalidated,
      moduleCacheSize: moduleCache.size,
    });
    return;
  }

  if (msg.type === "invalidate_project") {
    const invalidated = invalidateCachedModules((entry) => entry.projectRef === msg.projectRef);
    postToParent({
      type: "invalidate_done",
      projectRef: msg.projectRef,
      invalidated,
      moduleCacheSize: moduleCache.size,
    });
    return;
  }

  if (msg.type === "preheat") {
    let restoreOutboundHostPolicy = () => {};
    try {
      const resolvedCompat = resolveEdgeRuntimeCompat(msg.compat, workerCompatWindow);
      const env = msg.env || {};
      setProjectRoot(msg.projectRoot || path.dirname(msg.functionPath));
      injectEnv(env);
      setupEdgeRuntimeCompat(msg.capabilities?.background !== false, resolvedCompat);
      const restoreFetchTlsPolicy = installEdgeFetchTlsPolicy(
        await resolveMessageTlsPolicy(msg.tlsPolicy),
      );
      try {
        restoreOutboundHostPolicy = installOutboundHostPolicy(
          msg.capabilities?.outbound_hosts,
          env,
          msg.egressPolicy,
          msg.trustedEgressOrigins,
          resolvedCompat.resolvedFlags,
        );
        await assertAttestedArtifact(msg.functionPath, msg.attestation);
        const moduleLoad = await loadModule({
          functionId: msg.functionId,
          functionPath: msg.functionPath,
          projectRoot: msg.projectRoot,
          moduleVersion: msg.moduleVersion,
          projectRef: msg.projectRef,
          envProof: msg.envProof,
          artifactSha256: msg.artifactSha256,
          compatFingerprint: resolvedCompat.fingerprint,
          bytecodeArtifact: msg.bytecodeArtifact,
          bytecode: msg.bytecode,
        });
        await assertAttestedArtifact(msg.functionPath, msg.attestation);
        await flushWaitUntilTasks(msg.functionId);
        postToParent({
          type: "preheat_done",
          ...memorySnapshot(true, msg.maxHeapBytes),
          functionId: msg.functionId,
          moduleCacheHit: moduleLoad.cacheHit,
          moduleCacheSize: moduleLoad.moduleCacheSize,
          attestation: msg.attestation
            ? { ...msg.attestation, module_loaded: true }
            : undefined,
        });
      } finally {
        runCleanup(restoreOutboundHostPolicy);
        runCleanup(restoreFetchTlsPolicy);
        runCleanup(clearEdgeRuntimeCompat);
      }
    } catch (err: unknown) {
      postToParent({
        type: "preheat_error",
        functionId: msg.functionId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      restoreEnv();
      setProjectRoot(null);
    }
    return;
  }

  if (msg.type === "cancel_current") {
    if (msg.executionKey !== currentExecutionKey) return;
    currentAbortController?.abort(new DOMException("Task cancelled", "AbortError"));
    postToParent({ type: "cancel_ack", executionKey: msg.executionKey });
    return;
  }

  const {
    functionId,
    functionPath,
    projectRoot,
    env,
    tlsPolicy,
    url,
    method,
    headers,
    body,
    internalBindings,
    platformBindings,
  } = msg;

  const projectRef = msg.projectRef;
  const requestAbortController = new AbortController();
  currentAbortController = requestAbortController;
  currentExecutionKey = msg.executionKey;
  let restoreFetchTlsPolicy = () => {};
  let restoreOutboundHostPolicy = () => {};

  await runWithPlatformBindings({
    pgredis: internalBindings
      ? { ...internalBindings, signal: requestAbortController.signal }
      : undefined,
    platform: platformBindings
      ? { ...platformBindings, signal: requestAbortController.signal }
      : undefined,
  }, async () => {
    try {
      const resolvedCompat = resolveEdgeRuntimeCompat(msg.compat, workerCompatWindow);
      setProjectRoot(projectRoot || path.dirname(functionPath));
      injectEnv(env);
      setupConsoleCapture(functionId);
      setupEdgeRuntimeCompat(msg.capabilities?.background !== false, resolvedCompat);
      restoreFetchTlsPolicy = installEdgeFetchTlsPolicy(
        await resolveMessageTlsPolicy(tlsPolicy),
      );
      restoreOutboundHostPolicy = installOutboundHostPolicy(
        msg.capabilities?.outbound_hosts,
        env,
        msg.egressPolicy,
        msg.trustedEgressOrigins,
        resolvedCompat.resolvedFlags,
      );
      const moduleLoad = await loadModule({
        functionId,
        functionPath,
        projectRoot,
        moduleVersion: msg.moduleVersion,
        projectRef,
        envProof: msg.envProof,
        artifactSha256: msg.artifactSha256,
        compatFingerprint: resolvedCompat.fingerprint,
        bytecodeArtifact: msg.bytecodeArtifact,
        bytecode: msg.bytecode,
      });
      // Retirement may arrive while module loading is suspended. Do not enter
      // tenant code after the worker has already closed its parent port.
      if (requestAbortController.signal.aborted) {
        const abortReason = requestAbortController.signal.reason;
        throw abortReason instanceof Error
          ? abortReason
          : new DOMException("Task cancelled", "AbortError");
      }
      try {
        await assertExpectedArtifact(functionPath, msg.artifactSha256);
        if (msg.bytecodeArtifact) {
          await assertExpectedArtifact(msg.bytecodeArtifact.path, msg.bytecodeArtifact.sha256);
          await assertExpectedArtifact(`${msg.bytecodeArtifact.path}.jsc`, msg.bytecodeArtifact.bytecodeSha256);
        }
      } catch (error: unknown) {
        invalidateCachedModules((entry) => entry.functionId === functionId);
        throw error;
      }
      postToParent({ type: "execution_started", functionId });
      const handler = moduleLoad.handler;
      const trace = projectRef ? createFunctionTrace(projectRef, new Headers(headers as Record<string, string>), msg.traceSampleRate) : undefined;
      let traceStatus = 500;
      await runFunctionTrace(trace, async () => {
          const handlerUrl = (msg.framework && msg.framework !== "fetch") || isFrameworkRouterHandler(handler)
            ? toFunctionLocalUrl(url)
            : url;
          const req = new Request(handlerUrl, {
            method,
            headers: trace ? traceHeaders(trace, headers as Record<string, string>) : new Headers(headers as Record<string, string>),
            body: body ? Buffer.from(body) : undefined,
            signal: requestAbortController.signal,
          });

          const result = await executeFunction(handler, req, resolvedCompat.resolvedFlags);
          const response = trace ? new Response(result.body, {
            status: result.status, statusText: result.statusText,
            headers: traceHeaders(trace, result.headers),
          }) : result;
          traceStatus = response.status;
          const maxResponseBody = msg.limits?.max_response_body_bytes;

          const resHeaders: Record<string, string | string[]> = {};
          response.headers.forEach((v, k) => {
            if (k.toLowerCase() === "set-cookie") {
              const cookies = response.headers.getSetCookie();
              if (cookies && cookies.length > 1) {
                resHeaders[k] = cookies;
                return;
              }
            }
            resHeaders[k] = v;
          });

          const prepared = response.body
            ? await prepareResponseBody(response.body, maxResponseBody,
                response.headers.get("content-type")?.includes("text/event-stream") === true,
                requestAbortController.signal)
            : { buffer: null };
          if ("port" in prepared && prepared.port) {
            postToParent({
              type: "stream_start", status: response.status, headers: resHeaders,
              port: prepared.port, moduleCacheHit: moduleLoad.cacheHit,
              moduleCacheSize: moduleLoad.moduleCacheSize,
            }, [prepared.port]);
            await prepared.run();
          } else {
            postToParent({
              status: response.status, headers: resHeaders, body: prepared.buffer,
              moduleCacheHit: moduleLoad.cacheHit, moduleCacheSize: moduleLoad.moduleCacheSize,
            }, prepared.buffer ? [prepared.buffer] : []);
          }

        }, () => traceStatus, functionId);
    } catch (err: unknown) {
      const aborted = currentAbortController?.signal.aborted || (err instanceof Error && err.name === "AbortError");
      // Bound before JSON encoding (control characters can expand sixfold).
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 4096);
      const errorBody = new TextEncoder().encode(JSON.stringify({
        error: message,
        name: err instanceof BodyLimitError ? "FunctionResponseLimitError" : err instanceof Error ? err.name.slice(0, 128) : "Error",
      })).buffer;
      postToParent({
        status: aborted ? 499 : err instanceof BodyLimitError ? 502 : 500,
        headers: { "Content-Type": "application/json" },
        body: errorBody,
      }, [errorBody]);
    } finally {
      // Tasks may also be registered by body production, nested tasks, or a failing handler.
      postToParent({ type: "response_complete", waitUntilPending: currentWaitUntilTasks.length > 0 });
      await flushWaitUntilTasks(functionId);
      runCleanup(restoreOutboundHostPolicy);
      runCleanup(restoreFetchTlsPolicy);
      currentAbortController = null;
      currentExecutionKey = undefined;
      runCleanup(clearEdgeRuntimeCompat);
      runCleanup(restoreEnv);
      runCleanup(restoreConsole);
      runCleanup(() => setProjectRoot(null));
      postToParent({ type: "execution_complete", ...memorySnapshot(false, msg.maxHeapBytes) });
    }
  });
}

setTraceSpanSink((span) => postToParent({ type: "trace_span", span }));
parentPort.on("message", onParentMessage);
