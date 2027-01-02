<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { requestValidatedJson } from "$lib/validated-json";
  import { decodeAdvisorPayload, decodeConnectionRows, type AdvisorPayload, type ConnectionRow } from "$lib/project-advisors";
  import { Activity, AlertTriangle, BarChart3, Cpu, Gauge, RefreshCw, Shield } from "lucide-svelte";
  import { t } from "svelte-i18n";

  const projectRef = $derived(page.params.ref);

  interface Advisor {
    title: string;
    description: string;
    icon: typeof Activity;
    status: "good" | "warning" | "critical" | "unknown";
    detail: string;
  }

  let payload = $state<AdvisorPayload | null>(null);
  let connections = $state<ConnectionRow[]>([]);
  let connectionsTruncated = $state(false);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let refreshToken = $state(0);
  let searchQuery = $state("");

  $effect(() => {
    const ref = projectRef;
    void refreshToken;
    if (!ref) {
      payload = null;
      connections = [];
      connectionsTruncated = false;
      loading = false;
      return;
    }
    const controller = new AbortController();
    loading = true;
    error = null;
    payload = null;
    connections = [];
    connectionsTruncated = false;
    const request = <T>(url: string, decode: (value: unknown, responseStatus: number) => T) =>
      requestValidatedJson(url, apiClient, decode, { signal: controller.signal }, { statuses: [200], maxBytes: 512 * 1024 });
    const settled = <T>(promise: Promise<T>) =>
      promise.then(
        (value) => ({ ok: true as const, value }),
        (cause) => ({ ok: false as const, cause }),
      );
    void Promise.all([
      settled(
        requestValidatedJson(
          `/v1/projects/${encodeURIComponent(ref)}/advisors`,
          apiClient,
          (value) => decodeAdvisorPayload(value, ref),
          { signal: controller.signal },
          { statuses: [200], maxBytes: 512 * 1024 },
        ),
      ),
      settled(request(`/v1/projects/${encodeURIComponent(ref)}/advisors/connections`, (value) => decodeConnectionRows(value, ref))),
    ])
      .then(([advisorResult, connectionResult]) => {
        if (controller.signal.aborted) return;
        const failures: string[] = [];
        if (advisorResult.ok) payload = advisorResult.value;
        else failures.push($t("Reports.advisors_metrics_label"));
        if (connectionResult.ok) {
          connections = connectionResult.value.rows;
          connectionsTruncated = connectionResult.value.truncated;
        } else failures.push($t("Reports.advisors_connections_label"));
        error = failures.length ? $t("Reports.advisors_part_unavailable", { values: { items: failures.join(", ") } }) : null;
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          payload = null;
          connections = [];
          connectionsTruncated = false;
          error = cause instanceof Error ? cause.message : $t("Reports.advisors_unavailable");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) loading = false;
      });
    return () => controller.abort();
  });

  function rate(service: string): string {
    const item = payload?.error_rates.find((entry) => entry.service === service);
    if (!item || item.error_rate === null) return $t("Reports.advisors_uncollected");
    return $t("Reports.advisors_error_rate_detail", {
      values: { rate: (item.error_rate * 100).toFixed(2), errors: item.errors, observations: item.observations },
    });
  }

  function rateStatus(service: string): Advisor["status"] {
    const status = payload?.error_rates.find((entry) => entry.service === service)?.status;
    return status === "ok" ? "good" : status === "warning" ? "warning" : "unknown";
  }

  function databaseStatus(): Advisor["status"] {
    if (!payload || !payload.database.available) return "unknown";
    return "good";
  }

  const performanceAdvisors = $derived<Advisor[]>([
    { title: $t("Reports.advisors_data_api_error"), description: $t("Reports.advisors_rate_desc"), icon: BarChart3, status: rateStatus("data_api"), detail: rate("data_api") },
    {
      title: $t("Reports.advisors_conn_usage"),
      description: $t("Reports.advisors_conn_usage_desc"),
      icon: Activity,
      status:
        payload &&
        payload.database.connections.max &&
        payload.database.connections.active !== null &&
        payload.database.connections.active / payload.database.connections.max > 0.8
          ? "warning"
          : databaseStatus(),
      detail:
        payload && payload.database.connections.active !== null && payload.database.connections.max !== null
          ? $t("Reports.advisors_conn_count", { values: { active: payload.database.connections.active, max: payload.database.connections.max } })
          : $t("Reports.advisors_uncollected"),
    },
    {
      title: $t("Reports.advisors_lock_wait"),
      description: $t("Reports.advisors_lock_wait_desc"),
      icon: AlertTriangle,
      status: !payload || payload.database.blocked_sessions === null ? "unknown" : payload.database.blocked_sessions ? "critical" : "good",
      detail: !payload || payload.database.blocked_sessions === null ? $t("Reports.advisors_uncollected") : $t("Reports.advisors_blocked_sessions", { values: { count: payload.database.blocked_sessions } }),
    },
    {
      title: $t("Reports.advisors_unused_indexes"),
      description: $t("Reports.advisors_unused_indexes_desc"),
      icon: Gauge,
      status: !payload || payload.database.unused_indexes === null ? "unknown" : payload.database.unused_indexes ? "warning" : "good",
      detail: !payload || payload.database.unused_indexes === null ? $t("Reports.advisors_uncollected") : $t("Reports.advisors_unused_indexes_count", { values: { count: payload.database.unused_indexes } }),
    },
  ]);

  const securityAdvisors = $derived<Advisor[]>([
    {
      title: $t("Reports.advisors_rls_status"),
      description: $t("Reports.advisors_rls_status_desc"),
      icon: Shield,
      status: !payload?.database.available ? "unknown" : payload.database.tables_without_rls.length ? "warning" : "good",
      detail: payload?.database.available ? $t("Reports.advisors_tables_without_rls", { values: { count: payload.database.tables_without_rls.length } }) : $t("Reports.advisors_uncollected"),
    },
    { title: $t("Reports.advisors_auth_error"), description: $t("Reports.advisors_rate_desc"), icon: Shield, status: rateStatus("auth"), detail: rate("auth") },
    { title: $t("Reports.advisors_storage_error"), description: $t("Reports.advisors_rate_desc"), icon: Shield, status: rateStatus("storage"), detail: rate("storage") },
    { title: $t("Reports.advisors_edge_error"), description: $t("Reports.advisors_rate_desc"), icon: Cpu, status: rateStatus("edge_functions"), detail: rate("edge_functions") },
    {
      title: $t("Reports.advisors_edge_count"),
      description: $t("Reports.advisors_edge_count_desc"),
      icon: Activity,
      status: !payload || !payload.edge_functions.available ? "unknown" : "good",
      detail: !payload || payload.edge_functions.count === null ? $t("Reports.advisors_uncollected") : $t("Reports.advisors_edge_count_detail", { values: { count: payload.edge_functions.count } }),
    },
  ]);

  const filteredPerformance = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return q
      ? performanceAdvisors.filter((item) => item.title.toLowerCase().includes(q) || item.description.toLowerCase().includes(q))
      : performanceAdvisors;
  });

  const filteredSecurity = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return q
      ? securityAdvisors.filter((item) => item.title.toLowerCase().includes(q) || item.description.toLowerCase().includes(q))
      : securityAdvisors;
  });

  const filteredConnections = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return q
      ? connections.filter(
          (row) =>
            String(row.pid).includes(q) ||
            (row.application || "").toLowerCase().includes(q) ||
            (row.role || "").toLowerCase().includes(q) ||
            (row.state || "").toLowerCase().includes(q),
        )
      : connections;
  });

  const blockedConnections = $derived(connections.filter((row) => row.blocking_pids.length > 0));
  const attentionCount = $derived(
    [...performanceAdvisors, ...securityAdvisors].filter((item) => item.status === "warning" || item.status === "critical").length,
  );

  function statusTone(status: Advisor["status"]): "success" | "warning" | "danger" | "neutral" {
    if (status === "good") return "success";
    if (status === "warning") return "warning";
    if (status === "critical") return "danger";
    return "neutral";
  }

  function getStatusLabel(status: Advisor["status"]): string {
    if (status === "good") return $t("Reports.advisors_status_good");
    if (status === "warning") return $t("Reports.advisors_status_warning");
    if (status === "unknown") return $t("Reports.advisors_status_unknown");
    return $t("Reports.advisors_status_critical");
  }
