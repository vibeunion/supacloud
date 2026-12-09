import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import {
  computeErrorFingerprint,
  normalizeErrorMessage,
  parseStackFrames,
} from "../../src/utils/error-fingerprint";
import { ErrorTrackingService } from "../../src/services/error-tracking.service";
import type { VictoriaLogRecord, VictoriaLogWrite } from "../../src/services/victorialogs.service";

function createErrorTrackingMockDb(alertConfig?: Record<string, unknown>) {
  const groups: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  const receipts: Array<Record<string, unknown>> = [];
  let seq = 1;

  const db = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?").replaceAll(/\s+/g, " ").trim();

    if (query.includes("SELECT config FROM projects")) {
      return alertConfig ? [{ config: { error_alerts: alertConfig } }] : [];
    }
    if (query.includes("FROM project_error_groups") && query.includes("fingerprint =")) {
      const ref = values[0];
      const fp = values[1];
      return groups.filter((g) => g.project_ref === ref && g.fingerprint === fp).slice(0, 1);
    }
    if (query.startsWith("INSERT INTO project_error_groups")) {
      const row = {
        id: `grp-${seq++}`,
        project_ref: values[0],
        fingerprint: values[1],
        source: values[2],
        service: values[3],
        error_type: values[4],
        title: values[5],
        culprit: values[6],
        status: "open",
        level: values[7],
        first_seen_at: values[8],
        last_seen_at: values[9],
        first_release: values[10],
        last_release: values[11],
        resolved_release: null,
        event_count: 1,
        affected_users_count: values[12],
        sample_trace_id: values[13],
        sample_stack: values[14],
        last_alerted_at: null,
      };
      groups.push(row);
      return [{ id: row.id, status: row.status, event_count: row.event_count }];
    }
    if (query.startsWith("UPDATE project_error_groups SET last_alerted_at")) {
      const g = groups.find((item) => item.id === values[0]);
      if (g) g.last_alerted_at = new Date().toISOString();
      return [];
    }
    if (query.startsWith("UPDATE project_error_groups SET status =")) {
      const groupId = values[6];
      const g = groups.find((item) => item.id === groupId);
      if (!g) return [];
      g.status = values[0];
      g.event_count = Number(g.event_count) + 1;
      g.last_release = values[3] ?? g.last_release;
      return [{ status: g.status, event_count: g.event_count }];
    }
    if (query.startsWith("INSERT INTO project_error_events")) {
      const row = {
        id: `evt-${seq++}`,
        project_ref: values[0],
        group_id: values[1],
        trace_id: values[2],
        request_id: values[3],
        release: values[4],
        environment: values[5],
        source: values[6],
        service: values[7],
        level: values[8],
        error_type: values[9],
        message: values[10],
      };
      events.push(row);
      return [{ id: row.id }];
    }
    if (query.startsWith("INSERT INTO project_error_alert_receipts")) {
      receipts.push({
        id: `rcpt-${seq++}`,
        project_ref: values[0],
        group_id: values[1],
        target: values[2],
        status: values[3],
      });
      return [];
    }
    return [];
  }) as unknown as SQL;

  return { db, groups, events, receipts };
}

