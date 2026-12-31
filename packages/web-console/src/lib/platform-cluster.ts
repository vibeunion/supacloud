import { requestValidatedJson } from "./validated-json";

export type ClusterRequestFn = (url: string, options: RequestInit) => Promise<Response>;

export type PlatformClusterMode = "standalone" | "distributed";

export interface LocalMeshNodeSummary {
  nodeId: string;
  role: string;
  advertiseAddr: string;
  region: string | null;
  activePeers: number;
  sameRegionPeers: number;
  singleNodeShortCircuit: boolean;
  framesSent: number;
  framesReceived: number;
  framesDropped: number;
  authFailures: number;
}

export interface ClusterNodeSummary {
  nodeId: string;
  role: string;
  meshAddr: string;
  region: string | null;
  generation: number;
  updatedAtMs: number;
  ageMs: number;
  healthy: boolean;
}

export interface RegionalReadReplicaSummary {
  region: string;
  reachable: boolean;
  primaryLsn: string | null;
  replayLsn: string | null;
  lagBytes: number | null;
}

export interface RealtimeSlotLeaseSummary {
  tenantId: string;
  holderNodeId: string;
  epoch: number;
  leaseUntilMs: number;
  remainingMs: number;
  expired: boolean;
}

export interface ReadReplicaSummary {
  configured: boolean;
  reachable: boolean;
  primaryLsn: string | null;
  replayLsn: string | null;
  lagBytes: number | null;
}

export interface ClusterCasSummary {
  pointerCount: number;
  artifactCount: number;
  totalBytes: number;
  unreferencedArtifacts: number;
  unreferencedBytes: number;
  latestSnapshotGeneration: number | null;
}

export interface TaskQueueAffinitySummary {
  pendingTasks: number;
  runningTasks: number;
  regionalPendingByRegion: Record<string, number>;
  workerRegions: string[];
  unservedStrictRegions: string[];
  completedSameRegion24h: number;
  completedCrossRegion24h: number;
}

export interface EdgeMeshTopologySummary {
  activeEdgeNodes: number;
  edgeRegions: string[];
  dataGatewayRegions: string[];
  uncoveredGatewayRegions: string[];
  realtimeGatewayRegions: string[];
  uncoveredRealtimeRegions: string[];
  syncedTlsBundles: number;
  syncedFrontendBundles: number;
  syncedApplicationBundles: number;
  edgeSecuritySyncEnabled: boolean;
}

export interface AiGatewayClusterSummary {
  syncedDataGateways: number;
  gossipChannelEnabled: boolean;
}

export interface SingletonLeaseEntrySummary {
  leaseKey: string;
  holderNodeId: string;
  holderRole: string;
  holderRegion: string | null;
  fencingEpoch: number;
  expiresAtMs: number;
  remainingMs: number;
  expired: boolean;
}

export interface SingletonLeaseTopologySummary {
  activeLeases: number;
  maintenanceLeaderNodeId: string | null;
  reconcilerLeaderNodeId: string | null;
  activeAcmeOrderLeases: number;
  leases: SingletonLeaseEntrySummary[];
}

export interface JitWakeClusterSummary {
  activeJitGateways: number;
  singleflightChannelEnabled: boolean;
}

export interface PlatformClusterTopology {
  schema: "supacloud.platform-cluster-topology.v1";
  generatedAt: string;
  mode: PlatformClusterMode;
  meshSecretFingerprint: string | null;
  clockSkewMs: number | null;
  localNode: LocalMeshNodeSummary | null;
  readReplica: ReadReplicaSummary;
  regionalReplicas: RegionalReadReplicaSummary[];
  nodes: ClusterNodeSummary[];
  slotLeases: RealtimeSlotLeaseSummary[];
  cas: ClusterCasSummary;
  taskAffinity: TaskQueueAffinitySummary;
  edgeMesh: EdgeMeshTopologySummary;
  aiGatewayCluster: AiGatewayClusterSummary;
  singletonLeases: SingletonLeaseTopologySummary;
  jitWakeCluster: JitWakeClusterSummary;
}

export interface PlatformClusterGcReceipt {
  schema: "supacloud.platform-cluster-gc-receipt.v1";
  executedAt: string;
  deletedArtifacts: number;
  reclaimedBytes: number;
  deletedStaleNodes: number;
  deletedExpiredSlotLeases: number;
}

