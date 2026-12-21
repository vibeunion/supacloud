/**
 * `@supacloud/host` — standalone native `Bun.serve` runtime host for SupaCloud compiled modules.
 */
export {
  ApplicationError,
  assertApplicationHost,
  beginHttpRequestTelemetry,
  composeAspects,
  composeCommandExecutors,
  createCommandAuthorizationAdapter,
  createCommandExecutor,
  createOtlpHttpTelemetryObserver,
  createSupaCloudRequestContext,
  defaultErrorResponse,
  executeCompiledCommand,
  EXECUTION_ID_HEADER,
  frameworkErrorCode,
  httpRequestId,
  httpTraceContext,
  IDEMPOTENCY_KEY_HEADER,
  isApplicationHost,
  isPublicApplicationError,
  previewCompiledCommand,
  requireIdempotencyKey,
  requireTrustedIdentity,
  VERIFIED_JWT_SUBJECT_HEADER,
} from "./runtime-core";
export type {
  ApplicationAspect,
  ApplicationAspectContext,
  ApplicationAspectPipeline,
  ApplicationErrorOptions,
  ApplicationLifecycle,
  CommandAudit,
  CommandAuthorizationAdapterOptions,
  CommandAuthorizationCatalog,
  CommandAuthorizationContext,
  CommandAuthorizationRequest,
  CommandAuthorizer,
  CommandExecutor,
  CommandGovernance,
  CommandInvocation,
  CommandMiddleware,
  CompiledCommand,
  CompiledCommandBranch,
  CompiledController,
  CompiledControllerInvokerTarget,
  CompiledJob,
  CompiledJobValidators,
  CompiledModule,
  CompiledParamsDecoder,
  CompiledQueryDecoder,
  CompiledResponseSerializer,
  CompiledRoute,
  CompiledRouteDecoders,
  CompiledRouteRegistrar,
  CompiledRouteSerializers,
  CompiledRouteValidators,
  CompiledValueValidator,
  CreatedApplicationHost,
  ErrorContext,
  ErrorMapper,
  HttpTelemetryEvent,
  HttpTelemetryObserver,
  HttpTraceContext,
  JobExecutor,
  JobInvocation,
  PublicApplicationError,
  RequestContextFactory,
  SupaCloudRequestContext,
  TrustedRequestIdentity,
} from "./runtime-core";

export {
  applicationErrorDictionary,
  assertResponseStatusDeclared,
  createSchemaDecoder,
  defineJsonContract,
  defineRouteContract,
  HOST_STATUS_BRAND,
  HostStatus,
  HTTP_COERCE_META_KEY,
  responseSchemaForStatus,
  responseStatusDeclared,
  responseStatusOf,
  SchemaContractError,
  status,
  t,
  Type,
  validatedJsonResponse,
} from "./schema";
export type {
  ApplicationErrorClass,
  ApplicationErrorDictionary,
  HostArraySchemaOptions,
  HostNumberSchemaOptions,
  HostObjectSchemaOptions,
  HostStringSchemaOptions,
  HttpCoerceKind,
  JsonResponseValidator,
  ResponseMapSelector,
  RouteContractSchemas,
  SchemaDecoderOptions,
  SchemaNormalizeMode,
  Static,
  TProperties,
  TSchema,
  TSchemaOptions,
  UnwrapSchema,
} from "./schema";

export {
  BunNativeApplicationError,
  defaultBunNativeErrorResponse,
  executeBunNativeJob,
  executeBunNativeJob as executeJob,
} from "./bun-native";
export {
  createBunNativeApplication,
  createBunNativeApplication as createApplication,
  createBunNativeApplication as createTestApp,
} from "./command-governance-startup";
export type {
  BunNativeApplication,
  BunNativeApplicationOptions,
  BunNativeApplicationOptions as ApplicationOptions,
  BunNativeAspect,
  BunNativeAspectContext,
  BunNativeAspectPipeline,
  BunNativeCommandExecutor,
  BunNativeCommandGovernance,
  BunNativeCommandInvocation,
  BunNativeCompiledCommand,
  BunNativeCompiledCommandBranch,
  BunNativeCompiledController,
  BunNativeCompiledJob,
  BunNativeCompiledModule,
  BunNativeCompiledRoute,
  BunNativeControllerInvokerTarget,
  BunNativeErrorContext,
  BunNativeErrorMapper,
  BunNativeHttpContext,
  BunNativeHttpContext as ApplicationHttpContext,
  BunNativeJobExecutor,
  BunNativeJobInvocation,
  BunNativeRequestContextFactory,
  BunNativeRequestContextFactory as HttpRequestContextFactory,
  BunNativeRouteAuthContext,
  BunNativeRouteAuthorizer,
  BunNativeRouteRegistrar,
  BunNativeServeOptions,
  BunNativeServer,
  BunServerTimeoutLike,
} from "./bun-native";

