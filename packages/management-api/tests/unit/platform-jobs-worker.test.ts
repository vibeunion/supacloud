import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { InboundWebhookService } from "../../src/services/inbound-webhook.service";
import { ProjectAiGatewayService } from "../../src/services/project-ai-gateway.service";
import {
  SystemOpsValidationError,
  applySystemGarbageCollection,
  controlPlatformService,
  inspectSystemUpgrade,
  planSystemGarbageCollection,
  queryPlatformSystemLogs,
  sweepAutoRenewCertificates,
  triggerSystemUpgrade,
} from "../../src/services/system-auto-ops.service";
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
      uploadToStorage: async (_ref, _bucket, filePath) => {
        uploads.push(filePath);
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
      async (strings: TemplateStringsArray, ..._values: unknown[]): Promise<unknown[]> => {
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

  test("PlatformJobsWorker triggers periodic runAutoOpsSweep and surfaces non-zero counts", async () => {
    let autoSweeps = 0;
    const worker = new PlatformJobsWorker({
      processMediaBatch: async () => 0,
      processTabularBatch: async () => 0,
      dispatchWebhookBatch: async () => 0,
      runLifecycleSweep: async () => ({ projects_swept: 0 }),
      flushAuditSinks: async () => ({ events_exported: 0 }),
      runAutoOpsSweep: async () => {
        autoSweeps += 1;
        return {
          gc_deleted: 2,
          gc_freed_bytes: 4096,
          certs_renewed: 1,
          certs_failed: 0,
        };
      },
      slowSweepIntervalMs: 60_000,
      autoOpsSweepIntervalMs: 120_000,
    });

    const first = await worker.runTick(1_000);
    expect(first.auto_ops_gc_deleted).toBe(2);
    expect(first.auto_ops_certs_renewed).toBe(1);

    const second = await worker.runTick(50_000);
    expect(second.auto_ops_gc_deleted).toBe(0);
    expect(second.auto_ops_certs_renewed).toBe(0);

    const third = await worker.runTick(130_000);
    expect(third.auto_ops_gc_deleted).toBe(2);
    expect(autoSweeps).toBe(2);
  });
});

