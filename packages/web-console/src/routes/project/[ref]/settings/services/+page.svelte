<script lang="ts">
  import { onDestroy } from "svelte";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { Loader2, Play, Square, RotateCw, Activity, Server, Shield, Database, Radio, HardDrive, AlertTriangle, RefreshCw } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import { t } from "svelte-i18n";
  import { apiClient } from "$lib/api";
  import {
    loadServiceControlState,
    runServiceOperation,
    type ServiceControlState,
    type ServiceId,
    type ServiceOperation,
  } from "$lib/project-services";

  const projectRef = $derived(page.params.ref ?? "");

  let snapshot = $state<ServiceControlState | null>(null);
  let isLoading = $state(true);
  let error = $state(false);
  let actionInProgress = $state<string | null>(null);
  let controller: AbortController | null = null;
  let loadedRef = "";

  const META: Record<ServiceId, { name: string; icon: typeof Server }> = {
    postgresql: { name: "PostgreSQL", icon: Database },
    postrust: { name: "Postrust", icon: Server },
    gotrue: { name: "GoTrue", icon: Shield },
    realtime: { name: "Realtime", icon: Radio },
    storage: { name: "Storage", icon: HardDrive },
    "edge-gateway": { name: "Pingap Edge Gateway", icon: Activity },
  };

  async function load(): Promise<void> {
    controller?.abort();
    const current = new AbortController();
    controller = current;
    isLoading = true;
    error = false;
    if (!projectRef) {
      snapshot = null;
      loadedRef = "";
      isLoading = false;
      return;
    }
    loadedRef = projectRef;
    try {
      const next = await loadServiceControlState(projectRef, apiClient, current.signal);
      if (controller !== current) return;
      snapshot = next;
      error = false;
    } catch {
      if (controller !== current) return;
      snapshot = null;
      error = true;
    } finally {
      if (controller === current) isLoading = false;
    }
  }

  $effect(() => {
    const ref = projectRef;
    if (ref !== loadedRef) void load();
  });

  onDestroy(() => {
    controller?.abort();
  });

  const services = $derived((snapshot?.services ?? []).map((svc) => {
    const mode = svc.runtimeMode;
    const name = svc.id === "gotrue"
      ? mode === "shared" ? $t("Settings.services_supauth_shared") : mode === "owner" ? $t("Settings.services_supauth_owner") : "GoTrue"
      : META[svc.id].name;
    return {
      name,
      icon: META[svc.id].icon,
      status: svc.status,
      controlName: svc.id,
      systemdUnit: svc.controlUnit,
      runtimeMode: mode,
      managedByRef: svc.managedByRef,
      controllable: svc.controllable,
    };
  }));

  const sharedAuthService = $derived(services.find((service) => service.runtimeMode === "shared"));
  const ownerAuthService = $derived(services.find((service) => service.runtimeMode === "owner"));
  const canPause = $derived(Boolean(snapshot) && snapshot?.authRuntime.mode !== "owner");
  const busy = $derived(actionInProgress !== null || isLoading || error || !snapshot);

  async function run(operation: ServiceOperation, key: string): Promise<void> {
    if (!snapshot || actionInProgress) return;
    const active = snapshot;
    const current = controller;
    actionInProgress = key;
    try {
      await runServiceOperation(active, operation, apiClient,
        current?.signal ?? new AbortController().signal);
      if (controller === current) await load();
    } catch {
      if (controller === current) toast.error($t("Settings.services_op_failed"));
    } finally {
      if (actionInProgress === key) actionInProgress = null;
    }
  }

  function refresh() {
    void load();
  }

  function restartProject() {
    void run({ kind: "project", action: "restart" }, "restart");
  }

  function pauseProject() {
    void run({ kind: "project", action: "pause" }, "pause");
  }

  function restoreProject() {
    void run({ kind: "project", action: "restore" }, "restore");
  }

  function controlService(action: "start" | "stop" | "restart", service: ServiceId) {
    void run({ kind: "service", service, action }, `${action}:${service}`);
  }

  function statusColor(status: string): string {
    if (status === "ACTIVE_HEALTHY") return "text-green-600 bg-green-500/10";
    if (status === "INACTIVE") return "text-muted-foreground bg-muted/50";
    return "text-amber-600 bg-amber-500/10";
  }

  function statusLabel(status: string): string {
    if (status === "ACTIVE_HEALTHY") return $t("Settings.services_running");
    if (status === "INACTIVE") return $t("Settings.services_stopped");
    return status;
  }
</script>