export interface PlatformClusterDrainReceipt {
  schema: "supacloud.platform-cluster-drain-receipt.v1";
  executedAt: string;
  nodeId: string | null;
  releasedTenants: string[];
  releasedSingletonLeases: string[];
  notifiedPeers: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid string field: ${field}`);
  return value;
}

function asNullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return asString(value, field);
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`Invalid boolean field: ${field}`);
  return value;
}

function asNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid non-negative integer field: ${field}`);
  }
  return value;
}

function asNullableNonNegativeInt(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  return asNonNegativeInt(value, field);
}

function asNullableSignedInt(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`Invalid signed integer field: ${field}`);
  }
  return value;
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`Invalid string array field: ${field}`);
  }
  return value;
}

export function parsePlatformClusterTopology(value: unknown): PlatformClusterTopology {
  if (!isRecord(value) || value.schema !== "supacloud.platform-cluster-topology.v1") {
    throw new Error("Invalid platform cluster topology schema");
  }
  const rawMode = asString(value.mode, "mode");
  if (rawMode !== "standalone" && rawMode !== "distributed") {
    throw new Error(`Invalid cluster mode: ${rawMode}`);
  }
  if (!isRecord(value.readReplica)) throw new Error("Invalid readReplica summary");
  if (!isRecord(value.cas)) throw new Error("Invalid cas summary");
  if (!Array.isArray(value.nodes)) throw new Error("Invalid cluster nodes list");
  if (!Array.isArray(value.slotLeases)) throw new Error("Invalid slotLeases list");

  let localNode: LocalMeshNodeSummary | null = null;
  if (value.localNode !== null && value.localNode !== undefined) {
    if (!isRecord(value.localNode)) throw new Error("Invalid localNode summary");
    localNode = {
      nodeId: asString(value.localNode.nodeId, "localNode.nodeId"),
      role: asString(value.localNode.role, "localNode.role"),
      advertiseAddr: asString(value.localNode.advertiseAddr, "localNode.advertiseAddr"),
      region: asNullableString(value.localNode.region, "localNode.region"),
      activePeers: asNonNegativeInt(value.localNode.activePeers, "localNode.activePeers"),
      sameRegionPeers:
        value.localNode.sameRegionPeers !== undefined
          ? asNonNegativeInt(value.localNode.sameRegionPeers, "localNode.sameRegionPeers")
          : 0,
      singleNodeShortCircuit: asBoolean(
        value.localNode.singleNodeShortCircuit,
        "localNode.singleNodeShortCircuit",
      ),
      framesSent: asNonNegativeInt(value.localNode.framesSent, "localNode.framesSent"),
      framesReceived: asNonNegativeInt(value.localNode.framesReceived, "localNode.framesReceived"),
      framesDropped: asNonNegativeInt(value.localNode.framesDropped, "localNode.framesDropped"),
      authFailures: asNonNegativeInt(value.localNode.authFailures, "localNode.authFailures"),
    };
  }

  return {
    schema: "supacloud.platform-cluster-topology.v1",
    generatedAt: asString(value.generatedAt, "generatedAt"),
    mode: rawMode,
    meshSecretFingerprint: asNullableString(value.meshSecretFingerprint, "meshSecretFingerprint"),
    clockSkewMs: asNullableSignedInt(value.clockSkewMs, "clockSkewMs"),
    localNode,
    readReplica: {
      configured: asBoolean(value.readReplica.configured, "readReplica.configured"),
      reachable: asBoolean(value.readReplica.reachable, "readReplica.reachable"),
      primaryLsn: asNullableString(value.readReplica.primaryLsn, "readReplica.primaryLsn"),
      replayLsn: asNullableString(value.readReplica.replayLsn, "readReplica.replayLsn"),
      lagBytes: asNullableNonNegativeInt(value.readReplica.lagBytes, "readReplica.lagBytes"),
    },
    regionalReplicas: Array.isArray(value.regionalReplicas)
      ? value.regionalReplicas.map((rep) => {
          if (!isRecord(rep)) throw new Error("Invalid regional replica entry");
          return {
            region: asString(rep.region, "regionalReplicas.region"),
            reachable: asBoolean(rep.reachable, "regionalReplicas.reachable"),
            primaryLsn: asNullableString(rep.primaryLsn, "regionalReplicas.primaryLsn"),
            replayLsn: asNullableString(rep.replayLsn, "regionalReplicas.replayLsn"),
            lagBytes: asNullableNonNegativeInt(rep.lagBytes, "regionalReplicas.lagBytes"),
          };
        })
      : [],
    nodes: value.nodes.map((node) => {
      if (!isRecord(node)) throw new Error("Invalid cluster node entry");
      return {
        nodeId: asString(node.nodeId, "node.nodeId"),
        role: asString(node.role, "node.role"),
        meshAddr: asString(node.meshAddr, "node.meshAddr"),
        region: asNullableString(node.region, "node.region"),
        generation: asNonNegativeInt(node.generation, "node.generation"),
        updatedAtMs: asNonNegativeInt(node.updatedAtMs, "node.updatedAtMs"),
        ageMs: asNonNegativeInt(node.ageMs, "node.ageMs"),
        healthy: asBoolean(node.healthy, "node.healthy"),
      };
    }),
    slotLeases: value.slotLeases.map((lease) => {
      if (!isRecord(lease)) throw new Error("Invalid slot lease entry");
      return {
        tenantId: asString(lease.tenantId, "lease.tenantId"),
        holderNodeId: asString(lease.holderNodeId, "lease.holderNodeId"),
        epoch: asNonNegativeInt(lease.epoch, "lease.epoch"),
        leaseUntilMs: asNonNegativeInt(lease.leaseUntilMs, "lease.leaseUntilMs"),
        remainingMs: asNonNegativeInt(lease.remainingMs, "lease.remainingMs"),
        expired: asBoolean(lease.expired, "lease.expired"),
      };
    }),
    cas: {
      pointerCount: asNonNegativeInt(value.cas.pointerCount, "cas.pointerCount"),
      artifactCount: asNonNegativeInt(value.cas.artifactCount, "cas.artifactCount"),
      totalBytes: asNonNegativeInt(value.cas.totalBytes, "cas.totalBytes"),
      unreferencedArtifacts: asNonNegativeInt(
        value.cas.unreferencedArtifacts,
        "cas.unreferencedArtifacts",
      ),
      unreferencedBytes: asNonNegativeInt(value.cas.unreferencedBytes, "cas.unreferencedBytes"),
      latestSnapshotGeneration: asNullableNonNegativeInt(
        value.cas.latestSnapshotGeneration,
        "cas.latestSnapshotGeneration",
      ),
    },
    taskAffinity: parseTaskQueueAffinitySummary(value.taskAffinity),
    edgeMesh: parseEdgeMeshTopologySummary(value.edgeMesh),
    aiGatewayCluster: parseAiGatewayClusterSummary(value.aiGatewayCluster),
    singletonLeases: parseSingletonLeaseTopologySummary(value.singletonLeases),
    jitWakeCluster: parseJitWakeClusterSummary(value.jitWakeCluster),
  };
}

