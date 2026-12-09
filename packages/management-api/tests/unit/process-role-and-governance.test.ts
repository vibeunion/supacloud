import { afterEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectAiRoutes } from "../../src/routes/project-ai";
import { createProjectBrowserRoutes } from "../../src/routes/project-browser";
import { createProjectDocumentRoutes } from "../../src/routes/project-documents";
import { createProjectMediaPipelineRoutes } from "../../src/routes/project-media-pipeline";
import { createProjectNotificationRoutes } from "../../src/routes/project-notifications";
import { createProjectPlatformGovernanceRoutes } from "../../src/routes/project-platform-governance";
import {
  getActiveProcessRole,
  getProcessRoleCapabilities,
  isServerStartupInvocation,
  resolveManagementProcessRole,
  setActiveProcessRole,
  startWorkerHealthServer,
  type WorkerHealthServerHandle,
} from "../../src/runtime/process-role";
import {
  PlatformCircuitBreaker,
  PlatformGovernanceService,
  type DailyCapabilityUsageRow,
} from "../../src/services/platform-governance.service";
import { AppError } from "../../src/utils/errors";

function makeProject(ref = "proj-gov"): Project {
  return {
    id: `${ref}-id`,
    ref,
    organization_id: null,
    name: ref,
    db_name: `supa_${ref}`,
    db_user: `supa_${ref}`,
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: {
      ai_gateway: {
        redact_pii: true,
        metering_feature_key: "ai_tokens",
        metering_enforce_entitlement: true,
      },
      storage_postprocess: {
        auto_ingest_search_collection: "assets",
      },
    },
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

function createMockGovernanceDb() {
  const policies = new Map<string, {
    project_ref: string;
    paused: boolean;
    pause_reason: string | null;
    capabilities: Record<string, Record<string, unknown>>;
    updated_at: string;
  }>();
  const dailyUsage = new Map<string, DailyCapabilityUsageRow>();
  const mediaJobs = new Map<string, {
    id: string;
    project_ref: string;
    source_bucket: string;
    source_path: string;
    status: string;
    error_message: string | null;
    updated_at: string;
  }>([
    ["media-job-1", {
      id: "media-job-1",
      project_ref: "proj-gov",
      source_bucket: "uploads",
      source_path: "video.mp4",
      status: "failed",
      error_message: "ffmpeg exited 1",
      updated_at: "2026-12-08T10:00:00.000Z",
    }],
  ]);
  const tabularJobs = new Map<string, {
    id: string;
    project_ref: string;
    direction: string;
    schema_name: string;
    table_name: string;
    format: string;
    status: string;
    error_message: string | null;
    updated_at: string;
  }>([
    ["tab-job-1", {
      id: "tab-job-1",
      project_ref: "proj-gov",
      direction: "import",
      schema_name: "public",
      table_name: "orders",
      format: "csv",
      status: "failed",
      error_message: "column mismatch",
      updated_at: "2026-12-08T10:05:00.000Z",
    }],
  ]);
  const webhookEvents = [
    {
      id: "evt-1",
      project_ref: "proj-gov",
      provider: "stripe",
      event_type: "invoice.paid",
      status: "failed",
      error_message: "upstream 502",
      received_at: "2026-12-08T10:10:00.000Z",
    },
  ];
  const replayedWebhooks: string[] = [];

  const sqlFn = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim();

    if (query.includes("FROM project_platform_governance") && query.startsWith("SELECT")) {
      const ref = String(values[0]);
      const row = policies.get(ref);
      return Promise.resolve(row ? [row] : []);
    }

    if (query.includes("INSERT INTO project_platform_governance")) {
      const projectRef = String(values[0]);
      const paused = Boolean(values[1]);
      const pauseReason = values[2] === null || values[2] === undefined ? null : String(values[2]);
      const capabilitiesRaw = values[3];
      const capabilities = typeof capabilitiesRaw === "string"
        ? (JSON.parse(capabilitiesRaw) as Record<string, Record<string, unknown>>)
        : ((capabilitiesRaw as Record<string, Record<string, unknown>>) ?? {});
      const row = {
        project_ref: projectRef,
        paused,
        pause_reason: pauseReason,
        capabilities,
        updated_at: "2026-12-08T12:00:00.000Z",
      };
      policies.set(projectRef, row);
      return Promise.resolve([row]);
    }

    if (query.includes("INSERT INTO project_capability_usage_daily")) {
      const ref = String(values[0]);
      const cap = String(values[1]);
      const date = String(values[2]);
      const reqs = Number(values[3] ?? 0);
      const units = Number(values[4] ?? 0);
      const errs = Number(values[5] ?? 0);
      const k = `${ref}:${cap}:${date}`;
      const existing = dailyUsage.get(k) ?? {
        capability: cap,
        usage_date: date,
        request_count: 0,
        units_consumed: 0,
        error_count: 0,
      };
      existing.request_count += reqs;
      existing.units_consumed += units;
      existing.error_count += errs;
      dailyUsage.set(k, existing);
      return Promise.resolve([]);
    }

    if (query.includes("FROM project_capability_usage_daily") && query.includes("AND capability =")) {
      const ref = String(values[0]);
      const cap = String(values[1]);
      const date = String(values[2]);
      const existing = dailyUsage.get(`${ref}:${cap}:${date}`);
      return Promise.resolve(existing ? [existing] : []);
    }

    if (query.includes("FROM project_capability_usage_daily")) {
      const ref = String(values[0]);
      const date = String(values[1]);
      const rows: DailyCapabilityUsageRow[] = [];
      for (const [k, row] of dailyUsage.entries()) {
        if (k.startsWith(`${ref}:`) && row.usage_date === date) {
          rows.push(row);
        }
      }
      return Promise.resolve(rows);
    }

    if (query.includes("FROM project_media_pipeline_jobs")) {
      const ref = String(values[0]);
      return Promise.resolve(
        [...mediaJobs.values()].filter((j) => j.project_ref === ref && (j.status === "failed" || j.status === "quarantined")),
      );
    }

    if (query.includes("UPDATE project_media_pipeline_jobs")) {
      const ref = String(values[0]);
      const id = String(values[1]);
      const job = mediaJobs.get(id);
      if (!job || job.project_ref !== ref) return Promise.resolve([]);
      job.status = "queued";
      job.error_message = null;
      return Promise.resolve([{ id }]);
    }

    if (query.includes("FROM project_tabular_jobs")) {
      const ref = String(values[0]);
      return Promise.resolve(
        [...tabularJobs.values()].filter((j) => j.project_ref === ref && j.status === "failed"),
      );
    }

    if (query.includes("UPDATE project_tabular_jobs")) {
      const ref = String(values[0]);
      const id = String(values[1]);
      const job = tabularJobs.get(id);
      if (!job || job.project_ref !== ref) return Promise.resolve([]);
      job.status = "queued";
      job.error_message = null;
      return Promise.resolve([{ id }]);
    }

    if (query.includes("FROM project_inbound_webhook_events")) {
      const ref = String(values[0]);
      return Promise.resolve(webhookEvents.filter((e) => e.project_ref === ref && e.status === "failed"));
    }

    if (query.includes("COUNT(*)::int AS count FROM project_notification_inbox")) {
      return Promise.resolve([{ count: 4 }]);
    }
    if (query.includes("COUNT(*)::int AS count FROM project_notification_devices")) {
      return Promise.resolve([{ count: 2 }]);
    }
    if (query.includes("COUNT(*)::int AS count FROM project_feature_flags")) {
      return Promise.resolve([{ count: 7 }]);
    }
    if (query.includes("COUNT(*)::int AS count FROM project_audit_sinks")) {
      return Promise.resolve([{ count: 3 }]);
    }

    return Promise.resolve([]);
  };

  const mockDb = Object.assign(sqlFn, {
    unsafe: async () => [],
  }) as unknown as SQL;

  return { mockDb, replayedWebhooks, mediaJobs, tabularJobs };
}

describe("Process role decoupling & cross-capability platform governance", () => {
  const handles: WorkerHealthServerHandle[] = [];

  afterEach(() => {
    setActiveProcessRole("all");
    while (handles.length > 0) {
      handles.pop()?.stop();
    }
  });

  test("resolves process role flags, startup invocations, capability matrix, and worker health probe", async () => {
    expect(resolveManagementProcessRole([])).toBe("all");
    expect(resolveManagementProcessRole(["--role=api"])).toBe("api");
    expect(resolveManagementProcessRole(["--role", "worker"])).toBe("worker");
    expect(resolveManagementProcessRole([], { SUPACLOUD_PROCESS_ROLE: "worker" })).toBe("worker");
    expect(() => resolveManagementProcessRole(["--role=bogus"])).toThrow("Invalid SupaCloud process role");
    expect(() => resolveManagementProcessRole(["--role"])).toThrow("requires a value");

    expect(isServerStartupInvocation([])).toBe(true);
    expect(isServerStartupInvocation(["--server"])).toBe(true);
    expect(isServerStartupInvocation(["--role=worker"])).toBe(true);
    expect(isServerStartupInvocation(["--role", "api"])).toBe(true);
    expect(isServerStartupInvocation(["doctor"])).toBe(false);
    expect(isServerStartupInvocation(["db", "migrate"])).toBe(false);

    expect(getProcessRoleCapabilities("all")).toEqual({
      role: "all",
      runHttpServer: true,
      runHeavyWorkers: true,
      runControlReconcilers: true,
      runWorkerHealthServer: false,
    });
    expect(getProcessRoleCapabilities("api")).toEqual({
      role: "api",
      runHttpServer: true,
      runHeavyWorkers: false,
      runControlReconcilers: true,
      runWorkerHealthServer: false,
    });
    expect(getProcessRoleCapabilities("worker")).toEqual({
      role: "worker",
      runHttpServer: false,
      runHeavyWorkers: true,
      runControlReconcilers: false,
      runWorkerHealthServer: true,
    });

    let draining = false;
    const handle = startWorkerHealthServer({
      port: 0,
      role: "worker",
      isDraining: () => draining,
      activeWorkers: () => ["pgflow-task", "platform-jobs"],
    });
    expect(handle).not.toBeNull();
    handles.push(handle!);

    const healthRes = await fetch(`http://127.0.0.1:${handle!.port}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      status: "ok",
      role: "worker",
      workers: ["pgflow-task", "platform-jobs"],
    });

    const readyRes = await fetch(`http://127.0.0.1:${handle!.port}/ready`);
    expect(readyRes.status).toBe(200);
    expect(await readyRes.json()).toMatchObject({ status: "ready", role: "worker" });

    draining = true;
    const drainingRes = await fetch(`http://127.0.0.1:${handle!.port}/ready`);
    expect(drainingRes.status).toBe(503);
    expect(await drainingRes.json()).toMatchObject({ status: "draining", role: "worker" });

    const missingRes = await fetch(`http://127.0.0.1:${handle!.port}/unknown`);
    expect(missingRes.status).toBe(404);
  });

  test("PlatformCircuitBreaker transitions closed -> open -> half_open -> closed and supports manual trip/reset", () => {
    const breaker = new PlatformCircuitBreaker();
    expect(breaker.canExecute("p1", "ai", 1_000).allowed).toBe(true);

    breaker.recordFailure("p1", "ai", { threshold: 2, cooldownMs: 5_000, reason: "boom 1", nowMs: 1_000 });
    expect(breaker.canExecute("p1", "ai", 1_100).state).toBe("closed");

    breaker.recordFailure("p1", "ai", { threshold: 2, cooldownMs: 5_000, reason: "boom 2", nowMs: 1_200 });
    const blocked = breaker.canExecute("p1", "ai", 2_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.state).toBe("open");
    expect(blocked.retryAfterMs).toBe(4_200);

    // After cooldown -> half_open probe succeeds -> closes
    const halfOpen = breaker.canExecute("p1", "ai", 6_500);
    expect(halfOpen.allowed).toBe(true);
    expect(halfOpen.state).toBe("half_open");

    breaker.recordSuccess("p1", "ai");
    expect(breaker.canExecute("p1", "ai", 6_600).state).toBe("closed");

    // Manual trip & reset
    const tripped = breaker.trip("p1", "browser", { cooldownMs: 10_000, reason: "maintenance", nowMs: 7_000 });
    expect(tripped.state).toBe("open");
    expect(breaker.canExecute("p1", "browser", 8_000).allowed).toBe(false);
    const reset = breaker.reset("p1", "browser", 8_100);
    expect(reset.state).toBe("closed");
    expect(breaker.canExecute("p1", "browser", 8_200).allowed).toBe(true);
  });

  test("PlatformGovernanceService enforces kill switch, disabled flags, RPM, daily quota, 5xx-only circuits, overview, and failed-job replay", async () => {
    let now = 1_700_000_000_000;
    const { mockDb, replayedWebhooks, mediaJobs, tabularJobs } = createMockGovernanceDb();
    const service = new PlatformGovernanceService({
      db: mockDb,
      findProject: async (ref) => (ref === "proj-gov" ? makeProject(ref) : null),
      now: () => now,
      replayInboundWebhook: async (_ref, id) => {
        replayedWebhooks.push(id);
        return { id, status: "queued" };
      },
      browserPoolStatus: async () => ({
        available: true,
        global_active: 1,
        max_global_concurrent: 4,
        max_per_project_concurrent: 2,
        project_active: 1,
      }),
    });

    // 1. Kill switch blocks execution with 503
    await service.updatePolicy("proj-gov", { paused: true, pause_reason: "Incident #42" });
    await expect(service.guardExecution("proj-gov", "ai", async () => "ok")).rejects.toThrow("Incident #42");

    // 2. Unpause & disable notifications -> 403
    await service.updatePolicy("proj-gov", {
      paused: false,
      capabilities: {
        notifications: { enabled: false },
        ai: { enabled: true, rpm_limit: 2, daily_limit: 3, circuit_error_threshold: 2, circuit_cooldown_ms: 5_000 },
      },
    });
    await expect(service.guardExecution("proj-gov", "notifications", async () => "ok")).rejects.toThrow("is disabled");

    // 3. RPM window enforcement -> 2 allowed, 3rd rejected
    expect(await service.guardExecution("proj-gov", "ai", async () => "r1")).toBe("r1");
    expect(await service.guardExecution("proj-gov", "ai", async () => "r2")).toBe("r2");
    await expect(service.guardExecution("proj-gov", "ai", async () => "r3")).rejects.toThrow("RPM limit");

    // 4. Advance past 60s RPM window -> 3rd daily request succeeds, 4th hits daily_limit (3)
    now += 61_000;
    expect(await service.guardExecution("proj-gov", "ai", async () => "r3")).toBe("r3");
    await expect(service.guardExecution("proj-gov", "ai", async () => "r4")).rejects.toThrow("daily quota");

    // 5. Client 4xx does NOT open circuit; 5xx errors DO open circuit after threshold
    await service.updatePolicy("proj-gov", {
      capabilities: {
        documents: { enabled: true, rpm_limit: null, daily_limit: null, circuit_error_threshold: 2, circuit_cooldown_ms: 10_000 },
      },
    });
    await expect(
      service.guardExecution("proj-gov", "documents", async () => {
        throw new AppError("Bad typst template", 400, "VALIDATION_ERROR");
      }),
    ).rejects.toThrow("Bad typst template");
    expect(service.circuitBreaker.canExecute("proj-gov", "documents", now).state).toBe("closed");

    for (let i = 0; i < 2; i += 1) {
      await expect(
        service.guardExecution("proj-gov", "documents", async () => {
          throw new AppError("Renderer crashed", 500, "INTERNAL_ERROR");
        }),
      ).rejects.toThrow("Renderer crashed");
    }
    await expect(service.guardExecution("proj-gov", "documents", async () => "ok")).rejects.toThrow("Circuit breaker open");

    // 6. Overview & Failed Jobs Replay across media, tabular, inbound_webhook
    setActiveProcessRole("api");
    expect(getActiveProcessRole()).toBe("api");
    const overview = await service.getOverview("proj-gov");
    expect(overview.process_role).toBe("api");
    expect(overview.snapshots.failed_jobs_count).toBe(3);
    expect(overview.snapshots.dev_inbox_count).toBe(4);
    expect(overview.snapshots.push_devices_active).toBe(2);
    expect(overview.snapshots.feature_flags_count).toBe(7);
    expect(overview.snapshots.audit_sinks_enabled).toBe(3);

    const failedBefore = await service.listFailedJobs("proj-gov");
    expect(failedBefore.map((j) => j.job_id)).toEqual(["evt-1", "tab-job-1", "media-job-1"]);

    await service.replayFailedJob("proj-gov", { subsystem: "media", job_id: "media-job-1" });
    await service.replayFailedJob("proj-gov", { subsystem: "tabular", job_id: "tab-job-1" });
    await service.replayFailedJob("proj-gov", { subsystem: "inbound_webhook", job_id: "evt-1" });

    expect(mediaJobs.get("media-job-1")?.status).toBe("queued");
    expect(tabularJobs.get("tab-job-1")?.status).toBe("queued");
    expect(replayedWebhooks).toEqual(["evt-1"]);
  });

  test("platform-governance HTTP routes and governed service routes enforce governance rejections cleanly", async () => {
    const { mockDb } = createMockGovernanceDb();
    const governance = new PlatformGovernanceService({
      db: mockDb,
      findProject: async (ref) => (ref === "proj-gov" ? makeProject(ref) : null),
    });

    const govRoutes = createProjectPlatformGovernanceRoutes({
      service: governance,
      requireProject: async () => undefined,
    });

    const putPolicyRes = await govRoutes.handle(
      new Request("http://localhost/v1/projects/proj-gov/platform-governance/policy", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          paused: false,
          capabilities: {
            browser: { enabled: false },
            ai: { rpm_limit: 1 },
          },
        }),
      }),
    );
    expect(putPolicyRes.status).toBe(200);

    const tripRes = await govRoutes.handle(
      new Request("http://localhost/v1/projects/proj-gov/platform-governance/circuits/documents/trip", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Maint window" }),
      }),
    );
    expect(tripRes.status).toBe(200);
    expect(await tripRes.json()).toMatchObject({ capability: "documents", state: "open" });

    const jobsRes = await govRoutes.handle(
      new Request("http://localhost/v1/projects/proj-gov/platform-governance/failed-jobs?limit=10"),
    );
    expect(jobsRes.status).toBe(200);
    expect(((await jobsRes.json()) as { jobs: unknown[] }).jobs.length).toBe(3);

    const browserRoutes = createProjectBrowserRoutes({
      governance,
      requireProject: async () => undefined,
      service: {
        getPoolStatus: async () => ({ available: true, global_active: 0, max_global_concurrent: 2, max_per_project_concurrent: 1, project_active: 0 }),
        screenshot: async () => { throw new Error("should not reach"); },
        pdf: async () => { throw new Error("should not reach"); },
        scrape: async () => { throw new Error("should not reach"); },
      },
    });
    const blockedBrowser = await browserRoutes.handle(
      new Request("http://localhost/v1/projects/proj-gov/browser/screenshot", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://example.com" }),
      }),
    );
    expect(blockedBrowser.status).toBe(403);

    const docRoutes = createProjectDocumentRoutes({
      governance,
      requireProject: async () => undefined,
      service: {
        getCapabilities: async () => { throw new Error("unused"); },
        listTemplates: async () => [],
        upsertTemplate: async () => { throw new Error("unused"); },
        deleteTemplate: async () => { throw new Error("unused"); },
        renderDocument: async () => { throw new Error("should not reach open circuit"); },
      },
      ingestService: {
        parse: async () => { throw new Error("unused"); },
        ingest: async () => { throw new Error("unused"); },
      },
    });
    const blockedDoc = await docRoutes.handle(
      new Request("http://localhost/v1/projects/proj-gov/documents/render", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: "markdown", content: "# hi" }),
      }),
    );
    expect(blockedDoc.status).toBe(503);

    const aiRoutes = createProjectAiRoutes({
      governance,
      requireProject: async () => undefined,
      service: {
        getConfigStatus: async () => { throw new Error("unused"); },
        updateConfig: async () => { throw new Error("unused"); },
        getUsageReport: async () => { throw new Error("unused"); },
        embeddings: async () => { throw new Error("unused"); },
        chatCompletions: async () => Response.json({ id: "chat-1" }),
      },
    });
    const okAi = await aiRoutes.handle(
      new Request("http://localhost/v1/projects/proj-gov/ai/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(okAi.status).toBe(200);
    const throttledAi = await aiRoutes.handle(
      new Request("http://localhost/v1/projects/proj-gov/ai/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi again" }] }),
      }),
    );
    expect(throttledAi.status).toBe(429);

    const notifRoutes = createProjectNotificationRoutes({
      governance,
      requireProject: async () => undefined,
      service: {
        getConfig: async () => { throw new Error("unused"); },
        updateConfig: async () => { throw new Error("unused"); },
        sendEmail: async () => ({ id: "n1", status: "sent" } as never),
        sendSms: async () => { throw new Error("unused"); },
        sendPush: async () => { throw new Error("unused"); },
        registerDevice: async () => { throw new Error("unused"); },
        listDevices: async () => [],
        unregisterDevice: async () => { throw new Error("unused"); },
        listInbox: async () => [],
        clearInbox: async () => { throw new Error("unused"); },
        listDeliveries: async () => [],
        listEvents: async () => [],
      },
    });
    const mediaRoutes = createProjectMediaPipelineRoutes({
      governance,
      requireProject: async () => undefined,
      service: {
        submitJob: async () => { throw new Error("unused"); },
        listJobs: async () => [],
        getJob: async () => { throw new Error("unused"); },
        processJob: async () => { throw new Error("unused"); },
        scanDirect: async () => ({ safe: true } as never),
      },
    });

    await govRoutes.handle(
      new Request("http://localhost/v1/projects/proj-gov/platform-governance/policy", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paused: true, pause_reason: "Frozen" }),
      }),
    );
    const pausedNotif = await notifRoutes.handle(
      new Request("http://localhost/v1/projects/proj-gov/notifications/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: "a@example.com", subject: "Hi", text: "Body" }),
      }),
    );
    expect(pausedNotif.status).toBe(503);

    const pausedMedia = await mediaRoutes.handle(
      new Request("http://localhost/v1/projects/proj-gov/media-pipeline/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bucket: "b", path: "f.png" }),
      }),
    );
    expect(pausedMedia.status).toBe(503);
  });
});
