<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { untrack } from "svelte";
  import { t } from "svelte-i18n";
  import { RefreshCw } from "lucide-svelte";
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
    untrack(() => {
      revision += 1;
    });
  }
</script>

<DataPanel title={$t("Reports.pulse_title")} description={$t("Reports.pulse_subtitle")}>
  {#snippet actions()}
    <Button variant="outline" size="sm" type="button" onclick={refresh} disabled={loadState === "loading"}>
      <RefreshCw class="h-3.5 w-3.5 {loadState === 'loading' ? 'animate-spin' : ''}" />
      {$t("Common.refresh")}
    </Button>
  {/snippet}

  <div class="space-y-4">
    <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <MetricBlock label={$t("Reports.pulse_spans")} value={pulse.totalSpans} loading={loadState === "loading"} />
      <MetricBlock
        label={$t("Reports.pulse_errors")}
        value={`${pulse.totalErrors} (${pulse.overallErrorRatePct}%)`}
        trendTone={pulse.totalErrors > 0 ? "negative" : "positive"}
        loading={loadState === "loading"}
      />
      <MetricBlock
        label={$t("Reports.pulse_n_plus_one")}
        value={pulse.nPlusOneSuspects.length}
        trendTone={pulse.nPlusOneSuspects.length > 0 ? "warning" : "neutral"}
        loading={loadState === "loading"}
      />
      <MetricBlock
        label={$t("Reports.pulse_queue_p95")}
        value={pulse.queueStats.p95Ms !== null ? `${pulse.queueStats.p95Ms} ms` : "—"}
        loading={loadState === "loading"}
      />
    </div>

    <div class="grid gap-4 text-xs lg:grid-cols-3">
      <DataPanel title={$t("Reports.pulse_slow_ops")} padding="compact" headingLevel="h3">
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
                <div class="shrink-0 text-right font-mono text-[11px]">
                  <div>p95: <strong>{op.p95Ms}ms</strong></div>
                  <div class="text-[10px] text-muted-foreground">max: {op.maxMs}ms</div>
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </DataPanel>

      <DataPanel title={$t("Reports.pulse_error_hotspots")} padding="compact" headingLevel="h3">
        {#if pulse.errorHotspots.length === 0}
          <p class="text-muted-foreground">{$t("Reports.pulse_no_errors")}</p>
        {:else}
          <div class="space-y-1.5">
            {#each pulse.errorHotspots.slice(0, 5) as err (`err:${err.service}:${err.operation}`)}
              <div class="space-y-0.5 rounded border border-destructive/30 bg-destructive/5 px-2 py-1.5">
                <div class="flex items-center justify-between gap-2 font-mono text-[11px]">
                  <span class="truncate font-semibold">{err.operation}</span>
                  <span class="shrink-0 text-destructive">{err.errorCount} ({err.errorRatePct}%)</span>
                </div>
                <div class="truncate text-[10px] text-muted-foreground" title={err.latestMessage}>{err.latestMessage}</div>
                {#if err.sampleTraceId}
                  <a
                    href={`/project/${encodeURIComponent(projectRef)}/logs?search=${encodeURIComponent(err.sampleTraceId)}`}
                    class="font-mono text-[10px] text-primary hover:underline"
                  >
                    trace:{err.sampleTraceId.slice(0, 8)}
                  </a>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
      </DataPanel>

      <DataPanel title={$t("Reports.pulse_n_plus_one_title")} padding="compact" headingLevel="h3">
        {#if pulse.nPlusOneSuspects.length === 0}
          <p class="text-muted-foreground">{$t("Reports.pulse_no_n_plus_one")}</p>
        {:else}
          <div class="space-y-1.5">
            {#each pulse.nPlusOneSuspects.slice(0, 5) as suspect (`n1:${suspect.traceId}:${suspect.operation}`)}
              <div class="space-y-0.5 rounded border border-border bg-muted/30 px-2 py-1.5">
                <div class="flex items-center justify-between gap-2 font-mono text-[11px]">
                  <span class="truncate font-semibold">{suspect.operation}</span>
                  <span class="shrink-0 text-muted-foreground">{suspect.repeatCount}x · {suspect.totalDurationMs}ms</span>
                </div>
                <a
                  href={`/project/${encodeURIComponent(projectRef)}/logs?search=${encodeURIComponent(suspect.traceId)}`}
                  class="font-mono text-[10px] text-primary hover:underline"
                >
                  trace:{suspect.traceId.slice(0, 8)}
                </a>
              </div>
            {/each}
          </div>
        {/if}
      </DataPanel>
    </div>
  </div>
</DataPanel>
