<script lang="ts">
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import {
    SCHEMA_GRAPH_SQL,
    layoutSchemaGraph,
    parseSchemaGraph,
    type PositionedSchemaTable,
  } from "$lib/schema-visualizer";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import { Code2, Database, GitFork, KeyRound, Link2, RotateCcw, Table2, ZoomIn, ZoomOut } from "lucide-svelte";
  import { t } from "svelte-i18n";

  const projectRef = $derived(page.params.ref ?? "");
  const searchParams = $derived("url" in page && page.url ? page.url.searchParams : null);

  let selectedSchema = $state("public");
  let filterText = $state("");
  let selectedTableKey = $state<string | null>(null);
  let zoom = $state(1);

  $effect(() => {
    const requestedSchema = searchParams?.get("schema")?.trim();
    const requestedTable = searchParams?.get("table")?.trim();
    if (requestedSchema) selectedSchema = requestedSchema;
    if (requestedTable) selectedTableKey = `${requestedSchema || selectedSchema}.${requestedTable}`;
  });

  const graphQuery = createQuery(() => ({
    queryKey: ["schema-visualizer", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: SCHEMA_GRAPH_SQL, mode: "read" }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.message || data.error || "Failed to load schema graph");
      }
      const rows = Array.isArray(data.rows) ? data.rows : [];
      return parseSchemaGraph(rows);
    },
  }));

  const rawGraph = $derived(graphQuery.data ?? { tables: [], edges: [] });
  const availableSchemas = $derived.by(() => {
    const set = new Set<string>(rawGraph.tables.map((tbl) => tbl.schema));
    if (set.size === 0) set.add("public");
    return [...set].sort((a, b) => (a === "public" ? -1 : b === "public" ? 1 : a.localeCompare(b)));
  });

  $effect(() => {
    if (availableSchemas.length > 0 && !availableSchemas.includes(selectedSchema)) {
      selectedSchema = availableSchemas[0] ?? "public";
    }
  });

  const scopedTables = $derived.by(() => {
    const q = filterText.trim().toLowerCase();
    return rawGraph.tables.filter((tbl) => {
      if (tbl.schema !== selectedSchema) return false;
      if (!q) return true;
      return tbl.name.toLowerCase().includes(q)
        || tbl.columns.some((col) => col.name.toLowerCase().includes(q));
    });
  });

  const scopedTableKeys = $derived(new Set(scopedTables.map((tbl) => `${tbl.schema}.${tbl.name}`)));
  const scopedEdges = $derived(
    rawGraph.edges.filter(
      (edge) =>
        scopedTableKeys.has(`${edge.sourceSchema}.${edge.sourceTable}`)
        && scopedTableKeys.has(`${edge.targetSchema}.${edge.targetTable}`),
    ),
  );

  const layout = $derived(layoutSchemaGraph(scopedTables, scopedEdges));

  const highlightedTables = $derived.by(() => {
    if (!selectedTableKey) return null;
    const set = new Set<string>([selectedTableKey]);
    for (const edge of layout.edges) {
      const sourceKey = `${edge.sourceSchema}.${edge.sourceTable}`;
      const targetKey = `${edge.targetSchema}.${edge.targetTable}`;
      if (sourceKey === selectedTableKey || targetKey === selectedTableKey) {
        set.add(sourceKey);
        set.add(targetKey);
      }
    }
    return set;
  });

  const pageState = $derived.by(() => {
    if (graphQuery.isPending) return "loading" as const;
    if (graphQuery.isError) return "error" as const;
    if (rawGraph.tables.length === 0) return "empty" as const;
    return "ready" as const;
  });

  function tableKey(tbl: PositionedSchemaTable): string {
    return `${tbl.schema}.${tbl.name}`;
  }

  function safeQuote(value: string): string {
    return `"${value.replaceAll('"', '""')}"`;
  }
</script>

<PagePattern
  kind="list"
  pageId="database-visualizer"
  title={$t("SchemaVisualizer.title")}
  description={$t("SchemaVisualizer.subtitle")}
  state={pageState}
  stateTitle={pageState === "error"
    ? (graphQuery.error?.message || $t("Common.error"))
    : pageState === "empty"
      ? $t("SchemaVisualizer.empty")
      : $t("SchemaVisualizer.loading")}
  stateDescription={pageState === "error" ? graphQuery.error?.message : undefined}
  retry={() => { void graphQuery.refetch(); }}
  class="h-full"
