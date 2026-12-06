<script lang="ts">
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { t } from "svelte-i18n";
  import { createMutation, createQuery } from "@tanstack/svelte-query";
  import { Activity, Cpu, Globe, HardDrive, Loader2, Moon, Plus, RefreshCw, Server, Sun, Trash2 } from "lucide-svelte";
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
    }
  }));

  const computeMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/scaling/compute`, {
        method: "POST",
        body: JSON.stringify({ target_tier: targetTier })
      });
      const data = await res.json();
      if (!res.ok || data.error || data.success === false) throw new Error(data.message || data.error || $t("Scaling.compute_failed"));
      return data;
    },
    onSuccess: () => {
      toast.success($t("Scaling.compute_applied"));
      scalingQuery.refetch();
    }
  }));

  const replicaMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/read-replicas`, {
        method: "POST",
        body: JSON.stringify({ replica_ip: replicaIp, region: replicaRegion })
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || $t("Scaling.replica_create_failed"));
      return data;
    },
    onSuccess: () => {
      toast.success($t("Scaling.replica_added"));
      replicaIp = "";
      scalingQuery.refetch();
    }
  }));

  const deleteReplicaMutation = createMutation(() => ({
    mutationFn: async (replica: ReadReplica) => {
      const res = await apiClient(`/v1/projects/${projectRef}/read-replicas/${replica.id}`, {
        method: "DELETE"
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || $t("Scaling.replica_delete_failed"));
      return data;
    },
    onSuccess: () => {
      toast.success($t("Scaling.replica_removed"));
      scalingQuery.refetch();
    }
  }));

  const scalingState = $derived(scalingQuery.data as ScalingState | undefined);
  const tiers = $derived(scalingState?.tiers || []);
  const replicas = $derived(scalingState?.read_replicas || []);
  const routingSummary = $derived(scalingState?.routing_summary);
  const liveStandbys = $derived(scalingState?.live_replication?.replicas ?? []);
  const scaleToZero = $derived(scalingState?.scale_to_zero);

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
      scalingQuery.refetch();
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
      scalingQuery.refetch();
    },
  }));

  function lagSeverityClass(lagMs: number | null | undefined): string {
    if (lagMs === null || lagMs === undefined) return "text-muted-foreground";
    if (lagMs <= 100) return "text-emerald-600";
    if (lagMs <= 1000) return "text-amber-600";
    return "text-destructive";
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
    null
  );
</script>

