<script lang="ts">
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { BarChart3, Activity, Database, Shield, HardDrive, Clock, TrendingUp, ShieldCheck } from "lucide-svelte";

  let { children } = $props();

  const projectRef = $derived(page.params.ref);

  const TABS = $derived([
    { id: "api-overview", labelKey: "Reports.api_overview", icon: Activity },
    { id: "database", labelKey: "Reports.database", icon: Database },
    { id: "query-performance", labelKey: "Reports.query_performance", icon: Clock },
    { id: "auth", labelKey: "Reports.auth", icon: Shield },
    { id: "storage", labelKey: "Reports.storage", icon: HardDrive },
    { id: "advisors", labelKey: "Reports.advisors", icon: TrendingUp },
    { id: "database-linter", labelKey: "Reports.database_linter", icon: BarChart3 },
    { id: "diagnostics", labelKey: "Reports.diagnostics", icon: ShieldCheck },
  ]);

  const currentTab = $derived(page.url.pathname.split("/reports/")[1]?.split("/")[0] || "");
</script>

<div class="flex h-full flex-col pt-4">
  {#if currentTab}
    <div class="mb-6 px-6">
      <div class="mb-4 flex items-center gap-2 text-sm text-muted-foreground">
        <a href={`/project/${projectRef}/reports`} class="transition-colors hover:text-foreground">{$t("Navigation.reports")}</a>
        <span>/</span>
        <span class="text-foreground">{$t(TABS.find((tab) => tab.id === currentTab)?.labelKey || "Navigation.reports")}</span>
      </div>
      <div class="flex items-center gap-2 overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {#each TABS as tab (tab.id)}
          <a
            href={`/project/${projectRef}/reports/${tab.id}`}
            class="flex items-center gap-2 whitespace-nowrap rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors {currentTab === tab.id ? 'bg-primary text-primary-foreground shadow-xs' : 'bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground'}"
          >
            <tab.icon size={14} />
            {$t(tab.labelKey)}
          </a>
        {/each}
      </div>
    </div>
  {/if}
  <div class="flex-1 overflow-y-auto px-6 pb-6">
    {@render children()}
  </div>
</div>
