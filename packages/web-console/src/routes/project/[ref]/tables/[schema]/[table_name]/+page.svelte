<script lang="ts">
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import {
    buildTableRowsResource,
    parseTableColumnsResponse,
    tableColumnsEndpoint,
    tableRowsResourceName,
    type TableColumnMetadata,
  } from "$lib/admin/resources";
  import { matchingTableTenant, type TableRowsIdentity } from "$lib/admin/table-rows";
  import { requestValidatedJson } from "$lib/validated-json";
  import SchemaCodegenDrawer from "$lib/components/SchemaCodegenDrawer.svelte";
  import TableRowMutationDrawers from "./TableRowMutationDrawers.svelte";
  import type { CodegenTableSpec } from "$lib/schema-codegen";
  import {
    captureAdminContext,
    provideAdminContext,
    type ResourceDefinition,
    type TenantContext,
  } from "@svadmin/core";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import { t } from "svelte-i18n";
  import { ArrowUpRight, BookOpen, ChevronRight, Code2, Database, GitFork, Plus, Pencil, ShieldCheck, Table as TableIcon } from "lucide-svelte";

  const parentAdminContext = captureAdminContext();
  const projectRef = $derived(page.params.ref ?? "");
  const schema = $derived(page.params.schema ?? "");
  const tableName = $derived(page.params.table_name ?? "");
  const currentResourceName = $derived(tableRowsResourceName(projectRef, schema, tableName));
  const safeIdentifier = (value: string) => value.replaceAll('"', '""');
  const sqlHref = $derived(
    `${resolve("/project/[ref]/sql", { ref: projectRef })}?sql=${encodeURIComponent(`SELECT * FROM "${safeIdentifier(schema)}"."${safeIdentifier(tableName)}" LIMIT 100;`)}&name=${encodeURIComponent(tableName)}`,
  );
  const visualizerHref = $derived(
    `${resolve("/project/[ref]/database/visualizer", { ref: projectRef })}?schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(tableName)}`,
  );
  let tableResource = $state<ResourceDefinition>();
  let loadedColumns = $state<TableColumnMetadata[]>([]);
  let showCodegen = $state(false);
  let showRowMutation = $state(false);
  let rowMutationMode = $state<"insert" | "edit">("insert");
  let tableMutationVersion = $state(0);
  let retainedResources = $state<ResourceDefinition[]>([]);
  let loading = $state(true);
  let errorMessage = $state("");
  let retryKey = $state(0);

  const codegenSpecs = $derived<CodegenTableSpec[]>(
    loadedColumns.length === 0
      ? []
      : [
          {
            schema,
            table: tableName,
            columns: loadedColumns.map((col) => ({
              name: col.column_name,
              type: col.data_type || col.udt_name || "text",
              nullable: col.is_nullable === true || String(col.is_nullable).toUpperCase() === "YES",
              hasDefault: col.column_default !== null && col.column_default !== undefined && String(col.column_default) !== "",
              isPrimaryKey: Boolean(col.is_primary_key),
            })),
          },
        ],
  );

  provideAdminContext({
    get providerBundle() { return parentAdminContext.providerBundle; },
    get resources() {
      const names = new Set(retainedResources.map((resource) => resource.name));
      return [
        ...parentAdminContext.resources.filter((resource) => !names.has(resource.name)),
        ...retainedResources,
      ];
    },
    get tenant() { return parentAdminContext.tenant; },
  });

  function loadTableResource(
    identity: TableRowsIdentity,
    tenant: TenantContext | undefined,
    signal: AbortSignal,
  ) {
    if (!matchingTableTenant(tenant, identity)) throw new Error("Project context unavailable");
    return requestValidatedJson(
      tableColumnsEndpoint(identity.projectRef, identity.schema, identity.tableName),
      apiClient,
      (payload) => {
        const columns = parseTableColumnsResponse(payload);
        return {
          columns,
          resource: buildTableRowsResource({ ...identity, columns }),
        };
      },
      { signal },
    );
  }

  $effect(() => {
    void retryKey;
    const ref = projectRef;
    const schemaName = schema;
    const name = tableName;
    const tenant = parentAdminContext.tenant;
    const identity = { projectRef: ref, schema: schemaName, tableName: name };
    const controller = new AbortController();
    let cancelled = false;

    tableResource = undefined;
    loadedColumns = [];
    errorMessage = "";
    loading = true;

    if (!matchingTableTenant(tenant, identity)) {
      errorMessage = "Project context unavailable";
      loading = false;
      return () => {
        cancelled = true;
        controller.abort();
      };
    }

    void loadTableResource(identity, tenant, controller.signal)
      .then(({ resource, columns }) => {
        if (!cancelled) {
          tableResource = resource;
          loadedColumns = columns;
          retainedResources = [...retainedResources.filter((item) => item.name !== resource.name).slice(-3), resource];
        }
      })
      .catch(() => {
        if (!cancelled && !controller.signal.aborted) {
          errorMessage = "Failed to load table columns";
        }
      })
      .finally(() => {
        if (!cancelled) loading = false;
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  });
</script>

<div class="flex flex-col space-y-4">
  <div class="flex items-center gap-2 rounded-md border bg-muted/20 px-4 py-2 text-sm text-muted-foreground">
    <Database size={14} />
    <a
      href={resolve("/project/[ref]/tables", { ref: projectRef })}
      class="transition-colors hover:text-foreground"
    >{$t("TableViewer.tables_breadcrumb")}</a>
    <ChevronRight size={14} class="opacity-50" />
    <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{schema}</span>
    <ChevronRight size={14} class="opacity-50" />
    <TableIcon size={14} class="text-primary" />
    <span class="font-mono text-xs font-semibold tracking-wide text-foreground">{tableName}</span>
  </div>

  <div class="mb-2 mt-2 flex flex-wrap items-center justify-between gap-3">
    <div class="flex items-center gap-3">
      <h1 class="text-2xl font-bold">{$t("TableViewer.title")}</h1>
      <span class="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
        <ShieldCheck size={12} />
        {$t("TableViewer.readonly_badge")}
      </span>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onclick={() => { rowMutationMode = "insert"; showRowMutation = true; }}
        disabled={loadedColumns.length === 0}
        class="inline-flex items-center gap-1.5 rounded-lg border bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:brightness-110 disabled:opacity-50"
      >
        <Plus size={13} />
        {$t("TableViewer.insert_row")}
      </button>
      <button
        type="button"
        onclick={() => { rowMutationMode = "edit"; showRowMutation = true; }}
        disabled={loadedColumns.length === 0}
        class="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40 disabled:opacity-50"
      >
        <Pencil size={13} class="text-primary" />
        {$t("TableViewer.edit_or_delete_row")}
      </button>
      <button
        type="button"
        onclick={() => { showCodegen = true; }}
        disabled={loadedColumns.length === 0}
        class="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40 disabled:opacity-50"
      >
        <Code2 size={13} class="text-primary" />
        {$t("Codegen.generate_button")}
      </button>
      <a
        href={sqlHref}
        class="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40"
      >
        <Code2 size={13} class="text-primary" />
        {$t("TableViewer.open_sql")}
      </a>
      <a
        href={resolve("/project/[ref]/database/rls-tester", { ref: projectRef })}
        class="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40"
      >
        <ShieldCheck size={13} class="text-primary" />
        {$t("TableViewer.rls_tester")}
      </a>
      <a
        href={visualizerHref}
        class="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40"
      >
        <GitFork size={13} class="text-primary" />
        {$t("TableViewer.schema_visualizer")}
      </a>
      <a
        href={resolve("/project/[ref]/api", { ref: projectRef })}
        class="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40"
      >
        <BookOpen size={13} class="text-primary" />
        {$t("TableViewer.api_docs")}
        <ArrowUpRight size={12} class="opacity-60" />
      </a>
    </div>
  </div>

  <div class="relative min-h-[600px] flex-1 overflow-hidden rounded-xl border bg-background shadow-sm">
    {#if loading}
      <div class="flex min-h-[600px] items-center justify-center text-sm text-muted-foreground" aria-live="polite">
        Loading table columns…
      </div>
    {:else if errorMessage}
      <div class="flex min-h-[600px] flex-col items-center justify-center gap-3 px-6 text-center text-sm text-destructive" role="alert">
        <span>{errorMessage}</span>
        <button
          type="button"
          onclick={() => { retryKey += 1; }}
          class="rounded-lg border px-3 py-1.5 text-xs font-semibold text-foreground hover:bg-muted/50"
        >Retry</button>
      </div>
    {:else if tableResource?.name === currentResourceName}
      {#snippet customDefaultRenderer({ value }: { value: unknown })}
        <div class="max-w-[200px] truncate" title={String(value)}>
          <span class={["text-xs text-foreground", (typeof value === "number" || typeof value === "boolean") && "font-mono tabular-nums text-blue-500"]}>
            {value === null ? "null" : String(value)}
          </span>
        </div>
      {/snippet}

      {#key `${currentResourceName}:${tableMutationVersion}`}
        <AutoTable
          resourceName={currentResourceName}
          defaultCellRenderer={customDefaultRenderer}
          selectable={false}
        />
      {/key}
    {/if}
  </div>

  <SchemaCodegenDrawer
    bind:open={showCodegen}
    specs={codegenSpecs}
    apiUrl={typeof window !== "undefined" ? window.location.origin : "https://api.supacloud.local"}
  />

  <TableRowMutationDrawers
    bind:open={showRowMutation}
    bind:mode={rowMutationMode}
    {projectRef}
    {schema}
    {tableName}
    columns={loadedColumns}
    onMutated={() => { tableMutationVersion += 1; }}
  />
</div>
