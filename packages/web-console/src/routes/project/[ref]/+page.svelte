<script lang="ts">
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import {
    loadProjectOverview,
    validOverviewProject,
    type ProjectOverview,
  } from "$lib/project-overview";
  import {
    loadServiceControlState,
    type ControlledService,
    type ServiceControlState,
    type ServiceId,
  } from "$lib/project-services";
  import DashboardPage from "@svadmin/ui/components/content/DashboardPage.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import StatusTabs, { type StatusTabItem } from "@svadmin/ui/components/content/StatusTabs.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import {
    Activity,
    ArrowUpRight,
    ChevronDown,
    ChevronUp,
    Code2,
    Database,
    HardDrive,
    KeyRound,
    ListChecks,
    Loader2,
    RefreshCw,
    ScrollText,
    Server,
    Table,
    Terminal,
    Users,
    Zap,
  } from "lucide-svelte";
  import { t } from "svelte-i18n";

  type RolePerspective = "all" | "developer" | "operator";

  const projectRef = $derived(page.params.ref);

  let overview = $state<ProjectOverview | null>(null);
  let services = $state<ServiceControlState | null>(null);
  let error = $state(false);
  let loading = $state(false);
  let revision = $state(0);
  let perspective = $state<RolePerspective>("all");
  let servicesExpanded = $state(false);
  let queriesExpanded = $state(false);
  let usersExpanded = $state(false);
  let quickstartOverride = $state<boolean | null>(null);
  let controller: AbortController | null = null;
  const starterSql = `CREATE TABLE IF NOT EXISTS public.items (\n  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),\n  user_id uuid NOT NULL DEFAULT auth.uid(),\n  title text NOT NULL,\n  created_at timestamptz NOT NULL DEFAULT now()\n);\nALTER TABLE public.items ENABLE ROW LEVEL SECURITY;`;
  const quickstartExpanded = $derived(quickstartOverride ?? (overview?.database?.table_count === 0));

  $effect(() => {
    const ref = projectRef;
    void revision;
    controller?.abort();
    const next = new AbortController();
    controller = next;
    overview = null;
    services = null;
    error = false;
    loading = false;
    if (!ref || !validOverviewProject(ref)) return () => next.abort();
    loading = true;
    void Promise.all([
      loadProjectOverview(ref, apiClient, next.signal),
      loadServiceControlState(ref, apiClient, next.signal).catch(() => null),
    ])
      .then(([summary, control]) => {
        if (next.signal.aborted) return;
        overview = summary;
        services = control;
      })
      .catch(() => {
        if (!next.signal.aborted) error = true;
      })
      .finally(() => {
        if (!next.signal.aborted) loading = false;
      });
    return () => next.abort();
  });

  const database = $derived(overview?.database ?? null);
  const tasks = $derived(overview?.tasks ?? null);
  const storage = $derived(overview?.storage ?? null);
  const functions = $derived(overview?.functions ?? null);
  const auth = $derived(overview?.auth ?? null);
  const activeQueries = $derived(overview?.active_queries ?? []);
  const recentUsers = $derived(auth?.recent_users ?? []);

  const unavailable = $derived(
    overview !== null
      && (database === null
        || tasks === null
        || storage === null
        || (auth?.source === "local" && auth.total_users === null)),
  );

  const serviceList = $derived(services?.services ?? []);
  const degradedServices = $derived(serviceList.filter((service) => !service.healthy));
  const healthyServiceCount = $derived(serviceList.length - degradedServices.length);
  const showServiceDetails = $derived(
    perspective === "operator" || degradedServices.length > 0 || servicesExpanded,
  );
  const hasTaskIssues = $derived(
    tasks !== null && (tasks.deadLettered > 0 || tasks.failedLast24h > 0 || tasks.retryScheduled > 0),
  );

  const perspectiveTabs = $derived<StatusTabItem[]>([
    { key: "all", label: $t("ProjectOverview.perspective_all") },
    { key: "developer", label: $t("ProjectOverview.perspective_developer") },
    {
      key: "operator",
      label: $t("ProjectOverview.perspective_operator"),
      ...(degradedServices.length > 0 || hasTaskIssues
        ? {
            count: degradedServices.length + (tasks?.deadLettered ?? 0),
            tone: degradedServices.length > 0 ? ("destructive" as const) : ("warning" as const),
          }
        : {}),
    },
  ]);

  const dbDetail = $derived(
    database
      ? `${database.table_count} ${$t("ProjectOverview.tables_label")} · ${database.index_count} ${$t("ProjectOverview.indexes_label")}`
      : undefined,
  );
  const dbTrend = $derived(
    database?.cache_hit_ratio !== null && database?.cache_hit_ratio !== undefined
      ? `${$t("ProjectOverview.cache_hit_prefix")} ${database.cache_hit_ratio.toFixed(1)}%`
      : undefined,
  );
  const connectionDetail = $derived(
    database
      ? `${$t("ProjectOverview.max_connections_prefix")} ${database.connections} / ${database.max_connections}`
      : undefined,
  );
  const connectionRatio = $derived(
    database ? Math.round((database.connections / database.max_connections) * 100) : 0,
  );
  const taskDetail = $derived.by(() => {
    if (!tasks) return undefined;
    if (!hasTaskIssues) return $t("ProjectOverview.tasks_healthy");
    return `${$t("ProjectOverview.tasks_dead_letter")} ${tasks.deadLettered} · ${$t("ProjectOverview.tasks_failed_24h")} ${tasks.failedLast24h}`;
  });

  type WorkflowCard = {
    id: string;
    href: string;
    title: string;
    description: string;
    icon: typeof Code2;
    roles: RolePerspective[];
  };

  const workflows = $derived.by((): WorkflowCard[] => {
    if (!projectRef) return [];
    const allCards: WorkflowCard[] = [
      {
        id: "sql",
        href: resolve("/project/[ref]/sql", { ref: projectRef }),
        title: $t("ProjectOverview.action_sql"),
        description: $t("ProjectOverview.action_sql_desc"),
        icon: Code2,
        roles: ["all", "developer"],
      },
      {
        id: "tables",
        href: resolve("/project/[ref]/tables", { ref: projectRef }),
        title: $t("ProjectOverview.action_tables"),
        description: $t("ProjectOverview.action_tables_desc"),
        icon: Table,
        roles: ["all", "developer"],
      },
      {
        id: "auth",
        href: resolve("/project/[ref]/auth", { ref: projectRef }),
        title: $t("ProjectOverview.action_auth"),
        description: $t("ProjectOverview.action_auth_desc"),
        icon: Users,
        roles: ["all", "developer"],
      },
      {
        id: "functions",
        href: resolve("/project/[ref]/functions", { ref: projectRef }),
        title: $t("ProjectOverview.action_functions"),
        description: $t("ProjectOverview.action_functions_desc"),
        icon: Zap,
        roles: ["all", "developer"],
      },
      {
        id: "storage",
        href: resolve("/project/[ref]/storage", { ref: projectRef }),
        title: $t("ProjectOverview.action_storage"),
        description: $t("ProjectOverview.action_storage_desc"),
        icon: HardDrive,
        roles: ["developer"],
      },
      {
        id: "api",
        href: resolve("/project/[ref]/api", { ref: projectRef }),
        title: $t("ProjectOverview.action_api"),
        description: $t("ProjectOverview.action_api_desc"),
        icon: KeyRound,
        roles: ["all", "developer"],
      },
      {
        id: "logs",
        href: resolve("/project/[ref]/logs", { ref: projectRef }),
        title: $t("ProjectOverview.action_logs"),
        description: $t("ProjectOverview.action_logs_desc"),
        icon: ScrollText,
        roles: ["all", "operator"],
      },
      {
        id: "services",
        href: resolve("/project/[ref]/settings/services", { ref: projectRef }),
        title: $t("ProjectOverview.action_services"),
        description: $t("ProjectOverview.action_services_desc"),
        icon: Server,
        roles: ["operator"],
      },
    ];
    if (perspective === "all") {
      return allCards.filter((card) => card.roles.includes("all"));
    }
    return allCards.filter((card) => card.roles.includes(perspective));
  });

  function serviceName(id: ServiceId): string {
    return $t(`ProjectOverview.service_name_${id}`);
  }

  function serviceStatusLabel(service: ControlledService): string {
    if (service.status === "ACTIVE_HEALTHY") return $t("ProjectOverview.service_status_healthy");
    if (service.status === "INACTIVE") return $t("ProjectOverview.service_status_inactive");
    if (service.status === "COMING_UP") return $t("ProjectOverview.service_status_starting");
    return $t("ProjectOverview.service_status_unhealthy");
  }

  function serviceStatusTone(
    service: ControlledService,
  ): "success" | "warning" | "danger" | "neutral" {
    if (service.status === "ACTIVE_HEALTHY") return "success";
    if (service.status === "UNHEALTHY") return "danger";
    if (service.status === "COMING_UP") return "warning";
    return "neutral";
  }

  function serviceRuntimeLabel(mode: ControlledService["runtimeMode"]): string | null {
    if (!mode) return null;
    return $t(`ProjectOverview.runtime_mode_${mode}`);
  }

  function refresh() {
    revision += 1;
  }

  function handlePerspectiveChange(nextPerspective: string) {
    if (nextPerspective === "all" || nextPerspective === "developer" || nextPerspective === "operator") {
      perspective = nextPerspective;
    }
  }
