import { logger } from "../utils/logger";
import {
    gatewayService,
    reconcileCanonicalGatewayRoutes,
    type CanonicalGatewayReconcileState,
} from "../services/gateway.service";

// Caddy restarts from its durable config, which can lag behind Management state while it is
// unavailable. Recovery edges and periodic checks therefore use the same full reconciliation;
// only master, tenant/custom, hosted auth, frontend, and live read-back success marks recovery.
const HEALTH_CHECK_INTERVAL_MS = Number(process.env.GATEWAY_HEALTH_CHECK_INTERVAL_MS || 60 * 1000);
const INITIAL_DELAY_MS = Number(process.env.GATEWAY_HEALTH_CHECK_INITIAL_DELAY_MS || 30 * 1000);
const ROUTE_RECONCILE_INTERVAL_MS = Number(process.env.GATEWAY_ROUTE_RECONCILE_INTERVAL_MS || 5 * 60 * 1000);

let healthTimer: Timer | null = null;
let initialDelayTimer: Timer | null = null;

// Internal reachability state: detects "unreachable -> reachable" edge transitions. Exported only for test resets.
let lastSeenReachable = false;
let lastRouteReconcileAt = 0;
let realtimeReconcileInFlight: Promise<void> | null = null;

export function resetGatewayHealthState(): void {
    lastSeenReachable = false;
    lastRouteReconcileAt = 0;
    realtimeReconcileInFlight = null;
}

export interface HealthCheckDeps {
    reconcileAll?: () => Promise<CanonicalGatewayReconcileState>;
    reconcileRealtime?: () => Promise<void>;
    // Tests may inject clock and interval; production uses environment configuration.
    now?: () => number;
    reconcileIntervalMs?: number;
}

// Executes a health probe. Returns whether canonical reconciliation was performed in this round.
export async function runGatewayHealthCheck(deps?: HealthCheckDeps): Promise<boolean> {
    const now = deps?.now?.() ?? Date.now();
    const reconcileIntervalMs = Math.max(0, deps?.reconcileIntervalMs ?? ROUTE_RECONCILE_INTERVAL_MS);

    const reconcileRealtimeIfConfigured = async (): Promise<void> => {
        if (deps?.reconcileRealtime) {
            await deps.reconcileRealtime();
            return;
        }
        if (deps?.reconcileAll) {
            return;
        }
        if (realtimeReconcileInFlight) {
            return realtimeReconcileInFlight;
        }
        const run = (async () => {
            try {
                const { realtimeService } = await import("../services/realtime.service");
                const report = await realtimeService.reconcileTenants({ onlyMissing: true });
                if (report.created > 0 || report.failed.length > 0) {
                    logger.info("[GatewayHealth] Reconciled missing Realtime tenants", {
                        total: report.total,
                        created: report.created,
                        skipped: report.skipped,
                        failed: report.failed.length,
                    });
                }
            } catch (error: unknown) {
                logger.warn("[GatewayHealth] Realtime tenant reconciliation failed (non-fatal)", {
                    error: error instanceof Error ? error.message : String(error),
                });
            }
            try {
                const { rustOpsdService } = await import("../services/rust-opsd.service");
                await rustOpsdService.reconcileTenantsFromDatabase();
            } catch (error: unknown) {
                logger.warn("[GatewayHealth] Rust data-gateway snapshot reconciliation failed (non-fatal)", {
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        })().finally(() => {
            if (realtimeReconcileInFlight === run) realtimeReconcileInFlight = null;
        });
        realtimeReconcileInFlight = run;
        await run;
    };

    const reconcile = async (reason: "recovered" | "periodic"): Promise<boolean> => {
        const state = await (deps?.reconcileAll
            ? deps.reconcileAll()
            : reconcileCanonicalGatewayRoutes({ skipUnchanged: reason === "periodic" }));
        lastRouteReconcileAt = now;
        logger.info(`[GatewayHealth] Canonical gateway ${reason} reconciliation completed`, {
            tenants: state.tenants.updated,
            frontends: state.frontends.configured,
        });
        return true;
    };

    try {
        const reachable = await gatewayService.checkCaddyConnectivity();

        if (!reachable) {
            if (lastSeenReachable) {
                logger.warn("[GatewayHealth] Caddy Admin API became unreachable; will rebuild on recovery");
            }
            lastSeenReachable = false;
            return false;
        }

        // Recovered from unreachable (including initial startup): trigger full rebuild so latest in-memory state takes over.
        if (!lastSeenReachable) {
            logger.info("[GatewayHealth] Caddy reachable; reconciling the canonical gateway state");
            const reconciled = await reconcile("recovered");
            lastSeenReachable = true;
            await reconcileRealtimeIfConfigured();
            return reconciled;
        }

        // Caddy can stay reachable while its live config is changed out-of-band
        // (for example by a restart hook or an operator patch). Periodically
        // compare the persisted tenant routes against both live and durable config.
        if (reconcileIntervalMs === 0 || now - lastRouteReconcileAt >= reconcileIntervalMs) {
            const reconciled = await reconcile("periodic");
            await reconcileRealtimeIfConfigured();
            return reconciled;
        }

        await reconcileRealtimeIfConfigured();
        return false;
    } catch (error: unknown) {
        logger.warn("[GatewayHealth] Health check failed", {
            error: error instanceof Error ? error.message : String(error),
        });
        return false;
    }
}

export function startGatewayHealthWorker(): void {
    if (healthTimer) return;

    logger.info(`[GatewayHealth] Worker started (interval: ${HEALTH_CHECK_INTERVAL_MS}ms)`);

    initialDelayTimer = setTimeout(() => {
        initialDelayTimer = null;
        void runGatewayHealthCheck();
    }, INITIAL_DELAY_MS);

    healthTimer = setInterval(() => {
        void runGatewayHealthCheck();
    }, HEALTH_CHECK_INTERVAL_MS);

}

export function stopGatewayHealthWorker(): void {
    if (!healthTimer) return;

    clearInterval(healthTimer);
    if (initialDelayTimer) clearTimeout(initialDelayTimer);
    initialDelayTimer = null;
    healthTimer = null;
    logger.info("[GatewayHealth] Worker stopped");
}
