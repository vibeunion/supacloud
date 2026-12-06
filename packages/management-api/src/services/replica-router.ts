import {
  attachReplicaTelemetry,
  ScalingService,
  type LiveReplicationSnapshot,
  type ReadReplicaRecord,
} from "./scaling.service";

export interface ReadRoutingPolicy {
  enabled: boolean;
  max_replay_lag_ms: number;
  ryow_window_ms: number;
  preferred_region: string | null;
}

export interface ReplicaRoutingDecision {
  target: "primary" | "replica";
  host: string;
  reason: string;
  replicaId?: string;
  region?: string;
  replayLagMs?: number | null;
}

export type ReplicaTelemetryLoader = (projectRef: string) => Promise<LiveReplicationSnapshot>;

const MAX_RYOW_ENTRIES = 4096;
const TELEMETRY_CACHE_TTL_MS = 5_000;

const ryowWrites = new Map<string, number>();
const telemetryCache = new Map<string, { expiresAt: number; snapshot: LiveReplicationSnapshot }>();

const defaultTelemetryLoader: ReplicaTelemetryLoader = (ref) => ScalingService.collectReplicationTelemetry(ref);
let telemetryLoader: ReplicaTelemetryLoader = defaultTelemetryLoader;

export function setReplicaTelemetryLoaderForTests(loader?: ReplicaTelemetryLoader | null): void {
  telemetryLoader = loader ?? defaultTelemetryLoader;
  telemetryCache.clear();
}

