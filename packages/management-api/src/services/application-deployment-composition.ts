import { getProjectDb, resolveDbName, sql } from "../db";
import { getAuthRuntimeDescriptor } from "./auth-runtime.service";
import { rustOpsdService } from "./rust-opsd.service";
import {
  ApplicationDeploymentService,
  type ApplicationDeploymentDependencies,
} from "./application-deployment";
import { createApplicationRoutes } from "../routes/applications";
import { createWorkspaceReleaseRoutes } from "../routes/workspace-releases";
import { ApplicationDeploymentEvidenceStorage } from "./application-deployment-evidence";
import { ApplicationDeploymentEvidenceObserver } from "./application-deployment-evidence-observer";
import { ApplicationActiveStorage } from "./application-active-storage";
import { ApplicationConfigurations } from "./application-configuration";
import { ApplicationMigrations } from "./application-migrations";
import { ApplicationReadiness } from "./application-readiness";
import { ApplicationReleaseStorage } from "./application-release-storage";
import { ApplicationSystemdRuntime } from "./application-runtime";
import { ApplicationRuntimeAllocations } from "./application-runtime-allocation";
import { ApplicationRuntimeFiles } from "./application-runtime-files";
import { createApplicationCompatibilityVerifier } from "./application-compatibility";
import { createApplicationWorkerRetirementChecks } from "./application-worker-retirement";
import { ApplicationPreviewService } from "./application-preview.service";
import {
  createApplicationPreviewCleanupChecks, createPreviewReclaimAudit, previewBranches, previewFunctionIsolation, previewSecrets,
} from "./application-preview-cleanup";
import { withApplicationProjectLifecycle } from "./application-lifecycle-lock";
import { StorageService } from "./storage.service";
import { createApplicationPreviewReadiness } from "./application-preview-readiness";
import { ApplicationPromotionExecutor } from "./application-promotion-executor";
import { ApplicationPromotionReconciler } from "./application-promotion-reconciler";
import { ApplicationPromotions } from "./application-promotion";
import { applicationActivationMutations } from "./application-activation";
import { ApplicationReleaseTransfers } from "./application-release-transfer";
import { createApplicationSmokeVerifier } from "./application-smoke";
import { ApplicationDeployPlans } from "./application-deploy-plan";
import { ApplicationDeploymentOrchestrator } from "./application-deployment-orchestrator";
import { frontendReleaseService } from "./frontend-release.service";
import { tenantRuntimeService } from "./tenant-runtime.service";
import { provisionApplicationWorkerQueues } from "./application-worker-queues";

type CompatibilityInput = Parameters<
  NonNullable<ApplicationDeploymentDependencies["verifyCompatibility"]>
>[0];

function throwCompatibility(code: string): never {
  throw new Error(code);
}

/** Platform liveness preflight only; application schema and binding compatibility remain separate. */
export async function verifyApplicationPlatformAvailability(
  input: CompatibilityInput,
): Promise<void> {
  const projectRef = input.runtime.release.project_ref;
  const [project] = await sql`
    SELECT ref, status, db_name
    FROM projects
    WHERE ref = ${projectRef} AND deleted_at IS NULL
    LIMIT 1
  `;
  if (!project) throwCompatibility("APPLICATION_PROJECT_NOT_FOUND");
  if (String(project.status).toLowerCase() !== "active") {
    throwCompatibility("APPLICATION_PROJECT_RUNTIME_NOT_ACTIVE");
  }

  if (!input.migrations.ledger_compatible || !input.migrations.project_migrations_applied) {
    throwCompatibility("APPLICATION_MIGRATIONS_NOT_COMPATIBLE");
  }
  const targetNames = input.runtime.release.targets.map(target => target.name).sort();
  const environmentNames = Object.keys(input.environment).sort();
  if (targetNames.join("\0") !== environmentNames.join("\0")) {
    throwCompatibility("APPLICATION_RUNTIME_ENVIRONMENT_MISMATCH");
  }

  const runtime = await (await import("./tenant-runtime.service")).tenantRuntimeService.checkStatus(projectRef);
  if (runtime.status !== "running" || runtime.health !== "healthy") {
    throwCompatibility("APPLICATION_TENANT_RUNTIME_NOT_READY");
  }

  const postrust = await (await import("./tenant-runtime.service"))
    .tenantRuntimeService.statusPostrust(projectRef);
  if (postrust.health !== "healthy" || postrust.actual !== "running") {
    throwCompatibility("APPLICATION_POSTRUST_NOT_READY");
  }

  const auth = getAuthRuntimeDescriptor(projectRef);
  if (auth.authority_project_ref !== projectRef) {
    const [authority] = await sql`
      SELECT ref, status
      FROM projects
      WHERE ref = ${auth.authority_project_ref} AND deleted_at IS NULL
      LIMIT 1
    `;
    if (!authority || String(authority.status).toLowerCase() !== "active") {
      throwCompatibility("APPLICATION_AUTHORITY_PROJECT_NOT_READY");
    }
  }

  const databaseName = String(project.db_name || await resolveDbName(projectRef));
  const [identity] = await getProjectDb(databaseName)`
    SELECT 1 AS probe, current_database() AS database_name, current_user AS database_user
  `;
  if (!identity || Number(identity.probe) !== 1
    || String(identity.database_name) !== databaseName || !identity.database_user) {
    throwCompatibility("APPLICATION_PROJECT_DATABASE_NOT_READY");
  }
}

const verifyApplicationCompatibility = createApplicationCompatibilityVerifier();

