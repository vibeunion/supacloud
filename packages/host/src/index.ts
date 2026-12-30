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
} from "./runtime-core.js";
export {
  commandErrorCode,
  commandErrorStatus,
  isNonRetryableAspectProtocolError,
  resolveAspectHttpError,
} from "./command-errors.js";
export type {
  AspectHttpErrorDetail,
  AspectHttpErrorResolution,
  AspectProtocolErrorCode,
} from "./command-errors.js";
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
} from "./runtime-core.js";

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
} from "./schema.js";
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
} from "./schema.js";

export {
  BunNativeApplicationError,
  defaultBunNativeErrorResponse,
  executeBunNativeJob,
  executeBunNativeJob as executeJob,
} from "./bun-native.js";
export {
  assertNativeCommandGovernanceReady,
  assertNativeProductionReady,
  assertNativeProductionReady as assertProductionApplicationReady,
  createBunNativeApplication,
  createBunNativeApplication as createApplication,
  createBunNativeApplication as createTestApp,
} from "./command-governance-startup.js";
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
} from "./bun-native.js";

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
} from "./router.js";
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
} from "./router.js";

export {
  buildBunNativeDocumentationRoutes,
  buildBunNativeHealthProbeRoutes,
} from "./mounts.js";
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
} from "./mounts.js";

export {
  compileHttpPolicies,
  compileHttpPoliciesFor,
  HttpPolicyConfigurationError,
} from "./http-policy.js";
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
} from "./http-policy.js";

export {
  createBodyLimitPolicy,
  createHttpPolicySuite,
  createPenaltyLockoutPolicy,
} from "./http-policy-suite.js";
export type {
  BodyLimitPolicyOptions,
  BuiltinHttpPolicyDeclaration,
  HttpPolicySuiteOptions,
  PenaltyLockoutPolicyOptions,
  PenaltyLockoutScopeMode,
  StandalonePenaltyLockoutPolicyOptions,
} from "./http-policy-suite.js";

export {
  createMemoryHttpCacheStore,
  createMemoryHttpPenaltyLockoutStore,
  createMemoryHttpRateLimitStore,
  createOutcomePenaltyLockoutStore,
} from "./http-policy-stores.js";
export type {
  HttpCacheEntry,
  HttpCacheStore,
  HttpPenaltyLockoutStatus,
  HttpPenaltyLockoutStore,
  HttpRateLimitResult,
  HttpRateLimitStore,
  OutcomePenaltyLockoutStore,
} from "./http-policy-stores.js";

export {
  createPostgresHttpPolicyStores,
  HTTP_POLICY_STORE_SQL,
} from "./http-policy-postgres.js";
export type { HttpPolicyDatabase } from "./http-policy-postgres.js";

export {
  createDefaultEffectRuntime,
  createEffectRuntimeFromLayer,
  EffectApplicationError,
  isEffectInterruptionOrAbort,
  mergeStandardEffectErrors,
  runCompiledEffect,
  runCompiledEffectSyncOrAsync,
  STANDARD_EFFECT_ERRORS,
} from "./effect.js";
export type {
  CompiledEffectDescriptor,
  CompiledEffectError,
  SupaCloudEffectRuntime,
} from "./effect.js";

export type { ExecutionEvent, ExecutionObserver } from "./execution.js";

export { createSupAuthRequestContext } from "./identity.js";
export type {
  SupAuthAccess,
  SupAuthContextOptions,
  SupAuthIdentity,
  SupAuthRequestContext,
} from "./identity.js";

export { assertFeatureTransition } from "./feature.js";
export type { FeatureTransitionSpec } from "./feature.js";

export { bindCompiledCommand } from "./command-binding.js";
export type {
  CompiledCommandBinding,
  CompiledCommandBindingOptions,
  CompiledCommandCallContext,
} from "./command-binding.js";

export { createPersistentCommandAdapter } from "./persistent-command.js";
export type { PersistentCommandHandler } from "./persistent-command.js";

export { createTransactionalCommandGovernance } from "./transactional-command.js";
export type { TransactionalCommandGovernanceOptions } from "./transactional-command.js";

