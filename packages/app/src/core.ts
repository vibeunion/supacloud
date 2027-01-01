/**
 * Default business-module authoring surface. UI, reactive state, HTTP clients
 * and runtime bootstrapping remain explicit integrations, not core exports.
 * Metadata and tokens in this entry do not import `@angular/core`.
 */
export {
  Body, Command, Controller, Cookie, Delete, Get, Head, Headers, Inject,
  Injectable, Internal, InfraResource, Job, Module, Ndjson, Optional, Options, Param, Patch,
  Post, Put, Query, Schedule, Sse, UseGuards, getInternalMeta, INTERNAL_METADATA,
} from "./decorators";
export type {
  ArchitectureReferenceKind, AspectSkipDeclaration,
  CanActivateFn, CommandOptions, ControllerOptions, DiagnosticSuppressionDeclaration, InfraResourceOptions,
  EffectErrorMapping, EffectRetryPolicy, EffectRouteOptions, InternalBoundaryRole, InternalMeta, InternalOptions, JobOptions, JobScheduleOptions, ModuleOptions, RouteAuth, RouteOptions, ScheduleOverlapPolicy,
} from "./decorators";
export { InjectionToken } from "./token";
export type { InjectionTokenOptions } from "./token";
export {
  provideToken, provideConfig, makeEnvironmentProviders,
} from "./provider";
export type { Provider, ProviderDep, Token, Type } from "./provider";
export { defineModule, defineFeatureSlice, defineFeatureSpec } from "./module";
export type {
  FeatureDatabaseSourceOptions,
  FeaturePersistenceOptions,
  FeatureSliceOptions,
  FeatureSpecOptions,
  FeatureState,
  FeatureEvent,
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
export { JOB_CONTEXT, REQUEST_CONTEXT } from "./context";
export { defineRouteHandler, defineRouteContract, defineTypedRoute, sseEvent } from "./route_contract";
export type {
  DiscriminatedSseOutput, RouteContractSchemas, RouteHandlerInput, RouteHandlerOutput, RouteResponseMap, SseEventPacket, SseSchemaMap,
} from "./route_contract";
export type { Scope } from "./scope";
export type {
  AnyAspect,
  Aspect,
  AspectContext,
  AspectKind,
  AspectNext,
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
  createResourcePermissionGuard,
  createSqlBatchAuthzPort,
  createSqlExplainAuthzPort,
  createSqlResourceSubjectsPort,
  formatAuthzDenyRemediation,
  getRequiredPermissionMeta,
  normalizeAuthzBatchCheck,
  normalizeAuthzExplanation,
  normalizeAuthzResourceSubjects,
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
  RequirePermissionMeta,
  RequirePermissionOptions,
  ResourcePermissionGuardOptions,
  SqlAuthzQueryExecutor,
  SqlBatchAuthzPortOptions,
  SqlExplainAuthzPortOptions,
  SqlResourceSubjectsPortOptions,
} from "./resource_authz";
export {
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
  createRequestMemoizeAspect,
  createRequestScopedMemoizer,
  deepFreezeCacheSnapshot,
  extractCacheScopeIdentity,
  isCancellationError,
  isImmutableType,
  rateLimitAspect,
  readCacheAspect,
  requestMemoizeAspect,
} from "./aspects";
export type {
  CacheInvalidationStaticAspectConfig,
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