function parseTaskQueueAffinitySummary(raw: unknown): TaskQueueAffinitySummary {
  if (!isRecord(raw)) {
    return {
      pendingTasks: 0,
      runningTasks: 0,
      regionalPendingByRegion: {},
      workerRegions: [],
      unservedStrictRegions: [],
      completedSameRegion24h: 0,
      completedCrossRegion24h: 0,
    };
  }
  const regionalPendingByRegion: Record<string, number> = {};
  if (isRecord(raw.regionalPendingByRegion)) {
    for (const [reg, cnt] of Object.entries(raw.regionalPendingByRegion)) {
      regionalPendingByRegion[reg] = asNonNegativeInt(
        cnt,
        `taskAffinity.regionalPendingByRegion.${reg}`,
      );
    }
  }
  return {
    pendingTasks: asNonNegativeInt(raw.pendingTasks ?? 0, "taskAffinity.pendingTasks"),
    runningTasks: asNonNegativeInt(raw.runningTasks ?? 0, "taskAffinity.runningTasks"),
    regionalPendingByRegion,
    workerRegions: Array.isArray(raw.workerRegions)
      ? raw.workerRegions.map((r, i) => asString(r, `taskAffinity.workerRegions[${i}]`))
      : [],
    unservedStrictRegions: Array.isArray(raw.unservedStrictRegions)
      ? raw.unservedStrictRegions.map((r, i) =>
          asString(r, `taskAffinity.unservedStrictRegions[${i}]`),
        )
      : [],
    completedSameRegion24h: asNonNegativeInt(
      raw.completedSameRegion24h ?? 0,
      "taskAffinity.completedSameRegion24h",
    ),
    completedCrossRegion24h: asNonNegativeInt(
      raw.completedCrossRegion24h ?? 0,
      "taskAffinity.completedCrossRegion24h",
    ),
  };
}

