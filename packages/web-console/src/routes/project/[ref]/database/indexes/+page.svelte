<script lang="ts">
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";

  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Hash, Check, X } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";

  interface DbIndex {
    schemaname: string;
    tablename: string;
    indexname: string;
    indexdef: string;
    idx_scan: number;
    idx_size: string;
    is_unique: boolean;
    am_name: string;
  }

  let searchQuery = $state("");

  const INDEX_TYPE_LABEL_KEYS: Record<string, string> = {
    btree: "Indexes.type_btree",
    hash: "Indexes.type_hash",
    gist: "Indexes.type_gist",
    spgist: "Indexes.type_spgist",
    gin: "Indexes.type_gin",
    brin: "Indexes.type_brin",
  };

  const projectRef = $derived(page.params.ref);

  const INDEXES_SQL = `
    SELECT 
      s.schemaname,
      s.relname as tablename,
      s.indexrelname as indexname,
      pi.indexdef,
      COALESCE(s.idx_scan, 0)::bigint as idx_scan,
      pg_size_pretty(pg_relation_size(s.indexrelid)) as idx_size,
      ix.indisunique as is_unique,
      am.amname as am_name
    FROM pg_stat_user_indexes s
    JOIN pg_index ix ON s.indexrelid = ix.indexrelid
    JOIN pg_indexes pi ON s.indexrelname = pi.indexname AND s.schemaname = pi.schemaname
    JOIN pg_am am ON (SELECT relam FROM pg_class WHERE oid = s.indexrelid) = am.oid
    WHERE s.schemaname = 'public'
    ORDER BY s.idx_scan ASC, s.relname, s.indexrelname;
  `;

  const indexesQuery = createQuery(() => ({
    queryKey: ["database_indexes", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: INDEXES_SQL, mode: "read" })
      });
      const data = await res.json();
      if (data.error) throw new Error(data.message || data.error);
      return (data.rows || []) as DbIndex[];
    }
  }));

  const indexes = $derived((indexesQuery.data as DbIndex[]) || []);
  const isLoading = $derived(indexesQuery.isPending);
  const error = $derived(indexesQuery.error?.message || null);
  const pageState = $derived.by(() => {
    if (isLoading) return "loading" as const;
    if (error && indexes.length === 0) return "error" as const;
    if (indexes.length === 0) return "empty" as const;
    return "ready" as const;
  });

  const filteredIndexes = $derived(
    searchQuery
      ? indexes.filter(i => i.indexname.toLowerCase().includes(searchQuery.toLowerCase()) || i.tablename.toLowerCase().includes(searchQuery.toLowerCase()))
      : indexes
  );

  function getScanColor(scans: number): string {
    if (scans === 0) return "text-red-500 bg-red-500/10";
    if (scans < 100) return "text-amber-500 bg-amber-500/10";
    return "text-green-500 bg-green-500/10";
  }

  function indexTypeLabel(indexType: string): string {
    const labelKey = INDEX_TYPE_LABEL_KEYS[indexType.toLowerCase()];
    return labelKey ? `${$t(labelKey)} (${indexType})` : indexType;
  }
</script>

<PagePattern
  kind="list"
  pageId="database-indexes"
  title={$t("Indexes.title")}
  description={`${$t("Indexes.subtitle")} ${$t("Indexes.type_help")}`}
  state={pageState}
  stateTitle={pageState === "error" ? (error || $t("Common.error")) : pageState === "empty" ? $t("Indexes.empty") : $t("Indexes.loading")}
  stateDescription={pageState === "error" ? error || undefined : undefined}
  retry={() => { void indexesQuery.refetch(); }}
  class="h-full"
>
  {#snippet actions()}
    {#if !isLoading}
      <span class="px-2.5 py-1 rounded-full bg-primary/10 text-primary text-xs font-bold">{indexes.length}</span>
    {/if}
  {/snippet}
  {#snippet toolbar()}
    <FilterToolbar bind:query={searchQuery} placeholder={$t("Indexes.search")} clearLabel={$t("Common.clear_search")} />
  {/snippet}

  {#if error}
    <div class="p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs font-mono">{error}</div>
  {/if}
  {#if filteredIndexes.length === 0}
    <DataState state="filtered-empty" title={$t("Common.no_matches")} description={$t("Common.no_matches_hint")} />
  {:else}
    <div class="rounded-xl border border-border/50 bg-background shadow-sm overflow-hidden">
      <div class="overflow-auto">
        <Table.Root class="w-full text-left text-xs">
          <Table.Header class="bg-muted/30 border-b sticky top-0">
            <Table.Row>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("Indexes.name")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Indexes.table")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Indexes.type")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground text-center">{$t("Indexes.unique")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground text-right">{$t("Indexes.size")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground text-right">{$t("Indexes.scans")}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y divide-border/20">
            {#each filteredIndexes as idx}
              <Table.Row class="hover:bg-muted/10 transition-colors">
                <Table.Cell class="px-4 py-2.5">
                  <div class="flex items-center gap-2">
                    <Hash size={13} class="text-muted-foreground/50" />
                    <span class="font-mono font-medium text-[11px]">{idx.indexname}</span>
                  </div>
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5 font-mono text-muted-foreground">{idx.tablename}</Table.Cell>
                <Table.Cell class="px-3 py-2.5">
                  <span title={idx.am_name} class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-muted text-muted-foreground">{indexTypeLabel(idx.am_name)}</span>
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-center">
                  {#if idx.is_unique}
                    <Check size={13} class="inline text-green-500" />
                  {:else}
                    <X size={13} class="inline text-muted-foreground/30" />
                  {/if}
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">{idx.idx_size}</Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-right">
                  <span class="px-1.5 py-0.5 rounded text-[10px] font-bold tabular-nums {getScanColor(idx.idx_scan)}">{Number(idx.idx_scan).toLocaleString()}</span>
                </Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
    </div>
  {/if}
</PagePattern>