<div class="h-full flex flex-col space-y-4">
  <div>
    <h2 class="text-xl font-bold">{$t("Scaling.title")}</h2>
    <p class="text-sm text-muted-foreground mt-1">{$t("Scaling.subtitle")}</p>
  </div>

  {#if scalingQuery.isPending}
    <div class="flex-1 flex items-center justify-center">
      <Loader2 size={32} class="animate-spin text-brand opacity-60" />
    </div>
  {:else}
    {#if error}
      <div class="rounded-lg border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive">{error}</div>
    {/if}

    {#if routingSummary}
      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div class="rounded-xl border bg-card p-4">
          <div class="flex items-center gap-1.5 text-[11px] font-semibold uppercase text-muted-foreground">
            <Globe size={13} class="text-brand" />
            {$t("Scaling.routing_strategy")}
          </div>
          <div class="mt-1 font-mono text-sm font-semibold">{routingSummary.strategy}</div>
          <div class="mt-0.5 text-[11px] text-muted-foreground">{$t("Scaling.primary_region")}: {routingSummary.primary_region}</div>
        </div>
        <div class="rounded-xl border bg-card p-4">
          <div class="flex items-center gap-1.5 text-[11px] font-semibold uppercase text-muted-foreground">
            <Server size={13} class="text-brand" />
            {$t("Scaling.healthy_replicas")}
          </div>
          <div class="mt-1 font-mono text-sm font-semibold">{routingSummary.healthy_replica_count} / {routingSummary.total_replica_count}</div>
          <div class="mt-0.5 text-[11px] text-muted-foreground">{routingSummary.regions.join(", ")}</div>
        </div>
        <div class="rounded-xl border bg-card p-4">
          <div class="flex items-center gap-1.5 text-[11px] font-semibold uppercase text-muted-foreground">
            <Activity size={13} class="text-brand" />
            {$t("Scaling.max_replay_lag")}
          </div>
          <div class="mt-1 font-mono text-sm font-semibold {lagSeverityClass(routingSummary.max_replay_lag_ms)}">
            {routingSummary.max_replay_lag_ms !== null ? `${routingSummary.max_replay_lag_ms} ms` : $t("Scaling.lag_none")}
          </div>
          <div class="mt-0.5 text-[11px] text-muted-foreground">pg_stat_replication</div>
        </div>
        <div class="rounded-xl border bg-card p-4">
          <div class="flex items-center gap-1.5 text-[11px] font-semibold uppercase text-muted-foreground">
            {#if scaleToZero?.state === "sleeping"}<Moon size={13} class="text-amber-500" />{:else}<Sun size={13} class="text-emerald-500" />{/if}
            {$t("Scaling.s2z_status")}
          </div>
          <div class="mt-1 font-mono text-sm font-semibold">{scaleToZero?.state ?? "active"}</div>
          <div class="mt-0.5 text-[11px] text-muted-foreground">
            {scaleToZero?.enabled ? `${scaleToZero.idle_timeout_minutes}m idle` : $t("Scaling.s2z_disabled")}
          </div>
        </div>
      </div>
    {/if}

    <div class="grid gap-4 lg:grid-cols-2">
      <div class="rounded-xl border bg-card overflow-hidden">
        <div class="border-b px-5 py-4 flex items-center justify-between">
          <h3 class="font-semibold text-sm flex items-center gap-2"><Cpu size={16} /> {$t("Scaling.compute")}</h3>
          <button onclick={() => scalingQuery.refetch()} class="p-2 rounded-md border hover:bg-muted/50" title={$t("Scaling.refresh")}>
            <RefreshCw size={14} />
          </button>
        </div>
        <div class="p-5 space-y-4">
          <div class="grid grid-cols-3 gap-3">
            <div class="rounded-lg border bg-muted/20 p-3">
              <div class="text-[10px] text-muted-foreground uppercase font-bold">{$t("Scaling.tier")}</div>
              <div class="mt-1 font-mono text-lg">{scalingState?.compute.tier || "micro"}</div>
            </div>
            <div class="rounded-lg border bg-muted/20 p-3">
              <div class="text-[10px] text-muted-foreground uppercase font-bold">CPU</div>
              <div class="mt-1 font-mono text-lg">{scalingState?.compute.cpu || 1}</div>
            </div>
            <div class="rounded-lg border bg-muted/20 p-3">
              <div class="text-[10px] text-muted-foreground uppercase font-bold">{$t("Scaling.memory")}</div>
              <div class="mt-1 font-mono text-lg">{scalingState?.compute.memory || "2g"}</div>
            </div>
          </div>

          <div class="flex flex-wrap gap-2">
            {#each tiers as tier (tier.tier)}
              <button
                onclick={() => { targetTier = tier.tier; }}
                class="px-3 py-2 rounded-md border text-sm font-medium {targetTier === tier.tier ? 'bg-brand text-white border-brand' : 'hover:bg-muted/50'}"
              >
                {tier.tier}
                <span class="block text-[10px] opacity-75">{tier.cpu} CPU · {tier.memory}</span>
              </button>
            {/each}
          </div>

          <button
            onclick={() => computeMutation.mutate()}
            disabled={computeMutation.isPending || !targetTier}
            class="flex items-center justify-center gap-2 px-4 py-2 rounded-md bg-brand text-white text-sm font-medium disabled:opacity-50"
          >
            {#if computeMutation.isPending}
              <Loader2 size={14} class="animate-spin" />
            {:else}
              <HardDrive size={14} />
            {/if}
            {$t("Scaling.apply_tier")}
          </button>
        </div>
      </div>

      <div class="rounded-xl border bg-card overflow-hidden">
        <div class="border-b px-5 py-4">
          <h3 class="font-semibold text-sm flex items-center gap-2"><Server size={16} /> {$t("Scaling.read_replicas")}</h3>
        </div>
        <div class="p-5 space-y-4">
          <form class="flex flex-col sm:flex-row gap-2" onsubmit={(event) => { event.preventDefault(); replicaMutation.mutate(); }}>
            <input bind:value={replicaIp} class="flex-1 px-3 py-2 rounded-md border bg-background text-sm font-mono" placeholder="10.10.10.12" />
            <input bind:value={replicaRegion} class="w-full sm:w-32 px-3 py-2 rounded-md border bg-background text-sm font-mono" placeholder="local" />
            <button disabled={replicaMutation.isPending || !replicaIp.trim()} class="px-4 py-2 rounded-md bg-brand text-white text-sm font-medium disabled:opacity-50 flex items-center justify-center gap-2">
              {#if replicaMutation.isPending}
                <Loader2 size={14} class="animate-spin" />
              {:else}
                <Plus size={14} />
              {/if}
              {$t("Scaling.add")}
            </button>
          </form>

          {#if replicas.length === 0}
            <div class="h-40 flex items-center justify-center rounded-lg border border-dashed text-sm text-muted-foreground">
              {$t("Scaling.no_replicas")}
            </div>
          {:else}
            <div class="space-y-2">
              {#each replicas as replica (replica.id)}
                <div class="flex items-center justify-between gap-3 rounded-lg border p-3">
                  <div class="min-w-0 flex-1 space-y-1.5">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="font-mono text-sm truncate">{replica.ip}</span>
                      <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{replica.region}</span>
                      <span class="rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">{replica.status}</span>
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
                          <div class="h-full rounded-full bg-brand" style:width="{lagBarWidth(replica.telemetry.replay_lag_ms)}%"></div>
                        </div>
                        {#if replica.telemetry.replay_lag_bytes !== null}
                          <div class="font-mono text-[10px] text-muted-foreground">
                            WAL delta: {replica.telemetry.replay_lag_bytes} B · LSN {replica.telemetry.replay_lsn ?? "—"}
                          </div>
                        {/if}
                      </div>
                    {/if}
                    {#if replica.last_error}
                      <div class="text-[11px] text-destructive truncate">{replica.last_error}</div>
                    {/if}
                  </div>
                  <button onclick={() => deleteReplicaMutation.mutate(replica)} class="p-2 rounded-md border text-destructive hover:bg-destructive/10" title={$t("Scaling.remove")}>
                    <Trash2 size={14} />
                  </button>
                </div>
              {/each}
            </div>
          {/if}

          {#if liveStandbys.length > 0}
            <div class="border-t pt-3 space-y-2">
              <div class="text-xs font-semibold text-muted-foreground">{$t("Scaling.live_standbys_title")}</div>
              {#each liveStandbys as standby (standby.client_addr + standby.application_name)}
                <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2 text-xs font-mono">
                  <span>{standby.application_name || standby.client_addr} ({standby.client_addr || "local"})</span>
                  <span class={lagSeverityClass(standby.replay_lag_ms)}>
                    {standby.state} · {standby.replay_lag_ms ?? 0} ms
                  </span>
                </div>
              {/each}
            </div>
          {/if}
        </div>
      </div>
    </div>

    <div class="rounded-xl border bg-card overflow-hidden">
      <div class="border-b px-5 py-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 class="font-semibold text-sm flex items-center gap-2">
            <Moon size={16} class="text-brand" />
            {$t("Scaling.s2z_title")}
          </h3>
          <p class="mt-0.5 text-xs text-muted-foreground">{$t("Scaling.s2z_desc")}</p>
        </div>
        <div class="flex items-center gap-2">
          <button
            type="button"
            onclick={() => sleepWakeMutation.mutate("sleep")}
            disabled={sleepWakeMutation.isPending || scaleToZero?.state === "sleeping"}
            class="rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
          >
            {$t("Scaling.s2z_sleep_now")}
          </button>
          <button
            type="button"
            onclick={() => sleepWakeMutation.mutate("wake")}
            disabled={sleepWakeMutation.isPending || scaleToZero?.state === "active"}
            class="rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
          >
            {$t("Scaling.s2z_wake_now")}
          </button>
        </div>
      </div>
      <form onsubmit={(event) => { event.preventDefault(); s2zPolicyMutation.mutate(); }} class="p-5 grid gap-4 sm:grid-cols-3 items-end text-xs">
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
          <button type="submit" disabled={s2zPolicyMutation.isPending} class="rounded-md bg-brand px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">
            {$t("Common.save")}
          </button>
        </div>
      </form>
    </div>
  {/if}
</div>
