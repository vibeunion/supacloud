<script lang="ts">
  import { createAuthUrlConfigClient, type AuthUrlConfigInput } from "$lib/auth-url-config";

  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Loader2, Link2, Globe, Plus, Trash2, Save } from "lucide-svelte";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";

  let newUrl = $state("");
  let saveMsg = $state<string | null>(null);
  let siteUrlError = $state<string | null>(null);

  const projectRef = $derived(page.params.ref ?? "");
  const queryClient = useQueryClient();
  const mutationScope = $derived({ projectRef, controller: new AbortController() });
  $effect(() => {
    const scope = mutationScope;
    newUrl = "";
    siteUrl = "";
    redirectUrls = [];
    saveMsg = null;
    siteUrlError = null;
    return () => scope.controller.abort();
  });
  function ownsMutation(scope: typeof mutationScope): boolean {
    return scope === mutationScope && !scope.controller.signal.aborted;
  }

  const urlConfigQuery = createQuery(() => ({
    queryKey: ["auth_url_config", projectRef],
    enabled: Boolean(projectRef),
    retry: false,
    queryFn: ({ signal }) => createAuthUrlConfigClient(projectRef).read(signal),
  }));

  let siteUrl = $state("");
  let redirectUrls = $state<string[]>([]);
  
  $effect(() => {
    if (urlConfigQuery.data) {
      siteUrl = urlConfigQuery.data.siteUrl;
      redirectUrls = urlConfigQuery.data.redirectUrls;
    }
  });

  const isLoading = $derived(urlConfigQuery.isPending);
  function addUrl() {
    const url = newUrl.trim();
    if (!url) return;
    if (redirectUrls.includes(url)) {
      saveMsg = `❌ ${$t("Auth.redirect_url_duplicate")}`;
      return;
    }
    redirectUrls = [...redirectUrls, url];
    newUrl = "";
  }

  function removeUrl(index: number) {
    redirectUrls = redirectUrls.filter((_, i) => i !== index);
  }

  const saveConfigMutation = createMutation(() => ({
    retry: false,
    mutationFn: ({ scope, input }: { scope: typeof mutationScope; input: AuthUrlConfigInput }) =>
      createAuthUrlConfigClient(scope.projectRef).update(input, scope.controller.signal),
    onSuccess: (_result, { scope }) => {
      if (!ownsMutation(scope)) return;
      queryClient.invalidateQueries({ queryKey: ["auth_url_config", scope.projectRef] });
      siteUrlError = null;
      saveMsg = `✅ ${$t("AuthUrlConfiguration.save_success")}`;
    },
    onError: (err: unknown, { scope }) => {
      if (!ownsMutation(scope)) return;
      const message = err instanceof Error ? err.message : String(err);
      siteUrlError = message.includes("site_url") ? message : null;
      saveMsg = `❌ ${$t("AuthUrlConfiguration.save_failed")}: ${message}`;
    }
  }));

  async function saveConfig() {
    if (saveConfigMutation.isPending || !projectRef || !urlConfigQuery.isSuccess) return;
    saveMsg = null;
    siteUrlError = null;
    saveConfigMutation.mutate({
      scope: mutationScope,
      input: { site_url: siteUrl, uri_allow_list: redirectUrls.join(",") },
    });
  }
</script>

<div class="h-full flex flex-col space-y-4">
  <div class="flex items-center justify-between">
    <div>
      <h1 class="text-2xl font-bold">{$t("AuthUrlConfiguration.title")}</h1>
      <p class="text-sm text-muted-foreground mt-1">{$t("AuthUrlConfiguration.subtitle")}</p>
    </div>
    <button onclick={saveConfig} disabled={saveConfigMutation.isPending || !projectRef || !urlConfigQuery.isSuccess}
      class="flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50">
      {#if saveConfigMutation.isPending}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
      {$t("Common.save")}
    </button>
  </div>

  {#if saveMsg}
    <div class="rounded-lg border px-4 py-2 text-xs font-medium {saveMsg.startsWith('✅') ? 'bg-green-500/5 border-green-500/20 text-green-700' : 'bg-red-500/5 border-red-500/20 text-red-700'}">
      {saveMsg}
    </div>
  {/if}

  {#if urlConfigQuery.isError}
    <p role="alert" class="text-sm text-destructive">{$t("AuthUrlConfiguration.load_failed")}</p>
  {:else if isLoading}
    <div class="rounded-xl border bg-card p-6 flex flex-col items-center justify-center py-24 text-muted-foreground gap-3">
      <Loader2 size={32} class="animate-spin text-primary opacity-50" />
    </div>
  {:else}
    <!-- Site URL -->
    <div class="rounded-xl border bg-card p-5 space-y-3">
      <div class="flex items-center gap-2">
        <Globe size={16} class="text-primary" />
        <h2 class="font-semibold text-sm">{$t("AuthUrlConfiguration.site_url")} (SITE_URL)</h2>
      </div>
      <p class="text-xs text-muted-foreground">{$t("AuthUrlConfiguration.site_url_description")}</p>
      <input type="text" bind:value={siteUrl} placeholder="https://your-app.com" aria-invalid={siteUrlError ? "true" : undefined}
        class="w-full px-3 py-2 text-xs font-mono rounded-lg border bg-muted/30 focus:outline-none focus:ring-1 focus:ring-ring" />
      {#if siteUrlError}
        <p class="text-xs text-destructive">{siteUrlError}</p>
      {/if}
    </div>

    <!-- Redirect URLs -->
    <div class="rounded-xl border bg-card p-5 space-y-3">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          <Link2 size={16} class="text-primary" />
          <h2 class="font-semibold text-sm">{$t("AuthUrlConfiguration.redirect_urls")}</h2>
        </div>
        <span class="px-2 py-0.5 rounded-full bg-primary/10 text-primary text-xs font-bold">{redirectUrls.length}</span>
      </div>
      <p class="text-xs text-muted-foreground">{$t("AuthUrlConfiguration.redirect_urls_description")}</p>

      <div class="flex items-center gap-2">
        <input type="text" bind:value={newUrl} placeholder="https://example.com/**"
          onkeydown={(e: KeyboardEvent) => { if (e.key === "Enter") addUrl(); }}
          class="flex-1 px-3 py-2 text-xs font-mono rounded-lg border bg-muted/30 focus:outline-none focus:ring-1 focus:ring-ring" />
        <button onclick={addUrl}
          class="flex items-center gap-1 px-3 py-2 text-xs font-semibold rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
          <Plus size={14} /> {$t("AuthUrlConfiguration.add")}
        </button>
      </div>

      {#if redirectUrls.length === 0}
        <div class="flex flex-col items-center justify-center py-8 text-muted-foreground gap-2 opacity-40">
          <Link2 size={32} strokeWidth={1} />
          <p class="text-xs">{$t("AuthUrlConfiguration.empty")}</p>
        </div>
      {:else}
        <div class="space-y-1">
          {#each redirectUrls as url, i}
            <div class="flex items-center justify-between p-2.5 rounded-lg bg-muted/10 border border-border/30 hover:bg-muted/20 transition-colors group">
              <div class="flex items-center gap-2">
                <Globe size={12} class="text-muted-foreground" />
                <span class="font-mono text-xs">{url}</span>
              </div>
              <button onclick={() => removeUrl(i)}
                class="p-1 hover:bg-destructive/10 hover:text-destructive rounded text-muted-foreground transition-colors opacity-0 group-hover:opacity-100">
                <Trash2 size={12} />
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>