/** Platform availability and a fresh operator-owned application probe are both mandatory. */
export async function verifyDefaultApplicationCompatibility(
  input: CompatibilityInput,
): Promise<void> {
  await verifyApplicationPlatformAvailability(input);
  await verifyApplicationCompatibility(input);
}

export function createDefaultApplicationRouteComposition(
  verifyCompatibility?: ApplicationDeploymentDependencies["verifyCompatibility"],
) {
  const verifier = verifyCompatibility ?? verifyDefaultApplicationCompatibility;
  const storage = new ApplicationReleaseStorage();
  const configurations = new ApplicationConfigurations();
  const active = new ApplicationActiveStorage();
  const migrations = new ApplicationMigrations({ storage });
  const readiness = new ApplicationReadiness();
  const allocations = new ApplicationRuntimeAllocations();
  const runtime = new ApplicationSystemdRuntime();
  const files = new ApplicationRuntimeFiles(storage);
  const evidence = new ApplicationDeploymentEvidenceStorage();
  const evidenceObserver = new ApplicationDeploymentEvidenceObserver({
    active, readiness, migrations, releases: storage,
  });
  const transfers = new ApplicationReleaseTransfers(storage);
  const promotions = new ApplicationPromotions({
    storage, transfers, active, configurations, migrations, readiness, evidence,
    mutations: applicationActivationMutations,
  });
  const deployPlans = new ApplicationDeployPlans({
    releases: storage, active, readiness, migrations,
  });

  const dependencies: ApplicationDeploymentDependencies = {
    withProjectLifecycle: withApplicationProjectLifecycle,
    verifyCompatibility: verifyCompatibility === undefined ? verifier : async input => {
      await verifyApplicationPlatformAvailability(input);
      await verifier(input);
    },
    storage,
    configurations,
    active,
    migrations,
    readiness,
    allocations,
    ...createApplicationWorkerRetirementChecks(),
    provisionWorkerQueues: async ({ projectRef, groups }) => {
      await provisionApplicationWorkerQueues(projectRef, groups);
    },
    files,
    runtime,
    gateway: rustOpsdService.applicationDeploymentGateway,
    retirementVerifier: async ({ allocation, configuration }) => {
      const gatewayInput = { runtime: allocation.runtime, hosts: configuration.hosts };
      await runtime.requireStopped(allocation.runtime);
      await rustOpsdService.verifyApplicationGatewayRouteAbsent(gatewayInput);
    },
  };

  const deployment = new ApplicationDeploymentService(dependencies);
  const promotionExecutor = new ApplicationPromotionExecutor({
    promotions, transfers, migrations,
    releases: storage, active, evidence,
    deployment,
    verifySmoke: createApplicationSmokeVerifier(configurations),
  });
  const promotionReconciler = new ApplicationPromotionReconciler({ promotions, active, deployment });
  const deploymentOrchestrator = new ApplicationDeploymentOrchestrator({
    storage,
    configurations,
    deployPlans,
    migrations,
    deployment,
    frontends: frontendReleaseService,
    postrustStatus: ref => tenantRuntimeService.statusPostrust(ref),
  });
  const previews = new ApplicationPreviewService({
    releases: storage,
    configurations,
    smokeTest: createApplicationPreviewReadiness({ active, readiness }),
    branches: previewBranches,
    functions: previewFunctionIsolation(),
    reclaimAudit: createPreviewReclaimAudit(active),
    cleanupChecks: createApplicationPreviewCleanupChecks(active, deployment),
    storage: {
      createBucket: (ref) => StorageService.createBucket(ref),
    },
    secrets: previewSecrets,
    activate: async input => {
      const result = await deployment.activateConfigured({
        runtime: {
          release: await storage.readRelease(input.branchRef, input.applicationId, input.releaseId),
          environmentId: input.environmentId,
          activationId: input.activationId,
        },
        configurationId: input.configurationId,
        expectedActivationId: null,
        principal: { type: "master", id: "preview-provisioner" },
      });
      return { activation_id: result.activation_id };
    },
  });
  const routes = createApplicationRoutes({
    storage,
    configurations,
    active,
    migrations,
    readiness,
    evidence,
    evidenceObserver,
    deployment,
    promotions,
    transfers,
    promotionExecutor,
    promotionReconciler,
    deploymentOrchestrator,
    previews,
    retirementVerifier: dependencies.retirementVerifier,
  });
  const workspaceReleaseRoutes = createWorkspaceReleaseRoutes({
    promotionExecutor,
    promotionReconciler,
    activate: async input => {
      const release = await storage.readRelease(input.projectRef, input.applicationId, input.releaseId);
      const type = input.principal.type === "admin" || input.principal.type === "master" || input.principal.type === "project"
        ? input.principal.type : "project";
      const result = await deployment.activateConfigured({
        runtime: { release, environmentId: input.environmentId, activationId: input.activationId },
        configurationId: input.configurationId,
        expectedActivationId: input.expectedActivationId,
        principal: { type, id: input.principal.id },
      });
      return { activation_id: result.activation_id, release_id: input.releaseId };
    },
    reconcileActivation: async input => {
      const type = input.principal.type === "admin" || input.principal.type === "master" || input.principal.type === "project"
        ? input.principal.type : "project";
      const result = await deployment.reconcile({ ...input, principal: { type, id: input.principal.id } });
      return { activation_id: result.activation_id, release_id: result.release_id, mutation: { status: "succeeded" as const } };
    },
  });
  return { deployment, routes, previews, deploymentOrchestrator, workspaceReleaseRoutes };
}
