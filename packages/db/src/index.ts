export {
  defineDatabaseModule,
  findOperationOwnershipConflicts,
  normalizeOperationOwnership,
  OPERATION_OWNERS,
  TABLE_OPERATIONS,
  type DatabaseModule,
  type DatabaseModuleOptions,
  type FunctionDecl,
  type GrantDecl,
  type OperationOwner,
  type OperationOwnershipConflict,
  type OperationOwnershipDecl,
  type PolicyDecl,
  type PolicyOperation,
  type TableOperation,
  type TableRef,
  type TriggerDecl,
} from './module.js';

export {
  CLIENT_DATA_API_ROLES,
  suggestOperationOwnership,
  WRITE_GRANT_CANDIDATES,
  type OperationOwnershipSuggestion,
  type OwnershipConfidence,
  type OwnershipEvidence,
  type OwnershipReason,
  type OwnershipStatus,
} from './ownership-suggestion.js';

export {
  extractSearchPath,
  readCatalog,
  type CatalogFunction,
  type CatalogGrant,
  type CatalogPolicy,
  type CatalogTable,
  type CatalogTrigger,
  type DatabaseCatalog,
  type QueryExecutor,
} from './catalog.js';

export {
  normalizePgPolicyExpr,
  reconcileModule,
  reconcilePolicyRls,
  splitQualifiedName,
  type ReconcileIssue,
  type ReconcileReport,
} from './reconcile.js';

export {
  lintModule,
  lintSql,
  lintSqlAst,
  maskSqlCommentsAndLiterals,
  type LintIssue,
} from './lint.js';

export { planModule, type ModulePlan, type PlanStep } from './plan.js';

export { applyModulePlan, type ApplyResult } from './apply.js';

export {
  reverseDatabase,
  renderReverseSnapshot,
  type DatabaseColumn,
  type DatabaseReverseSnapshot,
  type DatabaseReverseTable,
} from './reverse.js';

export {
  readDatabaseRole,
  assertApplicationRoleRestricted,
  renderDatabaseRoleGuardSql,
  type DatabaseRoleGuardOptions,
  type DatabaseRoleState,
} from './role-guard.js';

export {
  migrationBindingSha256,
  parseMigrationBindingManifest,
  renderMigrationBindings,
  type MigrationBindingManifest,
  type MigrationBindingParameter,
  type MigrationBindingSource,
  type MigrationBindingTarget,
  type MigrationBindingTemplate,
  type MigrationBindingType,
} from './migration-bindings.js';

export {
  buildRoleMatrix,
  formatRoleMatrix,
  DEFAULT_ROLE_MATRIX_ROLES,
  ROLE_MATRIX_OPERATIONS,
  type RoleMatrixCell,
  type RoleMatrixIssue,
  type RoleMatrixOperation,
  type RoleMatrixOptions,
  type RoleMatrixReport,
} from './matrix.js';

export {
  buildDatabaseManifest,
  explainObject,
  type DatabaseManifest,
  type DatabaseManifestModule,
} from './manifest.js';

export {
  createDatabaseAccessBoundary,
  DatabaseAccessError,
  type AuthenticatedDatabaseIdentity,
  type DatabaseAccessBoundary,
  type DatabaseAccessBoundaryOptions,
  type DatabaseAccessErrorCode,
} from './access.js';

export type {
  CallFunctionOptions,
  CallFunctionPolicy,
  CallFunctionVolatility,
  JsonArgument,
  ModelCommandStore,
  ModelCommandTransaction,
  ModelDatabase,
  ModelIdentityScope,
  ModelScalar,
  ReadFunctionArg,
  ReadFunctionRow,
} from './model-contract.js';

export {
  checkRpcBoundary,
  type RpcBoundaryCheckOptions,
  type RpcBoundaryReport,
} from './rpc-boundary.js';

export {
  createRpcClient,
  defineRpcContract,
  RpcContractError,
  type RpcArgs,
  type RpcCallResult,
  type RpcContract,
  type RpcDecoder,
  type RpcResult,
  type RpcTransport,
} from './rpc.js';

export { isSafeDefinerSearchPath } from "./search-path";
export { COMMAND_RECEIPT_SQL, COMMAND_PERSISTENCE_SQL, COMMAND_PERSISTENCE_UPGRADE_SQL } from "./command-schema";
export { defineReadQuery, decodePostrustQuery, QueryBoundaryError, type QueryEvent, type QueryObserver, type ReadQueryDefinition } from "./query";
export {
  COMMAND_LEDGER_SQL,
  createPostgresCommandStore,
  type CommandDatabase,
  type CommandTransaction,
  type CommandSubmissionBinding,
} from "./command-adapter";

