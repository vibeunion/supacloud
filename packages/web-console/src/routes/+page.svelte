<script lang="ts">
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { apiClient } from "$lib/api";
  import {
    loadDashboardProjects,
    loadDashboardSystemInfo,
    type DashboardProject,
    type DashboardSystemInfo,
  } from "$lib/dashboard";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge, { type Status as BadgeStatus } from "@svadmin/ui/components/content/StatusBadge.svelte";
  import StatusTabs from "@svadmin/ui/components/content/StatusTabs.svelte";
  import {
    Activity,
    ArrowRight,
    ArrowUpRight,
    Boxes,
    CheckCircle2,
    ChevronDown,
    ChevronUp,
    Clock3,
    Code2,
    Cpu,
    Database,
    FolderKanban,
    Gauge,
    HardDrive,
    LayoutDashboard,
    Loader2,
    PauseCircle,
    Plus,
    RefreshCw,
    ScrollText,
    Search,
    Server,
    Settings,
    ShieldCheck,
    Table as TableIcon,
    Users,
  } from "lucide-svelte";
  import { onDestroy, onMount } from "svelte";
  import { t } from "svelte-i18n";

  const navigation = [
    { titleKey: "Dashboard.nav_overview", href: "/", icon: LayoutDashboard },
    { titleKey: "Dashboard.nav_projects", href: "/projects", icon: FolderKanban },
    { titleKey: "Dashboard.nav_platform", href: "/platform", icon: Server },
    { titleKey: "Dashboard.nav_operations", href: "/platform/operations", icon: Activity },
    { titleKey: "Dashboard.nav_monitoring", href: "/platform/monitoring", icon: Gauge },
    { titleKey: "Platform.backups_pitr", href: "/platform/backups", icon: Database },
    { titleKey: "Platform.settings", href: "/platform/settings", icon: Settings },
  ] as const;

  let projects = $state<DashboardProject[]>([]);
  let systemInfo = $state<DashboardSystemInfo | null>(null);
  let searchQuery = $state("");
  let statusFilter = $state<"all" | "active" | "paused" | "other">("all");
  let hostDetailsExpanded = $state(false);
  let searchInput = $state<HTMLElement | null>(null);
  let projectsState = $state<"loading" | "ready" | "error">("loading");
  let systemState = $state<"loading" | "ready" | "error">("loading");
  let refreshController: AbortController | null = null;

  let activeCount = $derived(projects.filter((project) => projectStatusKind(project.status) === "active").length);
  let pausedCount = $derived(projects.filter((project) => projectStatusKind(project.status) === "paused").length);
  let otherCount = $derived(projects.length - activeCount - pausedCount);
  let activePercent = $derived(projects.length ? Math.round((activeCount / projects.length) * 100) : 0);
  let connectionLabel = $derived(
    projectsState === "loading"
      ? $t("Dashboard.management_api_connecting")
      : projectsState === "error"
        ? $t("Dashboard.management_api_unavailable")
        : $t("Dashboard.management_api_connected"),
  );
  let errorBannerMessage = $derived(
    projectsState === "error"
      ? systemState === "error"
        ? $t("Dashboard.management_api_unavailable")
        : $t("Dashboard.management_api_partially_available")
      : $t("Dashboard.system_data_temporarily_unavailable"),
  );
  let statusTabItems = $derived([
    { key: "all", label: $t("ProjectOverview.root_all"), count: projects.length },
    { key: "active", label: $t("Dashboard.running"), count: activeCount, tone: "success" as const },
    { key: "paused", label: $t("Dashboard.paused"), count: pausedCount, tone: "warning" as const },
    ...(otherCount > 0 ? [{ key: "other", label: $t("Dashboard.other"), count: otherCount }] : []),
  ]);
  let filteredProjects = $derived(
    projects.filter((project) => {
      if (statusFilter !== "all" && projectStatusKind(project.status) !== statusFilter) return false;
      const term = searchQuery.trim().toLowerCase();
      return !term || [project.name, project.ref, project.region, project.status].join(" ").toLowerCase().includes(term);
    }),
  );

  async function loadDashboard(): Promise<void> {
    refreshController?.abort();
    const controller = new AbortController();
    refreshController = controller;
    projects = [];
    systemInfo = null;
    projectsState = "loading";
    systemState = "loading";
    await Promise.allSettled([
      loadDashboardProjects(apiClient, controller.signal)
        .then((value) => {
          if (refreshController !== controller) return;
          projects = value;
          projectsState = "ready";
        })
        .catch(() => { if (refreshController === controller) projectsState = "error"; }),
      loadDashboardSystemInfo(apiClient, controller.signal)
        .then((value) => {
          if (refreshController !== controller) return;
          systemInfo = value;
          systemState = "ready";
        })
        .catch(() => { if (refreshController === controller) systemState = "error"; }),
    ]);
  }

  function handleGlobalKeydown(event: KeyboardEvent): void {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      searchInput?.focus();
      if (searchInput instanceof HTMLInputElement) searchInput.select();
      return;
    }
    if (event.key === "Escape" && document.activeElement === searchInput) {
      if (searchQuery) {
        searchQuery = "";
      } else {
        searchInput?.blur();
      }
    }
  }

  function projectStatusKind(status: string): "active" | "paused" | "other" {
    const normalizedStatus = status.toLowerCase();
    if (["active_healthy", "active", "healthy", "running"].includes(normalizedStatus)) return "active";
    if (["inactive", "paused", "suspended", "stopped"].includes(normalizedStatus)) return "paused";
    return "other";
  }

  function projectBadgeStatus(status: string): BadgeStatus {
    const kind = projectStatusKind(status);
    if (kind === "active") return "success";
    if (kind === "paused") return "warning";
    return "neutral";
  }

  function projectStatusLabel(status: string): string {
    const kind = projectStatusKind(status);
    if (kind === "active") return $t("Dashboard.status_enabled");
    if (kind === "paused") return $t("Dashboard.status_inactive");
    return $t("Dashboard.status_creating");
  }

  onMount(() => {
    void loadDashboard();
  });

  onDestroy(() => {
    refreshController?.abort();
  });
