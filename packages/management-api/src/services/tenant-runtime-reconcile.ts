import type { ActiveDataPlane } from "../utils/project-routing";
import type { AuthRuntimeMode } from "./auth-runtime.service";
import type {
  PostrustPoolReconcileResult,
  PostrustSpecMigrationTarget,
} from "./postrust-pool-reconcile";
import type {
  PostrustRuntimeSnapshot,
  PostrustRuntimeStatus,
  RuntimeDesiredState,
} from "./tenant-runtime.service";

export type ReconcilableRuntimeComponent = "postrust" | "gotrue" | "dataplane";

export interface ReconcileTenantRuntimesOptions {
  refs?: string[];
  components?: ReconcilableRuntimeComponent[];
  dryRun?: boolean;
  forceRestart?: boolean;
  canaryCount?: number;
  concurrency?: number;
  soakMs?: number;
  maxFailures?: number;
}

export type TenantRuntimeReconcileItemOutcome =
  | "in_sync"
  | "would_reconcile"
  | "stopped"
  | "started"
  | "updated"
  | "rolled_back"
  | "aborted"
  | "failed";

export interface TenantRuntimeReconcileItem {
  ref: string;
  phase: "cleanup" | "canary" | "rolling";
  outcome: TenantRuntimeReconcileItemOutcome;
  drift_reasons: string[];
  actions: string[];
  error: string | null;
}

export interface TenantRuntimeReconcileReport {
  schema: "supacloud.system.runtime-reconcile.v1";
  dry_run: boolean;
  force_restart: boolean;
  aborted: boolean;
  abort_reason: string | null;
  checked: number;
  drifted: number;
  in_sync: number;
  stopped: number;
  started: number;
  updated: number;
  rolled_back: number;
  skipped: number;
  errors: number;
  host_spec_sha256: string | null;
  items: TenantRuntimeReconcileItem[];
}

export interface ObservedGotrueHealth {
  active: boolean;
  actual: "running" | "stopped" | "starting" | "error";
  health: "healthy" | "unhealthy" | "unknown";
}

export interface ObservedDataPlaneHealth {
  configured: boolean;
  desired: RuntimeDesiredState;
  actual: "running" | "stopped" | "starting" | "error";
  health: "healthy" | "unhealthy" | "unknown";
  activeDataPlane?: ActiveDataPlane;
}

