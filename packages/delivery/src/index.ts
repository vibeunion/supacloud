import {
  DELIVERY_ARTIFACT_MAX_TOTAL_BYTES,
  readDeliveryManifest, readVerifiedDeliveryFiles,
} from "./delivery-artifact";
export { DELIVERY_ARTIFACT_MAX_FILE_BYTES, DELIVERY_ARTIFACT_MAX_TOTAL_BYTES } from "./delivery-artifact";
import type { DeliveryBuildManifest, DeliveryObject } from "./delivery-build-schema";
export {
  EDGE_RUNTIME_COMPAT_SCHEMA,
  MIN_EDGE_RUNTIME_COMPAT_EPOCH,
  CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
  EDGE_RUNTIME_COMPAT_SLIDING_WINDOW_EPOCHS,
  DEFAULT_HOST_MIN_SUPPORTED_COMPAT_EPOCH,
  DEFAULT_HOST_MAX_SUPPORTED_COMPAT_EPOCH,
  DEFAULT_HOST_DEPRECATED_BELOW_COMPAT_EPOCH,
  MAX_EDGE_RUNTIME_COMPAT_EPOCH,
  EDGE_RUNTIME_COMPAT_FLAGS,
  EdgeRuntimeCompatError,
  EdgeRuntimeCompatEpochSchema,
  EdgeRuntimeCompatFlagSchema,
  EdgeRuntimeCompatConfigSchema,
  DeliveryFunctionRuntimeCompatSchema,
  ResolvedEdgeRuntimeCompatFlagsSchema,
  EdgeRuntimeHostCompatDescriptorSchema,
  isEdgeRuntimeCompatFlag,
  normalizeEdgeRuntimeCompatFlags,
  parseEdgeRuntimeCompatConfig,
  parseDeliveryFunctionRuntimeCompat,
  toEdgeRuntimeCompatConfig,
  fromEdgeRuntimeCompatConfig,
  deriveEdgeRuntimeCompatSlidingWindow,
  resolveEdgeRuntimeCompatWindow,
  edgeRuntimeCompatWindowFromEnv,
  resolveEdgeRuntimeCompatFlagsForEpoch,
  edgeRuntimeCompatFingerprint,
  resolveEdgeRuntimeCompat,
  evaluateEdgeRuntimeCompatAdmission,
  buildEdgeRuntimeHostCompatDescriptor,
  parseEdgeRuntimeHostCompatDescriptor,
} from "./runtime-compat";
export type {
  EdgeRuntimeCompatFlag,
  EdgeRuntimeCompatErrorCode,
  EdgeRuntimeCompatConfig,
  DeliveryFunctionRuntimeCompat,
  ResolvedEdgeRuntimeCompatFlags,
  EdgeRuntimeCompatWindow,
  EdgeRuntimeCompatDeprecationStatus,
  ResolvedEdgeRuntimeCompat,
  EdgeRuntimeCompatAdmission,
  EdgeRuntimeHostCompatDescriptor,
} from "./runtime-compat";
export {
  DEFAULT_WORKER_SUPERVISOR_UDS_PATH,
  WorkerExecutionGroupSchema, WorkerExecutionSchema, parseWorkerExecutionGroup,
  validateWorkerExecution, workerResourceUsage, assertWorkerBudget, resolveWorkerRoute,
  workerShardCount, workerShardQueue, workerShardForKey,
} from "./worker-execution";
export { ComputeResourcesSchema } from "./worker-execution";
export type { WorkerExecutionGroup, WorkerExecution, WorkerResourceUsage, ComputeResources } from "./worker-execution";
export {
  ApplicationActivationIdSchema, ApplicationActivationWriteSchema, ApplicationActivationResultSchema,
  ApplicationActivationRetirementResultSchema, ApplicationRollbackSnapshotSchema,
} from "./application-activation";
export type {
  ApplicationActivationWrite, ApplicationActivationResult, ApplicationActivationRetirementResult,
  ApplicationRollbackSnapshot,
} from "./application-activation";
export { ApplicationDeployPlanSchema, parseApplicationDeployPlan } from "./application-deploy-plan";
export type { ApplicationDeployPlan } from "./application-deploy-plan";
export {
  ApplicationBackendReceiptSchema, ApplicationDeployCutoverReceiptSchema, ApplicationDeployCutoverSchema,
  ApplicationDeployRequestSchema, ApplicationDeployResultSchema, ApplicationDeployWebReleaseSchema,
  ApplicationReleasePruneRequestSchema, ApplicationReleasePruneResultSchema, parseApplicationDeployResult,
} from "./application-deploy-operation";
export type {
  ApplicationBackendReceipt, ApplicationDeployCutover, ApplicationDeployCutoverReceipt,
  ApplicationDeployRequest, ApplicationDeployResult, ApplicationDeployWebRelease,
  ApplicationReleasePruneRequest, ApplicationReleasePruneResult,
} from "./application-deploy-operation";
export {
  ApplicationActivationHistoryPositionSchema, ApplicationActivationHistoryCursorSchema,
  ApplicationActivationHistorySchema, applicationHistoryCursor, applicationHistoryPositionBefore,
  applicationHistoryTimestampMilliseconds, parseApplicationActivationHistory, parseApplicationHistoryCursor,
} from "./application-history";
export type { ApplicationActivationHistory, ApplicationActivationHistoryPosition } from "./application-history";
export {
  ApplicationIdSchema, ApplicationReleaseIdSchema, HostedApplicationDeliveryTierSchema,
  ReleaseTargetAotCapabilitySchema, ApplicationReleaseRecordSchema,
  applicationReleaseId, parseApplicationReleaseRecord,
} from "./application-release";
export type {
  HostedApplicationDeliveryTier, ReleaseTargetAotCapability,
  ApplicationReleaseRecord, ApplicationReleaseInventory,
} from "./application-release";
export { ApplicationPreviewReceiptSchema, applicationPreviewBranchRef, parseApplicationPreviewReceipt } from "./application-preview";
export type { ApplicationPreviewReceipt } from "./application-preview";
export {
  ApplicationReleaseTransferPlanSchema, ApplicationReleaseTransferResultSchema,
  parseApplicationReleaseTransferPlan, parseApplicationReleaseTransferResult,
  type ApplicationReleaseTransferPlan, type ApplicationReleaseTransferResult,
} from "./application-release-transfer";
export {
  APPLICATION_RESERVED_ENVIRONMENT_NAMES, ApplicationConfigurationIdSchema,
  ApplicationConfigurationDeliveryTierSchema, ApplicationConfigurationSchema,
  ApplicationConfigurationWriteSchema, ApplicationConfigurationViewSchema, assertApplicationConfigurationScope,
  parseApplicationConfigurationWrite, parseApplicationConfigurationView,
} from "./application-configuration";
export type {
  ApplicationConfigurationDeliveryTier, ApplicationConfiguration,
  ApplicationConfigurationWrite, ApplicationConfigurationView, ApplicationConfigurationScope,
} from "./application-configuration";
export {
  DEPLOYMENT_EVIDENCE_SCHEMA, DatabaseProviderSchema, DeploymentComponentEvidenceSchema,
  DeploymentEvidenceSchema, deriveDeploymentEvidenceStatus, formatDeploymentEvidence,
  parseDeploymentEvidence, summarizeDeploymentEvidence,
} from "./deployment-evidence";
export type {
  DatabaseProviderEvidence, DeploymentComponentEvidence, DeploymentEvidence, DeploymentEvidenceStatus, DeploymentEvidenceIssue,
} from "./deployment-evidence";
export {
  PLATFORM_DEPLOYMENT_STATE_SCHEMA, PlatformDeploymentComponentSchema, PlatformDeploymentStateSchema,
  SINGLE_NODE_REQUIRED_COMPONENTS,
  assertPlatformDeploymentTransition, derivePlatformDeploymentStatus, parsePlatformDeploymentState,
  platformDeploymentRetryAction,
} from "./platform-deployment";
export type {
  PlatformDeploymentComponent, PlatformDeploymentOperationPhase, PlatformDeploymentState, PlatformDeploymentStatus,
} from "./platform-deployment";
export {
  DELIVERY_TUPLE_SCHEMA, ExampleDeliveryTupleSchema, formatExampleDeliveryTuple,
  isExampleDeliveryTupleActive, parseExampleDeliveryTuple,
} from "./delivery-tuple";
export type { ExampleDeliveryTuple } from "./delivery-tuple";
export {
  CONTRACT_MATRIX_SCHEMA, ConsumerContractMatrixSchema,
  parseConsumerContractMatrix, EXAMPLE_CONTRACT_COMBINATIONS, EXAMPLE_CONTRACT_SCENARIOS,
} from "./contract-matrix";
export type { ConsumerContractMatrix } from "./contract-matrix";
export {
  EXAMPLE_BUSINESS_OPERATIONS, EXAMPLE_REQUIRED_ACCEPTANCE, ExampleBusinessObservationSchema,
  ExampleServiceObjectivesSchema, ExampleStabilityEvidenceSchema, checkExampleStability,
  exampleEvidenceDigest, exampleEvidenceProofs, exampleEvidenceTime, measureExampleBusinessObservations,
  parseExampleStabilityEvidence,
} from "./example-stability";
export type {
  ExampleBusinessObservation, ExampleProof, ExampleServiceObjectives, ExampleStabilityEvidence,
} from "./example-stability";
export {
  ApplicationPromotionPlanSchema, applicationPromotionPlanDigest,
  applicationPromotionAction, applicationPromotionSteps, parseApplicationPromotionPlan,
} from "./application-promotion";
export type { ApplicationPromotionPlan, ApplicationPromotionPlanContent } from "./application-promotion";
export {
  APPLICATION_RUNTIME_PROBE_PATH, ApplicationRuntimeIdentitySchema, parseApplicationRuntimeIdentity,
  ApplicationReadinessReportSchema, parseApplicationReadinessReport,
} from "./application-runtime-identity";
export type {
  ApplicationRuntimeIdentity, ApplicationReadinessReport, ApplicationReadinessTarget,
} from "./application-runtime-identity";

