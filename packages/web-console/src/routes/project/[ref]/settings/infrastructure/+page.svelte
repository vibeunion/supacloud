<script lang="ts">
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { apiClient } from "$lib/api";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { createMutation, createQuery } from "@tanstack/svelte-query";
  import { Activity, Cpu, HardDrive, Loader2, RefreshCw, RotateCcw } from "lucide-svelte";
  import { toast } from "svelte-sonner";

  const projectRef = $derived(page.params.ref ?? "");

  const projectQuery = createQuery(() => ({
    queryKey: ["infra-project", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as Record<string, unknown>;
    },
  }));

  const healthQuery = createQuery(() => ({
    queryKey: ["infra-health", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/health`);
      if (!res.ok) return null;
      return (await res.json().catch(() => null)) as Record<string, unknown> | null;
    },
  }));

  const poolingQuery = createQuery(() => ({
    queryKey: ["infra-pooling", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/pooling-state`);
      if (!res.ok) return null;
      return (await res.json().catch(() => null)) as Record<string, unknown> | null;
    },
  }));

  const servicesQuery = createQuery(() => ({
    queryKey: ["infra-services", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/services/control-state`);
      if (!res.ok) return null;
      return (await res.json().catch(() => null)) as Record<string, unknown> | null;
    },
  }));

  const restartProjectMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/restart`, { method: "POST" });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message || `HTTP ${res.status}`);
      }
    },
    onSuccess: () => {
      toast.success($t("Infrastructure.restart_requested"));
      void refreshAll();
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : $t("Infrastructure.restart_failed"));
    },
  }));

  const restartServiceMutation = createMutation(() => ({
    mutationFn: async (service: string) => {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/services/${encodeURIComponent(service)}/restart`,
        { method: "POST" },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message || `HTTP ${res.status}`);
      }
    },
    onSuccess: (_d, service) => {
      toast.success($t("Infrastructure.service_restarted", { values: { service } }));
      void servicesQuery.refetch();
      void healthQuery.refetch();
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : $t("Infrastructure.restart_failed"));
    },
  }));

  function refreshAll() {
    void projectQuery.refetch();
    void healthQuery.refetch();
    void poolingQuery.refetch();
    void servicesQuery.refetch();
  }

  function serviceEntries(raw: Record<string, unknown> | null | undefined): Array<{ name: string; status: string }> {
    if (!raw) return [];
    const container =
      raw.services && typeof raw.services === "object" && !Array.isArray(raw.services)
        ? (raw.services as Record<string, unknown>)
        : raw;
    return Object.entries(container)
      .filter(([key]) => key !== "project_ref" && key !== "updated_at")
      .map(([name, val]) => ({
        name,
        status:
          typeof val === "string"
            ? val
            : val && typeof val === "object" && typeof (val as { status?: unknown }).status === "string"
              ? String((val as { status: unknown }).status)
              : JSON.stringify(val),
      }));
  }

  const services = $derived(serviceEntries(servicesQuery.data));
  const infraCards = $derived([
    {
      label: $t("Infrastructure.status_label"),
      value: String(projectQuery.data?.status ?? healthQuery.data?.status ?? "—"),
      icon: Activity,
    },
    {
      label: $t("Infrastructure.database_host_label"),
      value: String(projectQuery.data?.db_host ?? projectQuery.data?.region ?? "—"),
      icon: HardDrive,
    },
    {
      label: $t("Infrastructure.pool_mode_label"),
      value: String(poolingQuery.data?.pool_mode ?? poolingQuery.data?.mode ?? "—"),
      icon: Cpu,
    },
    {
      label: $t("Infrastructure.pool_size_label"),
      value: String(poolingQuery.data?.default_pool_size ?? poolingQuery.data?.max_client_conn ?? "—"),
      icon: Cpu,
    },
  ]);
</script>

<div class="h-full flex flex-col space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div>
      <h1 class="text-2xl font-bold">{$t("Infrastructure.title")}</h1>
      <p class="text-sm text-muted-foreground mt-1">{$t("Infrastructure.subtitle")}</p>
    </div>
    <div class="flex items-center gap-2">
      <Button type="button" variant="outline" size="sm" onclick={refreshAll}>
        <RefreshCw size={14} class={healthQuery.isFetching ? "animate-spin" : ""} />
        {$t("Common.refresh")}
      </Button>
      <Button
        type="button"
        variant="destructive"
        size="sm"
        disabled={restartProjectMutation.isPending}
        onclick={() => {
          if (confirm($t("Infrastructure.restart_confirm"))) {
            restartProjectMutation.mutate();
          }
        }}
      >
        {#if restartProjectMutation.isPending}<Loader2 size={14} class="animate-spin" />{:else}<RotateCcw size={14} />{/if}
        {$t("Infrastructure.restart_project")}
      </Button>
    </div>
  </div>

  {#if projectQuery.isPending}
    <div class="flex items-center gap-2 text-xs text-muted-foreground py-8">
      <Loader2 size={16} class="animate-spin" /> {$t("Common.loading")}
    </div>
  {:else if projectQuery.isError}
    <div class="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive">
      {$t("Infrastructure.load_failed")}
    </div>
  {:else}
    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
      {#each infraCards as card (card.label)}
        <div class="rounded-xl border bg-card p-4 flex items-center justify-between">
          <div class="flex items-center gap-3">
            <div class="w-9 h-9 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
              <card.icon size={16} />
            </div>
            <span class="font-semibold text-sm">{card.label}</span>
          </div>
          <span class="text-xs font-mono text-foreground">{card.value}</span>
        </div>
      {/each}
    </div>
  {/if}

  <div class="rounded-xl border bg-card overflow-hidden">
    <div class="border-b px-6 py-3 bg-muted/20">
      <h2 class="text-sm font-semibold">{$t("Infrastructure.services_title")}</h2>
    </div>
    {#if servicesQuery.isPending}
      <div class="p-6 text-xs text-muted-foreground flex items-center gap-2">
        <Loader2 size={14} class="animate-spin" /> {$t("Common.loading")}
      </div>
    {:else if services.length === 0}
      <div class="p-6 text-xs text-muted-foreground">{$t("Infrastructure.no_services")}</div>
    {:else}
      <div class="divide-y divide-border/20">
        {#each services as svc (svc.name)}
          <div class="px-6 py-3 flex items-center justify-between text-xs">
            <div>
              <p class="font-mono font-semibold">{svc.name}</p>
              <p class="text-[11px] text-muted-foreground">{svc.status}</p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={restartServiceMutation.isPending}
              onclick={() => restartServiceMutation.mutate(svc.name)}
            >
              <RotateCcw size={12} /> {$t("Infrastructure.restart_service")}
            </Button>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</div>
