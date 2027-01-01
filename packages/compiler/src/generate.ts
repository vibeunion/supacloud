import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type {
  ApplicationGraph,
  AspectRefNode,
  ControllerNode,
  CompiledExecutionManifest,
  ModuleNode,
  OpenApiOptions,
  ProviderNode,
  RouteNode,
  Scope,
  StaticAspectJsonValue,
  ValidateOptions,
  WebMcpOptions,
} from "./types";
import {
  camelName,
  joinRoutePaths,
} from "./util";
import { buildCompilerModelContextManifest, renderCompilerLlmsTxt } from "./agent-surface";
import type { AgentSurfaceOptions } from "./agent-surface";
import { buildContractManifest, type ContractManifest } from "./contract-manifest";
import { renderAspectIntrospectionJson } from "./aspect-introspection";
import { renderTrustAxiomsManifest } from "./trust-axioms";
import { MONOMORPHIC_CACHE_KEY_HELPER_CODE } from "./cache-and-invariant-aot";
import { buildHealthCheckGraph, renderHealthGraphModule } from "./health-graph";
import { collectEffectiveContractSpecs, renderContractsModule } from "./contract-codegen";
import { renderImagePresetsModule, renderStorageBucketsModule } from "./infra-governance";
import { renderPiiRedactorsModule } from "./pii-codegen";
import type { PiiRedactorSpec } from "./types";
import type { EnvSchemaConfig } from "./architecture-governance";
import { generateClientEnvModule, generateViteEnvDts } from "./client-web-governance";
import type { DataCatalogDocument } from "./data-catalog";
import {
  generateEnvModule,
  generateFeatureManifestFromGraph,
  generateModelSchemasFromCatalog,
  generateSlicesRegistryFromGraph,
  generateSqlRowMappersFromCatalog,
  generateTypedCommandTxFromCatalog,
} from "./data-catalog-generators";
import {
  extractPiiRedactorsFromZModel,
  generateAiDigest,
  generateApiSmokeTestsFromGraph,
  generateApprovalsFromCatalog,
  generateCacheTagsFromGraph,
  generateCommandContractsFromGraph,
  generateDevPersonasFromCatalog,
  generateFsmFromCatalog,
  generateHybridSearchClientFromCatalog,
  generateI18nCatalogFromCatalog,
  generateModelFactoriesFromCatalog,
  generateOfficeContractsFromCatalog,
  generateOutboxEventSchemasFromCatalog,
  generateQueryBridgeFromCatalogAndGraph,
  generateRlsMatrixTestsFromCatalog,
  generateUiCatalogFromCatalog,
} from "./vibecoding-generators";
import { canonical, digest } from "./delivery-files";
import { computeContractStageSignature, createSemanticSnapshot } from "./semantic";
import { featureTransitionForRoute } from "./feature";
import { resolveModuleBoundaries } from "./profiles";
import { createExecutionPlans } from "./inspect";
import { collectModuleWovenAspects, dependencyFlags, moduleDependencies, resolveDependency } from "./di-resolution";
import {
  classifyNativeRoutePipelineReasons,
  collectCompiledRouteValidators,
  extractCatalogRouteSchemas,
  type CollectedCompiledRouteValidators,
} from "./route-schema-aot";
import type {
  CompilerIncrementalStage,
  CompilerStageCache,
} from "./types";
import {
  renderWebMcpModule,
} from "./webmcp-codegen";

import {
  HEADER,
  ImportManager,
  normalizedResponseEntries,
  pascalName,
  type GenerateOptions,
} from "./codegen-shared";
import { renderClient } from "./client-codegen";
import {
  collectPermissionBindings,
  renderOpenApi,
  renderPermissions,
  renderPermissionsManifest,
} from "./openapi-codegen";

export type { GenerateOptions } from "./codegen-shared";
export { renderClient } from "./client-codegen";
export {
  renderOpenApi,
  renderPermissions,
  renderPermissionsManifest,
} from "./openapi-codegen";

import {
  indent,
  lifecyclePlan,
  ModuleGenerator,
  orderProviders,
  usesDirectInvoker,
} from "./module-codegen";

const INTERFACES = `export type CompiledValueValidator = (value: unknown) => boolean;
export type CompiledParamsDecoder = (rawParams: Readonly<Record<string, string>>) => Record<string, unknown> | undefined;
export type CompiledQueryDecoder = (url: string) => Record<string, unknown> | undefined;
export type CompiledHeadersDecoder = (headersInput: Headers | Readonly<Record<string, unknown>>) => Record<string, unknown> | undefined;
export type CompiledCookieDecoder = (cookieInput: string | null | undefined | Readonly<Record<string, unknown>>) => Record<string, unknown> | undefined;
export type CompiledResponseSerializer = (value: unknown, normalize?: boolean) => string | undefined;

export interface CompiledRouteValidators {
  readonly body?: CompiledValueValidator;
  readonly params?: CompiledValueValidator;
  readonly query?: CompiledValueValidator;
  readonly headers?: CompiledValueValidator;
  readonly cookie?: CompiledValueValidator;
  readonly response?: CompiledValueValidator;
  readonly responses?: Readonly<Record<string | number, CompiledValueValidator>>;
  readonly sse?: CompiledValueValidator | Readonly<Record<string, CompiledValueValidator>>;
  readonly ndjson?: CompiledValueValidator;
}

export interface CompiledRouteDecoders {
  readonly params?: CompiledParamsDecoder;
  readonly query?: CompiledQueryDecoder;
  readonly headers?: CompiledHeadersDecoder;
  readonly cookie?: CompiledCookieDecoder;
}

export interface CompiledRouteSerializers {
  readonly response?: CompiledResponseSerializer;
  readonly responses?: Readonly<Record<string | number, CompiledResponseSerializer>>;
  readonly sse?: CompiledResponseSerializer | Readonly<Record<string, CompiledResponseSerializer>>;
  readonly ndjson?: CompiledResponseSerializer;
}

export interface CompiledJobValidators {
  readonly input?: CompiledValueValidator;
  readonly output?: CompiledValueValidator;
}

export interface CompiledRoute {
  parse?: "none";
  allowDeleteBody?: true;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
  path: string;
  handler: string;
  body?: unknown;
  params?: unknown;
  query?: unknown;
  headers?: unknown;
  cookie?: unknown;
  inputFields?: readonly ("body" | "params" | "query" | "headers" | "cookie" | "context")[];
  response?: unknown;
  responses?: Record<string | number, unknown>;
  sse?: unknown;
  ndjson?: unknown;
  /** Optional build-time static TypeBox Code() guards for zero-eval AOT hosts. */
  validators?: CompiledRouteValidators;
  /** Optional build-time static HTTP string-coercing params/query decoders. */
  decoders?: CompiledRouteDecoders;
  /** Optional build-time single-pass JSON response serializers + validators. */
  serializers?: CompiledRouteSerializers;
  effect?: {
    required: true;
    errors?: Array<{
      tag: string;
      status: number;
      code: string;
      message?: string;
      codeFromError?: boolean;
      messageFromError?: boolean;
      statusFromError?: boolean;
      retryable?: boolean;
      outcomeUnknown?: boolean;
    }>;
    dependencies?: string[];
    retry?: "none" | "explicit";
    maxAttempts?: number;
    timeoutMs?: number;
  };
  /** Simple route profile; no Effect interpreter or error mapping is required. */
  effectMode?: "simple";
  /** Compile-time ownership and transport classification for the route boundary. */
  contract?: {
    body?: "framework" | "domain";
    response?: "framework" | "trusted-json" | "native-json" | "binary" | "stream";
    evidence?: string;
  };
  /** Whether each declared schema is concrete or intentionally opaque. */
  schemaKinds?: Partial<Record<"body" | "params" | "query" | "headers" | "cookie" | "response" | "sse" | "ndjson", "opaque" | "declared">>;
  /** True when the handler returns a native Response rather than a framework value. */
  nativeResponse?: boolean;
  command?: string;
  /** Required built-in permission declared on the route or its governed command. */
  permission?: string;
  /** Explicit auth classification for this route. */
  auth?: "public" | "authenticated" | "permission";
  /** Transport-level idempotency contract, independent of route command binding. */
  idempotency?: "required" | "none";
  guards?: string[];
  canMatch?: string[];
  canDeactivate?: string[];
  resolvers?: Record<string, string>;
  redirectTo?: string;
  pathMatch?: "full" | "prefix";
  paramTransforms?: Record<string, "number" | "boolean" | "string">;
  paramDefaults?: Record<string, unknown>;
  queryTransforms?: Record<string, "number" | "boolean" | "string">;
  queryDefaults?: Record<string, unknown>;
  title?: string;
  data?: Record<string, unknown>;
  aspects?: CompiledAspect[];
  aspectPipeline?: CompiledAspectPipeline;
  invoker: (
    controller: unknown,
    request: {
      params?: Record<string, unknown>;
      query?: Record<string, unknown>;
      body?: unknown;
      headers?: Record<string, unknown>;
      cookie?: Record<string, unknown>;
      context?: unknown;
    },
  ) => Promise<unknown> | unknown;
  directInvoker?: (controller: unknown, context: unknown) => Promise<unknown> | unknown;
  directInvokerFast?: (controller: Record<string, unknown>, handler: (...args: unknown[]) => unknown, context: unknown) => Promise<unknown> | unknown;
  directInvokerZeroArg?: (controller: Record<string, unknown>, handler: () => unknown) => Promise<unknown> | unknown;
  directInvokerPositional?: (
    controller: Record<string, unknown>,
    handler: (...args: unknown[]) => unknown,
    params: Record<string, unknown>,
    query: Record<string, unknown>,
    headers: Record<string, unknown>,
    cookie: Record<string, unknown>,
    body: unknown,
    requestContext?: unknown,
  ) => Promise<unknown> | unknown;
  positionalParamsScalarOnly?: boolean;
  executionMode?: "direct" | "pipeline";
}

export interface CompiledCommand {
  rpc?: string;
  branches?: readonly CompiledCommandBranch[];
  branchesFallback?: "reject" | "command";
  className: string;
  name: string;
  permission: string;
  transaction: "required" | "none";
  audit?: string;
  idempotency: "required" | "none";
  tenantScope?: "required" | "none";
  standalone?: boolean;
  aspects?: CompiledAspect[];
  aspectPipeline?: CompiledAspectPipeline;
}

export interface CompiledCommandBranch {
  when: string;
  rpc: string;
  transaction?: "required" | "none" | string;
  audit?: string;
  idempotency?: "required" | "none" | string;
  boundary?: "database" | "external";
}

export interface CompiledJob {
  className: string;
  name: string;
  serviceKey: string;
  scope: "application" | "request" | "job";
  input?: unknown;
  output?: unknown;
  schemaKinds?: Partial<Record<"input" | "output", "opaque" | "declared">>;
  validators?: CompiledJobValidators;
  mode?: "task" | "workflow";
  timeoutSec?: number;
  maxAttempts?: number;
  idempotency?: "required" | "none";
  tenantScope?: "required" | "none";
  aspects?: CompiledAspect[];
  aspectPipeline?: CompiledAspectPipeline;
}

export interface CompiledAspectTargetMeta {
  readonly kind: "route" | "command" | "job";
  readonly name: string;
  readonly module: string;
  readonly moduleTags: readonly string[];
  readonly controller?: string;
  readonly handler?: string;
  readonly httpMethod?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
  readonly routePath?: string;
  readonly auth?: "public" | "authenticated" | "permission";
  readonly permission?: string;
  readonly idempotency: "required" | "none";
  readonly transaction: "required" | "none";
  readonly audit?: string;
  readonly cacheTags: readonly string[];
  readonly invalidateTags: readonly string[];
  readonly compiledCacheKey?: (input: unknown) => string;
}

export interface CompiledAspectContext {
  kind: "route" | "command" | "job";
  name: string;
  input: unknown;
  request?: Request;
  requestContext?: unknown;
  scope?: Record<string, unknown>;
  services?: Record<string, unknown>;
  metadata?: unknown;
  target?: CompiledAspectTargetMeta;
}

export type CompiledAspect = (
  context: CompiledAspectContext,
  next: () => unknown | Promise<unknown>,
) => unknown | Promise<unknown>;

export interface CompiledController {
  path: string;
  serviceKey: string;
  scope: "application" | "request" | "job";
  routes: CompiledRoute[];
}

export interface CompiledModule {
  name: string;
  createServices(
    deps: Record<string, unknown>,
    imported: Record<string, Record<string, unknown>>,
  ): Record<string, unknown>;
  /** Initializes application-scoped instances owned by this module. */
  initializeServices?(services: Record<string, unknown>): Promise<void>;
  /** Destroys application-scoped instances owned by this module. */
  destroyServices?(services: Record<string, unknown>): Promise<void>;
  createRequestScope?(
    services: Record<string, unknown>,
    ctx: unknown,
    imported?: Record<string, Record<string, unknown>>,
  ): Promise<Record<string, unknown>>;
  destroyRequestScope?(scope: Record<string, unknown>): Promise<void>;
  createJobScope?(
    services: Record<string, unknown>,
    ctx: unknown,
    imported?: Record<string, Record<string, unknown>>,
  ): Promise<Record<string, unknown>>;
  destroyJobScope?(scope: Record<string, unknown>): Promise<void>;
  controllers: CompiledController[];
  registerRoutes?(register: (controller: CompiledController, route: CompiledRoute, path: string) => void): void;
  commands: CompiledCommand[];
  jobs: CompiledJob[];
  aspects?: CompiledAspect[];
  aspectPipeline?: CompiledAspectPipeline;
}`;