</script>

<svelte:window onkeydown={handleGlobalKeydown} />

<svelte:head>
  <title>SupaCloud · {$t("Dashboard.platform_overview")}</title>
  <meta name="description" content={$t("Dashboard.platform_overview_description")} />
</svelte:head>

<div class="flex min-h-screen flex-col bg-background text-foreground md:flex-row">
  <aside
    class="flex shrink-0 flex-col border-b bg-card px-3 py-3 md:sticky md:top-0 md:h-screen md:w-60 md:border-b-0 md:border-r md:py-4"
    aria-label={$t("Dashboard.main_navigation")}
  >
    <div class="flex items-center gap-2.5 px-2 pb-3 md:pb-5">
      <span class="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary" aria-hidden="true">
        <Database size={18} />
      </span>
      <span class="flex min-w-0 flex-col">
        <strong class="text-base font-semibold tracking-tight">SupaCloud</strong>
        <small class="hidden text-[11px] text-muted-foreground md:inline">{$t("Dashboard.console_subtitle")}</small>
      </span>
    </div>

    <nav class="flex gap-1 overflow-x-auto md:flex-col" aria-label={$t("Dashboard.console_navigation")}>
      {#each navigation as entry (entry.href)}
        <a
          href={resolve(entry.href)}
          aria-current={entry.href === "/" ? "page" : undefined}
          class="flex shrink-0 items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors {entry.href === '/' ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}"
        >
          <entry.icon size={16} />
          <span>{$t(entry.titleKey)}</span>
        </a>
      {/each}
    </nav>

    <div class="hidden flex-1 md:block"></div>

    <div class="hidden items-center gap-2.5 rounded-md border bg-muted/30 p-2.5 md:flex">
      <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">SC</span>
      <span class="flex min-w-0 flex-1 flex-col">
        <strong class="truncate text-xs font-semibold">{$t("Dashboard.local_workspace")}</strong>
        <small class="truncate text-[11px] text-muted-foreground">{$t("Dashboard.console_subtitle")}</small>
      </span>
      {#if systemState === "ready"}
        <CheckCircle2 size={14} class="shrink-0 text-primary" aria-label={$t("Dashboard.instance_online")} />
      {/if}
    </div>
  </aside>

  <main class="min-w-0 flex-1 bg-muted/20">
    <header class="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-3 border-b bg-background/95 px-4 py-3 backdrop-blur sm:px-6">
      <div class="flex items-center gap-2.5">
        <span class="flex h-8 w-8 items-center justify-center rounded-md border bg-primary/10 text-primary">
          <Boxes size={16} />
        </span>
        <span class="flex flex-col">
          <strong class="text-sm font-semibold">{$t("Dashboard.console_name")}</strong>
          <small class="text-xs text-muted-foreground">{$t("Dashboard.platform_overview")}</small>
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <div class="relative flex items-center">
          <Search size={14} class="pointer-events-none absolute left-2.5 text-muted-foreground" aria-hidden="true" />
          <Input
            bind:ref={searchInput}
            bind:value={searchQuery}
            placeholder={$t("Dashboard.search_projects")}
            aria-label={$t("Dashboard.search_projects")}
            class="h-8 w-48 pl-8 pr-12 text-xs sm:w-60"
          />
          <kbd class="pointer-events-none absolute right-2 hidden rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline">⌘K</kbd>
        </div>
        <Button
          variant="outline"
          size="icon-sm"
          type="button"
          title={$t("Common.refresh")}
          aria-label={$t("Dashboard.refresh_platform_data")}
          onclick={() => void loadDashboard()}
        >
          <RefreshCw size={14} class={projectsState === "loading" || systemState === "loading" ? "animate-spin" : ""} />
        </Button>
        <Button variant="outline" size="sm" type="button" onclick={() => goto(resolve("/projects"))}>
          {$t("ProjectOverview.root_view_all_projects")}
        </Button>
        <Button size="sm" type="button" onclick={() => goto(resolve("/projects/create"))}>
          <Plus size={14} />
          {$t("Dashboard.create_project")}
        </Button>
      </div>
    </header>

    <div class="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
      <section aria-labelledby="overview-title" class="space-y-1">
        <p class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <span class="h-2 w-2 rounded-full {projectsState === 'error' ? 'bg-destructive' : 'bg-primary'}"></span>
          {connectionLabel}
        </p>
        <h1 id="overview-title" class="text-2xl font-semibold tracking-tight">{$t("Dashboard.platform_overview")}</h1>
        <p class="text-sm text-muted-foreground">{$t("Dashboard.platform_overview_description")}</p>
      </section>

      {#if projectsState === "loading" || systemState === "loading"}
        <div class="flex items-center justify-center gap-2 rounded-lg border bg-card py-10 text-sm text-muted-foreground" role="status">
          <Loader2 size={18} class="animate-spin text-primary" />
          <span>{$t("Dashboard.connecting_supacloud")}</span>
        </div>
      {/if}

      {#if projectsState === "error" || systemState === "error"}
        <FeedbackNotice tone="danger" priority="blocking" message={errorBannerMessage}>
          {#snippet action()}
            <Button variant="outline" size="sm" type="button" onclick={() => void loadDashboard()}>
              {$t("Common.retry")}
            </Button>
          {/snippet}
        </FeedbackNotice>
      {/if}

      <section class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" aria-label={$t("Dashboard.platform_metrics")}>
        <article class="rounded-lg border bg-card p-4">
          <div class="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>{$t("Dashboard.project_total")}</span>
            <FolderKanban size={16} />
          </div>
          <strong data-metric="projects" class="mt-2 block text-2xl font-semibold tabular-nums">
            {projectsState === "ready" ? projects.length : "—"}
          </strong>
          <p class="mt-1 text-xs text-muted-foreground">{$t("Dashboard.project_total_description")}</p>
        </article>
        <article class="rounded-lg border bg-card p-4">
          <div class="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>{$t("Dashboard.running")}</span>
            <CheckCircle2 size={16} class="text-primary" />
          </div>
          <strong class="mt-2 block text-2xl font-semibold tabular-nums">{activeCount}</strong>
          <p class="mt-1 text-xs text-muted-foreground">{activePercent}% {$t("Dashboard.projects_healthy")}</p>
        </article>
        <article class="rounded-lg border bg-card p-4">
          <div class="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>{$t("Dashboard.paused")}</span>
            <PauseCircle size={16} class="text-muted-foreground" />
          </div>
          <strong class="mt-2 block text-2xl font-semibold tabular-nums">{pausedCount}</strong>
          <p class="mt-1 text-xs text-muted-foreground">
            {otherCount > 0 ? `${otherCount} ${$t("Dashboard.projects_in_other_states")}` : $t("Dashboard.no_abnormal_status")}
          </p>
        </article>
        <article class="rounded-lg border bg-card p-4">
          <div class="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>{$t("Dashboard.cpu_usage")}</span>
            <Cpu size={16} class="text-muted-foreground" />
          </div>
          <strong data-metric="cpu" class="mt-2 block text-2xl font-semibold tabular-nums">
            {systemState === "ready" ? systemInfo?.cpu ?? "—" : "—"}
          </strong>
          <p class="mt-1 text-xs text-muted-foreground">{$t("Dashboard.cpu_usage_description")}</p>
        </article>
      </section>

      <section class="grid gap-4 lg:grid-cols-[1.5fr_1fr]">
        <DataPanel title={$t("Dashboard.project_runtime_status")} description={$t("Dashboard.workspace_health")}>
          {#snippet actions()}
            <Button variant="outline" size="sm" href={resolve("/projects")}>
              {$t("Dashboard.view_all")}
              <ArrowUpRight size={13} />
            </Button>
          {/snippet}

          <div class="flex flex-col gap-5 sm:flex-row sm:items-center">
            <div class="health-score flex flex-col border-b pb-4 sm:w-32 sm:border-b-0 sm:border-r sm:pb-0 sm:pr-4">
              <strong class="text-3xl font-semibold tracking-tight tabular-nums">{projects.length ? `${activePercent}%` : "—"}</strong>
              <span class="mt-1 text-xs text-muted-foreground">{$t("Dashboard.projects_healthy")}</span>
            </div>
            <div class="flex-1 space-y-3">
              {#if projects.length > 0}
                <div class="health-track flex h-2.5 overflow-hidden rounded-full bg-muted" aria-label={`${activePercent}% ${$t("Dashboard.projects_healthy")}`}>
                  <span class="block h-full bg-primary" style:width={`${activePercent}%`}></span>
                  <span class="block h-full bg-amber-500" style:width={`${Math.round((pausedCount / projects.length) * 100)}%`}></span>
                </div>
              {/if}
              <div class="flex flex-wrap gap-4 text-xs text-muted-foreground">
                <span class="inline-flex items-center gap-1.5"><i class="h-2 w-2 rounded-full bg-primary"></i>{$t("Dashboard.running")} <b class="text-foreground">{activeCount}</b></span>
                <span class="inline-flex items-center gap-1.5"><i class="h-2 w-2 rounded-full bg-amber-500"></i>{$t("Dashboard.paused")} <b class="text-foreground">{pausedCount}</b></span>
                <span class="inline-flex items-center gap-1.5"><i class="h-2 w-2 rounded-full bg-muted-foreground/50"></i>{$t("Dashboard.other")} <b class="text-foreground">{otherCount}</b></span>
              </div>
            </div>
          </div>

          <div class="mt-5 flex items-center gap-2 rounded-md border-l-2 border-primary bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <ShieldCheck size={14} class="text-primary" />
            <span>{$t("Dashboard.management_api_reading")}</span>
          </div>
        </DataPanel>

        <DataPanel title={$t("Dashboard.system_runtime")} description={$t("Dashboard.infrastructure")}>
          {#snippet actions()}
            <Button
              variant="outline"
              size="sm"
              type="button"
              aria-expanded={hostDetailsExpanded || systemState === "error"}
              onclick={() => (hostDetailsExpanded = !hostDetailsExpanded)}
            >
              <span>{hostDetailsExpanded ? $t("ProjectOverview.root_host_details_hide") : $t("ProjectOverview.root_host_details_show")}</span>
              {#if hostDetailsExpanded || systemState === "error"}<ChevronUp size={13} />{:else}<ChevronDown size={13} />{/if}
            </Button>
          {/snippet}

          <div class="flex flex-wrap gap-4 rounded-md border bg-muted/30 px-3 py-2 font-mono text-xs">
            <span class="inline-flex items-center gap-1.5"><Server size={13} /> {systemInfo?.version ?? "—"}</span>
            <span class="inline-flex items-center gap-1.5"><Clock3 size={13} /> {systemInfo?.uptime ?? "—"}</span>
          </div>

          {#if hostDetailsExpanded || systemState === "error"}
            <dl class="mt-3 divide-y text-xs">
              <div class="flex items-center justify-between py-2"><dt class="flex items-center gap-1.5 text-muted-foreground"><Clock3 size={13} />{$t("Dashboard.uptime")}</dt><dd class="font-semibold tabular-nums">{systemInfo?.uptime ?? "—"}</dd></div>
              <div class="flex items-center justify-between py-2"><dt class="flex items-center gap-1.5 text-muted-foreground"><Cpu size={13} />CPU</dt><dd class="font-semibold tabular-nums">{systemInfo?.cpu ?? "—"}</dd></div>
              <div class="flex items-center justify-between py-2"><dt class="flex items-center gap-1.5 text-muted-foreground"><HardDrive size={13} />{$t("Dashboard.memory")}</dt><dd class="font-semibold tabular-nums">{systemInfo?.memory ?? "—"}</dd></div>
              <div class="flex items-center justify-between py-2"><dt class="flex items-center gap-1.5 text-muted-foreground"><Server size={13} />{$t("Dashboard.version")}</dt><dd class="font-semibold tabular-nums">{systemInfo?.version ?? "—"}</dd></div>
            </dl>
          {/if}

          <a class="mt-4 inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline" href={resolve("/platform/monitoring")}>
            {$t("Dashboard.open_monitoring")}
            <ArrowRight size={13} />
          </a>
        </DataPanel>
      </section>

      <DataPanel title={$t("Dashboard.recent_projects")} description={$t("Dashboard.nav_projects")} padding="none">
        {#snippet actions()}
          <div class="flex flex-wrap items-center gap-2.5">
            <StatusTabs
              items={statusTabItems}
              value={statusFilter}
              onchange={(next) => { statusFilter = next as typeof statusFilter; }}
            />
            <span class="text-xs text-muted-foreground">{filteredProjects.length} {$t("Dashboard.projects")}</span>
          </div>
        {/snippet}

        {#if projectsState === "ready" && filteredProjects.length === 0}
          <div class="empty-state flex flex-col items-center px-6 py-12 text-center">
            <FolderKanban size={28} class="mb-2.5 text-muted-foreground" />
            <strong class="text-sm font-semibold">{projects.length === 0 ? $t("Dashboard.no_projects") : $t("Dashboard.no_matching_projects")}</strong>
            <p class="mb-4 mt-1 text-xs text-muted-foreground">{projects.length === 0 ? $t("Dashboard.no_projects_description") : $t("Dashboard.no_matching_projects_description")}</p>
            {#if projects.length === 0}
              <Button size="sm" type="button" onclick={() => goto(resolve("/projects/create"))}>
                <Plus size={14} />
                {$t("Dashboard.create_first_project")}
              </Button>
            {:else}
              <Button variant="outline" size="sm" type="button" onclick={() => { searchQuery = ""; statusFilter = "all"; }}>
                {$t("Dashboard.clear_search")}
              </Button>
            {/if}
          </div>
        {:else if filteredProjects.length > 0}
          <Table.Root>
            <Table.Header>
              <Table.Row>
                <Table.Head>{$t("Dashboard.project")}</Table.Head>
                <Table.Head>{$t("Dashboard.region")}</Table.Head>
                <Table.Head>{$t("ProjectOverview.root_quick_jump")}</Table.Head>
                <Table.Head>{$t("Dashboard.status")}</Table.Head>
                <Table.Head>{$t("Dashboard.created_at")}</Table.Head>
                <Table.Head class="w-12 text-right"><span class="sr-only">{$t("Dashboard.open_project")}</span></Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {#each filteredProjects.slice(0, 6) as project (project.ref)}
                <Table.Row data-project-ref={project.ref}>
                  <Table.Cell>
                    <a class="flex items-center gap-2.5" href={resolve("/project/[ref]", { ref: project.ref })}>
                      <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border bg-primary/10 text-xs font-bold text-primary">
                        {project.name.charAt(0).toUpperCase()}
                      </span>
                      <span class="flex min-w-0 flex-col">
                        <strong class="truncate text-sm font-medium">{project.name}</strong>
                        <small class="truncate font-mono text-[11px] text-muted-foreground">{project.ref}</small>
                      </span>
                    </a>
                  </Table.Cell>
                  <Table.Cell class="text-xs text-muted-foreground">{project.region || $t("Dashboard.local_region")}</Table.Cell>
                  <Table.Cell>
                    <div class="flex flex-wrap gap-1.5">
                      <Button variant="outline" size="sm" class="h-7 px-2 text-xs" href={resolve("/project/[ref]/sql", { ref: project.ref })}><Code2 size={12} />{$t("ProjectOverview.root_quick_sql")}</Button>
                      <Button variant="outline" size="sm" class="h-7 px-2 text-xs" href={resolve("/project/[ref]/tables", { ref: project.ref })}><TableIcon size={12} />{$t("ProjectOverview.root_quick_tables")}</Button>
                      <Button variant="outline" size="sm" class="h-7 px-2 text-xs" href={resolve("/project/[ref]/auth", { ref: project.ref })}><Users size={12} />{$t("ProjectOverview.root_quick_auth")}</Button>
                      <Button variant="outline" size="sm" class="h-7 px-2 text-xs" href={resolve("/project/[ref]/logs", { ref: project.ref })}><ScrollText size={12} />{$t("ProjectOverview.root_quick_logs")}</Button>
                    </div>
                  </Table.Cell>
                  <Table.Cell>
                    <span title={project.status}>
                      <StatusBadge status={projectBadgeStatus(project.status)} label={projectStatusLabel(project.status)} />
                    </span>
                  </Table.Cell>
                  <Table.Cell title={project.created_at} class="font-mono text-xs text-muted-foreground">{project.created_at}</Table.Cell>
                  <Table.Cell class="text-right">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      title={`${$t("Dashboard.open_project")} ${project.name}`}
                      aria-label={`${$t("Dashboard.open_project")} ${project.name}`}
                      href={resolve("/project/[ref]", { ref: project.ref })}
                    >
                      <ArrowUpRight size={15} />
                    </Button>
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        {/if}
      </DataPanel>
    </div>
  </main>
</div>
