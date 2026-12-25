<script lang="ts">
  import { t } from "svelte-i18n";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";

  interface TelemetryBucket {
    label: string;
    total: number;
    succeeded: number;
    failed: number;
    active: number;
  }

  let {
    taskSummary,
    telemetry,
    telemetryPeak,
    formatTelemetryDuration,
  }: {
    taskSummary: { total: number; active: number; failed: number; succeeded: number };
    telemetry: {
      successRatePct: number | null;
      failureRatePct: number | null;
      p50Ms: number | null;
      p95Ms: number | null;
      p99Ms: number | null;
      avgMs: number | null;
      buckets: readonly TelemetryBucket[];
    };
    telemetryPeak: number;
    formatTelemetryDuration: (ms: number | null) => string;
  } = $props();
</script>

<div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
  <DataPanel>
    <div class="text-xs text-muted-foreground">{$t("TaskCenter.summary_total")}</div>
    <div class="mt-1 text-xl font-semibold tabular-nums">{taskSummary.total}</div>
  </DataPanel>
  <DataPanel>
    <div class="text-xs text-muted-foreground">{$t("TaskCenter.summary_active")}</div>
    <div class="mt-1 text-xl font-semibold tabular-nums text-primary">{taskSummary.active}</div>
  </DataPanel>
  <DataPanel>
    <div class="text-xs text-muted-foreground">{$t("TaskCenter.summary_failed")}</div>
    <div class="mt-1 text-xl font-semibold tabular-nums text-destructive">{taskSummary.failed}</div>
  </DataPanel>
  <DataPanel>
    <div class="text-xs text-muted-foreground">{$t("TaskCenter.summary_succeeded")}</div>
    <div class="mt-1 text-xl font-semibold tabular-nums text-primary">{taskSummary.succeeded}</div>
  </DataPanel>
</div>

<DataPanel>
  <div class="mb-2.5 flex flex-wrap items-center justify-between gap-2">
    <span class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{$t("TaskCenter.horizon_title")}</span>
    <div class="flex flex-wrap items-center gap-3 font-mono text-xs tabular-nums">
      <span>
        {$t("TaskCenter.horizon_success_rate")}:
        <strong class="text-primary">{telemetry.successRatePct !== null ? `${telemetry.successRatePct}%` : "—"}</strong>
      </span>
      <span>
        {$t("TaskCenter.horizon_failure_rate")}:
        <strong class="text-destructive">{telemetry.failureRatePct !== null ? `${telemetry.failureRatePct}%` : "—"}</strong>
      </span>
      <span>
        {$t("TaskCenter.horizon_latency_percentiles")}:
        <strong class="text-foreground">p50 {formatTelemetryDuration(telemetry.p50Ms)}</strong> ·
        <strong class="text-foreground">p95 {formatTelemetryDuration(telemetry.p95Ms)}</strong> ·
        <strong class="text-foreground">p99 {formatTelemetryDuration(telemetry.p99Ms)}</strong>
      </span>
    </div>
  </div>
  <div class="space-y-1">
    <div class="flex items-center justify-between text-[11px] text-muted-foreground">
      <span>{$t("TaskCenter.horizon_throughput")}</span>
      {#if telemetry.avgMs === null}
        <span>{$t("TaskCenter.horizon_no_latency")}</span>
      {/if}
    </div>
    <div class="flex h-10 items-end gap-1 rounded-md border bg-muted/20 px-2 py-1.5" role="img" aria-label={$t("TaskCenter.horizon_throughput")}>
      {#each telemetry.buckets as bucket, idx (`bucket-${idx}`)}
        {let totalHeightPct = $derived(bucket.total > 0 ? Math.max(12, Math.round((bucket.total / telemetryPeak) * 100)) : 4)}
        <div
          class="flex h-full flex-1 flex-col justify-end overflow-hidden rounded-xs bg-muted/50"
          title={`${bucket.label} UTC · ok:${bucket.succeeded} err:${bucket.failed} active:${bucket.active}`}
        >
          {#if bucket.total > 0}
            <div class="flex w-full flex-col justify-end" style="height: {totalHeightPct}%;">
              {#if bucket.failed > 0}
                <div class="w-full bg-destructive" style="height: {Math.round((bucket.failed / bucket.total) * 100)}%;"></div>
              {/if}
              {#if bucket.active > 0}
                <div class="w-full bg-amber-500" style="height: {Math.round((bucket.active / bucket.total) * 100)}%;"></div>
              {/if}
              {#if bucket.succeeded > 0}
                <div class="w-full flex-1 bg-primary"></div>
              {/if}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  </div>
</DataPanel>
