import type { Provider, ProviderDep, Token, Type } from "./provider";
import type { EnvironmentProviders } from "./provider";
import { flattenProviders } from "./provider";
import type { Scope } from "./scope";
import { DEFAULT_SCOPE } from "./scope";
import type { StaticDecode, TSchema } from "typebox";
import type { AnyAspect, Aspect, ControllerFabricSpec, InlineContractFieldRule, ModuleFabricSpec } from "./aspect";
import type { RouteContractSchemas } from "./route_contract";

declare global {
  namespace Reflect {
    // Optional `reflect-metadata` hooks referenced by Bun's `--dts` legacy decorator helpers.
    function decorate(decorators: ClassDecorator[], target: Function): Function;
    function decorate(
      decorators: (PropertyDecorator | MethodDecorator)[],
      target: object,
      propertyKey: string | symbol,
      attributes?: PropertyDescriptor | null,
    ): PropertyDescriptor | undefined;
    function decorate(
      decorators: Function[],
      target: object,
      propertyKey?: PropertyKey,
      attributes?: PropertyDescriptor | null,
    ): unknown;
    function metadata(metadataKey: unknown, metadataValue: unknown): Function;
  }
}

/**
 * Decorator metadata keys. Metadata is attached as static properties on the
 * decorated class so the SupaCloud compiler can read it from the AST *and*
 * tooling can read it at runtime without reflect-metadata.
 */
export const INJECTABLE_METADATA = "supacloud:injectable";
export const INTERNAL_METADATA = "supacloud:internal";
export const CLOSED_METADATA = "supacloud:closed";
export const MODULE_METADATA = "supacloud:module";
export const COMMAND_METADATA = "supacloud:command";
export const JOB_METADATA = "supacloud:job";
export const SCHEDULE_METADATA = "supacloud:schedule";
export const QUERY_METADATA = "supacloud:query";
export const CONTROLLER_METADATA = "supacloud:controller";
export const INFRA_RESOURCE_METADATA = "supacloud:infra-resource";
export const ROUTES_METADATA = "supacloud:routes";
export const INJECT_PARAMS_METADATA = "supacloud:inject-params";
export const OPTIONAL_PARAMS_METADATA = "supacloud:optional-params";
export const SELF_PARAMS_METADATA = "supacloud:self-params";
export const SKIP_SELF_PARAMS_METADATA = "supacloud:skip-self-params";
export const HOST_PARAMS_METADATA = "supacloud:host-params";
export const GUARDS_METADATA = "supacloud:guards";
export const CAN_DEACTIVATE_METADATA = "supacloud:guards:can-deactivate";
export const RESOLVE_METADATA = "supacloud:resolvers";
export const TITLE_METADATA = "supacloud:route:title";
export const DATA_METADATA = "supacloud:route:data";
export const ROUTE_PARAMS_METADATA = "supacloud:route-params";

export interface RouteParamBinding {
  index: number;
  type: "param" | "query" | "body" | "headers" | "cookie";
  name?: string;
  transform?: "number" | "boolean" | "string";
  default?: unknown;
}

export interface ParamOptions {
  name?: string;
  transform?: "number" | "boolean" | "string";
  default?: unknown;
}

export type InternalBoundaryRole = "controller" | "command" | "job" | "provider" | "aspect";

export type ArchitectureReferenceKind =
  | "module-import"
  | "di-inject"
  | "value-import"
  | "type-import"
  | "new-instantiation"
  | "inheritance";

/**
 * Symbol-level inbound architectural visibility contract (`Metalama.Extensions.Architecture`
 * `CanOnlyBeUsedFrom` / `InternalsVisibleTo` equivalent -> enforced by `SC4257`).
 */
export interface InternalOptions {
  /** Optional architectural rationale surfaced in `SC4257` diagnostics. */
  readonly reason?: string;
  /** Explicit consuming `@Module` names permitted to inject or weave this symbol across modules (`SC4257`). */
  readonly allowModules?: readonly string[];
  /** Consuming `@Module` tags permitted to inject or weave this symbol across modules (`SC4257`). */
  readonly allowTags?: readonly string[];
  /** Boundary roles (`"controller" | "command" | "job" | "provider" | "aspect"`) permitted to consume this symbol — enforced even intra-module (`SC4257`). */
  readonly allowBoundaries?: readonly InternalBoundaryRole[];
  /** Reference kinds (`"di-inject" | "type-import" | "value-import" | "new-instantiation" | "inheritance"`) permitted when referencing this symbol (`SC4257`). */
  readonly allowReferenceKinds?: readonly ArchitectureReferenceKind[];
}

export type InternalMeta = Readonly<InternalOptions>;

/**
 * Seals a base class or port contract against unauthorized cross-module `extends` / `implements`
 * while allowing normal cross-module type imports and DI token injection (`Metalama 2027.0`
 * `IsClosed` / `InternalOnlyImplementAttribute` equivalent -> enforced by `SC4258`).
 */
export interface ClosedOptions {
  /** Optional architectural rationale surfaced in `SC4258` diagnostics. */
  readonly reason?: string;
  /** Explicit consuming `@Module` names permitted to extend or implement this class (`SC4258`). */
  readonly allowModules?: readonly string[];
  /** Consuming `@Module` tags permitted to extend or implement this class (`SC4258`). */
  readonly allowTags?: readonly string[];
}

export type ClosedMeta = Readonly<ClosedOptions>;

export interface InjectableOptions {
  scope?: Scope;
  /** Automatically provide this service in root scope without manual module declaration (Angular-style). */
  providedIn?: "root";
  /** Explicit constructor dependency tokens, in parameter order. */
  deps?: ProviderDep[];
  /** Marks this provider as experimental; cross-module injection requires `allowExperimental` on the consuming `@Module` (`SC4039`). */
  experimental?: string;
  /** Restricts cross-module injection of this provider unless authorized by `allowModules` / `allowTags` (`SC4257`). */
  internal?: boolean | string | InternalOptions;
}

export interface InjectableMeta {
  scope: Scope;
  providedIn?: "root";
  deps: ProviderDep[];
  experimental?: string;
  internal?: InternalMeta;
}

export type InfraResourceKind = "database" | "bucket" | "queue" | "config" | "secret";
export type InfraResourceOperation = "read" | "write" | "publish" | "consume";