const TYPE_GUARDS = `type CompiledAspectObserver = (stage: string, run: () => unknown | Promise<unknown>) => unknown | Promise<unknown>;

function readCompiledDependency(values: Record<string, unknown> | undefined, key: string, token: string, optional: boolean): unknown {
  if (values && Object.hasOwn(values, key)) return values[key];
  if (optional) return null;
  throw Object.assign(new Error("Missing compiled dependency: " + token), { code: "COMPILED_DEPENDENCY_MISSING", token });
}
type CompiledAspectPipeline = (context: CompiledAspectContext, next: () => unknown | Promise<unknown>, observe?: CompiledAspectObserver) => unknown | Promise<unknown>;

function resolveCompiledAspect(bag: Record<string, unknown> | undefined, slotKey: string, fallback: CompiledAspect): CompiledAspect {
  const candidate = bag?.[slotKey];
  return isFunction(candidate) ? (candidate as CompiledAspect) : fallback;
}

function compiledAspectError(code: string): Error & { code: string } {
  const message = code === "ASPECT_CONTINUATION_REUSED" ? "Aspect continuation called multiple times"
    : code === "ASPECT_CONTINUATION_CLOSED" ? "Aspect continuation is closed" : code;
  return Object.assign(new Error(message), { name: "AspectExecutionError", code });
}
function freezeCompiledAspectData(value: unknown, ancestors = new Set<object>()): void {
  if (typeof value === "function" || typeof value === "symbol") throw compiledAspectError("ASPECT_RESULT_NOT_DATA");
  if (value !== null && typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if ((!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) || ancestors.has(value)) {
      throw compiledAspectError("ASPECT_RESULT_NOT_DATA");
    }
    ancestors.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor?.get || descriptor?.set) throw compiledAspectError("ASPECT_RESULT_NOT_DATA");
      if (descriptor && "value" in descriptor) freezeCompiledAspectData(descriptor.value as unknown, ancestors);
    }
    ancestors.delete(value);
    Object.freeze(value);
  }
}
export async function compiledAspectStep(context: CompiledAspectContext, handler: () => unknown | Promise<unknown>, run: (next: () => Promise<unknown>) => unknown | Promise<unknown>): Promise<unknown> {
  const strict = context.kind === "command";
  let active = true, called = false, settled = false, failed = false;
  let failure: unknown, value: unknown;
  let pending: Promise<unknown> | undefined;
  let violation: Error | undefined;
  const next = (): Promise<unknown> => {
    if (!active || called) {
      violation = compiledAspectError(active ? "ASPECT_CONTINUATION_REUSED" : "ASPECT_CONTINUATION_CLOSED");
      return Promise.reject(violation);
    }
    called = true;
    pending = Promise.resolve().then(handler).then(result => {
      if (strict && !(result instanceof Response)) freezeCompiledAspectData(result);
      value = result;
      return result;
    });
    void pending.then(() => { settled = true; }, error => { settled = true; failed = true; failure = error; });
    return pending;
  };
  try {
    const result = await run(next);
    if (pending && !settled) throw compiledAspectError("ASPECT_CONTINUATION_UNAWAITED");
    if (strict) {
      if (violation) throw violation;
      if (!called) throw compiledAspectError("ASPECT_CONTINUATION_REQUIRED");
      if (failed) throw failure;
      if (!Object.is(result, value)) throw compiledAspectError("ASPECT_RESULT_REPLACED");
    }
    return result;
  } finally {
    active = false;
    if (pending) await pending.catch(() => {});
  }
}
export function observeCompiledAspect(observe: CompiledAspectObserver | undefined, stage: string, run: () => unknown | Promise<unknown>): unknown | Promise<unknown> {
  return observe ? observe(stage, run) : run();
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFunction(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

export function resolveFactoryValue(value: unknown): unknown {
  if (!isRecord(value) || !isFunction(value["factory"])) return undefined;
  return value["factory"]();
}

const scopeDestructions = new WeakMap<object, Promise<void>>();
const serviceDestructions = new WeakMap<object, Promise<void>>();
const platformDependencies = new WeakMap<object, Record<string, unknown>>();

function retainPlatformDependencies<T extends Record<string, unknown>>(services: T, deps: Record<string, unknown>): T {
  platformDependencies.set(services, deps);
  return services;
}

function destroyScopeInstances(
  scope: Record<string, unknown>,
  plan: readonly { key: string; index?: number }[],
): Promise<void> {
  const pending = scopeDestructions.get(scope);
  if (pending) return pending;
  const destruction = Promise.resolve().then(async () => {
    const errors: unknown[] = [];
    const seen = new Set<unknown>();
    for (const entry of [...plan].reverse()) {
      const value = scope[entry.key];
      const instance = entry.index === undefined ? value
        : isUnknownArray(value) ? value[entry.index] : undefined;
      if (seen.has(instance)) continue;
      seen.add(instance);
      try {
        if (isRecord(instance) && isFunction(instance["onDestroy"])) {
          await instance["onDestroy"]();
        } else if (isRecord(instance) && isFunction(instance["ngOnDestroy"])) {
          await instance["ngOnDestroy"]();
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "Scope destruction failed");
  });
  scopeDestructions.set(scope, destruction);
  return destruction;
}

type CompiledServiceLifecycleEntry = { key: string; index?: number };

export async function initializeServiceInstances(
  services: Record<string, unknown>,
  plan: readonly CompiledServiceLifecycleEntry[],
): Promise<void> {
  const seen = new Set<unknown>();
  for (const entry of plan) {
    const value = services[entry.key];
    const instance = entry.index === undefined
      ? value
      : isUnknownArray(value) ? value[entry.index] : undefined;
    if (seen.has(instance)) continue;
    seen.add(instance);
    if (!isRecord(instance) || !isFunction(instance["onInit"])) continue;
    await instance["onInit"]();
  }
}

export function destroyServiceInstances(
  services: Record<string, unknown>,
  plan: readonly CompiledServiceLifecycleEntry[],
): Promise<void> {
  const pending = serviceDestructions.get(services);
  if (pending) return pending;
  const destruction = Promise.resolve().then(async () => {
    const errors: unknown[] = [];
    const seen = new Set<unknown>();
    for (const entry of [...plan].reverse()) {
      const value = services[entry.key];
      const instance = entry.index === undefined
        ? value
        : isUnknownArray(value) ? value[entry.index] : undefined;
      if (seen.has(instance)) continue;
      seen.add(instance);
      if (!isRecord(instance)) continue;
      const hook = isFunction(instance["onDestroy"])
        ? instance["onDestroy"]
        : isFunction(instance["ngOnDestroy"]) ? instance["ngOnDestroy"] : undefined;
      if (!hook) continue;
      try {
        await hook.call(instance);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "Application service destruction failed");
  });
  serviceDestructions.set(services, destruction);
  return destruction;
}
`;