export interface TenantRuntimeReconcileOperations {
  listProjects: () => Promise<Record<string, unknown>[]>;
  listManagedUnitRefs: () => Promise<string[]>;
  authMode: (ref: string, projectConfig: unknown) => AuthRuntimeMode | "external";
  desiredPostrustState: (project: Record<string, unknown>) => RuntimeDesiredState;
  preparePostrustHost: (dryRun: boolean) => Promise<string | null>;
  beginPostrustMigrationSweep: (hostSpecSha256: string | null) => PostrustSpecMigrationTarget | null;
  canAttemptPostrustMigration: (
    target: PostrustSpecMigrationTarget | null,
    forceRestart: boolean,
  ) => boolean;
  recordPostrustMigrationFailure: (target: PostrustSpecMigrationTarget | null) => void;
  stopOrphanRuntime: (ref: string) => Promise<void>;
  pauseInactiveProject: (ref: string, includeDataPlane: boolean) => Promise<void>;
  statusPostrust: (ref: string) => Promise<PostrustRuntimeStatus>;
  inspectPostrustSnapshot: (ref: string) => Promise<PostrustRuntimeSnapshot | null>;
  pausePostrust: (ref: string) => Promise<PostrustRuntimeStatus>;
  resumePostrust: (ref: string) => Promise<PostrustRuntimeStatus>;
  reconcilePostrustConfig: (
    ref: string,
    options: { forceRestart: boolean },
  ) => Promise<PostrustPoolReconcileResult>;
  recordPostrustReconciled: (
    ref: string,
    desired: RuntimeDesiredState,
    status: PostrustRuntimeStatus,
    overrideError?: string | null,
  ) => Promise<void>;
  recordPostrustFailure: (ref: string, error: unknown) => Promise<void>;
  observeGotrue: (ref: string) => Promise<ObservedGotrueHealth>;
  pauseGotrue: (ref: string) => Promise<void>;
  repairOrRestartGotrue: (ref: string, mode: "repair" | "restart") => Promise<void>;
  observeDataPlane: (ref: string, projectConfig: unknown) => Promise<ObservedDataPlaneHealth>;
  controlDataPlane: (ref: string, action: "start" | "restart" | "stop") => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

interface ActiveTenantPlan {
  driftReasons: string[];
  plannedActions: string[];
  postrustStatus: PostrustRuntimeStatus | null;
  postrustNeedsResume: boolean;
  postrustNeedsConfigReconcile: boolean;
  postrustNeedsSpecRestart: boolean;
  gotrueSharedCleanup: boolean;
  gotrueNeedsStartOrRestart: boolean;
  gotrueForceRestart: boolean;
  dataplaneAction: "start" | "restart" | "stop" | null;
}

async function buildActiveTenantPlan(
  ref: string,
  project: Record<string, unknown>,
  components: ReadonlySet<ReconcilableRuntimeComponent>,
  forceRestart: boolean,
  ops: TenantRuntimeReconcileOperations,
): Promise<ActiveTenantPlan> {
  const driftReasons: string[] = [];
  const plannedActions: string[] = [];
  let postrustStatus: PostrustRuntimeStatus | null = null;
  let postrustNeedsResume = false;
  let postrustNeedsConfigReconcile = false;
  let postrustNeedsSpecRestart = false;
  let gotrueSharedCleanup = false;
  let gotrueNeedsStartOrRestart = false;
  let gotrueForceRestart = false;
  let dataplaneAction: "start" | "restart" | "stop" | null = null;

  if (components.has("postrust")) {
    postrustStatus = await ops.statusPostrust(ref);
    if (postrustStatus.health !== "healthy") {
      driftReasons.push("postrust_unhealthy");
      plannedActions.push("resume_postrust");
      postrustNeedsResume = true;
    } else {
      const snapshot = await ops.inspectPostrustSnapshot(ref);
      if (forceRestart) {
        driftReasons.push("force_restart");
        plannedActions.push("reconcile_postrust_spec");
        postrustNeedsConfigReconcile = true;
        postrustNeedsSpecRestart = true;
      } else if (snapshot === null) {
        postrustNeedsConfigReconcile = true;
      } else if (snapshot.attestationState !== "loaded" || snapshot.matchesDesired !== true) {
        const reasons = snapshot.driftReasons && snapshot.driftReasons.length > 0
          ? snapshot.driftReasons
          : [`postrust_${snapshot.attestationState}`];
        driftReasons.push(...reasons);
        plannedActions.push("reconcile_postrust_spec");
        postrustNeedsConfigReconcile = true;
        postrustNeedsSpecRestart = reasons.some((reason) => reason !== "config_revision_mismatch");
      }
    }
  }

  if (components.has("gotrue")) {
    const mode = ops.authMode(ref, project["config"]);
    const gotrue = await ops.observeGotrue(ref);
    if (mode === "shared") {
      if (gotrue.active) {
        driftReasons.push("shared_auth_local_gotrue_active");
        plannedActions.push("stop_shared_local_gotrue");
        gotrueSharedCleanup = true;
      }
    } else if (mode !== "external") {
      if (!gotrue.active || gotrue.health !== "healthy") {
        driftReasons.push("gotrue_unhealthy");
        plannedActions.push("repair_gotrue");
        gotrueNeedsStartOrRestart = true;
      } else if (forceRestart) {
        if (!driftReasons.includes("force_restart")) driftReasons.push("force_restart");
        plannedActions.push("restart_gotrue");
        gotrueNeedsStartOrRestart = true;
        gotrueForceRestart = true;
      }
    }
  }

  if (components.has("dataplane")) {
    const dp = await ops.observeDataPlane(ref, project["config"]);
    if (dp.configured) {
      if (dp.desired === "running") {
        if (dp.actual !== "running" || dp.health !== "healthy") {
          driftReasons.push("dataplane_unhealthy");
          plannedActions.push("start_dataplane");
          dataplaneAction = "start";
        } else if (forceRestart) {
          if (!driftReasons.includes("force_restart")) driftReasons.push("force_restart");
          plannedActions.push("restart_dataplane");
          dataplaneAction = "restart";
        }
      } else if (dp.actual !== "stopped") {
        driftReasons.push("dataplane_unexpectedly_active");
        plannedActions.push("stop_dataplane");
        dataplaneAction = "stop";
      }
    }
  }

  return {
    driftReasons,
    plannedActions,
    postrustStatus,
    postrustNeedsResume,
    postrustNeedsConfigReconcile,
    postrustNeedsSpecRestart,
    gotrueSharedCleanup,
    gotrueNeedsStartOrRestart,
    gotrueForceRestart,
    dataplaneAction,
  };
}

async function verifySoakedHealth(
  ref: string,
  project: Record<string, unknown>,
  components: ReadonlySet<ReconcilableRuntimeComponent>,
  ops: TenantRuntimeReconcileOperations,
): Promise<void> {
  if (components.has("postrust")) {
    const postrust = await ops.statusPostrust(ref);
    if (postrust.health !== "healthy") {
      throw new Error(`Postrust failed canary soak health check (${postrust.actual})`);
    }
  }
  if (components.has("gotrue")) {
    const mode = ops.authMode(ref, project["config"]);
    if (mode !== "shared" && mode !== "external") {
      const gotrue = await ops.observeGotrue(ref);
      if (!gotrue.active || gotrue.health !== "healthy") {
        throw new Error(`GoTrue failed canary soak health check (${gotrue.actual})`);
      }
    }
  }
  if (components.has("dataplane")) {
    const dp = await ops.observeDataPlane(ref, project["config"]);
    if (dp.configured && dp.desired === "running" && (dp.actual !== "running" || dp.health !== "healthy")) {
      throw new Error(`Data plane failed canary soak health check (${dp.actual})`);
    }
  }
}

export async function executeTenantRuntimeReconciliation(
  ops: TenantRuntimeReconcileOperations,
  options: ReconcileTenantRuntimesOptions = {},
): Promise<TenantRuntimeReconcileReport> {
  const dryRun = options.dryRun === true;
  const forceRestart = options.forceRestart === true;
  const components = new Set<ReconcilableRuntimeComponent>(
    options.components && options.components.length > 0
      ? options.components
      : ["postrust", "gotrue"],
  );
  const concurrency = Math.min(4, Math.max(1, Math.trunc(options.concurrency ?? 1)));
  const canaryCount = Math.max(0, Math.trunc(options.canaryCount ?? 1));
  const soakMs = Math.max(0, Math.min(30_000, Math.trunc(options.soakMs ?? 0)));
  const maxFailures = Math.max(1, Math.trunc(options.maxFailures ?? 1));
  const sleep = ops.sleep ?? ((ms: number) => Bun.sleep(ms));

  const projects = await ops.listProjects();
  const projectByRef = new Map<string, Record<string, unknown>>(
    projects.map((project) => [String(project["ref"]), project]),
  );
  const projectStatus = new Map<string, string>(
    projects.map((project) => [String(project["ref"]), String(project["status"] || "")]),
  );

  const discoveredRefs = new Set<string>();
  if (options.refs && options.refs.length > 0) {
    for (const requestedRef of options.refs) {
      const trimmed = requestedRef.trim();
      if (trimmed) discoveredRefs.add(trimmed);
    }
  } else {
    for (const unitRef of await ops.listManagedUnitRefs()) {
      discoveredRefs.add(unitRef);
    }
    for (const project of projects) {
      discoveredRefs.add(String(project["ref"]));
    }
  }

  let drifted = 0;
  let inSync = 0;
  let stopped = 0;
  let started = 0;
  let updated = 0;
  let rolledBack = 0;
  let skipped = 0;
  let errors = 0;
  let aborted = false;
  let abortReason: string | null = null;
  const items: TenantRuntimeReconcileItem[] = [];
  const activeRunningRefs: string[] = [];

  for (const ref of discoveredRefs) {
    const status = projectStatus.get(ref);
    const project = projectByRef.get(ref);

    try {
      if (!project) {
        drifted++;
        if (dryRun) {
          items.push({
            ref,
            phase: "cleanup",
            outcome: "would_reconcile",
            drift_reasons: ["orphan_runtime_unit"],
            actions: ["stop_runtime"],
            error: null,
          });
          continue;
        }
        await ops.stopOrphanRuntime(ref);
        stopped++;
        items.push({
          ref,
          phase: "cleanup",
          outcome: "stopped",
          drift_reasons: ["orphan_runtime_unit"],
          actions: ["stop_runtime"],
          error: null,
        });
        continue;
      }

      if (status !== "active" && status !== "creating") {
        drifted++;
        if (dryRun) {
          items.push({
            ref,
            phase: "cleanup",
            outcome: "would_reconcile",
            drift_reasons: ["project_not_active"],
            actions: ["pause_project_runtime", "pause_gotrue"],
            error: null,
          });
          continue;
        }
        await ops.pauseInactiveProject(ref, components.has("dataplane"));
        stopped++;
        items.push({
          ref,
          phase: "cleanup",
          outcome: "stopped",
          drift_reasons: ["project_not_active"],
          actions: ["pause_project_runtime", "pause_gotrue"],
          error: null,
        });
        continue;
      }

      if (status === "creating") {
        inSync++;
        items.push({
          ref,
          phase: "cleanup",
          outcome: "in_sync",
          drift_reasons: [],
          actions: [],
          error: null,
        });
        continue;
      }

      const desired = ops.desiredPostrustState(project);
      if (desired === "stopped") {
        const cleanupReasons: string[] = [];
        const cleanupActions: string[] = [];
        let postrustActual: PostrustRuntimeStatus | null = null;
        if (components.has("postrust")) {
          postrustActual = await ops.statusPostrust(ref);
          if (postrustActual.actual !== "stopped") {
            cleanupReasons.push("postrust_unexpectedly_active");
            cleanupActions.push("pause_postrust");
          }
        }
        const gotrueObserved = components.has("gotrue")
          ? await ops.observeGotrue(ref)
          : { active: false, actual: "stopped" as const, health: "unknown" as const };
        if (gotrueObserved.active) {
          cleanupReasons.push("gotrue_unexpectedly_active");
          cleanupActions.push("pause_gotrue");
        }
        if (cleanupReasons.length === 0) {
          inSync++;
          if (!dryRun && postrustActual) {
            await ops.recordPostrustReconciled(ref, "stopped", postrustActual, null);
            updated++;
          }
          items.push({
            ref,
            phase: "cleanup",
            outcome: "in_sync",
            drift_reasons: [],
            actions: [],
            error: null,
          });
          continue;
        }
        drifted++;
        if (dryRun) {
          items.push({
            ref,
            phase: "cleanup",
            outcome: "would_reconcile",
            drift_reasons: cleanupReasons,
            actions: cleanupActions,
            error: null,
          });
          continue;
        }
        if (postrustActual && postrustActual.actual !== "stopped") {
          await ops.pausePostrust(ref);
        }
        if (gotrueObserved.active) {
          await ops.pauseGotrue(ref);
        }
        stopped++;
        items.push({
          ref,
          phase: "cleanup",
          outcome: "stopped",
          drift_reasons: cleanupReasons,
          actions: cleanupActions,
          error: null,
        });
        continue;
      }

      activeRunningRefs.push(ref);
    } catch (error: unknown) {
      errors++;
      if (!dryRun && status) {
        await ops.recordPostrustFailure(ref, error).catch(() => {});
      }
      items.push({
        ref,
        phase: "cleanup",
        outcome: "failed",
        drift_reasons: [],
        actions: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  activeRunningRefs.sort((left, right) => {
    const leftOwner = ops.authMode(left, projectByRef.get(left)?.["config"]) === "owner" ? 1 : 0;
    const rightOwner = ops.authMode(right, projectByRef.get(right)?.["config"]) === "owner" ? 1 : 0;
    return leftOwner - rightOwner;
  });

  let hostSpecSha256: string | null = null;
  let migrationTarget: PostrustSpecMigrationTarget | null = null;
  if (activeRunningRefs.length > 0 && components.has("postrust")) {
    try {
      hostSpecSha256 = await ops.preparePostrustHost(dryRun);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      aborted = true;
      abortReason = `Host Postrust runtime preflight failed: ${message}`;
      errors++;
      for (const ref of activeRunningRefs) {
        skipped++;
        items.push({
          ref,
          phase: "rolling",
          outcome: "aborted",
          drift_reasons: [],
          actions: [],
          error: abortReason,
        });
      }
      return {
        schema: "supacloud.system.runtime-reconcile.v1",
        dry_run: dryRun,
        force_restart: forceRestart,
        aborted,
        abort_reason: abortReason,
        checked: discoveredRefs.size,
        drifted,
        in_sync: inSync,
        stopped,
        started,
        updated,
        rolled_back: rolledBack,
        skipped,
        errors,
        host_spec_sha256: hostSpecSha256,
        items,
      };
    }
    migrationTarget = ops.beginPostrustMigrationSweep(hostSpecSha256);
  }

  type PendingEntry = {
    ref: string;
    project: Record<string, unknown>;
    plan: ActiveTenantPlan;
  };
  const pendingActive: PendingEntry[] = [];

  for (const ref of activeRunningRefs) {
    const project = projectByRef.get(ref)!;
    try {
      const plan = await buildActiveTenantPlan(ref, project, components, forceRestart, ops);
      const hasSilentConfigCheck =
        plan.driftReasons.length === 0 && plan.postrustNeedsConfigReconcile;
      if (plan.driftReasons.length === 0 && !hasSilentConfigCheck) {
        inSync++;
        if (!dryRun && plan.postrustStatus) {
          await ops.recordPostrustReconciled(ref, "running", plan.postrustStatus, null);
          updated++;
        }
        items.push({
          ref,
          phase: "rolling",
          outcome: "in_sync",
          drift_reasons: [],
          actions: [],
          error: null,
        });
        continue;
      }
      if (plan.driftReasons.length > 0) {
        drifted++;
      }
      if (dryRun) {
        if (plan.driftReasons.length === 0) {
          inSync++;
          items.push({
            ref,
            phase: "rolling",
            outcome: "in_sync",
            drift_reasons: [],
            actions: [],
            error: null,
          });
        } else {
          const phase = pendingActive.length < canaryCount ? "canary" : "rolling";
          pendingActive.push({ ref, project, plan });
          items.push({
            ref,
            phase,
            outcome: "would_reconcile",
            drift_reasons: plan.driftReasons,
            actions: plan.plannedActions,
            error: null,
          });
        }
        continue;
      }
      pendingActive.push({ ref, project, plan });
    } catch (error: unknown) {
      errors++;
      if (!dryRun) {
        await ops.recordPostrustFailure(ref, error).catch(() => {});
      }
      items.push({
        ref,
        phase: "rolling",
        outcome: "failed",
        drift_reasons: [],
        actions: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (dryRun || pendingActive.length === 0) {
    return {
      schema: "supacloud.system.runtime-reconcile.v1",
      dry_run: dryRun,
      force_restart: forceRestart,
      aborted,
      abort_reason: abortReason,
      checked: discoveredRefs.size,
      drifted,
      in_sync: inSync,
      stopped,
      started,
      updated,
      rolled_back: rolledBack,
      skipped,
      errors,
      host_spec_sha256: hostSpecSha256,
      items,
    };
  }

  let waveFailures = 0;
  const executeActiveItem = async (
    entry: PendingEntry,
    phase: "canary" | "rolling",
  ): Promise<TenantRuntimeReconcileItem> => {
    const { ref, project, plan } = entry;
    const executedActions: string[] = [];
    let itemStarted = false;
    let itemUpdated = false;
    let postrustPoolError: string | null = null;
    let actualPostrust = plan.postrustStatus;

    try {
      if (components.has("postrust")) {
        if (plan.postrustNeedsResume) {
          actualPostrust = await ops.resumePostrust(ref);
          executedActions.push("resume_postrust");
          started++;
          itemStarted = true;
        }
        if (
          (plan.postrustNeedsConfigReconcile || plan.postrustNeedsResume)
          && actualPostrust?.health === "healthy"
        ) {
          if (!ops.canAttemptPostrustMigration(migrationTarget, forceRestart)) {
            skipped++;
            return {
              ref,
              phase,
              outcome: "aborted",
              drift_reasons: plan.driftReasons,
              actions: executedActions,
              error: "Postrust spec migration gate is open due to a recent failure",
            };
          }
          let poolReconcile: PostrustPoolReconcileResult;
          try {
            poolReconcile = await ops.reconcilePostrustConfig(ref, {
              forceRestart: plan.postrustNeedsSpecRestart && !itemStarted,
            });
          } catch (error: unknown) {
            ops.recordPostrustMigrationFailure(migrationTarget);
            throw error;
          }
          if (poolReconcile.state === "updated") {
            executedActions.push("reconcile_postrust_spec");
            actualPostrust = await ops.statusPostrust(ref);
            itemUpdated = true;
          } else if (poolReconcile.state === "rolled_back") {
            ops.recordPostrustMigrationFailure(migrationTarget);
            actualPostrust = await ops.statusPostrust(ref);
            postrustPoolError = poolReconcile.error;
            rolledBack++;
            waveFailures++;
          }
        }
      }

      if (components.has("gotrue")) {
        if (plan.gotrueSharedCleanup) {
          await ops.pauseGotrue(ref);
          executedActions.push("stop_shared_local_gotrue");
          itemUpdated = true;
        } else if (plan.gotrueNeedsStartOrRestart) {
          await ops.repairOrRestartGotrue(
            ref,
            plan.gotrueForceRestart ? "restart" : "repair",
          );
          executedActions.push(plan.gotrueForceRestart ? "restart_gotrue" : "repair_gotrue");
          if (plan.gotrueForceRestart) itemUpdated = true;
          else {
            started++;
            itemStarted = true;
          }
        }
      }

      if (components.has("dataplane") && plan.dataplaneAction) {
        await ops.controlDataPlane(ref, plan.dataplaneAction);
        if (plan.dataplaneAction === "start") {
          executedActions.push("start_dataplane");
          started++;
          itemStarted = true;
        } else if (plan.dataplaneAction === "restart") {
          executedActions.push("restart_dataplane");
          itemUpdated = true;
        } else {
          executedActions.push("stop_dataplane");
          stopped++;
        }
      }

      if (actualPostrust) {
        await ops.recordPostrustReconciled(ref, "running", actualPostrust, postrustPoolError);
        updated++;
      } else if (itemUpdated) {
        updated++;
      }

      if (postrustPoolError) {
        return {
          ref,
          phase,
          outcome: "rolled_back",
          drift_reasons: plan.driftReasons,
          actions: executedActions,
          error: postrustPoolError,
        };
      }

      if (phase === "canary" && soakMs > 0 && (itemStarted || itemUpdated)) {
        await sleep(soakMs);
        await verifySoakedHealth(ref, project, components, ops);
      }

      if (plan.driftReasons.length === 0 && !itemStarted && !itemUpdated) {
        inSync++;
        return {
          ref,
          phase,
          outcome: "in_sync",
          drift_reasons: [],
          actions: [],
          error: null,
        };
      }

      return {
        ref,
        phase,
        outcome: itemStarted ? "started" : "updated",
        drift_reasons: plan.driftReasons,
        actions: executedActions,
        error: null,
      };
    } catch (error: unknown) {
      errors++;
      waveFailures++;
      if (components.has("postrust")) {
        ops.recordPostrustMigrationFailure(migrationTarget);
      }
      await ops.recordPostrustFailure(ref, error).catch(() => {});
      return {
        ref,
        phase,
        outcome: "failed",
        drift_reasons: plan.driftReasons,
        actions: executedActions,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const effectiveCanaryCount = Math.min(canaryCount, pendingActive.length);
  const canaryBatch = pendingActive.slice(0, effectiveCanaryCount);
  const rollingBatch = pendingActive.slice(effectiveCanaryCount);

  for (let idx = 0; idx < canaryBatch.length; idx++) {
    const entry = canaryBatch[idx];
    if (!entry) break;
    const result = await executeActiveItem(entry, "canary");
    items.push(result);
    if (result.outcome === "failed" || result.outcome === "rolled_back" || result.outcome === "aborted") {
      aborted = true;
      abortReason = `Canary reconciliation ${result.outcome} on ${entry.ref}`
        + (result.error ? `: ${result.error}` : "");
      for (const skippedCanary of canaryBatch.slice(idx + 1)) {
        skipped++;
        items.push({
          ref: skippedCanary.ref,
          phase: "canary",
          outcome: "aborted",
          drift_reasons: skippedCanary.plan.driftReasons,
          actions: [],
          error: abortReason,
        });
      }
      break;
    }
  }

  if (aborted) {
    for (const remaining of rollingBatch) {
      skipped++;
      items.push({
        ref: remaining.ref,
        phase: "rolling",
        outcome: "aborted",
        drift_reasons: remaining.plan.driftReasons,
        actions: [],
        error: abortReason,
      });
    }
  } else if (rollingBatch.length > 0) {
    const rollingResults = new Array<TenantRuntimeReconcileItem>(rollingBatch.length);
    let cursor = 0;
    const workerCount = Math.min(concurrency, rollingBatch.length);
    const runWorker = async (): Promise<void> => {
      while (true) {
        const index = cursor;
        cursor += 1;
        const entry = rollingBatch[index];
        if (!entry) return;
        if (aborted) {
          skipped++;
          rollingResults[index] = {
            ref: entry.ref,
            phase: "rolling",
            outcome: "aborted",
            drift_reasons: entry.plan.driftReasons,
            actions: [],
            error: abortReason,
          };
          continue;
        }
        const result = await executeActiveItem(entry, "rolling");
        rollingResults[index] = result;
        if (
          (result.outcome === "failed" || result.outcome === "rolled_back")
          && waveFailures >= maxFailures
          && !aborted
        ) {
          aborted = true;
          abortReason = `Rolling wave reached failure threshold (${waveFailures}/${maxFailures}) on ${entry.ref}`
            + (result.error ? `: ${result.error}` : "");
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    for (const result of rollingResults) {
      if (result) items.push(result);
    }
  }

  return {
    schema: "supacloud.system.runtime-reconcile.v1",
    dry_run: dryRun,
    force_restart: forceRestart,
    aborted,
    abort_reason: abortReason,
    checked: discoveredRefs.size,
    drifted,
    in_sync: inSync,
    stopped,
    started,
    updated,
    rolled_back: rolledBack,
    skipped,
    errors,
    host_spec_sha256: hostSpecSha256,
    items,
  };
}