/**
 * Declares one logical infrastructure resource. This is a declaration only: it
 * never carries credentials and never creates cloud resources. The platform
 * binds the logical name to a concrete resource per environment.
 */
export interface InfraResourceOptions {
  /** Stable logical name consumed by the application graph and environment bindings. */
  name: string;
  kind: InfraResourceKind;
}

export interface InfraResourceMeta {
  name: string;
  kind: InfraResourceKind;
}

/** A module/command/job declaring which resource it uses, and how. */
export interface InfraResourceUse {
  resource: Type<unknown>;
  operations?: InfraResourceOperation[];
}

/**
 * Audit-justified scoped compiler diagnostic suppression (`SuppressionDefinition` /
 * `ScopedDiagnosticSink.Suppress` equivalent -> validated by `SC4052` and ratcheted by `SC4230`).
 */
export interface DiagnosticSuppressionDeclaration {
  /** Allowlisted suppressible diagnostic code (`SC4xxx` / `SC6xxx` / `SC9xxx`, e.g. `"SC4220"` or `"SC4201"`). */
  readonly code: string;
  /** Mandatory non-empty architectural justification explaining why this diagnostic is waived here. */
  readonly reason: string;
  /** Optional case-sensitive target filter (`Metalama 2024.2` `SuppressionDefinition.WithFilter` equivalent); suppresses only diagnostics whose message, code, or file path contains `target`. */
  readonly target?: string;
}

export interface ModuleOptions {
  name: string;
  /** Tags for architectural boundary governance (e.g. ['scope:case', 'type:feature']). */
  tags?: string[];
  imports?: Array<Type<unknown>>;
  providers?: Array<Provider | EnvironmentProviders>;
  controllers?: Array<Type<unknown>>;
  commands?: Array<Type<unknown>>;
  jobs?: Array<Type<unknown>>;
  queries?: Array<Type<unknown>>;
  /** Logical infrastructure resources this module requires. Declaration only; no credentials. */
  resources?: Array<Type<unknown>>;
  /** Explicit static aspects applied to every route and command in this module. */
  aspects?: Array<Aspect | AnyAspect>;
  /** Colocated compile-time Fabric (`importers`, `verify`, `weave`) owned by this module. */
  fabric?: ModuleFabricSpec;
  /** Marks this module as experimental; cross-module imports require `allowExperimental` on the importing `@Module` (`SC4039`). */
  experimental?: string;
  /** Explicit opt-in list of experimental module, provider, or aspect names (or `"*"`) permitted in this module (`SC4039`). */
  allowExperimental?: readonly string[];
  /** Audit-justified scoped suppressions for allowlisted governance/hygiene diagnostics within this module (`SC4052`). */
  suppressDiagnostics?: readonly DiagnosticSuppressionDeclaration[];
  exports?: Token[];
}

export interface ModuleMeta extends Required<Omit<ModuleOptions, "exports" | "tags" | "aspects" | "resources" | "fabric" | "experimental" | "allowExperimental" | "suppressDiagnostics">> {
  tags?: string[];
  aspects: Array<Aspect | AnyAspect>;
  /** Present only when the module declared one or more resources. */
  resources?: Array<Type<unknown>>;
  /** Present only when the module declared a colocated compile-time Fabric. */
  fabric?: ModuleFabricSpec;
  experimental?: string;
  allowExperimental?: readonly string[];
  suppressDiagnostics?: readonly DiagnosticSuppressionDeclaration[];
  exports: Token[];
}

export interface AspectSkipDeclaration {
  /** Static identifier name of the configured default aspect to skip. */
  readonly name: string;
  /** Mandatory audit justification (e.g. "liveness probe"). */
  readonly reason: string;
}

export interface CommandOptions {
  name: string;
  /** Named RPC adapter owns declared persistence; application still owns permission timing. */
  rpc?: string;
  /** Conditional RPC adapters for commands whose persistence route depends on input. */
  branches?: CommandBranchOptions[];
  /** Explicitly run the command handler when no branch selector matches. */
  branchesFallback?: "reject" | "command";
  /** Permission identifier required to execute (e.g. "case.create"). */
  permission: string;
  /** Transaction requirement for the underlying write, e.g. "required". */
  transaction?: "required" | "none";
  /** Audit event name recorded on success, e.g. "case.created". */
  audit?: string;
  /** Idempotency strategy, e.g. "required". */
  idempotency?: "required" | "none";
  tenantScope?: "required" | "none";
  /** Optional TypeBox input contract schema validated at compile time (`SC6014`/`SC6015`). */
  input?: unknown;
  /** Optional TypeBox output contract schema validated at compile time (`SC6014`/`SC6015`). */
  output?: unknown;
  /** Automatically discover and register without manual module declaration. */
  standalone?: boolean;
  /** Infrastructure resources this command uses, with the operations it performs. */
  uses?: InfraResourceUse[];
  /** Explicit static aspects applied around this command invocation. */
  aspects?: Array<Aspect | AnyAspect>;
  /** Colocated zero-reflection field preconditions/postconditions lowered into `generated/contracts.ts` and auto-woven (`SC6014`/`SC6015`). */
  contracts?: readonly InlineContractFieldRule[];
  /** Explicit audit-justified skips for configured project default aspects. */
  skipAspects?: readonly AspectSkipDeclaration[];
  /** Audit-justified scoped suppressions for allowlisted diagnostics on this command (`SC4052`). */
  suppressDiagnostics?: readonly DiagnosticSuppressionDeclaration[];
  /** Marks this command as experimental (`SC4039`). */
  experimental?: string;
}

export interface CommandBranchOptions {
  /** Restricted selector such as `resource === "flowsheet-default-signatures"`. */
  when: string;
  rpc: string;
  transaction?: "required" | "none";
  audit?: string;
  idempotency?: "required" | "none";
  boundary?: "database" | "external";
}

export type JobMode = "task" | "workflow";
export type JobIdempotency = "required" | "none";

export type JobInput<Schema extends TSchema | undefined> =
  Schema extends TSchema ? StaticDecode<Schema> : unknown;

export type JobOutput<Schema extends TSchema | undefined> =
  Schema extends TSchema ? StaticDecode<Schema> : unknown;

export interface JobHandler<TInput = unknown, TOutput = unknown> {
  run(input: TInput): TOutput | Promise<TOutput>;
}