export { parseDeliveryBuildManifest } from "./delivery-build-schema";
export { readDeliveryMigrationArchive } from "./delivery-migration-archive";
export type { DeliveryMigrationArchive } from "./delivery-migration-archive";
export { buildDeliveryMigrationPlan } from "./delivery-migration-plan";
export type { DeliveryMigrationInventoryEntry } from "./delivery-migration-plan";
export type { DeliveryBuildManifest, DeliveryObject } from "./delivery-build-schema";

export interface VerifiedDeliveryExecutableArchive {
  manifest: DeliveryBuildManifest;
  objects: Array<{
    object: DeliveryObject;
    files: Map<string, Buffer>;
  }>;
}

/** Returns the verified bytes to publish, without loading or executing application code. */
export async function readDeliveryExecutableArchive(manifestPath: string): Promise<VerifiedDeliveryExecutableArchive> {
  const { root, manifest } = await readDeliveryManifest(manifestPath);
  if (manifest.objects.length === 0 || manifest.objects.length > 32
    || manifest.objects.some(object => object.entryKind === "compiled-module-factory")
    || manifest.objects.reduce((total, object) =>
      total + object.files.reduce((bytes, file) => bytes + file.bytes, 0), 0) > DELIVERY_ARTIFACT_MAX_TOTAL_BYTES) {
    throw new Error("Invalid executable delivery inventory.");
  }
  const objects: VerifiedDeliveryExecutableArchive["objects"] = [];
  for (const object of manifest.objects) {
    const target = manifest.plan.targets.find(target => target.name === object.name);
    if (!target) throw new Error("Missing executable delivery target.");
    const files = await readVerifiedDeliveryFiles(root, object, target,
      new Set(object.files.map(file => file.path)));
    objects.push({ object, files });
  }
  return { manifest, objects };
}
export {
  WORKSPACE_RELEASE_APPROVAL_SCHEMA, WorkspaceReleaseApprovalSchema,
  parseWorkspaceReleaseApproval, workspaceApprovalId, workspaceRepositoryId,
} from "./workspace-release-approval";
export type { WorkspaceReleaseApproval, WorkspaceReleaseApprovalIdentity } from "./workspace-release-approval";
export {
  RELEASE_CONTRACT_SCHEMA, assertReleaseReceiptTransition, parseReleaseReceipt, parseReleaseScope,
  releaseScopeSha256,
} from "./release-contract";
export type {
  ReleaseComponent, ReleaseReceipt, ReleaseReceiptPhase, ReleaseScope,
} from "./release-contract";
export {
  PROJECT_RELEASE_APPLY_SCHEMA,
  PROJECT_RELEASE_CHECKPOINT_SCHEMA,
  DATA_PLANE_SNAPSHOT_SCHEMA,
  RUST_CUTOVER_RECEIPT_SCHEMA,
  DEFAULT_RELEASE_CANARY_POLICY,
  parseSubmitProjectReleaseInput,
  parseReleaseSagaCheckpoint,
  parseRustCutoverReceipt,
  tokenizeTopLevelSqlStatements,
  classifyMigrationRollbackSafety,
  signDataPlaneSnapshot,
  verifyDataPlaneSnapshot,
  hashOpaqueApiKey,
  matchBackgroundRoute,
} from "./release-saga-contract";
export type {
  EnvironmentResourceKind,
  DeclaredResourceBinding,
  StagedFunctionBinding,
  StagedFrontendBinding,
  ScheduleHttpMethod,
  ScheduleOverlapPolicy,
  DesiredScheduleSpec,
  SmokeProbeSpec,
  ReleaseCanaryPolicy,
  StagedMigrationPayload,
  SubmitProjectReleaseInput,
  ReleaseSagaStep,
  ChildMutationIds,
  ActiveFunctionMemberPointer,
  ActiveFrontendPointer,
  BeforeReadBackSnapshot,
  AfterReadBackSnapshot,
  ReleaseSagaCheckpoint,
  DestructiveDdlFinding,
  MigrationSafetyClassification,
  TenantServingStatus,
  ApiPrincipalRole,
  OpaqueKeyDigestEntry,
  JwksRsaOrEcPublicKey,
  TenantDataPlaneProjection,
  DataPlaneSnapshot,
  RustCutoverReceipt,
} from "./release-saga-contract";
export {
  OFFLINE_BUNDLE_MANIFEST_SCHEMA,
  OFFLINE_BUNDLE_MANIFEST_FILENAME,
  OFFLINE_BUNDLE_SIGNATURE_FILENAME,
  DEFAULT_OFFLINE_BUNDLE_PUBLIC_KEY_PEM,
  SUPPORTED_OFFLINE_ARCHITECTURES,
  SUPPORTED_LINUX_DISTRO_FAMILIES,
  CORE_OFFLINE_COMPONENTS,
  OPTIONAL_OFFLINE_ADDONS,
  MIN_SUPPORTED_EXTERNAL_POSTGRES_MAJOR,
  REQUIRED_EXTERNAL_POSTGRES_EXTENSIONS,
  RECOMMENDED_EXTERNAL_POSTGRES_EXTENSIONS,
  OfflineArchitectureSchema,
  OfflineBundleKindSchema,
  OfflineDatabaseModeSchema,
  OfflinePostgresSslModeSchema,
  OfflineUpgradeRiskClassSchema,
  OfflineArtifactDeliveryKindSchema,
  OfflineComponentEntrySchema,
  OfflineBundleManifestSchema,
  classifyComponentUpgradeRisk,
  normalizeLinuxArchitecture,
  resolveLinuxDistroCompatibility,
  parseOfflineBundleManifest,
  canonicalizeOfflineBundleManifest,
  offlineBundleManifestDigest,
  generateOfflineBundleSigningKeyPair,
  signOfflineBundleManifest,
  verifyOfflineBundleManifestSignature,
  evaluateOfflineUpgradePreflight,
  renderPortableContainerSystemdUnit,
  renderPortableBinarySystemdUnit,
  resolveSystemdAfterUnitsForDatabaseMode,
  normalizeExternalPostgresConnection,
  redactPostgresUrl,
  evaluateExternalPostgresPreflight,
} from "./offline-bundle";
export type {
  OfflineArchitecture,
  SupportedLinuxDistroFamily,
  CoreOfflineComponent,
  OptionalOfflineAddon,
  OfflineBundleKind,
  OfflineDatabaseMode,
  OfflinePostgresSslMode,
  OfflineUpgradeRiskClass,
  OfflineArtifactDeliveryKind,
  OfflineComponentEntry,
  OfflineBundleManifest,
  HostEnvironmentProbeInput,
  LinuxDistroCompatibilityReport,
  OfflineUpgradeComponentDiff,
  OfflineUpgradePreflightInput,
  OfflineUpgradePreflightReport,
  PortableContainerUnitSpec,
  PortableBinaryUnitSpec,
  ExternalPostgresConnectionInput,
  NormalizedExternalPostgresConfig,
  ExternalPostgresPreflightProbeInput,
  ExternalPostgresPreflightReport,
} from "./offline-bundle";
export * from "./frontend-archive";
export {
  RETIRED_GUC_REQUEST_JWT_CLAIM_FIELD_CODE,
  classifySqlRuntimeCompat,
} from "./release-saga-contract";
export type {
  SqlRuntimeCompatFinding,
  SqlRuntimeCompatClassification,
} from "./release-saga-contract";
export {
  PLATFORM_CUTOVER_PLAN_SCHEMA,
  PLATFORM_CUTOVER_RECEIPT_SCHEMA,
  PLATFORM_LEGACY_KEY_RETIREMENT_RECEIPT_SCHEMA,
  DEPRECATED_CONTRACT_SIGNALS,
  DeprecatedContractSignalSchema,
  DeprecatedSignalSummarySchema,
  CatalogDeprecatedGucOffenderSchema,
  TenantCutoverBlockerSchema,
  TenantCutoverReadinessSchema,
  PlatformCutoverPlanSchema,
  PlatformCutoverApplyRequestSchema,
  PlatformCutoverReceiptSchema,
  PlatformRetireLegacyKeysProjectOutcomeSchema,
  PlatformRetireLegacyKeysReceiptSchema,
  computePlatformCutoverPlanSha256,
  parsePlatformCutoverPlan,
  parsePlatformCutoverApplyRequest,
  parsePlatformCutoverReceipt,
  parsePlatformRetireLegacyKeysReceipt,
} from "./platform-cutover-plan";
export type {
  DeprecatedContractSignal,
  DeprecatedSignalSummary,
  CatalogDeprecatedGucOffender,
  TenantCutoverBlocker,
  TenantCutoverReadiness,
  PlatformCutoverPlan,
  PlatformCutoverApplyRequest,
  PlatformCutoverReceipt,
  PlatformRetireLegacyKeysProjectOutcome,
  PlatformRetireLegacyKeysReceipt,
} from "./platform-cutover-plan";