function parseEdgeMeshTopologySummary(raw: unknown): EdgeMeshTopologySummary {
  if (!isRecord(raw)) {
    return {
      activeEdgeNodes: 0,
      edgeRegions: [],
      dataGatewayRegions: [],
      uncoveredGatewayRegions: [],
      realtimeGatewayRegions: [],
      uncoveredRealtimeRegions: [],
      syncedTlsBundles: 0,
      syncedFrontendBundles: 0,
      syncedApplicationBundles: 0,
      edgeSecuritySyncEnabled: false,
    };
  }
  return {
    activeEdgeNodes: asNonNegativeInt(raw.activeEdgeNodes ?? 0, "edgeMesh.activeEdgeNodes"),
    edgeRegions: Array.isArray(raw.edgeRegions)
      ? raw.edgeRegions.map((r, i) => asString(r, `edgeMesh.edgeRegions[${i}]`))
      : [],
    dataGatewayRegions: Array.isArray(raw.dataGatewayRegions)
      ? raw.dataGatewayRegions.map((r, i) => asString(r, `edgeMesh.dataGatewayRegions[${i}]`))
      : [],
    uncoveredGatewayRegions: Array.isArray(raw.uncoveredGatewayRegions)
      ? raw.uncoveredGatewayRegions.map((r, i) =>
          asString(r, `edgeMesh.uncoveredGatewayRegions[${i}]`),
        )
      : [],
    realtimeGatewayRegions: Array.isArray(raw.realtimeGatewayRegions)
      ? raw.realtimeGatewayRegions.map((r, i) =>
          asString(r, `edgeMesh.realtimeGatewayRegions[${i}]`),
        )
      : [],
    uncoveredRealtimeRegions: Array.isArray(raw.uncoveredRealtimeRegions)
      ? raw.uncoveredRealtimeRegions.map((r, i) =>
          asString(r, `edgeMesh.uncoveredRealtimeRegions[${i}]`),
        )
      : [],
    syncedTlsBundles: asNonNegativeInt(raw.syncedTlsBundles ?? 0, "edgeMesh.syncedTlsBundles"),
    syncedFrontendBundles: asNonNegativeInt(
      raw.syncedFrontendBundles ?? 0,
      "edgeMesh.syncedFrontendBundles",
    ),
    syncedApplicationBundles: asNonNegativeInt(
      raw.syncedApplicationBundles ?? 0,
      "edgeMesh.syncedApplicationBundles",
    ),
    edgeSecuritySyncEnabled: asBoolean(
      raw.edgeSecuritySyncEnabled ?? false,
      "edgeMesh.edgeSecuritySyncEnabled",
    ),
  };
}

function parseAiGatewayClusterSummary(raw: unknown): AiGatewayClusterSummary {
  if (!isRecord(raw)) {
    return {
      syncedDataGateways: 0,
      gossipChannelEnabled: false,
    };
  }
  return {
    syncedDataGateways: asNonNegativeInt(
      raw.syncedDataGateways ?? 0,
      "aiGatewayCluster.syncedDataGateways",
    ),
    gossipChannelEnabled: asBoolean(
      raw.gossipChannelEnabled ?? false,
      "aiGatewayCluster.gossipChannelEnabled",
    ),
  };
}