export interface JobOptions<
  TInputSchema extends TSchema = TSchema,
  TOutputSchema extends TSchema = TSchema,
> {
  name: string;
  /** Static TypeBox schema for the job input. */
  input?: TInputSchema;
  /** Static TypeBox schema for the job output. */
  output?: TOutputSchema;
  /** Selects the existing Background Task or Durable Workflow adapter. */
  mode?: JobMode;
  /** Platform execution deadline in seconds; the adapter owns enforcement. */
  timeoutSec?: number;
  /** Maximum execution attempts; the adapter owns retry and DLQ behavior. */
  maxAttempts?: number;
  /** Whether the adapter must require an idempotency key for submission. */
  idempotency?: JobIdempotency;
  tenantScope?: "required" | "none";
  /** Explicit static aspects applied around this job invocation. */
  aspects?: Array<Aspect | AnyAspect>;
  /** Colocated zero-reflection field preconditions/postconditions lowered into `generated/contracts.ts` and auto-woven (`SC6014`/`SC6015`). */
  contracts?: readonly InlineContractFieldRule[];
  /** Explicit audit-justified skips for configured project default aspects. */
  skipAspects?: readonly AspectSkipDeclaration[];
  /** Audit-justified scoped suppressions for allowlisted diagnostics on this job (`SC4052`). */
  suppressDiagnostics?: readonly DiagnosticSuppressionDeclaration[];
  /** Infrastructure resources this job uses, with the operations it performs. */
  uses?: InfraResourceUse[];
  /** Optional declarative cron schedule projected into supacloud.json backend.schedules. */
  schedule?: JobScheduleOptions;
  /** Marks this job as experimental (`SC4039`). */
  experimental?: string;
}

export type ScheduleOverlapPolicy = "skip" | "buffer_one" | "allow";

export interface JobScheduleOptions {
  readonly cron: string;
  readonly slug?: string;
  readonly method?: "GET" | "POST";
  readonly overlapPolicy?: ScheduleOverlapPolicy;
  readonly maxAttempts?: number;
  readonly timeoutSeconds?: number;
}

export type JobMeta<
  TInputSchema extends TSchema = TSchema,
  TOutputSchema extends TSchema = TSchema,
> = JobOptions<TInputSchema, TOutputSchema>;

export type CommandMeta = Omit<CommandOptions, "transaction" | "idempotency"> & {
  transaction: "required" | "none";
  idempotency: "required" | "none";
  standalone?: boolean;
};

export interface QueryOptions {
  name: string;
  permission?: string;
  tenantScope?: "required" | "none";
}

export type QueryMeta = QueryOptions;

export interface ControllerMeta {
  path: string;
  standalone?: boolean;
  aspects?: Array<Aspect | AnyAspect>;
  skipAspects?: readonly AspectSkipDeclaration[];
  fabric?: ControllerFabricSpec;
  suppressDiagnostics?: readonly DiagnosticSuppressionDeclaration[];
}

export interface ControllerOptions {
  path?: string;
  standalone?: boolean;
  /** Explicit static aspects cascaded onto every route in this controller (`declaredBy: "controller"`). */
  aspects?: Array<Aspect | AnyAspect>;
  /** Explicit audit-justified skips for configured project default aspects across every route in this controller. */
  skipAspects?: readonly AspectSkipDeclaration[];
  /** Colocated class-level controller Fabric (`TypeFabric` equivalent) with `verify` & `weave` rules. */
  fabric?: ControllerFabricSpec;
  /** Audit-justified scoped suppressions for allowlisted diagnostics on this controller (`SC4052`). */
  suppressDiagnostics?: readonly DiagnosticSuppressionDeclaration[];
}

export type CanActivateFn<TContext = import("./route_pipeline").RoutePipelineContext> = (
  ctx: TContext,
) => GuardResult | Promise<GuardResult>;
export type GuardResult = boolean | import("./route_pipeline").RedirectCommand;
export type CanMatchFn<TContext = import("./route_pipeline").RoutePipelineContext> = (
  ctx: TContext,
) => GuardResult | Promise<GuardResult>;
export type CanDeactivateFn<T = unknown, TContext = import("./route_pipeline").RoutePipelineContext> = {
  bivarianceHack(component: T, ctx: TContext): boolean | Promise<boolean>;
}["bivarianceHack"];
export type ResolveFn<T = unknown, TContext = import("./route_pipeline").RoutePipelineContext> = (ctx: TContext) => T | Promise<T>;

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

export type RouteAuth = "public" | "authenticated" | "permission";

