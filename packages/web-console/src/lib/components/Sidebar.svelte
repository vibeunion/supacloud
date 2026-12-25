<script lang="ts">
  import { t, locale } from "svelte-i18n";
  import { cn } from "$lib/utils";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import {
    Box,
    Braces,
    CalendarClock,
    ChartNoAxesCombined,
    ChevronDown,
    Code2,
    Database,
    Globe,
    Layers,
    LayoutDashboard,
    ListChecks,
    MemoryStick,
    Radio,
    ScrollText,
    Settings,
    Shield,
    SunMoon,
    Sparkles,
    Table,
    Users,
    Zap,
  } from "lucide-svelte";
  import { page } from "$app/state";
  import { mode, toggleMode } from "mode-watcher";

  import ProjectSwitcher from "./ProjectSwitcher.svelte";

  let {
    className = "",
    projects = [],
    currentProject = null,
    username = null,
  }: {
    className?: string;
    projects?: Array<{ ref: string; name?: string }>;
    currentProject?: { ref: string; name?: string } | null;
    username?: string | null;
  } = $props();

  function isZhLocale(value: string | null | undefined) {
    return (value ?? "").toLowerCase().startsWith("zh");
  }

  function toggleLanguage() {
    locale.set(isZhLocale($locale) ? "en" : "zh-CN");
  }

  const themeToggleLabel = $derived(
    mode.current === "dark"
      ? ($t("Common.light_mode") || "Light mode")
      : ($t("Common.dark_mode") || "Dark mode")
  );

  const projectRef = $derived(currentProject?.ref ?? "");

  const dataItems = $derived(projectRef ? [
    { titleKey: "Navigation.table_editor", icon: Table, href: `/project/${projectRef}/tables` },
    { titleKey: "Navigation.sql_editor", icon: Code2, href: `/project/${projectRef}/sql` },
    { titleKey: "Navigation.graphql", icon: Braces, href: `/project/${projectRef}/graphql` },
    { titleKey: "Navigation.database_objects", icon: Database, href: `/project/${projectRef}/database` },
    { titleKey: "Navigation.data_governance", icon: Shield, href: `/project/${projectRef}/data-governance` },
  ] : []);

  const buildItems = $derived(projectRef ? [
    { titleKey: "Navigation.workbench", icon: Sparkles, href: `/project/${projectRef}/workbench` },
    { titleKey: "Applications.title", icon: Box, href: `/project/${projectRef}/applications` },
    { titleKey: "Navigation.auth", icon: Users, href: `/project/${projectRef}/auth` },
    { titleKey: "Navigation.storage", icon: Box, href: `/project/${projectRef}/storage` },
    { titleKey: "Navigation.edge_functions", icon: Zap, href: `/project/${projectRef}/functions` },
    { titleKey: "Navigation.scheduled_functions", icon: CalendarClock, href: `/project/${projectRef}/scheduled-functions` },
    { titleKey: "Navigation.cache", icon: MemoryStick, href: `/project/${projectRef}/cache` },
    { titleKey: "Navigation.platform_hub", icon: Layers, href: `/project/${projectRef}/platform-hub` },
    { titleKey: "Hosting.title", icon: Globe, href: `/project/${projectRef}/hosting` },
  ] : []);

  const observeItems = $derived(projectRef ? [
    { titleKey: "Navigation.reports", icon: ChartNoAxesCombined, href: `/project/${projectRef}/reports` },
    { titleKey: "Navigation.realtime_inspector", icon: Radio, href: `/project/${projectRef}/realtime` },
    { titleKey: "Navigation.logs", icon: ScrollText, href: `/project/${projectRef}/logs` },
    { titleKey: "Navigation.tasks", icon: ListChecks, href: `/project/${projectRef}/tasks` },
  ] : []);

  function isActive(href: string) {
    return page.url.pathname === href || page.url.pathname.startsWith(`${href}/`);
  }

  function isProjectHome() {
    return page.url.pathname === `/project/${projectRef}` || page.url.pathname === `/project/${projectRef}/`;
  }

  function hasActive(items: Array<{ href: string }>) {
    return items.some((item) => isActive(item.href));
  }
</script>

