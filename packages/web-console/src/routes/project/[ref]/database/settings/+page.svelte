<script lang="ts">
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";

  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Loader2, Database, Clock, HardDrive, Shield, Cpu } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import { createQuery } from "@tanstack/svelte-query";

  interface DbSetting {
    name: string;
    setting: string;
    unit: string;
    category: string;
    description: string;
  }

  const projectRef = $derived(page.params.ref);

  const SETTINGS_SQL = `
    SELECT name, setting, unit, category, short_desc as description
    FROM pg_settings
    WHERE name IN (
      'max_connections', 'shared_buffers', 'effective_cache_size',
      'work_mem', 'maintenance_work_mem', 'wal_buffers',
      'max_worker_processes', 'max_parallel_workers',
      'checkpoint_completion_target', 'default_statistics_target',
      'random_page_cost', 'effective_io_concurrency',
      'log_min_duration_statement', 'statement_timeout',
      'idle_in_transaction_session_timeout', 'lock_timeout',
      'timezone', 'lc_collate', 'server_version', 'max_locks_per_transaction'
    )
    ORDER BY category, name;
  `;

  const query = createQuery(() => ({
    queryKey: ["database_settings", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: SETTINGS_SQL, mode: "read" })
      });
      const data = await res.json();
      if (data.error) throw new Error(data.message || data.error);
      return (data.rows || []) as DbSetting[];
    }
  }));

  const settings = $derived((query.data as DbSetting[]) || []);
  const isLoading = $derived(query.isPending);

  function getCategoryIcon(cat: string): typeof Database {
    if (cat.includes("Connection")) return Database;
    if (cat.includes("Memory") || cat.includes("Resource")) return Cpu;
    if (cat.includes("Write-Ahead") || cat.includes("WAL")) return HardDrive;
    if (cat.includes("Lock") || cat.includes("Security")) return Shield;
    return Clock;
  }

  function categoryLabel(category: string) {
    if (category.includes("Connection")) return $t("DatabaseSettings.category_connections");
    if (category.includes("Memory") || category.includes("Resource")) return $t("DatabaseSettings.category_resources");
    if (category.includes("Write-Ahead") || category.includes("WAL")) return $t("DatabaseSettings.category_wal");
    if (category.includes("Lock") || category.includes("Security")) return $t("DatabaseSettings.category_security");
    return $t("DatabaseSettings.category_other");
  }

  function friendlyDescription(setting: DbSetting) {
    if (setting.name === "max_connections") return $t("DatabaseSettings.max_connections_description");
    if (setting.name === "work_mem") return $t("DatabaseSettings.work_mem_description");
    return $t("DatabaseSettings.generic_description", { values: { name: setting.name } });
  }
</script>

<div class="h-full flex flex-col space-y-4">
  <div>
    <h1 class="text-2xl font-bold">{$t("DatabaseSettings.title")}</h1>
    <p class="text-sm text-muted-foreground mt-1">{$t("DatabaseSettings.subtitle")}</p>
  </div>

  <div class="flex-1 rounded-xl border border-border/50 bg-background shadow-sm overflow-hidden">
    {#if isLoading}
      <div class="flex flex-col items-center justify-center py-24 text-muted-foreground gap-3">
        <Loader2 size={32} class="animate-spin text-primary opacity-50" />
        <p class="text-xs font-mono uppercase tracking-widest">{$t("DatabaseSettings.loading")}</p>
      </div>
    {:else if settings.length === 0}
      <div class="flex flex-col items-center justify-center py-24 text-muted-foreground gap-3">
        <Database size={40} class="opacity-20" />
        <p class="text-sm">{$t("DatabaseSettings.empty")}</p>
      </div>
    {:else}
      <div class="overflow-auto max-h-[70vh]">
        <Table.Root class="w-full text-left text-xs">
          <Table.Header class="bg-muted/30 border-b sticky top-0">
            <Table.Row>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("DatabaseSettings.parameter")}</Table.Head>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground text-right">{$t("DatabaseSettings.value")}</Table.Head>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("DatabaseSettings.category")}</Table.Head>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("DatabaseSettings.description")}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y divide-border/20 font-mono">
            {#each settings as s}
              {let CatIcon = $derived(getCategoryIcon(s.category))}
              <Table.Row class="hover:bg-muted/5 transition-colors">
                <Table.Cell class="px-4 py-2.5 font-semibold text-[11px]">{s.name}</Table.Cell>
                <Table.Cell class="px-4 py-2.5 text-right">
                  <span class="px-2 py-0.5 rounded bg-primary/10 text-primary font-bold text-[11px]">{s.setting}{s.unit ? ` ${s.unit}` : ''}</span>
                </Table.Cell>
                <Table.Cell class="px-4 py-2.5">
                  <span title={s.category} class="px-1.5 py-0.5 rounded text-[9px] text-muted-foreground bg-muted/50">{categoryLabel(s.category)}</span>
                </Table.Cell>
                <Table.Cell class="px-4 py-2.5 text-muted-foreground text-[10px] max-w-xs truncate" title={s.description}>{friendlyDescription(s)}</Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
    {/if}
  </div>
</div>