export interface RouteOptions<Schemas extends RouteContractSchemas = RouteContractSchemas> {
  /** Explicit permission required by this route, including read-only routes. */
  permission?: string;
  /** Explicit auth classification; public/authenticated routes may omit permission. */
  auth?: RouteAuth;
  /** Require an idempotency key for this HTTP mutation even when no route command is bound. */
  idempotency?: "required" | "none";
  /** Explicit query cache tags exposed to generated clients. */
  tags?: readonly string[];
  /** Explicit query cache tags invalidated after this HTTP mutation succeeds. */
  invalidateTags?: readonly string[];
  /** Leave the original Request body unread for domain-owned parsing. */
  parse?: "none";
  /** Explicit compatibility opt-in for existing DELETE endpoints with a body. */
  allowDeleteBody?: true;
  /** Declared validation owner/transport; these labels are not runtime proof. */
  contract?: {
    body?: "framework" | "domain";
    response?: "framework" | "trusted-json" | "native-json" | "binary" | "stream";
    evidence?: string;
  };
  /** TypeBox schema (or compatible) for the request body. */
  body?: Schemas["body"] extends TSchema ? Schemas["body"] : unknown;
  /** TypeBox schema for path params. */
  params?: Schemas["params"] extends TSchema ? Schemas["params"] : unknown;
  /** TypeBox schema for query string. */
  query?: Schemas["query"] extends TSchema ? Schemas["query"] : unknown;
  /** TypeBox schema for request headers. */
  headers?: Schemas["headers"] extends TSchema ? Schemas["headers"] : unknown;
  /** TypeBox schema for request cookies. */
  cookie?: Schemas["cookie"] extends TSchema ? Schemas["cookie"] : unknown;
  /** TypeBox schemas keyed by the HTTP response status code. */
  responses?: Schemas["responses"] extends Readonly<Record<string | number, unknown>>
    ? Schemas["responses"] : Readonly<Record<string | number, unknown>>;
  /**
   * Static TypeBox schema (or `{ [eventName]: Schema }` discriminated map) for
   * Server-Sent Events (`text/event-stream; charset=utf-8`).
   */
  sse?: Schemas["sse"] extends TSchema
    ? Schemas["sse"]
    : Schemas["sse"] extends Readonly<Record<string, unknown>>
      ? Schemas["sse"]
      : unknown;
  /** Static TypeBox schema for newline-delimited JSON (`application/x-ndjson`) streaming frames. */
  ndjson?: Schemas["ndjson"] extends TSchema ? Schemas["ndjson"] : unknown;
  /** Explicit Effect runtime contract; `false` opts a simple non-command route into Promise mode. */
  effect?: EffectRouteOptions | false;
  /** Command class whose governance metadata must be enforced for this route. */
  command?: Type<unknown>;
  /** Angular-style functional route guards executed before handler. */
  guards?: Array<CanActivateFn | string>;
  /** Angular-style route matching guard determining whether route can match. */
  canMatch?: Array<CanMatchFn | string>;
  /** Angular-style route deactivation guard executed before leaving/cleaning up route. */
  canDeactivate?: Array<CanDeactivateFn | string>;
  /** Angular-style route resolvers executed before handler to preload dependencies. */
  resolvers?: Record<string, ResolveFn | string>;
  /** Angular-style route redirect target path. */
  redirectTo?: string;
  /** Angular-style route path matching strategy. */
  pathMatch?: "full" | "prefix";
  /** Route title or label (modeled after Angular Route.title). */
  title?: string;
  /** Static route metadata dictionary (modeled after Angular Route.data). */
  data?: Record<string, unknown>;
  /** Explicit static aspects applied around this route invocation. */
  aspects?: Array<Aspect | AnyAspect>;
  /** Colocated zero-reflection field preconditions/postconditions lowered into `generated/contracts.ts` and auto-woven (`SC6014`/`SC6015`). */
  contracts?: readonly InlineContractFieldRule[];
  /** Explicit audit-justified skips for configured project default aspects. */
  skipAspects?: readonly AspectSkipDeclaration[];
  /** Audit-justified scoped suppressions for allowlisted diagnostics on this route (`SC4052`). */
  suppressDiagnostics?: readonly DiagnosticSuppressionDeclaration[];
}

export type EffectRetryPolicy = "none" | "explicit";

export interface EffectErrorMapping {
  /** Tagged error identity: `_tag`, `tag`, `code`, or constructor name. */
  tag: string;
  /** Public HTTP status emitted for the tagged failure. */
  status: number;
  /** Stable public error code. */
  code: string;
  /** Optional safe public message; raw Effect failures are never exposed. */
  message?: string;
  /** Use the failure value's own `code` string when it is non-empty and bounded. */
  codeFromError?: boolean;
  /** Use the failure value's own `message` string when it is non-empty and bounded. */
  messageFromError?: boolean;
  /** Use the failure value's own HTTP status when it is an integer from 400 to 599. */
  statusFromError?: boolean;
}

export interface EffectRouteOptions {
  /** Effect execution is required for this route. */
  required?: true;
  /** Every declared domain failure must be mapped before it crosses HTTP. */
  errors?: readonly EffectErrorMapping[];
  /** Logical services required by the Effect environment. */
  dependencies?: readonly string[];
  /** Retry policy is mandatory; omitting it is not an implicit policy. */
  retry: EffectRetryPolicy;
  /** Total execution attempts when retry is "explicit", including the first. */
  maxAttempts?: number;
  /** Optional execution timeout owned by the runtime adapter. */
  timeoutMs?: number;
}

export const DEFAULT_EFFECT_ROUTE_POLICY = {
  required: true as const,
  dependencies: [] as const,
  errors: [] as const,
  retry: "none" as const,
};

export type RouteDefinition<Schemas extends RouteContractSchemas = RouteContractSchemas> = RouteOptions<Schemas> & {
  method: HttpMethod;
  path: string;
  /** Controller method name. */
  handler: string;
};

interface StandardMethodDecoratorContext {
  kind: string;
  name: string | symbol;
}

const pendingStandardRoutes = new WeakMap<Function, RouteDefinition[]>();

function defineMetadata(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    configurable: true,
    writable: true,
  });
}

function readOwnOrInherited<T>(target: object, key: string): T | undefined {
  return (target as Record<string, T>)[key];
}

export function Injectable(options: InjectableOptions = {}): ClassDecorator {
  return (target) => {
    const prototype = (target as unknown as Type<unknown>).prototype as Record<string, unknown>;
    if (
      typeof prototype.ngOnDestroy !== "function" &&
      typeof prototype.onDestroy === "function"
    ) {
      Object.defineProperty(prototype, "ngOnDestroy", {
        configurable: true,
        value(this: Record<string, unknown>) {
          const destroy = this.onDestroy;
          return typeof destroy === "function" ? destroy.call(this) : undefined;
        },
      });
    }
    const normalizedInternal = options.internal ? normalizeInternalOptions(options.internal) : undefined;
    const meta: InjectableMeta = {
      scope: options.scope ?? DEFAULT_SCOPE,
      ...(options.providedIn === undefined ? {} : { providedIn: options.providedIn }),
      deps: options.deps ?? [],
      ...(options.experimental !== undefined ? { experimental: options.experimental } : {}),
      ...(normalizedInternal !== undefined ? { internal: normalizedInternal } : {}),
    };
    defineMetadata(target, INJECTABLE_METADATA, meta);
    if (normalizedInternal !== undefined) {
      defineMetadata(target, INTERNAL_METADATA, normalizedInternal);
    }
  };
}

