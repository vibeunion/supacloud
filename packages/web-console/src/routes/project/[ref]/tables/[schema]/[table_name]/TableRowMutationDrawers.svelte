<script lang="ts">
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import { apiClient } from "$lib/api";
  import { readDatabaseSqlResponse } from "$lib/database-sql-response";
  import { t } from "svelte-i18n";
  import { Loader2, Plus, Save, Trash2, X } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import {
    buildDeleteRowSql,
    buildInsertRowSql,
    buildUpdateRowSql,
    type TableColumnSqlMeta,
  } from "./table-editor-sql";

  let {
    open = $bindable(false),
    mode = $bindable<"insert" | "edit">("insert"),
    projectRef,
    schema,
    tableName,
    columns,
    onMutated,
  }: {
    open?: boolean;
    mode?: "insert" | "edit";
    projectRef: string;
    schema: string;
    tableName: string;
    columns: readonly TableColumnSqlMeta[];
    onMutated?: () => void;
  } = $props();

  const pkColumn = $derived(
    columns.find((c) => c.is_primary_key)?.column_name ?? columns[0]?.column_name ?? "id",
  );
  let formValues = $state<Record<string, string>>({});
  let pkLookupValue = $state("");
  let busy = $state(false);
  let errorText = $state<string | null>(null);

  $effect(() => {
    if (open) {
      errorText = null;
      const initial: Record<string, string> = {};
      for (const col of columns) {
        initial[col.column_name] = formValues[col.column_name] ?? "";
      }
      formValues = initial;
    }
  });

  async function runSql(sql: string) {
    busy = true;
    errorText = null;
    try {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql, mode: "migration" }),
      });
      await readDatabaseSqlResponse(res);
      toast.success($t("TableViewer.mutation_success"));
      open = false;
      formValues = {};
      pkLookupValue = "";
      onMutated?.();
    } catch (err: unknown) {
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  function submitInsert() {
    const sql = buildInsertRowSql(schema, tableName, formValues, columns);
    void runSql(sql);
  }

  function submitUpdate() {
    if (!pkLookupValue.trim()) {
      errorText = $t("TableViewer.pk_required");
      return;
    }
    const nonEmpty = Object.fromEntries(
      Object.entries(formValues).filter(([col, val]) => col !== pkColumn && val !== ""),
    );
    if (Object.keys(nonEmpty).length === 0) {
      errorText = $t("TableViewer.no_fields_updated");
      return;
    }
    const sql = buildUpdateRowSql(schema, tableName, pkColumn, pkLookupValue.trim(), nonEmpty, columns);
    void runSql(sql);
  }

  function submitDelete() {
    if (!pkLookupValue.trim()) {
      errorText = $t("TableViewer.pk_required");
      return;
    }
    if (!confirm($t("TableViewer.delete_confirm", { values: { pk: pkLookupValue.trim() } }))) return;
    const sql = buildDeleteRowSql(schema, tableName, pkColumn, pkLookupValue.trim(), columns);
    void runSql(sql);
  }
</script>

{#if open}
  <div class="fixed inset-0 z-50 flex justify-end bg-background/60 backdrop-blur-xs">
    <div class="flex h-full w-full max-w-md flex-col border-l bg-card shadow-xl">
      <div class="flex items-center justify-between border-b px-5 py-4">
        <div class="flex items-center gap-2">
          <h2 class="text-sm font-semibold">
            {mode === "insert" ? $t("TableViewer.insert_row") : $t("TableViewer.edit_or_delete_row")}
          </h2>
          <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{schema}.{tableName}</span>
        </div>
        <button type="button" onclick={() => { open = false; }} class="text-muted-foreground hover:text-foreground">
          <X size={16} />
        </button>
      </div>

      <div class="flex gap-2 border-b px-5 py-2">
        <Button type="button" size="sm" variant={mode === "insert" ? "default" : "ghost"} onclick={() => { mode = "insert"; }}>
          <Plus size={12} /> {$t("TableViewer.insert_row")}
        </Button>
        <Button type="button" size="sm" variant={mode === "edit" ? "default" : "ghost"} onclick={() => { mode = "edit"; }}>
          <Save size={12} /> {$t("TableViewer.edit_or_delete_row")}
        </Button>
      </div>

      <div class="flex-1 overflow-y-auto p-5 space-y-3 text-xs">
        {#if errorText}
          <div class="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-destructive">{errorText}</div>
        {/if}

        {#if mode === "edit"}
          <label class="block space-y-1">
            <span class="font-semibold text-foreground">{$t("TableViewer.target_pk")} ({pkColumn})</span>
            <Input type="text" bind:value={pkLookupValue} placeholder={$t("TableViewer.pk_placeholder")} class="font-mono text-xs" />
          </label>
        {/if}

        {#each columns as col (col.column_name)}
          {#if mode === "insert" || col.column_name !== pkColumn}
            <label class="block space-y-1">
              <span class="flex items-center justify-between text-muted-foreground">
                <span class="font-mono text-foreground">{col.column_name}</span>
                <span class="text-[10px]">{col.data_type || col.udt_name || "text"}</span>
              </span>
              <Input
                type="text"
                value={formValues[col.column_name] ?? ""}
                oninput={(e) => {
                  const target = e.currentTarget as HTMLInputElement;
                  formValues = { ...formValues, [col.column_name]: target.value };
                }}
                placeholder={mode === "insert" ? $t("TableViewer.leave_blank_default") : $t("TableViewer.leave_blank_skip")}
                class="font-mono text-xs"
              />
            </label>
          {/if}
        {/each}
      </div>

      <div class="flex items-center justify-between border-t px-5 py-3">
        {#if mode === "edit"}
          <Button type="button" variant="destructive" size="sm" disabled={busy || !pkLookupValue.trim()} onclick={submitDelete}>
            <Trash2 size={12} /> {$t("Common.delete")}
          </Button>
        {:else}
          <span></span>
        {/if}
        <div class="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onclick={() => { open = false; }}>{$t("Common.cancel")}</Button>
          <Button type="button" size="sm" disabled={busy} onclick={mode === "insert" ? submitInsert : submitUpdate}>
            {#if busy}<Loader2 size={12} class="animate-spin" />{:else}<Save size={12} />{/if}
            {mode === "insert" ? $t("TableViewer.submit_insert") : $t("TableViewer.submit_update")}
          </Button>
        </div>
      </div>
    </div>
  </div>
{/if}
