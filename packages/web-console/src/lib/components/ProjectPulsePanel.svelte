<script lang="ts">
  import { untrack } from "svelte";
  import { t } from "svelte-i18n";
  import { Activity, AlertTriangle, Gauge, RefreshCw, Repeat } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import { readProjectLogsResponse, type ProjectLogEntry } from "$lib/project-logs";
  import { buildTraceWaterfalls, mergeTraceGroups, normalizeNativeTraceGroups } from "$lib/trace-waterfall";
  import type { TaskRecord } from "$lib/task-center";
  import { computeProjectPulse } from "$lib/pulse-aggregator";

  let { projectRef }: { projectRef: string } = $props();

  let loadState = $state<"idle" | "loading" | "ready" | "error">("idle");
  let revision = $state(0);
  let logs = $state<ProjectLogEntry[]>([]);
  let nativeTraces = $state<ReturnType<typeof normalizeNativeTraceGroups>>([]);
  let tasks = $state<TaskRecord[]>([]);

  const pulse = $derived(
    computeProjectPulse({
      logs,
      traces: mergeTraceGroups(nativeTraces, buildTraceWaterfalls(logs)),
      tasks,
    }),
  );

  $effect(() => {
    const ref = projectRef;
    void revision;
    if (!ref) {
      loadState = "idle";
      return;
    }
    const controller = new AbortController();
    loadState = "loading";
    const qs = new URLSearchParams({
      limit: "200",
      start: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });

    void Promise.all([
      apiClient(`/v1/projects/${encodeURIComponent(ref)}/logs?${qs.toString()}`, { signal: controller.signal })
        .then(async (res) => (res.ok ? (await readProjectLogsResponse(res, { projectRef: ref, limit: 200, offset: 0 }, controller.signal)).entries : []))
        .catch(() => [] as ProjectLogEntry[]),
      apiClient(`/v1/projects/${encodeURIComponent(ref)}/logs/traces?${qs.toString()}`, { signal: controller.signal })
        .then(async (res) => (res.ok ? normalizeNativeTraceGroups(((await res.json()) as { traces?: unknown }).traces) : []))
        .catch(() => []),
      apiClient(`/v1/projects/${encodeURIComponent(ref)}/tasks?limit=100`, { signal: controller.signal })
        .then(async (res) => (res.ok ? (((await res.json()) as { tasks?: TaskRecord[] }).tasks ?? []) : []))
        .catch(() => [] as TaskRecord[]),
    ])
      .then(([logRows, traceRows, taskRows]) => {
        if (controller.signal.aborted) return;
        logs = logRows;
        nativeTraces = traceRows;
        tasks = taskRows;
        loadState = "ready";
      })
      .catch(() => {
        if (!controller.signal.aborted) loadState = "error";
      });

    return () => controller.abort();
  });

  function refresh() {
    untrack(() => { revision += 1; });
  }
</script>