describe("system-auto-ops service (logs, service control, disk GC, ACME renewal, upgrade broker)", () => {
  test("queryPlatformSystemLogs redacts secrets, enforces unit allowlist, and falls back when primary log store fails", async () => {
    await expect(
      queryPlatformSystemLogs({ unit: "sshd" }),
    ).rejects.toBeInstanceOf(SystemOpsValidationError);

    const primaryRes = await queryPlatformSystemLogs(
      { service: "edge_runtime", limit: 10 },
      {
        queryVictoria: async (q) => [
          {
            id: "vlog-1",
            timestamp: "2026-12-13T00:00:00.000Z",
            event_message:
              "Authorization: Bearer secret-jwt-token-value units=" +
              (q.units ?? []).join(","),
            severity: "info",
            service: "edge_runtime",
            metadata: { _SYSTEMD_UNIT: "supacloud-edge-runtime.service" },
          },
        ],
      },
    );
    expect(primaryRes.backend).toBe("victorialogs");
    expect(primaryRes.result[0]?.event_message).not.toContain(
      "secret-jwt-token-value",
    );

    const fallbackRes = await queryPlatformSystemLogs(
      { unit: "gateway", search: "reload", limit: 5 },
      {
        queryVictoria: async () => {
          throw new Error("connection refused");
        },
        journalEnabled: true,
        runCommand: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            __REALTIME_TIMESTAMP: "1765584000000000",
            _SYSTEMD_UNIT: "supacloud-edge-gateway.service",
            PRIORITY: "6",
            MESSAGE: "Edge gateway reload completed",
          }),
          stderr: "",
        }),
      },
    );
    expect(fallbackRes.backend).toBe("journald");
    expect(fallbackRes.result.length).toBe(1);
    expect(fallbackRes.result[0]?.service).toBe("supacloud-edge-gateway");
  });

  test("controlPlatformService guards self-stop lockout, schedules detached self-restart, and handles embedded Edge Runtime", async () => {
    await expect(
      controlPlatformService("supacloud", "stop"),
    ).rejects.toMatchObject({
      code: "MANAGEMENT_STOP_FORBIDDEN",
      statusCode: 409,
    });

    let capturedCalls = 0;
    const selfRestart = await controlPlatformService("supacloud", "restart", {
      runCommand: async () => {
        capturedCalls += 1;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(selfRestart.mode).toBe("detached_systemd_timer");
    expect(selfRestart.scheduled).toBe(true);
    expect(capturedCalls).toBe(1);

    let stopped = 0;
    let started = 0;
    const edgeRestart = await controlPlatformService(
      "edge_runtime",
      "restart",
      {
        edgeRuntimeMode: "embedded",
        embeddedEdge: {
          stop: () => {
            stopped += 1;
          },
          start: async () => {
            started += 1;
          },
        },
      },
    );
    expect(edgeRestart.mode).toBe("embedded");
    expect(edgeRestart.active).toBe(true);
    expect(stopped).toBe(1);
    expect(started).toBe(1);
  });

  test("planSystemGarbageCollection & applySystemGarbageCollection tighten retention on low disk and enforce plan_sha256 CAS", async () => {
    const baseTmp = await mkdtemp(
      path.join(Bun.env.TMPDIR ?? ".", "supacloud-auto-gc-"),
    );
    try {
      const backupRoot = path.join(baseTmp, "backups");
      const runsRoot = path.join(baseTmp, "runs");
      const logsRoot = path.join(baseTmp, "logs");
      await mkdir(backupRoot, { recursive: true });
      await mkdir(runsRoot, { recursive: true });
      await mkdir(logsRoot, { recursive: true });

      const dirNewest = path.join(
        backupRoot,
        "supacloud-0.139.3-20261212T010000Z-tx1",
      );
      const dirMiddle = path.join(
        backupRoot,
        "supacloud-0.139.2-20261210T010000Z-tx2",
      );
      const dirOld = path.join(
        backupRoot,
        "supacloud-0.139.1-20261120T010000Z-tx3",
      );
      const dirActive = path.join(
        backupRoot,
        "supacloud-0.139.4-20261101T010000Z-tx4",
      );

      for (const [dir, status, finishedAt] of [
        [dirNewest, "committed", "2026-12-12T01:05:00Z"],
        [dirMiddle, "committed", "2026-12-10T01:05:00Z"],
        [dirOld, "rolled_back", "2026-11-20T01:05:00Z"],
        [dirActive, "in_progress", "2026-11-01T01:05:00Z"],
      ] as const) {
        await mkdir(dir, { recursive: true });
        await writeFile(
          path.join(dir, "transaction-status.json"),
          JSON.stringify({ status, finishedAt }),
        );
        await writeFile(path.join(dir, "payload.bin"), "x".repeat(256));
      }

      const oldRunUuid = "11111111-2222-4333-8444-555555555555";
      const freshRunUuid = "66666666-7777-4888-9999-aaaaaaaaaaaa";
      const oldStatusPath = path.join(runsRoot, `${oldRunUuid}.status`);
      const freshStatusPath = path.join(runsRoot, `${freshRunUuid}.status`);
      await writeFile(oldStatusPath, "SUCCEEDED\n");
      await writeFile(freshStatusPath, "SUCCEEDED\n");
      const oldDate = new Date("2026-11-15T00:00:00Z");
      const freshDate = new Date("2026-12-12T00:00:00Z");
      await utimes(oldStatusPath, oldDate, oldDate);
      await utimes(freshStatusPath, freshDate, freshDate);

      const nowMs = Date.parse("2026-12-13T00:00:00Z");
      const lowDiskPlan = await planSystemGarbageCollection(
        { policyMode: "auto" },
        {
          backupRoot,
          upgradeRunsRoot: runsRoot,
          upgradeLogRoot: logsRoot,
          nowMs,
          inspectDisk: async (_p, minDiskGb) => ({
            total_bytes: 50 * 1024 ** 3,
            available_bytes: 1 * 1024 ** 3,
            available_gb: 1,
            min_disk_gb: minDiskGb,
            low_disk_watermark: true,
          }),
        },
      );
      expect(lowDiskPlan.policy_tightened_by_low_disk).toBe(true);
      expect(lowDiskPlan.keep_latest).toBe(1);
      expect(lowDiskPlan.candidate_count).toBe(3);

      await expect(
        applySystemGarbageCollection(
          { expectedPlanSha256: "f".repeat(64), policyMode: "auto" },
          {
            backupRoot,
            upgradeRunsRoot: runsRoot,
            upgradeLogRoot: logsRoot,
            nowMs,
            acquireLock: () => ({ lockPath: "mem", release: () => {} }),
            inspectDisk: async (_p, minDiskGb) => ({
              total_bytes: 50 * 1024 ** 3,
              available_bytes: 1 * 1024 ** 3,
              available_gb: 1,
              min_disk_gb: minDiskGb,
              low_disk_watermark: true,
            }),
          },
        ),
      ).rejects.toMatchObject({
        code: "PLAN_SHA256_MISMATCH",
        statusCode: 409,
      });

      const applied = await applySystemGarbageCollection(
        {
          expectedPlanSha256: lowDiskPlan.plan_sha256,
          policyMode: "auto",
        },
        {
          backupRoot,
          upgradeRunsRoot: runsRoot,
          upgradeLogRoot: logsRoot,
          nowMs,
          acquireLock: () => ({ lockPath: "mem", release: () => {} }),
          inspectDisk: async (_p, minDiskGb) => ({
            total_bytes: 50 * 1024 ** 3,
            available_bytes: 1 * 1024 ** 3,
            available_gb: 1,
            min_disk_gb: minDiskGb,
            low_disk_watermark: true,
          }),
        },
      );
      expect(applied.deleted_count).toBe(3);
      expect(applied.freed_bytes).toBeGreaterThan(0);
    } finally {
      await rm(baseTmp, { recursive: true, force: true });
    }
  });

  test("sweepAutoRenewCertificates renews due Lego ACME certificates and skips fresh or non-Lego certs", async () => {
    const renewedRefs: string[] = [];
    const nowMs = Date.parse("2026-12-13T00:00:00Z");

    const sweep = await sweepAutoRenewCertificates({
      nowMs,
      listActiveProjects: async () => [
        {
          ref: "proj-due",
          status: "active",
          config: {
            certificate: {
              mode: "lego",
              status: "deployed",
              email: "ops@example.com",
              domains: ["api.example.com"],
              issued_at: "2026-10-01T00:00:00Z",
            },
          },
        },
        {
          ref: "proj-fresh",
          status: "active",
          config: {
            certificate: {
              mode: "lego",
              status: "deployed",
              email: "ops@example.com",
              domains: ["fresh.example.com"],
              issued_at: "2026-12-01T00:00:00Z",
            },
          },
        },
        {
          ref: "proj-custom",
          status: "active",
          config: {
            certificate: {
              mode: "custom",
              status: "deployed",
              domains: ["custom.example.com"],
            },
          },
        },
      ],
      renewProjectCert: async (ref) => {
        renewedRefs.push(ref);
        return { success: true };
      },
    });

    expect(sweep).toEqual({ checked: 2, due: 1, renewed: 1, failed: 0 });
    expect(renewedRefs).toEqual(["proj-due"]);
  });

  test("triggerSystemUpgrade & inspectSystemUpgrade stage detached broker transaction and project status", async () => {
    const baseTmp = await mkdtemp(
      path.join(Bun.env.TMPDIR ?? ".", "supacloud-auto-upg-"),
    );
    try {
      const stageRoot = path.join(baseTmp, "stage");
      const runRoot = path.join(baseTmp, "runs");
      const logRoot = path.join(baseTmp, "logs");
      const txId = "22222222-3333-4444-8555-666666666666";

      await expect(
        triggerSystemUpgrade(
          { version: "0.139.3", edgeRuntimeVersion: "0.139.3" },
          { edgeRuntimeMode: "embedded" },
        ),
      ).rejects.toMatchObject({
        code: "EXTERNAL_EDGE_MODE_REQUIRED",
        statusCode: 409,
      });

      const receipt = await triggerSystemUpgrade(
        {
          version: "v0.139.3",
          edgeRuntimeVersion: "0.139.3",
          githubProxy: "https://gh-proxy.example.com",
        },
        {
          edgeRuntimeMode: "external",
          stageRoot,
          runRoot,
          logRoot,
          transactionId: txId,
          acquireLock: () => ({ lockPath: "mem", release: () => {} }),
          runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        },
      );
      expect(receipt.transaction_id).toBe(txId);
      expect(receipt.target_version).toBe("0.139.3");
      expect(receipt.status).toBe("PREPARED");

      await writeFile(path.join(runRoot, `${txId}.status`), "SUCCEEDED\n");
      await writeFile(
        path.join(logRoot, `upgrade-${txId}.log`),
        "SUPACLOUD_CONTROL_PLANE_UPGRADE_SAFETY=ok\n",
      );

      const status = await inspectSystemUpgrade(txId, {
        runRoot,
        logRoot,
        runCommand: async () => ({
          exitCode: 0,
          stdout: "inactive\n",
          stderr: "",
        }),
      });
      expect(status.lifecycle).toBe("succeeded");
      expect(status.status).toBe("SUCCEEDED");
      expect(status.summary).toBe(
        "Verified control-plane upgrade transaction committed",
      );
    } finally {
      await rm(baseTmp, { recursive: true, force: true });
    }
  });
});
