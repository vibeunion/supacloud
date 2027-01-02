<script lang="ts">
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { apiClient } from "$lib/api";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import { createMutation, createQuery } from "@tanstack/svelte-query";
  import { Copy, Globe, HardDrive, KeyRound, Loader2, Plus, Save, Trash2 } from "lucide-svelte";
  import { toast } from "svelte-sonner";

  interface S3Credential {
    id: string;
    access_key_id: string;
    description?: string;
    created_at?: string;
    secret_access_key?: string;
  }

  interface PostprocessConfig {
    enabled: boolean;
    max_width: number;
    max_height: number;
    default_quality: number;
    cache_ttl_seconds: number;
  }

  const projectRef = $derived(page.params.ref ?? "");
  let newDescription = $state("");
  let latestSecret = $state<{ access_key_id: string; secret_access_key: string } | null>(null);
  let formMaxWidth = $state(2048);
  let formMaxHeight = $state(2048);
  let formQuality = $state(80);
  let formCacheTtl = $state(3600);
  let formEnabled = $state(true);

  const projectQuery = createQuery(() => ({
    queryKey: ["storage-settings-project", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}`);
      if (!res.ok) return null;
      return (await res.json().catch(() => null)) as { api_url?: string; endpoint?: string } | null;
    },
  }));

  const credentialsQuery = createQuery(() => ({
    queryKey: ["storage-s3-credentials", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async (): Promise<S3Credential[]> => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/storage/s3/credentials`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload: unknown = await res.json().catch(() => []);
      const list = Array.isArray(payload)
        ? payload
        : payload && typeof payload === "object" && Array.isArray((payload as { credentials?: unknown }).credentials)
          ? (payload as { credentials: unknown[] }).credentials
          : [];
      return list as S3Credential[];
    },
  }));

  const postprocessQuery = createQuery(() => ({
    queryKey: ["storage-postprocess", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async (): Promise<PostprocessConfig> => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/storage/postprocess`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = (await res.json().catch(() => ({}))) as Partial<PostprocessConfig>;
      return {
        enabled: raw.enabled !== false,
        max_width: typeof raw.max_width === "number" ? raw.max_width : 2048,
        max_height: typeof raw.max_height === "number" ? raw.max_height : 2048,
        default_quality: typeof raw.default_quality === "number" ? raw.default_quality : 80,
        cache_ttl_seconds: typeof raw.cache_ttl_seconds === "number" ? raw.cache_ttl_seconds : 3600,
      };
    },
  }));

  $effect(() => {
    const cfg = postprocessQuery.data;
    if (!cfg) return;
    formEnabled = cfg.enabled;
    formMaxWidth = cfg.max_width;
    formMaxHeight = cfg.max_height;
    formQuality = cfg.default_quality;
    formCacheTtl = cfg.cache_ttl_seconds;
  });

  const s3Endpoint = $derived.by(() => {
    const apiBase = projectQuery.data?.api_url || projectQuery.data?.endpoint;
    if (typeof apiBase === "string" && apiBase.trim()) {
      return `${apiBase.replace(/\/+$/, "")}/storage/v1/s3`;
    }
    const origin = page.url?.origin || "";
    return `${origin}/storage/v1/s3`;
  });

  const createCredentialMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/storage/s3/credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ description: newDescription.trim() || "console-generated" }),
      });
      const body = (await res.json().catch(() => ({}))) as S3Credential & { message?: string };
      if (!res.ok) throw new Error(body.message || `HTTP ${res.status}`);
      return body;
    },
    onSuccess: (created) => {
      newDescription = "";
      if (created.access_key_id && created.secret_access_key) {
        latestSecret = {
          access_key_id: created.access_key_id,
          secret_access_key: created.secret_access_key,
        };
      }
      toast.success($t("StorageSettings.credential_created"));
      void credentialsQuery.refetch();
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : $t("StorageSettings.credential_error"));
    },
  }));

  const deleteCredentialMutation = createMutation(() => ({
    mutationFn: async (credentialId: string) => {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/storage/s3/credentials/${encodeURIComponent(credentialId)}`,
        { method: "DELETE" },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message || `HTTP ${res.status}`);
      }
    },
    onSuccess: () => {
      toast.success($t("StorageSettings.credential_deleted"));
      void credentialsQuery.refetch();
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : $t("StorageSettings.credential_error"));
    },
  }));

  const savePostprocessMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/storage/postprocess`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: formEnabled,
          max_width: Number(formMaxWidth),
          max_height: Number(formMaxHeight),
          default_quality: Number(formQuality),
          cache_ttl_seconds: Number(formCacheTtl),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message || `HTTP ${res.status}`);
      }
    },
    onSuccess: () => {
      toast.success($t("StorageSettings.postprocess_saved"));
      void postprocessQuery.refetch();
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : $t("StorageSettings.postprocess_error"));
    },
  }));

  async function copyToClipboard(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success($t("StorageSettings.copied"));
    } catch {
      toast.error($t("StorageSettings.copy_failed"));
    }
  }
</script>

<div class="h-full flex flex-col space-y-4">
  <div>
    <h1 class="text-2xl font-bold">{$t("StorageSettings.title")}</h1>
    <p class="text-sm text-muted-foreground mt-1">{$t("StorageSettings.subtitle")}</p>
  </div>

  <div class="rounded-xl border bg-card overflow-hidden">
    <div class="border-b px-6 py-4 bg-muted/20">
      <h2 class="text-lg font-semibold flex items-center gap-2"><Globe size={18} /> {$t("StorageSettings.s3_endpoint_title")}</h2>
      <p class="text-xs text-muted-foreground mt-1">{$t("StorageSettings.s3_endpoint_desc")}</p>
    </div>
    <div class="p-6 space-y-3">
      <div class="flex items-center gap-2">
        <div class="flex-1 px-3 py-2 text-sm font-mono rounded-lg border bg-muted/30 text-foreground overflow-hidden text-ellipsis">
          {s3Endpoint}
        </div>
        <Button type="button" variant="outline" size="sm" onclick={() => void copyToClipboard(s3Endpoint)}>
          <Copy size={14} /> {$t("StorageSettings.copy")}
        </Button>
      </div>
      <div class="text-xs text-muted-foreground space-y-1">
        <p>{$t("StorageSettings.region_label")}: <span class="font-mono text-foreground">local</span></p>
        <p>{$t("StorageSettings.project_ref_label")}: <span class="font-mono text-foreground">{projectRef}</span></p>
      </div>
    </div>
  </div>

  <div class="rounded-xl border bg-card overflow-hidden">
    <div class="border-b px-6 py-4 bg-muted/20 flex flex-wrap items-center justify-between gap-3">
      <h2 class="text-lg font-semibold flex items-center gap-2"><KeyRound size={18} /> {$t("StorageSettings.s3_credentials_title")}</h2>
      <div class="flex items-center gap-2">
        <Input type="text" bind:value={newDescription} placeholder={$t("StorageSettings.credential_desc_placeholder")} class="text-xs w-52" />
        <Button type="button" size="sm" disabled={createCredentialMutation.isPending} onclick={() => createCredentialMutation.mutate()}>
          {#if createCredentialMutation.isPending}<Loader2 size={14} class="animate-spin" />{:else}<Plus size={14} />{/if}
          {$t("StorageSettings.create_credential")}
        </Button>
      </div>
    </div>
    <div class="p-6 space-y-3">
      {#if latestSecret}
        <div class="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs space-y-1">
          <p class="font-semibold text-amber-800">{$t("StorageSettings.secret_once_notice")}</p>
          <p class="font-mono">Access Key: {latestSecret.access_key_id}</p>
          <p class="font-mono">Secret Key: {latestSecret.secret_access_key}</p>
        </div>
      {/if}
      {#if credentialsQuery.isPending}
        <div class="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 size={14} class="animate-spin" /> {$t("Common.loading")}</div>
      {:else if credentialsQuery.isError}
        <p class="text-xs text-destructive">{$t("StorageSettings.credential_error")}</p>
      {:else if (credentialsQuery.data ?? []).length === 0}
        <p class="text-xs text-muted-foreground">{$t("StorageSettings.no_credentials")}</p>
      {:else}
        <div class="divide-y divide-border/20">
          {#each credentialsQuery.data ?? [] as cred (cred.id)}
            <div class="flex items-center justify-between py-2.5 text-xs">
              <div>
                <p class="font-mono font-medium">{cred.access_key_id}</p>
                <p class="text-[11px] text-muted-foreground">{cred.description || "—"}</p>
              </div>
              <Button type="button" variant="ghost" size="sm" disabled={deleteCredentialMutation.isPending} onclick={() => deleteCredentialMutation.mutate(cred.id)}>
                <Trash2 size={13} class="text-destructive" />
              </Button>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>

  <div class="rounded-xl border bg-card overflow-hidden">
    <div class="border-b px-6 py-4 bg-muted/20 flex items-center justify-between">
      <h2 class="text-lg font-semibold flex items-center gap-2"><HardDrive size={18} /> {$t("StorageSettings.postprocess_title")}</h2>
      <Button type="button" size="sm" disabled={savePostprocessMutation.isPending} onclick={() => savePostprocessMutation.mutate()}>
        {#if savePostprocessMutation.isPending}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
        {$t("StorageSettings.save_postprocess")}
      </Button>
    </div>
    <div class="p-6 grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
      <label class="flex items-center gap-2 md:col-span-2">
        <input type="checkbox" bind:checked={formEnabled} class="rounded" />
        <span>{$t("StorageSettings.postprocess_enabled")}</span>
      </label>
      <label class="space-y-1">
        <span class="text-muted-foreground">{$t("StorageSettings.max_width")}</span>
        <Input type="number" bind:value={formMaxWidth} min="1" max="8192" class="text-xs font-mono" />
      </label>
      <label class="space-y-1">
        <span class="text-muted-foreground">{$t("StorageSettings.max_height")}</span>
        <Input type="number" bind:value={formMaxHeight} min="1" max="8192" class="text-xs font-mono" />
      </label>
      <label class="space-y-1">
        <span class="text-muted-foreground">{$t("StorageSettings.default_quality")}</span>
        <Input type="number" bind:value={formQuality} min="1" max="100" class="text-xs font-mono" />
      </label>
      <label class="space-y-1">
        <span class="text-muted-foreground">{$t("StorageSettings.cache_ttl")}</span>
        <Input type="number" bind:value={formCacheTtl} min="0" max="31536000" class="text-xs font-mono" />
      </label>
    </div>
  </div>
</div>
