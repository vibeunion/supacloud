<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormTextArea from "@svadmin/ui/components/pro-form/ProFormTextArea.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { Loader2, Pause, Play, Plus, RefreshCw, Trash2, Workflow } from "lucide-svelte";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import type { FieldDefinition } from "@svadmin/core";

  type Pipeline = {
    id: string;
    name: string;
    publication_name: string;
    destination: { project_id: string; dataset_id: string };
    desired_state: "running" | "stopped";
    runtime_state: string;
  };

  const projectRef = $derived(page.params.ref);
  let items = $state<Pipeline[]>([]);
  let loading = $state(true);
  let saving = $state(false);
  let showCreate = $state(false);
  let name = $state("");
  let publication = $state("");
  let gcpProject = $state("");
  let dataset = $state("");
  let serviceAccount = $state("");

  const fieldDefs = $derived<FieldDefinition[]>([
    { key: "name", label: $t("Pipelines.name"), type: "text", sortable: true },
    { key: "publication_name", label: $t("Pipelines.publication"), type: "code" },
    { key: "destination", label: $t("Pipelines.destination"), type: "text" },
    { key: "desired_state", label: "State", type: "text" },
  ]);

  async function request(path = "", init?: RequestInit) {
    const response = await apiClient(`/v1/projects/${projectRef}/pipelines${path}`, init);
    const body = await response.json();
    if (!response.ok) throw new Error(body.message || $t("Pipelines.request_failed"));
    return body;
  }

  async function load() {
    loading = true;
    try {
      const body = await request();
      items = body.items || [];
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Pipelines.load_failed"));
    } finally {
      loading = false;
    }
  }

  async function createPipeline() {
    saving = true;
    try {
      await request("", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          publication_name: publication,
          destination: {
            type: "bigquery",
            project_id: gcpProject,
            dataset_id: dataset,
            service_account_key: serviceAccount,
          },
          batch_wait_ms: 5000,
          sync_workers: 4,
          slot_recovery: "error",
        }),
      });
      showCreate = false;
      name = publication = gcpProject = dataset = serviceAccount = "";
      await load();
      toast.success($t("Pipelines.create_success"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Pipelines.create_failed"));
    } finally {
      saving = false;
    }
  }

  async function action(item: Pipeline, operation: "start" | "stop" | "restart") {
    saving = true;
    try {
      await request(`/${item.id}/${operation}`, { method: "POST" });
      await load();
      toast.success($t("Pipelines.action_success", { values: { action: $t(`Pipelines.${operation}`) } }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Pipelines.action_failed"));
    } finally {
      saving = false;
    }
  }

  async function removePipeline(item: Pipeline) {
    if (!confirm($t("Pipelines.delete_confirmation", { values: { name: item.name } }))) return;
    saving = true;
    try {
      await request(`/${item.id}`, { method: "DELETE" });
      await load();
      toast.success($t("Pipelines.delete_success"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Pipelines.delete_failed"));
    } finally {
      saving = false;
    }
  }

  onMount(load);
</script>

<svelte:head><title>{$t("Pipelines.title")} · SupaCloud</title></svelte:head>

{#snippet destCell({ record }: { value: unknown; record: Record<string, unknown> })}
    {let item = $derived(record as unknown as Pipeline)}
    <code class="text-xs text-muted-foreground">{item.destination.project_id}.{item.destination.dataset_id}</code>
  {/snippet}

{#snippet stateCell({ value }: { value: unknown; record: Record<string, unknown> })}
    <StatusBadge status={value === "running" ? "success" : "neutral"} label={String(value ?? "")} />
  {/snippet}

{#snippet pipelineActions({ record }: { record: Record<string, unknown>; id: string | number })}
    {let item = $derived(record as unknown as Pipeline)}
    <div class="flex items-center justify-end gap-1">
      {#if item.desired_state === "running"}
        <Button variant="outline" size="icon-sm" type="button" title={$t("Pipelines.stop")} onclick={() => void action(item, "stop")} disabled={saving}>
          <Pause size={13} />
        </Button>
      {:else}
        <Button variant="outline" size="icon-sm" type="button" title={$t("Pipelines.start")} onclick={() => void action(item, "start")} disabled={saving}>
          <Play size={13} />
        </Button>
      {/if}
      <Button variant="outline" size="icon-sm" type="button" title={$t("Pipelines.restart")} onclick={() => void action(item, "restart")} disabled={saving}>
        <RefreshCw size={13} />
      </Button>
      <Button variant="ghost" size="icon-sm" type="button" title={$t("Pipelines.delete")} onclick={() => void removePipeline(item)} disabled={saving}>
        <Trash2 size={13} class="text-destructive" />
      </Button>
    </div>
  {/snippet}

{#snippet pipelineEmpty()}
    <div class="py-16 text-center text-muted-foreground">
      <Workflow size={36} class="mx-auto mb-3 opacity-20" />
      <p class="text-sm">{$t("Pipelines.empty")}</p>
    </div>
  {/snippet}

<PagePattern
  kind="list"
  title={$t("Pipelines.title")}
  description={$t("Pipelines.subtitle")}
  state={loading && items.length === 0 ? "loading" : "ready"}
  stateTitle={$t("Pipelines.loading")}
>
  {#snippet actions()}
    <Button type="button" size="sm" onclick={() => { showCreate = !showCreate; }}>
      <Plus size={15} />
      {$t("Pipelines.create_new")}
    </Button>
  {/snippet}

  <FeedbackNotice tone="info" message={$t("Pipelines.alpha_notice")} />

  {#if showCreate}
    <DataPanel title={$t("Pipelines.destination")}>
      <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => void createPipeline()}>
        <ProFormText name="name" label={$t("Pipelines.name")} bind:value={name} placeholder="production-warehouse" required={true} colProps={{ span: 12 }} />
        <ProFormText name="publication" label={$t("Pipelines.publication")} bind:value={publication} placeholder="analytics_publication" required={true} colProps={{ span: 12 }} />
        <ProFormText name="gcp_project" label={$t("Pipelines.gcp_project")} bind:value={gcpProject} required={true} colProps={{ span: 12 }} />
        <ProFormText name="dataset" label={$t("Pipelines.dataset")} bind:value={dataset} required={true} colProps={{ span: 12 }} />
        <ProFormTextArea
          name="service_account"
          label={$t("Pipelines.service_account")}
          bind:value={serviceAccount}
          rows={6}
          placeholder={$t("Pipelines.service_account_placeholder")}
          required={true}
          colProps={{ span: 24 }}
        />
        <div class="col-span-full flex justify-end gap-2 pt-2">
          <Button variant="outline" type="button" size="sm" onclick={() => { showCreate = false; }}>{$t("Pipelines.cancel")}</Button>
          <Button type="submit" size="sm" disabled={saving || !name || !publication || !gcpProject || !dataset || !serviceAccount}>
            {#if saving}<Loader2 size={14} class="animate-spin" />{/if}
            {$t("Pipelines.create")}
          </Button>
        </div>
      </ProForm>
    </DataPanel>
  {/if}





  <AutoTable
    resourceName="database-pipelines"
    primaryKey="id"
    {fieldDefs}
    dataSource={items as unknown as Record<string, unknown>[]}
    selectable={false}
    syncWithLocation={false}
    showHeader={false}
    pagination={false}
    columns={{ destination: destCell, desired_state: stateCell }}
    rowActions={pipelineActions}
    emptyState={pipelineEmpty}
  />
</PagePattern>