function normalizeInternalOptions(options?: boolean | string | InternalOptions): InternalMeta {
  if (typeof options === "string") {
    const trimmed = options.trim();
    return Object.freeze(trimmed.length > 0 ? { reason: trimmed } : {});
  }
  if (options && typeof options === "object") {
    const reason = typeof options.reason === "string" && options.reason.trim().length > 0
      ? options.reason.trim()
      : undefined;
    return Object.freeze({
      ...(reason !== undefined ? { reason } : {}),
      ...(options.allowModules !== undefined ? { allowModules: Object.freeze([...options.allowModules]) } : {}),
      ...(options.allowTags !== undefined ? { allowTags: Object.freeze([...options.allowTags]) } : {}),
      ...(options.allowBoundaries !== undefined
        ? { allowBoundaries: Object.freeze([...options.allowBoundaries]) }
        : {}),
      ...(options.allowReferenceKinds !== undefined
        ? { allowReferenceKinds: Object.freeze([...options.allowReferenceKinds]) }
        : {}),
    });
  }
  return Object.freeze({});
}

/**
 * Marks a provider, controller, command, or job class as module-internal (`SC4257`).
 * Cross-module consumption is rejected at compile time unless the consuming `@Module`
 * matches `allowModules` or `allowTags`.
 */
export function Internal(options?: string | InternalOptions): ClassDecorator {
  const frozen = normalizeInternalOptions(options);
  return (target) => {
    defineMetadata(target, INTERNAL_METADATA, frozen);
  };
}

export function getInternalMeta(target: object): InternalMeta | undefined {
  return readOwnOrInherited(target, INTERNAL_METADATA);
}

function normalizeClosedOptions(options?: string | ClosedOptions): ClosedMeta {
  if (typeof options === "string") {
    const trimmed = options.trim();
    return Object.freeze(trimmed.length > 0 ? { reason: trimmed } : {});
  }
  if (options && typeof options === "object") {
    const reason = typeof options.reason === "string" && options.reason.trim().length > 0
      ? options.reason.trim()
      : undefined;
    return Object.freeze({
      ...(reason !== undefined ? { reason } : {}),
      ...(options.allowModules !== undefined ? { allowModules: Object.freeze([...options.allowModules]) } : {}),
      ...(options.allowTags !== undefined ? { allowTags: Object.freeze([...options.allowTags]) } : {}),
    });
  }
  return Object.freeze({});
}

/**
 * Seals a base class against cross-module subclassing (`extends` / `implements`)
 * while keeping it publicly importable and DI-injectable (`SC4258`).
 */
export function Closed(options?: string | ClosedOptions): ClassDecorator {
  const frozen = normalizeClosedOptions(options);
  return (target) => {
    defineMetadata(target, CLOSED_METADATA, frozen);
  };
}

export function getClosedMeta(target: object): ClosedMeta | undefined {
  return readOwnOrInherited(target, CLOSED_METADATA);
}

export function getInjectableMeta(target: object): InjectableMeta | undefined {
  return readOwnOrInherited(target, INJECTABLE_METADATA);
}

/**
 * Parameter decorator marking a constructor parameter's injection token.
 * Only meaningful together with the SupaCloud compiler; no runtime reflection
 * is performed.
 */
export function Inject(token: Token): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey !== undefined) {
      throw new Error("@Inject() is only supported on constructor parameters");
    }
    const cls = target as Type<unknown>;
    const meta: Record<number, Token> = {
      ...readOwnOrInherited<Record<number, Token>>(cls, INJECT_PARAMS_METADATA),
    };
    meta[parameterIndex] = token;
    defineMetadata(cls, INJECT_PARAMS_METADATA, meta);
  };
}

export function getInjectParams(target: object): Record<number, Token> {
  return readOwnOrInherited(target, INJECT_PARAMS_METADATA) ?? {};
}

/**
 * Parameter decorator marking a constructor parameter as optional.
 * Modeled after Angular's @Optional(); if unresolved, the parameter receives undefined.
 */
export function Optional(): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey !== undefined) {
      throw new Error("@Optional() is only supported on constructor parameters");
    }
    const cls = target as Type<unknown>;
    const list = [...(readOwnOrInherited<number[]>(cls, OPTIONAL_PARAMS_METADATA) ?? [])];
    if (!list.includes(parameterIndex)) list.push(parameterIndex);
    defineMetadata(cls, OPTIONAL_PARAMS_METADATA, list);
  };
}

export function getOptionalParams(target: object): number[] {
  return readOwnOrInherited(target, OPTIONAL_PARAMS_METADATA) ?? [];
}

/**
 * Parameter decorator asserting that dependency must be provided in the current module/scope.
 * Modeled after Angular's @Self(); fails at compile time if resolved from imported modules or fallback.
 */
export function Self(): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey !== undefined) {
      throw new Error("@Self() is only supported on constructor parameters");
    }
    const cls = target as Type<unknown>;
    const list = [...(readOwnOrInherited<number[]>(cls, SELF_PARAMS_METADATA) ?? [])];
    if (!list.includes(parameterIndex)) list.push(parameterIndex);
    defineMetadata(cls, SELF_PARAMS_METADATA, list);
  };
}

export function getSelfParams(target: object): number[] {
  return readOwnOrInherited(target, SELF_PARAMS_METADATA) ?? [];
}

/**
 * Parameter decorator asserting that dependency must NOT be resolved from the current module itself.
 * Modeled after Angular's @SkipSelf(); searches parent/imported scopes.
 */
export function SkipSelf(): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey !== undefined) {
      throw new Error("@SkipSelf() is only supported on constructor parameters");
    }
    const cls = target as Type<unknown>;
    const list = [...(readOwnOrInherited<number[]>(cls, SKIP_SELF_PARAMS_METADATA) ?? [])];
    if (!list.includes(parameterIndex)) list.push(parameterIndex);
    defineMetadata(cls, SKIP_SELF_PARAMS_METADATA, list);
  };
}

export function getSkipSelfParams(target: object): number[] {
  return readOwnOrInherited(target, SKIP_SELF_PARAMS_METADATA) ?? [];
}

/**
 * Parameter decorator specifying host resolution boundary.
 * Modeled after Angular's @Host().
 */
export function Host(): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey !== undefined) {
      throw new Error("@Host() is only supported on constructor parameters");
    }
    const cls = target as Type<unknown>;
    const list = [...(readOwnOrInherited<number[]>(cls, HOST_PARAMS_METADATA) ?? [])];
    if (!list.includes(parameterIndex)) list.push(parameterIndex);
    defineMetadata(cls, HOST_PARAMS_METADATA, list);
  };
}

export function getHostParams(target: object): number[] {
  return readOwnOrInherited(target, HOST_PARAMS_METADATA) ?? [];
}

