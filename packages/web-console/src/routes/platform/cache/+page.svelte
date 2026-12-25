<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";
  import { onMount } from "svelte";
  import { MemoryStick, RefreshCw } from "lucide-svelte";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";

  type PlatformCacheStatus = {
    configured: boolean;
    ok: boolean;
    service: string;
    namespace: string;
    queue: false;
    rateLimit: false;
    activeTenants: number;
    maxTenants: number;
    connectionsPerTenant: number;
    l1: {
      enabled: boolean;
      maxEntries: number;
      ttlMs: number;
    };
    tenants: Array<{
      projectRef: string;
      leases: number;
      lastUsedAt: string;
    }>;
  };

  let status = $state<PlatformCacheStatus | null>(null);
  let loading = $state(true);
  let refreshing = $state(false);
  let loadError = $state<string | null>(null);
  let tenantQuery = $state("");

  const filteredTenants = $derived.by(() => {
    const list = status?.tenants ?? [];
    const q = tenantQuery.trim().toLowerCase();
    return q ? list.filter((item) => item.projectRef.toLowerCase().includes(q)) : list;
  });

  async function loadStatus(silent = false) {
    if (silent) refreshing = true;
    else {
      loading = true;
      loadError = null;
    }
    try {
      const response = await apiClient("/v1/cache");
      const responsePayload: unknown = await response.json().catch(() => ({}));
      const payload =
        responsePayload && typeof responsePayload === "object" && !Array.isArray(responsePayload)
          ? (responsePayload as Record<string, unknown>)
          : {};
      if (!response.ok) {
        const message =
          typeof payload.message === "string"
            ? payload.message
            : typeof payload.error === "string"
              ? payload.error
              : $t("Cache.request_failed");
        throw new Error(message);
      }
      status = payload as unknown as PlatformCacheStatus;
    } catch (error) {
      const message = error instanceof Error ? error.message : $t("Cache.request_failed");
      if (!silent) loadError = message;
      toast.error(message);
    } finally {
      loading = false;
      refreshing = false;
    }
  }

  onMount(() => {
    void loadStatus();
  });
</script>

<div class="space-y-6">
  <div class="flex flex-wrap items-start justify-between gap-4">
    <div>
      <div class="flex items-center gap-2">
        <MemoryStick class="h-6 w-6 text-primary" />
        <h2 class="text-xl font-bold">{$t("Cache.platform_title")}</h2>
      </div>
      <p class="mt-1 text-sm text-muted-foreground">{$t("Cache.platform_subtitle")}</p>
    </div>
    <Button variant="outline" size="sm" type="button" onclick={() => void loadStatus(true)} disabled={refreshing}>
      <RefreshCw class={refreshing ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
      {$t("Cache.refresh")}
    </Button>
  </div>

  {#if loading}
    <DataState state="loading" title={$t("Cache.loading")} />
  {:else if loadError}
    <FeedbackNotice tone="danger" message={loadError} />
  {:else if status && !status.configured}
    <DataPanel title={$t("Cache.not_configured")} description={$t("Cache.not_configured_desc")}>
      <div class="space-y-2 text-xs text-muted-foreground">
        <p>{$t("Cache.not_configured_guidance")}</p>
        <a
          href="https://github.com/vibeunion/supacloud/blob/main/docs/pgredis-runtime.md"
          target="_blank"
          rel="noreferrer"
          class="inline-block font-medium text-primary underline underline-offset-2 hover:no-underline"
        >
          {$t("Cache.configuration_guide")}
        </a>
      </div>
    </DataPanel>
  {:else if status}
    <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <MetricBlock
        label={$t("Cache.data_plane")}
        value={status.ok ? $t("Cache.available") : $t("Cache.unavailable")}
        detail={`${status.service} · ${status.namespace}`}
        trendTone={status.ok ? "positive" : "negative"}
      />
      <MetricBlock
        label={$t("Cache.tenant_capacity")}
        value={`${status.activeTenants} / ${status.maxTenants}`}
      />
      <MetricBlock
        label={$t("Cache.connections_per_tenant")}
        value={status.connectionsPerTenant}
      />
      <MetricBlock
        label={$t("Cache.l1_cache")}
        value={status.l1.enabled ? $t("Cache.active") : $t("Cache.inactive")}
        detail={`${$t("Cache.max_entries")}: ${status.l1.maxEntries} · ${$t("Cache.l1_ttl")}: ${status.l1.ttlMs} ms`}
        trendTone={status.l1.enabled ? "positive" : "neutral"}
      />
    </div>

    <div class="grid gap-4 lg:grid-cols-2">
      <DataPanel title={$t("Cache.queue_owner")} headingLevel="h3">
        <p class="text-sm text-muted-foreground">{$t("Cache.queue_owner_desc")}</p>
      </DataPanel>
      <DataPanel title={$t("Cache.rate_limit_owner")} headingLevel="h3">
        <p class="text-sm text-muted-foreground">{$t("Cache.rate_limit_owner_desc")}</p>
      </DataPanel>
    </div>

    <DataPanel title={$t("Cache.active_tenants")} padding="none" headingLevel="h3">
      <div class="border-b p-3">
        <FilterToolbar bind:query={tenantQuery} placeholder={$t("Cache.project_ref")} />
      </div>
      {#if filteredTenants.length === 0}
        <DataState
          state={tenantQuery.trim() ? "filtered-empty" : "empty"}
          title={$t("Cache.no_active_tenants")}
          class="m-4"
        />
      {:else}
        <div class="overflow-x-auto">
          <Table.Root class="w-full text-left text-sm">
            <Table.Header class="bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
              <Table.Row>
                <Table.Head class="px-5 py-3 font-medium">{$t("Cache.project_ref")}</Table.Head>
                <Table.Head class="px-5 py-3 font-medium">{$t("Cache.leases")}</Table.Head>
                <Table.Head class="px-5 py-3 font-medium">{$t("Cache.last_used")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body class="divide-y">
              {#each filteredTenants as tenant (tenant.projectRef)}
                <Table.Row class="hover:bg-muted/20">
                  <Table.Cell class="px-5 py-3 font-mono text-xs">{tenant.projectRef}</Table.Cell>
                  <Table.Cell class="px-5 py-3 tabular-nums">{tenant.leases}</Table.Cell>
                  <Table.Cell class="px-5 py-3 text-muted-foreground">{new Date(tenant.lastUsedAt).toLocaleString()}</Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {/if}
    </DataPanel>
  {/if}
</div>
