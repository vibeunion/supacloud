<script lang="ts">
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

  const OPERATIONAL_SECTIONS = [
    {
      id: "overview",
      titleKey: "Reports.api_overview",
      descKey: "Reports.api_overview_desc",
      icon: Activity,
      color: "text-blue-600 bg-blue-500/10",
      href: "api-overview",
      logService: "api",
    },
    {
      id: "database",
      titleKey: "Reports.database",
      descKey: "Reports.database_desc",
      icon: Database,
      color: "text-violet-600 bg-violet-500/10",
      href: "database",
      logService: "database",
    },
    {
      id: "query-performance",
      titleKey: "Reports.query_performance",
      descKey: "Reports.query_performance_desc",
      icon: Clock,
      color: "text-amber-600 bg-amber-500/10",
      href: "query-performance",
      logService: "database",
    },
    {
      id: "auth",
      titleKey: "Reports.auth",
      descKey: "Reports.auth_desc",
      icon: Shield,
      color: "text-green-600 bg-green-500/10",
      href: "auth",
      logService: "auth",
    },
    {
      id: "storage",
      titleKey: "Reports.storage",
      descKey: "Reports.storage_desc",
      icon: HardDrive,
      color: "text-teal-600 bg-teal-500/10",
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
      color: "text-pink-600 bg-pink-500/10",
      href: "advisors",
    },
    {
      id: "database-linter",
      titleKey: "Reports.database_linter",
      descKey: "Reports.database_linter_desc",
      icon: BarChart3,
      color: "text-orange-600 bg-orange-500/10",
      href: "database-linter",
    },
    {
      id: "diagnostics",
      titleKey: "Reports.diagnostics",
      descKey: "Reports.diagnostics_desc",
      icon: ShieldCheck,
      color: "text-red-600 bg-red-500/10",
      href: "diagnostics",
    },
  ] as const;
</script>

<div class="flex h-full flex-col space-y-6 pb-12">
  <div>
    <h1 class="text-2xl font-bold">{$t("Reports.title")}</h1>
    <p class="mt-1 text-sm text-muted-foreground">{$t("Reports.subtitle")}</p>
  </div>

  {#if projectRef}
    <ProjectPulsePanel {projectRef} />
  {/if}

  <section class="space-y-3">
    <div>
      <h2 class="text-base font-semibold">{$t("Reports.section_operational")}</h2>
      <p class="text-xs text-muted-foreground">{$t("Reports.section_operational_desc")}</p>
    </div>
    <div class="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
      {#each OPERATIONAL_SECTIONS as section (section.id)}
        <div class="flex flex-col justify-between rounded-xl border bg-card p-5 transition-all hover:border-brand/40 hover:shadow-sm">
          <a href={`/project/${projectRef}/reports/${section.href}`} class="group block">
            <div class="mb-3 flex items-center gap-3">
              <div class="flex h-10 w-10 items-center justify-center rounded-lg {section.color} transition-transform group-hover:scale-105">
                <section.icon size={20} />
              </div>
              <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
                {$t(section.titleKey)}
                <ArrowRight size={14} class="text-brand opacity-0 transition-opacity group-hover:opacity-100" />
              </h3>
            </div>
            <p class="text-xs leading-relaxed text-muted-foreground">{$t(section.descKey)}</p>
          </a>
          <div class="mt-3 border-t border-border/40 pt-2.5">
            <a
              href={`/project/${projectRef}/logs?service=${encodeURIComponent(section.logService)}`}
              class="inline-flex items-center gap-1.5 text-xs font-medium text-brand hover:underline"
            >
              <ScrollText size={12} />
              {$t("Reports.view_logs")}
            </a>
          </div>
        </div>
      {/each}
    </div>
  </section>

  <section class="space-y-3">
    <div>
      <h2 class="text-base font-semibold">{$t("Reports.section_advisors")}</h2>
      <p class="text-xs text-muted-foreground">{$t("Reports.section_advisors_desc")}</p>
    </div>
    <div class="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
      {#each ADVISOR_SECTIONS as section (section.id)}
        <a
          href={`/project/${projectRef}/reports/${section.href}`}
          class="group block rounded-xl border bg-card p-5 transition-all hover:border-brand/40 hover:shadow-sm"
        >
          <div class="mb-3 flex items-center gap-3">
            <div class="flex h-10 w-10 items-center justify-center rounded-lg {section.color} transition-transform group-hover:scale-105">
              <section.icon size={20} />
            </div>
            <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
              {$t(section.titleKey)}
              <ArrowRight size={14} class="text-brand opacity-0 transition-opacity group-hover:opacity-100" />
            </h3>
          </div>
          <p class="text-xs leading-relaxed text-muted-foreground">{$t(section.descKey)}</p>
        </a>
      {/each}
    </div>
  </section>

  <div class="flex items-start gap-2 rounded-lg border border-blue-500/20 bg-blue-500/5 p-3">
    <BarChart3 size={14} class="mt-0.5 shrink-0 text-blue-600" />
    <p class="text-xs text-blue-700">
      {$t("Reports.data_sources_note")} <code class="rounded bg-blue-500/10 px-1">pg_stat_statements</code>、<code class="rounded bg-blue-500/10 px-1">pg_stat_user_tables</code> {$t("Reports.data_sources_note_suffix")}
      <a href={`/project/${projectRef}/database/extensions`} class="ml-1 font-semibold underline underline-offset-2">{$t("Reports.manage_extensions")}</a>
    </p>
  </div>
</div>
