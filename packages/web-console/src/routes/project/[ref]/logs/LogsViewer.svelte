<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { onMount, untrack } from "svelte";
  import { apiClient } from "$lib/api";
  import { InvalidProjectLogsResponse, readProjectLogsResponse, type ProjectLogEntry } from "$lib/project-logs";
  import {
    buildTraceWaterfalls,
    extractTraceMetadata,
    mergeTraceGroups,
    normalizeNativeTraceGroups,
    type TraceGroup,
  } from "$lib/trace-waterfall";
  import TraceWaterfall from "$lib/components/TraceWaterfall.svelte";
  import SqlAiAssistantDrawer from "$lib/components/SqlAiAssistantDrawer.svelte";
  import { formatTraceForAiDiagnosis } from "$lib/sql-ai-assistant";
  import { t } from "svelte-i18n";
  import { Activity, RefreshCw, ScrollText } from "lucide-svelte";

  let {
    projectRef,
    initialService = "all",
    initialSearch = "",
    initialTimeRange = "1h",
  }: {
    projectRef: string;
    initialService?: string;
    initialSearch?: string;
    initialTimeRange?: string;
  } = $props();

  const allowedServices = new Set(["all", "auth", "api", "realtime", "storage", "database", "functions"]);
  const allowedRanges = new Set(["15m", "1h", "24h", "7d"]);

  let logs = $state<ProjectLogEntry[]>([]);
  let nativeTraceGroups = $state<TraceGroup[]>([]);
  let traceBackend = $state<string>("victorialogs_fallback");
  let viewMode = $state<"logs" | "waterfall">("logs");
  let selectedService = $state(untrack(() => (allowedServices.has(initialService) ? initialService : "all")));
  const traceGroups = $derived(mergeTraceGroups(nativeTraceGroups, buildTraceWaterfalls(logs)));
  let searchText = $state(untrack(() => initialSearch));
  let timeRange = $state(untrack(() => (allowedRanges.has(initialTimeRange) ? initialTimeRange : "1h")));
  let isLoading = $state(false);
  let error = $state<string | null>(null);
  let aiDrawerOpen = $state(false);
  let aiTraceContext = $state<string | null>(null);
  let aiInitialPrompt = $state("");
  let activeRequest: AbortController | null = null;
  let mounted = false;

  const services = [
    { value: "all", labelKey: "ProjectLogs.service_all" },
    { value: "auth", labelKey: "ProjectLogs.service_auth" },
    { value: "api", labelKey: "ProjectLogs.service_api" },
    { value: "realtime", labelKey: "ProjectLogs.service_realtime" },
    { value: "storage", labelKey: "ProjectLogs.service_storage" },
    { value: "database", labelKey: "ProjectLogs.service_database" },
    { value: "functions", labelKey: "ProjectLogs.service_functions" },
  ];
  let visibleServiceIds = $state(services.map((service) => service.value));

  const timeRanges = [
    { value: "15m", labelKey: "ProjectLogs.range_15m", milliseconds: 15 * 60 * 1000 },
    { value: "1h", labelKey: "ProjectLogs.range_1h", milliseconds: 60 * 60 * 1000 },
    { value: "24h", labelKey: "ProjectLogs.range_24h", milliseconds: 24 * 60 * 60 * 1000 },
    { value: "7d", labelKey: "ProjectLogs.range_7d", milliseconds: 7 * 24 * 60 * 60 * 1000 },
  ];

  const nonInfoCount = $derived(logs.filter((entry) => entry.severity !== "info").length);
  const annotatedLogs = $derived(
    logs.map((entry) => ({
      entry,
      traceMeta: extractTraceMetadata(entry),
    })),
  );

  async function fetchLogs() {
    if (!mounted) return;
    activeRequest?.abort();
    const pending = new AbortController();
    activeRequest = pending;
    const ref = projectRef;
    const current = () => mounted && activeRequest === pending && projectRef === ref;
    const timeout = setTimeout(() => pending.abort(), 15_000);
    isLoading = true;
    error = null;
    logs = [];
    nativeTraceGroups = [];
    try {
      const params = new URLSearchParams({ limit: "200", service: selectedService });
      const range = timeRanges.find((item) => item.value === timeRange);
      if (range) params.set("start", new Date(Date.now() - range.milliseconds).toISOString());
      if (searchText.trim()) params.set("search", searchText.trim());
      const [res, traceRes] = await Promise.all([
        apiClient(`/v1/projects/${encodeURIComponent(ref)}/logs?${params.toString()}`, { signal: pending.signal }),
        apiClient(`/v1/projects/${encodeURIComponent(ref)}/logs/traces?${params.toString()}`, { signal: pending.signal }).catch(() => null),
      ]);
      if (!current()) {
        void res.body?.cancel().catch(() => {});
        return;
      }
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        throw new Error("Project log request failed");
      }
      const data = await readProjectLogsResponse(res, { projectRef: ref, limit: 200, offset: 0 }, pending.signal);
      if (!current()) return;
      visibleServiceIds = ["all", ...data.sources];
      logs = data.entries;
      if (traceRes && traceRes.ok) {
        try {
          const tracePayload = (await traceRes.json()) as { backend?: string; traces?: unknown };
          if (current()) {
            traceBackend = typeof tracePayload.backend === "string" ? tracePayload.backend : "victorialogs_fallback";
            nativeTraceGroups = normalizeNativeTraceGroups(tracePayload.traces);
          }
        } catch {
          // Keep log-derived waterfall fallback.
        }
      }
    } catch (err: unknown) {
      if (current()) error = $t(err instanceof InvalidProjectLogsResponse ? "ProjectLogs.invalid_response" : "ProjectLogs.load_failed");
    } finally {
      clearTimeout(timeout);
      if (current()) isLoading = false;
    }
  }

  function formatTimestamp(value: string): string {
    return new Date(value).toLocaleString();
  }

  onMount(() => {
    mounted = true;
    void fetchLogs();
    return () => {
      mounted = false;
      activeRequest?.abort();
    };
  });
