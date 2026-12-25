<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import {
    Activity,
    ArrowRight,
    BarChart3,
    Clock,
    Database,
    HardDrive,
    ScrollText,
    Shield,
    ShieldCheck,
    TrendingUp,
  } from "lucide-svelte";
  import ProjectPulsePanel from "$lib/components/ProjectPulsePanel.svelte";

  const projectRef = $derived(page.params.ref);
  let reportQuery = $state("");

  const OPERATIONAL_SECTIONS = [
    {
      id: "overview",
      titleKey: "Reports.api_overview",
      descKey: "Reports.api_overview_desc",
      icon: Activity,
      href: "api-overview",
      logService: "api",
    },
    {
      id: "database",
      titleKey: "Reports.database",
      descKey: "Reports.database_desc",
      icon: Database,
      href: "database",
      logService: "database",
    },
    {
      id: "query-performance",
      titleKey: "Reports.query_performance",
      descKey: "Reports.query_performance_desc",
      icon: Clock,
      href: "query-performance",
      logService: "database",
    },
    {
      id: "auth",
      titleKey: "Reports.auth",
      descKey: "Reports.auth_desc",
      icon: Shield,
      href: "auth",
      logService: "auth",
    },
    {
      id: "storage",
      titleKey: "Reports.storage",
      descKey: "Reports.storage_desc",
      icon: HardDrive,
      href: "storage",
      logService: "storage",
    },
  ] as const;

  const ADVISOR_SECTIONS = [
    {
      id: "advisors",
      titleKey: "Reports.advisors",
      descKey: "Reports.advisors_desc",
      icon: TrendingUp,
      href: "advisors",
    },
    {
      id: "database-linter",
      titleKey: "Reports.database_linter",
      descKey: "Reports.database_linter_desc",
      icon: BarChart3,
      href: "database-linter",
    },
    {
      id: "diagnostics",
      titleKey: "Reports.diagnostics",
      descKey: "Reports.diagnostics_desc",
      icon: ShieldCheck,
      href: "diagnostics",
    },
  ] as const;

  const filteredOperational = $derived.by(() => {
    const q = reportQuery.trim().toLowerCase();
    if (!q) return OPERATIONAL_SECTIONS;
    return OPERATIONAL_SECTIONS.filter(
      (item) =>
        $t(item.titleKey).toLowerCase().includes(q) ||
        $t(item.descKey).toLowerCase().includes(q) ||
        item.href.toLowerCase().includes(q),
    );
  });

  const filteredAdvisors = $derived.by(() => {
    const q = reportQuery.trim().toLowerCase();
    if (!q) return ADVISOR_SECTIONS;
    return ADVISOR_SECTIONS.filter(
      (item) =>
        $t(item.titleKey).toLowerCase().includes(q) ||
        $t(item.descKey).toLowerCase().includes(q) ||
        item.href.toLowerCase().includes(q),
    );
  });
</script>

<div class="flex h-full flex-col space-y-6 pb-12">
  <div>
    <h1 class="text-2xl font-bold">{$t("Reports.title")}</h1>
    <p class="mt-1 text-sm text-muted-foreground">{$t("Reports.subtitle")}</p>
  </div>

  {#if projectRef}
    <ProjectPulsePanel {projectRef} />
  {/if}

  <div class="grid grid-cols-2 gap-3">
    <MetricBlock label={$t("Reports.section_operational")} value={filteredOperational.length} detail={$t("Reports.section_operational_desc")} />
    <MetricBlock label={$t("Reports.section_advisors")} value={filteredAdvisors.length} detail={$t("Reports.section_advisors_desc")} />
  </div>

  <FilterToolbar bind:query={reportQuery} placeholder={$t("Reports.title")} />

  <DataPanel title={$t("Reports.section_operational")} description={$t("Reports.section_operational_desc")}>
    <div class="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
      {#each filteredOperational as section (section.id)}
        <div class="flex flex-col justify-between rounded-lg border bg-background p-4 transition-all hover:border-primary/40 hover:shadow-sm">
          <a href={`/project/${projectRef}/reports/${section.href}`} class="group block">
            <div class="mb-3 flex items-center gap-3">
              <div class="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary transition-transform group-hover:scale-105">
                <section.icon size={18} />
              </div>
              <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
                {$t(section.titleKey)}
                <ArrowRight size={14} class="text-primary opacity-0 transition-opacity group-hover:opacity-100" />
              </h3>
            </div>
            <p class="text-xs leading-relaxed text-muted-foreground">{$t(section.descKey)}</p>
          </a>
          <div class="mt-3 border-t border-border/40 pt-2.5">
            <a
              href={`/project/${projectRef}/logs?service=${encodeURIComponent(section.logService)}`}
              class="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
            >
              <ScrollText size={12} />
              {$t("Reports.view_logs")}
            </a>
          </div>
        </div>
      {/each}
    </div>
  </DataPanel>

  <DataPanel title={$t("Reports.section_advisors")} description={$t("Reports.section_advisors_desc")}>
    <div class="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
      {#each filteredAdvisors as section (section.id)}
        <a
          href={`/project/${projectRef}/reports/${section.href}`}
          class="group block rounded-lg border bg-background p-4 transition-all hover:border-primary/40 hover:shadow-sm"
        >
          <div class="mb-3 flex items-center gap-3">
            <div class="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary transition-transform group-hover:scale-105">
              <section.icon size={18} />
            </div>
            <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
              {$t(section.titleKey)}
              <ArrowRight size={14} class="text-primary opacity-0 transition-opacity group-hover:opacity-100" />
            </h3>
          </div>
          <p class="text-xs leading-relaxed text-muted-foreground">{$t(section.descKey)}</p>
        </a>
      {/each}
    </div>
  </DataPanel>

  <FeedbackNotice
    tone="info"
    message={`${$t("Reports.data_sources_note")} pg_stat_statements, pg_stat_user_tables ${$t("Reports.data_sources_note_suffix")}`}
  />
</div>
