import { getMetrics } from './monitor.service';
import { logger } from "../utils/logger";
import { shellService } from './shell.service';
import { projectRepository } from '../repositories/project.repository';
import { normalizeProjectConfig } from '../utils/project-config';
import { gatewayService } from './gateway.service';
import {
    getScalingRuntimeLifecycle,
    recordProjectActivity,
    setScalingRuntimeLifecycleForTests,
    type ScalingRuntimeLifecycleAdapter,
} from './scale-to-zero-runtime';

export { setScalingRuntimeLifecycleForTests, type ScalingRuntimeLifecycleAdapter };

export type ComputeScalingStatus = "active" | "scaling" | "failed";
export type ReadReplicaStatus = "provisioning" | "active" | "deleting" | "deleted" | "failed";
export type ScaleToZeroState = "active" | "sleeping" | "waking";

export interface ComputeState {
    tier: string;
    status: ComputeScalingStatus;
    cpu: number;
    memory: string;
    updated_at: string;
    last_error?: string;
}

export interface ReadReplicaTelemetry {
    application_name: string;
    client_addr: string;
    state: string;
    sync_state: string;
    write_lag_ms: number | null;
    flush_lag_ms: number | null;
    replay_lag_ms: number | null;
    sent_lsn: string | null;
    replay_lsn: string | null;
    replay_lag_bytes: number | null;
}

export interface ReadReplicaRecord {
    id: string;
    ip: string;
    region: string;
    status: ReadReplicaStatus;
    created_at: string;
    updated_at: string;
    last_error?: string;
    telemetry?: ReadReplicaTelemetry;
}

export interface LiveReplicationSnapshot {
    available: boolean;
    replicas: ReadReplicaTelemetry[];
    error?: string;
}

export interface ReplicaRoutingSummary {
    strategy: "primary_only" | "read_replica_pool" | "geo_nearest";
    primary_region: string;
    healthy_replica_count: number;
    total_replica_count: number;
    max_replay_lag_ms: number | null;
    regions: string[];
}

export interface ScaleToZeroPolicy {
    enabled: boolean;
    idle_timeout_minutes: number;
    wake_on_request: boolean;
    state: ScaleToZeroState;
    last_activity_at: string | null;
    slept_at: string | null;
    updated_at: string;
}

export interface ScalingThresholds {
    cpuHigh: number;
    memHigh: number;
    qpsHigh: number;
    connectionsHigh: number;
}

const DEFAULT_THRESHOLDS: ScalingThresholds = {
    cpuHigh: 80,
    memHigh: 80,
    qpsHigh: 500,
    connectionsHigh: 100
};

const COMPUTE_TIERS: Record<string, { cpu: number; memory: string; limits: string }> = {
    micro: { cpu: 1, memory: "2g", limits: "cpu=1,mem=2g" },
    small: { cpu: 2, memory: "4g", limits: "cpu=2,mem=4g" },
    pro: { cpu: 4, memory: "8g", limits: "cpu=4,mem=8g" },
    team: { cpu: 8, memory: "16g", limits: "cpu=8,mem=16g" },
};