export interface RenderedArtifacts {
  applicationCode: string;
  manifestJson: string;
  executionPlan: CompiledExecutionManifest;
  contractsManifestJson: string;
  validatorsCode?: string;
  clientCode?: string;
  webMcpCode?: string;
  openApiCode?: string;
  permissionsCode?: string;
  permissionsManifestJson?: string;
  healthCode?: string;
  piiCode?: string;
  contractsCode?: string;
  storageBucketsCode?: string;
  imagePresetsCode?: string;
  modelsSchemaCode?: string;
  txCode?: string;
  envCode?: string;
  clientEnvCode?: string;
  viteEnvDtsCode?: string;
  featureManifestCode?: string;
  slicesCode?: string;
  commandsCode?: string;
  factoriesCode?: string;
  uiCatalogCode?: string;
  rlsMatrixCode?: string;
  fsmCode?: string;
  hybridSearchCode?: string;
  devPersonasCode?: string;
  cacheTagsCode?: string;
  queryBridgeCode?: string;
  outboxEventsCode?: string;
  approvalsCode?: string;
  apiSmokeCode?: string;
  i18nCode?: string;
  officeContractsCode?: string;
  sqlMappersCode?: string;
  aiDigestMarkdown?: string;
  aspectIntrospectionJson?: string;
  contractSnapshotJson?: string;
  trustAxiomsManifestJson?: string;
  llmsTxt?: string;
  modelContextManifestJson?: string;
}