export {
  createMemoryCommandIdempotencyStore,
  createModuleCommandGovernance,
  IDEMPOTENT_REPLAY_HEADER,
  markIdempotentReplay,
  wasIdempotentReplay,
} from "./module-command-governance.js";
export type {
  MemoryCommandIdempotencyStoreOptions,
  ModuleCommandAuditHooks,
  ModuleCommandGovernanceHandle,
  ModuleCommandGovernanceOptions,
  ModuleCommandIdempotencyRecord,
  ModuleCommandIdempotencyStore,
  ModuleCommandTransactionRunner,
} from "./module-command-governance.js";

export { createMemoryPolicy } from "./memory_policy.js";
export type { MemoryPolicy } from "./memory_policy.js";

export { createMemorySandbox } from "./memory.js";
export type {
  HandleLike as MemoryHandleLike,
  MemoryDatabase,
  MemorySandbox,
  MemorySandboxOptions,
  MemoryStorage,
  MemoryStorageObject,
} from "./memory.js";

export {
  createGovernedQueueWorker,
  createQueueWorkerGovernance,
  createQueueWorkerTransport,
  createWorker,
  isQueueWorkerRetrySettlement,
  SupaCloudWorker,
  WorkerReceiptUnconfirmedError,
  WorkerRegistrationError,
} from "./worker.js";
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
} from "./worker.js";
export {
  createTieredQueuePort,
  resolveQueueDriverFromEnv,
} from "./queue-port-tiering.js";
export type {
  QueueDriverKind,
  TieredPublishableQueuePort,
  TieredQueuePort,
  TieredQueuePortOptions,
  TieredQueuePortSource,
  TieredWorkerQueueMessage,
} from "./queue-port-tiering.js";

export { createFairTenantQueuePort } from "./tenant-queue.js";
export type { TenantQueueBinding, TenantQueueMessage, TenantQueueOptions } from "./tenant-queue.js";

export {
  connectBunNatsWireClient,
  createInMemoryNatsBroker,
  createNatsJetStreamQueuePort,
  createNatsRpcBus,
  createNatsWireProtocolEngine,
  NatsNoRespondersError,
  NatsRequestTimeoutError,
  NatsRpcRemoteError,
  natsSubjectMatches,
  parseJetStreamAckReplySubject,
  parseNatsHeaderBlock,
} from "./nats-bus.js";
export type {
  BunNatsConnectOptions,
  NatsDuplexTransport,
  NatsEventEnvelope,
  NatsEventSubscribeOptions,
  NatsHeaders,
  NatsInboundMessage,
  NatsJetStreamQueueMessage,
  NatsJetStreamQueuePort,
  NatsJetStreamQueuePortOptions,
  NatsJetStreamSendOptions,
  NatsPublishOptions,
  NatsRequestOptions,
  NatsRpcBus,
  NatsRpcBusOptions,
  NatsRpcCallOptions,
  NatsRpcContext,
  NatsRpcServeOptions,
  NatsSubscribeOptions,
  NatsSubscription,
  NatsWireClient,
  NatsWireProtocolEngine,
  NatsWireProtocolOptions,
} from "./nats-bus.js";

export {
  computeJobBackoffMs,
  createInMemoryModelDatabase,
  createJobSlicePort,
  createLiteDevHost,
  createLiteDevHostWithFactory,
  createLiteModelBridge,
  createMembersSlicePort,
  createModelHost,
  createModelHostWithFactory,
  createModelSlicePort,
  createStaticModelDelegateMap,
  createTxCommandPort,
  startJobSliceWorkerLoop,
  verifyModelHostRole,
} from "./model-host.js";
export type {
  InMemoryModelDatabaseOptions,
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
  ModelDelegateMapOptions,
  ModelHostActor,
  ModelHostApplicationBuildInput,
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
} from "./model-host.js";

export {
  isReusePortSupportedPlatform,
  resolveClusterWorkerCount,
  startBunNativeCluster,
} from "./cluster.js";
export type {
  BunNativeClusterHandle,
  BunNativeClusterOptions,
  BunNativeClusterWorkerReadyMessage,
  BunNativeClusterWorkerStartupMessage,
} from "./cluster.js";

export { createAiGatewayHookHandler } from "./ai-gateway-hooks.js";
export type {
  AiGatewayHookHandlers,
  AiPostResponseHookInput,
  AiPreRequestDecision,
  AiPreRequestHookInput,
  AiShadowReportPayload,
  AiUsageEventPayload,
} from "./ai-gateway-hooks.js";
