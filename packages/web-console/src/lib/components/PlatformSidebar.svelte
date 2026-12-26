<script lang="ts">
  import { cn } from "$lib/utils";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import {
    Box,
    Database,
    Gauge,
    HardDrive,
    Home,
    LineChart,
    MemoryStick,
    Network,
    Package,
    Settings2,
    ShieldCheck,
    SunMoon,
    Terminal,
  } from "lucide-svelte";
  import { page } from "$app/state";
  import { t, locale } from "svelte-i18n";
  import { mode, toggleMode } from "mode-watcher";

  let {
    className = "",
    username = null,
  }: {
    className?: string;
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

  const infrastructureItems = [
    { titleKey: "Platform.extensions_market", icon: Box, href: "/platform/extensions" },
    { titleKey: "Platform.backups_pitr", icon: Database, href: "/platform/backups" },
    { titleKey: "Platform.connection_pool", icon: Network, href: "/platform/pooling" },
    { titleKey: "Platform.storage_management", icon: HardDrive, href: "/platform/storage" },
  ];

  const runtimeItems = [
    { titleKey: "Platform.monitoring", icon: LineChart, href: "/platform/monitoring" },
    { titleKey: "Platform.engine_tuning", icon: Gauge, href: "/platform/tuning" },
    { titleKey: "Platform.cache_runtime", icon: MemoryStick, href: "/platform/cache" },
  ];

  const operationsItems = [
    { titleKey: "Platform.operations_console", icon: Terminal, href: "/platform/operations" },
    { titleKey: "Platform.offline_packages", icon: Package, href: "/platform/packages" },
    { titleKey: "Platform.diagnostics", icon: ShieldCheck, href: "/platform/diagnostics" },
    { titleKey: "Platform.settings", icon: Settings2, href: "/platform/settings" },
  ];

  function isActive(href: string) {
    return page.url.pathname === href || page.url.pathname.startsWith(`${href}/`);
  }
</script>

<aside class={cn("flex h-screen w-64 shrink-0 flex-col border-r bg-card text-foreground", className)}>
  <div class="flex h-14 flex-col justify-center border-b px-4">
    <span class="text-base font-semibold tracking-tight text-primary">SupaCloud</span>
    <span class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{$t("Platform.title")}</span>
  </div>

  <nav class="flex-1 overflow-y-auto px-3 py-3">
    <span class="mb-1.5 block px-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{$t("Platform.infrastructure")}</span>
    <div class="space-y-0.5">
      {#each infrastructureItems as item (item.href)}
        {let Icon = $derived(item.icon)}
        <a href={item.href} class={cn("flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors", isActive(item.href) ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
          <Icon class="h-4 w-4" />
          {$t(item.titleKey)}
        </a>
      {/each}
    </div>

    <span class="mb-1.5 mt-5 block px-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{$t("Platform.performance_runtime")}</span>
    <div class="space-y-0.5">
      {#each runtimeItems as item (item.href)}
        {let Icon = $derived(item.icon)}
        <a href={item.href} class={cn("flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors", isActive(item.href) ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
          <Icon class="h-4 w-4" />
          {$t(item.titleKey)}
        </a>
      {/each}
    </div>

    <span class="mb-1.5 mt-5 block px-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{$t("Platform.operations")}</span>
    <div class="space-y-0.5">
      {#each operationsItems as item (item.href)}
        {let Icon = $derived(item.icon)}
        <a href={item.href} class={cn("flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors", isActive(item.href) ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
          <Icon class="h-4 w-4" />
          {$t(item.titleKey)}
        </a>
      {/each}
    </div>
  </nav>

  <div class="space-y-2 border-t p-3">
    <div class="flex items-center gap-1.5">
      <Button variant="secondary" size="sm" href="/" class="min-w-0 flex-1 justify-start" title={$t("Sidebar.back_to_projects") || "Back to projects"} aria-label={$t("Sidebar.back_to_projects") || "Back to projects"}>
        <Home size={15} class="shrink-0" />
        <span class="truncate">{$t("Sidebar.back_to_projects") || "Back"}</span>
      </Button>
      <Button variant="ghost" size="icon-sm" type="button" onclick={toggleMode} title={themeToggleLabel} aria-label={themeToggleLabel}>
        <SunMoon size={15} />
      </Button>
      <Button variant="ghost" size="icon-sm" type="button" onclick={toggleLanguage} title={isZhLocale($locale) ? "English" : ($t("Common.chinese") || "中文")} aria-label={isZhLocale($locale) ? "English" : ($t("Common.chinese") || "中文")}>
        <span class="text-xs font-bold">{isZhLocale($locale) ? "EN" : "中"}</span>
      </Button>
    </div>

    <div class="flex w-full items-center gap-2 rounded-md border bg-muted/30 px-2.5 py-2">
      <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-[11px] font-bold text-primary-foreground">
        {(username ? username.slice(0, 2) : "SC").toUpperCase()}
      </span>
      <span class="flex min-w-0 flex-col text-left">
        <span class="truncate text-xs font-semibold">{username || $t("Sidebar.platform_admin")}</span>
        <span class="truncate text-[10px] leading-tight text-muted-foreground">{$t("ProjectOverview.signed_in_fallback")}</span>
      </span>
    </div>
  </div>
</aside>
