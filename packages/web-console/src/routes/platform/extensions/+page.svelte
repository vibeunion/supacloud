<script lang="ts">
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { useList, useCustomMutation } from "$lib/admin/unsafe";
  import { Loader2, Package, Download, RefreshCw, AlertTriangle } from "lucide-svelte";
  import { t } from "svelte-i18n";
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import DataTableShell from "@svadmin/ui/components/DataTableShell.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import RowActions from "@svadmin/ui/components/RowActions.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";

  import type { BaseRecord } from '@svadmin/core';

  interface SystemExt extends BaseRecord {
    id: string;
    name: string;
    version: string;
    status: string;
    description: string;
  }

  const extensionsResource = "v1/system/extensions";
  function resourceMutation(action: "install" | "remove") {
    return useCustomMutation<{ success?: boolean; message?: string }>({
      url: `${extensionsResource}/${action}`,
      method: "post",
      invalidates: ["list"],
    });
  }
  const installMutation = resourceMutation("install");
  const removeMutation = resourceMutation("remove");

  const query = useList<SystemExt>({ resource: "v1/system/extensions" });
  const extensions = $derived(Array.isArray(query.data?.data) ? query.data.data : []);

  let actionMsg: string | null = $state.raw(null);
  let actionTarget: string | null = $state.raw(null);
  let searchQuery = $state("");

    
  function installExt(name: string) {
    actionTarget = name;
    actionMsg = null;
    installMutation.mutate({ name }, {
      onSuccess: (data) => {
        actionMsg = data?.success ? `✅ ${data.message}` : `❌ ${data?.message ?? "error"}`;
        if (data?.success) query.refetch();
      },
      onError: (err: unknown) => { actionMsg = `❌ ${(err instanceof Error ? err.message : String(err))}`; },
      onSettled: () => { actionTarget = null; setTimeout(() => actionMsg = null, 6000); },
    });
  }

  function removeExt(name: string) {
    if (!confirm($t("PlatformExtensions.confirm_uninstall", { values: { name } }) || `Are you sure you want to uninstall "${name}"?`)) return;
    actionTarget = name;
    actionMsg = null;
    removeMutation.mutate({ name }, {
      onSuccess: (data) => {
        actionMsg = data?.success ? `✅ ${data.message}` : `❌ ${data?.message ?? "error"}`;
        if (data?.success) query.refetch();
      },
      onError: (err: unknown) => { actionMsg = `❌ ${(err instanceof Error ? err.message : String(err))}`; },
      onSettled: () => { actionTarget = null; setTimeout(() => actionMsg = null, 6000); },
    });
  }

  const filtered = $derived(
    searchQuery
      ? extensions.filter((e: SystemExt) => e.name.toLowerCase().includes(searchQuery.toLowerCase()) || normalizeExtensionDescription(e.description).toLowerCase().includes(searchQuery.toLowerCase()))
      : extensions
  );

  const pageState = $derived.by((): "loading" | "error" | "ready" => {
    if (query.isLoading) return "loading";
    if (query.isError) return "error";
    return "ready";
  });

  function normalizeExtensionDescription(description: string): string {
    return description.replace(/^-[\w-]+\s+/, "");
  }

  // Popular extensions quick-install list
  const POPULAR = [
    { name: "pgvector", desc: () => $t("PlatformExtensions.vector_database_extension_for_aiml") },
    { name: "postgis", desc: () => $t("PlatformExtensions.geospatial_data_types_and_queries") },
    { name: "pg_cron", desc: () => $t("PlatformExtensions.builtin_scheduled_jobs_for_postgresql") },
    { name: "pg_stat_statements", desc: () => $t("PlatformExtensions.query_performance_statistics") },
    { name: "pgrouting", desc: () => $t("PlatformExtensions.geospatial_routing_analysis") },
    { name: "pg_trgm", desc: () => $t("PlatformExtensions.fuzzy_text_search") },
    { name: "zhparser", desc: () => $t("PlatformExtensions.chinese_fulltext_search_tokenizer") },
  ];
</script>

<PagePattern
  kind="list"
  pageId="platform-extensions"
  title={$t("PlatformExtensions.extensions_marketplace_pigsty")}
  description={`${$t("PlatformExtensions.use")} pig ext ${$t("PlatformExtensions.to_installuninstall_postgresql_extension_packages")}`}
  state={pageState}
  stateTitle={pageState === "error" ? ((query.error as Error | null)?.message || $t("Common.error")) : $t("PlatformExtensions.loading")}
  retry={() => { void query.refetch(); }}