/** Render application.ts and app.manifest.json content without file I/O. */
export function renderApplication(
  graph: ApplicationGraph,
  options: GenerateOptions,
): RenderedArtifacts {
  let modules = topoSortModules(graph);
  if (options.treeShakeUnusedProviders) {
    const referencedTokens = new Set<string>();
    for (const mod of graph.modules) {
      for (const exp of mod.exports) referencedTokens.add(exp);
      for (const ctrl of mod.controllers) {
        for (const d of ctrl.deps) referencedTokens.add(d);
        for (const d of ctrl.optionalDeps ?? []) referencedTokens.add(d);
        for (const d of ctrl.selfDeps ?? []) referencedTokens.add(d);
        for (const d of ctrl.skipSelfDeps ?? []) referencedTokens.add(d);
        for (const d of ctrl.hostDeps ?? []) referencedTokens.add(d);
      }
      for (const p of mod.providers) {
        for (const d of p.deps ?? []) referencedTokens.add(d);
        for (const d of p.optionalDeps ?? []) referencedTokens.add(d);
        for (const d of p.selfDeps ?? []) referencedTokens.add(d);
        for (const d of p.skipSelfDeps ?? []) referencedTokens.add(d);
        for (const d of p.hostDeps ?? []) referencedTokens.add(d);
        if (p.useExisting) referencedTokens.add(p.useExisting);
      }
      for (const aspect of collectModuleWovenAspects(mod)) {
        for (const d of aspect.deps ?? []) referencedTokens.add(d);
      }
    }
    modules = modules.map((mod) => ({
      ...mod,
      providers: mod.providers.filter((p) => p.providedIn !== "root" || p.multi || referencedTokens.has(p.token) || p.exported),
    }));
  }

  const stageCache = options.stageCache;
  const reusedStages: CompilerIncrementalStage[] = [];
  const regeneratedStages: CompilerIncrementalStage[] = [];
  const recordStage = (stage: CompilerIncrementalStage, reused: boolean): void => {
    if (reused) reusedStages.push(stage);
    else regeneratedStages.push(stage);
  };

  const omitRuntimeSchemas: boolean = options.omitRuntimeSchemas ?? true;
  const effectiveGenerateRouteValidators =
    options.staticRouteValidators !== undefined
      ? (options.generateRouteValidators === true)
      : (options.generateRouteValidators !== false);
  const catalogHash = options.catalog
    ? (options.catalogHash ?? digest(canonical(options.catalog)))
    : "";
  const zmodelSourceHash = options.zmodelSource
    ? createHash("sha256").update(options.zmodelSource).digest("hex")
    : "";
  const projectRoot = dirname(options.outDir) === options.rootDir ? options.rootDir : dirname(options.rootDir);

  // Stage 1: ZModel & Catalog-derived pure data artifacts
  const shouldEmitContractSnapshot = options.catalog !== undefined && (
    options.generateContractSnapshot === true
    || (options.generateContractSnapshot !== false && existsSync(join(projectRoot, ".supacloud", "contract-snapshot.json")))
  );
  const catalogArtifactsStageHash = digest(canonical({
    catalogHash,
    zmodelSourceHash,
    piiRedactors: options.piiRedactors ?? [],
    generateFactories: Boolean(options.generateFactories),
    generateUiCatalog: Boolean(options.generateUiCatalog),
    generateRlsMatrixTests: Boolean(options.generateRlsMatrixTests),
    generateFsm: options.generateFsm ?? null,
    generateHybridSearch: options.generateHybridSearch ?? null,
    generateDevPersonas: Boolean(options.generateDevPersonas),
    generateOutboxEvents: options.generateOutboxEvents ?? null,
    generateApprovals: options.generateApprovals ?? null,
    generateOfficeContracts: Boolean(options.generateOfficeContracts),
    generateSqlRowMappers: Boolean(options.generateSqlRowMappers),
    shouldEmitContractSnapshot,
  }));
  let piiCode: string | undefined;
  let modelsSchemaCode: string | undefined;
  let txCode: string | undefined;
  let factoriesCode: string | undefined;
  let uiCatalogCode: string | undefined;
  let rlsMatrixCode: string | undefined;
  let fsmCode: string | undefined;
  let hybridSearchCode: string | undefined;
  let devPersonasCode: string | undefined;
  let outboxEventsCode: string | undefined;
  let approvalsCode: string | undefined;
  let officeContractsCode: string | undefined;
  let sqlMappersCode: string | undefined;
  let contractSnapshotJson: string | undefined;
  let catalogArtifactsReused = false;

  if (stageCache?.catalogArtifacts?.stageHash === catalogArtifactsStageHash) {
    catalogArtifactsReused = true;
    const cachedCatalog = stageCache.catalogArtifacts;
    piiCode = cachedCatalog.piiCode;
    modelsSchemaCode = cachedCatalog.modelsSchemaCode;
    txCode = cachedCatalog.txCode;
    factoriesCode = cachedCatalog.factoriesCode;
    uiCatalogCode = cachedCatalog.uiCatalogCode;
    rlsMatrixCode = cachedCatalog.rlsMatrixCode;
    fsmCode = cachedCatalog.fsmCode;
    hybridSearchCode = cachedCatalog.hybridSearchCode;
    devPersonasCode = cachedCatalog.devPersonasCode;
    outboxEventsCode = cachedCatalog.outboxEventsCode;
    approvalsCode = cachedCatalog.approvalsCode;
    officeContractsCode = cachedCatalog.officeContractsCode;
    sqlMappersCode = cachedCatalog.sqlMappersCode;
    contractSnapshotJson = cachedCatalog.contractSnapshotJson;
  } else {
    const zmodelPiiSpecs = options.catalog && options.zmodelSource
      ? extractPiiRedactorsFromZModel(options.catalog, options.zmodelSource)
      : [];
    const mergedPiiSpecs = [
      ...(options.piiRedactors ?? []),
      ...zmodelPiiSpecs.filter((zp) => !(options.piiRedactors ?? []).some((ep) => ep.name === zp.name)),
    ];
    piiCode = mergedPiiSpecs.length > 0
      ? renderPiiRedactorsModule(mergedPiiSpecs).code
      : undefined;
    modelsSchemaCode = options.catalog ? generateModelSchemasFromCatalog(options.catalog) : undefined;
    txCode = options.catalog ? generateTypedCommandTxFromCatalog(options.catalog) : undefined;
    factoriesCode = options.generateFactories && options.catalog
      ? generateModelFactoriesFromCatalog(options.catalog, options.zmodelSource)
      : undefined;
    uiCatalogCode = options.generateUiCatalog && options.catalog
      ? generateUiCatalogFromCatalog(options.catalog, options.zmodelSource)
      : undefined;
    rlsMatrixCode = options.generateRlsMatrixTests && options.catalog
      ? generateRlsMatrixTestsFromCatalog(options.catalog, options.zmodelSource)
      : undefined;
    const hasFsmMeta = Boolean(options.zmodelSource && options.zmodelSource.includes("supacloud:transitions"));
    fsmCode = options.catalog && (options.generateFsm === true || (options.generateFsm !== false && hasFsmMeta))
      ? generateFsmFromCatalog(options.catalog, options.zmodelSource)
      : undefined;
    const hasHybridMeta = Boolean(options.zmodelSource && options.zmodelSource.includes("supacloud:hybridSearch"));
    hybridSearchCode = options.catalog && (options.generateHybridSearch === true || (options.generateHybridSearch !== false && hasHybridMeta))
      ? generateHybridSearchClientFromCatalog(options.catalog, options.zmodelSource)
      : undefined;
    devPersonasCode = options.generateDevPersonas && options.catalog
      ? generateDevPersonasFromCatalog(options.catalog, options.zmodelSource)
      : undefined;
    const hasOutboxMeta = Boolean(options.zmodelSource && options.zmodelSource.includes("supacloud:outbox"));
    outboxEventsCode = options.catalog && (options.generateOutboxEvents === true || (options.generateOutboxEvents !== false && hasOutboxMeta))
      ? generateOutboxEventSchemasFromCatalog(options.catalog, options.zmodelSource)
      : undefined;
    const hasApprovalMeta = Boolean(options.zmodelSource && options.zmodelSource.includes("supacloud:approval"));
    approvalsCode = options.catalog && (options.generateApprovals === true || (options.generateApprovals !== false && hasApprovalMeta))
      ? generateApprovalsFromCatalog(options.catalog, options.zmodelSource)
      : undefined;
    officeContractsCode = options.generateOfficeContracts && options.catalog
      ? generateOfficeContractsFromCatalog(options.catalog, options.zmodelSource)
      : undefined;
    sqlMappersCode = options.generateSqlRowMappers && options.catalog
      ? generateSqlRowMappersFromCatalog(options.catalog)
      : undefined;
    contractSnapshotJson = shouldEmitContractSnapshot && options.catalog
      ? `${JSON.stringify(options.catalog, null, 2)}\n`
      : undefined;
    if (stageCache) {
      stageCache.catalogArtifacts = {
        stageHash: catalogArtifactsStageHash,
        ...(piiCode === undefined ? {} : { piiCode }),
        ...(modelsSchemaCode === undefined ? {} : { modelsSchemaCode }),
        ...(txCode === undefined ? {} : { txCode }),
        ...(factoriesCode === undefined ? {} : { factoriesCode }),
        ...(uiCatalogCode === undefined ? {} : { uiCatalogCode }),
        ...(rlsMatrixCode === undefined ? {} : { rlsMatrixCode }),
        ...(fsmCode === undefined ? {} : { fsmCode }),
        ...(hybridSearchCode === undefined ? {} : { hybridSearchCode }),
        ...(devPersonasCode === undefined ? {} : { devPersonasCode }),
        ...(outboxEventsCode === undefined ? {} : { outboxEventsCode }),
        ...(approvalsCode === undefined ? {} : { approvalsCode }),
        ...(officeContractsCode === undefined ? {} : { officeContractsCode }),
        ...(sqlMappersCode === undefined ? {} : { sqlMappersCode }),
        ...(contractSnapshotJson === undefined ? {} : { contractSnapshotJson }),
      };
    }
  }
  if (options.zmodelCatalogReused !== undefined) {
    recordStage("zmodel-catalog", options.zmodelCatalogReused && catalogArtifactsReused);
  } else if (options.catalog !== undefined) {
    recordStage("zmodel-catalog", catalogArtifactsReused);
  }

  // Stage 2: TypeBox AOT Route/Job Validators, Decoders & Response Serializers
  const validatorModulesProjection = modules.map((mod) => ({
    name: mod.name,
    controllers: mod.controllers.map((ctrl) => ({
      className: ctrl.className,
      path: ctrl.path,
      file: ctrl.file,
      importPath: ctrl.importPath,
      schemaImports: ctrl.schemaImports,
      routes: ctrl.routes.map((r) => ({
        method: r.method,
        path: r.path,
        handler: r.handler,
        body: r.body,
        params: r.params,
        query: r.query,
        headers: r.headers,
        cookie: r.cookie,
        responses: r.responses,
        sse: r.sse,
        ndjson: r.ndjson,
        schemaKinds: r.schemaKinds,
        parse: r.parse,
        nativeResponse: r.nativeResponse,
        contract: r.contract,
      })),
    })),
    jobs: (mod.jobs ?? []).map((j) => ({
      className: j.className,
      name: j.name,
      serviceKey: j.serviceKey,
      input: j.input,
      output: j.output,
      schemaKinds: j.schemaKinds,
      schemaImports: j.schemaImports,
    })),
  }));
  const catalogRouteSchemasHash = options.catalog
    ? digest(canonical(Object.fromEntries(extractCatalogRouteSchemas(options.catalog))))
    : "";
  const validatorStageHash = digest(canonical({
    modules: validatorModulesProjection,
    routeSchemas: graph.routeSchemas ?? null,
    routeSchemaSkips: graph.routeSchemaSkips ?? null,
    routeReturnProvenance: graph.routeReturnProvenance ?? null,
    catalogHash,
    catalogRouteSchemasHash,
    effectiveGenerateRouteValidators,
    generateRouteDecoders: options.generateRouteDecoders ?? null,
    generateResponseSerializers: options.generateResponseSerializers ?? null,
    generateValidators: options.generateValidators ?? null,
  }));
  let routeValidators: CollectedCompiledRouteValidators;
  if (stageCache?.validators?.stageHash === validatorStageHash) {
    routeValidators = stageCache.validators.compiled;
    recordStage("validators", true);
  } else {
    routeValidators = collectCompiledRouteValidators(graph, modules, {
      generateRouteValidators: effectiveGenerateRouteValidators,
      ...(options.generateRouteDecoders === undefined ? {} : { generateRouteDecoders: options.generateRouteDecoders }),
      ...(options.generateResponseSerializers === undefined ? {} : { generateResponseSerializers: options.generateResponseSerializers }),
      ...(options.generateValidators === undefined ? {} : { generateValidators: options.generateValidators }),
      ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
    });
    if (stageCache) {
      stageCache.validators = {
        stageHash: validatorStageHash,
        compiled: routeValidators,
      };
    }
    recordStage("validators", false);
  }

  // Stage 3: Permission Catalog & Manifest
  const permissionBindings = collectPermissionBindings(graph);
  const permissionStageHash = digest(canonical({
    generatePermissions: Boolean(options.generatePermissions),
    permissionBindings,
  }));
  let permissionsCode: string | undefined;
  let permissionsManifestJson: string | undefined;
  if (stageCache?.permissions?.stageHash === permissionStageHash) {
    permissionsCode = stageCache.permissions.permissionsCode;
    permissionsManifestJson = stageCache.permissions.permissionsManifestJson;
    recordStage("permissions", true);
  } else {
    permissionsCode = options.generatePermissions ? renderPermissions(graph) : undefined;
    permissionsManifestJson = options.generatePermissions ? renderPermissionsManifest(graph) : undefined;
    if (stageCache) {
      stageCache.permissions = {
        stageHash: permissionStageHash,
        ...(permissionsCode === undefined ? {} : { permissionsCode }),
        ...(permissionsManifestJson === undefined ? {} : { permissionsManifestJson }),
      };
    }
    recordStage("permissions", false);
  }

  // Stage 4: Public Contracts (SDK client.ts, OpenAPI 3.1, llms.txt, model-context.json, commands.ts, cache-tags.ts, api-smoke.ts)
  const effectiveContracts = collectEffectiveContractSpecs(graph, options.contracts);
  const contractStageHash = computeContractStageSignature(graph);
  const shouldEmitTrustAxioms =
    options.generateTrustAxioms === true
    || (options.generateTrustAxioms !== false && existsSync(join(options.outDir, "trust-axioms.manifest.json")));
  const publicContractStageHash = digest(canonical({
    contractStageHash,
    effectiveContracts,
    rootDir: options.rootDir,
    outDir: options.outDir,
    generateClient: Boolean(options.generateClient),
    standaloneClientTypes: Boolean(options.standaloneClientTypes),
    generateWebMcp: Boolean(options.generateWebMcp),
    webMcp: options.webMcp ?? null,
    generateOpenApi: Boolean(options.generateOpenApi),
    openApi: options.openApi ?? null,
    generatePermissions: Boolean(options.generatePermissions),
    generateCommandContracts: Boolean(options.generateCommandContracts),
    generateCacheTags: Boolean(options.generateCacheTags),
    generateApiSmoke: Boolean(options.generateApiSmoke),
    shouldEmitTrustAxioms,
    routeReturnProvenance:
      (shouldEmitTrustAxioms || Boolean(options.generateOpenApi && options.openApi?.includeAotMetadata))
        ? (graph.routeReturnProvenance ?? null)
        : null,
    catalogHash,
  }));
  let contractsManifestJson: string;
  let trustAxiomsManifestJson: string | undefined;
  let clientCode: string | undefined;
  let webMcpCode: string | undefined;
  let openApiCode: string | undefined;
  let llmsTxt: string | undefined;
  let modelContextManifestJson: string | undefined;
  let commandsCode: string | undefined;
  let cacheTagsCode: string | undefined;
  let apiSmokeCode: string | undefined;
  if (stageCache?.publicContracts?.stageHash === publicContractStageHash) {
    const cachedPublic = stageCache.publicContracts;
    contractsManifestJson = cachedPublic.contractsManifestJson;
    trustAxiomsManifestJson = cachedPublic.trustAxiomsManifestJson;
    clientCode = cachedPublic.clientCode;
    webMcpCode = cachedPublic.webMcpCode;
    openApiCode = cachedPublic.openApiCode;
    llmsTxt = cachedPublic.llmsTxt;
    modelContextManifestJson = cachedPublic.modelContextManifestJson;
    commandsCode = cachedPublic.commandsCode;
    cacheTagsCode = cachedPublic.cacheTagsCode;
    apiSmokeCode = cachedPublic.apiSmokeCode;
    recordStage("public-contracts", true);
  } else {
    clientCode = options.generateClient ? renderClient(graph, options) : undefined;
    webMcpCode = options.generateWebMcp
      ? renderWebMcpModule(graph, {
          ...(options.webMcp ? { webMcp: options.webMcp } : {}),
          ...(options.catalog ? { catalog: options.catalog } : {}),
          ...(effectiveContracts.length > 0 ? { contracts: effectiveContracts } : {}),
        })
      : undefined;
    openApiCode = options.generateOpenApi
      ? renderOpenApi(graph, {
          ...options,
          ...(effectiveContracts.length > 0 ? { contracts: effectiveContracts } : {}),
        })
      : undefined;
    commandsCode = options.generateCommandContracts ? generateCommandContractsFromGraph(graph) : undefined;
    cacheTagsCode = options.generateCacheTags
      ? generateCacheTagsFromGraph(graph, options.catalog)
      : undefined;
    apiSmokeCode = options.generateApiSmoke
      ? generateApiSmokeTestsFromGraph(graph)
      : undefined;
    const contractsManifest: ContractManifest = buildContractManifest(graph, {
      client: clientCode !== undefined,
      openapi: openApiCode !== undefined,
      permissions: Boolean(options.generatePermissions),
    });
    contractsManifestJson = JSON.stringify(contractsManifest, null, 2) + "\n";
    trustAxiomsManifestJson = shouldEmitTrustAxioms
      ? renderTrustAxiomsManifest(graph, options.catalog ? { catalog: options.catalog } : {})
      : undefined;
    const agentSurfaceOptions: AgentSurfaceOptions = {
      ...(options.openApi?.title === undefined ? {} : { name: options.openApi.title }),
      ...(options.openApi?.version === undefined ? {} : { version: options.openApi.version }),
      ...(options.openApi?.description === undefined ? {} : { description: options.openApi.description }),
      ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
      ...(effectiveContracts.length > 0 ? { contracts: effectiveContracts } : {}),
      ...(openApiCode === undefined ? {} : { openapiPath: "/openapi.json" }),
    };
    modelContextManifestJson = openApiCode === undefined
      ? undefined
      : `${JSON.stringify(buildCompilerModelContextManifest(graph, agentSurfaceOptions), null, 2)}\n`;
    llmsTxt = openApiCode === undefined
      ? undefined
      : renderCompilerLlmsTxt(graph, agentSurfaceOptions);
    if (stageCache) {
      stageCache.publicContracts = {
        stageHash: publicContractStageHash,
        contractsManifestJson,
        ...(trustAxiomsManifestJson === undefined ? {} : { trustAxiomsManifestJson }),
        ...(clientCode === undefined ? {} : { clientCode }),
        ...(webMcpCode === undefined ? {} : { webMcpCode }),
        ...(openApiCode === undefined ? {} : { openApiCode }),
        ...(llmsTxt === undefined ? {} : { llmsTxt }),
        ...(modelContextManifestJson === undefined ? {} : { modelContextManifestJson }),
        ...(commandsCode === undefined ? {} : { commandsCode }),
        ...(cacheTagsCode === undefined ? {} : { cacheTagsCode }),
        ...(apiSmokeCode === undefined ? {} : { apiSmokeCode }),
      };
    }
    recordStage("public-contracts", false);
  }

  // Stage 5: Static DI Factories, Execution Plans & Application Manifest (application.ts, app.manifest.json)
  const semantic = createSemanticSnapshot(graph);
  const hasSliceCandidate = options.catalog !== undefined
    || existsSync(join(options.outDir, "slices.ts"))
    || graph.modules.some((mod) =>
      mod.commands.some((cmd) =>
        cmd.name.endsWith(".create")
        || cmd.name.endsWith(".approve")
        || cmd.name === "members.invite"
        || cmd.name.endsWith(".execute"),
      )
        && mod.controllers.some((ctrl) => ctrl.deps.some((dep) => graph.externalTokens.includes(dep))),
    );
  const shouldEmitAiDigest = options.generateAiDigest === true
    || (options.generateAiDigest !== false && existsSync(join(projectRoot, ".supacloud", "ai-digest.md")));
  const shouldEmitAspectIntrospection = options.generateAspectIntrospection === true
    || (options.generateAspectIntrospection !== false && existsSync(join(projectRoot, ".supacloud", "aspects.introspection.json")));
  const applicationStageHash = digest(canonical({
    semanticHash: semantic.semanticHash,
    modules: graph.modules,
    externalTokens: graph.externalTokens,
    tokenNames: graph.tokenNames ?? null,
    resources: graph.resources ?? null,
    resourceUses: graph.resourceUses ?? null,
    validatorStageHash,
    catalogHash,
    zmodelSourceHash,
    rootDir: options.rootDir,
    outDir: options.outDir,
    hostTarget: "bun-native",
    omitRuntimeSchemas,
    treeShakeUnusedProviders: Boolean(options.treeShakeUnusedProviders),
    staticRouteValidators: options.staticRouteValidators ?? null,
    moduleBoundaryPreset: options.moduleBoundaryPreset ?? null,
    moduleBoundaries: options.moduleBoundaries ?? null,
    generateHealth: Boolean(options.generateHealth),
    generateFeatureManifest: options.generateFeatureManifest ?? null,
    generateQueryBridge: Boolean(options.generateQueryBridge),
    generateI18n: Boolean(options.generateI18n),
    envSchema: options.envSchema ?? null,
    hasSliceCandidate,
    shouldEmitAiDigest,
    shouldEmitAspectIntrospection,
  }));

  let applicationCode: string;
  let manifestJson: string;
  let executionPlan: CompiledExecutionManifest;
  let healthCode: string | undefined;
  let envCode: string | undefined;
  let clientEnvCode: string | undefined;
  let viteEnvDtsCode: string | undefined;
  let featureManifestCode: string | undefined;
  let slicesCode: string | undefined;
  let queryBridgeCode: string | undefined;
  let i18nCode: string | undefined;
  let aiDigestMarkdown: string | undefined;
  let aspectIntrospectionJson: string | undefined;

  if (stageCache?.application?.stageHash === applicationStageHash) {
    const cachedApp = stageCache.application;
    applicationCode = cachedApp.applicationCode;
    manifestJson = cachedApp.manifestJson;
    executionPlan = cachedApp.executionPlan;
    healthCode = cachedApp.healthCode;
    envCode = cachedApp.envCode;
    clientEnvCode = cachedApp.clientEnvCode;
    viteEnvDtsCode = cachedApp.viteEnvDtsCode;
    featureManifestCode = cachedApp.featureManifestCode;
    slicesCode = cachedApp.slicesCode;
    queryBridgeCode = cachedApp.queryBridgeCode;
    i18nCode = cachedApp.i18nCode;
    aiDigestMarkdown = cachedApp.aiDigestMarkdown;
    aspectIntrospectionJson = cachedApp.aspectIntrospectionJson;
    recordStage("application-di", true);
  } else {
    const imports = new ImportManager(new Set(["CompiledApplicationModule"]));
    const factorySections: string[] = [];
    const descriptorEntries: string[] = [];
    for (const module of modules) {
      const gen = new ModuleGenerator(
        graph,
        module,
        imports,
        routeValidators,
        options.staticRouteValidators,
        omitRuntimeSchemas,
      );
      factorySections.push(...gen.renderFactories());
      descriptorEntries.push(gen.renderDescriptor());
    }

    applicationCode = [
      HEADER,
      "",
      ...imports.render(options.rootDir, options.outDir),
      ...(imports.size > 0 ? [""] : []),
      INTERFACES,
      "",
      TYPE_GUARDS,
      ...(factorySections.some((sec) => sec.includes("__serCacheScalar")) ? [MONOMORPHIC_CACHE_KEY_HELPER_CODE, ""] : []),
      "",
      ...(routeValidators.inlineValidatorsBlock.length > 0 ? [routeValidators.inlineValidatorsBlock, ""] : []),
      ...(modules.length > 0 ? [
        'export type CompiledApplicationModule = Omit<CompiledModule, "name" | "createServices"> & (',
        ...modules.map((module) =>
          `  | { name: ${JSON.stringify(module.name)}; createServices: typeof create${pascalName(module.name)}Services }`),
        ");",
      ] : ["export type CompiledApplicationModule = CompiledModule;"]),
      "",
      "export function createCompiledModules(): CompiledApplicationModule[] {",
      "  return [",
      ...descriptorEntries.map((entry) => indent(entry, 4) + ","),
      "  ];",
      "}",
      "",
      "export async function initializeApplication(services: Record<string, unknown>): Promise<void> {",
      '  const initializers = [services["environmentInitializer"] ?? services["supacloud.environment-initializer"], services["appInitializer"] ?? services["supacloud.app-initializer"]];',
      "  for (const group of initializers) {",
      "    if (isUnknownArray(group)) {",
      "      for (const init of group) {",
      '        if (isFunction(init)) await init();',
      "      }",
      '    } else if (isFunction(group)) {',
      "      await group();",
      "    }",
      "  }",
      "}",
      "",
      "export async function destroyApplication(services: Record<string, unknown>): Promise<void> {",
      '  const destroyRef = (Object.prototype.propertyIsEnumerable.call(services, "destroyRef") ? services["destroyRef"] : undefined)',
      '    ?? (Object.prototype.propertyIsEnumerable.call(services, "supacloud.destroy-ref") ? services["supacloud.destroy-ref"] : undefined);',
      '  if (isRecord(destroyRef) && isFunction(destroyRef["destroy"])) {',
      '    await destroyRef["destroy"]();',
      '  } else if (isRecord(destroyRef) && isUnknownArray(destroyRef["_teardowns"])) {',
      '    for (const teardown of [...destroyRef["_teardowns"]].reverse()) {',
      "      if (isFunction(teardown)) await teardown();",
      "    }",
      "  }",
      "  const instances = Object.values(services);",
      "  for (const inst of instances.reverse()) {",
      '    if (isRecord(inst) && isFunction(inst["onDestroy"])) {',
      '      await inst["onDestroy"]();',
      '    } else if (isRecord(inst) && isFunction(inst["ngOnDestroy"])) {',
      '      await inst["ngOnDestroy"]();',
      "    }",
      "  }",
      "}",
      "",
      ...factorySections,
      "",
    ].join("\n");

    const commandGovernance = graph.modules.flatMap((module) => module.commands.map((command) => ({
      module: module.name,
      className: command.className,
      name: command.name,
      permission: command.permission ?? null,
      rpc: command.rpc ?? null,
      branches: command.branches ?? [],
      branchesFallback: command.branchesFallback ?? "reject",
      transaction: command.transaction ?? null,
      audit: command.audit ?? null,
      idempotency: command.idempotency ?? null,
    }))).sort((left, right) => `${left.module}:${left.name}`.localeCompare(`${right.module}:${right.name}`));
    const operationPlans = createExecutionPlans({ ...graph, modules });
    executionPlan = {
      version: 1,
      compiler: "@supacloud/compiler",
      semantic: {
        version: 1,
        policyVersion: "semantic-governance-v1",
        hash: semantic.semanticHash,
        nodeCount: semantic.nodes.length,
      },
      host: { adapter: "bun-native", api: "1.5", reflection: false, proxy: false },
      di: { runtime: "angular-compatible", generation: "static", scopes: ["application", "request", "job"] },
      boundaries: resolveModuleBoundaries({ ...(options.moduleBoundaryPreset ? { preset: options.moduleBoundaryPreset } : {}), ...(options.moduleBoundaries ? { rules: options.moduleBoundaries } : {}) }) ?? [],
      modules: modules.map((module) => {
        const providerPlans = module.providers.map((provider) => ({
          token: provider.token,
          kind: provider.kind,
          scope: provider.scope,
          deps: [...provider.deps],
          dependencyOptions: provider.deps.map((token, index) => dependencyFlags(provider, token, index)),
          optionalDeps: [...(provider.optionalDeps ?? [])],
          selfDeps: [...(provider.selfDeps ?? [])],
          skipSelfDeps: [...(provider.skipSelfDeps ?? [])],
          hostDeps: [...(provider.hostDeps ?? [])],
          multi: provider.multi === true,
          exported: provider.exported,
          lifecycle: { init: provider.scope === "application" && provider.kind !== "existing" && provider.hasOnInit === true, destroy: provider.kind !== "existing" && provider.hasOnDestroy === true },
        }));
        const providerEdges = [...module.providers, ...module.controllers].flatMap((owner) => owner.deps.map((dependency, index) => {
          const resolution = resolveDependency(graph, module, dependency, owner.scope, dependencyFlags(owner, dependency, index));
          const relation = resolution.kind === "provider" ? resolution.relation
            : resolution.kind === "context" ? "context" as const
            : resolution.kind === "external" ? "external" as const : "unresolved" as const;
          return { from: "token" in owner ? owner.token : owner.className, to: dependency, relation };
        }));
        const scopeTokens = (scope: Scope) => [
          ...orderProviders(module.providers.filter((provider) => provider.scope === scope)).map((provider) => provider.token),
          ...module.controllers.filter((controller) => controller.scope === scope).map((controller) => controller.className),
        ];
        const isRoutePipeline = (controller: ControllerNode, route: RouteNode): boolean =>
          classifyNativeRoutePipelineReasons(module, controller, route).length > 0;
        const needsRequestState = module.providers.some((provider) => provider.scope === "request")
          || module.controllers.some((controller) => controller.scope === "request"
            || controller.routes.some((route) => isRoutePipeline(controller, route)))
          || collectModuleWovenAspects(module).some((aspect) => aspect.diScope === "request")
          || (module.aspects?.length ?? 0) > 0;
        const hooks = ["onError", "derive", ...(needsRequestState ? ["onAfterResponse"] : [])];
        const routes = module.controllers.flatMap((controller) => controller.routes.map((route) => {
          const featureTransition = featureTransitionForRoute(module, controller, route);
          const commandRef = route.command ?? featureTransition?.command;
          const command = module.commands.find((candidate) => candidate.className === commandRef || candidate.name === commandRef);
          const permission = route.permission ?? command?.permission ?? featureTransition?.permission;
          const auth = route.auth ?? (permission === undefined ? "public" : "permission");
          const isPipeline = isRoutePipeline(controller, route);
          return {
            method: route.method,
            path: joinRoutePaths(controller.path, route.path),
            controller: controller.className,
            handler: route.handler,
            scope: controller.scope,
            executor: route.command === undefined ? "route" as const : "command" as const,
            ...(command === undefined ? {} : { commandBoundary: route.command === undefined ? "handler" as const : "route" as const }),
            ...(route.effect === undefined ? {} : { effect: route.effect }),
            ...(route.effectMode === undefined ? {} : { effectMode: route.effectMode }),
            invoker: isPipeline ? "pipeline" as const : "direct" as const,
            stages: operationPlans.find((plan) => plan.module === module.name && plan.kind === "route"
              && plan.name === `${route.method} ${joinRoutePaths(controller.path, route.path)}`)!.stages,
            ...(commandRef === undefined ? {} : { command: command?.name ?? commandRef }),
            ...(permission === undefined ? {} : { permission }),
            auth,
            guards: [...(route.guards ?? [])],
            canMatch: [...(route.canMatch ?? [])],
            canDeactivate: [...(route.canDeactivate ?? [])],
            resolvers: Object.keys(route.resolvers ?? {}).sort(),
            aspects: (route.aspects ?? []).map((aspect) => aspect.name),
            plugin: {
              conditions: "Host options and HTTP policies may add hooks or select the pipeline at startup",
              name: `supacloud:${module.name}`,
              registration: "registerRoutes" as const,
              lifecycle: hooks,
              macros: [],
            },
          };
        }));
        const commands = module.commands.map((command) => {
          const fallbackCommand = command.branchesFallback === "command";
          return {
            name: command.name,
            className: command.className,
            executor: "commandExecutor" as const,
            adapter: command.rpc ?? null,
            permission: command.permission ?? null,
            audit: command.audit ?? null,
            transaction: command.transaction,
            idempotency: command.idempotency,
            branches: command.branches ?? [],
            branchesFallback: command.branchesFallback ?? "reject",
            ...(command.tenantScope === undefined ? {} : { tenantScope: command.tenantScope }),
            requiredCapabilities: {
              permission: true,
              audit: (Boolean(command.audit) && fallbackCommand)
                || (command.branches?.length ? command.branches.some((branch) => Boolean(branch.audit)) : Boolean(command.audit)),
              idempotency: (command.idempotency === "required" && fallbackCommand)
                || (command.branches?.length ? command.branches.some((branch) => branch.idempotency === "required") : command.idempotency === "required"),
              transaction: (command.transaction === "required" && fallbackCommand)
                || (command.branches?.length ? command.branches.some((branch) => branch.transaction === "required") : command.transaction === "required"),
            },
            aspects: (command.aspects ?? []).map((aspect) => aspect.name),
          };
        }).sort((left, right) => left.name.localeCompare(right.name));
        const jobs = (module.jobs ?? []).map((job) => ({
          name: job.name,
          className: job.className,
          scope: job.scope,
          mode: job.mode ?? "task",
          timeoutSec: job.timeoutSec ?? null,
          maxAttempts: job.maxAttempts ?? null,
          idempotency: job.idempotency ?? null,
          aspects: (job.aspects ?? []).map((aspect) => aspect.name),
        })).sort((left, right) => left.name.localeCompare(right.name));
        return {
          name: module.name,
          className: module.className,
          tags: [...(module.tags ?? [])].sort(),
          imports: [...module.imports].sort(),
          providers: providerPlans,
          providerEdges,
          scopes: { application: scopeTokens("application"), request: scopeTokens("request"), job: scopeTokens("job") },
          lifecycle: {
            initialize: lifecyclePlan(module, "application", "init"),
            destroy: lifecyclePlan(module, "application", "destroy").reverse(),
            requestDestroy: lifecyclePlan(module, "request", "destroy").reverse(),
            jobDestroy: lifecyclePlan(module, "job", "destroy").reverse(),
          },
          plugin: {
            conditions: "Host options and HTTP policies may add hooks or select the pipeline at startup",
            name: `supacloud:${module.name}`,
            lifecycle: hooks,
            macros: [],
            routeCount: routes.length,
          },
          routes,
          commands,
          jobs,
          aspects: (module.aspects ?? []).map((aspect) => aspect.name),
        };
      }),
    };
    const manifest: {
      version: number;
      semantic: NonNullable<CompiledExecutionManifest["semantic"]>;
      modules: ModuleNode[];
      externalTokens: string[];
      executionPlan: CompiledExecutionManifest;
      resources?: NonNullable<ApplicationGraph["resources"]>;
      resourceUses?: NonNullable<ApplicationGraph["resourceUses"]>;
      commandGovernance: {
        defaults: { authorization: "required"; audit: "required"; idempotency: "required"; transaction: "required" };
        commands: typeof commandGovernance;
      };
    } = {
      version: 1,
      semantic: executionPlan.semantic!,
      modules: graph.modules,
      externalTokens: graph.externalTokens,
      executionPlan,
      ...(graph.resources ? { resources: graph.resources } : {}),
      ...(graph.resourceUses ? { resourceUses: graph.resourceUses } : {}),
      commandGovernance: {
        defaults: { authorization: "required", audit: "required", idempotency: "required", transaction: "required" },
        commands: commandGovernance,
      },
    };
    manifestJson = JSON.stringify(manifest, null, 2) + "\n";
    healthCode = options.generateHealth ? renderHealthGraphModule(buildHealthCheckGraph(graph)) : undefined;
    envCode = options.envSchema ? generateEnvModule(options.envSchema) : undefined;
    clientEnvCode = options.envSchema ? generateClientEnvModule(options.envSchema) : undefined;
    viteEnvDtsCode = options.envSchema ? generateViteEnvDts(options.envSchema) : undefined;
    featureManifestCode = (
      options.generateFeatureManifest === true
      || (options.catalog !== undefined && options.generateFeatureManifest !== false)
    ) ? generateFeatureManifestFromGraph(graph) : undefined;
    slicesCode = hasSliceCandidate
      ? generateSlicesRegistryFromGraph(graph, {
          rootDir: options.rootDir,
          outDir: options.outDir,
          ...(options.catalog ? { catalog: options.catalog } : {}),
        })
      : undefined;
    queryBridgeCode = options.generateQueryBridge && options.catalog
      ? generateQueryBridgeFromCatalogAndGraph(options.catalog, graph, options.zmodelSource)
      : undefined;
    i18nCode = options.generateI18n && options.catalog
      ? generateI18nCatalogFromCatalog(options.catalog, options.zmodelSource, graph)
      : undefined;
    aiDigestMarkdown = shouldEmitAiDigest
      ? generateAiDigest(graph, {
          ...(options.catalog ? { catalog: options.catalog } : {}),
          ...(options.zmodelSource ? { zmodelSource: options.zmodelSource } : {}),
          outDirName: basename(options.outDir) || "generated",
        })
      : undefined;
    aspectIntrospectionJson = shouldEmitAspectIntrospection
      ? renderAspectIntrospectionJson(graph, effectiveContracts.length > 0 ? { contracts: effectiveContracts } : {})
      : undefined;

    if (stageCache) {
      stageCache.application = {
        stageHash: applicationStageHash,
        applicationCode,
        manifestJson,
        executionPlan,
        ...(healthCode === undefined ? {} : { healthCode }),
        ...(envCode === undefined ? {} : { envCode }),
        ...(clientEnvCode === undefined ? {} : { clientEnvCode }),
        ...(viteEnvDtsCode === undefined ? {} : { viteEnvDtsCode }),
        ...(featureManifestCode === undefined ? {} : { featureManifestCode }),
        ...(slicesCode === undefined ? {} : { slicesCode }),
        ...(queryBridgeCode === undefined ? {} : { queryBridgeCode }),
        ...(i18nCode === undefined ? {} : { i18nCode }),
        ...(aiDigestMarkdown === undefined ? {} : { aiDigestMarkdown }),
        ...(aspectIntrospectionJson === undefined ? {} : { aspectIntrospectionJson }),
      };
    }
    recordStage("application-di", false);
  }

  if (stageCache) {
    stageCache.lastStageStats = {
      reusedStages,
      regeneratedStages,
      semanticHash: semantic.semanticHash,
      contractStageHash,
    };
  }

  return {
    applicationCode,
    manifestJson,
    executionPlan,
    contractsManifestJson,
    ...(routeValidators.validatorsModuleCode === undefined ? {} : { validatorsCode: routeValidators.validatorsModuleCode }),
    ...(clientCode === undefined ? {} : { clientCode }),
    ...(webMcpCode === undefined ? {} : { webMcpCode }),
    ...(openApiCode === undefined ? {} : { openApiCode }),
    ...(permissionsCode === undefined ? {} : { permissionsCode }),
    ...(permissionsManifestJson === undefined ? {} : { permissionsManifestJson }),
    ...(healthCode === undefined ? {} : { healthCode }),
    ...(piiCode === undefined ? {} : { piiCode }),
    ...(effectiveContracts.length > 0
      ? { contractsCode: renderContractsModule(effectiveContracts).code }
      : {}),
    ...(options.storageBuckets && options.storageBuckets.length > 0
      ? { storageBucketsCode: renderStorageBucketsModule(options.storageBuckets) }
      : {}),
    ...(options.imagePresets && options.imagePresets.length > 0
      ? { imagePresetsCode: renderImagePresetsModule(options.imagePresets) }
      : {}),
    ...(modelsSchemaCode === undefined ? {} : { modelsSchemaCode }),
    ...(txCode === undefined ? {} : { txCode }),
    ...(envCode === undefined ? {} : { envCode }),
    ...(clientEnvCode === undefined ? {} : { clientEnvCode }),
    ...(viteEnvDtsCode === undefined ? {} : { viteEnvDtsCode }),
    ...(featureManifestCode === undefined ? {} : { featureManifestCode }),
    ...(slicesCode === undefined ? {} : { slicesCode }),
    ...(commandsCode === undefined ? {} : { commandsCode }),
    ...(factoriesCode === undefined ? {} : { factoriesCode }),
    ...(uiCatalogCode === undefined ? {} : { uiCatalogCode }),
    ...(rlsMatrixCode === undefined ? {} : { rlsMatrixCode }),
    ...(fsmCode === undefined ? {} : { fsmCode }),
    ...(hybridSearchCode === undefined ? {} : { hybridSearchCode }),
    ...(devPersonasCode === undefined ? {} : { devPersonasCode }),
    ...(cacheTagsCode === undefined ? {} : { cacheTagsCode }),
    ...(queryBridgeCode === undefined ? {} : { queryBridgeCode }),
    ...(outboxEventsCode === undefined ? {} : { outboxEventsCode }),
    ...(approvalsCode === undefined ? {} : { approvalsCode }),
    ...(apiSmokeCode === undefined ? {} : { apiSmokeCode }),
    ...(i18nCode === undefined ? {} : { i18nCode }),
    ...(officeContractsCode === undefined ? {} : { officeContractsCode }),
    ...(sqlMappersCode === undefined ? {} : { sqlMappersCode }),
    ...(aiDigestMarkdown === undefined ? {} : { aiDigestMarkdown }),
    ...(aspectIntrospectionJson === undefined ? {} : { aspectIntrospectionJson }),
    ...(contractSnapshotJson === undefined ? {} : { contractSnapshotJson }),
    ...(trustAxiomsManifestJson === undefined ? {} : { trustAxiomsManifestJson }),
    ...(llmsTxt === undefined ? {} : { llmsTxt }),
    ...(modelContextManifestJson === undefined ? {} : { modelContextManifestJson }),
  };
}