</script>

<DashboardPage
  title={$t("ProjectOverview.title")}
  description={$t("ProjectOverview.description")}
  pageId="project-overview"
>
  {#snippet actions()}
    <div class="flex items-center gap-2">
      <Button
        variant="outline"
        size="sm"
        aria-label={$t("Common.refresh")}
        onclick={refresh}
        disabled={loading}
      >
        {#if loading}<Loader2 class="size-3.5 animate-spin" />{:else}<RefreshCw class="size-3.5" />{/if}
        {$t("Common.refresh")}
      </Button>
    </div>
  {/snippet}

  {#snippet metrics()}
    {#if overview && !error}
      <a
        data-metric="database"
        href={projectRef ? resolve("/project/[ref]/database", { ref: projectRef }) : undefined}
        class="block h-full rounded-lg transition-shadow hover:ring-1 hover:ring-brand/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <MetricBlock
          class="h-full"
          label={$t("ProjectOverview.metric_database")}
          value={database?.size ?? "-"}
          detail={dbDetail}
          trend={dbTrend}
          trendTone={database?.cache_hit_ratio !== null && database?.cache_hit_ratio !== undefined && database.cache_hit_ratio < 90 ? "warning" : "positive"}
        >
          {#snippet icon()}<Database class="size-4" />{/snippet}
        </MetricBlock>
      </a>

      <a
        data-metric="connections"
        href={projectRef ? resolve("/project/[ref]/reports/query-performance", { ref: projectRef }) : undefined}
        class="block h-full rounded-lg transition-shadow hover:ring-1 hover:ring-brand/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <MetricBlock
          class="h-full"
          label={$t("ProjectOverview.metric_connections")}
          value={database?.connections ?? "-"}
          detail={connectionDetail}
          trend={database ? `${connectionRatio}%` : undefined}
          trendTone={connectionRatio >= 85 ? "warning" : "neutral"}
        >
          {#snippet icon()}<Activity class="size-4" />{/snippet}
        </MetricBlock>
      </a>

      {#if auth?.source === "local"}
        <a
          data-metric="users"
          href={projectRef ? resolve("/project/[ref]/auth", { ref: projectRef }) : undefined}
          class="block h-full rounded-lg transition-shadow hover:ring-1 hover:ring-brand/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MetricBlock
            class="h-full"
            label={$t("ProjectOverview.metric_users")}
            value={auth.total_users ?? "-"}
            detail={$t("ProjectOverview.auth_mode_local")}
          >
            {#snippet icon()}<Users class="size-4" />{/snippet}
          </MetricBlock>
        </a>
      {:else if auth?.source === "supauth"}
        <div class="flex h-full flex-col justify-between rounded-lg border border-border bg-card p-4 shadow-sm">
          <div class="flex items-center justify-between text-sm text-muted-foreground">
            <span>{$t("ProjectOverview.auth_title")}</span>
            <Users class="size-4" />
          </div>
          <a
            href={resolve("/project/[ref]/auth", { ref: auth.managed_by_ref ?? "" })}
            class="mt-2 inline-flex items-center gap-1 text-sm font-semibold text-brand hover:underline"
          >
            {$t("ProjectOverview.auth_managed_supauth")}
            <ArrowUpRight class="size-3.5" />
          </a>
        </div>
      {:else}
        <div class="flex h-full flex-col justify-between rounded-lg border border-border bg-card p-4 shadow-sm">
          <div class="flex items-center justify-between text-sm text-muted-foreground">
            <span>{$t("ProjectOverview.auth_title")}</span>
            <Users class="size-4" />
          </div>
          <span class="mt-2 block text-sm font-semibold text-foreground">{$t("ProjectOverview.auth_external")}</span>
          <span class="mt-1 text-xs text-muted-foreground">{$t("ProjectOverview.auth_external_desc")}</span>
        </div>
      {/if}

      <a
        data-metric="tasks"
        href={projectRef ? resolve("/project/[ref]/tasks", { ref: projectRef }) : undefined}
        class="block h-full rounded-lg transition-shadow hover:ring-1 hover:ring-brand/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <MetricBlock
          class="h-full"
          label={$t("ProjectOverview.metric_tasks")}
          value={tasks?.running ?? "-"}
          detail={taskDetail}
          trend={hasTaskIssues ? $t("ProjectOverview.tasks_attention") : undefined}
          trendTone={tasks && tasks.deadLettered > 0 ? "negative" : hasTaskIssues ? "warning" : "positive"}
        >
          {#snippet icon()}<ListChecks class="size-4" />{/snippet}
        </MetricBlock>
      </a>

      <a
        data-metric="storage"
        href={projectRef ? resolve("/project/[ref]/storage", { ref: projectRef }) : undefined}
        class="block h-full rounded-lg transition-shadow hover:ring-1 hover:ring-brand/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <MetricBlock
          class="h-full"
          label={$t("ProjectOverview.metric_storage")}
          value={storage?.size ?? "-"}
          detail={$t("ProjectOverview.storage_desc")}
        >
          {#snippet icon()}<HardDrive class="size-4" />{/snippet}
        </MetricBlock>
      </a>

      <a
        data-metric="functions"
        href={projectRef ? resolve("/project/[ref]/functions", { ref: projectRef }) : undefined}
        class="block h-full rounded-lg transition-shadow hover:ring-1 hover:ring-brand/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <MetricBlock
          class="h-full"
          label={$t("ProjectOverview.metric_functions")}
          value={functions?.count ?? "-"}
          detail={$t("ProjectOverview.functions_desc")}
        >
          {#snippet icon()}<Zap class="size-4" />{/snippet}
        </MetricBlock>
      </a>
    {/if}
  {/snippet}

  {#if error}
    <DataState
      state="error"
      title={$t("ProjectOverview.error_title")}
      description={$t("ProjectOverview.error_description")}
      retry={refresh}
      retryLabel={$t("Common.retry")}
    />
  {:else if loading && !overview}
    <DataState state="loading" loadingLabel={$t("ProjectOverview.loading")} />
  {:else if overview}
    <div class="space-y-4 pb-16">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <span class="text-xs font-medium text-muted-foreground">{$t("ProjectOverview.perspective_label")}</span>
        <StatusTabs
          items={perspectiveTabs}
          value={perspective}
          variant="segmented"
          onchange={handlePerspectiveChange}
        />
      </div>

      {#if degradedServices.length > 0}
        <FeedbackNotice
          tone="danger"
          priority="blocking"
          message={`${$t("ProjectOverview.degraded_banner_prefix")} ${degradedServices.map((s) => serviceName(s.id)).join(", ")}`}
        >
          {#snippet action()}
            {#if projectRef}
              <Button
                href={resolve("/project/[ref]/settings/services", { ref: projectRef })}
                variant="outline"
                size="sm"
              >
                {$t("ProjectOverview.degraded_banner_action")}
              </Button>
            {/if}
          {/snippet}
        </FeedbackNotice>
      {/if}

      {#if unavailable}
        <FeedbackNotice
          tone="info"
          priority="contextual"
          message={$t("ProjectOverview.partial_unavailable")}
        />
      {/if}

      <DataPanel
        title={$t("ProjectOverview.workflows_title")}
        description={perspective === "developer"
          ? $t("ProjectOverview.workflows_desc_developer")
          : perspective === "operator"
            ? $t("ProjectOverview.workflows_desc_operator")
            : $t("ProjectOverview.workflows_desc_all")}
      >
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {#each workflows as item (item.id)}
            {@const Icon = item.icon}
            <a
              href={item.href}
              class="group flex items-start justify-between gap-3 rounded-lg border border-border bg-background p-3.5 transition-colors hover:border-brand/40 hover:bg-muted/30"
            >
              <div class="flex min-w-0 items-start gap-3">
                <span class="flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-muted/50 text-brand">
                  <Icon class="size-4" />
                </span>
                <div class="min-w-0">
                  <div class="text-sm font-semibold text-foreground">{item.title}</div>
                  <p class="mt-0.5 text-xs text-muted-foreground">{item.description}</p>
                </div>
              </div>
              <ArrowUpRight class="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-brand" />
            </a>
          {/each}
        </div>
      </DataPanel>

      {#if tasks && hasTaskIssues}
        <DataPanel
          title={$t("ProjectOverview.task_alert_title")}
          description={$t("ProjectOverview.task_alert_desc")}
        >
          {#snippet actions()}
            {#if projectRef}
              <Button
                href={resolve("/project/[ref]/tasks", { ref: projectRef })}
                variant="outline"
                size="sm"
              >
                {$t("ProjectOverview.open_task_center")}
              </Button>
            {/if}
          {/snippet}

          <div class="space-y-3">
            <div class="flex flex-wrap gap-2">
              <StatusBadge status="danger" label={`${$t("ProjectOverview.tasks_dead_letter")}: ${tasks.deadLettered}`} />
              <StatusBadge status="warning" label={`${$t("ProjectOverview.tasks_failed_24h")}: ${tasks.failedLast24h}`} />
              <StatusBadge status="info" label={`${$t("ProjectOverview.tasks_retry")}: ${tasks.retryScheduled}`} />
            </div>

            {#if tasks.topFailures.length > 0}
              <ul class="divide-y divide-border rounded-md border border-border">
                {#each tasks.topFailures as failure (failure.message)}
                  <li class="flex items-start justify-between gap-3 px-3 py-2 text-xs">
                    <span class="font-mono text-foreground">{failure.message}</span>
                    <span class="shrink-0 font-semibold tabular-nums text-muted-foreground">
                      {failure.count} {$t("ProjectOverview.occurrences")}
                    </span>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        </DataPanel>
      {/if}

      {#if projectRef}
        <DataPanel
          title={$t("ProjectOverview.quickstart_title")}
          description={$t("ProjectOverview.quickstart_desc")}
          padding="compact"
        >
          {#snippet actions()}
            <Button
              variant="ghost"
              size="sm"
              onclick={() => { quickstartOverride = !quickstartExpanded; }}
            >
              {#if quickstartExpanded}<ChevronUp class="size-3.5" />{$t("ProjectOverview.hide_details")}{:else}<ChevronDown class="size-3.5" />{$t("ProjectOverview.show_more")}{/if}
            </Button>
          {/snippet}

          {#if quickstartExpanded}
            <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <a
                href={`${resolve("/project/[ref]/sql", { ref: projectRef })}?sql=${encodeURIComponent(starterSql)}&name=starter_items`}
                class="group rounded-lg border border-border bg-background p-3 transition-colors hover:border-brand/40"
              >
                <div class="flex items-center justify-between text-xs font-semibold text-foreground">
                  <span>{$t("ProjectOverview.quickstart_step_table")}</span>
                  <ArrowUpRight class="size-3.5 text-muted-foreground group-hover:text-brand" />
                </div>
                <p class="mt-1 text-xs text-muted-foreground">{$t("ProjectOverview.quickstart_step_table_desc")}</p>
              </a>

              <a
                href={resolve("/project/[ref]/api", { ref: projectRef })}
                class="group rounded-lg border border-border bg-background p-3 transition-colors hover:border-brand/40"
              >
                <div class="flex items-center justify-between text-xs font-semibold text-foreground">
                  <span>{$t("ProjectOverview.quickstart_step_api")}</span>
                  <ArrowUpRight class="size-3.5 text-muted-foreground group-hover:text-brand" />
                </div>
                <p class="mt-1 text-xs text-muted-foreground">{$t("ProjectOverview.quickstart_step_api_desc")}</p>
              </a>

              <a
                href={resolve("/project/[ref]/auth/url-configuration", { ref: projectRef })}
                class="group rounded-lg border border-border bg-background p-3 transition-colors hover:border-brand/40"
              >
                <div class="flex items-center justify-between text-xs font-semibold text-foreground">
                  <span>{$t("ProjectOverview.quickstart_step_auth")}</span>
                  <ArrowUpRight class="size-3.5 text-muted-foreground group-hover:text-brand" />
                </div>
                <p class="mt-1 text-xs text-muted-foreground">{$t("ProjectOverview.quickstart_step_auth_desc")}</p>
              </a>

              <a
                href={resolve("/project/[ref]/functions", { ref: projectRef })}
                class="group rounded-lg border border-border bg-background p-3 transition-colors hover:border-brand/40"
              >
                <div class="flex items-center justify-between text-xs font-semibold text-foreground">
                  <span>{$t("ProjectOverview.quickstart_step_function")}</span>
                  <ArrowUpRight class="size-3.5 text-muted-foreground group-hover:text-brand" />
                </div>
                <p class="mt-1 text-xs text-muted-foreground">{$t("ProjectOverview.quickstart_step_function_desc")}</p>
              </a>
            </div>
          {/if}
        </DataPanel>
      {/if}
    </div>
  {/if}

  {#snippet secondary()}
    {#if overview && !error}
      <div class="space-y-4 pb-16">
        {#if services}
          <DataPanel title={$t("ProjectOverview.services_title")} padding="compact">
            {#snippet actions()}
              {#if projectRef}
                <Button
                  href={resolve("/project/[ref]/settings/services", { ref: projectRef })}
                  variant="ghost"
                  size="sm"
                >
                  {$t("ProjectOverview.services_manage")}
                </Button>
              {/if}
            {/snippet}

            <div class="space-y-2.5">
              <div class="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2 text-xs font-medium text-foreground">
                  <StatusBadge
                    status={degradedServices.length > 0 ? "danger" : "success"}
                    label={`${healthyServiceCount}/${serviceList.length}`}
                  />
                  <span>
                    {degradedServices.length > 0
                      ? $t("ProjectOverview.services_partial_degraded")
                      : $t("ProjectOverview.services_all_healthy")}
                  </span>
                </div>
                {#if perspective !== "operator" && degradedServices.length === 0}
                  <button
                    type="button"
                    class="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                    onclick={() => (servicesExpanded = !servicesExpanded)}
                  >
                    {showServiceDetails ? $t("ProjectOverview.services_collapse") : $t("ProjectOverview.services_expand")}
                    {#if showServiceDetails}<ChevronUp class="size-3.5" />{:else}<ChevronDown class="size-3.5" />{/if}
                  </button>
                {/if}
              </div>

              {#if showServiceDetails}
                <div class="space-y-2">
                  {#each serviceList as service (service.id)}
                    <div
                      class="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-xs"
                      data-service-id={service.id}
                    >
                      <div class="min-w-0">
                        <div class="font-medium text-foreground">{serviceName(service.id)}</div>
                        {#if perspective === "operator" || !service.healthy}
                          <div class="truncate font-mono text-[11px] text-muted-foreground">
                            {service.controlUnit}
                            {#if serviceRuntimeLabel(service.runtimeMode)}
                              · {serviceRuntimeLabel(service.runtimeMode)}
                            {/if}
                          </div>
                        {/if}
                      </div>
                      <span title={service.status}>
                        <StatusBadge
                          status={serviceStatusTone(service)}
                          label={serviceStatusLabel(service)}
                        />
                      </span>
                    </div>
                  {/each}
                </div>
              {/if}
            </div>
          </DataPanel>
        {/if}

        {#if activeQueries.length > 0 && perspective !== "developer"}
          <DataPanel title={$t("ProjectOverview.active_queries_title")} padding="compact">
            {#snippet actions()}
              <button
                type="button"
                class="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                onclick={() => (queriesExpanded = !queriesExpanded)}
              >
                {queriesExpanded || perspective === "operator"
                  ? $t("ProjectOverview.hide_details")
                  : $t("ProjectOverview.show_more")}
              </button>
            {/snippet}

            {#if queriesExpanded || perspective === "operator"}
              <div class="space-y-2">
                {#each activeQueries as q (q.pid)}
                  <div class="rounded-md border border-border bg-muted/20 p-2.5 text-xs">
                    <div class="mb-1 flex items-center justify-between text-muted-foreground">
                      <span class="inline-flex items-center gap-1 font-mono">
                        <Terminal class="size-3" /> PID {q.pid}
                      </span>
                      {#if q.usename}<span class="font-mono">{q.usename}</span>{/if}
                    </div>
                    <p class="line-clamp-2 font-mono text-[11px] text-foreground">{q.query}</p>
                  </div>
                {/each}
                {#if projectRef}
                  <a
                    href={resolve("/project/[ref]/sql", { ref: projectRef })}
                    class="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline"
                  >
                    {$t("ProjectOverview.active_queries_open_sql")}
                    <ArrowUpRight class="size-3" />
                  </a>
                {/if}
              </div>
            {:else}
              <p class="text-xs text-muted-foreground">
                {activeQueries.length} · {$t("ProjectOverview.active_queries_expand")}
              </p>
            {/if}
          </DataPanel>
        {/if}

        {#if recentUsers.length > 0 && perspective !== "operator"}
          <DataPanel title={$t("ProjectOverview.recent_users_title")} padding="compact">
            {#snippet actions()}
              <button
                type="button"
                class="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                onclick={() => (usersExpanded = !usersExpanded)}
              >
                {usersExpanded ? $t("ProjectOverview.hide_details") : $t("ProjectOverview.show_more")}
              </button>
            {/snippet}

            {#if usersExpanded}
              <div class="space-y-2">
                {#each recentUsers as user (user.id)}
                  <div class="flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-2 text-xs">
                    <span class="truncate font-medium text-foreground">
                      {user.email ?? $t("ProjectOverview.no_email")}
                    </span>
                    <span class="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {user.created_at.slice(0, 10)}
                    </span>
                  </div>
                {/each}
                {#if projectRef}
                  <a
                    href={resolve("/project/[ref]/auth", { ref: projectRef })}
                    class="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline"
                  >
                    {$t("ProjectOverview.recent_users_open_auth")}
                    <ArrowUpRight class="size-3" />
                  </a>
                {/if}
              </div>
            {:else}
              <p class="text-xs text-muted-foreground">
                {recentUsers.length} · {$t("ProjectOverview.recent_users_expand")}
              </p>
            {/if}
          </DataPanel>
        {/if}
      </div>
    {/if}
  {/snippet}
</DashboardPage>

<style>
  @media (min-width: 64rem) {
    :global([data-svadmin-content-page="project-overview"] [data-svadmin-workspace-columns]) {
      grid-template-columns: minmax(0, 1fr) minmax(0, 22rem);
    }
  }
</style>