/**
 * Class and method decorator attaching functional route guards.
 * Modeled after Angular Router guards.
 */
export function UseGuards(...guards: Array<CanActivateFn | string>): ClassDecorator & MethodDecorator {
  return (target: object, propertyKey?: string | symbol) => {
    if (propertyKey !== undefined) {
      const cls = (target as { constructor: Type<unknown> }).constructor;
      const key = `${GUARDS_METADATA}:${String(propertyKey)}`;
      const existing = readOwnOrInherited<Array<CanActivateFn | string>>(cls, key) ?? [];
      defineMetadata(cls, key, [...existing, ...guards]);
    } else {
      const existing = readOwnOrInherited<Array<CanActivateFn | string>>(target, GUARDS_METADATA) ?? [];
      defineMetadata(target, GUARDS_METADATA, [...existing, ...guards]);
    }
  };
}

export function getGuards(target: object, propertyKey?: string | symbol): Array<CanActivateFn | string> {
  if (propertyKey !== undefined) {
    const methodGuards = readOwnOrInherited<Array<CanActivateFn | string>>(target, `${GUARDS_METADATA}:${String(propertyKey)}`) ?? [];
    const classGuards = readOwnOrInherited<Array<CanActivateFn | string>>(target, GUARDS_METADATA) ?? [];
    return [...classGuards, ...methodGuards];
  }
  return readOwnOrInherited(target, GUARDS_METADATA) ?? [];
}

export function Module(options: ModuleOptions): ClassDecorator {
  return (target) => {
    const meta: ModuleMeta = {
      name: options.name,
      tags: options.tags ?? [],
      imports: options.imports ?? [],
      providers: options.providers ? flattenProviders(options.providers) : [],
      controllers: options.controllers ?? [],
      commands: options.commands ?? [],
      jobs: options.jobs ?? [],
      queries: options.queries ?? [],
      ...(options.resources ? { resources: options.resources } : {}),
      ...(options.experimental !== undefined ? { experimental: options.experimental } : {}),
      ...(options.allowExperimental !== undefined ? { allowExperimental: [...options.allowExperimental] } : {}),
      ...(options.suppressDiagnostics !== undefined ? { suppressDiagnostics: [...options.suppressDiagnostics] } : {}),
      ...(options.fabric ? { fabric: options.fabric } : {}),
      aspects: options.aspects ?? [],
      exports: options.exports ?? [],
    };
    defineMetadata(target, MODULE_METADATA, meta);
  };
}

export function getModuleMeta(target: object): ModuleMeta | undefined {
  return readOwnOrInherited(target, MODULE_METADATA);
}

/**
 * Declares a logical infrastructure resource for the application graph. The
 * decorator stores metadata only; it does not provision, connect or authorize
 * anything at runtime.
 */
export function InfraResource(options: InfraResourceOptions): ClassDecorator {
  return (target) => {
    const meta: InfraResourceMeta = { name: options.name, kind: options.kind };
    defineMetadata(target, INFRA_RESOURCE_METADATA, meta);
  };
}

export function getInfraResourceMeta(target: object): InfraResourceMeta | undefined {
  return readOwnOrInherited(target, INFRA_RESOURCE_METADATA);
}

export function Command(options: CommandOptions): ClassDecorator {
  return (target) => {
    defineMetadata(target, COMMAND_METADATA, {
      ...options,
      transaction: options.transaction ?? "none",
      idempotency: options.idempotency ?? "none",
    });
  };
}

export function getCommandMeta(target: object): CommandMeta | undefined {
  return readOwnOrInherited(target, COMMAND_METADATA);
}

export function Job<
  TInputSchema extends TSchema = TSchema,
  TOutputSchema extends TSchema = TSchema,
>(options: JobOptions<TInputSchema, TOutputSchema>): ClassDecorator {
  return (target) => {
    defineMetadata(target, JOB_METADATA, { ...options });
  };
}

export function getJobMeta<
  TInputSchema extends TSchema = TSchema,
  TOutputSchema extends TSchema = TSchema,
>(target: object): JobMeta<TInputSchema, TOutputSchema> | undefined {
  return readOwnOrInherited(target, JOB_METADATA);
}

export function Schedule(options: JobScheduleOptions): ClassDecorator {
  return (target) => {
    defineMetadata(target, SCHEDULE_METADATA, { ...options });
  };
}

export function getScheduleMeta(target: object): JobScheduleOptions | undefined {
  return readOwnOrInherited(target, SCHEDULE_METADATA);
}

export function Param(nameOrOptions?: string | ParamOptions, options?: ParamOptions): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey === undefined) {
      throw new Error("@Param() is only supported on controller method parameters");
    }
    const cls = (target as { constructor: Type<unknown> }).constructor;
    const key = `${ROUTE_PARAMS_METADATA}:${String(propertyKey)}`;
    const existing = readOwnOrInherited<RouteParamBinding[]>(cls, key) ?? [];
    const name = typeof nameOrOptions === "string" ? nameOrOptions : nameOrOptions?.name;
    const transform = typeof nameOrOptions === "object" ? nameOrOptions.transform : options?.transform;
    const defaultValue = typeof nameOrOptions === "object" ? nameOrOptions.default : options?.default;
    defineMetadata(cls, key, [...existing, { index: parameterIndex, type: "param", name, transform, default: defaultValue }]);
  };
}

export function Body(): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey === undefined) {
      throw new Error("@Body() is only supported on controller method parameters");
    }
    const cls = (target as { constructor: Type<unknown> }).constructor;
    const key = `${ROUTE_PARAMS_METADATA}:${String(propertyKey)}`;
    const existing = readOwnOrInherited<RouteParamBinding[]>(cls, key) ?? [];
    defineMetadata(cls, key, [...existing, { index: parameterIndex, type: "body" }]);
  };
}

export function Headers(name?: string): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey === undefined) {
      throw new Error("@Headers() is only supported on controller method parameters");
    }
    const cls = (target as { constructor: Type<unknown> }).constructor;
    const key = `${ROUTE_PARAMS_METADATA}:${String(propertyKey)}`;
    const existing = readOwnOrInherited<RouteParamBinding[]>(cls, key) ?? [];
    defineMetadata(cls, key, [...existing, { index: parameterIndex, type: "headers", name }]);
  };
}

