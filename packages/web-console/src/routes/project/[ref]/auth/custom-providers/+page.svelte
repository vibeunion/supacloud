<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormPassword from "@svadmin/ui/components/pro-form/ProFormPassword.svelte";
  import ProFormSelect from "@svadmin/ui/components/pro-form/ProFormSelect.svelte";
  import ProFormSwitch from "@svadmin/ui/components/pro-form/ProFormSwitch.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { t } from "svelte-i18n";
  import { KeyRound, Loader2, Pencil, Plus, Save, Trash2, X } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import type { FieldDefinition } from "@svadmin/core";

  type Provider = {
    id?: string;
    provider_type: "oauth2" | "oidc";
    identifier: string;
    name: string;
    client_id: string;
    enabled: boolean;
    scopes?: string[];
    issuer?: string;
    authorization_url?: string;
    token_url?: string;
    userinfo_url?: string;
    pkce_enabled?: boolean;
  };

  const projectRef = $derived(page.params.ref ?? "");
  let providers = $state.raw<Provider[]>([]);
  let loading = $state(true);
  let saving = $state(false);
  let showForm = $state(false);
  let editingIdentifier = $state<string | null>(null);
  let providerType = $state<"oauth2" | "oidc">("oidc");
  let identifier = $state("");
  let name = $state("");
  let clientId = $state("");
  let clientSecret = $state("");
  let scopesText = $state("openid, email, profile");
  let issuer = $state("");
  let authorizationUrl = $state("");
  let tokenUrl = $state("");
  let userinfoUrl = $state("");
  let enabled = $state(true);
  let pkceEnabled = $state(true);

  const fieldDefs = $derived<FieldDefinition[]>([
    { key: "name", label: $t("CustomProviders.display_name"), type: "text", sortable: true },
    { key: "provider_type", label: $t("CustomProviders.protocol"), type: "text" },
    { key: "identifier", label: $t("CustomProviders.identifier"), type: "code" },
    { key: "client_id", label: "Client ID", type: "code" },
    { key: "enabled", label: $t("CustomProviders.enabled"), type: "boolean" },
  ]);

  function record(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  }

  async function responseMessage(response: Response, fallback: string): Promise<string> {
    const payload = record(await response.json().catch(() => null));
    return typeof payload.message === "string" && payload.message.trim() ? payload.message : fallback;
  }

  async function loadProviders() {
    loading = true;
    try {
      const response = await apiClient(`/v1/projects/${projectRef}/auth/custom-providers`);
      if (!response.ok) throw new Error(await responseMessage(response, $t("CustomProviders.load_failed")));
      const payload = record(await response.json());
      providers = Array.isArray(payload.providers) ? (payload.providers as Provider[]) : [];
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("CustomProviders.load_failed"));
    } finally {
      loading = false;
    }
  }

  function resetForm() {
    editingIdentifier = null;
    providerType = "oidc";
    identifier = "";
    name = "";
    clientId = "";
    clientSecret = "";
    scopesText = "openid, email, profile";
    issuer = "";
    authorizationUrl = "";
    tokenUrl = "";
    userinfoUrl = "";
    enabled = true;
    pkceEnabled = true;
  }

  function openCreate() {
    resetForm();
    showForm = true;
  }

  function openEdit(provider: Provider) {
    editingIdentifier = provider.identifier;
    providerType = provider.provider_type;
    identifier = provider.identifier;
    name = provider.name;
    clientId = provider.client_id;
    clientSecret = "";
    scopesText = provider.scopes?.join(", ") ?? "";
    issuer = provider.issuer ?? "";
    authorizationUrl = provider.authorization_url ?? "";
    tokenUrl = provider.token_url ?? "";
    userinfoUrl = provider.userinfo_url ?? "";
    enabled = provider.enabled;
    pkceEnabled = provider.pkce_enabled ?? true;
    showForm = true;
  }

  function normalizedIdentifier(): string {
    const value = identifier.trim();
    return value.startsWith("custom:") ? value : `custom:${value}`;
  }

  function requestBody(): Record<string, unknown> {
    const body: Record<string, unknown> = {
      provider_type: providerType,
      identifier: normalizedIdentifier(),
      name: name.trim(),
      client_id: clientId.trim(),
      scopes: scopesText.split(",").map((scope) => scope.trim()).filter(Boolean),
      enabled,
      pkce_enabled: pkceEnabled,
    };
    if (clientSecret) body.client_secret = clientSecret;
    if (providerType === "oidc") body.issuer = issuer.trim();
    else {
      Object.assign(body, {
        authorization_url: authorizationUrl.trim(),
        token_url: tokenUrl.trim(),
        userinfo_url: userinfoUrl.trim(),
      });
    }
    return body;
  }

  async function saveProvider() {
    if (!identifier.trim() || !name.trim() || !clientId.trim() || (!editingIdentifier && !clientSecret)) {
      toast.error($t("CustomProviders.required_fields"));
      return;
    }
    saving = true;
    try {
      const path = editingIdentifier
        ? `/v1/projects/${projectRef}/auth/custom-providers/${encodeURIComponent(editingIdentifier)}`
        : `/v1/projects/${projectRef}/auth/custom-providers`;
      const response = await apiClient(path, {
        method: editingIdentifier ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requestBody()),
      });
      if (!response.ok) throw new Error(await responseMessage(response, $t("CustomProviders.save_failed")));
      toast.success($t(editingIdentifier ? "CustomProviders.updated" : "CustomProviders.created"));
      showForm = false;
      resetForm();
      await loadProviders();
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("CustomProviders.save_failed"));
    } finally {
      saving = false;
    }
  }

  async function deleteProvider(provider: Provider) {
    if (!confirm($t("CustomProviders.delete_confirmation", { values: { name: provider.name, identifier: provider.identifier } }))) return;
    const response = await apiClient(
      `/v1/projects/${projectRef}/auth/custom-providers/${encodeURIComponent(provider.identifier)}`,
      { method: "DELETE" },
    );
    if (!response.ok) {
      toast.error(await responseMessage(response, $t("CustomProviders.delete_failed")));
      return;
    }
    toast.success($t("CustomProviders.deleted"));
    await loadProviders();
  }

  onMount(() => { void loadProviders(); });
