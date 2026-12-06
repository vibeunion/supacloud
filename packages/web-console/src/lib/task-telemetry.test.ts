import { expect, test } from "bun:test";
import type { TaskRecord } from "./task-center";
import { computeTaskTelemetry, formatTelemetryDuration } from "./task-telemetry";

function makeTask(id: string, status: TaskRecord["status"], offsetSec: number, durationMs: number | null): TaskRecord {
  const createdMs = Date.parse("2026-12-06T00:00:00.000Z") + offsetSec * 1000;
  return {
    id,
    project_ref: "demo",
    task_type: "edge_function",
    status,
    error: status === "failed" ? "boom" : null,
    function_slug: "worker",
    function_version: "1",
    attempt: 1,
    max_attempts: 3,
    created_at: new Date(createdMs).toISOString(),
    updated_at: new Date(createdMs + (durationMs ?? 0)).toISOString(),
    cancel_requested_at: null,
    cancellation_reason: null,
    lease_until: null,
    next_run_at: null,
    completed_at: durationMs !== null ? new Date(createdMs + durationMs).toISOString() : null,
  };
}

test("computeTaskTelemetry handles empty task lists cleanly", () => {
  const summary = computeTaskTelemetry([]);
  expect(summary.total).toBe(0);
  expect(summary.successRatePct).toBeNull();
  expect(summary.p50Ms).toBeNull();
  expect(summary.p95Ms).toBeNull();
  expect(summary.p99Ms).toBeNull();
  expect(summary.buckets).toHaveLength(12);
  expect(formatTelemetryDuration(null)).toBe("—");
});

test("computeTaskTelemetry calculates rates, nearest-rank latency percentiles, and 12 chronological buckets", () => {
  const tasks: TaskRecord[] = [
    makeTask("1", "succeeded", 0, 100),
    makeTask("2", "succeeded", 60, 200),
    makeTask("3", "succeeded", 120, 300),
    makeTask("4", "succeeded", 180, 400),
    makeTask("5", "failed", 240, 1500),
    makeTask("6", "running", 300, null),
  ];

  const summary = computeTaskTelemetry(tasks, 12);
  expect(summary.total).toBe(6);
  expect(summary.succeeded).toBe(4);
  expect(summary.failed).toBe(1);
  expect(summary.active).toBe(1);
  expect(summary.successRatePct).toBe(80);
  expect(summary.failureRatePct).toBe(20);
  expect(summary.p50Ms).toBe(300);
  expect(summary.p95Ms).toBe(1500);
  expect(summary.p99Ms).toBe(1500);
  expect(summary.avgMs).toBe(500);
  expect(summary.buckets.reduce((acc, b) => acc + b.total, 0)).toBe(6);
  expect(formatTelemetryDuration(300)).toBe("300 ms");
  expect(formatTelemetryDuration(1500)).toBe("1.50 s");
});