export function Cookie(name?: string): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey === undefined) {
      throw new Error("@Cookie() is only supported on controller method parameters");
    }
    const cls = (target as { constructor: Type<unknown> }).constructor;
    const key = `${ROUTE_PARAMS_METADATA}:${String(propertyKey)}`;
    const existing = readOwnOrInherited<RouteParamBinding[]>(cls, key) ?? [];
    defineMetadata(cls, key, [...existing, { index: parameterIndex, type: "cookie", name }]);
  };
}

export function Query(optionsOrName?: QueryOptions | ParamOptions | string, options?: ParamOptions): ClassDecorator & ParameterDecorator {
  return ((target: object, propertyKey?: string | symbol, parameterIndex?: number) => {
    if (typeof parameterIndex === "number" && propertyKey !== undefined) {
      const cls = (target as { constructor: Type<unknown> }).constructor;
      const key = `${ROUTE_PARAMS_METADATA}:${String(propertyKey)}`;
      const existing = readOwnOrInherited<RouteParamBinding[]>(cls, key) ?? [];
      const name = typeof optionsOrName === "string" ? optionsOrName : (optionsOrName as ParamOptions)?.name;
      const transform = typeof optionsOrName === "object" ? (optionsOrName as ParamOptions).transform : options?.transform;
      const defaultValue = typeof optionsOrName === "object" ? (optionsOrName as ParamOptions).default : options?.default;
      defineMetadata(cls, key, [...existing, { index: parameterIndex, type: "query", name, transform, default: defaultValue }]);
    } else {
      const opts = typeof optionsOrName === "object" && optionsOrName !== null ? optionsOrName : { name: String(optionsOrName ?? "") };
      defineMetadata(target, QUERY_METADATA, { ...opts });
    }
  }) as ClassDecorator & ParameterDecorator;
}

export function getRouteParams(target: object, propertyKey: string | symbol): RouteParamBinding[] {
  const params = readOwnOrInherited<RouteParamBinding[]>(target, `${ROUTE_PARAMS_METADATA}:${String(propertyKey)}`) ?? [];
  return [...params].sort((a, b) => a.index - b.index);
}

export function getQueryMeta(target: object): QueryMeta | undefined {
  return readOwnOrInherited(target, QUERY_METADATA);
}

export function Controller(pathOrOptions: string | ControllerOptions = "/"): ClassDecorator {
  return (target) => {
    const meta: ControllerMeta = typeof pathOrOptions === "string"
      ? { path: pathOrOptions }
      : { ...pathOrOptions, path: pathOrOptions.path ?? "/" };
    defineMetadata(target, CONTROLLER_METADATA, meta);
    const prototype = (target as { prototype?: Record<string, unknown> }).prototype;
    if (prototype) {
      const routes = [...(readOwnOrInherited<RouteDefinition[]>(target, ROUTES_METADATA) ?? [])];
      for (const name of Object.getOwnPropertyNames(prototype)) {
        const method = prototype[name];
        if (typeof method !== "function") continue;
        const pending = pendingStandardRoutes.get(method);
        if (!pending) continue;
        routes.push(...pending);
      }
      if (routes.length > 0) defineMetadata(target, ROUTES_METADATA, routes);
    }
  };
}

export function getControllerMeta(target: object): ControllerMeta | undefined {
  return readOwnOrInherited(target, CONTROLLER_METADATA);
}

function createRouteDecorator(method: HttpMethod) {
  return <const Schemas extends RouteContractSchemas = RouteContractSchemas>(
    path: string,
    options: RouteOptions<Schemas> = {} as RouteOptions<Schemas>,
  ): MethodDecorator =>
    (targetOrValue, propertyKeyOrContext) => {
      if (typeof propertyKeyOrContext === "object" && propertyKeyOrContext !== null
        && "kind" in propertyKeyOrContext) {
        const context = propertyKeyOrContext as StandardMethodDecoratorContext;
        if (context.kind !== "method") return;
        const value = targetOrValue as unknown;
        if (typeof value !== "function") return;
        const routes = pendingStandardRoutes.get(value) ?? [];
        routes.push({
          method,
          path,
          handler: String(context.name),
          ...options,
        });
        pendingStandardRoutes.set(value, routes);
        return;
      }
      const target = targetOrValue as object;
      const propertyKey = propertyKeyOrContext as string | symbol;
      const cls = (target as { constructor: Type<unknown> }).constructor;
      const titleKey = `${TITLE_METADATA}:${String(propertyKey)}`;
      const dataKey = `${DATA_METADATA}:${String(propertyKey)}`;
      const deactKey = `${CAN_DEACTIVATE_METADATA}:${String(propertyKey)}`;
      const resolveKey = `${RESOLVE_METADATA}:${String(propertyKey)}`;
      const title = options.title ?? readOwnOrInherited<string>(cls, titleKey);
      const data = {
        ...(readOwnOrInherited<Record<string, unknown>>(cls, dataKey) ?? {}),
        ...(options.data ?? {}),
      };
      const canDeactivate = [
        ...(readOwnOrInherited<Array<CanDeactivateFn | string>>(cls, deactKey) ?? []),
        ...(options.canDeactivate ?? []),
      ];
      const resolvers = {
        ...(readOwnOrInherited<Record<string, ResolveFn | string>>(cls, resolveKey) ?? {}),
        ...(options.resolvers ?? {}),
      };
      const routes: RouteDefinition[] = [
        ...(readOwnOrInherited<RouteDefinition[]>(cls, ROUTES_METADATA) ?? []),
      ];
      routes.push({
        method,
        path,
        handler: String(propertyKey),
        ...options,
        ...(Object.keys(resolvers).length > 0 ? { resolvers } : {}),
        ...(canDeactivate.length > 0 ? { canDeactivate } : {}),
        ...(title ? { title } : {}),
        ...(Object.keys(data).length > 0 ? { data } : {}),
      });
      defineMetadata(cls, ROUTES_METADATA, routes);
    };
}

export const Get = createRouteDecorator("GET");
export const Post = createRouteDecorator("POST");
export const Put = createRouteDecorator("PUT");
export const Patch = createRouteDecorator("PATCH");
export const Delete = createRouteDecorator("DELETE");
export const Head = createRouteDecorator("HEAD");
export const Options = createRouteDecorator("OPTIONS");