</script>

<div class="flex h-full flex-col space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <h1 class="flex items-center gap-2 text-2xl font-bold">
      <ScrollText size={24} class="text-primary" />
      {$t("Navigation.logs")}
    </h1>
    <div class="inline-flex rounded-lg border bg-background p-0.5 text-xs">
      <button
        type="button"
        onclick={() => { viewMode = "logs"; }}
        class="rounded-md px-2.5 py-1 font-medium transition-colors {viewMode === 'logs' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}"
      >
        {$t("TraceWaterfall.view_logs")}
      </button>
      <button
        type="button"
        onclick={() => { viewMode = "waterfall"; }}
        class="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors {viewMode === 'waterfall' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}"
      >
        <Activity size={12} />
        {$t("TraceWaterfall.view_waterfall")} ({traceGroups.length})
        {#if traceBackend !== "victorialogs_fallback"}
          <StatusBadge status="success" label={traceBackend} />
        {/if}
      </button>
    </div>
  </div>

  <div class="grid grid-cols-3 gap-3">
    <MetricBlock label={$t("TraceWaterfall.view_logs")} value={logs.length} loading={isLoading && logs.length === 0} />
    <MetricBlock label={$t("TraceWaterfall.view_waterfall")} value={traceGroups.length} loading={isLoading && logs.length === 0} />
    <MetricBlock
      label={$t("ProjectLogs.service_filter")}
      value={nonInfoCount}
      trendTone={nonInfoCount > 0 ? "warning" : "neutral"}
      loading={isLoading && logs.length === 0}
    />
  </div>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div onkeydown={(event) => { if (event.key === "Enter") void fetchLogs(); }}>
    <FilterToolbar
      bind:query={searchText}
      placeholder={$t("ProjectLogs.search_placeholder")}
      clearLabel={$t("ProjectLogs.search")}
      onClear={() => void fetchLogs()}
    >
      {#snippet filters()}
        <div class="flex flex-wrap items-center gap-2">
          <NativeCustomizableSelect
            bind:value={selectedService}
            onchange={() => void fetchLogs()}
            ariaLabel={$t("ProjectLogs.service_filter")}
            options={services
              .filter((service) => visibleServiceIds.includes(service.value) || service.value === selectedService)
              .map((service) => ({
                value: service.value,
                label: $t(service.labelKey),
                disabled: !visibleServiceIds.includes(service.value),
              }))}
            class="h-9 text-xs"
          />
          <NativeCustomizableSelect
            bind:value={timeRange}
            onchange={() => void fetchLogs()}
            ariaLabel={$t("ProjectLogs.time_range")}
            options={timeRanges.map((range) => ({ value: range.value, label: $t(range.labelKey) }))}
            class="h-9 text-xs"
          />
        </div>
      {/snippet}
      {#snippet actions()}
        <Button variant="outline" size="sm" type="button" onclick={() => void fetchLogs()} disabled={isLoading}>
          <RefreshCw size={14} class={isLoading ? "animate-spin" : ""} />
          {$t("Common.refresh")}
        </Button>
      {/snippet}
    </FilterToolbar>
  </div>

  {#if error}
    <div role="alert">
      <FeedbackNotice tone="danger" message={error} />
    </div>
  {/if}

  <DataPanel padding="none" class="flex-1 overflow-hidden">
    {#if isLoading && logs.length === 0}
      <DataState state="loading" title={$t("ProjectLogs.loading")} class="m-6" />
    {:else if logs.length === 0 && traceGroups.length === 0 && !error}
      <DataState state={searchText.trim() ? "filtered-empty" : "empty"} title={$t("ProjectLogs.empty")} class="m-6" />
    {:else if viewMode === "waterfall"}
      <TraceWaterfall
        groups={traceGroups}
        onSelectTraceFilter={(traceId) => {
          searchText = traceId;
          viewMode = "logs";
          void fetchLogs();
        }}
        onDiagnoseTrace={(group) => {
          aiTraceContext = formatTraceForAiDiagnosis(group);
          aiInitialPrompt = `Analyze distributed trace ${group.traceId} (${group.totalDurationMs} ms, errors=${group.hasErrors ? "yes" : "no"}) and explain latency bottlenecks or failures.`;
          aiDrawerOpen = true;
        }}
      />
    {:else}
      <div class="h-full divide-y overflow-auto">
        {#each annotatedLogs as { entry, traceMeta } (entry.id)}
          <div class="grid min-w-0 grid-cols-1 gap-2 px-4 py-3 text-xs hover:bg-muted/30 md:grid-cols-[minmax(150px,220px)_minmax(110px,160px)_minmax(0,1fr)] md:gap-3">
            <div class="break-words font-mono text-muted-foreground">{formatTimestamp(entry.timestamp)}</div>
            <div class="flex min-w-0 flex-wrap items-start gap-2">
              <span class="min-w-0 break-all rounded bg-muted px-2 py-0.5 font-mono text-[10px] uppercase">{entry.service}</span>
              {#if entry.severity !== "info"}
                <StatusBadge status="warning" label={entry.severity} />
              {/if}
              {#if traceMeta}
                <button
                  type="button"
                  onclick={() => {
                    searchText = traceMeta.traceId;
                    viewMode = "waterfall";
                  }}
                  class="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] text-primary hover:bg-primary/20"
                  title={`trace: ${traceMeta.traceId}`}
                >
                  trace:{traceMeta.traceId.slice(0, 8)}
                </button>
              {/if}
            </div>
            <pre class="min-w-0 whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed">{entry.event_message}</pre>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>

  <SqlAiAssistantDrawer
    bind:open={aiDrawerOpen}
    {projectRef}
    initialPreset="diagnose_trace"
    initialPrompt={aiInitialPrompt}
    extraContext={aiTraceContext}
  />
</div>
