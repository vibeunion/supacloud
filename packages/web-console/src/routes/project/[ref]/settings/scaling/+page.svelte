<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { t } from "svelte-i18n";
  import { createMutation, createQuery } from "@tanstack/svelte-query";
  import { HardDrive, Loader2, Plus, RefreshCw, Trash2 } from "lucide-svelte";
  import { toast } from "svelte-sonner";

  interface ComputeTier {
    tier: string;
    cpu: number;
    memory: string;
  }

  interface ReadReplicaTelemetry {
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

  interface ReadReplica {
    id: string;
    ip: string;
    region: string;
    status: string;
    created_at: string;
    updated_at: string;
    last_error?: string;
    telemetry?: ReadReplicaTelemetry;
  }

  interface ScaleToZeroPolicy {
    enabled: boolean;
    idle_timeout_minutes: number;
    wake_on_request: boolean;
    state: "active" | "sleeping" | "waking";
    last_activity_at: string | null;
    slept_at: string | null;
    updated_at: string;
  }

  interface ReplicaRoutingSummary {
    strategy: "primary_only" | "read_replica_pool" | "geo_nearest";
    primary_region: string;
    healthy_replica_count: number;
    total_replica_count: number;
    max_replay_lag_ms: number | null;
    regions: string[];
  }

  interface ScalingState {
    success: boolean;
    tiers: ComputeTier[];
    compute: {
      tier: string;
      status: string;
      cpu: number;
      memory: string;
      updated_at: string;
      last_error?: string;
    };
    read_replicas: ReadReplica[];
    scale_to_zero?: ScaleToZeroPolicy;
    live_replication?: {
      available: boolean;
      replicas: ReadReplicaTelemetry[];
      error?: string;
    };
    routing_summary?: ReplicaRoutingSummary;
  }

  const projectRef = $derived(page.params.ref);

  let targetTier = $state("pro");
  let replicaIp = $state("");
  let replicaRegion = $state("local");
  let replicaFilter = $state("");
  let s2zEnabled = $state(false);
  let s2zTimeout = $state(15);
  let s2zWakeOnRequest = $state(true);
  let s2zSynced = $state(false);

  const scalingQuery = createQuery(() => ({
    queryKey: ["project-scaling", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/scaling`);
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || $t("Scaling.load_failed"));
      return data as ScalingState;
    },
  }));

  const computeMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/scaling/compute`, {
        method: "POST",
        body: JSON.stringify({ target_tier: targetTier }),
      });
      const data = await res.json();
      if (!res.ok || data.error || data.success === false) throw new Error(data.message || data.error || $t("Scaling.compute_failed"));
      return data;
    },
    onSuccess: () => {
      toast.success($t("Scaling.compute_applied"));
      void scalingQuery.refetch();
    },
  }));

  const replicaMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/read-replicas`, {
        method: "POST",
        body: JSON.stringify({ replica_ip: replicaIp, region: replicaRegion }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || $t("Scaling.replica_create_failed"));
      return data;
    },
    onSuccess: () => {
      toast.success($t("Scaling.replica_added"));
      replicaIp = "";
      void scalingQuery.refetch();
    },
  }));

  const deleteReplicaMutation = createMutation(() => ({
    mutationFn: async (replica: ReadReplica) => {
      const res = await apiClient(`/v1/projects/${projectRef}/read-replicas/${replica.id}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || $t("Scaling.replica_delete_failed"));
      return data;
    },
    onSuccess: () => {
      toast.success($t("Scaling.replica_removed"));
      void scalingQuery.refetch();
    },
  }));

  const scalingState = $derived(scalingQuery.data as ScalingState | undefined);
  const tiers = $derived(scalingState?.tiers || []);
  const replicas = $derived(scalingState?.read_replicas || []);
  const routingSummary = $derived(scalingState?.routing_summary);
  const liveStandbys = $derived(scalingState?.live_replication?.replicas ?? []);
  const scaleToZero = $derived(scalingState?.scale_to_zero);

  const filteredReplicas = $derived.by(() => {
    const q = replicaFilter.trim().toLowerCase();
    if (!q) return replicas;
    return replicas.filter(
      (item) =>
        item.ip.toLowerCase().includes(q) ||
        item.region.toLowerCase().includes(q) ||
        item.status.toLowerCase().includes(q),
    );
  });

  $effect(() => {
    const policy = scalingState?.scale_to_zero;
    if (policy && !s2zSynced) {
      s2zEnabled = policy.enabled;
      s2zTimeout = policy.idle_timeout_minutes;
      s2zWakeOnRequest = policy.wake_on_request;
      s2zSynced = true;
    }
  });

  const s2zPolicyMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/scaling/scale-to-zero`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: s2zEnabled,
          idle_timeout_minutes: s2zTimeout,
          wake_on_request: s2zWakeOnRequest,
        }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || $t("Scaling.s2z_save_failed"));
      return data;
    },
    onSuccess: () => {
      s2zSynced = false;
      toast.success($t("Scaling.s2z_saved"));
      void scalingQuery.refetch();
    },
  }));

  const sleepWakeMutation = createMutation(() => ({
    mutationFn: async (action: "sleep" | "wake") => {
      const res = await apiClient(`/v1/projects/${projectRef}/scaling/${action}`, { method: "POST" });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || $t("Scaling.s2z_action_failed"));
      return data;
    },
    onSuccess: () => {
      s2zSynced = false;
      toast.success($t("Scaling.s2z_state_updated"));
      void scalingQuery.refetch();
    },
  }));

  function lagSeverityClass(lagMs: number | null | undefined): string {
    if (lagMs === null || lagMs === undefined) return "text-muted-foreground";
    if (lagMs <= 100) return "text-primary";
    if (lagMs <= 1000) return "text-muted-foreground";
    return "text-destructive";
  }

  function lagTrendTone(lagMs: number | null | undefined): "positive" | "warning" | "negative" | "neutral" {
    if (lagMs === null || lagMs === undefined) return "neutral";
    if (lagMs <= 100) return "positive";
    if (lagMs <= 1000) return "warning";
    return "negative";
  }

  function lagBarWidth(lagMs: number | null | undefined): number {
    if (lagMs === null || lagMs === undefined || lagMs <= 0) return 4;
    return Math.min(100, Math.max(8, Math.round((lagMs / 1000) * 100)));
  }

  const error = $derived(
    scalingQuery.error?.message ||
      computeMutation.error?.message ||
      replicaMutation.error?.message ||
      deleteReplicaMutation.error?.message ||
      s2zPolicyMutation.error?.message ||
      sleepWakeMutation.error?.message ||
      null,
  );
</script>

<div class="flex h-full flex-col space-y-4">
  <div>
    <h2 class="text-xl font-bold">{$t("Scaling.title")}</h2>
    <p class="mt-1 text-sm text-muted-foreground">{$t("Scaling.subtitle")}</p>
  </div>

  {#if scalingQuery.isPending}
    <DataState state="loading" class="flex-1" />
  {:else}
    {#if error}
      <FeedbackNotice tone="danger" message={error} />
    {/if}

    {#if routingSummary}
      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <MetricBlock
          label={$t("Scaling.routing_strategy")}
          value={routingSummary.strategy}
          detail={`${$t("Scaling.primary_region")}: ${routingSummary.primary_region}`}
        />
        <MetricBlock
          label={$t("Scaling.healthy_replicas")}
          value={`${routingSummary.healthy_replica_count} / ${routingSummary.total_replica_count}`}
          detail={routingSummary.regions.join(", ")}
          trendTone={routingSummary.healthy_replica_count > 0 ? "positive" : "neutral"}
        />
        <MetricBlock
          label={$t("Scaling.max_replay_lag")}
          value={routingSummary.max_replay_lag_ms !== null ? `${routingSummary.max_replay_lag_ms} ms` : $t("Scaling.lag_none")}
          detail="pg_stat_replication"
          trendTone={lagTrendTone(routingSummary.max_replay_lag_ms)}
        />
        <MetricBlock
          label={$t("Scaling.s2z_status")}
          value={scaleToZero?.state ?? "active"}
          detail={scaleToZero?.enabled ? `${scaleToZero.idle_timeout_minutes}m idle` : $t("Scaling.s2z_disabled")}
        />
      </div>
    {/if}

    <div class="grid gap-4 lg:grid-cols-2">
      <DataPanel title={$t("Scaling.compute")} headingLevel="h3">
        {#snippet actions()}
          <Button variant="outline" size="icon-sm" type="button" onclick={() => void scalingQuery.refetch()} title={$t("Scaling.refresh")}>
            <RefreshCw size={14} />
          </Button>
        {/snippet}

        <div class="space-y-4">
          <div class="grid grid-cols-3 gap-3">
            <MetricBlock label={$t("Scaling.tier")} value={scalingState?.compute.tier || "micro"} />
            <MetricBlock label="CPU" value={scalingState?.compute.cpu || 1} />
            <MetricBlock label={$t("Scaling.memory")} value={scalingState?.compute.memory || "2g"} />
          </div>

          <div class="flex flex-wrap gap-2">
            {#each tiers as tier (tier.tier)}
              <button
                type="button"
                onclick={() => { targetTier = tier.tier; }}
                class="rounded-md border px-3 py-2 text-sm font-medium {targetTier === tier.tier ? 'border-primary bg-primary text-primary-foreground' : 'hover:bg-muted/50'}"
              >
                {tier.tier}
                <span class="block text-[10px] opacity-75">{tier.cpu} CPU · {tier.memory}</span>
              </button>
            {/each}
          </div>

          <Button
            type="button"
            onclick={() => computeMutation.mutate()}
            disabled={computeMutation.isPending || !targetTier}
          >
            {#if computeMutation.isPending}
              <Loader2 size={14} class="animate-spin" />
            {:else}
              <HardDrive size={14} />
            {/if}
            {$t("Scaling.apply_tier")}
          </Button>
        </div>
      </DataPanel>

      <DataPanel title={$t("Scaling.read_replicas")} headingLevel="h3">
        <div class="space-y-4">
          <form
            class="flex flex-col gap-2 sm:flex-row"
            onsubmit={(event) => {
              event.preventDefault();
              replicaMutation.mutate();
            }}
          >
            <Input bind:value={replicaIp} class="flex-1 font-mono text-sm" placeholder="10.10.10.12" />
            <Input bind:value={replicaRegion} class="w-full font-mono text-sm sm:w-32" placeholder="local" />
            <Button type="submit" disabled={replicaMutation.isPending || !replicaIp.trim()}>
              {#if replicaMutation.isPending}
                <Loader2 size={14} class="animate-spin" />
              {:else}
                <Plus size={14} />
              {/if}
              {$t("Scaling.add")}
            </Button>
          </form>

          {#if replicas.length > 0}
            <FilterToolbar bind:query={replicaFilter} placeholder="10.10.10.12 / local" />
          {/if}

          {#if filteredReplicas.length === 0}
            <DataState
              state={replicaFilter.trim() ? "filtered-empty" : "empty"}
              title={$t("Scaling.no_replicas")}
            />
          {:else}
            <div class="space-y-2">
              {#each filteredReplicas as replica (replica.id)}
                <div class="flex items-center justify-between gap-3 rounded-lg border p-3">
                  <div class="min-w-0 flex-1 space-y-1.5">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="truncate font-mono text-sm">{replica.ip}</span>
                      <StatusBadge status="neutral" label={replica.region} />
                      <StatusBadge status="success" label={replica.status} />
                    </div>
                    {#if replica.telemetry}
                      <div class="space-y-1 text-[11px]">
                        <div class="flex flex-wrap items-center justify-between gap-2 font-mono text-muted-foreground">
                          <span>{replica.telemetry.state} · {replica.telemetry.sync_state}</span>
                          <span class={lagSeverityClass(replica.telemetry.replay_lag_ms)}>
                            replay: {replica.telemetry.replay_lag_ms ?? 0} ms · write: {replica.telemetry.write_lag_ms ?? 0} ms · flush: {replica.telemetry.flush_lag_ms ?? 0} ms
                          </span>
                        </div>
                        <div class="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                          <div class="h-full rounded-full bg-primary" style:width="{lagBarWidth(replica.telemetry.replay_lag_ms)}%"></div>
                        </div>
                        {#if replica.telemetry.replay_lag_bytes !== null}
                          <div class="font-mono text-[10px] text-muted-foreground">
                            WAL delta: {replica.telemetry.replay_lag_bytes} B · LSN {replica.telemetry.replay_lsn ?? "—"}
                          </div>
                        {/if}
                      </div>
                    {/if}
                    {#if replica.last_error}
                      <div class="truncate text-[11px] text-destructive">{replica.last_error}</div>
                    {/if}
                  </div>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    type="button"
                    onclick={() => deleteReplicaMutation.mutate(replica)}
                    title={$t("Scaling.remove")}
                  >
                    <Trash2 size={14} class="text-destructive" />
                  </Button>
                </div>
              {/each}
            </div>
          {/if}

          {#if liveStandbys.length > 0}
            <div class="space-y-2 border-t pt-3">
              <div class="text-xs font-semibold text-muted-foreground">{$t("Scaling.live_standbys_title")}</div>
              {#each liveStandbys as standby (standby.client_addr + standby.application_name)}
                <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2 font-mono text-xs">
                  <span>{standby.application_name || standby.client_addr} ({standby.client_addr || "local"})</span>
                  <span class={lagSeverityClass(standby.replay_lag_ms)}>
                    {standby.state} · {standby.replay_lag_ms ?? 0} ms
                  </span>
                </div>
              {/each}
            </div>
          {/if}
        </div>
      </DataPanel>
    </div>

    <DataPanel title={$t("Scaling.s2z_title")} description={$t("Scaling.s2z_desc")} headingLevel="h3">
      {#snippet actions()}
        <div class="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            type="button"
            onclick={() => sleepWakeMutation.mutate("sleep")}
            disabled={sleepWakeMutation.isPending || scaleToZero?.state === "sleeping"}
          >
            {$t("Scaling.s2z_sleep_now")}
          </Button>
          <Button
            size="sm"
            type="button"
            onclick={() => sleepWakeMutation.mutate("wake")}
            disabled={sleepWakeMutation.isPending || scaleToZero?.state === "active"}
          >
            {$t("Scaling.s2z_wake_now")}
          </Button>
        </div>
      {/snippet}

      <form
        onsubmit={(event) => {
          event.preventDefault();
          s2zPolicyMutation.mutate();
        }}
        class="grid items-end gap-4 text-xs sm:grid-cols-3"
      >
        <label class="flex items-center gap-2 font-medium">
          <input type="checkbox" bind:checked={s2zEnabled} />
          {$t("Scaling.s2z_enable")}
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Scaling.s2z_idle_minutes")}</span>
          <input type="number" min="1" max="1440" bind:value={s2zTimeout} class="w-full rounded-md border bg-background px-3 py-2 font-mono" />
        </label>
        <div class="flex items-center justify-between gap-3">
          <label class="flex items-center gap-2">
            <input type="checkbox" bind:checked={s2zWakeOnRequest} />
            {$t("Scaling.s2z_wake_on_request")}
          </label>
          <Button type="submit" size="sm" disabled={s2zPolicyMutation.isPending}>
            {$t("Common.save")}
          </Button>
        </div>
      </form>
    </DataPanel>
  {/if}
</div>