>
  {#snippet actions()}
    <div class="flex flex-wrap items-center gap-2">
      <span class="rounded-md border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground tabular-nums">
        {layout.tables.length} {$t("SchemaVisualizer.tables_count")} · {layout.edges.length} {$t("SchemaVisualizer.foreign_keys")}
      </span>
      <div class="inline-flex items-center rounded-md border bg-background">
        <button
          type="button"
          onclick={() => { zoom = Math.max(0.5, Number((zoom - 0.1).toFixed(2))); }}
          aria-label={$t("SchemaVisualizer.zoom_out")}
          title={$t("SchemaVisualizer.zoom_out")}
          class="p-1.5 text-muted-foreground hover:text-foreground"
        >
          <ZoomOut class="size-3.5" />
        </button>
        <span class="px-2 text-xs font-mono tabular-nums">{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          onclick={() => { zoom = Math.min(1.5, Number((zoom + 0.1).toFixed(2))); }}
          aria-label={$t("SchemaVisualizer.zoom_in")}
          title={$t("SchemaVisualizer.zoom_in")}
          class="p-1.5 text-muted-foreground hover:text-foreground"
        >
          <ZoomIn class="size-3.5" />
        </button>
        <button
          type="button"
          onclick={() => { zoom = 1; }}
          aria-label={$t("SchemaVisualizer.zoom_reset")}
          title={$t("SchemaVisualizer.zoom_reset")}
          class="border-l p-1.5 text-muted-foreground hover:text-foreground"
        >
          <RotateCcw class="size-3.5" />
        </button>
      </div>
    </div>
  {/snippet}

  {#snippet toolbar()}
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2">
        <label class="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <Database class="size-3.5 text-primary" />
          <span>{$t("SchemaVisualizer.schema_label")}</span>
          <NativeCustomizableSelect
            bind:value={selectedSchema}
            onchange={() => { selectedTableKey = null; }}
            options={availableSchemas.map((schemaName) => ({ value: schemaName, label: schemaName }))}
            class="h-8 text-xs"
          />
        </label>
        {#if selectedTableKey}
          <Button variant="ghost" size="sm" onclick={() => { selectedTableKey = null; }}>
            {$t("SchemaVisualizer.clear_selection")}
          </Button>
        {/if}
      </div>

      <div class="min-w-56 flex-1 max-w-sm">
        <FilterToolbar
          bind:query={filterText}
          placeholder={$t("SchemaVisualizer.search_placeholder")}
          clearLabel={$t("Common.clear_search")}
        />
      </div>
    </div>
  {/snippet}

  {#if layout.tables.length === 0}
    <DataState state="filtered-empty" title={$t("Common.no_matches")} description={$t("Common.no_matches_hint")} />
  {:else}
    <div class="overflow-auto rounded-xl border bg-muted/20 p-3" style="min-height: 520px;">
      <div
        class="relative origin-top-left transition-transform"
        style={`width: ${layout.width}px; height: ${layout.height}px; transform: scale(${zoom});`}
      >
        <svg
          class="pointer-events-none absolute inset-0"
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
        >
          {#each layout.edges as edge (edge.id)}
            {let isFocused = $derived(!selectedTableKey || `${edge.sourceSchema}.${edge.sourceTable}` === selectedTableKey || `${edge.targetSchema}.${edge.targetTable}` === selectedTableKey)}
            <path
              d={edge.path}
              fill="none"
              stroke="currentColor"
              stroke-width={isFocused ? 2 : 1.2}
              stroke-dasharray={edge.isSelfReferential ? "4 3" : undefined}
              class={isFocused ? "text-primary/75" : "text-border/60"}
            />
          {/each}
        </svg>

        {#each layout.tables as tbl (`${tbl.schema}.${tbl.name}`)}
          {let key = $derived(tableKey(tbl))}
          {let dimmed = $derived(highlightedTables !== null && !highlightedTables.has(key))}
          {let selected = $derived(selectedTableKey === key)}
          <div
            class="absolute flex flex-col overflow-hidden rounded-xl border bg-card shadow-sm transition-all {selected ? 'border-primary ring-2 ring-ring/25' : 'border-border hover:border-primary/50'} {dimmed ? 'opacity-45' : 'opacity-100'}"
            style={`left: ${tbl.x}px; top: ${tbl.y}px; width: ${tbl.width}px; height: ${tbl.height}px;`}
          >
            <button
              type="button"
              onclick={() => { selectedTableKey = selected ? null : key; }}
              class="flex h-[44px] w-full items-center justify-between border-b bg-muted/40 px-3 text-left"
            >
              <span class="flex items-center gap-1.5 font-mono text-xs font-semibold text-foreground truncate">
                <GitFork class="size-3.5 shrink-0 text-primary" />
                <span class="truncate">{tbl.name}</span>
              </span>
              <span class="rounded bg-background px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground tabular-nums">
                {tbl.columns.length}
              </span>
            </button>

            <div class="flex-1 divide-y divide-border/30">
              {#each tbl.columns as col (col.name)}
                <div class="flex h-[28px] items-center justify-between gap-2 px-3 text-xs">
                  <span class="flex min-w-0 items-center gap-1.5 truncate font-mono text-foreground">
                    {#if col.isPrimaryKey}
                      <span title={$t("SchemaVisualizer.primary_key")} class="inline-flex items-center rounded bg-amber-500/15 px-1 text-[10px] font-semibold text-amber-600">
                        <KeyRound class="size-2.5 mr-0.5" />PK
                      </span>
                    {:else if col.isForeignKey}
                      <span title={`${col.referencesSchema}.${col.referencesTable}.${col.referencesColumn}`} class="inline-flex items-center rounded bg-primary/15 px-1 text-[10px] font-semibold text-primary">
                        <Link2 class="size-2.5 mr-0.5" />FK
                      </span>
                    {/if}
                    <span class="truncate">{col.name}</span>
                  </span>
                  <span class="shrink-0 font-mono text-[11px] text-muted-foreground">
                    {col.dataType}{col.nullable ? "?" : ""}
                  </span>
                </div>
              {/each}
            </div>

            <div class="flex h-[34px] items-center justify-between border-t bg-muted/20 px-3 text-[11px]">
              <a
                href={`/project/${projectRef}/tables/${encodeURIComponent(tbl.schema)}/${encodeURIComponent(tbl.name)}`}
                class="inline-flex items-center gap-1 font-medium text-primary hover:underline"
              >
                <Table2 class="size-3" />
                {$t("SchemaVisualizer.open_table")}
              </a>
              <a
                href={`/project/${projectRef}/sql?sql=${encodeURIComponent(`SELECT * FROM ${safeQuote(tbl.schema)}.${safeQuote(tbl.name)} LIMIT 100;`)}&name=${encodeURIComponent(tbl.name)}`}
                class="inline-flex items-center gap-1 font-medium text-muted-foreground hover:text-foreground"
              >
                <Code2 class="size-3" />
                {$t("SchemaVisualizer.open_sql")}
              </a>
            </div>
          </div>
        {/each}
      </div>
    </div>
  {/if}
</PagePattern>
