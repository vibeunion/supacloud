import { describe, expect, test } from "bun:test";
import {
  drainPlatformClusterNode,
  evaluateClockSkewTone,
  evaluateEdgeMeshTone,
  evaluateRegionalReplicaTone,
  evaluateReplicaLagTone,
  evaluateSingletonLeasesTone,
  evaluateTaskAffinityTone,
  formatClusterBytes,
  loadPlatformClusterTopology,
  parsePlatformClusterTopology,
  triggerPlatformClusterGc,
} from "./platform-cluster";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("platform-cluster contract & helpers", () => {
  test("parses standalone zero-overhead topology cleanly", () => {
    const topology = parsePlatformClusterTopology({
      schema: "supacloud.platform-cluster-topology.v1",
      generatedAt: "2026-12-30T22:00:00Z",
      mode: "standalone",
      meshSecretFingerprint: null,
      clockSkewMs: 12,
      localNode: null,
      readReplica: {
        configured: false,
        reachable: false,
        primaryLsn: "0/16B3748",
        replayLsn: null,
        lagBytes: null,
      },
      nodes: [],
      slotLeases: [],
      cas: {
        pointerCount: 0,
        artifactCount: 0,
        totalBytes: 0,
        unreferencedArtifacts: 0,
        unreferencedBytes: 0,
        latestSnapshotGeneration: null,
      },
    });

    expect(topology.mode).toBe("standalone");
    expect(topology.localNode).toBeNull();
    expect(topology.taskAffinity.pendingTasks).toBe(0);
    expect(topology.taskAffinity.workerRegions).toEqual([]);
    expect(topology.edgeMesh.activeEdgeNodes).toBe(0);
    expect(topology.edgeMesh.syncedTlsBundles).toBe(0);
    expect(topology.aiGatewayCluster.syncedDataGateways).toBe(0);
    expect(topology.aiGatewayCluster.gossipChannelEnabled).toBe(false);
    expect(topology.singletonLeases.activeLeases).toBe(0);
    expect(topology.jitWakeCluster.singleflightChannelEnabled).toBe(false);
    expect(evaluateSingletonLeasesTone(topology.singletonLeases)).toBe("neutral");
    expect(evaluateEdgeMeshTone(topology.edgeMesh)).toBe("neutral");
    expect(evaluateTaskAffinityTone(topology.taskAffinity)).toBe("positive");
    expect(evaluateClockSkewTone(topology.clockSkewMs)).toBe("positive");
    expect(evaluateReplicaLagTone(topology.readReplica)).toBe("neutral");
  });

  test("loads distributed topology and executes CAS GC & graceful WAL lease drain", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const mockRequest = async (url: string, init: RequestInit): Promise<Response> => {
      calls.push({
        url,
        method: init.method ?? "GET",
        body: typeof init.body === "string" ? init.body : null,
      });

      if (url === "/v1/platform/cluster/topology") {
        return jsonResponse({
          schema: "supacloud.platform-cluster-topology.v1",
          generatedAt: "2026-12-30T22:05:00Z",
          mode: "distributed",
          meshSecretFingerprint: "sha256:9f86d081884c",
          clockSkewMs: -840,
          localNode: {
            nodeId: "ctrl-1",
            role: "control-bff",
            advertiseAddr: "10.0.0.1:9440",
            region: "ap-northeast-1",
            activePeers: 3,
            sameRegionPeers: 2,
            singleNodeShortCircuit: false,
            framesSent: 128,
            framesReceived: 256,
            framesDropped: 0,
            authFailures: 0,
          },
          readReplica: {
            configured: true,
            reachable: true,
            primaryLsn: "0/2000100",
            replayLsn: "0/2000000",
            lagBytes: 256,
          },
          regionalReplicas: [
            {
              region: "ap-northeast-1",
              reachable: true,
              primaryLsn: "0/2000100",
              replayLsn: "0/2000000",
              lagBytes: 256,
            },
            {
              region: "ap-southeast-1",
              reachable: false,
              primaryLsn: "0/2000100",
              replayLsn: null,
              lagBytes: null,
            },
          ],
          nodes: [
            {
              nodeId: "rt-1",
              role: "realtime-gateway",
              meshAddr: "10.0.0.2:9442",
              region: "ap-northeast-1",
              generation: 4,
              updatedAtMs: 1_798_754_700_000,
              ageMs: 1_200,
              healthy: true,
            },
          ],
          slotLeases: [
            {
              tenantId: "proj_alpha",
              holderNodeId: "rt-1",
              epoch: 7,
              leaseUntilMs: 1_798_754_715_000,
              remainingMs: 13_800,
              expired: false,
            },
          ],
          cas: {
            pointerCount: 5,
            artifactCount: 8,
            totalBytes: 2_621_440,
            unreferencedArtifacts: 3,
            unreferencedBytes: 524_288,
            latestSnapshotGeneration: 19,
          },
          taskAffinity: {
            pendingTasks: 4,
            runningTasks: 2,
            regionalPendingByRegion: {
              "ap-northeast-1": 3,
              "eu-central-1": 1,
            },
            workerRegions: ["ap-northeast-1", "ap-southeast-1"],
            unservedStrictRegions: ["eu-central-1"],
            completedSameRegion24h: 120,
            completedCrossRegion24h: 5,
          },
          edgeMesh: {
            activeEdgeNodes: 2,
            edgeRegions: ["ap-northeast-1"],
            dataGatewayRegions: ["ap-northeast-1", "ap-southeast-1"],
            uncoveredGatewayRegions: ["ap-southeast-1"],
            realtimeGatewayRegions: ["ap-northeast-1"],
            uncoveredRealtimeRegions: [],
            syncedTlsBundles: 4,
            syncedFrontendBundles: 6,
            syncedApplicationBundles: 2,
            edgeSecuritySyncEnabled: true,
          },
          aiGatewayCluster: {
            syncedDataGateways: 3,
            gossipChannelEnabled: true,
          },
          singletonLeases: {
            activeLeases: 2,
            maintenanceLeaderNodeId: "opsd-1",
            reconcilerLeaderNodeId: "opsd-1",
            activeAcmeOrderLeases: 0,
            leases: [
              {
                leaseKey: "opsd:platform-maintenance",
                holderNodeId: "opsd-1",
                holderRole: "opsd",
                holderRegion: "ap-northeast-1",
                fencingEpoch: 3,
                expiresAtMs: 1_798_754_730_000,
                remainingMs: 28_800,
                expired: false,
              },
            ],
          },
          jitWakeCluster: {
            activeJitGateways: 2,
            singleflightChannelEnabled: true,
          },
        });
      }

      if (url === "/v1/platform/cluster/gc") {
        return jsonResponse({
          schema: "supacloud.platform-cluster-gc-receipt.v1",
          executedAt: "2026-12-30T22:05:05Z",
          deletedArtifacts: 3,
          reclaimedBytes: 524_288,
          deletedStaleNodes: 1,
          deletedExpiredSlotLeases: 0,
        });
      }

      if (url === "/v1/platform/cluster/drain") {
        return jsonResponse({
          schema: "supacloud.platform-cluster-drain-receipt.v1",
          executedAt: "2026-12-30T22:05:10Z",
          nodeId: "rt-1",
          releasedTenants: ["proj_alpha"],
          releasedSingletonLeases: ["opsd:platform-maintenance"],
          notifiedPeers: 2,
        });
      }

      return jsonResponse({ error: "Not Found" }, 404);
    };

    const topology = await loadPlatformClusterTopology(mockRequest);
    expect(topology.mode).toBe("distributed");
    expect(topology.localNode?.activePeers).toBe(3);
    expect(topology.localNode?.region).toBe("ap-northeast-1");
    expect(topology.localNode?.sameRegionPeers).toBe(2);
    expect(topology.nodes[0]?.region).toBe("ap-northeast-1");
    expect(topology.regionalReplicas).toHaveLength(2);
    expect(evaluateRegionalReplicaTone(topology.regionalReplicas[0]!)).toBe("positive");
    expect(evaluateRegionalReplicaTone(topology.regionalReplicas[1]!)).toBe("negative");
    expect(topology.taskAffinity.pendingTasks).toBe(4);
    expect(topology.taskAffinity.completedSameRegion24h).toBe(120);
    expect(topology.taskAffinity.unservedStrictRegions).toEqual(["eu-central-1"]);
    expect(evaluateTaskAffinityTone(topology.taskAffinity)).toBe("negative");
    expect(
      evaluateTaskAffinityTone({
        ...topology.taskAffinity,
        regionalPendingByRegion: { "ap-northeast-1": 3 },
      }),
    ).toBe("warning");
    expect(topology.edgeMesh.activeEdgeNodes).toBe(2);
    expect(topology.edgeMesh.syncedTlsBundles).toBe(4);
    expect(topology.edgeMesh.syncedFrontendBundles).toBe(6);
    expect(evaluateEdgeMeshTone(topology.edgeMesh)).toBe("warning");
    expect(
      evaluateEdgeMeshTone({
        ...topology.edgeMesh,
        uncoveredGatewayRegions: [],
      }),
    ).toBe("positive");
    expect(topology.edgeMesh.syncedApplicationBundles).toBe(2);
    expect(topology.edgeMesh.edgeSecuritySyncEnabled).toBe(true);
    expect(topology.aiGatewayCluster.syncedDataGateways).toBe(3);
    expect(topology.aiGatewayCluster.gossipChannelEnabled).toBe(true);
    expect(topology.singletonLeases.activeLeases).toBe(2);
    expect(topology.singletonLeases.maintenanceLeaderNodeId).toBe("opsd-1");
    expect(evaluateSingletonLeasesTone(topology.singletonLeases)).toBe("positive");
    expect(topology.jitWakeCluster.activeJitGateways).toBe(2);
    expect(topology.jitWakeCluster.singleflightChannelEnabled).toBe(true);
    expect(topology.cas.unreferencedArtifacts).toBe(3);
    expect(evaluateClockSkewTone(topology.clockSkewMs)).toBe("warning");
    expect(evaluateReplicaLagTone(topology.readReplica)).toBe("positive");

    const gcReceipt = await triggerPlatformClusterGc({ minAgeSecs: 86_400 }, mockRequest);
    expect(gcReceipt.deletedArtifacts).toBe(3);
    expect(gcReceipt.reclaimedBytes).toBe(524_288);

    const drainReceipt = await drainPlatformClusterNode(
      { nodeId: "rt-1", tenantId: "proj_alpha" },
      mockRequest,
    );
    expect(drainReceipt.releasedTenants).toEqual(["proj_alpha"]);
    expect(drainReceipt.releasedSingletonLeases).toEqual(["opsd:platform-maintenance"]);
    expect(drainReceipt.notifiedPeers).toBe(2);

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET /v1/platform/cluster/topology",
      "POST /v1/platform/cluster/gc",
      "POST /v1/platform/cluster/drain",
    ]);
  });

  test("formats byte sizes and evaluates clock/lag severity thresholds", () => {
    expect(formatClusterBytes(0)).toBe("0 B");
    expect(formatClusterBytes(512)).toBe("512 B");
    expect(formatClusterBytes(2048)).toBe("2.00 KiB");
    expect(formatClusterBytes(15 * 1024 * 1024)).toBe("15.0 MiB");

    expect(evaluateClockSkewTone(null)).toBe("neutral");
    expect(evaluateClockSkewTone(250)).toBe("positive");
    expect(evaluateClockSkewTone(-45_000)).toBe("negative");

    expect(
      evaluateReplicaLagTone({
        configured: true,
        reachable: false,
        primaryLsn: "0/100",
        replayLsn: null,
        lagBytes: null,
      }),
    ).toBe("negative");
    expect(
      evaluateReplicaLagTone({
        configured: true,
        reachable: true,
        primaryLsn: "0/9000000",
        replayLsn: "0/1000000",
        lagBytes: 128 * 1024 * 1024,
      }),
    ).toBe("negative");
  });
});
