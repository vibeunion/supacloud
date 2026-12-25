<script lang="ts">
  import { t } from "svelte-i18n";
  import { Activity, AlertCircle, Search, Sparkles } from "lucide-svelte";
  import type { TraceGroup, TraceSpanItem } from "$lib/trace-waterfall";

  let {
    groups,
    onSelectTraceFilter,
    onDiagnoseTrace,
  }: {
    groups: TraceGroup[];
    onSelectTraceFilter?: (traceId: string) => void;
    onDiagnoseTrace?: (group: TraceGroup) => void;
  } = $props();

  let selectedTraceId = $state<string | null>(null);
  let selectedSpan = $state<TraceSpanItem | null>(null);

  const activeGroup = $derived(
    groups.find((g) => g.traceId === selectedTraceId) ?? groups[0] ?? null,
  );

  function laneClass(lane: TraceSpanItem["lane"]): string {
    switch (lane) {
      case "gateway":
        return "bg-blue-500";
      case "functions":
        return "bg-violet-500";
      case "command":
        return "bg-emerald-500";
      case "pgmq":
        return "bg-amber-500";
      case "database":
        return "bg-cyan-500";
      case "auth":
        return "bg-indigo-500";
      default:
        return "bg-slate-500";
    }
  }
</script>

{#if groups.length === 0}
  <div class="flex min-h-72 flex-col items-center justify-center gap-2 p-8 text-center text-muted-foreground">
    <Activity class="h-8 w-8 opacity-30" />
    <p class="text-sm font-medium">{$t("TraceWaterfall.empty_title")}</p>
    <p class="max-w-md text-xs">{$t("TraceWaterfall.empty_hint")}</p>
  </div>
{:else}
  <div class="grid min-h-96 divide-y lg:grid-cols-[260px_minmax(0,1fr)] lg:divide-x lg:divide-y-0">
    <div class="divide-y overflow-y-auto">
      {#each groups as group (group.traceId)}
        <button
          type="button"
          onclick={() => { selectedTraceId = group.traceId; selectedSpan = group.spans[0] ?? null; }}
          class="block w-full px-3.5 py-2.5 text-left text-xs transition-colors {activeGroup?.traceId === group.traceId ? 'bg-primary/10' : 'hover:bg-muted/40'}"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="truncate font-mono font-semibold text-foreground">{group.traceId.slice(0, 16)}…</span>
            <span class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">{group.totalDurationMs} ms</span>
          </div>
          <div class="mt-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>{group.spanCount} {$t("TraceWaterfall.spans")}</span>
            <div class="flex items-center gap-1">
              {#if group.hasErrors}<AlertCircle class="h-3 w-3 text-destructive" />{/if}
              <span>{group.services.slice(0, 2).join(" → ")}</span>
            </div>
          </div>
        </button>
      {/each}
    </div>

    {#if activeGroup}
      <div class="flex flex-col justify-between p-4 space-y-4">
        <div class="space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b pb-2.5">
            <div class="min-w-0">
              <div class="font-mono text-xs font-semibold break-all">trace_id: {activeGroup.traceId}</div>
              <div class="text-[11px] text-muted-foreground">
                {new Date(activeGroup.startedAt).toLocaleString()} · {activeGroup.totalDurationMs} ms · {activeGroup.spanCount} {$t("TraceWaterfall.spans")}
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              {#if onDiagnoseTrace}
                <button
                  type="button"
                  onclick={() => onDiagnoseTrace(activeGroup)}
                  class="inline-flex items-center gap-1 rounded border border-primary/30 bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary hover:bg-primary/20"
                >
                  <Sparkles class="h-3 w-3" />
                  {$t("TraceWaterfall.diagnose_with_ai")}
                </button>
              {/if}
              {#if onSelectTraceFilter}
                <button
                  type="button"
                  onclick={() => onSelectTraceFilter(activeGroup.traceId)}
                  class="inline-flex items-center gap-1 rounded border bg-background px-2.5 py-1 text-xs font-medium hover:bg-muted"
                >
                  <Search class="h-3 w-3" />
                  {$t("TraceWaterfall.filter_trace")}
                </button>
              {/if}
            </div>
          </div>

          <div class="space-y-2">
            {#each activeGroup.spans as span (span.id)}
              <button
                type="button"
                onclick={() => { selectedSpan = span; }}
                class="grid w-full grid-cols-[minmax(140px,220px)_minmax(0,1fr)_72px] items-center gap-3 rounded px-2 py-1.5 text-left text-xs transition-colors {selectedSpan?.id === span.id ? 'bg-muted/70' : 'hover:bg-muted/30'}"
              >
                <div class="min-w-0 truncate" style:padding-left="{span.depth * 12}px">
                  <span class="mr-1.5 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase">{span.service}</span>
                  <span class="font-mono text-[11px]">{span.name}</span>
                </div>
                <div class="relative h-4 rounded bg-muted/50 overflow-hidden">
                  <div
                    class="absolute top-0.5 bottom-0.5 rounded {span.severity === 'error' ? 'bg-destructive' : laneClass(span.lane)}"
                    style:left="{span.leftPercent}%"
                    style:width="{span.widthPercent}%"
                  ></div>
                </div>
                <div class="text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                  {span.durationMs} ms
                </div>
              </button>
            {/each}
          </div>
        </div>

        {#if selectedSpan}
          <div class="rounded-lg border bg-zinc-950 p-3 text-xs text-zinc-100 space-y-1.5">
            <div class="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-zinc-400">
              <span>span: {selectedSpan.spanId} {selectedSpan.parentSpanId ? `← ${selectedSpan.parentSpanId}` : "(root)"}</span>
              <span>+{selectedSpan.offsetMs} ms · {selectedSpan.durationMs} ms</span>
            </div>
            <pre class="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px]">{selectedSpan.rawMessage}</pre>
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/if}