<aside class={cn("flex h-screen w-64 shrink-0 flex-col border-r bg-card text-foreground", className)}>
  <div class="flex h-14 items-center gap-2.5 border-b px-4">
    <div class="flex h-7 w-7 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">SC</div>
    <span class="text-base font-semibold tracking-tight">SupaCloud</span>
  </div>

  <ProjectSwitcher {projects} {currentProject} />

  <nav class="flex-1 overflow-y-auto px-3 py-3">
    <a
      href={`/project/${projectRef}`}
      class={cn(
        "flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors",
        isProjectHome() ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground"
      )}
    >
      <LayoutDashboard class={cn("h-4 w-4", isProjectHome() && "text-primary")} />
      {$t("Dashboard.title")}
    </a>

    <div class="my-3 h-px bg-border"></div>

    <span class="mb-1.5 block px-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{$t("Sidebar.build")}</span>
    <details open={hasActive(dataItems)} class="group/details">
      <summary class={cn(
        "flex cursor-pointer list-none items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors [&::-webkit-details-marker]:hidden",
        hasActive(dataItems) ? "bg-accent/60 text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground"
      )}>
        <Database class="h-4 w-4 text-primary" />
        <span class="flex-1">{$t("Navigation.database")}</span>
        <ChevronDown class="h-4 w-4 transition-transform group-open/details:rotate-180" />
      </summary>
      <div class="ml-3.5 mt-1 space-y-0.5 border-l pl-2.5">
        {#each dataItems as item (item.href)}
          {let Icon = $derived(item.icon)}
          <a href={item.href} class={cn("flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors", isActive(item.href) ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
            <Icon class="h-3.5 w-3.5" />
            {$t(item.titleKey)}
          </a>
        {/each}
      </div>
    </details>

    <div class="mt-2 space-y-0.5">
      {#each buildItems as item (item.href)}
        {let Icon = $derived(item.icon)}
        <a href={item.href} class={cn("flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors", isActive(item.href) ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
          <Icon class={cn("h-4 w-4", isActive(item.href) && "text-primary")} />
          {$t(item.titleKey)}
        </a>
      {/each}
    </div>

    <span class="mb-1.5 mt-5 block px-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{$t("Sidebar.observe")}</span>
    <div class="space-y-0.5">
      {#each observeItems as item (item.href)}
        {let Icon = $derived(item.icon)}
        <a href={item.href} class={cn("flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors", isActive(item.href) ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
          <Icon class={cn("h-4 w-4", isActive(item.href) && "text-primary")} />
          {$t(item.titleKey)}
        </a>
      {/each}
    </div>

    <span class="mb-1.5 mt-5 block px-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{$t("Sidebar.configure")}</span>
    <a href={`/project/${projectRef}/settings`} class={cn("flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors", isActive(`/project/${projectRef}/settings`) ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
      <Settings class={cn("h-4 w-4", isActive(`/project/${projectRef}/settings`) && "text-primary")} />
      {$t("Navigation.settings")}
    </a>
  </nav>

  <div class="space-y-2 border-t p-3">
    <div class="flex items-center gap-1.5">
      <Button variant="secondary" size="sm" href="/platform" class="min-w-0 flex-1 justify-start" title={$t("Sidebar.platform_admin")}>
        <Shield class="h-4 w-4 shrink-0" />
        <span class="truncate">{$t("Sidebar.platform_admin")}</span>
      </Button>
      <Button variant="ghost" size="icon-sm" type="button" onclick={toggleMode} title={themeToggleLabel} aria-label={themeToggleLabel}>
        <SunMoon class="h-4 w-4" />
      </Button>
      <Button variant="ghost" size="icon-sm" type="button" onclick={toggleLanguage} title={isZhLocale($locale) ? "English" : ($t("Common.chinese") || "中文")} aria-label={isZhLocale($locale) ? "English" : ($t("Common.chinese") || "中文")}>
        <span class="text-xs font-bold">{isZhLocale($locale) ? "EN" : "中"}</span>
      </Button>
    </div>

    <div class="flex items-center gap-2 rounded-md border bg-muted/30 px-2.5 py-2">
      <div class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-[11px] font-bold text-primary-foreground">
        {(username ? username.slice(0, 2) : "SC").toUpperCase()}
      </div>
      <div class="flex min-w-0 flex-1 flex-col">
        <span class="truncate text-xs font-semibold">{username || $t("Sidebar.platform_admin")}</span>
        <span class="truncate text-[10px] leading-tight text-muted-foreground">{$t("ProjectOverview.signed_in_fallback")}</span>
      </div>
    </div>
  </div>
</aside>