function nowIso(): string {
    return new Date().toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toNullableNumber(value: unknown): number | null {
    if (value === null || value === undefined || value === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : null;
}

export function normalizeScaleToZeroPolicy(config: Record<string, unknown>): ScaleToZeroPolicy {
    const raw = isRecord(config.scale_to_zero) ? config.scale_to_zero : {};
    const timeoutRaw = Number(raw.idle_timeout_minutes);
    const idleTimeoutMinutes = Number.isFinite(timeoutRaw) && timeoutRaw >= 1 && timeoutRaw <= 1440
        ? Math.floor(timeoutRaw)
        : 15;
    const state: ScaleToZeroState = raw.state === "sleeping" || raw.state === "waking" ? raw.state : "active";
    return {
        enabled: raw.enabled === true,
        idle_timeout_minutes: idleTimeoutMinutes,
        wake_on_request: raw.wake_on_request !== false,
        state,
        last_activity_at: typeof raw.last_activity_at === "string" ? raw.last_activity_at : null,
        slept_at: typeof raw.slept_at === "string" ? raw.slept_at : null,
        updated_at: typeof raw.updated_at === "string" ? raw.updated_at : nowIso(),
    };
}

export function attachReplicaTelemetry(
    replicas: readonly ReadReplicaRecord[],
    liveReplicas: readonly ReadReplicaTelemetry[],
): ReadReplicaRecord[] {
    return replicas.map((replica) => {
        const matched = liveReplicas.find(
            (live) => live.client_addr === replica.ip || live.application_name === replica.ip || live.application_name === replica.id,
        );
        return matched ? { ...replica, telemetry: matched } : { ...replica };
    });
}

export function buildReplicaRoutingSummary(
    replicas: readonly ReadReplicaRecord[],
    liveReplication: LiveReplicationSnapshot,
    primaryRegion = "local",
): ReplicaRoutingSummary {
    const activeReplicas = replicas.filter((replica) => replica.status === "active");
    const regionSet = new Set<string>([primaryRegion]);
    for (const replica of activeReplicas) {
        if (replica.region) regionSet.add(replica.region);
    }
    const lags = [
        ...replicas.map((r) => r.telemetry?.replay_lag_ms),
        ...liveReplication.replicas.map((r) => r.replay_lag_ms),
    ].filter((lag): lag is number => typeof lag === "number" && Number.isFinite(lag));

    const maxReplayLagMs = lags.length > 0 ? Math.max(...lags) : null;
    const strategy: ReplicaRoutingSummary["strategy"] = regionSet.size > 1 && activeReplicas.length > 0
        ? "geo_nearest"
        : activeReplicas.length > 0
            ? "read_replica_pool"
            : "primary_only";

    return {
        strategy,
        primary_region: primaryRegion,
        healthy_replica_count: activeReplicas.length,
        total_replica_count: replicas.length,
        max_replay_lag_ms: maxReplayLagMs,
        regions: [...regionSet],
    };
}

function normalizeComputeState(config: Record<string, unknown>): ComputeState {
    const raw = isRecord(config.compute) ? config.compute : {};
    const tier = typeof raw.tier === "string" && COMPUTE_TIERS[raw.tier] ? raw.tier : "micro";
    const spec = COMPUTE_TIERS[tier];
    return {
        tier,
        status: raw.status === "scaling" || raw.status === "failed" ? raw.status : "active",
        cpu: typeof raw.cpu === "number" ? raw.cpu : spec.cpu,
        memory: typeof raw.memory === "string" ? raw.memory : spec.memory,
        updated_at: typeof raw.updated_at === "string" ? raw.updated_at : nowIso(),
        ...(typeof raw.last_error === "string" ? { last_error: raw.last_error } : {}),
    };
}

function normalizeReadReplicas(config: Record<string, unknown>): ReadReplicaRecord[] {
    const raw = Array.isArray(config.read_replicas) ? config.read_replicas : [];
    return raw
        .filter(isRecord)
        .map((replica): ReadReplicaRecord => ({
            id: typeof replica.id === "string" ? replica.id : crypto.randomUUID(),
            ip: typeof replica.ip === "string" ? replica.ip : "",
            region: typeof replica.region === "string" ? replica.region : "local",
            status: ["provisioning", "active", "deleting", "deleted", "failed"].includes(String(replica.status))
                ? replica.status as ReadReplicaStatus
                : "provisioning",
            created_at: typeof replica.created_at === "string" ? replica.created_at : nowIso(),
            updated_at: typeof replica.updated_at === "string" ? replica.updated_at : nowIso(),
            ...(typeof replica.last_error === "string" ? { last_error: replica.last_error } : {}),
        }))
        .filter((replica) => replica.ip);
}

function assertKnownTier(tier: string) {
    const spec = COMPUTE_TIERS[tier];
    if (!spec) {
        throw new Error(`Unknown compute tier '${tier}'. Supported tiers: ${Object.keys(COMPUTE_TIERS).join(", ")}`);
    }
    return spec;
}

function assertIpAddress(ip: string): string {
    const value = ip.trim();
    if (!/^[A-Za-z0-9.:-]+$/.test(value)) {
        throw new Error("replica_ip must be an IP address or DNS-safe host");
    }
    return value;
}

export class ScalingService {
    private static inFlightWakes = new Map<string, Promise<ScaleToZeroPolicy>>();

    static listComputeTiers() {
        return Object.entries(COMPUTE_TIERS).map(([tier, spec]) => ({ tier, cpu: spec.cpu, memory: spec.memory }));
    }

    static async collectReplicationTelemetry(projectRef: string): Promise<LiveReplicationSnapshot> {
        try {
            const { getProjectDb, resolveDbName } = await import("../db");
            const dbName = await resolveDbName(projectRef);
            const db = getProjectDb(dbName);
            const rows = await db`
                SELECT
                    COALESCE(application_name, '') AS application_name,
                    COALESCE(host(client_addr), '') AS client_addr,
                    COALESCE(state, 'unknown') AS state,
                    COALESCE(sync_state, 'async') AS sync_state,
                    ROUND((EXTRACT(EPOCH FROM write_lag) * 1000)::numeric, 2)::double precision AS write_lag_ms,
                    ROUND((EXTRACT(EPOCH FROM flush_lag) * 1000)::numeric, 2)::double precision AS flush_lag_ms,
                    ROUND((EXTRACT(EPOCH FROM replay_lag) * 1000)::numeric, 2)::double precision AS replay_lag_ms,
                    sent_lsn::text AS sent_lsn,
                    replay_lsn::text AS replay_lsn,
                    CASE
                        WHEN sent_lsn IS NOT NULL AND replay_lsn IS NOT NULL
                        THEN pg_wal_lsn_diff(sent_lsn, replay_lsn)::bigint
                        ELSE NULL
                    END AS replay_lag_bytes
                FROM pg_stat_replication
                ORDER BY client_addr NULLS LAST, application_name
            ` as Array<Record<string, unknown>>;

            return {
                available: true,
                replicas: rows.map((row): ReadReplicaTelemetry => ({
                    application_name: String(row.application_name ?? ""),
                    client_addr: String(row.client_addr ?? ""),
                    state: String(row.state ?? "unknown"),
                    sync_state: String(row.sync_state ?? "async"),
                    write_lag_ms: toNullableNumber(row.write_lag_ms),
                    flush_lag_ms: toNullableNumber(row.flush_lag_ms),
                    replay_lag_ms: toNullableNumber(row.replay_lag_ms),
                    sent_lsn: typeof row.sent_lsn === "string" ? row.sent_lsn : null,
                    replay_lsn: typeof row.replay_lsn === "string" ? row.replay_lsn : null,
                    replay_lag_bytes: toNullableNumber(row.replay_lag_bytes),
                })),
            };
        } catch (err: unknown) {
            return {
                available: false,
                replicas: [],
                error: err instanceof Error ? err.message : String(err),
            };
        }
    }

    static async getScalingState(projectRef: string): Promise<{
        compute: ComputeState;
        read_replicas: ReadReplicaRecord[];
        scale_to_zero: ScaleToZeroPolicy;
        live_replication: LiveReplicationSnapshot;
        routing_summary: ReplicaRoutingSummary;
    } | null> {
        const project = await projectRepository.findByRef(projectRef);
        if (!project) return null;
        const config = normalizeProjectConfig(project.config);
        const liveReplication = await this.collectReplicationTelemetry(projectRef);
        const replicas = attachReplicaTelemetry(
            normalizeReadReplicas(config).filter((replica) => replica.status !== "deleted"),
            liveReplication.replicas,
        );
        const primaryRegion = typeof config.region === "string" && config.region ? config.region : "local";
        return {
            compute: normalizeComputeState(config),
            read_replicas: replicas,
            scale_to_zero: normalizeScaleToZeroPolicy(config),
            live_replication: liveReplication,
            routing_summary: buildReplicaRoutingSummary(replicas, liveReplication, primaryRegion),
        };
    }

    static async updateScaleToZeroPolicy(
        projectRef: string,
        patch: { enabled?: boolean; idle_timeout_minutes?: number; wake_on_request?: boolean },
    ): Promise<ScaleToZeroPolicy> {
        const project = await projectRepository.findByRef(projectRef);
        if (!project) throw new Error(`Project ${projectRef} not found`);
        const config = normalizeProjectConfig(project.config);
        const current = normalizeScaleToZeroPolicy(config);
        const nextTimeout = patch.idle_timeout_minutes !== undefined
            ? Math.max(1, Math.min(1440, Math.floor(patch.idle_timeout_minutes)))
            : current.idle_timeout_minutes;
        const next: ScaleToZeroPolicy = {
            ...current,
            enabled: patch.enabled ?? current.enabled,
            idle_timeout_minutes: nextTimeout,
            wake_on_request: patch.wake_on_request ?? current.wake_on_request,
            updated_at: nowIso(),
        };
        await this.patchScalingConfig(projectRef, { scale_to_zero: next });
        return next;
    }

    static async sleepProject(projectRef: string): Promise<ScaleToZeroPolicy> {
        const project = await projectRepository.findByRef(projectRef);
        if (!project) throw new Error(`Project ${projectRef} not found`);
        const current = normalizeScaleToZeroPolicy(normalizeProjectConfig(project.config));
        const lifecycle = getScalingRuntimeLifecycle();
        await lifecycle.setDatabaseConnectionLimit(projectRef, 0);
        await lifecycle.terminateIdleDbSessions(projectRef);
        await lifecycle.pauseTenantRuntime(projectRef);
        const timestamp = nowIso();
        const next: ScaleToZeroPolicy = {
            ...current,
            state: "sleeping",
            slept_at: timestamp,
            updated_at: timestamp,
        };
        await this.patchScalingConfig(projectRef, { scale_to_zero: next });
        return next;
    }

    static async wakeProject(projectRef: string): Promise<ScaleToZeroPolicy> {
        const existing = this.inFlightWakes.get(projectRef);
        if (existing) return existing;

        const wakePromise = (async () => {
            const project = await projectRepository.findByRef(projectRef);
            if (!project) throw new Error(`Project ${projectRef} not found`);
            const current = normalizeScaleToZeroPolicy(normalizeProjectConfig(project.config));
            const waking: ScaleToZeroPolicy = {
                ...current,
                state: "waking",
                updated_at: nowIso(),
            };
            await this.patchScalingConfig(projectRef, { scale_to_zero: waking });
            try {
                const lifecycle = getScalingRuntimeLifecycle();
                await lifecycle.setDatabaseConnectionLimit(projectRef, -1);
                await lifecycle.resumeTenantRuntime(projectRef);
                const timestamp = nowIso();
                const active: ScaleToZeroPolicy = {
                    ...waking,
                    state: "active",
                    last_activity_at: timestamp,
                    updated_at: timestamp,
                };
                await this.patchScalingConfig(projectRef, { scale_to_zero: active });
                recordProjectActivity(projectRef, Date.parse(timestamp));
                return active;
            } catch (error: unknown) {
                await this.patchScalingConfig(projectRef, {
                    scale_to_zero: {
                        ...current,
                        state: "sleeping",
                        updated_at: nowIso(),
                    },
                }).catch(() => {});
                throw error;
            }
        })().finally(() => {
            if (this.inFlightWakes.get(projectRef) === wakePromise) {
                this.inFlightWakes.delete(projectRef);
            }
        });

        this.inFlightWakes.set(projectRef, wakePromise);
        return wakePromise;
    }

    private static async patchScalingConfig(projectRef: string, patch: Record<string, unknown>) {
        const project = await projectRepository.findByRef(projectRef);
        if (!project) throw new Error(`Project ${projectRef} not found`);
        const current = normalizeProjectConfig(project.config);
        const updated = await projectRepository.updateConfig(projectRef, { ...current, ...patch });
        if (!updated) throw new Error(`Project ${projectRef} not found`);
        return normalizeProjectConfig(updated.config);
    }

    /**
     * Execute elastic scaling check for a single project
     */
    static async checkAndScale(projectRef: string): Promise<{ action: string; reason?: string }> {
        const project = await projectRepository.findByRef(projectRef);
        if (!project || project.status !== 'active') {
            return { action: 'none' };
        }

        // Default to primary node port (In Pigsty mode, primary/replica IPs may differ, simplified logic here)
        const nodeIp = 'localhost';
        const metrics = await getMetrics(nodeIp);

        // 1. Vertical scaling check (CPU/MEM)
        if (metrics.cpu_usage! > DEFAULT_THRESHOLDS.cpuHigh || metrics.mem_usage! > DEFAULT_THRESHOLDS.memHigh) {
            const reason = metrics.cpu_usage! > DEFAULT_THRESHOLDS.cpuHigh ? 'CPU load too high' : 'Memory pressure high';
            await this.verticalScale(projectRef, 'pro'); // Demo logic: upgrade to pro tier directly
            return { action: 'vertical_scale', reason };
        }

        // 2. Horizontal scaling check (QPS/Conn)
        if (metrics.qps > DEFAULT_THRESHOLDS.qpsHigh || metrics.active_connections > DEFAULT_THRESHOLDS.connectionsHigh) {
            const reason = metrics.qps > DEFAULT_THRESHOLDS.qpsHigh ? 'QPS peak too high' : 'Too many connections';
            // Simulate allocating an internal IP for replica expansion
            const nextIp = `10.0.0.${Math.floor(Math.random() * 200) + 10}`;
            await this.horizontalScale(projectRef, nextIp);
            return { action: 'horizontal_scale', reason };
        }

        return { action: 'none' };
    }

    /**
     * Vertical scaling: Adjust resource limits
     */
    static async verticalScale(projectRef: string, tier: string): Promise<void> {
        logger.info(`Executing vertical scaling: ${projectRef} -> ${tier}`);
        const spec = assertKnownTier(tier);
        const scalingState: ComputeState = {
            tier,
            status: "scaling",
            cpu: spec.cpu,
            memory: spec.memory,
            updated_at: nowIso(),
        };
        await this.patchScalingConfig(projectRef, { compute: scalingState });

        const { resolveDbName } = await import("../db");
        const dbName = await resolveDbName(projectRef);
        const result = await shellService.execute('ha_manager.sh', ['vertical_scale', dbName, spec.limits]);
        if (!result.success) {
            await this.patchScalingConfig(projectRef, {
                compute: {
                    ...scalingState,
                    status: "failed",
                    last_error: result.error || "compute scaling failed",
                    updated_at: nowIso(),
                },
            });
            throw new Error(result.error || "compute scaling failed");
        }

        await this.patchScalingConfig(projectRef, {
            compute: {
                ...scalingState,
                status: "active",
                updated_at: nowIso(),
            },
        });
    }

    /**
     * Horizontal scaling: Add read replica and register to gateway
     */
    static async horizontalScale(projectRef: string, replicaIp: string, region = "local"): Promise<ReadReplicaRecord> {
        logger.info(`Executing horizontal scaling: ${projectRef} adding replica ${replicaIp}`);
        const ip = assertIpAddress(replicaIp);
        const project = await projectRepository.findByRef(projectRef);
        if (!project) throw new Error(`Project ${projectRef} not found`);
        const config = normalizeProjectConfig(project.config);
        const replicas = normalizeReadReplicas(config).filter((replica) => replica.status !== "deleted");
        const existing = replicas.find((replica) => replica.ip === ip);
        if (existing && existing.status !== "failed") {
            throw new Error(`Read replica ${ip} already exists`);
        }

        const timestamp = nowIso();
        const record: ReadReplicaRecord = {
            id: existing?.id || crypto.randomUUID(),
            ip,
            region,
            status: "provisioning",
            created_at: existing?.created_at || timestamp,
            updated_at: timestamp,
        };
        const nextReplicas = existing
            ? replicas.map((replica) => replica.id === existing.id ? record : replica)
            : [...replicas, record];
        await projectRepository.updateConfig(projectRef, { ...config, read_replicas: nextReplicas });

        const replicaResult = await shellService.execute('ha_manager.sh', ['add_replica', ip], 10 * 60_000);
        if (!replicaResult.success) {
            const failed: ReadReplicaRecord = {
                ...record,
                status: "failed",
                updated_at: nowIso(),
                last_error: replicaResult.error || "replica initialization failed",
            };
            await projectRepository.updateConfig(projectRef, {
                ...config,
                read_replicas: nextReplicas.map((replica) => replica.id === record.id ? failed : replica),
            });
            throw new Error(replicaResult.error || "replica initialization failed");
        }

        const gatewayResult = await gatewayService.addUpstreamTarget(projectRef, ip);
        if (!gatewayResult.success) {
            const failed: ReadReplicaRecord = {
                ...record,
                status: "failed",
                updated_at: nowIso(),
                last_error: gatewayResult.error || "gateway registration failed",
            };
            await projectRepository.updateConfig(projectRef, {
                ...config,
                read_replicas: nextReplicas.map((replica) => replica.id === record.id ? failed : replica),
            });
            throw new Error(gatewayResult.error || "gateway registration failed");
        }

        const active: ReadReplicaRecord = {
            ...record,
            status: "active",
            updated_at: nowIso(),
        };
        await projectRepository.updateConfig(projectRef, {
            ...config,
            read_replicas: nextReplicas.map((replica) => replica.id === record.id ? active : replica),
        });
        return active;
    }

    static async removeReadReplica(projectRef: string, replicaId: string): Promise<ReadReplicaRecord | null> {
        const project = await projectRepository.findByRef(projectRef);
        if (!project) return null;
        const config = normalizeProjectConfig(project.config);
        const replicas = normalizeReadReplicas(config);
        const existing = replicas.find((replica) => replica.id === replicaId);
        if (!existing || existing.status === "deleted") return null;

        const deleting: ReadReplicaRecord = { ...existing, status: "deleting", updated_at: nowIso() };
        await projectRepository.updateConfig(projectRef, {
            ...config,
            read_replicas: replicas.map((replica) => replica.id === replicaId ? deleting : replica),
        });

        const gatewayResult = await gatewayService.removeUpstreamTarget(projectRef, existing.ip);
        if (!gatewayResult.success) {
            const failed: ReadReplicaRecord = {
                ...existing,
                status: "failed",
                updated_at: nowIso(),
                last_error: gatewayResult.error || "gateway removal failed",
            };
            await projectRepository.updateConfig(projectRef, {
                ...config,
                read_replicas: replicas.map((replica) => replica.id === replicaId ? failed : replica),
            });
            throw new Error(gatewayResult.error || "gateway removal failed");
        }

        const deleted: ReadReplicaRecord = { ...existing, status: "deleted", updated_at: nowIso() };
        await projectRepository.updateConfig(projectRef, {
            ...config,
            read_replicas: replicas.map((replica) => replica.id === replicaId ? deleted : replica),
        });
        return deleted;
    }
}