function parseSingletonLeaseTopologySummary(raw: unknown): SingletonLeaseTopologySummary {
  if (!isRecord(raw)) {
    return {
      activeLeases: 0,
      maintenanceLeaderNodeId: null,
      reconcilerLeaderNodeId: null,
      activeAcmeOrderLeases: 0,
      leases: [],
    };
  }
  return {
    activeLeases: asNonNegativeInt(raw.activeLeases ?? 0, "singletonLeases.activeLeases"),
    maintenanceLeaderNodeId: asNullableString(
      raw.maintenanceLeaderNodeId,
      "singletonLeases.maintenanceLeaderNodeId",
    ),
    reconcilerLeaderNodeId: asNullableString(
      raw.reconcilerLeaderNodeId,
      "singletonLeases.reconcilerLeaderNodeId",
    ),
    activeAcmeOrderLeases: asNonNegativeInt(
      raw.activeAcmeOrderLeases ?? 0,
      "singletonLeases.activeAcmeOrderLeases",
    ),
    leases: Array.isArray(raw.leases)
      ? raw.leases.map((entry, idx) => {
          if (!isRecord(entry)) throw new Error(`Invalid singletonLeases.leases[${idx}]`);
          return {
            leaseKey: asString(entry.leaseKey, `singletonLeases.leases[${idx}].leaseKey`),
            holderNodeId: asString(
              entry.holderNodeId,
              `singletonLeases.leases[${idx}].holderNodeId`,
            ),
            holderRole: asString(entry.holderRole, `singletonLeases.leases[${idx}].holderRole`),
            holderRegion: asNullableString(
              entry.holderRegion,
              `singletonLeases.leases[${idx}].holderRegion`,
            ),
            fencingEpoch: asNonNegativeInt(
              entry.fencingEpoch,
              `singletonLeases.leases[${idx}].fencingEpoch`,
            ),
            expiresAtMs: asNonNegativeInt(
              entry.expiresAtMs,
              `singletonLeases.leases[${idx}].expiresAtMs`,
            ),
            remainingMs: asNonNegativeInt(
              entry.remainingMs,
              `singletonLeases.leases[${idx}].remainingMs`,
            ),
            expired: asBoolean(entry.expired, `singletonLeases.leases[${idx}].expired`),
          };
        })
      : [],
  };
}

function parseJitWakeClusterSummary(raw: unknown): JitWakeClusterSummary {
  if (!isRecord(raw)) {
    return {
      activeJitGateways: 0,
      singleflightChannelEnabled: false,
    };
  }
  return {
    activeJitGateways: asNonNegativeInt(
      raw.activeJitGateways ?? 0,
      "jitWakeCluster.activeJitGateways",
    ),
    singleflightChannelEnabled: asBoolean(
      raw.singleflightChannelEnabled ?? false,
      "jitWakeCluster.singleflightChannelEnabled",
    ),
  };
}

export function parsePlatformClusterGcReceipt(value: unknown): PlatformClusterGcReceipt {
  if (!isRecord(value) || value.schema !== "supacloud.platform-cluster-gc-receipt.v1") {
    throw new Error("Invalid platform cluster GC receipt schema");
  }
  return {
    schema: "supacloud.platform-cluster-gc-receipt.v1",
    executedAt: asString(value.executedAt, "executedAt"),
    deletedArtifacts: asNonNegativeInt(value.deletedArtifacts, "deletedArtifacts"),
    reclaimedBytes: asNonNegativeInt(value.reclaimedBytes, "reclaimedBytes"),
    deletedStaleNodes: asNonNegativeInt(value.deletedStaleNodes, "deletedStaleNodes"),
    deletedExpiredSlotLeases: asNonNegativeInt(
      value.deletedExpiredSlotLeases,
      "deletedExpiredSlotLeases",
    ),
  };
}

export function parsePlatformClusterDrainReceipt(value: unknown): PlatformClusterDrainReceipt {
  if (!isRecord(value) || value.schema !== "supacloud.platform-cluster-drain-receipt.v1") {
    throw new Error("Invalid platform cluster drain receipt schema");
  }
  return {
    schema: "supacloud.platform-cluster-drain-receipt.v1",
    executedAt: asString(value.executedAt, "executedAt"),
    nodeId: asNullableString(value.nodeId, "nodeId"),
    releasedTenants: asStringArray(value.releasedTenants, "releasedTenants"),
    releasedSingletonLeases:
      value.releasedSingletonLeases !== undefined
        ? asStringArray(value.releasedSingletonLeases, "releasedSingletonLeases")
        : [],
    notifiedPeers: asNonNegativeInt(value.notifiedPeers, "notifiedPeers"),
  };
}

export function formatClusterBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return unitIdx === 0 ? `${Math.round(value)} B` : `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unitIdx]}`;
}

export function evaluateClockSkewTone(
  clockSkewMs: number | null,
): "positive" | "warning" | "negative" | "neutral" {
  if (clockSkewMs === null || !Number.isFinite(clockSkewMs)) return "neutral";
  const abs = Math.abs(clockSkewMs);
  if (abs < 500) return "positive";
  if (abs < 30_000) return "warning";
  return "negative";
}

