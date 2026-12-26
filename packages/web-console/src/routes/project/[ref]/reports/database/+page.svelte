<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { ArrowLeft } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";

  const projectRef = $derived(page.params.ref);
  let tableQuery = $state("");

  const dbStatsQuery = createQuery(() => ({
    queryKey: ["database-stats", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sql: `SELECT
            datname,
            numbackends as connections,
            xact_commit as commits,
            xact_rollback as rollbacks,
            blks_read,
            blks_hit,
            CASE WHEN blks_hit + blks_read > 0
              THEN round(100.0 * blks_hit / (blks_hit + blks_read), 2)
              ELSE 0 END as cache_hit_ratio,
            pg_size_pretty(pg_database_size(datname)) as db_size
          FROM pg_stat_database
          WHERE datname = current_database();`,
          mode: "read"
        }),
      });
      if (!res.ok) throw new Error("Failed to fetch DB stats");
      const data = await res.json();
      const dbStatsData = (data.rows || []) as Record<string, unknown>[];

      const res2 = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sql: `SELECT
            schemaname,
            relname as table_name,
            n_live_tup as live_rows,
            n_dead_tup as dead_rows,
            n_tup_ins as inserts,
            n_tup_upd as updates,
            n_tup_del as deletes,
            seq_scan,
            idx_scan,
            pg_size_pretty(pg_total_relation_size(relid)) as total_size
          FROM pg_stat_user_tables
          ORDER BY n_live_tup DESC LIMIT 30;`,
          mode: "read"
        }),
      });
      if (!res2.ok) throw new Error("Failed to fetch table stats");
      const data2 = await res2.json();
      const tableStatsData = (data2.rows || []) as Record<string, unknown>[];

      return { dbStats: dbStatsData, tableStats: tableStatsData };
    },
  }));

  const dbStats = $derived(dbStatsQuery.data?.dbStats || []);
  const primaryDb = $derived(dbStats[0] ?? null);
  const tableStats = $derived(dbStatsQuery.data?.tableStats || []);
  const isLoading = $derived(dbStatsQuery.isPending);

  const filteredTableStats = $derived.by(() => {
    const q = tableQuery.trim().toLowerCase();
    if (!q) return tableStats;
    return tableStats.filter(
      (row) =>
        String(row.schemaname || "").toLowerCase().includes(q) ||
        String(row.table_name || "").toLowerCase().includes(q),
    );
  });

  function formatNum(n: unknown): string {
    return new Intl.NumberFormat().format(Number(n) || 0);
  }
</script>

<div class="flex h-full flex-col space-y-4">
  <div class="flex items-center gap-3">
    <a href={`/project/${projectRef}/reports`} class="rounded-lg p-2 transition-colors hover:bg-muted/50">
      <ArrowLeft size={18} />
    </a>
    <div>
      <h1 class="text-2xl font-bold">{$t("Reports.database_report_title")}</h1>
      <p class="mt-1 text-sm text-muted-foreground">{$t("Reports.database_report_subtitle")}</p>
    </div>
  </div>

  {#if isLoading}
    <DataState state="loading" class="flex-1" />
  {:else}
    {#if primaryDb}
      <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
        <MetricBlock label={$t("Reports.database_size")} value={String(primaryDb.db_size ?? "—")} />
        <MetricBlock label={$t("Reports.active_connections")} value={String(primaryDb.connections ?? 0)} />
        <MetricBlock
          label={$t("Reports.cache_hit_ratio")}
          value={`${primaryDb.cache_hit_ratio}%`}
          trendTone={Number(primaryDb.cache_hit_ratio) > 95 ? "positive" : Number(primaryDb.cache_hit_ratio) > 80 ? "warning" : "negative"}
        />
        <MetricBlock
          label={$t("Reports.commits_rollbacks")}
          value={`${formatNum(primaryDb.commits)} / ${formatNum(primaryDb.rollbacks)}`}
        />
      </div>
    {/if}

    <DataPanel title={$t("Reports.table_stats_top")} padding="none" class="flex-1">
      <div class="border-b p-3">
        <FilterToolbar bind:query={tableQuery} placeholder={$t("Reports.table")} />
      </div>
      {#if filteredTableStats.length === 0}
        <DataState state={tableQuery.trim() ? "filtered-empty" : "empty"} class="m-4" />
      {:else}
        <div class="max-h-[55vh] overflow-auto">
          <table class="w-full text-left text-xs">
            <thead class="bg-card border-b sticky top-0 z-10">
              <tr>
                <th class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.schema")}</th>
                <th class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.table")}</th>
                <th class="px-4 py-2 text-right font-semibold text-muted-foreground">{$t("Reports.rows")}</th>
                <th class="px-4 py-2 text-right font-semibold text-muted-foreground">{$t("Reports.size")}</th>
                <th class="px-4 py-2 text-right font-semibold text-muted-foreground">{$t("Reports.inserts")}</th>
                <th class="px-4 py-2 text-right font-semibold text-muted-foreground">{$t("Reports.updates")}</th>
                <th class="px-4 py-2 text-right font-semibold text-muted-foreground">{$t("Reports.deletes")}</th>
                <th class="px-4 py-2 text-right font-semibold text-muted-foreground">{$t("Reports.sequential_scans")}</th>
                <th class="px-4 py-2 text-right font-semibold text-muted-foreground">{$t("Reports.index_scans")}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border/20 font-mono">
              {#each filteredTableStats as row (`${row.schemaname}.${row.table_name}`)}
                <tr class="transition-colors hover:bg-muted/10">
                  <td class="px-4 py-2 text-muted-foreground">{row.schemaname}</td>
                  <td class="px-4 py-2 font-semibold">{row.table_name}</td>
                  <td class="px-4 py-2 text-right tabular-nums">{formatNum(row.live_rows)}</td>
                  <td class="px-4 py-2 text-right">{row.total_size}</td>
                  <td class="px-4 py-2 text-right tabular-nums text-primary">{formatNum(row.inserts)}</td>
                  <td class="px-4 py-2 text-right tabular-nums text-muted-foreground">{formatNum(row.updates)}</td>
                  <td class="px-4 py-2 text-right tabular-nums text-destructive">{formatNum(row.deletes)}</td>
                  <td class="px-4 py-2 text-right tabular-nums {Number(row.seq_scan) > 1000 ? 'font-bold text-destructive' : ''}">
                    {formatNum(row.seq_scan)}
                  </td>
                  <td class="px-4 py-2 text-right tabular-nums">{formatNum(row.idx_scan)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </DataPanel>
  {/if}
</div>
