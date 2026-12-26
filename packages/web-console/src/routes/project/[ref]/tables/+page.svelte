<script lang="ts">
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import { apiClient } from "$lib/api";
  import { tableRowsRouteParams } from "$lib/admin/resources";
  import { createMutation } from "@tanstack/svelte-query";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { Loader2, Plus, TableProperties, Trash2 } from "lucide-svelte";
  import {
    initialTableColumns,
    tableColumnTypes,
    tableColumnWithType,
    type TableColumnDraft,
    type TableColumnType,
  } from "./table-draft";
  import { isValidTableForm, type TableFormValues } from "./table-form";

  const projectRef = $derived(page.params.ref!);
  let tableName = $state("");
  let tableListEpoch = $state(0);
  let columns = $state<TableColumnDraft[]>(initialTableColumns());
  let formError = $state<string | null>(null);

  function addColumn(): void {
    if (columns.length < 64) columns = [...columns, { name: "", type: "text", nullable: true }];
  }

  function removeColumn(index: number): void {
    if (index > 0) columns = columns.filter((_, columnIndex) => columnIndex !== index);
  }

  function updateColumnType(index: number, type: TableColumnType): void {
    columns = columns.map((column, columnIndex) => (
      columnIndex === index ? tableColumnWithType(column, type) : column
    ));
  }

  function normalizeRowEstimate(value: unknown): number | null {
    const count = typeof value === "number" ? value : Number(value);
    return Number.isFinite(count) && count >= 0 ? Math.floor(count) : null;
  }

  function tableTypeLabel(value: unknown): string {
    if (String(value) === "BASE TABLE") return $t("Tables.base_table");
    return String(value || "-");
  }

  function schemaLabel(value: unknown): string {
    if (String(value).toLowerCase() === "public") return $t("Tables.public_schema");
    return String(value || "-");
  }

  const createTableMutation = createMutation(() => ({
    mutationFn: async (input: TableFormValues) => {
      const response = await apiClient(`/v1/projects/${projectRef}/database/tables`, {
        method: "POST",
        body: JSON.stringify(input),
      });
      const payload = await response.json() as { message?: unknown; error?: unknown };
      if (!response.ok) {
        const message = typeof payload.message === "string"
          ? payload.message
          : typeof payload.error === "string" ? payload.error : $t("Tables.create_failed");
        throw new Error(message);
      }
      return payload;
    },
    onSuccess: () => {
      toast.success($t("Tables.create_success", { values: { name: tableName.trim() } }));
      tableName = "";
      columns = initialTableColumns();
      formError = null;
      tableListEpoch += 1;
    },
  }));

  function submitTable(): void {
    const input = { name: tableName.trim(), columns };
    if (!isValidTableForm(input)) {
      formError = $t("Tables.invalid_form");
      return;
    }
    formError = null;
    createTableMutation.mutate(input);
  }
</script>

