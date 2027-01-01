// Compatibility aggregate. New business modules use @supacloud/app/core;
// frontend applications use their framework and @supacloud/js.
export { SCOPES, DEFAULT_SCOPE, SCOPE_LIFETIME_RANK, isScopeViolation } from "./scope";
export type { Scope } from "./scope";
export {
  AspectExecutionError,
  defineBoundaryAdvice,
  defineControllerFabric,
  defineInjectableAspect,
  defineInjectableAspectFactory,
  defineModuleFabric,
  defineOperationAspect,
  defineStaticAspect,
  defineStaticAspectFactory,
  defineTransitiveModuleFabric,
  getInjectableAspectMeta,
  getStaticAspectMeta,
  INJECTABLE_ASPECT_META,
  isStaticAspectFactory,
  STATIC_ASPECT_FACTORY_META,
  STATIC_ASPECT_META,
} from "./aspect";
export type {
  AnyAspect,
  BoundaryAdviceOptions,
  CodeMetricsThresholdsSpec,
  ControllerFabricSpec,
  ControllerFabricVerifyRule,
  ControllerFabricWeaveRule,
  InferAspectDepValue,
  InferAspectDepsTuple,
  InjectableAspect,
  InjectableAspectFactory,
  InjectableAspectOptions,
  InjectableAspectRuntimeMeta,
  InlineContractFieldRule,
  ModuleFabricAspectRefSpec,
  ModuleFabricImplementContractRule,
  ModuleFabricImporterRule,
  ModuleFabricNamingConventionRule,
  ModuleFabricNamingConventions,
  ModuleFabricScope,
  ModuleFabricSpec,
  ModuleFabricVerifyCommandGovernanceRule,
  ModuleFabricVerifyCacheGovernanceRule,
  ModuleFabricVerifyOperationAspectsRule,
  ModuleFabricVerifyQueueGovernanceRule,
  ModuleFabricVerifyRebacGovernanceRule,
  ModuleFabricVerifyRule,
  ModuleFabricWeaveRule,
  OperationAspectContext,
  OperationAspectContract,
  ReadonlyAspectData,
  StaticAspectEffectKind,
  StaticAspectEligibilityMeta,
  StaticAspectFactory,
  StaticAspectHttpMethod,
  StaticAspectInternalMeta,
  StaticAspectJsonPrimitive,
  StaticAspectJsonValue,
  StaticAspectMeta,
  StaticAspectOptionsStrategy,
  StaticAspectOrderMeta,
  StaticAspectPrerequisiteSpec,
  StaticAspectSemanticRole,
  StaticAspectStatefulMeta,
  StaticAspectTargetContractMeta,
  StaticAspectTargetMeta,
} from "./aspect";
export {
  RoutePermissionDeniedError,
  createRoutePermissionAspect,
  createRoutePermissionResolver,
  permissionGrantSatisfies,
  readRoutePermissionMetadata,
} from "./route_permission";
export type {
  RoutePermissionAspectOptions,
  RoutePermissionBindingLike,
  RoutePermissionMetadata,
  RoutePermissionResolution,
} from "./route_permission";
export type {
  Aspect,
  AspectContext,
  AspectKind,
  AspectNext,
  CommandAspect,
  JobAspect,
  RouteAspect,
} from "./aspect";
export type {
  CommandRuntimeAdapter,
  CommandRuntimeAudit,
  CommandRuntimeAuthorizer,
  CommandRuntimeCapabilities,
  CommandRuntimeCapabilitiesFor,
  CommandRuntimeDescriptor,
  CommandRuntimeGovernance,
  CommandRuntimeInput,
  CommandRuntimeInvocation,
  CommandRuntimeMiddleware,
  CommandRuntimeMode,
} from "./command_runtime";
export { defineCommandCapabilities } from "./command_runtime";
export { InjectionToken } from "./token";
export type { InjectionTokenOptions } from "./token";
export {
  flattenProviders,
  isEnvironmentProviders,
  isClassProvider,
  isExistingProvider,
  isFactoryProvider,
  isValueProvider,
  makeEnvironmentProviders,
  provideAppInitializer,
  provideConfig,
  provideEnvironmentInitializer,
  provideLifecycle,
  provideToken,
} from "./provider";
export type {
  ClassProvider,
  EnvironmentProviders,
  ExistingProvider,
  FactoryProvider,
  Provider,
  ProviderDep,
  ProviderDependency,
  Token,
  Type,
  ValueProvider,
} from "./provider";
export { ConfigValidationError, decodeConfig } from "./config";
export type { ConfigIssue } from "./config";
export {
  Body,
  CanDeactivate,
  Cookie,
  Command,
  Controller,
  Data,
  Delete,
  Get,
  Head,
  Headers,
  Host,
  Inject,
  Injectable,
  Internal,
  InfraResource,
  Job,
  Module,
  Ndjson,
  Optional,
  Options,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Resolve,
  Schedule,
  Self,
  SkipSelf,
  Sse,
  Title,
  UseGuards,
  executeResolvers,
  getCommandMeta,
  getJobMeta,
  getScheduleMeta,
  getControllerMeta,
  getGuards,
  getHostParams,
  getInjectParams,
  getOptionalParams,
  getRouteParams,
  getSelfParams,
  getSkipSelfParams,
  getInjectableMeta,
  getInternalMeta,
  getInfraResourceMeta,
  getModuleMeta,
  getQueryMeta,
  getRoutes,
  COMMAND_METADATA,
  JOB_METADATA,
  SCHEDULE_METADATA,
  CONTROLLER_METADATA,
  GUARDS_METADATA,
  CAN_DEACTIVATE_METADATA,
  HOST_PARAMS_METADATA,
  INJECTABLE_METADATA,
  INTERNAL_METADATA,
  INJECT_PARAMS_METADATA,
  RESOLVE_METADATA,
  OPTIONAL_PARAMS_METADATA,
  ROUTE_PARAMS_METADATA,
  SELF_PARAMS_METADATA,
  SKIP_SELF_PARAMS_METADATA,
  MODULE_METADATA,
  INFRA_RESOURCE_METADATA,
  QUERY_METADATA,
  ROUTES_METADATA,
  DEFAULT_EFFECT_ROUTE_POLICY,
} from "./decorators";
export type {
  AspectSkipDeclaration,
  CanActivateFn,
  CanDeactivateFn,
  CanMatchFn,
  GuardResult,
  CommandMeta,
  CommandOptions,
  JobHandler,
  JobIdempotency,
  JobInput,
  JobMode,
  JobMeta,
  JobOptions,
  JobOutput,
  JobScheduleOptions,
  ScheduleOverlapPolicy,
  ControllerMeta,
  ControllerOptions,
  DiagnosticSuppressionDeclaration,
  EffectErrorMapping,
  EffectRetryPolicy,
  EffectRouteOptions,
  HttpMethod,
  InjectableMeta,
  InjectableOptions,
  ArchitectureReferenceKind,
  InternalBoundaryRole,
  InternalMeta,
  InternalOptions,
  InfraResourceKind,
  InfraResourceMeta,
  InfraResourceOperation,
  InfraResourceOptions,
  InfraResourceUse,
  ModuleMeta,
  ModuleOptions,
  ParamOptions,
  QueryMeta,
  QueryOptions,
  ResolveFn,
  RouteAuth,
  RouteDefinition,
  RouteOptions,
  RouteParamBinding,
} from "./decorators";
export {
  defineRouteHandler,
  defineRouteContract,
  defineTypedRoute,
  sseEvent,
} from "./route_contract";
export type {
  DiscriminatedSseOutput,
  RouteHandlerBinding,
  RouteContractSchemas,
  RouteHandler,
  RouteHandlerInput,
  RouteHandlerOutput,
  RouteResponseMap,
  ResponseMapSelector,
  SseEventPacket,
  SseSchemaMap,
} from "./route_contract";
export { defineFeatureSlice, defineFeatureSpec, defineModule } from "./module";
export type {
  FeatureEvent,
  FeatureDatabaseSourceOptions,
  FeatureSliceOptions,
  FeaturePersistenceOptions,
  FeatureSpecOptions,
  FeatureState,
  FeatureTransitionOptions,
} from "./module";
export { requireFeatureRequestContext } from "./feature_context";
export type {
  FeatureJobPort, FeatureOperationLookupInput, FeatureOperationPort, FeatureOperationResult, FeatureRequestContext,
} from "./feature_context";
export {
  FeatureAdapterError, FeatureContextError, FeatureEntityError, FeatureJobOperationError, FeatureOperationError,
  FeaturePermissionError, FeatureTransitionError, FeatureVersionError, requireFeatureJobContext, requireFeatureOperationResult,
  requireFeaturePermission,
  requireFeatureTransitionResult,
} from "./feature_context";
export {
  STANDARD_GOVERNANCE_ERRORS,
  withStandardErrors,
  mapGovernanceError,
  omitUndefined,
} from "./governance_errors";
export type {
  GovernanceErrorMapping,
  StandardGovernanceErrorTag,
  StandardGovernanceError,
  ModelCommandPrincipal,
  ModelCommandContext,
} from "./governance_errors";
export {
  APP_INITIALIZER,
  APP_LIFECYCLE,
  DB_CLIENT,
  DESTROY_REF,
  ENVIRONMENT_INITIALIZER,
  JOB_CONTEXT,
  REQUEST_CONTEXT,
  createDestroyRef,
} from "./context";
export type { DestroyRef, LifecycleHooks, OnDestroy, OnInit } from "./context";
export { forwardRef, isForwardRef, resolveForwardRef } from "./forward_ref";
export type { ForwardRefFn } from "./forward_ref";
export { matchRoute } from "./route_match";
export type { RouteMatchResult } from "./route_match";
export {
  createBearerAuthInterceptor,
  createHeaderInterceptor,
  createRetryInterceptor,
  createTimeoutInterceptor,
  withInterceptors,
} from "./interceptor";
export type { HttpInterceptorFn, HttpRequestPayload } from "./interceptor";
export { HttpReplayError } from "./http_replay";
export type { HttpReplayPolicy } from "@supacloud/contracts/client";
export {
  computed,
  effect,
  linkedSignal,
  signal,
  untracked,
} from "./signal";
export type { EffectOptions, LinkedSignalOptions, Signal, WritableSignal } from "./signal";
export { resource } from "./resource";
export type {
  ResourceLoaderParams,
  ResourceOptions,
  ResourceRef,
  ResourceStatus,
} from "./resource";
export {
  createApplicationEventStream,
  EventStreamClosedError,
  EventStreamOverflowError,
} from "./event_stream";
export type {
  ApplicationEventStream,
  ApplicationEventStreamOptions,
  EventOverflowStrategy,
  EventSubscription,
  EventSubscriptionOptions,
} from "./event_stream";
export {
  RedirectCommand,
  executeRoutePipeline,
  isRedirectCommand,
} from "./route_pipeline";
export type {
  NavigationExtras,
  RoutePipelineContext,
  RoutePipelineDefinition,
  RoutePipelineOptions,
  RoutePipelineResult,
  RouterEvent,
  RouterEventType,
} from "./route_pipeline";
export {
  APP_BASE_HREF,
  ROUTER_CONFIGURATION,
  ROUTE_CONFIG,
  provideRouter,
  withComponentInputBinding,
  withRouterConfig,
  withTitleStrategy,
} from "./route_provider";
export type { RouterConfigOptions, RouterFeature } from "./route_provider";
export {
  DefaultTitleStrategy,
  TITLE_STRATEGY,
  TitleStrategy,
} from "./title_strategy";
export {
  joinWithSlash,
  normalizePath,
  stripTrailingSlash,
} from "./location";
export {
  TransferState,
  TRANSFER_STATE,
  makeStateKey,
} from "./transfer_state";
export type { StateKey } from "./transfer_state";
export {
  DOCUMENT,
  PLATFORM_BROWSER_ID,
  PLATFORM_EDGE_ID,
  PLATFORM_ID,
  PLATFORM_SERVER_ID,
  detectPlatform,
  isPlatformBrowser,
  isPlatformEdge,
  isPlatformServer,
} from "./platform";
export type { PlatformId } from "./platform";
export { HttpParams } from "./http_params";
export type { HttpParamsOptions } from "./http_params";
export { HttpHeaders } from "./http_headers";
export { HttpContext, HttpContextToken } from "./http_context";
export {
  DefaultUrlSerializer,
  UrlSegmentGroup,
  UrlSerializer,
  UrlTree,
} from "./url_tree";
export type { UrlSegment } from "./url_tree";
export {
  AbstractControl,
  FormArray,
  FormControl,
  FormGroup,
  Validators,
} from "./forms";
export type {
  AbstractControlOptions,
  AsyncValidatorFn,
  FormControlStatus,
  ValidationErrors,
  ValidatorFn,
} from "./forms";
export {
  booleanAttribute,
  numberAttribute,
} from "./input_transform";
export {
  DatePipe,
  JsonPipe,
  LowerCasePipe,
  Pipe,
  TrimPipe,
  UpperCasePipe,
  getPipeMetadata,
} from "./pipe";
export type {
  PipeMetadata,
  PipeTransform,
} from "./pipe";
export { HttpContractError, decodeHttpContract } from "./http_contract";
export type { ContractDecoder, HttpContract } from "./http_contract";
export { createContractCommandClient } from "./contract_client";
export type { CommandContract, CommandOutcome } from "./contract_client";
export {
  AuthzAuthenticationRequiredError,
  AuthzDeniedError,
  AuthzInputInvalidError,
  AuthzResourceNotFoundError,
  AuthzUnavailableError,
  REQUIRE_PERMISSION_METADATA,
  RESOURCE_AUTHZ_BATCH_PORT,
  RESOURCE_AUTHZ_EXPLAIN_PORT,
  RESOURCE_AUTHZ_SUBJECTS_PORT,
  RequirePermission,
  createBatchResourcePermissionChecker,
  createCommandAuthzAuthorizer,
  createRebacGuardAspect,
  createResourcePermissionGuard,
  createSqlBatchAuthzPort,
  createSqlExplainAuthzPort,
  createSqlResourceSubjectsPort,
  extractRebacDomainIdFromAspectInput,
  formatAuthzDenyRemediation,
  getRequiredPermissionMeta,
  normalizeAuthzBatchCheck,
  normalizeAuthzExplanation,
  normalizeAuthzResourceSubjects,
  rebacGuardAspect,
} from "./resource_authz";
export type {
  AuthzAccessExplanation,
  AuthzBatchCheckOutcome,
  AuthzBatchCheckPort,
  AuthzBatchCheckRequest,
  AuthzDeniedResponsePayload,
  AuthzDenyReason,
  AuthzExplainPort,
  AuthzExplainPrincipalHint,
  AuthzExplainRequest,
  AuthzFormatOptions,
  AuthzGuardOutcome,
  AuthzInheritedResourceRef,
  AuthzListResourceSubjectsRequest,
  AuthzLocale,
  AuthzPrincipalKind,
  AuthzResourceDenyEntry,
  AuthzResourceSubjectEntry,
  AuthzResourceSubjectsPort,
  AuthzResourceSubjectsSnapshot,
  CheckResourcePermissionInput,
  CommandAuthzAuthorizerOptions,
  RebacGuardAspectConfig,
  RequirePermissionMeta,
  RequirePermissionOptions,
  ResourcePermissionGuardOptions,
  SqlAuthzQueryExecutor,
  SqlBatchAuthzPortOptions,
  SqlExplainAuthzPortOptions,
  SqlResourceSubjectsPortOptions,
} from "./resource_authz";
export {
  CACHE_LOCK_MANAGER,
  CACHE_LOCK_MANAGER_PORT,
  CACHING_PROFILES,
  CACHING_PROFILES_PORT,
  DEFAULT_MAX_CACHE_KEY_LENGTH,
  IMMUTABLE_TYPE_METADATA,
  Immutable,
  METRICS_COLLECTOR,
  METRICS_COLLECTOR_PORT,
  RATE_LIMIT_STORE,
  RATE_LIMIT_STORE_PORT,
  READ_CACHE_STORE,
  READ_CACHE_STORE_PORT,
  applyCacheSchemaVersion,
  cacheInvalidationAspect,
  compressLongCacheKey,
  createCachingProfileRegistry,
  createInMemoryCacheLockManager,
  createRequestMemoizeAspect,
  createRequestScopedMemoizer,
  deepFreezeCacheSnapshot,
  extractCacheScopeIdentity,
  isCancellationError,
  isImmutableType,
  profileReadCacheAspect,
  rateLimitAspect,
  readCacheAspect,
  requestMemoizeAspect,
} from "./aspects";
export type {
  CacheInvalidationStaticAspectConfig,
  CacheLockHandle,
  CacheLockManager,
  CacheLockTimeoutStrategy,
  CachingProfileRegistry,
  CachingProfileSpec,
  ContractWhenConditionSpec,
  ImmutableValue,
  InMemoryReadCacheStoreOptions,
  ModuleFabricSyntaxPatternRule,
  RateLimitStaticAspectConfig,
  ReadCacheErrorHandler,
  ReadCacheErrorOperation,
  ReadCacheStaticAspectConfig,
  ReadCacheStoreErrorStrategy,
  ReadCacheVaryBy,
  RequestMemoizeAspectOptions,
  RequestMemoizeStaticAspectConfig,
} from "./aspects";
