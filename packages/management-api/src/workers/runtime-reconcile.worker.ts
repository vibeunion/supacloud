import { logger } from "../utils/logger";
import {
    tenantRuntimeService,
    type ReconcileTenantRuntimesOptions,
    type TenantRuntimeReconcileReport,
} from "../services/tenant-runtime.service";

const RECONCILE_INTERVAL_MS = Number(process.env.RUNTIME_RECONCILE_INTERVAL_MS || 10 * 60 * 1000);
const INITIAL_DELAY_MS = Number(process.env.RUNTIME_RECONCILE_INITIAL_DELAY_MS || 60 * 1000);

let reconcileTimer: Timer | null = null;
let initialDelayTimer: Timer | null = null;
let periodicReconciliationInFlight: Promise<void> | null = null;
let mutatingReconcileChain: Promise<void> = Promise.resolve();
let activeMutatingReconcileCount = 0;

export function isRuntimeReconciliationInFlight(): boolean {
    return activeMutatingReconcileCount > 0;
}

export async function executeCoordinatedRuntimeReconcile(
    options: ReconcileTenantRuntimesOptions = {},
): Promise<TenantRuntimeReconcileReport> {
    if (options.dryRun === true) {
        return tenantRuntimeService.reconcileTenantRuntimes(options);
    }

    const predecessor = mutatingReconcileChain;
    let releaseMutex: () => void = () => {};
    const currentGate = new Promise<void>((resolve) => {
        releaseMutex = resolve;
    });
    mutatingReconcileChain = predecessor.then(() => currentGate);
    activeMutatingReconcileCount += 1;

    await predecessor;
    try {
        return await tenantRuntimeService.reconcileTenantRuntimes(options);
    } finally {
        activeMutatingReconcileCount = Math.max(0, activeMutatingReconcileCount - 1);
        releaseMutex();
    }
}

async function performRuntimeReconciliation(): Promise<void> {
    try {
        const report = await executeCoordinatedRuntimeReconcile({
            components: ["postrust", "gotrue"],
            dryRun: false,
            forceRestart: false,
            canaryCount: 1,
            concurrency: 1,
            soakMs: 0,
            maxFailures: 1,
        });
        const stats = {
            checked: report.checked,
            stopped: report.stopped,
            started: report.started,
            updated: report.updated,
            errors: report.errors,
        };
        if (stats.stopped > 0 || stats.started > 0 || stats.updated > 0 || stats.errors > 0) {
            logger.info("[RuntimeReconcile] Completed", stats);
        } else {
            logger.debug("[RuntimeReconcile] No runtime drift detected", stats);
        }
    } catch (error: unknown) {
        logger.warn("[RuntimeReconcile] Reconciliation failed", {
            error: error instanceof Error ? error.message : String(error),
        });
    }
}

export function runRuntimeReconciliation(): Promise<void> {
    if (periodicReconciliationInFlight) return periodicReconciliationInFlight;
    if (activeMutatingReconcileCount > 0) {
        return mutatingReconcileChain;
    }

    const run = performRuntimeReconciliation().finally(() => {
        if (periodicReconciliationInFlight === run) periodicReconciliationInFlight = null;
    });
    periodicReconciliationInFlight = run;
    return run;
}

export function startRuntimeReconcileWorker(): void {
    if (reconcileTimer) return;

    logger.info(`[RuntimeReconcile] Worker started (interval: ${RECONCILE_INTERVAL_MS}ms)`);

    initialDelayTimer = setTimeout(() => {
        initialDelayTimer = null;
        void runRuntimeReconciliation();
    }, INITIAL_DELAY_MS);

    reconcileTimer = setInterval(() => {
        void runRuntimeReconciliation();
    }, RECONCILE_INTERVAL_MS);
}

export function stopRuntimeReconcileWorker(): void {
    if (!reconcileTimer) return;

    clearInterval(reconcileTimer);
    if (initialDelayTimer) clearTimeout(initialDelayTimer);
    initialDelayTimer = null;
    reconcileTimer = null;
    logger.info("[RuntimeReconcile] Worker stopped");
}
