<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormSelect from "@svadmin/ui/components/pro-form/ProFormSelect.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormPassword from "@svadmin/ui/components/pro-form/ProFormPassword.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { Globe, Loader2, Plus, X } from "lucide-svelte";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { createQuery } from "@tanstack/svelte-query";
  import type { FieldDefinition } from "@svadmin/core";

  interface Wrapper {
    id: number;
    name: string;
    handler: string;
    validator: string;
    server: string;
    fdw_type: string;
  }

  const projectRef = $derived(page.params.ref);
  const WRAPPERS_SQL = `
    SELECT
      f.oid::int as id,
      f.fdwname as name,
      f.fdwhandler::regproc::text as handler,
      f.fdwvalidator::regproc::text as validator,
      COALESCE(s.srvname, '') as server,
      CASE
        WHEN f.fdwname ILIKE '%postgres%' THEN 'PostgreSQL'
        WHEN f.fdwname ILIKE '%stripe%' THEN 'Stripe'
        WHEN f.fdwname ILIKE '%firebase%' THEN 'Firebase'
        WHEN f.fdwname ILIKE '%s3%' THEN 'S3'
        WHEN f.fdwname ILIKE '%clickhouse%' THEN 'ClickHouse'
        WHEN f.fdwname ILIKE '%bigquery%' THEN 'BigQuery'
        WHEN f.fdwname ILIKE '%mongodb%' THEN 'MongoDB'
        ELSE 'Custom'
      END as fdw_type
    FROM pg_foreign_data_wrapper f
    LEFT JOIN pg_foreign_server s ON s.srvfdw = f.oid
    ORDER BY f.fdwname;
  `;

  const wrappersQuery = createQuery(() => ({
    queryKey: ["database_wrappers", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: WRAPPERS_SQL, mode: "read" }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.message || data.error);
      return (data.rows || []) as Wrapper[];
    },
  }));

  const wrappers = $derived(
    ((wrappersQuery.data as Wrapper[]) || []).map((w) => ({ ...w, _key: `${w.id}:${w.server}` })),
  );
  const isLoading = $derived(wrappersQuery.isPending);

  let showCreate = $state(false);
  let wrapperType = $state<"stripe" | "mongodb">("stripe");
  let serverName = $state("stripe_server");
  let schemaName = $state("stripe");
  let credential = $state("");
  let apiVersion = $state("");
  let saving = $state(false);

  const fieldDefs = $derived<FieldDefinition[]>([
    { key: "name", label: "Wrapper", type: "text", sortable: true },
    { key: "fdw_type", label: "Type", type: "text" },
    { key: "server", label: $t("Wrappers.server_name"), type: "code" },
    { key: "handler", label: "Handler", type: "code" },
  ]);

  function selectType(type: "stripe" | "mongodb") {
    wrapperType = type;
    serverName = type === "stripe" ? "stripe_server" : "mongodb_server";
    schemaName = type === "stripe" ? "stripe" : "mongo";
  }

  async function createWrapper() {
    saving = true;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/database/wrappers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: wrapperType,
          server_name: serverName,
          schema_name: schemaName,
          credential,
          ...(wrapperType === "stripe" && apiVersion ? { api_version: apiVersion } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || $t("Wrappers.configure_failed"));
      credential = "";
      showCreate = false;
      await wrappersQuery.refetch();
      toast.success($t(wrapperType === "stripe" ? "Wrappers.stripe_configured" : "Wrappers.mongodb_configured"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Wrappers.configure_failed"));
    } finally {
      saving = false;
    }
  }
</script>

{#snippet typeCell({ value }: { value: unknown; record: Record<string, unknown> })}
    <StatusBadge status="info" label={String(value ?? "")} />
  {/snippet}

{#snippet wrapperEmpty()}
    <div class="flex flex-col items-center justify-center gap-2 py-16 text-muted-foreground">
      <Globe size={36} class="opacity-20" />
      <p class="text-sm">{$t("Wrappers.empty")}</p>
      <p class="text-xs">{$t("Wrappers.empty_description")}</p>
    </div>
  {/snippet}

<PagePattern
  kind="list"
  title={$t("Wrappers.title")}
  description={$t("Wrappers.subtitle")}
  state={isLoading && wrappers.length === 0 ? "loading" : "ready"}
  stateTitle={$t("Wrappers.loading")}
>
  {#snippet actions()}
    <Button type="button" size="sm" onclick={() => { showCreate = !showCreate; }}>
      {#if showCreate}<X size={15} />{$t("Wrappers.cancel")}{:else}<Plus size={15} />{$t("Wrappers.configure")}{/if}
    </Button>
  {/snippet}

  <FeedbackNotice tone="info" message={$t("Wrappers.description")} />

  {#if showCreate}
    <DataPanel title={$t("Wrappers.configure")}>
      <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => void createWrapper()}>
        <ProFormSelect
          name="type"
          label="Provider"
          value={wrapperType}
          onchange={(next) => selectType(next === "mongodb" ? "mongodb" : "stripe")}
          options={[
            { value: "stripe", label: $t("Wrappers.stripe_sync") },
            { value: "mongodb", label: $t("Wrappers.mongodb") },
          ]}
          colProps={{ span: 8 }}
        />
        <ProFormText name="server_name" label={$t("Wrappers.server_name")} bind:value={serverName} required={true} colProps={{ span: 8 }} />
        <ProFormText name="schema_name" label={$t("Wrappers.schema")} bind:value={schemaName} required={true} colProps={{ span: 8 }} />
        {#if wrapperType === "stripe"}
          <ProFormText name="api_version" label={$t("Wrappers.stripe_api_version")} bind:value={apiVersion} placeholder="2024-06-20" colProps={{ span: 12 }} />
        {/if}
        <ProFormPassword
          name="credential"
          label={wrapperType === "stripe" ? $t("Wrappers.stripe_credential") : $t("Wrappers.mongodb_credential")}
          bind:value={credential}
          required={true}
          colProps={{ span: wrapperType === "stripe" ? 12 : 24 }}
        />
        <div class="col-span-full flex items-center justify-between gap-3 pt-2">
          <p class="text-xs text-muted-foreground">{$t("Wrappers.vault_notice")}</p>
          <Button type="submit" size="sm" disabled={saving || !credential || !serverName || !schemaName}>
            {#if saving}<Loader2 size={14} class="animate-spin" />{/if}
            {$t("Wrappers.create")}
          </Button>
        </div>
      </ProForm>
    </DataPanel>
  {/if}



  <AutoTable
    resourceName="database-wrappers"
    primaryKey="_key"
    {fieldDefs}
    dataSource={wrappers}
    selectable={false}
    syncWithLocation={false}
    showHeader={false}
    pagination={false}
    columns={{ fdw_type: typeCell }}
    emptyState={wrapperEmpty}
  />
</PagePattern>
