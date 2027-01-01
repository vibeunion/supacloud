export { analyzeProject } from "./analyze";
export { createDeliveryPlan, planDeliveryProject, formatDeliveryPlan } from "./delivery-plan";
export { buildDeliveryProject } from "./delivery-build";
export { renderDeliveryFunctionEntry } from "./delivery-function";
export {
  bundleEdgeFunctionArtifact,
  createEdgeRuntimePlugins,
  sanitizeAndVerifyEdgeBundle,
  verifyZeroEvalEdgeBundle,
} from "./edge-bundle";
export type {
  EdgeBundleArtifact,
  EdgeBundleOptions,
  EdgeFileTypeMode,
} from "./edge-bundle";
export { readDeliveryMigrationArchive } from "./delivery-migration-archive";
export type { DeliveryMigrationArchive } from "./delivery-migration-archive";
export { DeliveryBuildManifestSchema, DeliveryBuildResultSchema, parseDeliveryBuildManifest, parseDeliveryBuildResult } from "./delivery-build-schema";
export type { DeliveryBuildManifest, DeliveryBuildResult, DeliveryObject } from "./delivery-build-schema";
export {
  DeliveryOptionsSchema, DeliveryPlanSchema, DeliveryPlanResultSchema, DeliveryTargetSchema,
  DeliveryConfigurationError, parseDeliveryOptions, parseDeliveryPlanResult,
} from "./delivery-schema";
export type { DeliveryOptions, DeliveryPlan, DeliveryPlanResult, DeliveryTarget, DeliveryDiagnostic } from "./delivery-schema";
export { generateFeatureSource, validateFeatureSpec } from "./feature";
export { applyDiagnosticFix } from "./fixes";
export { createExecutionContextPack, readExecutionMetadata, EXECUTION_CONTEXT_LIMITS, ExecutionContextError } from "./execution-context";
export type { ExecutionContextPack, ExecutionTimelineStage, ExecutionTimelineAttempt, ExecutionTimelineEntry } from "./execution-context";
export { readApplicationDevelopmentContext, DeliveryContextError } from "./delivery-context";
export type { DeliveredApplicationDevelopmentContext, DeliveryExecutionContextPack } from "./delivery-context";
export {
  createApplicationDevelopmentContext,
  parseApplicationDevelopmentContext,
  formatApplicationDevelopmentContext,
  APPLICATION_DEVELOPMENT_LIMITS,
  APPLICATION_DEVELOPMENT_ARCHIVE_MAX_BYTES,
  APPLICATION_DEVELOPMENT_SCHEMA,
  ApplicationDevelopmentError,
} from "./application-development";
export type {
  ApplicationDevelopmentContext,
  ApplicationDevelopmentOptions,
  ApplicationDevelopmentModule,
  ApplicationDevelopmentRoute,
  ApplicationDevelopmentCommand,
  ApplicationDevelopmentJob,
  ApplicationDevelopmentResource,
  ApplicationDevelopmentResourceUse,
  ApplicationDevelopmentResourceUseEntry,
  ApplicationDevelopmentDiagnostic,
  DevelopmentSchemaKind,
} from "./application-development";
export {
  parseEnvironmentBindings,
  resolveEnvironmentBindings,
  resolveRuntimeBindings,
  formatEnvironmentBindings,
  formatRuntimeBindings,
  EnvironmentBindingError,
  ENVIRONMENT_BINDINGS_SCHEMA,
  ENVIRONMENT_BINDINGS_PROJECTION_SCHEMA,
  ENVIRONMENT_BINDING_REFERENCE_PATTERN,
  ENVIRONMENT_BINDINGS_LIMITS,
  RUNTIME_BINDINGS_SCHEMA,
} from "./environment-bindings";
export type {
  EnvironmentBindingsDocument,
  EnvironmentBindingsProjection,
  EnvironmentBindingsResult,
  EnvironmentBindingEntry,
  EnvironmentBindingDiagnostic,
  EnvironmentBindingDiagnosticCode,
  EnvironmentBindingErrorCode,
  RuntimeBindingProfile,
  RuntimeBindingMode,
  RuntimeBindingEntry,
  RuntimeBindingsProjection,
  RuntimeBindingsResult,
} from "./environment-bindings";
export {
  createReleaseEvidence,
  formatReleaseEvidence,
  RELEASE_EVIDENCE_SCHEMA,
  ReleaseEvidenceError,
} from "./release-evidence";
export type { ReleaseEvidence, ReleaseEvidenceErrorCode } from "./release-evidence";
export type { AppliedDiagnosticFix, ApplyDiagnosticFixOptions } from "./fixes";
export { createDiagnosticRepairPlan } from "./repair-plan";
export type { DiagnosticRepair } from "./repair-plan";
export { createInferencePlan, formatInferencePlan } from "./inference";
export type { InferenceItem, InferenceOptions, InferencePlan, InferenceReadiness } from "./inference";
export { checkProject, compileProject } from "./compile";
export { watchProject } from "./watch";
export {
  migrateProject,
  SUPACLOUD_MIGRATIONS,
  migrateRouteResponse,
  migrateDeprecatedCompilerConfig,
  migrateElysiaHostTarget,
} from "./migrations";
export { assessMigration, formatMigrationAssessment } from "./migration-assess";
export type {
  MigrationAssessmentFinding,
  MigrationAssessmentOptions,
  MigrationAssessmentResult,
  MigrationAssessmentStatus,
  MigrationRenderMode,
} from "./migration-assess";
export {
  createContextPack,
  createExecutionPlans,
  assessGovernanceUpgrade,
  doctorProject,
  explainGraph,
  formatAotTrustReportText,
  formatAspectInspectionText,
  formatDoctorCheck,
  formatGovernancePrSummaryMarkdown,
  formatGraph,
  inspectAotTrustReport,
  inspectApplicationAspects,
  exportGraphDot,
  exportGraphMermaid,
} from "./inspect";
export type {
  AotTrustInspectionReport,
  AotTrustRouteInspection,
  AotTrustSelectorInspection,
  AspectInspectionReport,
  AspectOperationInspection,
  DoctorProjectOptions,
  GovernanceUpgradeAssessment,
} from "./inspect";
export { computeContractStageSignature, createSemanticSnapshot, createProjectSemanticSnapshot, diffSemanticSnapshots, diagnoseSemanticConflicts, createSemanticLens, parseSemanticSnapshot } from "./semantic";
export type {
  SemanticChange, SemanticConflict, SemanticDeliveryInput, SemanticDiff, SemanticLens, SemanticLensOptions,
  SemanticNode, SemanticNodeKind,
  SemanticSnapshot, SemanticSnapshotOptions,
} from "./semantic";
export {
  COMPILER_CODEGEN_TEMPLATE_EPOCH,
  ModuleDependencyGraph,
  computeCompilerEnvDigest,
  createDependencyGraphCache,
  createIncrementalCompiler,
  ensureCompilerEnvCache,
} from "./incremental";
export type { CompilerEnvDescriptor } from "./incremental";
export { createIncrementalProgramSession } from "./program";
export type { IncrementalProgramSession, ProgramUpdate } from "./program";
export { compileTraits } from "./traits";
export { TraitCompiler } from "./traits";
export type { TraitCompilation, TraitHandler, TraitKind, TraitRecord } from "./traits";
export { generateApplication, renderApplication, renderClient, renderOpenApi } from "./generate";
export type { GenerateOptions, RenderedArtifacts } from "./generate";
export { validateExecutionManifest } from "./execution-manifest";
export { buildContractManifest } from "./contract-manifest";
export type { ContractManifest } from "./contract-manifest";
export {
  diffOpenApiDocuments,
  exportGeneratedOpenApiJson,
  formatOpenApiDiff,
  loadGeneratedOpenApiDocument,
  parseOpenApiDocument,
  readOpenApiJson,
  serializeOpenApiJson,
  writeOpenApiJson,
  OpenApiDocumentError,
} from "./openapi-tools";
export type {
  OpenApiDiffChange,
  OpenApiDiffResult,
  OpenApiDocument,
  OpenApiExportOptions,
  OpenApiJsonWriteResult,
  OpenApiObject,
} from "./openapi-tools";
export type {
  AspectBindingBoundary,
  AspectBindingProvenance,
  ContextGovernanceSkippedAspect,
  ContextGovernanceSummary,
  ContextPack,
  ContextPackGovernanceOptions,
  DoctorCheck,
  DoctorLayer,
  DoctorResult,
  ExecutionPlan,
} from "./inspect";
export type {
  MigrateFileResult,
  MigrateProjectOptions,
  MigrateProjectResult,
  SourceMigrationIssue,
  SourceMigrationResult,
  SupaCloudMigration,
} from "./migrations";
export { validateGraph, COMPILER_DIAGNOSTIC_CODES } from "./validate";
export {
  DEPRECATION_REGISTRY,
  collectDeprecationDiagnostics,
  compareSemver,
  currentCompilerVersion,
  evaluateDeprecationLifecycle,
  findOverdueDeprecations,
  getDeprecationEntry,
} from "./deprecations";
export type {
  CollectDeprecationOptions,
  DeprecationEntry,
  DeprecationEvaluation,
  DeprecationEvaluationOptions,
  DeprecationLifecycleStage,
} from "./deprecations";
export { renderPermissionsManifest } from "./generate";
export { normalizePermissionSyntax } from "./permission-syntax";
export { scanGeneratedArtifacts, scanProductionSource, TYPE_SAFETY_DIAGNOSTIC_CODES } from "./type-safety";
export type { TypeSafetyScanOptions } from "./type-safety";
export { scanQuerySql, SQL_SAFETY_DIAGNOSTIC_CODES } from "./sql-safety";
export {
  AOT_GOVERNANCE_PROFILES,
  DEFAULT_SUPACLOUD_CONFIG,
  GOVERNANCE_PROFILES,
  compileOptionsFromConfig,
  defineSupacloudConfig,
  loadSupacloudConfig,
  lowerControllerFabricsFromGraph,
  lowerFabricsConfig,
  lowerModuleFabricsFromGraph,
  mergeLoweredFabricsIntoOptions,
  resolveAotGovernanceProfile,
  resolveEffectiveAotGovernanceProfile,
  resolveGovernanceProfile,
  resolveSupacloudConfig,
} from "./config";
export type { AotGovernanceProfileDefaults, GovernanceProfileDefaults, SupaCloudConfig } from "./config";
export { camelName } from "./util";
export {
  ANGULAR_ENTERPRISE_RULES,
  CLEAN_ARCHITECTURE_RULES,
  MODULAR_MONOLITH_RULES,
  MODULE_BOUNDARY_PROFILES,
  getModuleBoundaryPreset,
  getModuleBoundaryProfile,
  resolveModuleBoundaries,
} from "./profiles";
export type {
  AotGovernanceProfile,
  PublishAotSetting,
  ApplicationGraph,
  AspectDeclaredBy,
  AspectEligibilityConfig,
  AspectOptionsStrategy,
  AspectOrderConfig,
  AspectPolicyConfig,
  AspectPolicyMatchConfig,
  AspectPolicyTarget,
  AspectRefNode,
  AspectRuleConfig,
  AspectRulesMap,
  AspectSkipNode,
  CodeMetricsThresholdsConfig,
  ControllerFabricNode,
  ControllerFabricVerifyNode,
  ControllerFabricWeaveNode,
  DiagnosticSuppressionNode,
  FabricConfig,
  FabricVerifyConfig,
  FabricWeaveConfig,
  ModuleFabricImporterNode,
  ModuleFabricNode,
  ModuleFabricScope,
  ModuleFabricVerifyNode,
  ModuleFabricWeaveNode,
  NamingConventionsConfig,
  RebacOperationContractNode,
  CachedModuleEntry,
  CheckProjectResult,
  CommandExecutionCapabilities,
  CommandNode,
  CompileOptions,
  CompilerIncrementalStage,
  CompilerStageCache,
  DatabaseGovernanceOptions,
  DefaultAspectsConfig,
  CompileResult,
  CompileStats,
  CompiledExecutionManifest,
  ExecutionPlanCommand,
  ExecutionPlanJob,
  ExecutionPlanModule,
  ExecutionPlanProvider,
  ExecutionPlanProviderEdge,
  ExecutionPlanRoute,
  ControllerNode,
  DependencyGraphCache,
  DependencyOptions,
  DependencyGraphIndex,
  Diagnostic,
  DiagnosticEvidence,
  DiagnosticFix,
  EffectCompilerOptions,
  EffectErrorMappingNode,
  EffectRetryPolicy,
  EffectRouteNode,
  GovernanceProfileName,
  ModuleBoundaryPresetName,
  ModuleBoundaryProfile,
  ModuleBoundaryRule,
  ModuleNode,
  JobNode,
  ProviderKind,
  ProviderNode,
  QueryNode,
  RouteNode,
  Scope,
  AspectEffectKind,
  AspectSemanticRole,
  AspectTargetContractConfig,
  SliceHygieneOptions,
  StaticAspectJsonPrimitive,
  StaticAspectJsonValue,
  StaticAspectRefSpec,
  TokenKind,
  TypeSafetyOptions,
  ValidateOptions,
  WatchEvent,
  WatchHandle,
  WatchOptions,
  WebMcpOptions,
  FeatureSpecNode,
  FeatureTransitionNode,
  FeatureDatabaseSourceNode,
  FeaturePersistenceNode,
  GraphqlOptions,
  GraphqlContractSummary,
  OpenApiOptions,
  OpenApiSecurityScheme,
  OpenApiServer,
  ProvenanceFieldDescriptor,
  ProvenanceNestedProperty,
  ProvenanceScalarDomain,
  RouteReturnProvenanceNode,
} from "./types";
export { inspectRouteContracts, validateRouteContracts } from "./route-contracts";
export { validateEffectPolicies, validateJobPolicies } from "./effect-governance";
export { pullGraphqlSchema } from "./graphql-schema";
export type { PullGraphqlSchemaOptions } from "./graphql-schema";
export {
  checkGraphqlCompatibility,
  createRoleSnapshotReport,
  diffGraphqlSchemas,
  graphqlFeatureMatrix,
  introspectionQuery,
  readGraphqlSchema,
  schemaFromSource,
} from "./graphql-governance";
export type {
  GraphqlCompatibilityReport,
  GraphqlFeatureMatrix,
  GraphqlGovernanceDiagnostic,
  GraphqlGovernancePolicy,
  GraphqlOperationReport,
  GraphqlRoleSnapshot,
  GraphqlRoleSnapshotReport,
  GraphqlSchemaChange,
  GraphqlSchemaDiff,
} from "./graphql-governance";
export { generateDatabaseContracts, parseDatabaseContractsOptions, runDatabaseContractsFile, type DatabaseContractsOptions } from "./database-contracts";
export {
  CLUSTER_LOGIN_ROLES,
  DATA_CATALOG_GAPS,
  DATA_CATALOG_VERSION,
  DATA_PLANE_ROLES,
  DataCatalogError,
  GRAPHQL_SURFACE_POLICY,
  PUBLIC_GRAPHQL_CONTRACT,
  REST_EXECUTION_SURFACES,
  compileDataCatalog,
  parseDataCatalogConfig,
  parseDataCatalogDocument,
  renderDataCatalog,
} from "./data-catalog";
export type { CatalogNativeDbType, CompileDataCatalogInput, DataCatalogConfig, DataCatalogDocument, DataCatalogGap, RestExecutionSurface } from "./data-catalog";
export {
  emitCatalogGrants,
  generateEnvModule,
  generateFeatureManifestFromGraph,
  generateGraphqlSdlFromCatalog,
  generateModelSchemasFromCatalog,
  generateRestTypesFromCatalog,
  generateSlicesRegistryFromGraph,
  generateSqlRowMappersFromCatalog,
  generateTypedCommandTxFromCatalog,
  verifyGeneratedModelMatchesZModel,
} from "./data-catalog-generators";
export type {
  EmitCatalogGrantsOptions,
  GenerateGraphqlSdlOptions,
  ModelEquivalenceEnumMismatch,
  ModelEquivalenceFieldMismatch,
  ModelEquivalenceReport,
} from "./data-catalog-generators";
export { parseDatabaseContractManifest } from "./database-contract-manifest";
export type { DatabaseContractManifest } from "./database-contract-manifest";
export {
  SPLINTER_DIAGNOSTIC_CODES,
  evaluateLinqAccessPlanIndexes,
  extractPredicateColumnsFromRlsExpr,
  findUnwrappedRlsAuthCalls,
  lintLinqQueryIndexes,
  lintRlsIndexes,
  lintSplinterRules,
} from "./rls-index-lint";
export type {
  EvaluateLinqAccessPlanIndexesInput,
  LinqSourceFileInput,
  LintLinqQueryIndexesInput,
  LintRlsIndexesInput,
  PrecompiledLinqAccessPlanInput,
  RlsIndexLintCatalogModelLike,
  RlsIndexLintForeignKeyInput,
  RlsIndexLintIndexInput,
  RlsIndexLintPolicyInput,
  RlsPolicySqlCommand,
} from "./rls-index-lint";
export type {
  RustLinqOrderByColumnDto,
  RustLinqTableAccessPathDto,
} from "./rust-ast-engine";
export { renderAsyncApi, diffAsyncApiDocuments, formatAsyncApiDiff } from "./asyncapi";
export type {
  AsyncApiChannel,
  AsyncApiDiffChange,
  AsyncApiDiffResult,
  AsyncApiDocument,
  AsyncApiMessage,
  AsyncApiMessageAotMetadata,
  AsyncApiOperation,
  AsyncApiOptions,
} from "./asyncapi";
export { generateMultiLangClient } from "./multi-lang-client";
export type {
  GeneratedMultiLangClient,
  GenerateMultiLangClientOptions,
  MultiLangTarget,
} from "./multi-lang-client";
export {
  SupaCloudLanguageServer,
  encodeLspFrame,
  renderExpandedStaticPipeline,
  startStdioLanguageServer,
} from "./lsp";
export type {
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  LspAnalysisResult,
  SupaCloudLanguageServerOptions,
} from "./lsp";
export {
  lintAspectUsage,
  lintEffectErrorExhaustiveness,
  lintSqlAgainstCatalog,
} from "./deep-diagnostics";
export {
  diffDataCatalogSchema,
  diffProjectContracts,
  diffRlsPolicies,
  formatContractDiffReport,
} from "./contract-diff";
export type {
  ContractDiffChange,
  ContractDiffReport,
  ContractDiffSurface,
  DiffProjectContractsInput,
  RlsPolicySnapshot,
  SemVerBumpKind,
} from "./contract-diff";
export {
  DEFAULT_ANTI_SPAGHETTI_RULES,
  antiSpaghettiRulesForGovernance,
  lintArchitectureRules,
  lintEnvContract,
} from "./architecture-governance";
export type {
  ArchitectureRule,
  EnvSchemaConfig,
  EnvVarRule,
  NamingConventionTarget,
  SourceTextFile,
} from "./architecture-governance";
export { SLICE_HYGIENE_DIAGNOSTIC_CODES, lintSliceHygiene } from "./slice-hygiene";
export { CLIENT_QUERY_DIAGNOSTIC_CODES, lintClientDataQueries } from "./client-query-lint";
export type { LintClientDataQueriesInput } from "./client-query-lint";
export {
  checkAotCoverageRatchet,
  checkGovernanceRatchet,
  checkSchemaContractRatchet,
  detectSchemaContractWeakening,
  runGitGovernanceRatchet,
} from "./governance-ratchet";
export type {
  GovernanceRatchetInput,
  GovernanceRatchetResult,
  SchemaWeakeningFinding,
} from "./governance-ratchet";
export { buildTrustAxiomsManifest, renderTrustAxiomsManifest } from "./trust-axioms";
export type {
  AotFallbackAxiom,
  AutoPromotedFieldProofEntry,
  AutoPromotedRouteProof,
  BuildTrustAxiomsOptions,
  ExternalBoundaryAxiom,
  ManualTrustedRouteAxiom,
  OpaqueBoundaryAxiom,
  SkippedAspectAxiom,
  TrustAxiomsManifest,
} from "./trust-axioms";
export {
  REBAC_ASPECT_NAMES,
  resolveOperationRebacInspection,
  tryParseZModelRebacSpec,
  validateRebacOperationContracts,
  validateRebacZModelCatalog,
} from "./rebac-governance";
export type { OperationRebacInspection } from "./rebac-governance";
export {
  renderImagePresetsModule,
  renderStorageBucketsModule,
  validateInfraDeepGovernance,
  validateInfraOperationContracts,
} from "./infra-governance";
export type {
  CacheGovernanceOptions,
  ImagePresetFormat,
  ImagePresetResizeMode,
  ImagePresetSpec,
  ImagePresetWatermarkSpec,
  InfraOperationValidationOptions,
  QueueGovernanceOptions,
  StorageBucketContractSpec,
} from "./infra-governance";
export {
  BUILTIN_ASPECT_FACTORY_NAMES,
  BUILTIN_ASPECT_INTRINSIC_META,
  OPTIONAL_ARG_BUILTIN_ASPECT_FACTORIES,
  extractStaticAspectJsonLiteral,
  extractStaticAspectMetadataForSpec,
  extractStaticAspectMetadataFromDeclarationOrExpression,
  extractStaticAspectMetadataFromExpression,
  isStaticAspectBuilderCall,
  isStaticAspectFactoryBuilderCall,
} from "./aspect-metadata-ast";
export type { ExtractedStaticAspectMetadata } from "./aspect-metadata-ast";
export {
  classifyAspectPipelineExecutionMode,
  formatAspectTestSnapshot,
  runAspectTestScenario,
} from "./aspect-testing";
export type {
  AspectPipelineExecutionMode,
  AspectTestControllerFabricSummary,
  AspectTestModuleFabricSummary,
  AspectTestScenarioInput,
  AspectTestScenarioResult,
  AspectTestTargetReport,
  AspectTestWovenAspectReport,
} from "./aspect-testing";
export {
  matchAspectWildcardPattern,
  matchesAspectPolicy,
  resolveDefaultAspects,
} from "./default-aspects";
export {
  computeTypeScriptTokenDiff,
  formatAspectAdeReviewMarkdown,
  formatAspectDiffText,
  materializeProjectAspects,
  renderAspectDiffPreview,
  renderAspectPipelineMermaid,
  verifyAspectDivorceEquivalence,
} from "./aspect-diff";
export type {
  AspectDiffEntry,
  AspectDiffReport,
  AspectStructuralChange,
  AspectStructuralChangeKind,
  MaterializeAspectsOptions,
  MaterializeAspectsResult,
  MaterializedAspectFile,
  TokenDiffSummary,
} from "./aspect-diff";
export {
  searchProjectSyntaxPattern,
  searchSyntaxPatternInSource,
} from "./syntax-pattern-search";
export type {
  SearchProjectSyntaxPatternOptions,
  SyntaxPatternMatch,
} from "./syntax-pattern-search";
export {
  CONTRACT_CODEGEN_DIAGNOSTIC_CODES,
  compileContractValidator,
  renderContractsModule,
  validateContractsAgainstGraph,
} from "./contract-codegen";
export type {
  CompiledContractValidatorArtifact,
  ContractFieldPrimitiveKind,
  ContractFieldRuleSpec,
  ContractTargetBinding,
  ContractValidatorSpec,
} from "./contract-codegen";
export {
  createDeterministicPrng,
  evaluateContractSpecReference,
  falsifyGovernancePermissionMatrix,
  generateArbitraryForContractSpec,
  generateArbitraryJsonFromSchema,
  parseCramTranscript,
  runPropertyFalsification,
  shrinkJsonCounterexample,
  verifyCramTranscript,
} from "./mechanized-falsification";
export type {
  ArbitraryGenerationMode,
  ArbitrarySchemaOptions,
  CramBlock,
  CramCommandOutput,
  CramMismatch,
  CramVerificationOptions,
  CramVerificationResult,
  DeterministicPrng,
  GovernanceFalsificationCounterexample,
  GovernanceFalsificationOptions,
  GovernanceFalsificationReport,
  GovernanceTestActor,
  PropertyFalsificationOptions,
  PropertyFalsificationResult,
  PropertyPredicateOutcome,
} from "./mechanized-falsification";
export { runDeepGovernanceChecks } from "./deep-governance";
export {
  inspectProjectAotDependencies,
  isHardAotRuntimeBlockerPackage,
  lintAotDependencyCompatibility,
} from "./aot-compat-lint";
export type {
  AotDependencyBlockerKind,
  AotDependencyClassification,
  AotDependencyInspectionEntry,
  AotDependencyPolicyConfig,
} from "./aot-compat-lint";
export {
  SQL_PREPARE_DIAGNOSTIC_CODES,
  analyzePostgresExplainJson,
  createPgQueryExplainExecutor,
  explainPlanDegradationsToDiagnostics,
  extractStaticSqlQueriesFromSource,
  hashSqlQuery,
  normalizeSqlForPrepareHash,
  pgParamTypeToTsType,
  pgTypeOidToTsType,
  renderTypedSqlQueriesModule,
  verifySqlQueriesAgainstPostgres,
} from "./sql-prepare-verify";
export type {
  CreatePgQueryExplainExecutorOptions,
  PgExplainQueryableClient,
  RenderTypedSqlQueriesOptions,
  SqlExplainAnalysisOptions,
  SqlExplainIssueSummary,
  SqlExplainPlanSummary,
  SqlExplainResult,
  SqlPrepareCacheDocument,
  SqlPrepareCacheEntry,
  SqlPrepareColumnMeta,
  SqlPrepareExecutor,
  SqlPrepareQuerySpec,
  SqlPrepareResult,
  SqlSourceFileInput,
} from "./sql-prepare-verify";
export {
  PII_CODEGEN_DIAGNOSTIC_CODES,
  compilePiiRedactor,
  renderPiiRedactorsModule,
} from "./pii-codegen";
export type { PiiRedactorSpec } from "./types";
export type {
  CompiledPiiRedactorArtifact,
  PiiFieldRule,
  PiiFieldStrategy,
} from "./pii-codegen";
export {
  buildHealthCheckGraph,
  renderHealthGraphModule,
} from "./health-graph";
export type {
  HealthCheckGraph,
  HealthIndicatorKind,
  HealthIndicatorSpec,
} from "./health-graph";
export {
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
  generateJobInfrastructureFromGraph,
  generateModelFactoriesFromCatalog,
  generateOfficeContractsFromCatalog,
  generateOutboxEventSchemasFromCatalog,
  generateQueryBridgeFromCatalogAndGraph,
  generateRlsMatrixTestsFromCatalog,
  generateUiCatalogFromCatalog,
  mergeDeployManifestIntoSupacloudJson,
  projectSupacloudDeployManifestFromGraph,
  topoSortCatalogModels,
} from "./vibecoding-generators";
export type {
  EmittedJobInfrastructure,
  EmittedJobQueueSpec,
  ParsedZModelPolicySummary,
  ParsedZModelRelationEdge,
  ParsedZModelUiAnnotation,
  ProjectedBackendFunctionSpec,
  ProjectedScheduledFunctionSpec,
  ProjectedSupacloudDeployManifest,
} from "./vibecoding-generators";
export type { JobScheduleNode } from "./types";
export {
  buildCompilerModelContextManifest,
  classifyAgentOperationSemantics,
  renderCompilerLlmsTxt,
  renderGovernedAgentOrchestratorModule,
  validateAgentOrchestrationScript,
} from "./agent-surface";
export type {
  AgentActionSideEffect,
  AgentOperationSemantics,
  AgentScriptValidationResult,
  AgentScriptViolation,
  AgentScriptViolationCode,
  AgentSurfaceOptions,
  ClassifyAgentOperationInput,
  GovernedAgentOrchestratorArtifact,
  ModelContextInputSchema,
  ModelContextManifest,
  ModelContextPropertySchema,
  ModelContextResourceDescriptor,
  ModelContextToolDescriptor,
} from "./agent-surface";
export {
  TypeBoxAotUnsupportedExternalError,
  compilePrecompiledTypeBoxValidator,
  compileTypeBoxStaticValidator,
  createPrecompiledTypeBoxCheck,
  renderInlineTypeBoxValidatorsBlock,
  renderTypeBoxValidatorsModule,
} from "./typebox-aot";
export type {
  CompileTypeBoxStaticValidatorOptions,
  CompiledTypeBoxStaticValidator,
  PrecompiledTypeBoxValidator,
  RenderTypeBoxValidatorsModuleOptions,
  TypeBoxStaticTypeImport,
  TypeBoxStaticValidatorEntry,
} from "./typebox-aot";
export {
  HTTP_COERCE_META_KEY,
  canCompileStaticHttpDecoder,
  compileStaticHttpCookieDecoder,
  compileStaticHttpHeadersDecoder,
  compileStaticHttpParamsDecoder,
  compileStaticHttpQueryDecoder,
  hasHttpStringCoerceHint,
  renderInlineHttpDecodersBlock,
} from "./http-decoder-aot";
export type {
  CompiledStaticHttpDecoder,
  HttpCoerceKind,
  StaticHttpDecoderEntry,
  StaticHttpDecoderKind,
} from "./http-decoder-aot";
export {
  appendTrustPath,
  buildCatalogFieldTrustPlan,
  canCompileStaticResponseSerializer,
  canonicalFieldTrustSignature,
  compileStaticResponseSerializer,
  escapeTrustPathSegment,
  renderInlineResponseSerializersBlock,
} from "./response-serializer-aot";
export type {
  CompiledStaticResponseSerializer,
  FieldTrustDescriptor,
  FieldTrustPlan,
  ObjectRowTrustDescriptor,
  ScalarFieldTrustDescriptor,
  StaticResponseSerializerEntry,
} from "./response-serializer-aot";
export {
  AOT_DELIVERY_TIERS,
  StandaloneBunBinaryError,
  assertCompatibleRuntimeAbi,
  bundleStage1AotArtifact,
  checkBunAotCompatibility,
  compileDerivedDeliveryBinary,
  compileStandaloneBunBinary,
  compileSupacloudCompilerBinary,
  derivePgoOptimizedDeliveryBinary,
  detectHostLibc,
  detectHostRuntimeAbi,
  explainBunAotSlowPaths,
  normalizePgoOrderForSandboxEntry,
  parseBunAotExplainJsonOutput,
  probeBunToolchainAbi,
  resolveAotDeliveryTier,
} from "./standalone-binary";
export type {
  AotDeliveryTier,
  AotDeliveryTierDefaults,
  BunAotAccessStats,
  BunAotCallStats,
  BunAotCheckOptions,
  BunAotCheckResult,
  BunAotExplainOptions,
  BunAotExplainReport,
  BunAotSlowPathCause,
  BunRuntimeAbiDescriptor,
  BunRuntimeLibc,
  BunToolchainAttestation,
  DerivedDeliveryBinaryArtifact,
  PgoDerivedDeliveryBinaryArtifact,
  Stage1AotBundleArtifact,
  Stage1AotBundleOptions,
  Stage2DerivedBinaryOptions,
  Stage2PgoDeriveOptions,
  Stage2PgoWarmupContext,
  StandaloneBunBinaryArtifact,
  StandaloneBunBinaryErrorCode,
  StandaloneBunBinaryOptions,
  StandaloneBunCompileMode,
  SupacloudCompilerBinaryOptions,
} from "./standalone-binary";
export {
  ZeroEvalBundleVerificationError,
  stripJsCommentsAndStringPayloads,
  verifySelfContainedZeroEvalBundle,
} from "./zero-eval-bundle";
export type {
  VerifiedZeroEvalBundleSummary,
  VerifySelfContainedZeroEvalOptions,
  ZeroEvalBundleViolationCode,
} from "./zero-eval-bundle";
export {
  classifyNativeRoutePipelineReasons,
  collectCompiledRouteValidators,
  expandNonRecursiveJsonRefs,
  extractCatalogRouteSchemas,
  extractStaticSchemaFromDeclaration,
  inspectAotCoverage,
  routeReturnProvenanceKey,
  routeSchemaGraphKey,
} from "./route-schema-aot";
export type {
  AotCoverageReport,
  AotCoverageSummary,
  AotFallbackEntry,
  AotJobCoverageEntry,
  AotPipelineReason,
  AotRouteCoverageEntry,
  CollectedCompiledRouteValidators,
  ExtractedStaticRouteSchema,
  JobContractBoundary,
  ResponseSerializerTrustMode,
  RouteContractBoundary,
  StaticRouteSchemaSkipReason,
  StaticSchemaDeclarationResolver,
} from "./route-schema-aot";
export {
  SPAN_MAP_KIND,
  SupaCloudContentMapperSession,
  compileSupaCloudMappedArtifact,
  createSupaCloudContentLoaderPlugin,
  startStdioContentMapperServer,
} from "./content-mapper";
export type {
  CompileSupaCloudMappedArtifactInput,
  CompiledSupaCloudMappedArtifact,
  ContentMapperCloseProjectParams,
  ContentMapperDiagnostic,
  ContentMapperInitializeParams,
  ContentMapperInitializeResult,
  ContentMapperOpenProjectParams,
  ContentMapperOpenProjectResult,
  ContentMapperOptionDiagnostic,
  ContentMapperPositionEncoding,
  ContentMapperTransformParams,
  ContentMapperTransformResult,
  SpanMapKindValue,
  SpanMapSegment,
  SupaCloudBundlerPlugin,
  SupaCloudContentLoaderPluginOptions,
  SupaCloudContentMapperOptions,
  SupaCloudMappedArtifactKind,
} from "./content-mapper";
export {
  buildStandaloneSchemaLookup,
  collectWebMcpToolSpecs,
  isSchemaCompletelyOptional,
  renderJsonSchemaToTsType,
  renderWebMcpModule,
  resolveWebMcpRouteMeta,
  validateWebMcpInputCollisions,
} from "./webmcp-codegen";
export type {
  FlattenedWebMcpToolSpec,
  WebMcpRouteMeta,
} from "./webmcp-codegen";
export {
  DEFAULT_ALLOWED_CLIENT_ENV_FILES,
  KNOWN_CJS_INTEROP_PACKAGES,
  PLACEHOLDER_ENV_VALUE_PATTERN,
  PUBLIC_CLIENT_ENV_PREFIXES,
  VITE_BUILTIN_ENV_KEYS,
  buildClientEnvDefineMap,
  checkClientEnvConsistency,
  extractPublicClientEnvSchema,
  generateClientEnvModule,
  generateViteEnvDts,
  isPlaceholderEnvValue,
  isPublicClientEnvKey,
  lintClientCjsInterop,
  parseImportMetaEnvKeysFromDts,
} from "./client-web-governance";
export type {
  BuildClientEnvDefineOptions,
  CheckClientEnvConsistencyInput,
  ClientEnvDefineResult,
  LintClientCjsInteropInput,
} from "./client-web-governance";
export {
  DEFAULT_MAX_JS_CHUNK_BYTES,
  collectAgentDiscoveryAssets,
  createStrictRollupOnWarn,
  supacloudVitePlugin,
  verifyJsChunkSizeBudget,
} from "./vite-plugin";
export type {
  AgentDiscoveryAsset,
  AllowedRollupWarningRule,
  ChunkBudgetViolation,
  CollectAgentDiscoveryAssetsOptions,
  OutputAssetLike,
  OutputBundleEntryLike,
  OutputChunkLike,
  RollupPluginContextLike,
  RollupWarnHandler,
  RollupWarningLike,
  StrictRollupOnWarnOptions,
  SupaCloudVitePlugin,
  SupaCloudVitePluginOptions,
  ViteConfigPatch,
  ViteDevServerLike,
  ViteUserConfigInputLike,
} from "./vite-plugin";
export {
  scanAspectImmutability,
  scanUnusedProjectStaticAspects,
} from "./aspect-immutability";
export type { UnusedStaticAspectScanInput } from "./aspect-immutability";
export type { ArchitectureLayerSpec } from "./architecture-governance";
export {
  applyContractRuleAtRelativePath,
  applyContractRuleToJsonSchema,
  collectEffectiveContractSpecs,
  contractAspectExportName,
  deepMergeJsonSchemaConstraints,
  resolveAutoWovenContractRefsForGraph,
  resolveRouteContractProjection,
} from "./contract-codegen";
export type {
  ResolvedAutoWovenContracts,
  ResolvedRouteContractProjection,
} from "./contract-codegen";
export {
  computeApplicationCodeMetrics,
  countEffectiveLinesOfCode,
  lintCodeMetricsThresholds,
} from "./code-metrics";
export type {
  ApplicationCodeMetricsReport,
  ClassCodeMetrics,
  CodeMetricsRuleInput,
  ModuleCodeMetrics,
  OperationCodeMetrics,
} from "./code-metrics";
export {
  SUPPRESSIBLE_DIAGNOSTIC_ERROR_CODES,
  applyDiagnosticSuppressions,
  checkDiagnosticSuppressionRatchet,
  graphHasDiagnosticSuppressions,
  isDiagnosticCodeSuppressible,
} from "./diagnostic-suppressions";
export { expandCanonicalTokenAliases } from "./di-resolution";
export { KNOWN_ZERO_EVAL_PACKAGE_SHIMS } from "./zero-eval-package-shims";
export type { ZeroEvalPackageShimSpec } from "./zero-eval-package-shims";
export {
  AOT_ES3_NATIVE_SHIM_REGISTRY,
  AOT_ESM_FIRST_CONDITIONS,
  AOT_SHIM_NAMESPACE,
  AOT_WEBCRYPTO_NAMESPACE,
  BACKEND_LEGACY_AOT_PACKAGE_CATALOG,
  applyAotCompatSourceTransforms,
  createAotCompatBundlerPlugin,
  resolveAotNativeShimByPath,
  resolveAotNativeShimBySpecifier,
  scanLegacyAotPackageAndCjsViolations,
  scanMonomorphicShapeViolations,
} from "./aot-compat-registry";
export type {
  AotCompatAppliedRecord,
  AotNativeShimSpec,
  CreateAotCompatBundlerPluginOptions,
  LegacyAotImportAutofixKind,
  LegacyAotPackageAutofix,
  LegacyAotPackageCategory,
  LegacyAotPackageReplacementSpec,
  LegacyAotViolation,
  MonomorphicShapeViolation,
  ScanLegacyAotPackageInput,
  ScanMonomorphicShapeInput,
} from "./aot-compat-registry";
export { compileCanonicalObjectMaterializer } from "./typebox-aot";
export type {
  CanonicalObjectMaterializerOptions,
  CompiledCanonicalObjectMaterializer,
} from "./typebox-aot";
export {
  compileLinqMappedModule,
  compileStructuredTelemetryModule,
} from "./structured-telemetry-aot";
export type {
  CompiledStructuredTelemetryArtifact,
  LinqCatalogLike,
  StructuredLogEventSpec,
  StructuredLogFieldTypeHint,
  StructuredLogManifest,
  StructuredLogPropertiesSpec,
  StructuredLogPropertyFieldSpec,
  StructuredTelemetryRecord,
  StructuredTelemetrySink,
  TelemetryDisposableScope,
  TelemetryLogLevel,
} from "./structured-telemetry-aot";
export {
  compileRouteMonomorphicCacheKeyExtractor,
  expandSchemaBoundInvariantSpecs,
  validateReadCacheKeyContracts,
} from "./cache-and-invariant-aot";
export { scanRoslynFlowAndImmutabilitySemantics } from "./roslyn-semantic-analyzers";
export { scanRoslynAsyncAndLoggingSemantics } from "./roslyn-async-log-analyzers";
export {
  parseZModelDataTaxonomy,
  scanRoslynComplianceAndReliabilitySemantics,
} from "./roslyn-compliance-analyzers";
export type { ZModelDataTaxonomy } from "./roslyn-compliance-analyzers";
export {
  buildAspectIntrospectionManifest,
  formatAspectIntrospectionText,
  queryAspectIntrospectionManifest,
  renderAspectIntrospectionJson,
} from "./aspect-introspection";
export type {
  AspectIntrospectionManifest,
  AspectIntrospectionModuleEntry,
  AspectIntrospectionProvenanceEntry,
  AspectIntrospectionQueryFilter,
  AspectIntrospectionSuppressionEntry,
  AspectIntrospectionTargetEntry,
} from "./aspect-introspection";
export {
  extractInternalVisibilityFromClass,
  extractInternalVisibilityFromMetaObject,
  parseInternalVisibilityExpression,
  validateInternalDependencies,
  validateInternalReferenceKindsFromSources,
} from "./internal-visibility";
export type { InternalVisibilityContract } from "./types";
export {
  archPredicates,
  classifyModuleProviderBoundaryRole,
  evaluateArchitectureCallerPredicate,
  expandDerivedTargetTokens,
  scanSourceSymbolReferenceKinds,
  scanSourceSymbolReferenceKindsSync,
} from "./architecture-reference-predicates";
export type {
  ArchitectureCallerPredicate,
  ArchitectureLeafCallerPredicate,
  ArchitectureReferenceContext,
  ArchitectureReferenceKind,
  CanOnlyBeUsedFromArchitectureRule,
  CannotBeUsedFromArchitectureRule,
  InternalBoundaryRole,
  SourceSymbolSyntaxUsage,
} from "./architecture-reference-predicates";
export {
  parseDeclarativeAspectTestFile,
  runAspectTestDirectory,
  runDeclarativeAspectTest,
} from "./aspect-snapshot-harness";
export type {
  AspectTestDirectoryInput,
  AspectTestDirectoryReport,
  DeclarativeAspectTestInput,
  DeclarativeAspectTestResult,
  ExpectedInlineDiagnostic,
  ParsedDeclarativeAspectTest,
} from "./aspect-snapshot-harness";
export {
  buildAspectDeclarationCodeLenses,
  buildAspectExplorerTree,
  collectWovenAspectTargetLocations,
  findStaticAspectDeclarations,
} from "./lsp-aspect-explorer";
export type {
  AspectExplorerAspectNode,
  AspectExplorerModuleGroup,
  AspectExplorerTargetLeaf,
  AspectExplorerTreeReport,
  LspCodeLensEntry,
  LspLocationEntry,
  StaticAspectSourceDeclaration,
} from "./lsp-aspect-explorer";
export {
  hasSyntaxPatternsWeakened,
  lintSyntaxPatternArchitectureRule,
  lowerFabricSyntaxPatterns,
  type SyntaxPatternArchitectureRule,
  type SyntaxPatternRuleConfig,
} from "./syntax-pattern-governance";
export {
  applyCompileTimeCacheProfiles,
  expandCompileTimeCacheTags,
  validateCacheGovernanceConfig,
  type CacheLockTimeoutMode,
  type CacheProfileContractSpec,
} from "./infra-governance";
export {
  isHighCardinalityMetricTagKey,
  type StructuredMetricEnumLiteral,
  type StructuredMetricInstrumentSpec,
  type StructuredMetricSample,
  type StructuredMetricSink,
  type StructuredMetricTagDetailSpec,
  type StructuredMetricTagEntry,
  type TelemetryMetricKind,
} from "./structured-metrics-aot";
export {
  createSarifReport,
  createSarifReportWithFixes,
  serializeSarifReport,
  type CreateSarifReportOptions,
  type SarifArtifactChange,
  type SarifArtifactLocation,
  type SarifFix,
  type SarifLevel,
  type SarifLocation,
  type SarifLog,
  type SarifMessage,
  type SarifPhysicalLocation,
  type SarifRegion,
  type SarifReplacement,
  type SarifResult,
  type SarifRuleDescriptor,
  type SarifRun,
} from "./sarif-report";
export {
  renderAspectHtmlReport,
  type RenderAspectHtmlReportOptions,
} from "./aspect-html-report";
export {
  analyzeStaticRegexReDoS,
  type StaticRegexReDoSFinding,
} from "./static-regex-redos";
export {
  lintDerivedNamingConventionRule,
  validateClosedAndInternalImplementContracts,
  type ClosedImplementationContract,
  type DerivedNamingConventionArchitectureRule,
  type InternalOnlyImplementArchitectureRule,
} from "./internal-only-implement";
export {
  COMPILER_MCP_TOOL_DEFINITIONS,
  SUPACLOUD_COMPILER_VERSION,
  aggregateWorkspaceAspectIntrospection,
  executeCompilerMcpTool,
  explainCompilerDiagnostic,
  formatWorkspaceAspectIntrospectionText,
  validatePlatformRequirements,
  validatePlatformRequirementsConfig,
  verifyVcsCleanSourceTree,
  type CompilerMcpToolDefinition,
  type DiagnosticEncyclopediaExplanation,
  type PlatformRequirementsConfig,
  type PlatformRuntimeActuals,
  type VcsCleanCheckResult,
  type WorkspaceApplicationAspectEntry,
  type WorkspaceAspectIntrospectionReport,
} from "./workspace-and-platform";