/**
 * Generate static factory code (application.ts) and app.manifest.json.
 * Generated code imports only application classes and schemas, with no runtime reflection or container lookup.
 */
export async function generateApplication(
  graph: ApplicationGraph,
  options: GenerateOptions,
): Promise<string[]> {
  return writeRenderedApplication(renderApplication(graph, options), options);
}

/** Shares the exact validated render with the emitter without regenerating artifacts. */
export async function writeRenderedApplication(
  rendered: RenderedArtifacts,
  options: GenerateOptions,
): Promise<string[]> {
  await mkdir(options.outDir, { recursive: true });
  const projectRoot = dirname(options.outDir) === options.rootDir ? options.rootDir : dirname(options.rootDir);
  const applicationPath = join(options.outDir, "application.ts");
  const manifestPath = join(options.outDir, "app.manifest.json");
  const contractsManifestPath = join(options.outDir, "contracts.manifest.json");
  const writeCandidates: Array<{ path: string; content: string }> = [
    { path: applicationPath, content: rendered.applicationCode },
    { path: manifestPath, content: rendered.manifestJson },
    { path: contractsManifestPath, content: rendered.contractsManifestJson },
  ];
  if (rendered.trustAxiomsManifestJson) {
    writeCandidates.push({
      path: join(options.outDir, "trust-axioms.manifest.json"),
      content: rendered.trustAxiomsManifestJson,
    });
  }
  if (rendered.validatorsCode) {
    writeCandidates.push({ path: join(options.outDir, "validators.ts"), content: rendered.validatorsCode });
  }
  if (rendered.clientCode) {
    writeCandidates.push({ path: join(options.outDir, "client.ts"), content: rendered.clientCode });
  }
  if (rendered.webMcpCode) {
    writeCandidates.push({ path: join(options.outDir, "webmcp.ts"), content: rendered.webMcpCode });
  }
  if (rendered.openApiCode) {
    writeCandidates.push({ path: join(options.outDir, "openapi.ts"), content: rendered.openApiCode });
  }
  if (rendered.llmsTxt) {
    writeCandidates.push({ path: join(options.outDir, "llms.txt"), content: rendered.llmsTxt });
  }
  if (rendered.modelContextManifestJson) {
    const modelContextDir = join(options.outDir, ".well-known");
    await mkdir(modelContextDir, { recursive: true });
    writeCandidates.push({ path: join(modelContextDir, "model-context.json"), content: rendered.modelContextManifestJson });
  }
  if (rendered.permissionsCode) {
    writeCandidates.push({ path: join(options.outDir, "permissions.ts"), content: rendered.permissionsCode });
  }
  if (rendered.permissionsManifestJson) {
    writeCandidates.push({ path: join(options.outDir, "permissions.manifest.json"), content: rendered.permissionsManifestJson });
  }
  if (rendered.healthCode) {
    writeCandidates.push({ path: join(options.outDir, "health.ts"), content: rendered.healthCode });
  }
  if (rendered.piiCode) {
    writeCandidates.push({ path: join(options.outDir, "pii.ts"), content: rendered.piiCode });
  }
  if (rendered.contractsCode) {
    writeCandidates.push({ path: join(options.outDir, "contracts.ts"), content: rendered.contractsCode });
  }
  if (rendered.storageBucketsCode) {
    writeCandidates.push({ path: join(options.outDir, "storage-buckets.ts"), content: rendered.storageBucketsCode });
  }
  if (rendered.imagePresetsCode) {
    writeCandidates.push({ path: join(options.outDir, "image-presets.ts"), content: rendered.imagePresetsCode });
  }
  if (rendered.modelsSchemaCode) {
    writeCandidates.push({ path: join(options.outDir, "models.schema.ts"), content: rendered.modelsSchemaCode });
  }
  if (rendered.txCode) {
    writeCandidates.push({ path: join(options.outDir, "tx.ts"), content: rendered.txCode });
  }
  if (rendered.envCode) {
    writeCandidates.push({ path: join(options.outDir, "env.ts"), content: rendered.envCode });
  }
  if (rendered.clientEnvCode) {
    writeCandidates.push({ path: join(options.outDir, "client-env.ts"), content: rendered.clientEnvCode });
  }
  if (rendered.viteEnvDtsCode) {
    writeCandidates.push({ path: join(options.outDir, "vite-env.d.ts"), content: rendered.viteEnvDtsCode });
  }
  if (rendered.featureManifestCode) {
    writeCandidates.push({ path: join(options.outDir, "feature-manifest.ts"), content: rendered.featureManifestCode });
  }
  if (rendered.slicesCode) {
    writeCandidates.push({ path: join(options.outDir, "slices.ts"), content: rendered.slicesCode });
  }
  if (rendered.commandsCode) {
    writeCandidates.push({ path: join(options.outDir, "commands.ts"), content: rendered.commandsCode });
  }
  if (rendered.factoriesCode) {
    writeCandidates.push({ path: join(options.outDir, "factories.ts"), content: rendered.factoriesCode });
  }
  if (rendered.uiCatalogCode) {
    writeCandidates.push({ path: join(options.outDir, "ui-catalog.ts"), content: rendered.uiCatalogCode });
  }
  if (rendered.rlsMatrixCode) {
    writeCandidates.push({ path: join(options.outDir, "rls-matrix.ts"), content: rendered.rlsMatrixCode });
  }
  if (rendered.fsmCode) {
    writeCandidates.push({ path: join(options.outDir, "fsm.ts"), content: rendered.fsmCode });
  }
  if (rendered.hybridSearchCode) {
    writeCandidates.push({ path: join(options.outDir, "hybrid-search.ts"), content: rendered.hybridSearchCode });
  }
  if (rendered.devPersonasCode) {
    writeCandidates.push({ path: join(options.outDir, "dev-personas.ts"), content: rendered.devPersonasCode });
  }
  if (rendered.cacheTagsCode) {
    writeCandidates.push({ path: join(options.outDir, "cache-tags.ts"), content: rendered.cacheTagsCode });
  }
  if (rendered.queryBridgeCode) {
    writeCandidates.push({ path: join(options.outDir, "queries.ts"), content: rendered.queryBridgeCode });
  }
  if (rendered.outboxEventsCode) {
    writeCandidates.push({ path: join(options.outDir, "events.schema.ts"), content: rendered.outboxEventsCode });
  }
  if (rendered.approvalsCode) {
    writeCandidates.push({ path: join(options.outDir, "approvals.ts"), content: rendered.approvalsCode });
  }
  if (rendered.apiSmokeCode) {
    writeCandidates.push({ path: join(options.outDir, "api-smoke.ts"), content: rendered.apiSmokeCode });
  }
  if (rendered.i18nCode) {
    writeCandidates.push({ path: join(options.outDir, "i18n.ts"), content: rendered.i18nCode });
  }
  if (rendered.officeContractsCode) {
    writeCandidates.push({ path: join(options.outDir, "office-contracts.ts"), content: rendered.officeContractsCode });
  }
  if (rendered.sqlMappersCode) {
    writeCandidates.push({ path: join(options.outDir, "sql-mappers.ts"), content: rendered.sqlMappersCode });
  }
  if (rendered.aiDigestMarkdown || rendered.aspectIntrospectionJson || rendered.contractSnapshotJson) {
    const aiDir = join(projectRoot, ".supacloud");
    await mkdir(aiDir, { recursive: true });
    if (rendered.aiDigestMarkdown) {
      writeCandidates.push({ path: join(aiDir, "ai-digest.md"), content: rendered.aiDigestMarkdown });
    }
    if (rendered.aspectIntrospectionJson) {
      writeCandidates.push({ path: join(aiDir, "aspects.introspection.json"), content: rendered.aspectIntrospectionJson });
    }
    if (rendered.contractSnapshotJson) {
      writeCandidates.push({ path: join(aiDir, "contract-snapshot.json"), content: rendered.contractSnapshotJson });
    }
  }
  const results = await Promise.all(
    writeCandidates.map(async (candidate) => {
      const changed = await writeFileIfChanged(candidate.path, candidate.content, options.artifactHashes);
      return changed ? candidate.path : undefined;
    }),
  );
  return results.filter((p): p is string => p !== undefined);
}

