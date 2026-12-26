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
        else failures.push("顾问指标");
        if (connectionResult.ok) {
          connections = connectionResult.value.rows;
          connectionsTruncated = connectionResult.value.truncated;
        } else failures.push("连接观测");
        error = failures.length ? `${failures.join("、")}暂不可用` : null;
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          payload = null;
          connections = [];
          connectionsTruncated = false;
          error = cause instanceof Error ? cause.message : "顾问数据不可用";
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) loading = false;
      });
    return () => controller.abort();
  });

  function rate(service: string): string {
    const item = payload?.error_rates.find((entry) => entry.service === service);
    if (!item || item.error_rate === null) return "未采集";
    return `${(item.error_rate * 100).toFixed(2)}% 错误率（${item.errors}/${item.observations}）`;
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
    { title: "Data API 错误率", description: "最近 1 小时请求日志样本的 5xx 比例", icon: BarChart3, status: rateStatus("data_api"), detail: rate("data_api") },
    {
      title: "连接使用率",
      description: "项目客户端连接数 / 集群连接上限",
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
          ? `${payload.database.connections.active}/${payload.database.connections.max} 个连接`
          : "未采集",
    },
    {
      title: "锁等待",
      description: "当前被其他会话阻塞的连接",
      icon: AlertTriangle,
      status: !payload || payload.database.blocked_sessions === null ? "unknown" : payload.database.blocked_sessions ? "critical" : "good",
      detail: !payload || payload.database.blocked_sessions === null ? "未采集" : `${payload.database.blocked_sessions} 个阻塞会话`,
    },
    {
      title: "未使用索引",
      description: "未发现访问记录且可能冗余的索引",
      icon: Gauge,
      status: !payload || payload.database.unused_indexes === null ? "unknown" : payload.database.unused_indexes ? "warning" : "good",
      detail: !payload || payload.database.unused_indexes === null ? "未采集" : `${payload.database.unused_indexes} 个候选索引`,
    },
  ]);

  const securityAdvisors = $derived<Advisor[]>([
    {
      title: "RLS 启用状态",
      description: "检查 public 表是否启用 Row Level Security",
      icon: Shield,
      status: !payload?.database.available ? "unknown" : payload.database.tables_without_rls.length ? "warning" : "good",
      detail: payload?.database.available ? `${payload.database.tables_without_rls.length} 张表未启用 RLS` : "未采集",
    },
    { title: "Auth 错误率", description: "最近 1 小时请求日志样本的 5xx 比例", icon: Shield, status: rateStatus("auth"), detail: rate("auth") },
    { title: "Storage 错误率", description: "最近 1 小时请求日志样本的 5xx 比例", icon: Shield, status: rateStatus("storage"), detail: rate("storage") },
    { title: "Edge Functions 错误率", description: "最近 1 小时请求日志样本的 5xx 比例", icon: Cpu, status: rateStatus("edge_functions"), detail: rate("edge_functions") },
    {
      title: "Edge Functions 数量",
      description: "当前项目已部署函数数量",
      icon: Activity,
      status: !payload || !payload.edge_functions.available ? "unknown" : "good",
      detail: !payload || payload.edge_functions.count === null ? "未采集" : `${payload.edge_functions.count} 个函数`,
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
    if (status === "good") return "正常";
    if (status === "warning") return "需注意";
    if (status === "unknown") return "未知";
    return "严重";
  }
</script>

<div class="flex h-full flex-col space-y-5">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div>
      <h1 class="text-2xl font-bold">数据库顾问</h1>
      <p class="mt-1 text-sm text-muted-foreground">性能、安全、连接与锁等待检查</p>
    </div>
    <Button variant="outline" size="sm" type="button" onclick={() => { refreshToken += 1; }} disabled={loading}>
      <RefreshCw size={12} class={loading ? "animate-spin" : ""} />
      刷新
    </Button>
  </div>

  {#if error}
    <FeedbackNotice tone="warning" message={error} />
  {/if}

  <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
    <MetricBlock label="性能检查项" value={performanceAdvisors.length} loading={loading} />
    <MetricBlock label="安全检查项" value={securityAdvisors.length} loading={loading} />
    <MetricBlock
      label="待关注风险"
      value={attentionCount}
      trendTone={attentionCount > 0 ? "warning" : "positive"}
      loading={loading}
    />
    <MetricBlock
      label="阻塞连接会话"
      value={`${blockedConnections.length} / ${connections.length}`}
      trendTone={blockedConnections.length > 0 ? "negative" : "neutral"}
      loading={loading}
    />
  </div>

  <FilterToolbar bind:query={searchQuery} placeholder="按检查项、应用名、角色或 PID 筛选" />

  <DataPanel title="性能建议" padding="none">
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

  <DataPanel title="安全建议" padding="none">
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
    title="连接与锁等待"
    description={`${connections.length} 个会话${connectionsTruncated ? "（已截断）" : ""}`}
    padding="none"
  >
    {#if loading && connections.length === 0}
      <DataState state="loading" class="m-4" />
    {:else if filteredConnections.length === 0}
      <DataState state={searchQuery.trim() ? "filtered-empty" : "empty"} title="暂无可用连接观测" class="m-4" />
    {:else}
      <div class="max-h-[32rem] divide-y divide-border/20 overflow-auto">
        {#each filteredConnections as row (row.pid)}
          <div class="grid grid-cols-[auto_1fr_auto] items-center gap-4 px-5 py-3 text-sm">
            <span class="font-mono text-xs text-muted-foreground">PID {row.pid}</span>
            <div class="min-w-0">
              <div class="truncate">{row.application || "未命名客户端"} · {row.role || "未知角色"}</div>
              <div class="text-xs text-muted-foreground">
                {row.state || "未知状态"}{row.wait_event_type ? ` · ${row.wait_event_type}/${row.wait_event || "等待"}` : ""}
              </div>
            </div>
            <StatusBadge
              status={row.blocking_pids.length ? "danger" : "neutral"}
              label={row.blocking_pids.length ? `被 PID ${row.blocking_pids.join(", ")} 阻塞` : "未阻塞"}
            />
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>

  {#if blockedConnections.length > 0}
    <FeedbackNotice tone="danger" message={`当前有 ${blockedConnections.length} 个会话正在等待其他会话释放资源。`} />
  {/if}
</div>