export function evaluateReplicaLagTone(
  replica: ReadReplicaSummary,
): "positive" | "warning" | "negative" | "neutral" {
  if (!replica.configured) return "neutral";
  if (!replica.reachable) return "negative";
  if (replica.lagBytes === null) return "warning";
  if (replica.lagBytes <= 1024 * 1024) return "positive";
  if (replica.lagBytes <= 64 * 1024 * 1024) return "warning";
  return "negative";
}

export function evaluateRegionalReplicaTone(
  replica: RegionalReadReplicaSummary,
): "positive" | "warning" | "negative" {
  if (!replica.reachable) return "negative";
  if (replica.lagBytes === null) return "warning";
  if (replica.lagBytes <= 1024 * 1024) return "positive";
  if (replica.lagBytes <= 64 * 1024 * 1024) return "warning";
  return "negative";
}

export function evaluateTaskAffinityTone(
  affinity: TaskQueueAffinitySummary,
): "positive" | "warning" | "negative" {
  if (affinity.unservedStrictRegions.length === 0) return "positive";
  const strandedInStrict = affinity.unservedStrictRegions.some(
    (reg) => (affinity.regionalPendingByRegion[reg] ?? 0) > 0,
  );
  return strandedInStrict ? "negative" : "warning";
}

export function evaluateEdgeMeshTone(
  edgeMesh: EdgeMeshTopologySummary,
): "positive" | "warning" | "neutral" {
  if (
    edgeMesh.activeEdgeNodes === 0 &&
    edgeMesh.syncedTlsBundles === 0 &&
    edgeMesh.syncedFrontendBundles === 0 &&
    edgeMesh.syncedApplicationBundles === 0
  ) {
    return "neutral";
  }
  if (
    edgeMesh.uncoveredGatewayRegions.length > 0 ||
    edgeMesh.uncoveredRealtimeRegions.length > 0
  ) {
    return "warning";
  }
  return "positive";
}

export function evaluateSingletonLeasesTone(
  singletonLeases: SingletonLeaseTopologySummary,
): "positive" | "warning" | "neutral" {
  if (singletonLeases.leases.length === 0) return "neutral";
  if (singletonLeases.leases.some((l) => l.expired)) return "warning";
  return "positive";
}

export async function loadPlatformClusterTopology(
  request: ClusterRequestFn,
  signal?: AbortSignal,
): Promise<PlatformClusterTopology> {
  return requestValidatedJson(
    "/v1/platform/cluster/topology",
    request,
    (payload) => parsePlatformClusterTopology(payload),
    signal ? { signal } : {},
    { statuses: [200] },
  );
}

export async function triggerPlatformClusterGc(
  body: { minAgeSecs?: number; staleNodeTtlSecs?: number },
  request: ClusterRequestFn,
): Promise<PlatformClusterGcReceipt> {
  const payloadBody: Record<string, number> = {};
  if (body.minAgeSecs !== undefined && Number.isFinite(body.minAgeSecs)) {
    payloadBody.minAgeSecs = Math.max(0, Math.trunc(body.minAgeSecs));
  }
  if (body.staleNodeTtlSecs !== undefined && Number.isFinite(body.staleNodeTtlSecs)) {
    payloadBody.staleNodeTtlSecs = Math.max(0, Math.trunc(body.staleNodeTtlSecs));
  }
  return requestValidatedJson(
    "/v1/platform/cluster/gc",
    request,
    (payload) => parsePlatformClusterGcReceipt(payload),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payloadBody),
    },
    { statuses: [200] },
  );
}

export async function drainPlatformClusterNode(
  body: { nodeId?: string; tenantId?: string; leaseKey?: string },
  request: ClusterRequestFn,
): Promise<PlatformClusterDrainReceipt> {
  const payloadBody: Record<string, string> = {};
  if (body.nodeId?.trim()) payloadBody.nodeId = body.nodeId.trim();
  if (body.tenantId?.trim()) payloadBody.tenantId = body.tenantId.trim();
  if (body.leaseKey?.trim()) payloadBody.leaseKey = body.leaseKey.trim();
  return requestValidatedJson(
    "/v1/platform/cluster/drain",
    request,
    (payload) => parsePlatformClusterDrainReceipt(payload),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payloadBody),
    },
    { statuses: [200] },
  );
}