</script>

{#snippet protocolCell({ value }: { value: unknown; record: Record<string, unknown> })}
    <span class="rounded bg-muted px-2 py-0.5 font-mono text-[10px] uppercase">{String(value ?? "")}</span>
  {/snippet}

{#snippet statusCell({ value }: { value: unknown; record: Record<string, unknown> })}
    <StatusBadge
      status={value ? "success" : "neutral"}
      label={value ? $t("CustomProviders.enabled") : "Disabled"}
    />
  {/snippet}

{#snippet providerRowActions({ record: row }: { record: Record<string, unknown>; id: string | number })}
    {let provider = $derived(row as unknown as Provider)}
    <div class="flex items-center justify-end gap-1">
      <Button
        variant="ghost"
        size="icon-sm"
        type="button"
        onclick={() => openEdit(provider)}
        aria-label={$t("CustomProviders.edit_aria", { values: { name: provider.name } })}
      >
        <Pencil size={14} />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        type="button"
        onclick={() => void deleteProvider(provider)}
        aria-label={$t("CustomProviders.delete_aria", { values: { name: provider.name } })}
      >
        <Trash2 size={14} class="text-destructive" />
      </Button>
    </div>
  {/snippet}

{#snippet providerEmpty()}
    <div class="flex flex-col items-center gap-3 py-16 text-muted-foreground">
      <KeyRound size={32} class="opacity-30" />
      <p class="text-sm">{$t("CustomProviders.empty")}</p>
    </div>
  {/snippet}

<PagePattern
  kind="list"
  title={$t("CustomProviders.title")}
  description={$t("CustomProviders.subtitle")}
  state={loading && providers.length === 0 ? "loading" : "ready"}
>
  {#snippet actions()}
    <Button type="button" size="sm" onclick={openCreate}>
      <Plus size={14} />
      {$t("CustomProviders.create")}
    </Button>
  {/snippet}

  {#if showForm}
    <DataPanel
      title={editingIdentifier
        ? $t("CustomProviders.edit_title", { values: { identifier: editingIdentifier } })
        : $t("CustomProviders.new_title")}
    >
      {#snippet actions()}
        <Button variant="ghost" size="icon-sm" type="button" onclick={() => { showForm = false; resetForm(); }}>
          <X size={15} />
        </Button>
      {/snippet}

      <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => void saveProvider()}>
        <ProFormSelect
          name="provider_type"
          label={$t("CustomProviders.protocol")}
          value={providerType}
          onchange={(next) => { providerType = (next === "oauth2" ? "oauth2" : "oidc"); }}
          disabled={Boolean(editingIdentifier)}
          options={[
            { value: "oidc", label: "OpenID Connect" },
            { value: "oauth2", label: "OAuth 2.0" },
          ]}
          colProps={{ span: 12 }}
        />
        <ProFormText
          name="identifier"
          label={$t("CustomProviders.identifier")}
          bind:value={identifier}
          disabled={Boolean(editingIdentifier)}
          placeholder="custom:workos"
          required={true}
          colProps={{ span: 12 }}
        />
        <ProFormText
          name="name"
          label={$t("CustomProviders.display_name")}
          bind:value={name}
          placeholder="WorkOS"
          required={true}
          colProps={{ span: 12 }}
        />
        <ProFormText
          name="client_id"
          label="Client ID"
          bind:value={clientId}
          required={true}
          colProps={{ span: 12 }}
        />
        <ProFormPassword
          name="client_secret"
          label={`Client Secret ${editingIdentifier ? $t("CustomProviders.keep_existing_hint") : ""}`}
          bind:value={clientSecret}
          colProps={{ span: 12 }}
        />
        <ProFormText
          name="scopes"
          label={$t("CustomProviders.scopes")}
          bind:value={scopesText}
          colProps={{ span: 12 }}
        />
        {#if providerType === "oidc"}
          <ProFormText
            name="issuer"
            label="Issuer"
            bind:value={issuer}
            placeholder="https://id.example.com"
            colProps={{ span: 24 }}
          />
        {:else}
          <ProFormText name="authorization_url" label="Authorization URL" bind:value={authorizationUrl} colProps={{ span: 12 }} />
          <ProFormText name="token_url" label="Token URL" bind:value={tokenUrl} colProps={{ span: 12 }} />
          <ProFormText name="userinfo_url" label="UserInfo URL" bind:value={userinfoUrl} colProps={{ span: 24 }} />
        {/if}
        <ProFormSwitch name="enabled" label={$t("CustomProviders.enabled")} bind:checked={enabled} colProps={{ span: 6 }} />
        <ProFormSwitch name="pkce_enabled" label="PKCE" bind:checked={pkceEnabled} colProps={{ span: 6 }} />
        <div class="col-span-full flex justify-end gap-2 pt-2">
          <Button variant="outline" type="button" size="sm" onclick={() => { showForm = false; resetForm(); }}>
            {$t("Common.cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={saving}>
            {#if saving}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
            {$t("Common.save")}
          </Button>
        </div>
      </ProForm>
    </DataPanel>
  {/if}





  <AutoTable
    resourceName="custom-auth-providers"
    primaryKey="identifier"
    {fieldDefs}
    dataSource={providers as unknown as Record<string, unknown>[]}
    selectable={false}
    syncWithLocation={false}
    showHeader={false}
    pagination={false}
    columns={{ provider_type: protocolCell, enabled: statusCell }}
    rowActions={providerRowActions}
    emptyState={providerEmpty}
  />
</PagePattern>
