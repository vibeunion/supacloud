import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { InboundWebhookService } from "../../src/services/inbound-webhook.service";
import { ProjectAiGatewayService } from "../../src/services/project-ai-gateway.service";
import { TabularTransferService } from "../../src/services/tabular-transfer.service";
import { AppError } from "../../src/utils/errors";
import { PlatformJobsWorker } from "../../src/workers/platform-jobs.worker";

function makeProject(configPatch: Record<string, unknown> = {}): Project {
  return {
    id: "proj-worker-1",
    ref: "proj-worker",
    organization_id: null,
    name: "Worker Project",
    db_name: "supa_worker",
    db_user: "supa_worker",
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: configPatch,
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("PlatformJobsWorker, async tabular/webhook drain & AI-Metering bridge", () => {
  test("PlatformJobsWorker.runTick drains all fast queues and throttles slow sweeps", async () => {
    let sweeps = 0;
    let flushes = 0;
    const worker = new PlatformJobsWorker({
      processMediaBatch: async () => 2,
      processTabularBatch: async () => 1,
      dispatchWebhookBatch: async () => 3,
      runLifecycleSweep: async () => {
        sweeps += 1;
        return { projects_swept: 1 };
      },
      flushAuditSinks: async () => {
        flushes += 1;
        return { events_exported: 5 };
      },
      slowSweepIntervalMs: 60_000,
    });

    const first = await worker.runTick(1_000);
    expect(first).toEqual({
      media_processed: 2,
      tabular_processed: 1,
      webhooks_dispatched: 3,
      lifecycle_swept_projects: 1,
      audit_sinks_exported: 5,
    });

    const second = await worker.runTick(10_000);
    expect(second).toEqual({
      media_processed: 2,
      tabular_processed: 1,
      webhooks_dispatched: 3,
      lifecycle_swept_projects: 0,
      audit_sinks_exported: 0,
    });

    const third = await worker.runTick(70_000);
    expect(third.lifecycle_swept_projects).toBe(1);
    expect(sweeps).toBe(2);
    expect(flushes).toBe(2);
  });

  test("TabularTransferService async mode enqueues and processes queued export job", async () => {
    const jobs = new Map<string, Record<string, unknown>>();
    const uploads: string[] = [];

    const db = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
        const q = strings.join("?");
        if (q.includes("INSERT INTO project_tabular_jobs")) {
          const isQueued = q.includes("'queued'");
          const id = String(values[0]);
          const row: Record<string, unknown> = isQueued
            ? {
                id,
                project_ref: values[1],
                direction: "export",
                format: values[2],
                schema_name: values[3],
                table_name: values[4],
                status: "queued",
                storage_bucket: values[5],
                storage_path: values[6],
                row_count: 0,
                error_count: 0,
                errors: [],
                options: JSON.parse(String(values[7])),
                error_message: null,
                created_at: "2026-06-01T00:00:00Z",
                updated_at: "2026-06-01T00:00:00Z",
                completed_at: null,
              }
            : {
                id,
                project_ref: values[1],
                direction: "export",
                format: values[2],
                schema_name: values[3],
                table_name: values[4],
                status: "succeeded",
                storage_bucket: values[5],
                storage_path: values[6],
                row_count: values[7],
                error_count: 0,
                errors: [],
                options: JSON.parse(String(values[8])),
                error_message: null,
                created_at: "2026-06-01T00:00:00Z",
                updated_at: "2026-06-01T00:00:00Z",
                completed_at: "2026-06-01T00:00:00Z",
              };
          jobs.set(id, row);
          return [row];
        }
        if (q.includes("UPDATE project_tabular_jobs")) {
          const id = String(values[values.length - 1]);
          const row = jobs.get(id);
          if (row && !q.includes("status = 'running'")) {
            row["status"] = values[0];
            row["row_count"] = values[1];
          }
          return row ? [row] : [];
        }
        if (q.includes("FROM project_tabular_jobs") && q.includes("status = 'queued'")) {
          return [...jobs.values()].filter((j) => j["status"] === "queued");
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const tenantDb = Object.assign(async () => [], {
      unsafe: async () => [{ id: 1, name: "Acme" }],
    }) as unknown as SQL;

    const svc = new TabularTransferService({
      db,
      findProject: async () => makeProject(),
      getTenantDb: async () => tenantDb,
      uploadToStorage: async (_ref, _bucket, path) => {
        uploads.push(path);
        return true;
      },
    });

    const queued = await svc.exportTable("proj-worker", {
      table: "orgs",
      format: "csv",
      bucket: "exports",
      path: "orgs.csv",
      async: true,
    });
    expect(queued.status).toBe("queued");

    const claimed = await svc.claimNextQueuedJobs(4);
    expect(claimed.length).toBe(1);
    const done = await svc.processQueuedJob(claimed[0]!);
    expect(done.status).toBe("succeeded");
    expect(done.row_count).toBe(1);
    expect(uploads).toEqual(["orgs.csv"]);
  });

  test("InboundWebhookService dispatches queued events to target Edge Function and marks dispatched", async () => {
    const dispatchedCalls: Array<{ url: string; eventId: string | null }> = [];
    const updates: string[] = [];

    const db = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
        const q = strings.join("?");
        if (q.includes("UPDATE project_inbound_webhook_events")) {
          updates.push(q.includes("'dispatched'") ? "dispatched" : "failed");
          return [];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const svc = new InboundWebhookService({
      db,
      edgeFunctionBaseUrl: "http://edge-runtime.local",
      dispatchFetch: async (url, init) => {
        const headers = new Headers(init.headers);
        dispatchedCalls.push({ url, eventId: headers.get("x-supacloud-inbound-event-id") });
        return new Response("ok", { status: 200 });
      },
    });

    const res = await svc.dispatchQueuedEvent({
      id: "inwevt_1",
      project_ref: "proj-worker",
      endpoint_id: "inwep_1",
      provider: "stripe",
      external_event_id: "evt_123",
      event_type: "invoice.paid",
      headers: {},
      raw_body: '{"id":"evt_123"}',
      payload: { id: "evt_123" },
      signature_valid: true,
      status: "queued",
      error_message: null,
      received_at: "2026-06-01T00:00:00Z",
      processed_at: null,
      target_function: "stripe-handler",
    });

    expect(res).toEqual({ dispatched: true, status: 200 });
    expect(dispatchedCalls).toEqual([
      { url: "http://edge-runtime.local/proj-worker/stripe-handler", eventId: "inwevt_1" },
    ]);
    expect(updates).toEqual(["dispatched"]);
  });

  test("AI Gateway enforces metering_feature_key quota and auto-records subject token usage", async () => {
    const recordedMetering: Array<{ subject_id: string; feature_key: string; quantity: number }> = [];
    let allowSubject = true;

    const fakeDb = Object.assign(
      async (strings: TemplateStringsArray) => {
        if (strings.join("?").includes("COUNT(*)::int AS count")) return [{ count: 0 }];
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const gateway = new ProjectAiGatewayService({
      db: fakeDb,
      readSecret: async () => "sk-test",
      evaluateEgress: async (_ref, url) => ({ url, bypassAllowed: true }),
      recordUsage: async () => true,
      summarizeUsage: async (ref) => ({
        project_ref: ref,
        daily: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
        monthly: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
      }),
      findProject: async () =>
        makeProject({
          ai_gateway: {
            enabled: true,
            default_provider: "openai",
            default_model: "gpt-4o-mini",
            metering_feature_key: "ai_tokens",
            metering_enforce_entitlement: true,
            providers: {
              openai: { kind: "openai", base_url: "https://api.openai.com/v1" },
            },
          },
        }),
      checkMeteringEntitlement: async () => ({
        allowed: allowSubject,
        limit: 1000,
        remaining: allowSubject ? 500 : 0,
      }),
      recordMeteringUsage: async (_ref, ev) => {
        recordedMetering.push({
          subject_id: ev.subject_id,
          feature_key: ev.feature_key,
          quantity: ev.quantity,
        });
        return {};
      },
      fetcher: (async () =>
        Response.json({
          id: "cmpl_meter",
          usage: { prompt_tokens: 15, completion_tokens: 25, total_tokens: 40 },
          choices: [{ message: { role: "assistant", content: "ok" } }],
        })) as typeof fetch,
    });

    const okRes = await gateway.chatCompletions("proj-worker", {
      subject_id: "org_acme",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(okRes.status).toBe(200);
    expect(recordedMetering).toEqual([
      { subject_id: "org_acme", feature_key: "ai_tokens", quantity: 40 },
    ]);

    allowSubject = false;
    await expect(
      gateway.chatCompletions("proj-worker", {
        subject_id: "org_acme",
        messages: [{ role: "user", content: "hi again" }],
      }),
    ).rejects.toBeInstanceOf(AppError);
  });
});
