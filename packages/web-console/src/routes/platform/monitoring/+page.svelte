<script lang="ts">
  import { onMount } from "svelte";
  import { ArrowRightLeft, BarChart3, ExternalLink, Maximize2, RefreshCw, Trash2 } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import Modal from "@svadmin/ui/components/Modal.svelte";
  import { apiClient } from "$lib/api";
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
    triggerPlatformClusterGc,
    type PlatformClusterTopology,
    type RegionalReadReplicaSummary,
  } from "$lib/platform-cluster";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";

  let grafanaHost = $state("");
  let grafanaAvailable = $state(false);
  let grafanaChecking = $state(false);
  let grafanaCheckError = $state<string | null>(null);
  let selectedDashboard = $state("pgsql-overview");
  let dashboardQuery = $state("");
  let isFullscreen = $state(false);
  let iframeLoadFailed = $state(false);

  let clusterTopology = $state<PlatformClusterTopology | null>(null);
  let clusterLoading = $state(false);
  let clusterError = $state<string | null>(null);
  let gcRunning = $state(false);
  let drainingKey = $state<string | null>(null);

  const DASHBOARDS = [
    { id: "pgsql-overview", label: "PG Overview" },
    { id: "pgsql-instance", label: "PG Instance" },
    { id: "pgsql-database", label: "PG Database" },
    { id: "pgsql-query", label: "PG Query" },
    { id: "pgsql-table", label: "PG Table" },
    { id: "pgsql-activity", label: "PG Activity" },
    { id: "pgsql-replication", label: "PG Replication" },
    { id: "pgsql-persist", label: "PG Persist" },
    { id: "pgcat-overview", label: "Pgbouncer" },
    { id: "node", label: "Node" },
  ];

  const filteredDashboards = $derived.by(() => {
    const q = dashboardQuery.trim().toLowerCase();
    return q
      ? DASHBOARDS.filter((db) => db.label.toLowerCase().includes(q) || db.id.toLowerCase().includes(q))
      : DASHBOARDS;
  });

  const activeDashboardLabel = $derived(
    DASHBOARDS.find((db) => db.id === selectedDashboard)?.label ?? selectedDashboard,
  );

  const replicaLagDisplay = $derived.by(() => {
    if (!clusterTopology) return "—";
    const rep = clusterTopology.readReplica;
    if (!rep.configured) return $t("PlatformMonitoring.cluster_replica_not_configured");
    if (!rep.reachable) return $t("PlatformMonitoring.cluster_replica_unreachable");
    return rep.lagBytes !== null ? formatClusterBytes(rep.lagBytes) : (rep.replayLsn ?? "0 B");
  });

  async function refreshClusterTopology() {
    clusterLoading = true;
    clusterError = null;
    try {
      clusterTopology = await loadPlatformClusterTopology(apiClient);
    } catch (err) {
      clusterError = err instanceof Error && err.message ? err.message : $t("PlatformMonitoring.cluster_load_failed");
    } finally {
      clusterLoading = false;
    }
  }

  async function handleTriggerCasGc() {
    gcRunning = true;
    try {
      const receipt = await triggerPlatformClusterGc({}, apiClient);
      toast.success(
        $t("PlatformMonitoring.cluster_gc_succeeded", {
          values: {
            count: receipt.deletedArtifacts,
            bytes: formatClusterBytes(receipt.reclaimedBytes),
          },
        }),
      );
      await refreshClusterTopology();
    } catch {
      toast.error($t("PlatformMonitoring.cluster_gc_failed"));
    } finally {
      gcRunning = false;
    }
  }

  function leaseRowKey(nodeId: string, tenantId: string): string {
    return `${nodeId}:${tenantId}`;
  }

  function regionalReplicaBadgeClass(rep: RegionalReadReplicaSummary): string {
    const tone = evaluateRegionalReplicaTone(rep);
    if (tone === "positive") {
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
    }
    if (tone === "warning") {
      return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300";
    }
    return "border-destructive/30 bg-destructive/10 text-destructive";
  }

  function formatRegionalReplicaLag(rep: RegionalReadReplicaSummary): string {
    if (!rep.reachable) return $t("PlatformMonitoring.cluster_replica_unreachable");
    if (rep.lagBytes !== null) return formatClusterBytes(rep.lagBytes);
    return rep.replayLsn ?? "0 B";
  }

  async function handleDrainLease(nodeId: string, tenantId?: string, leaseKey?: string) {
    const key = leaseKey ? `singleton:${leaseKey}` : tenantId ? leaseRowKey(nodeId, tenantId) : nodeId;
    drainingKey = key;
    try {
      const receipt = await drainPlatformClusterNode({ nodeId, tenantId, leaseKey }, apiClient);
      const msgKey = leaseKey
        ? "PlatformMonitoring.cluster_singleton_drain_succeeded"
        : "PlatformMonitoring.cluster_drain_succeeded";
      const releasedCount = leaseKey ? receipt.releasedSingletonLeases.length : receipt.releasedTenants.length;
      toast.success($t(msgKey, { values: { count: releasedCount, peers: receipt.notifiedPeers } }));
      await refreshClusterTopology();
    } catch {
      toast.error($t("PlatformMonitoring.cluster_drain_failed"));
    } finally {
      drainingKey = null;
    }
  }

  async function checkGrafanaHealth(url: string) {
    const trimmed = url.trim().replace(/\/+$/, "");
    grafanaCheckError = null;
    if (!trimmed) {
      grafanaAvailable = false;
      grafanaCheckError = $t("PlatformMonitoring.enter_grafana_url");
      return;
    }

    grafanaChecking = true;
    try {
      const healthUrl = new URL(`${trimmed}/api/health`);
      const isSameOrigin = healthUrl.origin === window.location.origin;
      if (!isSameOrigin) {
        grafanaAvailable = true;
        return;
      }

      const res = await fetch(healthUrl, {
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      const contentType = res.headers.get("content-type") || "";
      grafanaAvailable = res.ok && contentType.includes("application/json");
      if (!grafanaAvailable) {
        grafanaCheckError = res.ok
          ? $t("PlatformMonitoring.health_not_json")
          : $t("PlatformMonitoring.health_http_error", { values: { status: res.status } });
      }
    } catch {
      grafanaAvailable = false;
      grafanaCheckError = $t("PlatformMonitoring.connection_failed");
    } finally {
      grafanaChecking = false;
    }
  }

  async function runGrafanaHealthCheck() {
    await checkGrafanaHealth(grafanaHost);
    if (grafanaAvailable) {
      toast.success($t("PlatformMonitoring.health_check_succeeded"));
      return;
    }
    toast.error(grafanaCheckError || $t("PlatformMonitoring.health_check_failed"));
  }

  function resetGrafanaHealth() {
    grafanaAvailable = false;
    grafanaCheckError = null;
    iframeLoadFailed = false;
  }

  function selectDashboard(id: string) {
    selectedDashboard = id;
    iframeLoadFailed = false;
  }

  function handleGrafanaFrameError() {
    iframeLoadFailed = true;
    toast.error($t("PlatformMonitoring.dashboard_load_failed"));
  }

  async function detectGrafanaHost() {
    const protocol = window.location.protocol;
    const host = window.location.hostname;
    if (host === "localhost" || host === "127.0.0.1") {
      grafanaHost = `${protocol}//${host}:3000/grafana`;
    } else {
      grafanaHost = `${protocol}//${host}/grafana`;
    }
    await checkGrafanaHealth(grafanaHost);
  }

  const grafanaUrl = $derived(`${grafanaHost}/d/${selectedDashboard}?orgId=1&kiosk=tv&theme=dark`);

  onMount(() => {
    void refreshClusterTopology();
    void detectGrafanaHost();
  });
</script>

<div class="space-y-4">
  <DataPanel
    title={$t("PlatformMonitoring.cluster_panel_title")}
    description={$t("PlatformMonitoring.cluster_panel_desc")}
  >
    {#snippet actions()}
      <div class="flex items-center gap-2">
        {#if clusterTopology && clusterTopology.mode === "distributed"}
          <Button
            variant="outline"
            size="sm"
            type="button"
            onclick={handleTriggerCasGc}
            disabled={gcRunning || clusterLoading}
            aria-busy={gcRunning}
          >
            <Trash2 size={12} />
            {gcRunning ? $t("PlatformMonitoring.cluster_gc_running") : $t("PlatformMonitoring.cluster_gc_button")}
          </Button>
        {/if}
        <Button
          variant="outline"
          size="sm"
          type="button"
          onclick={refreshClusterTopology}
          disabled={clusterLoading}
          aria-busy={clusterLoading}
        >
          <RefreshCw size={12} class={clusterLoading ? "animate-spin" : ""} />
          {clusterLoading ? $t("PlatformMonitoring.cluster_refreshing") : $t("PlatformMonitoring.cluster_refresh")}
        </Button>
      </div>
    {/snippet}

    <div class="space-y-4">
      {#if clusterError}
        <FeedbackNotice tone="warning" message={clusterError} />
      {/if}

      {#if clusterTopology}
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <MetricBlock
            label={$t("PlatformMonitoring.cluster_mode_label")}
            value={clusterTopology.mode === "distributed"
              ? $t("PlatformMonitoring.cluster_mode_distributed")
              : $t("PlatformMonitoring.cluster_mode_standalone")}
            detail={clusterTopology.meshSecretFingerprint
              ? $t("PlatformMonitoring.cluster_mesh_fingerprint", {
                  values: { fp: clusterTopology.meshSecretFingerprint },
                })
              : $t("PlatformMonitoring.cluster_mesh_unconfigured")}
            trendTone={clusterTopology.mode === "distributed" ? "positive" : "neutral"}
          />
          <MetricBlock
            label={$t("PlatformMonitoring.cluster_mesh_peers")}
            value={clusterTopology.localNode
              ? `${clusterTopology.localNode.activePeers}`
              : `${clusterTopology.nodes.filter((n) => n.healthy).length}`}
            detail={clusterTopology.localNode
              ? clusterTopology.localNode.region
                ? $t("PlatformMonitoring.cluster_same_region_peers", {
                    values: {
                      region: clusterTopology.localNode.region,
                      count: clusterTopology.localNode.sameRegionPeers,
                    },
                  })
                : `${clusterTopology.localNode.nodeId} (${clusterTopology.localNode.role})`
              : "—"}
            trendTone={clusterTopology.localNode && clusterTopology.localNode.authFailures > 0 ? "negative" : "positive"}
          />
          <MetricBlock
            label={$t("PlatformMonitoring.cluster_clock_skew")}
            value={clusterTopology.clockSkewMs !== null ? `${clusterTopology.clockSkewMs} ms` : "—"}
            detail={clusterTopology.readReplica.primaryLsn ?? "—"}
            trendTone={evaluateClockSkewTone(clusterTopology.clockSkewMs)}
          />
          <MetricBlock
            label={$t("PlatformMonitoring.cluster_replica_lag")}
            value={replicaLagDisplay}
            detail={clusterTopology.readReplica.replayLsn ?? "—"}
            trendTone={evaluateReplicaLagTone(clusterTopology.readReplica)}
          />
          <MetricBlock
            label={$t("PlatformMonitoring.cluster_cas_usage")}
            value={`${clusterTopology.cas.artifactCount} (${formatClusterBytes(clusterTopology.cas.totalBytes)})`}
            detail={$t("PlatformMonitoring.cluster_cas_orphan_detail", {
              values: {
                count: clusterTopology.cas.unreferencedArtifacts,
                bytes: formatClusterBytes(clusterTopology.cas.unreferencedBytes),
              },
            })}
            trendTone={clusterTopology.cas.unreferencedArtifacts > 0 ? "warning" : "positive"}
          />
        </div>

        {#if clusterTopology.mode === "standalone"}
          <FeedbackNotice tone="info" message={$t("PlatformMonitoring.cluster_standalone_notice")} />
        {:else}
          {#if clusterTopology.regionalReplicas.length > 0}
            <div class="space-y-2 rounded-lg border bg-card p-3">
              <h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                {$t("PlatformMonitoring.cluster_regional_replicas_heading")}
              </h3>
              <div class="flex flex-wrap items-center gap-2">
                {#each clusterTopology.regionalReplicas as rep (rep.region)}
                  <div class={`inline-flex items-center gap-2 rounded-md border px-2.5 py-1 text-xs font-mono ${regionalReplicaBadgeClass(rep)}`}>
                    <span class="font-semibold">{rep.region}</span>
                    <span>{formatRegionalReplicaLag(rep)}</span>
                    {#if rep.replayLsn}
                      <span class="opacity-75">({rep.replayLsn})</span>
                    {/if}
                  </div>
                {/each}
              </div>
            </div>
          {/if}

          <div class="space-y-2 rounded-lg border bg-card p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                {$t("PlatformMonitoring.cluster_task_affinity_heading")}
              </h3>
              <div class="flex flex-wrap items-center gap-2 text-xs font-mono">
                <span class="rounded-md border bg-muted/40 px-2 py-0.5">
                  {$t("PlatformMonitoring.cluster_task_affinity_queue", {
                    values: {
                      pending: clusterTopology.taskAffinity.pendingTasks,
                      running: clusterTopology.taskAffinity.runningTasks,
                    },
                  })}
                </span>
                <span class="rounded-md border bg-muted/40 px-2 py-0.5">
                  {$t("PlatformMonitoring.cluster_task_affinity_24h", {
                    values: {
                      same: clusterTopology.taskAffinity.completedSameRegion24h,
                      cross: clusterTopology.taskAffinity.completedCrossRegion24h,
                    },
                  })}
                </span>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2 text-xs font-mono">
              <span class="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-emerald-700 dark:text-emerald-300">
                {$t("PlatformMonitoring.cluster_task_worker_regions", {
                  values: {
                    regions:
                      clusterTopology.taskAffinity.workerRegions.length > 0
                        ? clusterTopology.taskAffinity.workerRegions.join(", ")
                        : $t("PlatformMonitoring.cluster_region_unlabelled"),
                  },
                })}
              </span>
              {#each Object.entries(clusterTopology.taskAffinity.regionalPendingByRegion) as [reg, cnt] (reg)}
                <span class="rounded-md border bg-muted px-2 py-1">
                  {reg}: {cnt}
                </span>
              {/each}
              {#if clusterTopology.taskAffinity.unservedStrictRegions.length > 0}
                <span
                  class={evaluateTaskAffinityTone(clusterTopology.taskAffinity) === "negative"
                    ? "rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-rose-700 dark:text-rose-300"
                    : "rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-amber-700 dark:text-amber-300"}
                >
                  {$t("PlatformMonitoring.cluster_task_strict_unserved", {
                    values: {
                      regions: clusterTopology.taskAffinity.unservedStrictRegions.join(", "),
                    },
                  })}
                </span>
              {/if}
            </div>
          </div>

          <div class="space-y-2 rounded-lg border bg-card p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                {$t("PlatformMonitoring.cluster_edge_ai_heading")}
              </h3>
              <div class="flex flex-wrap items-center gap-2 text-xs font-mono">
                <span class="rounded-md border bg-muted/40 px-2 py-0.5">
                  {$t("PlatformMonitoring.cluster_edge_cas_bundles", {
                    values: {
                      tls: clusterTopology.edgeMesh.syncedTlsBundles,
                      frontend: clusterTopology.edgeMesh.syncedFrontendBundles,
                    },
                  })} · {$t("PlatformMonitoring.cluster_edge_ssr_bundles", {
                    values: { ssr: clusterTopology.edgeMesh.syncedApplicationBundles },
                  })}
                </span>
                {#if clusterTopology.edgeMesh.edgeSecuritySyncEnabled}
                  <span class="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-emerald-700 dark:text-emerald-300">
                    {$t("PlatformMonitoring.cluster_edge_security_sync_active")}
                  </span>
                {/if}
                <span
                  class={clusterTopology.aiGatewayCluster.gossipChannelEnabled
                    ? "rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-emerald-700 dark:text-emerald-300"
                    : "rounded-md border bg-muted/40 px-2 py-0.5"}
                >
                  {clusterTopology.aiGatewayCluster.gossipChannelEnabled
                    ? $t("PlatformMonitoring.cluster_ai_gossip_active", {
                        values: { count: clusterTopology.aiGatewayCluster.syncedDataGateways },
                      })
                    : $t("PlatformMonitoring.cluster_ai_gossip_idle", {
                        values: { count: clusterTopology.aiGatewayCluster.syncedDataGateways },
                      })}
                </span>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2 text-xs font-mono">
              <span
                class={evaluateEdgeMeshTone(clusterTopology.edgeMesh) === "positive"
                  ? "rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-emerald-700 dark:text-emerald-300"
                  : evaluateEdgeMeshTone(clusterTopology.edgeMesh) === "warning"
                    ? "rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-amber-700 dark:text-amber-300"
                    : "rounded-md border bg-muted px-2.5 py-1"}
              >
                {$t("PlatformMonitoring.cluster_edge_nodes_regions", {
                  values: {
                    nodes: clusterTopology.edgeMesh.activeEdgeNodes,
                    regions:
                      clusterTopology.edgeMesh.edgeRegions.length > 0
                        ? clusterTopology.edgeMesh.edgeRegions.join(", ")
                        : $t("PlatformMonitoring.cluster_region_unlabelled"),
                  },
                })}
              </span>
              {#if clusterTopology.edgeMesh.uncoveredGatewayRegions.length > 0}
                <span class="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-amber-700 dark:text-amber-300">
                  {$t("PlatformMonitoring.cluster_edge_uncovered_regions", {
                    values: {
                      regions: clusterTopology.edgeMesh.uncoveredGatewayRegions.join(", "),
                    },
                  })}
                </span>
              {/if}
              {#if clusterTopology.edgeMesh.uncoveredRealtimeRegions.length > 0}
                <span class="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-amber-700 dark:text-amber-300">
                  {$t("PlatformMonitoring.cluster_edge_uncovered_realtime_regions", {
                    values: {
                      regions: clusterTopology.edgeMesh.uncoveredRealtimeRegions.join(", "),
                    },
                  })}
                </span>
              {/if}
            </div>
          </div>

          <div class="space-y-2 rounded-lg border bg-card p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                {$t("PlatformMonitoring.cluster_singleton_jit_heading")}
              </h3>
              <div class="flex flex-wrap items-center gap-2 text-xs font-mono">
                <span
                  class={evaluateSingletonLeasesTone(clusterTopology.singletonLeases) === "warning"
                    ? "rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-700 dark:text-amber-300"
                    : "rounded-md border bg-muted/40 px-2 py-0.5"}
                >
                  {$t("PlatformMonitoring.cluster_singleton_summary", {
                    values: {
                      count: clusterTopology.singletonLeases.activeLeases,
                      acme: clusterTopology.singletonLeases.activeAcmeOrderLeases,
                    },
                  })}
                </span>
                <span
                  class={clusterTopology.jitWakeCluster.singleflightChannelEnabled
                    ? "rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-emerald-700 dark:text-emerald-300"
                    : "rounded-md border bg-muted/40 px-2 py-0.5"}
                >
                  {clusterTopology.jitWakeCluster.singleflightChannelEnabled
                    ? $t("PlatformMonitoring.cluster_jit_singleflight_active", {
                        values: { count: clusterTopology.jitWakeCluster.activeJitGateways },
                      })
                    : $t("PlatformMonitoring.cluster_jit_singleflight_idle", {
                        values: { count: clusterTopology.jitWakeCluster.activeJitGateways },
                      })}
                </span>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2 text-xs font-mono">
              <span class="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-emerald-700 dark:text-emerald-300">
                {$t("PlatformMonitoring.cluster_singleton_leaders", {
                  values: {
                    maint: clusterTopology.singletonLeases.maintenanceLeaderNodeId ?? "—",
                    reconcile: clusterTopology.singletonLeases.reconcilerLeaderNodeId ?? "—",
                  },
                })}
              </span>
              {#each clusterTopology.singletonLeases.leases as slease (slease.leaseKey)}
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onclick={() => handleDrainLease(slease.holderNodeId, undefined, slease.leaseKey)}
                  disabled={drainingKey === `singleton:${slease.leaseKey}`}
                  aria-busy={drainingKey === `singleton:${slease.leaseKey}`}
                >
                  <ArrowRightLeft size={12} />
                  {slease.leaseKey} ({slease.holderNodeId} · e{slease.fencingEpoch})
                </Button>
              {/each}
            </div>
          </div>

          <div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div class="space-y-2 rounded-lg border bg-card p-3">
              <h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                {$t("PlatformMonitoring.cluster_nodes_heading")}
              </h3>
              {#if clusterTopology.nodes.length === 0}
                <p class="py-4 text-xs text-muted-foreground">{$t("PlatformMonitoring.cluster_nodes_empty")}</p>
              {:else}
                <div class="overflow-x-auto">
                  <table class="w-full text-left text-xs">
                    <thead class="border-b text-muted-foreground">
                      <tr>
                        <th class="py-1.5 pr-2 font-medium">{$t("PlatformMonitoring.cluster_col_node")}</th>
                        <th class="py-1.5 pr-2 font-medium">{$t("PlatformMonitoring.cluster_col_role")}</th>
                        <th class="py-1.5 pr-2 font-medium">{$t("PlatformMonitoring.cluster_col_region")}</th>
                        <th class="py-1.5 pr-2 font-medium">{$t("PlatformMonitoring.cluster_col_addr")}</th>
                        <th class="py-1.5 pr-2 font-medium">{$t("PlatformMonitoring.cluster_col_generation")}</th>
                        <th class="py-1.5 pr-2 font-medium">{$t("PlatformMonitoring.cluster_col_heartbeat")}</th>
                        <th class="py-1.5 font-medium">{$t("PlatformMonitoring.cluster_col_status")}</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y">
                      {#each clusterTopology.nodes as node (node.nodeId)}
                        <tr>
                          <td class="py-1.5 pr-2 font-mono">{node.nodeId}</td>
                          <td class="py-1.5 pr-2">{node.role}</td>
                          <td class="py-1.5 pr-2 font-mono">
                            <span class="rounded bg-muted px-1.5 py-0.5 text-xs">
                              {node.region ?? $t("PlatformMonitoring.cluster_region_unlabelled")}
                            </span>
                          </td>
                          <td class="py-1.5 pr-2 font-mono text-muted-foreground">{node.meshAddr}</td>
                          <td class="py-1.5 pr-2 font-mono">#{node.generation}</td>
                          <td class="py-1.5 pr-2 font-mono">{Math.round(node.ageMs / 100) / 10}s</td>
                          <td class="py-1.5">
                            <span class={node.healthy ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}>
                              {node.healthy ? $t("Common.healthy") : $t("Common.unhealthy")}
                            </span>
                          </td>
                        </tr>
                      {/each}
                    </tbody>
                  </table>
                </div>
              {/if}
            </div>

            <div class="space-y-2 rounded-lg border bg-card p-3">
              <h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                {$t("PlatformMonitoring.cluster_leases_heading")}
              </h3>
              {#if clusterTopology.slotLeases.length === 0}
                <p class="py-4 text-xs text-muted-foreground">{$t("PlatformMonitoring.cluster_leases_empty")}</p>
              {:else}
                <div class="overflow-x-auto">
                  <table class="w-full text-left text-xs">
                    <thead class="border-b text-muted-foreground">
                      <tr>
                        <th class="py-1.5 pr-2 font-medium">{$t("PlatformMonitoring.cluster_col_tenant")}</th>
                        <th class="py-1.5 pr-2 font-medium">{$t("PlatformMonitoring.cluster_col_holder")}</th>
                        <th class="py-1.5 pr-2 font-medium">{$t("PlatformMonitoring.cluster_col_epoch")}</th>
                        <th class="py-1.5 pr-2 font-medium">{$t("PlatformMonitoring.cluster_col_ttl")}</th>
                        <th class="py-1.5 pr-2 font-medium">{$t("PlatformMonitoring.cluster_col_status")}</th>
                        <th class="py-1.5 text-right font-medium">{$t("PlatformMonitoring.cluster_col_actions")}</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y">
                      {#each clusterTopology.slotLeases as lease (lease.tenantId)}
                        <tr>
                          <td class="py-1.5 pr-2 font-mono">{lease.tenantId}</td>
                          <td class="py-1.5 pr-2 font-mono">{lease.holderNodeId}</td>
                          <td class="py-1.5 pr-2 font-mono">e{lease.epoch}</td>
                          <td class="py-1.5 pr-2 font-mono">{Math.round(lease.remainingMs / 100) / 10}s</td>
                          <td class="py-1.5 pr-2">
                            <span class={lease.expired ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400"}>
                              {lease.expired
                                ? $t("PlatformMonitoring.cluster_lease_expired")
                                : $t("PlatformMonitoring.cluster_lease_active")}
                            </span>
                          </td>
                          <td class="py-1.5 text-right">
                            <Button
                              variant="outline"
                              size="sm"
                              type="button"
                              onclick={() => handleDrainLease(lease.holderNodeId, lease.tenantId)}
                              disabled={drainingKey === leaseRowKey(lease.holderNodeId, lease.tenantId)}
                              aria-busy={drainingKey === leaseRowKey(lease.holderNodeId, lease.tenantId)}
                            >
                              <ArrowRightLeft size={12} />
                              {drainingKey === leaseRowKey(lease.holderNodeId, lease.tenantId)
                                ? $t("PlatformMonitoring.cluster_draining")
                                : $t("PlatformMonitoring.cluster_drain_button")}
                            </Button>
                          </td>
                        </tr>
                      {/each}
                    </tbody>
                  </table>
                </div>
              {/if}
            </div>
          </div>
        {/if}
      {/if}
    </div>
  </DataPanel>

  <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
    <MetricBlock
      label={$t("PlatformMonitoring.health_check")}
      value={grafanaChecking ? $t("PlatformMonitoring.health_checking") : grafanaAvailable ? $t("Common.healthy") : $t("Common.unhealthy")}
      detail={grafanaHost || "—"}
      trendTone={grafanaAvailable ? "positive" : "warning"}
    />
    <MetricBlock
      label={$t("PlatformMonitoring.grafana_monitoring_dashboard")}
      value={activeDashboardLabel}
      detail={selectedDashboard}
    />
    <MetricBlock
      label="Prometheus / Pigsty"
      value={`${filteredDashboards.length} / ${DASHBOARDS.length}`}
    />
  </div>

  <DataPanel
    title={$t("PlatformMonitoring.grafana_monitoring_dashboard")}
    description={$t("PlatformMonitoring.embedded_pigsty_prometheus_grafana_dashboards")}
  >
    {#snippet actions()}
      <div class="flex items-center gap-2">
        <Button variant="outline" size="sm" href={grafanaHost} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={12} />
          {$t("PlatformMonitoring.open_in_new_window")}
        </Button>
        <Button variant="outline" size="sm" type="button" onclick={() => (isFullscreen = !isFullscreen)}>
          <Maximize2 size={12} />
          {isFullscreen ? $t("PlatformMonitoring.exit_fullscreen") : $t("PlatformMonitoring.fullscreen")}
        </Button>
      </div>
    {/snippet}

    <div class="space-y-4">
      <div class="space-y-2">
        <FilterToolbar bind:query={dashboardQuery} placeholder="PG Overview / Pgbouncer / Node">
          {#snippet filters()}
            <div class="flex flex-wrap items-center gap-2">
              <label for="grafana-host-input" class="shrink-0 text-xs font-medium text-muted-foreground">
                {$t("PlatformMonitoring.grafana_url")}
              </label>
              <Input
                id="grafana-host-input"
                bind:value={grafanaHost}
                oninput={resetGrafanaHealth}
                class="w-64 font-mono text-xs"
                placeholder={$t("PlatformMonitoring.grafana_url_placeholder")}
              />
            </div>
          {/snippet}
          {#snippet actions()}
            <Button variant="outline" size="sm" type="button" onclick={runGrafanaHealthCheck} disabled={grafanaChecking} aria-busy={grafanaChecking}>
              <RefreshCw size={12} class={grafanaChecking ? "animate-spin" : ""} />
              {grafanaChecking ? $t("PlatformMonitoring.health_checking") : $t("PlatformMonitoring.health_check")}
            </Button>
          {/snippet}
        </FilterToolbar>
        {#if grafanaCheckError}
          <FeedbackNotice tone="danger" message={grafanaCheckError} />
        {/if}
      </div>

      <div class="flex items-center gap-2 overflow-x-auto pb-1">
        {#each filteredDashboards as db (db.id)}
          <Button
            variant={selectedDashboard === db.id ? "default" : "outline"}
            size="sm"
            type="button"
            onclick={() => selectDashboard(db.id)}
            title={$t("PlatformMonitoring.dashboard_" + db.id)}
          >
            {db.label}
          </Button>
        {/each}
      </div>

      <div class="overflow-hidden rounded-lg border bg-card">
        {#if grafanaHost && grafanaAvailable && !iframeLoadFailed}
          <iframe
            src={grafanaUrl}
            title={$t("PlatformMonitoring.grafana_monitoring_dashboard")}
            class="h-[70vh] w-full border-0"
            allow="fullscreen"
            onerror={handleGrafanaFrameError}
          ></iframe>
        {:else}
          <div class="flex flex-col items-center justify-center gap-3 py-24 text-muted-foreground">
            <BarChart3 size={40} class="opacity-30" />
            <p class="text-sm">
              {grafanaChecking
                ? $t("PlatformMonitoring.health_checking")
                : iframeLoadFailed
                  ? $t("PlatformMonitoring.dashboard_load_failed_desc")
                  : $t("PlatformMonitoring.please_enter_the_grafana_server")}
            </p>
            <p class="text-xs opacity-70">
              {iframeLoadFailed
                ? $t("PlatformMonitoring.dashboard_load_failed_hint")
                : $t("PlatformMonitoring.invalid_health_hint")}
            </p>
            {#if iframeLoadFailed}
              <Button variant="outline" size="sm" type="button" onclick={runGrafanaHealthCheck}>
                <RefreshCw size={12} />
                {$t("PlatformMonitoring.retry_health_check")}
              </Button>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  </DataPanel>
</div>

<Modal
  bind:open={isFullscreen}
  title={$t("PlatformMonitoring.grafana_monitoring_dashboard")}
  width="96vw"
  footer={false}
  onCancel={() => { isFullscreen = false; }}
>
  {#if grafanaHost && grafanaAvailable && !iframeLoadFailed}
    <iframe
      src={grafanaUrl}
      title={$t("PlatformMonitoring.grafana_monitoring_dashboard")}
      class="h-[82vh] w-full rounded border-0"
      allow="fullscreen"
      onerror={handleGrafanaFrameError}
    ></iframe>
  {/if}
</Modal>