</script>

<div class="flex h-full flex-col space-y-5">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div>
      <h1 class="text-2xl font-bold">{$t("Reports.advisors_title")}</h1>
      <p class="mt-1 text-sm text-muted-foreground">{$t("Reports.advisors_subtitle")}</p>
    </div>
    <Button variant="outline" size="sm" type="button" onclick={() => { refreshToken += 1; }} disabled={loading}>
      <RefreshCw size={12} class={loading ? "animate-spin" : ""} />
      {$t("Common.refresh")}
    </Button>
  </div>

  {#if error}
    <FeedbackNotice tone="warning" message={error} />
  {/if}

  <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
    <MetricBlock label={$t("Reports.advisors_perf_checks")} value={performanceAdvisors.length} loading={loading} />
    <MetricBlock label={$t("Reports.advisors_sec_checks")} value={securityAdvisors.length} loading={loading} />
    <MetricBlock
      label={$t("Reports.advisors_attention_risks")}
      value={attentionCount}
      trendTone={attentionCount > 0 ? "warning" : "positive"}
      loading={loading}
    />
    <MetricBlock
      label={$t("Reports.advisors_blocked_metric")}
      value={`${blockedConnections.length} / ${connections.length}`}
      trendTone={blockedConnections.length > 0 ? "negative" : "neutral"}
      loading={loading}
    />
  </div>

  <FilterToolbar bind:query={searchQuery} placeholder={$t("Reports.advisors_filter_placeholder")} />

  <DataPanel title={$t("Reports.advisors_perf_title")} padding="none">
    {#if filteredPerformance.length === 0}
      <DataState state="filtered-empty" class="m-4" />
    {:else}
      <div class="divide-y divide-border/20">
        {#each filteredPerformance as advisor (advisor.title)}
          <div class="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 transition-colors hover:bg-muted/10">
            <div class="flex min-w-0 items-center gap-3">
              <div class="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <advisor.icon size={14} />
              </div>
              <div>
                <span class="text-sm font-medium">{advisor.title}</span>
                <p class="text-[11px] text-muted-foreground">{advisor.description}</p>
              </div>
            </div>
            <div class="flex items-center gap-3">
              <span class="max-w-xs break-words text-xs text-muted-foreground">{advisor.detail}</span>
              <StatusBadge status={statusTone(advisor.status)} label={getStatusLabel(advisor.status)} />
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>

  <DataPanel title={$t("Reports.advisors_sec_title")} padding="none">
    {#if filteredSecurity.length === 0}
      <DataState state="filtered-empty" class="m-4" />
    {:else}
      <div class="divide-y divide-border/20">
        {#each filteredSecurity as advisor (advisor.title)}
          <div class="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 transition-colors hover:bg-muted/10">
            <div class="flex min-w-0 items-center gap-3">
              <div class="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <advisor.icon size={14} />
              </div>
              <div>
                <span class="text-sm font-medium">{advisor.title}</span>
                <p class="text-[11px] text-muted-foreground">{advisor.description}</p>
              </div>
            </div>
            <div class="flex items-center gap-3">
              <span class="max-w-xs break-words text-xs text-muted-foreground">{advisor.detail}</span>
              <StatusBadge status={statusTone(advisor.status)} label={getStatusLabel(advisor.status)} />
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>

  <DataPanel
    title={$t("Reports.advisors_conn_panel_title")}
    description={connectionsTruncated ? $t("Reports.advisors_conn_sessions_truncated", { values: { count: connections.length } }) : $t("Reports.advisors_conn_sessions", { values: { count: connections.length } })}
    padding="none"
  >
    {#if loading && connections.length === 0}
      <DataState state="loading" class="m-4" />
    {:else if filteredConnections.length === 0}
      <DataState state={searchQuery.trim() ? "filtered-empty" : "empty"} title={$t("Reports.advisors_no_connections")} class="m-4" />
    {:else}
      <div class="max-h-[32rem] divide-y divide-border/20 overflow-auto">
        {#each filteredConnections as row (row.pid)}
          <div class="grid grid-cols-[auto_1fr_auto] items-center gap-4 px-5 py-3 text-sm">
            <span class="font-mono text-xs text-muted-foreground">PID {row.pid}</span>
            <div class="min-w-0">
              <div class="truncate">{row.application || $t("Reports.advisors_unnamed_client")} · {row.role || $t("Reports.advisors_unknown_role")}</div>
              <div class="text-xs text-muted-foreground">
                {row.state || $t("Reports.advisors_unknown_state")}{row.wait_event_type ? ` · ${row.wait_event_type}/${row.wait_event || $t("Reports.advisors_waiting")}` : ""}
              </div>
            </div>
            <StatusBadge
              status={row.blocking_pids.length ? "danger" : "neutral"}
              label={row.blocking_pids.length ? $t("Reports.advisors_blocked_by", { values: { pids: row.blocking_pids.join(", ") } }) : $t("Reports.advisors_not_blocked")}
            />
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>

  {#if blockedConnections.length > 0}
    <FeedbackNotice tone="danger" message={$t("Reports.advisors_blocked_warning", { values: { count: blockedConnections.length } })} />
  {/if}
</div>