export {
  planMigrationRebase,
  rebaseMigrations,
  type MigrationRebaseOptions,
  type MigrationRebasePlan,
  type RebaseMigrationInput,
} from "./migration-rebase";
export {
  WORKFLOW_CHECKPOINT_SQL,
  createPostgresJobBatchStore,
  createPostgresWorkflowCheckpointStore,
  type PersistedJobBatchSnapshotLike,
  type PersistedWorkflowStateLike,
  type PgWorkflowQueryExecutor,
} from "./workflow-store";

export {
  combinePolicyRls,
  diffPolicyRlsMigrationsAst,
  emitPolicyRls,
  PolicyRlsError,
  policyRlsDivergence,
  type ColumnDenyPrivilege,
  type EmitPolicyRlsOptions,
  type EmittedPolicyRls,
  type PolicyRlsMigrationDiff,
  type PolicySqlCommand,
  type ProjectedColumnDeny,
  type ProjectedPolicySpec,
} from "./policy-rls";

export {
  compileStoragePathPredicate,
  diffDataPlaneDdlArtifacts,
  emitHybridSearchProjection,
  emitModelTriggers,
  emitOutboxProjection,
  emitRealtimeProjection,
  emitSoftDeleteProjection,
  emitStorageBucketRls,
  parseZModelFsmTransitions,
  type DataPlaneDdlArtifact,
  type DataPlaneDdlDiffResult,
  type DeclarativeStorageBucketSpec,
  type EmitModelTriggersOptions,
  type EmitStorageBucketRlsOptions,
  type EmittedHybridSearchProjection,
  type EmittedModelTriggers,
  type EmittedOutboxProjection,
  type EmittedRealtimeProjection,
  type EmittedSoftDeleteProjection,
  type EmittedStorageBucketRls,
  type HybridSearchModelSpec,
  type OutboxEventKind,
  type OutboxModelSpec,
  type ParsedFsmTransitionMap,
  type SoftDeleteModelSpec,
  type StorageBucketOperation,
  type StorageBucketPolicyRule,
  type StorageClientRole,
} from "./data-plane-codegen";

export {
  adoptSqlMigrationsToZModel,
  type AdoptSqlToZModelOptions,
  type AdoptedZModelModelSummary,
  type AdoptedZModelResult,
  type SqlMigrationInputFile,
} from "./sql-to-zmodel";

export {
  analyzeRebacSpecInvariants,
  computeRebacCatalogDigest,
  emitRebacExternalProjectionSql,
  emitRebacModuleSql,
  emitRebacProjection,
  formatRebacGroupSubject,
  parseZModelRebacSpec,
  type EmittedRebacExternalProjection,
  type EmittedRebacModule,
  type ParseZModelRebacOptions,
  type RebacAccessExplanationRow,
  type RebacDenyReason,
  type RebacDomainSpec,
  type RebacExternalProjectionDomain,
  type RebacExternalProjectionSpec,
  type RebacGroupTriggerSpec,
  type RebacModuleSpec,
  type RebacParentDomainSpec,
  type RebacRelationTriggerSpec,
  type RebacRlsPolicySpec,
  type RebacInheritedResourceRef,
  type RebacRoleCatalogSpec,
  type RebacSpecDiagnostic,
  type RebacSpecDiagnosticCode,
} from "./rebac-codegen";

export {
  ZModelIrParseError,
  normalizeZModelFirstClassRlsAttributes,
  parseZModelIr,
  type ZModelDocumentIR,
  type ZModelFieldIR,
  type ZModelForeignKeyIR,
  type ZModelFsmDirective,
  type ZModelHybridSearchDirective,
  type ZModelIndexIR,
  type ZModelModelIR,
  type ZModelOptimisticLockDirective,
  type ZModelOutboxDirective,
  type ZModelOutboxEvent,
  type ZModelPolicyRuleIR,
  type ZModelRealtimeDirective,
  type ZModelScalarKind,
  type ZModelSupacloudDirectives,
} from "./zmodel-ir";

export {
  buildDatabaseGovernanceLock,
  inferDatabaseModule,
  renderDatabaseGovernanceLock,
  verifyDatabaseGovernanceLock,
  type DatabaseGovernanceLockDocument,
  type DatabaseGovernanceLockModuleEntry,
  type InferDatabaseModuleOptions,
  type TableOwnershipOverrideValue,
} from "./module-inference";

export {
  migrationFunctionIdentities,
  parseRpcGovernanceHeader,
  renderRpcSourceTypes,
  renderRpcValidatorsModule,
  rpcContractToFunctionDecl,
  rpcSourceContract,
  rpcSqlTypeToTs,
  type RpcColumnContract,
  type RpcGovernanceMeta,
  type RpcParameter,
  type RpcSourceContract,
} from "./rpc-source-contracts";