describe("Lightweight Error Tracking", () => {
  test("normalizes volatile values, strips secrets, and produces stable fingerprints", () => {
    const stack = [
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "    at handleOrder (/app/functions/checkout/index.ts:42:15)",
      "    at node:internal/process/task_queues:95:5",
    ].join("\n");

    const frames = parseStackFrames(stack);
    expect(frames.length).toBe(2);
    expect(frames[0].in_app).toBe(true);
    expect(frames[1].in_app).toBe(false);

    const fp1 = computeErrorFingerprint({
      source: "edge_function",
      service: "checkout",
      errorType: "TypeError",
      message: "Order 550e8400-e29b-41d4-a716-446655440000 failed Bearer eyJhbGciOiJIUzI1NiJ9.abc.xyz at 2026-12-08T10:00:00Z",
      frames,
    });
    const fp2 = computeErrorFingerprint({
      source: "edge_function",
      service: "checkout",
      errorType: "TypeError",
      message: "Order 123e4567-e89b-12d3-a456-426614174000 failed Bearer secret_token_999 at 2026-12-09T11:22:33Z",
      frames,
    });

    expect(fp1.fingerprint).toBe(fp2.fingerprint);
    expect(fp1.title).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(normalizeErrorMessage("User alice@example.com failed 99999 times")).toBe("User <email> failed <num> times");
  });

  test("groups duplicate errors, reopens resolved issues on regression, and records alert receipts", async () => {
    const { db, groups, events, receipts } = createErrorTrackingMockDb({
      enabled: true,
      webhook_url: "https://alerts.example.com/hook",
      cooldown_seconds: 300,
      min_level: "error",
      notify_on_regression: true,
    });

    const forwardedLogs: VictoriaLogWrite[] = [];
    const webhookPayloads: Array<Record<string, unknown>> = [];

    const service = new ErrorTrackingService({
      db,
      logs: {
        ingest: async (batch) => { forwardedLogs.push(...batch); },
        queryProjectLogs: async () => [] as VictoriaLogRecord[],
      },
      egress: {
        fetch: async (_ref, _channel, _url, init) => {
          webhookPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response("ok", { status: 200 });
        },
      },
    });

    const first = await service.ingest("proj_x", {
      source: "edge_function",
      service: "billing",
      error_type: "PaymentError",
      message: "Gateway timeout for invoice 123456",
      trace_id: "trace-abc-1",
      release: "v1.0.0",
      user_id: "user_secret_1",
    });
    expect(first.is_new).toBe(true);
    expect(first.event_count).toBe(1);
    expect(first.alert_status).toBe("sent");
    expect(webhookPayloads[0]?.event).toBe("error.created");

    const second = await service.ingest("proj_x", {
      source: "edge_function",
      service: "billing",
      error_type: "PaymentError",
      message: "Gateway timeout for invoice 789012",
      trace_id: "trace-abc-2",
      release: "v1.0.0",
    });
    expect(second.is_new).toBe(false);
    expect(second.group_id).toBe(first.group_id);
    expect(second.event_count).toBe(2);

    // Simulate resolved group -> next event triggers regression reopen + alert
    groups[0].status = "resolved";
    const third = await service.ingest("proj_x", {
      source: "edge_function",
      service: "billing",
      error_type: "PaymentError",
      message: "Gateway timeout for invoice 345678",
      trace_id: "trace-abc-3",
      release: "v1.0.1",
    });
    expect(third.is_regression).toBe(true);
    expect(third.status).toBe("open");
    expect(third.alert_status).toBe("sent");
    expect(events.length).toBe(3);
    expect(receipts.length).toBe(2);
    expect(forwardedLogs.length).toBe(3);
  });

  test("aggregates error logs from VictoriaLogs cleanly", async () => {
    const { db, groups } = createErrorTrackingMockDb();
    const service = new ErrorTrackingService({
      db,
      logs: {
        ingest: async () => {},
        queryProjectLogs: async () => [
          {
            timestamp: "2026-12-08T12:00:00.000Z",
            event_message: "Unhandled promise rejection in worker",
            service: "functions",
            severity: "error",
            project_ref: "proj_x",
            release_id: "rel-42",
            metadata: { trace_id: "trace-from-vlogs" },
          },
          {
            timestamp: "2026-12-08T12:01:00.000Z",
            event_message: "Health check ok",
            service: "postrust",
            severity: "info",
            project_ref: "proj_x",
          },
        ],
      },
    });

    const synced = await service.syncFromVictoriaLogs("proj_x");
    expect(synced.scanned).toBe(2);
    expect(synced.grouped).toBe(1);
    expect(groups.length).toBe(1);
    expect(groups[0].sample_trace_id).toBe("trace-from-vlogs");
  });
});
