<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { ArrowLeft } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";

  interface ApiStat {
    total_requests: number;
    avg_latency_ms: number;
    error_rate: number;
    status_2xx: number;
    status_4xx: number;
    status_5xx: number;
  }

  const projectRef = $derived(page.params.ref);
  let connectionQuery = $state("");

  const statsQuery = createQuery(() => ({
    queryKey: ["api-overview", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sql: `SELECT
            count(*) as total_requests,
            round(avg(extract(epoch from (clock_timestamp() - now())) * 1000)::numeric, 2) as avg_response_ms
          FROM pg_stat_activity
          WHERE backend_type = 'client backend'
            AND state IS NOT NULL;`,
          mode: "read"
        }),
      });
      if (!res.ok) throw new Error("Failed to fetch stats");
      const data = await res.json();
      const rows = data.rows || [];

      let statsObj: ApiStat | null = null;
      if (rows.length > 0) {
        statsObj = {
          total_requests: parseInt(rows[0].total_requests || "0"),
          avg_latency_ms: parseFloat(rows[0].avg_response_ms || "0"),
          error_rate: 0,
          status_2xx: 0,
          status_4xx: 0,
          status_5xx: 0,
        };
      }

      const res2 = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sql: `SELECT pid, usename, application_name, client_addr, state, query, backend_start::text, query_start::text
                FROM pg_stat_activity
                WHERE backend_type = 'client backend'
                ORDER BY backend_start DESC LIMIT 20;`,
          mode: "read"
        }),
      });
      if (!res2.ok) throw new Error("Failed to fetch active connections");
      const data2 = await res2.json();
      const recentReqs: Record<string, unknown>[] = data2.rows || [];

      return { stats: statsObj, recentRequests: recentReqs };
    },
  }));

  const stats = $derived(statsQuery.data?.stats || null);
  const recentRequests = $derived(statsQuery.data?.recentRequests || []);
  const isLoading = $derived(statsQuery.isPending);

  const filteredRequests = $derived.by(() => {
    const q = connectionQuery.trim().toLowerCase();
    if (!q) return recentRequests;
    return recentRequests.filter(
      (req) =>
        String(req.usename || "").toLowerCase().includes(q) ||
        String(req.application_name || "").toLowerCase().includes(q) ||
        String(req.query || "").toLowerCase().includes(q) ||
        String(req.pid || "").toLowerCase().includes(q),
    );
  });

  function connectionStateLabel(state: unknown): string {
    if (state === "active") return $t("Reports.connection_active");
    if (state === "idle") return $t("Reports.connection_idle");
    return state ? String(state) : "-";
  }
</script>

<div class="flex h-full flex-col space-y-4">
  <div class="flex items-center gap-3">
    <a href={`/project/${projectRef}/reports`} class="rounded-lg p-2 transition-colors hover:bg-muted/50">
      <ArrowLeft size={18} />
    </a>
    <div>
      <h1 class="text-2xl font-bold">{$t("Reports.api_overview")}</h1>
      <p class="mt-1 text-sm text-muted-foreground">{$t("Reports.api_overview_subtitle")}</p>
    </div>
  </div>

  {#if isLoading}
    <DataState state="loading" class="flex-1" />
  {:else}
    <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
      <MetricBlock label={$t("Reports.active_connections")} value={stats?.total_requests || 0} />
      <MetricBlock label={$t("Reports.average_latency")} value={`${stats?.avg_latency_ms?.toFixed(1) || "0"} ms`} />
      <MetricBlock label={$t("Reports.status")} value={$t("Reports.healthy")} trendTone="positive" />
      <MetricBlock label={$t("Reports.uplink_bandwidth")} value="-" />
    </div>

    <DataPanel title={$t("Reports.current_connections")} padding="none" class="flex-1">
      <div class="border-b p-3">
        <FilterToolbar bind:query={connectionQuery} placeholder={$t("Reports.query")} />
      </div>
      {#if filteredRequests.length === 0}
        <DataState
          state={connectionQuery.trim() ? "filtered-empty" : "empty"}
          title={$t("Reports.no_active_connections")}
          class="m-4"
        />
      {:else}
        <div class="max-h-[55vh] overflow-auto">
          <Table.Root class="w-full text-left text-xs">
            <Table.Header class="sticky top-0 border-b bg-muted/30">
              <Table.Row>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">PID</Table.Head>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.user")}</Table.Head>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.application")}</Table.Head>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.status")}</Table.Head>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.query")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body class="divide-y divide-border/20 font-mono">
              {#each filteredRequests as req (`${req.pid}:${req.backend_start}`)}
                <Table.Row class="transition-colors hover:bg-muted/10">
                  <Table.Cell class="px-4 py-2">{req.pid}</Table.Cell>
                  <Table.Cell class="px-4 py-2">{req.usename || "-"}</Table.Cell>
                  <Table.Cell class="px-4 py-2 text-[10px]">{req.application_name || "-"}</Table.Cell>
                  <Table.Cell class="px-4 py-2">
                    <StatusBadge
                      status={req.state === "active" ? "success" : req.state === "idle" ? "neutral" : "warning"}
                      label={connectionStateLabel(req.state)}
                    />
                  </Table.Cell>
                  <Table.Cell class="max-w-xs truncate px-4 py-2 text-[10px] text-muted-foreground" title={String(req.query || "")}>
                    {req.query || "-"}
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {/if}
    </DataPanel>
  {/if}
</div>