export {
  BUN_NATIVE_HTTP_METHODS,
  comparePatternRouteSpecificity,
  createBunNativeRouter,
  extractRequestPathname,
  isTypeBoxSchemaObject,
  matchNativeRouteSegments,
  normalizeRouterPath,
  parseCookieHeader,
  parseLowercaseHeaders,
  parseNativeRouteSegments,
} from "./router";
export type {
  BunNativeCompiledPatternSegment,
  BunNativeHttpMethod,
  BunNativeRouteHandler,
  BunNativeRouter,
  BunNativeRouterContext,
  BunNativeRouterOptions,
  BunNativeRouterRouteOptions,
  ExtractBunNativeRouteParams,
  TypedValueValidator,
} from "./router";

export {
  buildBunNativeDocumentationRoutes,
  buildBunNativeHealthProbeRoutes,
} from "./mounts";
export type {
  ApplicationDocumentationOptions,
  BunNativeAuxiliaryGetRoute,
  DocumentationSource,
  GraphqlDocumentationOptions,
  HealthCheckGraphLike,
  HealthIndicatorCheckResult,
  HealthIndicatorCheckStatus,
  HealthIndicatorLike,
  HealthProbeFn,
  HealthProbePluginOptions,
  OpenApiDocumentationOptions,
} from "./mounts";

export {
  compileHttpPolicies,
  compileHttpPoliciesFor,
  HttpPolicyConfigurationError,
} from "./http-policy";
export type {
  HttpPolicy,
  HttpPolicyContext,
  HttpPolicyContextFor,
  HttpPolicyDeclaration,
  HttpPolicyFor,
  HttpPolicyMinimalHttpContext,
  HttpPolicyRegistry,
  HttpPolicyRegistryFor,
  HttpPolicyResponseContext,
  HttpPolicyResponseContextFor,
  HttpPolicyRouteRef,
} from "./http-policy";

export {
  createBodyLimitPolicy,
  createHttpPolicySuite,
} from "./http-policy-suite";
export type {
  BodyLimitPolicyOptions,
  BuiltinHttpPolicyDeclaration,
  HttpPolicySuiteOptions,
} from "./http-policy-suite";

export {
  createMemoryHttpCacheStore,
  createMemoryHttpRateLimitStore,
} from "./http-policy-stores";
export type {
  HttpCacheEntry,
  HttpCacheStore,
  HttpRateLimitResult,
  HttpRateLimitStore,
} from "./http-policy-stores";

export {
  createPostgresHttpPolicyStores,
  HTTP_POLICY_STORE_SQL,
} from "./http-policy-postgres";
export type { HttpPolicyDatabase } from "./http-policy-postgres";

export {
  createDefaultEffectRuntime,
  createEffectRuntimeFromLayer,
  EffectApplicationError,
  mergeStandardEffectErrors,
  runCompiledEffect,
  runCompiledEffectSyncOrAsync,
  STANDARD_EFFECT_ERRORS,
} from "./effect";
export type {
  CompiledEffectDescriptor,
  CompiledEffectError,
  SupaCloudEffectRuntime,
} from "./effect";

export type { ExecutionEvent, ExecutionObserver } from "./execution";

export { createSupAuthRequestContext } from "./identity";
export type {
  SupAuthAccess,
  SupAuthContextOptions,
  SupAuthIdentity,
  SupAuthRequestContext,
} from "./identity";

export { assertFeatureTransition } from "./feature";
export type { FeatureTransitionSpec } from "./feature";