>
  {#snippet actions()}
    <button onclick={() => query.refetch()} class="flex items-center gap-2 px-3 py-2 text-xs rounded-lg border hover:bg-muted/50 transition-colors">
      <RefreshCw size={12} /> {$t("PlatformExtensions.refresh")}
    </button>
  {/snippet}
  {#snippet toolbar()}
    <FilterToolbar bind:query={searchQuery} placeholder={$t("PlatformExtensions.search_extensions")} clearLabel={$t("Common.clear_search")} />
  {/snippet}

  <div class="rounded-lg border bg-amber-500/5 border-amber-500/20 p-3 flex items-start gap-2">
    <AlertTriangle size={14} class="text-amber-600 mt-0.5 shrink-0" />
    <p class="text-xs text-amber-700">{$t("PlatformExtensions.system_operation_prefix")}<b>{$t("PlatformExtensions.database_extensions")}</b>{$t("PlatformExtensions.system_operation_before_sql")}<code class="rounded bg-amber-600/10 px-1.5 py-0.5 font-mono text-[11px] text-amber-950">CREATE EXTENSION;</code>{$t("PlatformExtensions.system_operation_suffix")}</p>
  </div>

  {#if actionMsg}
    <FeedbackNotice message={actionMsg} tone={actionMsg.startsWith("✅") ? "info" : "danger"} priority="contextual" />
  {/if}

  <!-- Popular Extensions Quick Install -->
  <div class="rounded-xl border bg-card overflow-hidden">
    <div class="border-b px-5 py-3 bg-muted/20">
      <h3 class="text-sm font-semibold">🔥 {$t("PlatformExtensions.popular_extensions_quick_install")}</h3>
    </div>
    <div class="p-4 grid grid-cols-2 md:grid-cols-4 gap-2">
      {#each POPULAR as ext}
        <button
          onclick={() => installExt(ext.name)}
          disabled={actionTarget === ext.name}
          class="flex flex-col items-start gap-1 p-3 rounded-lg border hover:border-primary/40 hover:bg-primary/5 transition-all text-left disabled:opacity-50"
        >
          <div class="flex items-center gap-2">
            <Package size={14} class="text-primary" />
            <span class="text-xs font-bold">{ext.name}</span>
          </div>
          <span class="text-[10px] text-muted-foreground">{ext.desc()}</span>
          {#if actionTarget === ext.name}
            <Loader2 size={12} class="animate-spin text-primary mt-1" />
          {:else}
            <span class="text-[9px] text-primary font-semibold mt-1 flex items-center gap-1"><Download size={10} /> {$t("PlatformExtensions.install")}</span>
          {/if}
        </button>
      {/each}
    </div>
  </div>

  {#if extensions.length === 0}
    <DataState state="empty" title={$t("PlatformExtensions.no_systemlevel_extensions_installed_via")} description={$t("PlatformExtensions.use")} />
  {:else if filtered.length === 0}
    <DataState state="filtered-empty" title={$t("PlatformExtensions.no_matching_extensions_found")} description={$t("Common.no_matches_hint")} />
  {:else}
    <DataTableShell
      caption={$t("PlatformExtensions.installed_system_extensions")}
      count={filtered.length}
      stickyActions
    >
        <Table.Root class="w-full text-left text-xs">
          <Table.Header class="bg-muted border-b sticky top-0 z-10">
            <Table.Row>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("PlatformExtensions.package")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformExtensions.version")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformExtensions.status")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformExtensions.description")}</Table.Head>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground text-right">{$t("PlatformExtensions.actions")}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y divide-border/20">
            {#each filtered as ext}
              <Table.Row class="hover:bg-muted/10 transition-colors">
                <Table.Cell class="px-4 py-2.5 font-mono font-medium">{ext.name}</Table.Cell>
                <Table.Cell class="px-3 py-2.5 font-mono text-muted-foreground">{ext.version}</Table.Cell>
                <Table.Cell class="px-3 py-2.5">
                  <StatusBadge status={ext.status === "installed" ? "success" : "neutral"} label={ext.status} />
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-muted-foreground max-w-xs truncate">{normalizeExtensionDescription(ext.description)}</Table.Cell>
                <Table.Cell class="px-4 py-2.5 text-right">
                  <RowActions maxVisible={1} actions={[{
                    label: $t("PlatformExtensions.uninstall"),
                    variant: "destructive",
                    onclick: () => removeExt(ext.name),
                    disabled: actionTarget === ext.name,
                  }]} />
                </Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
    </DataTableShell>
  {/if}
</PagePattern>
