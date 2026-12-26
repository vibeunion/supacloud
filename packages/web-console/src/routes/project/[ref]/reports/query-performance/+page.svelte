<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { AlertTriangle, Loader2, Play } from "lucide-svelte";
  import { createMutation, createQuery } from "@tanstack/svelte-query";

  interface QueryStat {
    query: string;
    calls: number;
    total_exec_time: number;
    mean_exec_time: number;
    rows: number;
  }

  const MISSING_EXTENSION = "MISSING_EXTENSION";

  const projectRef = $derived(page.params.ref);
  let queryFilter = $state("");

  const statsQuery = createQuery(() => ({
    queryKey: ["query-performance", projectRef],
    queryFn: async () => {
      const response = await apiClient(`/v1/projects/${projectRef}/database/query-performance`);
      const performanceData = await response.json();
      if (!response.ok) {
        throw new Error(performanceData?.message || performanceData?.error || "Failed to load query performance");
      }
      if (!performanceData?.installed) {
        throw new Error("MISSING_EXTENSION");
      }
      return (performanceData.rows || []) as QueryStat[];
    },
  }));

  const enableMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sql: `CREATE EXTENSION IF NOT EXISTS pg_stat_statements;`,
          mode: "migration",
        }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.message || data.error);
      return true;
    },
    onSuccess: () => {
      void statsQuery.refetch();
    },
  }));

  function enableExtension() {
    enableMutation.mutate();
  }

  const rawStats = $derived((statsQuery.data || []) as QueryStat[]);
  const stats = $derived.by(() => {
    const q = queryFilter.trim().toLowerCase();
    return q ? rawStats.filter((item) => item.query.toLowerCase().includes(q)) : rawStats;
  });

  const totalCalls = $derived(rawStats.reduce((sum, item) => sum + Number(item.calls || 0), 0));
  const cumulativeTimeMs = $derived(rawStats.reduce((sum, item) => sum + Number(item.total_exec_time || 0), 0));
  const peakMeanTimeMs = $derived(
    rawStats.reduce((max, item) => Math.max(max, Number(item.mean_exec_time || 0)), 0),
  );

  const isLoading = $derived(statsQuery.isPending);
  const isEnabling = $derived(enableMutation.isPending);
  const missingExtension = $derived(statsQuery.error?.message === MISSING_EXTENSION);
  const error = $derived(
    statsQuery.error && statsQuery.error.message !== MISSING_EXTENSION
      ? statsQuery.error.message
      : enableMutation.error
        ? enableMutation.error.message
        : null,
  );

  function formatMs(ms: number): string {
    if (ms < 1) return ms.toFixed(2) + " ms";
    if (ms < 1000) return ms.toFixed(1) + " ms";
    return (ms / 1000).toFixed(2) + " s";
  }

  function formatNumber(num: number): string {
    return new Intl.NumberFormat().format(num);
  }
</script>

<div class="flex h-full flex-col space-y-4">
  <div>
    <h1 class="text-2xl font-bold">{$t("QueryPerformance.title")}</h1>
    <p class="mt-1 text-sm text-muted-foreground">{$t("QueryPerformance.subtitle")}</p>
  </div>

  {#if isLoading}
    <DataState state="loading" title={$t("QueryPerformance.loading")} class="flex-1" />
  {:else if error}
    <FeedbackNotice tone="danger" message={`${$t("QueryPerformance.error")}: ${error}`} />
  {:else if missingExtension}
    <DataPanel title={$t("QueryPerformance.extension_required")} description={$t("QueryPerformance.extension_desc")}>
      <div class="flex flex-col items-center justify-center gap-4 py-12 text-center">
        <div class="flex h-14 w-14 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <AlertTriangle size={28} />
        </div>
        <Button type="button" onclick={enableExtension} disabled={isEnabling}>
          {#if isEnabling}
            <Loader2 size={16} class="animate-spin" />
            <span>{$t("QueryPerformance.enabling")}</span>
          {:else}
            <Play size={16} />
            <span>{$t("QueryPerformance.enable_now")}</span>
          {/if}
        </Button>
      </div>
    </DataPanel>
  {:else}
    <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
      <MetricBlock label={$t("QueryPerformance.query")} value={rawStats.length} />
      <MetricBlock label={$t("QueryPerformance.calls")} value={formatNumber(totalCalls)} />
      <MetricBlock label={$t("QueryPerformance.total_time")} value={formatMs(cumulativeTimeMs)} />
      <MetricBlock
        label={$t("QueryPerformance.mean_time")}
        value={formatMs(peakMeanTimeMs)}
        trendTone={peakMeanTimeMs > 250 ? "warning" : "neutral"}
      />
    </div>

    <DataPanel title={$t("QueryPerformance.title")} padding="none" class="flex-1">
      <div class="border-b p-3">
        <FilterToolbar bind:query={queryFilter} placeholder={$t("QueryPerformance.query")} />
      </div>
      {#if stats.length === 0}
        <DataState state={queryFilter.trim() ? "filtered-empty" : "empty"} class="m-4" />
      {:else}
        <div class="flex-1 overflow-x-auto">
          <Table.Root class="w-full text-left text-sm">
            <Table.Header class="sticky top-0 border-b bg-muted/30">
              <Table.Row>
                <Table.Head class="w-1/2 px-6 py-3 font-medium text-muted-foreground">{$t("QueryPerformance.query")}</Table.Head>
                <Table.Head class="w-32 px-6 py-3 text-right font-medium text-muted-foreground">{$t("QueryPerformance.total_time")}</Table.Head>
                <Table.Head class="w-32 px-6 py-3 text-right font-medium text-muted-foreground">{$t("QueryPerformance.mean_time")}</Table.Head>
                <Table.Head class="w-32 px-6 py-3 text-right font-medium text-muted-foreground">{$t("QueryPerformance.calls")}</Table.Head>
                <Table.Head class="w-32 px-6 py-3 text-right font-medium text-muted-foreground">{$t("QueryPerformance.rows")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body class="divide-y divide-border/30">
              {#each stats as stat}
                <Table.Row class="transition-colors hover:bg-muted/20">
                  <Table.Cell class="px-6 py-4">
                    <div class="max-h-32 overflow-y-auto break-all rounded border border-border/50 bg-muted/30 p-2 font-mono text-xs text-foreground/80">
                      {stat.query}
                    </div>
                  </Table.Cell>
                  <Table.Cell class="px-6 py-4 text-right text-xs tabular-nums">
                    <StatusBadge
                      status={stat.total_exec_time > 1000 ? "warning" : "info"}
                      label={formatMs(stat.total_exec_time)}
                    />
                  </Table.Cell>
                  <Table.Cell class="px-6 py-4 text-right text-xs tabular-nums text-muted-foreground">{formatMs(stat.mean_exec_time)}</Table.Cell>
                  <Table.Cell class="px-6 py-4 text-right text-xs tabular-nums">{formatNumber(stat.calls)}</Table.Cell>
                  <Table.Cell class="px-6 py-4 text-right text-xs tabular-nums text-muted-foreground">{formatNumber(stat.rows)}</Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {/if}
    </DataPanel>
  {/if}
</div>
