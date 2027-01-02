<script lang="ts">
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import { page } from "$app/state";
  import { Plus, Trash2, Send, Loader2, Save } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import { t } from "svelte-i18n";

  interface LogDrain {
    id: string;
    name: string;
    type: string;
    url: string;
    has_token: boolean;
    enabled: boolean;
  }

  const projectRef = $derived(page.params.ref);
  const queryClient = useQueryClient();

  let showAdd = $state(false);
  let msg = $state<string | null>(null);
  let errMsg = $state<string | null>(null);

  let newName = $state("");
  let newType = $state("webhook");
  let newUrl = $state("");
  let newToken = $state("");

  const DRAIN_TYPES = $derived([
    { id: "webhook", label: "Webhook", icon: "🌐", desc: $t("Settings.log_drains_type_webhook") },
    { id: "datadog", label: "Datadog", icon: "🐕", desc: $t("Settings.log_drains_type_datadog") },
    { id: "loki", label: "Grafana Loki", icon: "📊", desc: $t("Settings.log_drains_type_loki") },
    { id: "elasticsearch", label: "Elasticsearch", icon: "🔍", desc: $t("Settings.log_drains_type_es") },
  ]);

  const drainsQuery = createQuery(() => ({
    queryKey: ["log_drains", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/log-drains`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || data.message || "Failed to load log drains");
      return (data.drains || []) as LogDrain[];
    },
  }));

  const drains = $derived((drainsQuery.data as LogDrain[]) || []);
  const isLoading = $derived(drainsQuery.isPending);
  const loadError = $derived(drainsQuery.error?.message || null);
  let drainQuery = $state("");
  const normalizedDrainQuery = $derived(drainQuery.trim().toLocaleLowerCase());
  const filteredDrains = $derived(
    normalizedDrainQuery
      ? drains.filter((drain) =>
          [drain.name, drain.type, drain.url].join(" ").toLocaleLowerCase().includes(normalizedDrainQuery),
        )
      : drains,
  );
  const pageState = $derived.by(() => {
    if (showAdd) return "ready" as const;
    if (isLoading) return "loading" as const;
    if (loadError) return "error" as const;
    if (drains.length === 0) return "empty" as const;
    return "ready" as const;
  });

  const createDrainMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/log-drains`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newName, type: newType, url: newUrl, token: newToken || undefined }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || data.message || $t("Settings.log_drains_create_failed"));
      return data;
    },
    onSuccess: () => {
      showAdd = false;
      newName = "";
      newUrl = "";
      newToken = "";
      msg = $t("Settings.log_drains_created");
      setTimeout(() => (msg = null), 3000);
      queryClient.invalidateQueries({ queryKey: ["log_drains", projectRef] });
    },
    onError: (err: unknown) => {
      errMsg = (err instanceof Error ? err.message : String(err)) || $t("Settings.log_drains_create_failed");
    },
  }));

  const toggleMutation = createMutation(() => ({
    mutationFn: async (drain: LogDrain) => {
      const res = await apiClient(`/v1/projects/${projectRef}/log-drains/${drain.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !drain.enabled }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || data.message || $t("Settings.log_drains_update_failed"));
      return data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["log_drains", projectRef] }),
    onError: (err: unknown) => {
      errMsg = (err instanceof Error ? err.message : String(err)) || $t("Settings.log_drains_update_failed");
    },
  }));

  const deleteMutation = createMutation(() => ({
    mutationFn: async (drainId: string) => {
      const res = await apiClient(`/v1/projects/${projectRef}/log-drains/${drainId}`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || data.message || $t("Settings.log_drains_delete_failed"));
      return data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["log_drains", projectRef] }),
    onError: (err: unknown) => {
      errMsg = (err instanceof Error ? err.message : String(err)) || $t("Settings.log_drains_delete_failed");
    },
  }));

  function addDrain() {
    errMsg = null;
    if (!newName.trim() || !newUrl.trim()) {
      errMsg = $t("Settings.log_drains_required_fields");
      return;
    }
    createDrainMutation.mutate();
  }

  function removeDrain(id: string) {
    if (!confirm($t("Settings.log_drains_delete_confirm"))) return;
    deleteMutation.mutate(id);
  }

  function toggleDrain(drain: LogDrain) {
    toggleMutation.mutate(drain);
  }
</script>

<PagePattern
  kind="list"
  pageId="log-drains"
  title={$t("Settings.log_drains_title")}
  description={$t("Settings.log_drains_desc")}
  state={pageState}
  stateTitle={pageState === "error" ? (loadError || $t("Settings.log_drains_load_failed")) : pageState === "empty" ? $t("Settings.log_drains_empty_title") : $t("Common.loading")}
  stateDescription={pageState === "empty" ? $t("Settings.log_drains_empty_desc") : pageState === "error" ? loadError || undefined : undefined}
  retry={() => { void drainsQuery.refetch(); }}
  class="h-full"
>
  {#snippet actions()}
    <button
      onclick={() => (showAdd = !showAdd)}
      class="flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
    >
      <Plus size={14} /> {$t("Settings.log_drains_add_target")}
    </button>
  {/snippet}
  {#snippet toolbar()}
    <FilterToolbar bind:query={drainQuery} placeholder={$t("Settings.log_drains_search_placeholder")} clearLabel={$t("Common.clear_search")} />
  {/snippet}

  {#if msg}
    <div class="rounded-lg border px-4 py-2 text-xs font-medium bg-green-500/5 border-green-500/20 text-green-700">{msg}</div>
  {/if}
  {#if errMsg}
    <div class="rounded-lg border px-4 py-2 text-xs font-medium bg-red-500/5 border-red-500/20 text-red-700">{errMsg}</div>
  {/if}

  {#if showAdd}
    <div class="rounded-xl border bg-card p-5 space-y-4">
      <h3 class="text-sm font-semibold">{$t("Settings.log_drains_add_panel_title")}</h3>
      <div class="grid grid-cols-2 gap-3">
        <div>
          <span class="text-xs text-muted-foreground">{$t("Settings.log_drains_name")}</span>
          <Input
            type="text"
            bind:value={newName}
            placeholder="Production Logs"
            class="w-full mt-1 text-xs" />
        </div>
        <div>
          <span class="text-xs text-muted-foreground">{$t("Settings.log_drains_type")}</span>
          <NativeCustomizableSelect
            value={newType}
            onchange={(next) => { newType = next as typeof newType; }}
            options={DRAIN_TYPES.map((dt) => ({ value: dt.id, label: `${dt.icon} ${dt.label}` }))}
            class="mt-1 w-full text-xs"
          />
        </div>
      </div>
      <div>
        <span class="text-xs text-muted-foreground">{$t("Settings.log_drains_endpoint_url")}</span>
        <Input
          type="url"
          bind:value={newUrl}
          placeholder="https://your-log-service.com/v1/logs"
          class="w-full mt-1 text-xs font-mono" />
      </div>
      <div>
        <span class="text-xs text-muted-foreground">{$t("Settings.log_drains_token_label")}</span>
        <Input
          type="password"
          bind:value={newToken}
          placeholder={$t("Settings.log_drains_token_placeholder")}
          class="w-full mt-1 text-xs font-mono" />
      </div>
      <div class="flex justify-end gap-2">
        <button onclick={() => (showAdd = false)} class="px-4 py-2 text-xs rounded-lg border hover:bg-muted/50 transition-colors">{$t("Common.cancel")}</button>
        <Button type="button" size="sm" onclick={addDrain}
          disabled={createDrainMutation.isPending}>
          {#if createDrainMutation.isPending}<Loader2 size={12} class="animate-spin" />{:else}<Save size={12} />{/if}
          {$t("Settings.log_drains_add_submit")}
        </Button>
      </div>
    </div>
  {/if}

  <div class="rounded-lg border bg-blue-500/5 border-blue-500/20 p-3 flex items-start gap-2">
    <Send size={14} class="text-blue-600 mt-0.5 shrink-0" />
    <p class="text-xs text-blue-700">{$t("Settings.log_drains_intro")}</p>
  </div>

  {#if isLoading}
    <p class="text-xs font-mono uppercase tracking-widest text-muted-foreground">{$t("Common.loading")}</p>
  {:else if filteredDrains.length === 0}
    <DataState
      state={drains.length === 0 ? "empty" : "filtered-empty"}
      title={drains.length === 0 ? $t("Settings.log_drains_empty_title") : $t("Settings.log_drains_filtered_empty")}
      description={drains.length === 0 ? $t("Settings.log_drains_empty_desc") : $t("Settings.log_drains_filtered_desc")}
    />
  {:else}
    <div class="rounded-xl border border-border/50 bg-background shadow-sm overflow-hidden">
      <div class="divide-y divide-border/20">
        {#each filteredDrains as drain (drain.id)}
          <div class="flex items-center justify-between px-5 py-4 hover:bg-muted/10 transition-colors group">
            <div class="flex items-center gap-3">
              <div class="w-10 h-10 rounded-lg flex items-center justify-center text-lg {drain.enabled ? 'bg-primary/10' : 'bg-muted/50'}">
                {DRAIN_TYPES.find((t) => t.id === drain.type)?.icon || '🌐'}
              </div>
              <div>
                <span class="font-semibold text-sm">{drain.name}</span>
                <div class="flex items-center gap-2 mt-0.5">
                  <span class="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase text-blue-600 bg-blue-500/10">{drain.type}</span>
                  <span class="text-[10px] text-muted-foreground font-mono truncate max-w-xs">{drain.url}</span>
                </div>
              </div>
            </div>
            <div class="flex items-center gap-2">
              <button
                aria-label="Toggle"
                onclick={() => toggleDrain(drain)}
                class="relative w-10 h-5 rounded-full transition-colors {drain.enabled ? 'bg-primary' : 'bg-muted'}"
              >
                <span class="absolute left-0.5 top-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform {drain.enabled ? 'translate-x-5' : ''}"></span>
              </button>
              <button
                onclick={() => removeDrain(drain.id)}
                disabled={deleteMutation.isPending}
                class="p-1.5 hover:bg-destructive/10 hover:text-destructive rounded-md text-muted-foreground transition-colors opacity-0 group-hover:opacity-100 disabled:opacity-50"
              >
                <Trash2 size={14} />
              </button>
            </div>
          </div>
        {/each}
      </div>
    </div>
  {/if}
</PagePattern>
