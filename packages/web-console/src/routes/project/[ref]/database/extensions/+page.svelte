<script lang="ts">
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";

  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Loader2, Package, Check, X } from "lucide-svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";

  interface Extension {
    name: string;
    default_version: string;
    installed_version: string | null;
    schema: string | null;
    comment: string;
    is_installed: boolean;
    is_enabled?: boolean;
    runtime_status?: "not_installed" | "unmanaged" | "paused" | "worker_not_ready" | "running";
    kind: "extension" | "workflow";
    available: boolean;
    can_enable: boolean;
    can_disable: boolean;
    blocked_reason: string | null;
  }

  let searchQuery = $state("");
  let toggleError = $state<string | null>(null);

  const projectRef = $derived(page.params.ref);
  const queryClient = useQueryClient();

  const extensionsQuery = createQuery(() => ({
    queryKey: ["database_extensions", projectRef],
    refetchInterval: 15_000,
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/extensions/catalog`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
      if (!Array.isArray(data)) throw new Error("Invalid extension inventory response");
      return data as Extension[];
    }
  }));

  const extensions = $derived((extensionsQuery.data as Extension[]) || []);
  const isLoading = $derived(extensionsQuery.isPending);
  const loadError = $derived(extensionsQuery.error?.message || null);
  const error = $derived(loadError || toggleError);
  const pageState = $derived.by(() => {
    if (isLoading) return "loading" as const;
    if (loadError && extensions.length === 0) return "error" as const;
    if (extensions.length === 0) return "empty" as const;
    return "ready" as const;
  });

  let togglingExt = $state<string | null>(null);

  async function toggleExtension(ext: Extension) {
    if (togglingExt !== null) return;
    const currentlyEnabled = ext.is_enabled ?? ext.is_installed;
    if (currentlyEnabled ? !ext.can_disable : !ext.can_enable) return;
    if (currentlyEnabled && ext.kind !== "workflow" && !confirm($t("Extensions.confirm_disable", { values: { name: ext.name } }))) return;
    const targetRef = projectRef;
    togglingExt = ext.name;
    toggleError = null;
    const isEnabling = !currentlyEnabled;
    try {
      const res = await apiClient(`/v1/projects/${targetRef}/database/extensions`, {
        method: isEnabling ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isEnabling ? { name: ext.name, schema: ext.schema || undefined } : { name: ext.name })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
      if (data.name !== ext.name || (data.is_enabled ?? data.is_installed) !== isEnabling) {
        throw new Error("Extension outcome could not be confirmed; refresh its state before retrying.");
      }
    } catch (err: unknown) {
      toggleError = err instanceof Error ? err.message : String(err);
    } finally {
      await queryClient.invalidateQueries({ queryKey: ["database_extensions", targetRef] });
      togglingExt = null;
    }
  }

  const filteredExtensions = $derived(
    searchQuery
      ? extensions.filter(e => e.name.toLowerCase().includes(searchQuery.toLowerCase()) || (e.comment || "").toLowerCase().includes(searchQuery.toLowerCase()))
      : extensions
  );

  const enabledCount = $derived(extensions.filter(e => e.is_enabled ?? e.is_installed).length);

  function extensionDescription(extension: Extension): string {
    return $t("Extensions.official_description", {
      values: { name: extension.name, description: extension.comment || "—" },
    });
  }
</script>

<PagePattern
  kind="list"
  pageId="database-extensions"
  title={$t("Extensions.title")}
  description={$t("Extensions.subtitle")}
  state={pageState}
  stateTitle={pageState === "error" ? (loadError || $t("Common.error")) : pageState === "empty" ? $t("Extensions.empty") : $t("Extensions.loading")}
  stateDescription={pageState === "error" ? loadError || undefined : undefined}
  retry={() => { void extensionsQuery.refetch(); }}
  class="h-full"
>
  {#snippet actions()}
    {#if !isLoading}
      <div class="flex items-center gap-3 text-xs text-muted-foreground">
        <span class="px-2 py-1 rounded bg-green-500/10 text-green-600 font-bold">{enabledCount} {$t("Extensions.enabled")}</span>
        <span class="px-2 py-1 rounded bg-muted text-muted-foreground font-bold">{extensions.length - enabledCount} {$t("Extensions.disabled")}</span>
      </div>
    {/if}
  {/snippet}
  {#snippet toolbar()}
    <FilterToolbar bind:query={searchQuery} placeholder={$t("Extensions.search")} clearLabel={$t("Common.clear_search")} />
  {/snippet}

  {#if error}
    <div class="p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs font-mono">{error}</div>
  {/if}
  {#if filteredExtensions.length === 0}
    <DataState state="filtered-empty" title={$t("Common.no_matches")} description={$t("Common.no_matches_hint")} />
  {:else}
    <div class="rounded-xl border border-border/50 bg-background shadow-sm overflow-hidden flex flex-col">
      <div class="overflow-auto flex-1">
        <Table.Root class="w-full text-left text-xs">
          <Table.Header class="bg-muted/30 border-b sticky top-0 z-10">
            <Table.Row>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("Extensions.name")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Extensions.version")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Extensions.schema")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Extensions.description")}</Table.Head>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground text-right">{$t("Extensions.status_action")}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y divide-border/20">
            {#each filteredExtensions as ext}
              <Table.Row class="hover:bg-muted/10 transition-colors">
                <Table.Cell class="px-4 py-2.5">
                  <div class="flex items-center gap-2">
                    <Package size={13} class={(ext.is_enabled ?? ext.is_installed) ? "text-green-500" : "text-muted-foreground/40"} />
                    <span class="font-mono font-medium">{ext.name}</span>
                  </div>
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5 font-mono text-muted-foreground tabular-nums">
                  {ext.installed_version || ext.default_version || "—"}
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5 font-mono text-muted-foreground">
                  {ext.schema || "—"}
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-muted-foreground max-w-sm break-words">
                  {extensionDescription(ext)}
                  {#if ext.blocked_reason}<p class="mt-1 text-xs text-amber-700">{ext.blocked_reason}</p>{/if}
                </Table.Cell>
                <Table.Cell class="px-4 py-2.5 text-right">
                  <div class="flex items-center justify-end gap-2">
                    {#if ext.is_enabled ?? ext.is_installed}
                      <span class={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${ext.runtime_status === "worker_not_ready" ? "bg-amber-500/10 text-amber-700" : "bg-green-500/10 text-green-600"}`}>
                        <Check size={10} /> {$t(ext.runtime_status ? `Extensions.pgflow_${ext.runtime_status}` : "Extensions.enabled")}
                      </span>
                      <button onclick={() => toggleExtension(ext)} disabled={togglingExt !== null || !ext.can_disable} title={ext.blocked_reason || ""}
                        class="ml-2 px-2 py-1 text-[10px] rounded border border-destructive/20 text-destructive hover:bg-destructive/10 transition-colors flex items-center gap-1 disabled:opacity-50">
                        {#if togglingExt === ext.name}<Loader2 size={10} class="animate-spin" />{:else}<X size={10} />{/if} {$t(ext.kind === "workflow" ? "Extensions.pause" : "Extensions.disable")}
                      </button>
                    {:else}
                      <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-muted text-muted-foreground text-[10px]">
                        <X size={10} /> {$t(ext.runtime_status ? `Extensions.pgflow_${ext.runtime_status}` : ext.available ? "Extensions.disabled" : "Extensions.setup_required")}
                      </span>
                      <button onclick={() => toggleExtension(ext)} disabled={togglingExt !== null || !ext.can_enable} title={ext.blocked_reason || ""}
                        class="ml-2 px-2 py-1 text-[10px] rounded border border-primary/20 text-primary hover:bg-primary/10 transition-colors flex items-center gap-1 disabled:opacity-50">
                        {#if togglingExt === ext.name}<Loader2 size={10} class="animate-spin" />{:else}<Check size={10} />{/if} {$t("Extensions.enable")}
                      </button>
                    {/if}
                  </div>
                </Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
    </div>
  {/if}
</PagePattern>
