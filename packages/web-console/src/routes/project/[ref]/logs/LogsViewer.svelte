<script lang="ts">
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
  import { Activity, AlertTriangle, Loader2, RefreshCw, Search, ScrollText } from "lucide-svelte";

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
    { value: "functions", labelKey: "ProjectLogs.service_functions" }
  ];
  let visibleServiceIds = $state(services.map((service) => service.value));

  const timeRanges = [
    { value: "15m", labelKey: "ProjectLogs.range_15m", milliseconds: 15 * 60 * 1000 },
    { value: "1h", labelKey: "ProjectLogs.range_1h", milliseconds: 60 * 60 * 1000 },
    { value: "24h", labelKey: "ProjectLogs.range_24h", milliseconds: 24 * 60 * 60 * 1000 },
    { value: "7d", labelKey: "ProjectLogs.range_7d", milliseconds: 7 * 24 * 60 * 60 * 1000 },
  ];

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
      if (!current()) { void res.body?.cancel().catch(() => {}); return; }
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
    return () => { mounted = false; activeRequest?.abort(); };
  });
</script>

<div class="h-full flex flex-col space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div>
      <h1 class="text-2xl font-bold flex items-center gap-2">
        <ScrollText size={24} class="text-brand" />
        {$t("Navigation.logs")}
      </h1>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <div class="inline-flex rounded-lg border bg-background p-0.5 text-xs">
        <button
          type="button"
          onclick={() => { viewMode = "logs"; }}
          class="rounded-md px-2.5 py-1 font-medium transition-colors {viewMode === 'logs' ? 'bg-brand text-white' : 'text-muted-foreground hover:text-foreground'}"
        >
          {$t("TraceWaterfall.view_logs")}
        </button>
        <button
          type="button"
          onclick={() => { viewMode = "waterfall"; }}
          class="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors {viewMode === 'waterfall' ? 'bg-brand text-white' : 'text-muted-foreground hover:text-foreground'}"
        >
          <Activity size={12} />
          {$t("TraceWaterfall.view_waterfall")} ({traceGroups.length})
          {#if traceBackend !== "victorialogs_fallback"}
            <span class="rounded bg-emerald-500/20 px-1 text-[10px]">{traceBackend}</span>
          {/if}
        </button>
      </div>
      <label class="relative">
        <Search size={13} class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <input
          bind:value={searchText}
          onkeydown={(event) => event.key === "Enter" && void fetchLogs()}
          aria-label={$t("ProjectLogs.search")}
          placeholder={$t("ProjectLogs.search_placeholder")}
          class="h-9 w-56 rounded-lg border bg-background pl-8 pr-3 text-xs"
        />
      </label>
      <select
        bind:value={selectedService}
        onchange={() => void fetchLogs()}
        aria-label={$t("ProjectLogs.service_filter")}
        class="h-9 rounded-lg border bg-background px-3 text-xs"
      >
        {#each services as service (service.value)}
          {#if visibleServiceIds.includes(service.value) || service.value === selectedService}
            <option value={service.value} disabled={!visibleServiceIds.includes(service.value)}>{$t(service.labelKey)}</option>
          {/if}
        {/each}
      </select>
      <select bind:value={timeRange} onchange={() => void fetchLogs()} aria-label={$t("ProjectLogs.time_range")} class="h-9 rounded-lg border bg-background px-3 text-xs">
        {#each timeRanges as range (range.value)}
          <option value={range.value}>{$t(range.labelKey)}</option>
        {/each}
      </select>
      <button
        onclick={() => void fetchLogs()}
        disabled={isLoading}
        class="h-9 inline-flex items-center gap-2 rounded-lg border px-3 text-xs font-medium hover:bg-muted/50 disabled:opacity-50"
      >
        <RefreshCw size={14} class={isLoading ? "animate-spin" : ""} />
        {$t("Common.refresh")}
      </button>
    </div>
  </div>

  {#if error}
    <div role="alert" class="rounded-lg border border-destructive/20 bg-destructive/10 p-4 text-sm text-destructive flex items-start gap-2">
      <AlertTriangle size={16} class="mt-0.5 shrink-0" />
      <span>{error}</span>
    </div>
  {/if}

  <div class="flex-1 overflow-hidden rounded-lg border bg-card">
    {#if isLoading && logs.length === 0}
      <div class="h-full min-h-80 flex flex-col items-center justify-center gap-3 text-muted-foreground">
        <Loader2 size={28} class="animate-spin text-brand opacity-60" />
        <p class="text-xs font-mono uppercase tracking-widest">{$t("ProjectLogs.loading")}</p>
      </div>
    {:else if logs.length === 0 && traceGroups.length === 0 && !error}
      <div class="h-full min-h-80 flex flex-col items-center justify-center gap-3 text-muted-foreground">
        <ScrollText size={36} class="opacity-30" />
        <p class="text-sm">{$t("ProjectLogs.empty")}</p>
      </div>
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
      <div class="h-full overflow-auto divide-y">
        {#each logs as entry (entry.id)}
          {@const traceMeta = extractTraceMetadata(entry)}
          <div class="grid min-w-0 grid-cols-1 gap-2 px-4 py-3 text-xs hover:bg-muted/30 md:grid-cols-[minmax(150px,220px)_minmax(110px,160px)_minmax(0,1fr)] md:gap-3">
            <div class="font-mono text-muted-foreground break-words">{formatTimestamp(entry.timestamp)}</div>
            <div class="flex min-w-0 flex-wrap items-start gap-2">
              <span class="min-w-0 rounded bg-muted px-2 py-0.5 font-mono uppercase text-[10px] break-all">{entry.service}</span>
              {#if entry.severity !== "info"}
                <span class="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] uppercase text-amber-600">{entry.severity}</span>
              {/if}
              {#if traceMeta}
                <button
                  type="button"
                  onclick={() => { searchText = traceMeta.traceId; viewMode = "waterfall"; }}
                  class="rounded bg-brand/10 px-1.5 py-0.5 font-mono text-[10px] text-brand hover:bg-brand/20"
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
  </div>
  <SqlAiAssistantDrawer
    bind:open={aiDrawerOpen}
    {projectRef}
    initialPreset="diagnose_trace"
    initialPrompt={aiInitialPrompt}
    extraContext={aiTraceContext}
  />
</div>