<section class="rounded-xl border bg-card p-5 space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <div>
      <h2 class="flex items-center gap-2 text-base font-semibold">
        <Gauge class="h-4 w-4 text-brand" />
        {$t("Reports.pulse_title")}
      </h2>
      <p class="text-xs text-muted-foreground">{$t("Reports.pulse_subtitle")}</p>
    </div>
    <button
      type="button"
      onclick={refresh}
      disabled={loadState === "loading"}
      class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
    >
      <RefreshCw class="h-3.5 w-3.5 {loadState === 'loading' ? 'animate-spin' : ''}" />
      {$t("Common.refresh")}
    </button>
  </div>

  <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
    <div class="rounded-lg border bg-background p-3">
      <div class="text-[11px] text-muted-foreground">{$t("Reports.pulse_spans")}</div>
      <div class="mt-1 font-mono text-lg font-bold tabular-nums">{pulse.totalSpans}</div>
    </div>
    <div class="rounded-lg border bg-background p-3">
      <div class="text-[11px] text-muted-foreground">{$t("Reports.pulse_errors")}</div>
      <div class="mt-1 font-mono text-lg font-bold tabular-nums text-destructive">{pulse.totalErrors} ({pulse.overallErrorRatePct}%)</div>
    </div>
    <div class="rounded-lg border bg-background p-3">
      <div class="text-[11px] text-muted-foreground">{$t("Reports.pulse_n_plus_one")}</div>
      <div class="mt-1 font-mono text-lg font-bold tabular-nums text-amber-600">{pulse.nPlusOneSuspects.length}</div>
    </div>
    <div class="rounded-lg border bg-background p-3">
      <div class="text-[11px] text-muted-foreground">{$t("Reports.pulse_queue_p95")}</div>
      <div class="mt-1 font-mono text-lg font-bold tabular-nums">{pulse.queueStats.p95Ms !== null ? `${pulse.queueStats.p95Ms} ms` : "—"}</div>
    </div>
  </div>

  <div class="grid gap-4 lg:grid-cols-3 text-xs">
    <div class="rounded-lg border bg-background p-3 space-y-2">
      <div class="flex items-center gap-1.5 font-semibold text-foreground">
        <Activity class="h-3.5 w-3.5 text-sky-600" />
        {$t("Reports.pulse_slow_ops")}
      </div>
      {#if pulse.slowOperations.length === 0}
        <p class="text-muted-foreground">{$t("Reports.pulse_empty")}</p>
      {:else}
        <div class="space-y-1.5">
          {#each pulse.slowOperations.slice(0, 5) as op (`${op.service}:${op.operation}`)}
            <div class="flex items-center justify-between gap-2 rounded border px-2 py-1.5">
              <div class="min-w-0">
                <div class="truncate font-mono text-[11px]" title={op.operation}>{op.operation}</div>
                <div class="text-[10px] text-muted-foreground">{op.service} · {op.count}x</div>
              </div>
              <div class="shrink-0 font-mono text-[11px] text-right">
                <div>p95: <strong>{op.p95Ms}ms</strong></div>
                <div class="text-[10px] text-muted-foreground">max: {op.maxMs}ms</div>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="rounded-lg border bg-background p-3 space-y-2">
      <div class="flex items-center gap-1.5 font-semibold text-foreground">
        <AlertTriangle class="h-3.5 w-3.5 text-destructive" />
        {$t("Reports.pulse_error_hotspots")}
      </div>
      {#if pulse.errorHotspots.length === 0}
        <p class="text-muted-foreground">{$t("Reports.pulse_no_errors")}</p>
      {:else}
        <div class="space-y-1.5">
          {#each pulse.errorHotspots.slice(0, 5) as err (`err:${err.service}:${err.operation}`)}
            <div class="rounded border border-destructive/30 bg-destructive/5 px-2 py-1.5 space-y-0.5">
              <div class="flex items-center justify-between gap-2 font-mono text-[11px]">
                <span class="truncate font-semibold">{err.operation}</span>
                <span class="shrink-0 text-destructive">{err.errorCount} ({err.errorRatePct}%)</span>
              </div>
              <div class="truncate text-[10px] text-muted-foreground" title={err.latestMessage}>{err.latestMessage}</div>
              {#if err.sampleTraceId}
                <a href={`/project/${encodeURIComponent(projectRef)}/logs?search=${encodeURIComponent(err.sampleTraceId)}`} class="text-[10px] font-mono text-brand hover:underline">
                  trace:{err.sampleTraceId.slice(0, 8)}
                </a>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="rounded-lg border bg-background p-3 space-y-2">
      <div class="flex items-center gap-1.5 font-semibold text-foreground">
        <Repeat class="h-3.5 w-3.5 text-amber-600" />
        {$t("Reports.pulse_n_plus_one_title")}
      </div>
      {#if pulse.nPlusOneSuspects.length === 0}
        <p class="text-muted-foreground">{$t("Reports.pulse_no_n_plus_one")}</p>
      {:else}
        <div class="space-y-1.5">
          {#each pulse.nPlusOneSuspects.slice(0, 5) as suspect (`n1:${suspect.traceId}:${suspect.operation}`)}
            <div class="rounded border border-amber-500/30 bg-amber-500/5 px-2 py-1.5 space-y-0.5">
              <div class="flex items-center justify-between gap-2 font-mono text-[11px]">
                <span class="truncate font-semibold">{suspect.operation}</span>
                <span class="shrink-0 text-amber-700 dark:text-amber-300">{suspect.repeatCount}x · {suspect.totalDurationMs}ms</span>
              </div>
              <a href={`/project/${encodeURIComponent(projectRef)}/logs?search=${encodeURIComponent(suspect.traceId)}`} class="text-[10px] font-mono text-brand hover:underline">
                trace:{suspect.traceId.slice(0, 8)}
              </a>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>
</section>
