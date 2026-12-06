import type { TaskRecord } from "./task-center";

export interface TaskTelemetryBucket {
  readonly label: string;
  readonly succeeded: number;
  readonly failed: number;
  readonly active: number;
  readonly total: number;
}

export interface TaskTelemetrySummary {
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly active: number;
  readonly successRatePct: number | null;
  readonly failureRatePct: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
  readonly avgMs: number | null;
  readonly buckets: readonly TaskTelemetryBucket[];
}

const ACTIVE_STATUSES = new Set(["pending", "leased", "running", "retry_scheduled"]);
const FAILED_STATUSES = new Set(["failed", "dead_lettered"]);

function nearestRankPercentile(sortedAsc: readonly number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const rank = Math.max(0, Math.min(sortedAsc.length - 1, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return Math.round(sortedAsc[rank]!);
}

export function formatTelemetryDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  return `${(ms / 60_000).toFixed(1)} m`;
}

export function computeTaskTelemetry(
  tasks: readonly TaskRecord[],
  bucketCount = 12,
): TaskTelemetrySummary {
  const safeBuckets = Math.max(1, Math.min(48, Math.floor(bucketCount)));
  let succeeded = 0;
  let failed = 0;
  let active = 0;
  let terminal = 0;
  const durationsMs: number[] = [];
  const timestamps: Array<{ ms: number; kind: "succeeded" | "failed" | "active" }> = [];

  for (const task of tasks) {
    let kind: "succeeded" | "failed" | "active" = "active";
    if (task.status === "succeeded") {
      succeeded += 1;
      terminal += 1;
      kind = "succeeded";
    } else if (FAILED_STATUSES.has(task.status)) {
      failed += 1;
      terminal += 1;
      kind = "failed";
    } else if (task.status === "cancelled") {
      terminal += 1;
      kind = "failed";
    } else if (ACTIVE_STATUSES.has(task.status)) {
      active += 1;
      kind = "active";
    }

    const createdMs = Date.parse(task.created_at);
    const completedMs = task.completed_at ? Date.parse(task.completed_at) : Number.NaN;
    if (Number.isFinite(createdMs) && Number.isFinite(completedMs)) {
      durationsMs.push(Math.max(0, completedMs - createdMs));
    }
    if (Number.isFinite(createdMs)) {
      timestamps.push({ ms: createdMs, kind });
    }
  }

  durationsMs.sort((a, b) => a - b);
  const avgMs =
    durationsMs.length > 0
      ? Math.round(durationsMs.reduce((acc, v) => acc + v, 0) / durationsMs.length)
      : null;

  const successRatePct = terminal > 0 ? Math.round((succeeded / terminal) * 1000) / 10 : null;
  const failureRatePct = terminal > 0 ? Math.round((failed / terminal) * 1000) / 10 : null;

  const buckets: Array<{ label: string; succeeded: number; failed: number; active: number; total: number }> = [];
  if (timestamps.length === 0) {
    for (let i = 0; i < safeBuckets; i += 1) {
      buckets.push({ label: `#${i + 1}`, succeeded: 0, failed: 0, active: 0, total: 0 });
    }
  } else {
    let minMs = timestamps[0]!.ms;
    let maxMs = timestamps[0]!.ms;
    for (const entry of timestamps) {
      if (entry.ms < minMs) minMs = entry.ms;
      if (entry.ms > maxMs) maxMs = entry.ms;
    }
    const span = Math.max(1, maxMs - minMs + 1);
    for (let i = 0; i < safeBuckets; i += 1) {
      const bucketStart = minMs + Math.floor((span * i) / safeBuckets);
      buckets.push({
        label: new Date(bucketStart).toISOString().slice(11, 16),
        succeeded: 0,
        failed: 0,
        active: 0,
        total: 0,
      });
    }
    for (const entry of timestamps) {
      const idx = Math.min(safeBuckets - 1, Math.floor(((entry.ms - minMs) / span) * safeBuckets));
      const target = buckets[idx]!;
      target[entry.kind] += 1;
      target.total += 1;
    }
  }

  return {
    total: tasks.length,
    succeeded,
    failed,
    active,
    successRatePct,
    failureRatePct,
    p50Ms: nearestRankPercentile(durationsMs, 50),
    p95Ms: nearestRankPercentile(durationsMs, 95),
    p99Ms: nearestRankPercentile(durationsMs, 99),
    avgMs,
    buckets,
  };
}