<div class="h-full flex flex-col space-y-4">
  <div class="flex items-center justify-between">
    <div>
      <h1 class="text-2xl font-bold">{$t("Settings.services_title")}</h1>
      <p class="text-sm text-muted-foreground mt-1">{$t("Settings.services_desc")}</p>
    </div>
    <div class="flex items-center gap-2">
      <button
        onclick={refresh}
        disabled={isLoading}
        class="flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg border hover:bg-muted/50 transition-colors disabled:opacity-50"
      >
        {#if isLoading}<Loader2 size={14} class="animate-spin" />{:else}<RefreshCw size={14} />{/if}
        {$t("Common.refresh")}
      </button>
      <button
        onclick={restoreProject}
        disabled={busy}
        class="flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg bg-green-600 text-white hover:bg-green-700 transition-colors disabled:opacity-50"
      >
        {#if actionInProgress === "restore"}<Loader2 size={14} class="animate-spin" />{:else}<Play size={14} />{/if}
        {$t("Settings.services_start_all")}
      </button>
      <button
        onclick={restartProject}
        disabled={busy}
        class="flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50"
      >
        {#if actionInProgress === "restart"}<Loader2 size={14} class="animate-spin" />{:else}<RotateCw size={14} />{/if}
        {$t("Settings.services_restart_all")}
      </button>
      <button
        onclick={pauseProject}
        disabled={busy || !canPause}
        class="flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg border border-destructive text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-50"
      >
        {#if actionInProgress === "pause"}<Loader2 size={14} class="animate-spin" />{:else}<Square size={14} />{/if}
        {$t("Settings.services_pause_project")}
      </button>
    </div>
  </div>

  {#if error}
    <div class="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive" role="alert">
      {$t("Settings.services_unavailable")}
    </div>
  {/if}

  <div class="rounded-lg border bg-blue-500/5 border-blue-500/20 p-3 flex items-start gap-2">
    <AlertTriangle size={14} class="text-blue-600 mt-0.5 shrink-0" />
    <div class="space-y-1.5 text-xs text-blue-700">
      <p>{$t("Settings.services_systemd_prefix")} <code class="rounded bg-blue-600/10 px-1.5 py-0.5 font-mono text-[11px] text-blue-950">systemd</code> {$t("Settings.services_systemd_suffix")}</p>
      <ul class="space-y-1">
        <li><span class="font-medium">{$t("Settings.services_start_all")}</span>: <code class="rounded bg-blue-600/10 px-1.5 py-0.5 font-mono text-[11px] text-blue-950">POST /v1/projects/{projectRef}/restore</code></li>
        <li><span class="font-medium">{$t("Settings.services_restart_all")}</span>: <code class="rounded bg-blue-600/10 px-1.5 py-0.5 font-mono text-[11px] text-blue-950">POST /v1/projects/{projectRef}/restart</code></li>
      </ul>
    </div>
  </div>

  {#if sharedAuthService}
    <div class="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 flex items-start gap-2">
      <Shield size={14} class="text-amber-700 mt-0.5 shrink-0" />
      <p class="text-xs leading-5 text-amber-950">
        {$t("Settings.services_shared_prefix")}
        {#if sharedAuthService.managedByRef}
          <a
            class="font-mono font-semibold underline underline-offset-2"
            href={resolve("/project/[ref]/auth", { ref: sharedAuthService.managedByRef })}
          >
            {sharedAuthService.managedByRef}
          </a>
        {:else}
          <span class="font-semibold">{$t("Settings.services_authority_project")}</span>
        {/if}. {$t("Settings.services_shared_suffix")}
      </p>
    </div>
  {:else if ownerAuthService}
    <div class="rounded-lg border border-blue-500/30 bg-blue-500/5 p-3 flex items-start gap-2">
      <Shield size={14} class="text-blue-700 mt-0.5 shrink-0" />
      <p class="text-xs leading-5 text-blue-950">
        {$t("Settings.services_owner_notice")}
      </p>
    </div>
  {/if}

  <div class="flex-1 rounded-xl border border-border/50 bg-background shadow-sm overflow-hidden">
    {#if isLoading}
      <div class="flex flex-col items-center justify-center py-24 text-muted-foreground gap-3">
        <Loader2 size={32} class="animate-spin text-primary opacity-50" />
        <p class="text-xs font-mono uppercase tracking-widest">{$t("Settings.services_querying")}</p>
      </div>
    {:else}
      <div class="divide-y divide-border/20">
        {#each services as svc (svc.name)}
          <div class="flex items-center justify-between px-6 py-4 hover:bg-muted/5 transition-colors">
            <div class="flex items-center gap-3">
              <div class="w-10 h-10 rounded-lg flex items-center justify-center {svc.status === 'ACTIVE_HEALTHY' ? 'bg-green-500/10 text-green-600' : 'bg-muted/50 text-muted-foreground'}">
                <svc.icon size={18} />
              </div>
              <div>
                <span class="font-semibold text-sm">{svc.name}</span>
                <p class="text-[10px] font-mono text-muted-foreground">{svc.systemdUnit}</p>
                {#if svc.runtimeMode === "shared"}
                  <p class="text-[10px] text-amber-700">{$t("Settings.services_managed_by", { values: { ref: svc.managedByRef ?? "" } })}</p>
                {:else if svc.runtimeMode === "owner"}
                  <p class="text-[10px] text-blue-700">{$t("Settings.services_owner_instance")}</p>
                {/if}
              </div>
            </div>
            <div class="flex items-center gap-3">
              <span class="px-2.5 py-1 rounded-full text-[10px] font-bold {statusColor(svc.status)}">{statusLabel(svc.status)}</span>
              <div class="flex items-center gap-1 min-w-14 justify-end">
                {#if !svc.controllable}
                  <span class="text-[10px] font-semibold text-muted-foreground">{$t("Settings.services_readonly")}</span>
                {:else if svc.status === "ACTIVE_HEALTHY"}
                  <button
                    onclick={() => controlService("restart", svc.controlName)}
                    disabled={busy}
                    class="p-1.5 hover:bg-primary/10 hover:text-primary rounded transition-colors disabled:opacity-50"
                    title={$t("Settings.services_restart")}
                  >
                    <RotateCw size={14} />
                  </button>
                  <button
                    onclick={() => controlService("stop", svc.controlName)}
                    disabled={busy}
                    class="p-1.5 hover:bg-destructive/10 hover:text-destructive rounded transition-colors disabled:opacity-50"
                    title={$t("Settings.services_stop")}
                  >
                    <Square size={14} />
                  </button>
                {:else}
                  <button
                    onclick={() => controlService("start", svc.controlName)}
                    disabled={busy}
                    class="p-1.5 hover:bg-green-500/10 hover:text-green-600 rounded transition-colors disabled:opacity-50"
                    title={$t("Settings.services_start")}
                  >
                    <Play size={14} />
                  </button>
                {/if}
              </div>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</div>