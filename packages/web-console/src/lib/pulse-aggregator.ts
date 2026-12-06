import type { ProjectLogEntry } from "./project-logs";
import type { TaskRecord } from "./task-center";
import type { TraceGroup } from "./trace-waterfall";

export interface PulseSlowOperation {
  readonly operation: string;
  readonly service: string;
  readonly count: number;
  readonly errorCount: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface PulseErrorHotspot {
  readonly service: string;
  readonly operation: string;
  readonly errorCount: number;
  readonly totalCount: number;
  readonly errorRatePct: number;
  readonly latestMessage: string;
  readonly sampleTraceId?: string;
}

export interface PulseNPlusOneSuspect {
  readonly traceId: string;
  readonly operation: string;
  readonly service: string;
  readonly repeatCount: number;
  readonly totalDurationMs: number;
}

export interface ProjectPulseSummary {
  readonly totalSpans: number;
  readonly totalLogs: number;
  readonly totalErrors: number;
  readonly overallErrorRatePct: number;
  readonly slowOperations: readonly PulseSlowOperation[];
  readonly errorHotspots: readonly PulseErrorHotspot[];
  readonly nPlusOneSuspects: readonly PulseNPlusOneSuspect[];
  readonly queueStats: {
    readonly active: number;
    readonly failed: number;
    readonly p95Ms: number | null;
  };
}

function nearestRank(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.max(0, Math.min(sortedAsc.length - 1, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return Math.round(sortedAsc[idx]!);
}

/**
 * Laravel Pulse-style telemetry aggregator identifying slow routes/commands/queries,
 * error spikes, queue latency pressure, and suspected N+1 DB loops within a trace.
 */
export function computeProjectPulse(input: {
  readonly logs?: readonly ProjectLogEntry[];
  readonly traces?: readonly TraceGroup[];
  readonly tasks?: readonly TaskRecord[];
  readonly slowThresholdMs?: number;
  readonly nPlusOneThreshold?: number;
}): ProjectPulseSummary {
  const logs = input.logs ?? [];
  const traces = input.traces ?? [];
  const tasks = input.tasks ?? [];
  const slowThresholdMs = input.slowThresholdMs ?? 300;
  const nPlusOneThreshold = input.nPlusOneThreshold ?? 5;

  let totalSpans = 0;
  let totalErrors = 0;

  const opGroups = new Map<
    string,
    { service: string; operation: string; durations: number[]; errorCount: number; latestMessage: string; sampleTraceId?: string }
  >();
  const nPlusOneSuspects: PulseNPlusOneSuspect[] = [];

  for (const group of traces) {
    const repeatedCounts = new Map<string, { service: string; operation: string; count: number; durationMs: number }>();

    for (const span of group.spans) {
      totalSpans += 1;
      const isErr = span.severity === "error" || /\b5\d\d\b|error|exception|failed/i.test(span.rawMessage);
      if (isErr) totalErrors += 1;

      const opKey = `${span.service}::${span.name}`;
      let bucket = opGroups.get(opKey);
      if (!bucket) {
        bucket = {
          service: span.service,
          operation: span.name,
          durations: [],
          errorCount: 0,
          latestMessage: span.rawMessage,
          sampleTraceId: group.traceId,
        };
        opGroups.set(opKey, bucket);
      }
      bucket.durations.push(Math.max(0, span.durationMs));
      if (isErr) {
        bucket.errorCount += 1;
        bucket.latestMessage = span.rawMessage;
        bucket.sampleTraceId = group.traceId;
      }

      if (span.lane === "database" || span.lane === "api" || span.service === "database" || span.service === "postrust") {
        const rep = repeatedCounts.get(opKey) ?? { service: span.service, operation: span.name, count: 0, durationMs: 0 };
        rep.count += 1;
        rep.durationMs += Math.max(0, span.durationMs);
        repeatedCounts.set(opKey, rep);
      }
    }

    for (const rep of repeatedCounts.values()) {
      if (rep.count >= nPlusOneThreshold) {
        nPlusOneSuspects.push({
          traceId: group.traceId,
          operation: rep.operation,
          service: rep.service,
          repeatCount: rep.count,
          totalDurationMs: Math.round(rep.durationMs),
        });
      }
    }
  }

  for (const entry of logs) {
    if (entry.severity === "error") {
      totalErrors += 1;
      const key = `${entry.service}::log`;
      const bucket = opGroups.get(key) ?? {
        service: entry.service,
        operation: `${entry.service} error log`,
        durations: [],
        errorCount: 0,
        latestMessage: entry.event_message,
      };
      bucket.errorCount += 1;
      bucket.latestMessage = entry.event_message;
      opGroups.set(key, bucket);
    }
  }

  const slowOperations: PulseSlowOperation[] = [];
  const errorHotspots: PulseErrorHotspot[] = [];

  for (const bucket of opGroups.values()) {
    if (bucket.durations.length > 0) {
      const sorted = [...bucket.durations].sort((a, b) => a - b);
      const maxMs = Math.round(sorted[sorted.length - 1]!);
      const p95Ms = nearestRank(sorted, 95);
      if (maxMs >= slowThresholdMs || slowOperations.length < 10) {
        slowOperations.push({
          operation: bucket.operation,
          service: bucket.service,
          count: sorted.length,
          errorCount: bucket.errorCount,
          p50Ms: nearestRank(sorted, 50),
          p95Ms,
          maxMs,
        });
      }
    }
    if (bucket.errorCount > 0) {
      const total = Math.max(bucket.durations.length, bucket.errorCount);
      errorHotspots.push({
        service: bucket.service,
        operation: bucket.operation,
        errorCount: bucket.errorCount,
        totalCount: total,
        errorRatePct: Math.round((bucket.errorCount / total) * 1000) / 10,
        latestMessage: bucket.latestMessage.slice(0, 180),
        sampleTraceId: bucket.sampleTraceId,
      });
    }
  }

  slowOperations.sort((a, b) => b.p95Ms - a.p95Ms || b.maxMs - a.maxMs);
  errorHotspots.sort((a, b) => b.errorCount - a.errorCount || b.errorRatePct - a.errorRatePct);
  nPlusOneSuspects.sort((a, b) => b.repeatCount - a.repeatCount || b.totalDurationMs - a.totalDurationMs);

  let queueActive = 0;
  let queueFailed = 0;
  const queueDurations: number[] = [];
  for (const task of tasks) {
    if (["pending", "leased", "running", "retry_scheduled"].includes(task.status)) queueActive += 1;
    else if (task.status === "failed" || task.status === "dead_lettered") queueFailed += 1;
    if (task.completed_at) {
      const ms = Date.parse(task.completed_at) - Date.parse(task.created_at);
      if (Number.isFinite(ms)) queueDurations.push(Math.max(0, ms));
    }
  }
  queueDurations.sort((a, b) => a - b);

  const denominator = Math.max(1, totalSpans + logs.length);
  return {
    totalSpans,
    totalLogs: logs.length,
    totalErrors,
    overallErrorRatePct: Math.round((totalErrors / denominator) * 1000) / 10,
    slowOperations: slowOperations.slice(0, 10),
    errorHotspots: errorHotspots.slice(0, 10),
    nPlusOneSuspects: nPlusOneSuspects.slice(0, 10),
    queueStats: {
      active: queueActive,
      failed: queueFailed,
      p95Ms: queueDurations.length > 0 ? nearestRank(queueDurations, 95) : null,
    },
  };
}