export async function writeFileIfChanged(
  path: string,
  content: string,
  hashes?: Map<string, string>,
): Promise<boolean> {
  const hash = createHash("sha1").update(content).digest("hex");
  if (hashes?.get(path) === hash) {
    try {
      await access(path);
      return false;
    } catch {
      // The cache is stale because the artifact was removed externally.
    }
  }
  await writeFileAtomic(path, content);
  hashes?.set(path, hash);
  return true;
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  const temporaryPath = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    if (typeof Bun !== "undefined" && typeof Bun.write === "function") {
      await Bun.write(temporaryPath, content);
    } else {
      await writeFile(temporaryPath, content, "utf8");
    }
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

/** Topologically sorts modules by imports (dependees first), preserving original relative ordering. */
function topoSortModules(graph: ApplicationGraph): ModuleNode[] {
  const modules = graph.modules;
  const byName = new Map(modules.map((m) => [m.name, m]));
  const visited = new Set<string>();
  const result: ModuleNode[] = [];
  const visit = (module: ModuleNode): void => {
    if (visited.has(module.name)) return;
    visited.add(module.name);
    for (const dependency of moduleDependencies(graph, module)) {
      const dep = byName.get(dependency);
      if (dep && dep !== module) visit(dep);
    }
    result.push(module);
  };
  for (const module of modules) visit(module);
  return result;
}