export type SseRouteOptions<Schemas extends RouteContractSchemas = RouteContractSchemas> =
  RouteOptions<Schemas> & {
    /** Shorthand alias for `sse` on `@Sse(...)` streaming routes. */
    response?: RouteOptions<Schemas>["sse"];
  };

export type NdjsonRouteOptions<Schemas extends RouteContractSchemas = RouteContractSchemas> =
  RouteOptions<Schemas> & {
    /** Shorthand alias for `ndjson` on `@Ndjson(...)` streaming routes. */
    response?: RouteOptions<Schemas>["ndjson"];
  };

/**
 * Declares a strongly-typed Server-Sent Events (`GET`, `text/event-stream`) route.
 * Accepts `{ sse: EventChunkSchema | EventSchemaMap }` (or `{ response: EventChunkSchema }` shorthand).
 */
export function Sse<const Schemas extends RouteContractSchemas = RouteContractSchemas>(
  path = "/",
  options: SseRouteOptions<Schemas> = {} as SseRouteOptions<Schemas>,
): MethodDecorator {
  if (
    options.sse === undefined
    && options.ndjson === undefined
    && options.response !== undefined
    && options.responses === undefined
  ) {
    const { response, ...rest } = options;
    return Get(path, { ...rest, sse: response } as RouteOptions<Schemas>);
  }
  const { response: _ignored, ...rest } = options;
  return Get(path, rest as RouteOptions<Schemas>);
}

/**
 * Declares a strongly-typed newline-delimited JSON (`GET`, `application/x-ndjson`) streaming route.
 * Accepts `{ ndjson: ChunkSchema }` (or `{ response: ChunkSchema }` shorthand).
 */
export function Ndjson<const Schemas extends RouteContractSchemas = RouteContractSchemas>(
  path = "/",
  options: NdjsonRouteOptions<Schemas> = {} as NdjsonRouteOptions<Schemas>,
): MethodDecorator {
  if (
    options.ndjson === undefined
    && options.sse === undefined
    && options.response !== undefined
    && options.responses === undefined
  ) {
    const { response, ...rest } = options;
    return Get(path, { ...rest, ndjson: response } as RouteOptions<Schemas>);
  }
  const { response: _ignored, ...rest } = options;
  return Get(path, rest as RouteOptions<Schemas>);
}

/**
 * Sets a route title. Modeled after Angular Route.title.
 */
export function Title(title: string): MethodDecorator {
  return (target, propertyKey) => {
    const cls = (target as { constructor: Type<unknown> }).constructor;
    const key = `${TITLE_METADATA}:${String(propertyKey)}`;
    defineMetadata(cls, key, title);
    const routes = readOwnOrInherited<RouteDefinition[]>(cls, ROUTES_METADATA) ?? [];
    const route = routes.find((r) => r.handler === String(propertyKey));
    if (route) {
      route.title = title;
    }
  };
}

/**
 * Attaches arbitrary static metadata to a route. Modeled after Angular Route.data.
 */
export function Data(data: Record<string, unknown>): MethodDecorator {
  return (target, propertyKey) => {
    const cls = (target as { constructor: Type<unknown> }).constructor;
    const key = `${DATA_METADATA}:${String(propertyKey)}`;
    const existing = readOwnOrInherited<Record<string, unknown>>(cls, key) ?? {};
    defineMetadata(cls, key, { ...existing, ...data });
    const routes = readOwnOrInherited<RouteDefinition[]>(cls, ROUTES_METADATA) ?? [];
    const route = routes.find((r) => r.handler === String(propertyKey));
    if (route) {
      route.data = { ...route.data, ...data };
    }
  };
}

/**
 * Attaches CanDeactivateFn guards to a route method. Modeled after Angular Route.canDeactivate.
 */
export function CanDeactivate(...guards: Array<CanDeactivateFn | string>): MethodDecorator {
  return (target, propertyKey) => {
    const cls = (target as { constructor: Type<unknown> }).constructor;
    const key = `${CAN_DEACTIVATE_METADATA}:${String(propertyKey)}`;
    const existing = readOwnOrInherited<Array<CanDeactivateFn | string>>(cls, key) ?? [];
    defineMetadata(cls, key, [...existing, ...guards]);
    const routes = readOwnOrInherited<RouteDefinition[]>(cls, ROUTES_METADATA) ?? [];
    const route = routes.find((r) => r.handler === String(propertyKey));
    if (route) {
      route.canDeactivate = [...(route.canDeactivate ?? []), ...guards];
    }
  };
}

/**
 * Attaches route pre-activation resolvers to a route method. Modeled after Angular Route.resolve.
 * Resolvers run before the route handler, allowing prefetching and validation without controller boilerplate.
 */
export function Resolve(resolvers: Record<string, ResolveFn | string>): MethodDecorator {
  return (target, propertyKey) => {
    const cls = (target as { constructor: Type<unknown> }).constructor;
    const key = `${RESOLVE_METADATA}:${String(propertyKey)}`;
    const existing = readOwnOrInherited<Record<string, ResolveFn | string>>(cls, key) ?? {};
    defineMetadata(cls, key, { ...existing, ...resolvers });
    const routes = readOwnOrInherited<RouteDefinition[]>(cls, ROUTES_METADATA) ?? [];
    const route = routes.find((r) => r.handler === String(propertyKey));
    if (route) {
      route.resolvers = { ...(route.resolvers ?? {}), ...resolvers };
    }
  };
}

/**
 * Executes a dictionary of route resolvers concurrently.
 */
export async function executeResolvers<TContext = import("./route_pipeline").RoutePipelineContext>(
  resolvers: Record<string, ResolveFn<unknown, TContext> | string>,
  ctx: TContext,
): Promise<Record<string, unknown>> {
  const entries = Object.entries(resolvers);
  const resolved = await Promise.all(
    entries.map(async ([key, resolver]) => {
      if (typeof resolver === "function") {
        const val = await resolver(ctx);
        return [key, val] as const;
      }
      return [key, resolver] as const;
    }),
  );
  return Object.fromEntries(resolved);
}

export function getRoutes(target: object): RouteDefinition[] {
  return readOwnOrInherited(target, ROUTES_METADATA) ?? [];
}