export function clearReplicaRouterStateForTests(): void {
  ryowWrites.clear();
  telemetryCache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeReadRoutingPolicy(config: Record<string, unknown>): ReadRoutingPolicy {
  const raw = isRecord(config["read_routing"]) ? config["read_routing"] : {};
  const maxLagRaw = Number(raw["max_replay_lag_ms"]);
  const ryowRaw = Number(raw["ryow_window_ms"]);
  return {
    enabled: raw["enabled"] !== false,
    max_replay_lag_ms: Number.isFinite(maxLagRaw) && maxLagRaw >= 0 && maxLagRaw <= 60_000
      ? Math.round(maxLagRaw)
      : 500,
    ryow_window_ms: Number.isFinite(ryowRaw) && ryowRaw >= 0 && ryowRaw <= 60_000
      ? Math.round(ryowRaw)
      : 5_000,
    preferred_region: typeof raw["preferred_region"] === "string" && raw["preferred_region"].trim()
      ? raw["preferred_region"].trim()
      : null,
  };
}

function ryowMapKey(projectRef: string, actorKey?: string): string {
  return actorKey ? `${projectRef}::${actorKey}` : projectRef;
}

export function recordProjectWrite(projectRef: string, actorKey?: string, atMs = Date.now()): void {
  if (!projectRef) return;
  if (ryowWrites.size >= MAX_RYOW_ENTRIES) {
    const oldest = ryowWrites.keys().next().value;
    if (oldest !== undefined) ryowWrites.delete(oldest);
  }
  ryowWrites.set(projectRef, atMs);
  if (actorKey) {
    ryowWrites.set(ryowMapKey(projectRef, actorKey), atMs);
  }
}

export function isWithinRyowWindow(
  projectRef: string,
  windowMs: number,
  actorKey?: string,
  nowMs = Date.now(),
): boolean {
  if (!projectRef || windowMs <= 0) return false;
  const key = ryowMapKey(projectRef, actorKey);
  const specific = ryowWrites.get(key);
  const fallback = actorKey ? ryowWrites.get(projectRef) : undefined;
  const lastWrite = specific ?? fallback;
  if (lastWrite === undefined) return false;
  return nowMs - lastWrite <= windowMs;
}

function parseConfiguredReplicas(config: Record<string, unknown>): ReadReplicaRecord[] {
  const raw = Array.isArray(config["read_replicas"]) ? config["read_replicas"] : [];
  return raw
    .filter(isRecord)
    .map((entry): ReadReplicaRecord => ({
      id: typeof entry["id"] === "string" ? entry["id"] : "",
      ip: typeof entry["ip"] === "string" ? entry["ip"] : "",
      region: typeof entry["region"] === "string" ? entry["region"] : "local",
      status: entry["status"] === "active"
        ? "active"
        : entry["status"] === "deleting"
          ? "deleting"
          : entry["status"] === "deleted"
            ? "deleted"
            : entry["status"] === "failed"
              ? "failed"
              : "provisioning",
      created_at: typeof entry["created_at"] === "string" ? entry["created_at"] : "",
      updated_at: typeof entry["updated_at"] === "string" ? entry["updated_at"] : "",
    }))
    .filter((replica) => Boolean(replica.ip) && replica.status === "active");
}

export function selectReadTarget(input: {
  projectRef: string;
  policy: ReadRoutingPolicy;
  replicas: readonly ReadReplicaRecord[];
  liveReplication: LiveReplicationSnapshot;
  consistencyHeader?: string | null;
  readPreferenceHeader?: string | null;
  requestedRegion?: string | null;
  actorKey?: string;
  nowMs?: number;
}): ReplicaRoutingDecision {
  const consistency = input.consistencyHeader?.trim().toLowerCase();
  const preference = input.readPreferenceHeader?.trim().toLowerCase();
  if (!input.policy.enabled) {
    return { target: "primary", host: "127.0.0.1", reason: "routing_disabled" };
  }
  if (consistency === "strong" || preference === "primary") {
    return { target: "primary", host: "127.0.0.1", reason: "primary_requested" };
  }
  if (input.replicas.length === 0) {
    return { target: "primary", host: "127.0.0.1", reason: "no_active_replicas" };
  }
  if (isWithinRyowWindow(input.projectRef, input.policy.ryow_window_ms, input.actorKey, input.nowMs)) {
    return { target: "primary", host: "127.0.0.1", reason: "ryow_window" };
  }
  if (!input.liveReplication.available) {
    return { target: "primary", host: "127.0.0.1", reason: "telemetry_unavailable" };
  }

  const enriched = attachReplicaTelemetry(input.replicas, input.liveReplication.replicas);
  const eligible = enriched.filter((replica) => {
    const lag = replica.telemetry?.replay_lag_ms;
    return typeof lag === "number" && Number.isFinite(lag) && lag <= input.policy.max_replay_lag_ms;
  });

  if (eligible.length === 0) {
    return { target: "primary", host: "127.0.0.1", reason: "lag_exceeded" };
  }

  const targetRegion = input.requestedRegion?.trim() || input.policy.preferred_region;
  const sorted = [...eligible].sort((left, right) => {
    const leftRegionMatch = targetRegion && left.region === targetRegion ? 0 : 1;
    const rightRegionMatch = targetRegion && right.region === targetRegion ? 0 : 1;
    if (leftRegionMatch !== rightRegionMatch) return leftRegionMatch - rightRegionMatch;
    const leftLag = left.telemetry?.replay_lag_ms ?? Number.POSITIVE_INFINITY;
    const rightLag = right.telemetry?.replay_lag_ms ?? Number.POSITIVE_INFINITY;
    return leftLag - rightLag;
  });

  const chosen = sorted[0]!;
  return {
    target: "replica",
    host: chosen.ip,
    reason: targetRegion && chosen.region === targetRegion ? "geo_nearest" : "lowest_lag",
    replicaId: chosen.id,
    region: chosen.region,
    replayLagMs: chosen.telemetry?.replay_lag_ms ?? null,
  };
}

async function loadCachedTelemetry(projectRef: string): Promise<LiveReplicationSnapshot> {
  const now = Date.now();
  const cached = telemetryCache.get(projectRef);
  if (cached && now < cached.expiresAt) {
    return cached.snapshot;
  }
  const snapshot = await telemetryLoader(projectRef);
  telemetryCache.set(projectRef, {
    expiresAt: now + TELEMETRY_CACHE_TTL_MS,
    snapshot,
  });
  return snapshot;
}

export async function resolveProjectReadTarget(
  projectRef: string,
  rawConfig: Record<string, unknown> | undefined,
  request: Request,
  actorKey?: string,
): Promise<ReplicaRoutingDecision> {
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    return { target: "primary", host: "127.0.0.1", reason: "no_config" };
  }
  const replicas = parseConfiguredReplicas(rawConfig);
  if (replicas.length === 0) {
    return { target: "primary", host: "127.0.0.1", reason: "no_active_replicas" };
  }
  const policy = normalizeReadRoutingPolicy(rawConfig);
  const consistencyHeader = request.headers.get("x-supacloud-consistency");
  const readPreferenceHeader = request.headers.get("x-supacloud-read-preference");
  const requestedRegion = request.headers.get("x-supacloud-region");

  if (!policy.enabled || consistencyHeader?.trim().toLowerCase() === "strong"
    || readPreferenceHeader?.trim().toLowerCase() === "primary") {
    return selectReadTarget({
      projectRef,
      policy,
      replicas,
      liveReplication: { available: false, replicas: [] },
      consistencyHeader,
      readPreferenceHeader,
      requestedRegion,
      actorKey,
    });
  }

  const liveReplication = await loadCachedTelemetry(projectRef);
  return selectReadTarget({
    projectRef,
    policy,
    replicas,
    liveReplication,
    consistencyHeader,
    readPreferenceHeader,
    requestedRegion,
    actorKey,
  });
}
