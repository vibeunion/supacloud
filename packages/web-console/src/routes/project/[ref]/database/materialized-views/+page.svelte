<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormTextArea from "@svadmin/ui/components/pro-form/ProFormTextArea.svelte";
  import ProFormSwitch from "@svadmin/ui/components/pro-form/ProFormSwitch.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { createMutation, createQuery } from "@tanstack/svelte-query";
  import { Loader2, Plus, RefreshCw, Trash2 } from "lucide-svelte";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import type { FieldDefinition } from "@svadmin/core";

  interface MaterializedView {
    schemaname: string;
    matviewname: string;
    matviewowner?: string;
    hasindexes: boolean;
    ispopulated: boolean;
    definition: string;
    total_bytes?: number;
  }

  const projectRef = $derived(page.params.ref);
  let name = $state("");
  let schema = $state("public");
  let definition = $state("select 1 as value");
  let withData = $state(true);

  const viewsQuery = createQuery(() => ({
    queryKey: ["materialized-views", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/materialized-views`);
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || $t("MaterializedViews.load_failed"));
      return (Array.isArray(data) ? data : []) as MaterializedView[];
    },
  }));

  const createViewMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/materialized-views`, {
        method: "POST",
        body: JSON.stringify({ schema, name, definition, withData }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || $t("MaterializedViews.create_failed"));
      return data;
    },
    onSuccess: () => {
      toast.success($t("MaterializedViews.create_success"));
      name = "";
      viewsQuery.refetch();
    },
  }));

  const refreshMutation = createMutation(() => ({
    mutationFn: async ({ schemaname, matviewname }: MaterializedView) => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/materialized-views/${schemaname}/${matviewname}/refresh`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || $t("MaterializedViews.refresh_failed"));
      return data;
    },
    onSuccess: () => {
      toast.success($t("MaterializedViews.refresh_success"));
      viewsQuery.refetch();
    },
  }));

  const deleteMutation = createMutation(() => ({
    mutationFn: async ({ schemaname, matviewname }: MaterializedView) => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/materialized-views/${schemaname}/${matviewname}?if_exists=true`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || $t("MaterializedViews.delete_failed"));
      return data;
    },
    onSuccess: () => {
      toast.success($t("MaterializedViews.delete_success"));
      viewsQuery.refetch();
    },
  }));

  const views = $derived(
    (viewsQuery.data || []).map((v) => ({ ...v, _key: `${v.schemaname}.${v.matviewname}` })),
  );
  const error = $derived(
    viewsQuery.error?.message ||
      createViewMutation.error?.message ||
      refreshMutation.error?.message ||
      deleteMutation.error?.message ||
      null,
  );

  const fieldDefs = $derived<FieldDefinition[]>([
    { key: "matviewname", label: $t("MaterializedViews.name"), type: "text", sortable: true },
    { key: "ispopulated", label: $t("MaterializedViews.status"), type: "boolean" },
    { key: "total_bytes", label: $t("MaterializedViews.size"), type: "text", align: "right" },
  ]);

  function formatBytes(value: number | undefined): string {
    if (!value) return "0 B";
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
  }
</script>

{#snippet nameCell({ record }: { value: unknown; record: Record<string, unknown> })}
    <div>
      <div class="font-mono text-xs">{String(record.schemaname ?? "")}.{String(record.matviewname ?? "")}</div>
      <div class="max-w-md truncate text-[11px] text-muted-foreground">{String(record.definition ?? "")}</div>
    </div>
  {/snippet}

{#snippet statusCell({ value }: { value: unknown; record: Record<string, unknown> })}
    <StatusBadge
      status={value ? "success" : "warning"}
      label={value ? $t("MaterializedViews.populated") : $t("MaterializedViews.not_populated")}
    />
  {/snippet}

{#snippet sizeCell({ value }: { value: unknown; record: Record<string, unknown> })}
    <span class="font-mono text-xs tabular-nums">{formatBytes(typeof value === "number" ? value : undefined)}</span>
  {/snippet}

{#snippet viewActions({ record }: { record: Record<string, unknown>; id: string | number })}
    {let view = $derived(record as unknown as MaterializedView)}
    <div class="flex justify-end gap-1">
      <Button variant="outline" size="icon-sm" type="button" onclick={() => refreshMutation.mutate(view)} title={$t("MaterializedViews.refresh")}>
        <RefreshCw size={13} />
      </Button>
      <Button variant="ghost" size="icon-sm" type="button" onclick={() => deleteMutation.mutate(view)} title={$t("MaterializedViews.delete")}>
        <Trash2 size={13} class="text-destructive" />
      </Button>
    </div>
  {/snippet}

{#snippet viewEmpty()}
    <div class="py-16 text-center text-sm text-muted-foreground">{$t("MaterializedViews.empty")}</div>
  {/snippet}

<PagePattern
  kind="workspace"
  title={$t("MaterializedViews.title")}
  description={$t("MaterializedViews.subtitle")}
  state={viewsQuery.isPending && views.length === 0 ? "loading" : "ready"}
>
  {#snippet actions()}
    <Button variant="outline" size="sm" type="button" onclick={() => viewsQuery.refetch()} title={$t("MaterializedViews.refresh_list")}>
      <RefreshCw size={14} />
      {$t("MaterializedViews.refresh_list")}
    </Button>
  {/snippet}






  <AutoTable
    resourceName="materialized-views"
    primaryKey="_key"
    {fieldDefs}
    dataSource={views}
    selectable={false}
    syncWithLocation={false}
    title={$t("MaterializedViews.list")}
    pagination={false}
    columns={{ matviewname: nameCell, ispopulated: statusCell, total_bytes: sizeCell }}
    rowActions={viewActions}
    emptyState={viewEmpty}
  />

  {#snippet secondary()}
    <DataPanel title={$t("MaterializedViews.new")}>
      <ProForm submitter={false} onFinish={() => createViewMutation.mutate()}>
        <ProFormText name="schema" label={$t("MaterializedViews.schema")} bind:value={schema} />
        <ProFormText
          name="name"
          label={$t("MaterializedViews.name")}
          bind:value={name}
          placeholder={$t("MaterializedViews.name_placeholder")}
          required={true}
        />
        <ProFormTextArea
          name="definition"
          label={$t("MaterializedViews.definition")}
          tooltip={$t("MaterializedViews.definition_help")}
          bind:value={definition}
          rows={8}
          required={true}
        />
        <ProFormSwitch name="withData" label={$t("MaterializedViews.with_data")} bind:checked={withData} />
        {#if error}
          <FeedbackNotice tone="danger" message={error} />
        {/if}
        <Button type="submit" disabled={createViewMutation.isPending || !name.trim() || !definition.trim()} class="mt-3 w-full">
          {#if createViewMutation.isPending}<Loader2 size={14} class="animate-spin" />{:else}<Plus size={14} />{/if}
          {$t("MaterializedViews.create")}
        </Button>
      </ProForm>
    </DataPanel>
  {/snippet}
</PagePattern>