<div class="flex flex-col space-y-4">
  <div class="flex items-center gap-3">
    <div>
      <h1 class="text-2xl font-bold">{$t("Navigation.table_editor") || "Database Tables"}</h1>
      <p class="text-sm text-muted-foreground mt-1">{$t("Tables.description")}</p>
    </div>
  </div>

  <div class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
    <div class="rounded-xl bg-background overflow-hidden relative min-h-[500px] border">
      {#key `${projectRef}-${tableListEpoch}`}
        {#snippet tableNameRenderer({ value, record }: { value: unknown, record: Record<string, unknown> })}
          <div class="flex items-center gap-2">
            <TableProperties size={14} class="text-primary" />
            <a href={resolve(
              "/project/[ref]/tables/[schema]/[table_name]",
              tableRowsRouteParams(projectRef, String(record.table_schema), String(value)),
            )} class="font-mono font-medium text-sm text-foreground hover:text-primary hover:underline transition-colors block py-1">
              {String(value ?? "")}
            </a>
          </div>
        {/snippet}

        {#snippet schemaRenderer({ value }: { value: unknown })}
          <span class="px-2 py-0.5 bg-primary/10 text-primary text-[10px] rounded-full uppercase font-medium tracking-wider">
            <span title={String(value)}>{schemaLabel(value)}</span>
          </span>
        {/snippet}

        {#snippet typeRenderer({ value }: { value: unknown })}
          <span class="text-xs text-muted-foreground" title={String(value)}>{tableTypeLabel(value)}</span>
        {/snippet}

        {#snippet rowsRenderer({ value }: { value: unknown })}
          {let count = $derived(normalizeRowEstimate(value))}
          <span class="text-xs text-muted-foreground tabular-nums whitespace-nowrap">
            {count === null ? "—" : $t("Tables.estimated_rows", { values: { count } })}
          </span>
        {/snippet}

        <AutoTable
          resourceName={`v1/projects/${projectRef}/database/tables`}
          columns={{ table_name: tableNameRenderer, table_schema: schemaRenderer, table_type: typeRenderer, row_estimate: rowsRenderer }}
        />
      {/key}
    </div>

    <section class="rounded-xl border bg-card overflow-hidden h-fit">
      <div class="border-b px-5 py-4">
        <h2 class="font-semibold text-sm flex items-center gap-2"><Plus size={16} /> {$t("Tables.create_title")}</h2>
        <p class="text-xs text-muted-foreground mt-1">{$t("Tables.create_description")}</p>
      </div>
      <form class="p-5 space-y-4" onsubmit={(event) => { event.preventDefault(); submitTable(); }}>
        <label class="block space-y-1.5">
          <span class="text-xs font-medium text-muted-foreground">{$t("Tables.table_name")}</span>
          <Input bind:value={tableName} required maxlength={63} pattern="[A-Za-z_][A-Za-z0-9_]*" class="w-full text-sm font-mono" placeholder="orders" autocomplete="off" />
        </label>

        <div class="space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-xs font-medium text-muted-foreground">{$t("Tables.columns")}</span>
            <button type="button" onclick={addColumn} disabled={columns.length >= 64} class="inline-flex items-center gap-1 text-xs text-primary hover:underline disabled:opacity-50 disabled:no-underline">
              <Plus size={13} /> {$t("Tables.add_column")}
            </button>
          </div>
          {#each columns as column, index (column)}
            <div class="grid grid-cols-[minmax(0,1fr)_112px_auto] gap-2 items-center">
              <Input bind:value={column.name} required maxlength={63} pattern="[A-Za-z_][A-Za-z0-9_]*" class="min-w-0 text-xs font-mono" aria-label={$t("Tables.column_name_aria", { values: { index: index + 1 } })} />
              <NativeCustomizableSelect
                value={column.type}
                onchange={(next) => updateColumnType(index, next as TableColumnType)}
                ariaLabel={$t("Tables.column_type_aria", { values: { index: index + 1 } })}
                options={tableColumnTypes.map((type) => ({ value: type, label: $t(`Tables.type_${type.replaceAll(" ", "_")}`) }))}
                class="font-mono text-xs"
              />
              {#if index === 0}
                <span class="text-[10px] text-muted-foreground whitespace-nowrap">{$t("Tables.primary_key")}</span>
              {:else}
                <button type="button" onclick={() => removeColumn(index)} class="p-2 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10" aria-label={$t("Tables.remove_column_aria", { values: { name: column.name || index + 1 } })}>
                  <Trash2 size={14} />
                </button>
              {/if}
              {#if index > 0}
                <label class="col-span-3 flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" bind:checked={column.nullable} class="rounded" /> {$t("Tables.nullable")}
                </label>
              {/if}
            </div>
          {/each}
        </div>

        {#if formError || createTableMutation.error}
          <div class="rounded-md border border-destructive/20 bg-destructive/10 p-3 text-xs text-destructive">
            {formError || createTableMutation.error?.message}
          </div>
        {/if}
        <button disabled={createTableMutation.isPending || !tableName.trim() || columns.some((column) => !column.name.trim())} class="w-full flex items-center justify-center gap-2 px-4 py-2 rounded-md bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50">
          {#if createTableMutation.isPending}
            <Loader2 size={14} class="animate-spin" />
          {:else}
            <Plus size={14} />
          {/if}
          {$t("Tables.create_action")}
        </button>
      </form>
    </section>
  </div>
</div>