export { bindCompiledCommand } from "./command-binding";
export type {
  CompiledCommandBinding,
  CompiledCommandBindingOptions,
  CompiledCommandCallContext,
} from "./command-binding";

export { createPersistentCommandAdapter } from "./persistent-command";
export type { PersistentCommandHandler } from "./persistent-command";

export { createTransactionalCommandGovernance } from "./transactional-command";
export type { TransactionalCommandGovernanceOptions } from "./transactional-command";

export { createMemoryPolicy } from "./memory_policy";
export type { MemoryPolicy } from "./memory_policy";

export { createMemorySandbox } from "./memory";
export type {
  HandleLike as MemoryHandleLike,
  MemoryDatabase,
  MemorySandbox,
  MemorySandboxOptions,
  MemoryStorage,
  MemoryStorageObject,
} from "./memory";

export {
  createGovernedQueueWorker,
  createQueueWorkerGovernance,
  createQueueWorkerTransport,
  createRabbitMqQueuePort,
  createWorker,
  isQueueWorkerRetrySettlement,
  SupaCloudWorker,
  WorkerReceiptUnconfirmedError,
  WorkerRegistrationError,
} from "./worker";
export type {
  GovernedQueueWorker,
  GovernedQueueWorkerOptions,
  GovernedQueueWorkerRetryPolicy,
  GovernedWorkerQueuePort,
  QueueWorkerGovernance,
  QueueWorkerGovernanceOptions,
  QueueWorkerRetryPolicy,
  QueueWorkerRetryPolicySource,
  QueueWorkerRetrySettlement,
  QueueWorkerSettingsLike,
  QueueWorkerSettlement,
  QueueWorkerTransportOptions,
  RabbitMqChannel,
  RabbitMqMessage,
  RabbitMqQueuePortOptions,
  WorkerAcknowledge,
  WorkerClaim,
  WorkerFail,
  WorkerOptions,
  WorkerQueueFailureOptions,
  WorkerQueueMessage,
  WorkerQueuePort,
  WorkerQueueReceiveOptions,
  WorkerQueueReleaseOptions,
  WorkerReceiptContext,
  WorkerReceiptOperation,
  WorkerRunResult,
  WorkerState,
  WorkerTransport,
} from "./worker";

export {
  computeJobBackoffMs,
  createJobSlicePort,
  createLiteDevHost,
  createLiteModelBridge,
  createMembersSlicePort,
  createModelHost,
  createModelSlicePort,
  createTxCommandPort,
  startJobSliceWorkerLoop,
  verifyModelHostRole,
} from "./model-host";
export type {
  JobSliceCommandConstructor,
  JobSlicePort,
  JobSlicePortOptions,
  JobSliceProcessDueResult,
  JobSliceRunRow,
  JobSliceStatus,
  JobSliceStoreTx,
  JobWorkerLoopHandle,
  LiteDevHostOptions,
  LiteModelBridgeOptions,
  MembersSliceCommandConstructor,
  MembersSlicePort,
  MembersSlicePortOptions,
  MembersSliceRole,
  MembersSliceRow,
  MembersSliceStatus,
  MembersSliceStoreTx,
  ModelHostActor,
  ModelHostContextBinding,
  ModelHostDatabaseFacade,
  ModelHostIdentityAuthority,
  ModelHostOptions,
  ModelHostPool,
  ModelHostPrincipal,
  ModelHostScopedDatabase,
  ModelHostWorkerClaim,
  ModelSliceCommandConstructor,
  ModelSliceCommandInstance,
  ModelSliceConfirmedReceipt,
  ModelSlicePort,
  ModelSlicePortOptions,
  ModelSliceReadDelegate,
  TxCommandSlicePort,
  TxCommandSlicePortOptions,
} from "./model-host";

export {
  isReusePortSupportedPlatform,
  resolveClusterWorkerCount,
  startBunNativeCluster,
} from "./cluster";
export type {
  BunNativeClusterHandle,
  BunNativeClusterOptions,
  BunNativeClusterWorkerReadyMessage,
  BunNativeClusterWorkerStartupMessage,
} from "./cluster";
