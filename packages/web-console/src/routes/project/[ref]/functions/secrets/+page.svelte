<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormPassword from "@svadmin/ui/components/pro-form/ProFormPassword.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { KeyRound, Loader2, Lock, Plus, Trash2, X } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import { useList, useCustomMutation } from "$lib/admin/unsafe";
  import type { BaseRecord, FieldDefinition } from "@svadmin/core";

  interface Secret extends BaseRecord {
    name: string;
    created_at: string;
    masked_value: string;
  }

  const projectRef = $derived(page.params.ref);
  const query = useList<Secret>({ get resource() { return `v1/projects/${projectRef}/secrets`; } });

  function readSecrets(data: unknown): Secret[] {
    if (Array.isArray(data)) return data as Secret[];
    const record = data as Record<string, unknown> | null | undefined;
    return Array.isArray(record?.secrets) ? (record.secrets as Secret[]) : [];
  }
  const secrets = $derived(readSecrets(query.data as unknown));

  let showAdd = $state(false);
  let newKey = $state("");
  let newValue = $state("");

  const fieldDefs = $derived<FieldDefinition[]>([
    { key: "name", label: $t("Functions.secret_name"), type: "text", sortable: true },
    { key: "masked_value", label: $t("Functions.secret_masked_value"), type: "code" },
    { key: "created_at", label: $t("Functions.created_at"), type: "date", sortable: true },
  ]);

  const addMutation = useCustomMutation<{ ok?: boolean }>({
    get url() { return `/v1/projects/${projectRef}/secrets`; },
    method: "post",
    invalidates: ["list"],
  });

  function addSecret() {
    if (!newKey.trim() || !newValue.trim()) return;
    addMutation.mutate([{ name: newKey, value: newValue }], {
      onSuccess: () => {
        showAdd = false;
        newKey = "";
        newValue = "";
        query.refetch();
      },
      onError: () => {
        toast.error($t("Functions.secret_add_failed"));
      },
    });
  }

  const deleteMutation = useCustomMutation<{ name: string }>({
    url: (name) => `/v1/projects/${projectRef}/secrets/${String(name)}`,
    method: "delete",
    invalidates: ["list"],
  });

  function deleteSecret(name: string) {
    if (!confirm($t("Functions.secret_delete_confirm", { values: { name } }))) return;
    deleteMutation.mutate(name, {
      onSuccess: () => { query.refetch(); },
      onError: () => { toast.error($t("Functions.secret_delete_failed")); },
    });
  }
</script>

{#snippet nameCell({ record }: { value: unknown; record: Record<string, unknown> })}
    <div class="flex items-center gap-2">
      <KeyRound size={14} class="text-primary" />
      <span class="font-mono text-xs font-semibold">{String(record.name ?? "")}</span>
    </div>
  {/snippet}

{#snippet maskedCell({ record }: { value: unknown; record: Record<string, unknown> })}
    <span class="font-mono text-xs text-muted-foreground">{String(record.masked_value || "••••••••")}</span>
  {/snippet}

{#snippet createdAtCell({ value }: { value: unknown; record: Record<string, unknown> })}
    <span class="text-xs tabular-nums text-muted-foreground">
      {value ? new Date(String(value)).toLocaleDateString() : "—"}
    </span>
  {/snippet}

{#snippet secretRowActions({ record }: { record: Record<string, unknown>; id: string | number })}
    <Button
      variant="ghost"
      size="icon-sm"
      type="button"
      onclick={() => deleteSecret(String(record.name ?? ""))}
      disabled={deleteMutation.isPending}
      title={$t("Common.delete")}
    >
      <Trash2 size={14} class="text-destructive" />
    </Button>
  {/snippet}

{#snippet secretEmpty()}
    <div class="flex flex-col items-center justify-center gap-2 py-16 text-muted-foreground">
      <Lock size={36} class="opacity-25" />
      <p class="text-sm font-medium">{$t("Functions.secrets_empty")}</p>
      <p class="text-xs">{$t("Functions.secrets_empty_hint")}</p>
    </div>
  {/snippet}

<PagePattern
  kind="list"
  title={$t("Functions.secrets_title")}
  description={$t("Functions.secrets_description")}
  state={query.isLoading && secrets.length === 0 ? "loading" : "ready"}
  stateTitle={$t("Functions.secrets_loading")}
>
  {#snippet actions()}
    <Button type="button" size="sm" onclick={() => { showAdd = !showAdd; }}>
      {#if showAdd}<X size={14} />{:else}<Plus size={14} />{/if}
      {$t(showAdd ? "Functions.cancel" : "Functions.secret_add")}
    </Button>
  {/snippet}

  {#if showAdd}
    <DataPanel title={$t("Functions.secret_new")}>
      <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={addSecret}>
        <ProFormText
          name="name"
          label={$t("Functions.secret_name")}
          bind:value={newKey}
          placeholder="OPENAI_API_KEY"
          required={true}
          colProps={{ span: 12 }}
        />
        <ProFormPassword
          name="secret_input"
          label={$t("Functions.secret_value")}
          bind:value={newValue}
          placeholder="sk-..."
          required={true}
          colProps={{ span: 12 }}
        />
        <div class="col-span-full flex justify-end gap-2 pt-2">
          <Button variant="outline" type="button" size="sm" onclick={() => { showAdd = false; }}>
            {$t("Functions.cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={addMutation.isPending || !newKey.trim() || !newValue.trim()}>
            {#if addMutation.isPending}<Loader2 size={12} class="animate-spin" />{/if}
            {$t("Functions.save")}
          </Button>
        </div>
      </ProForm>
    </DataPanel>
  {/if}

  <FeedbackNotice tone="warning" message={$t("Functions.secret_storage_notice")} />






  <AutoTable
    resourceName="function-secrets"
    primaryKey="name"
    {fieldDefs}
    dataSource={secrets}
    selectable={false}
    syncWithLocation={false}
    showHeader={false}
    pagination={false}
    columns={{ name: nameCell, masked_value: maskedCell, created_at: createdAtCell }}
    rowActions={secretRowActions}
    emptyState={secretEmpty}
  />
</PagePattern>
