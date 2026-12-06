// @supacloud-test-isolate
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import {
  clearProjectActivityForTests,
  evaluateScaleToZeroIdle,
  recordProjectActivity,
  setScalingRuntimeLifecycleForTests,
} from "../../src/services/scale-to-zero-runtime";
import { ScalingService } from "../../src/services/scaling.service";
import { projectRepository } from "../../src/repositories/project.repository";
import type { Project } from "../../src/db";
import {
  sdkProxyInternals,
  sdkProxyRoutes,
  setSdkProxyFetchForTests,
  setSdkProxySqlForTests,
} from "../../src/routes/sdk-proxy";

const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  setScalingRuntimeLifecycleForTests(null);
  clearProjectActivityForTests();
  setSdkProxyFetchForTests();
  setSdkProxySqlForTests();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

describe("Scale-to-Zero idle evaluation & cold wakeup", () => {
  test("protects projects with active queries, unavailable telemetry, or recent activity", () => {
    const now = Date.parse("2026-12-06T10:00:00.000Z");
    const staleIso = new Date(now - 20 * 60_000).toISOString();
    const policy = {
      enabled: true,
      idle_timeout_minutes: 15,
      wake_on_request: true,
      state: "active" as const,
      last_activity_at: staleIso,
      slept_at: null,
      updated_at: staleIso,
    };

    expect(evaluateScaleToZeroIdle({ policy, lastMemoryActivityMs: null, activeDbQueries: 2, nowMs: now }))
      .toMatchObject({ shouldSleep: false, reason: "active_db_queries" });
    expect(evaluateScaleToZeroIdle({ policy, lastMemoryActivityMs: null, activeDbQueries: null, nowMs: now }))
      .toMatchObject({ shouldSleep: false, reason: "db_telemetry_unavailable" });
    expect(evaluateScaleToZeroIdle({ policy, lastMemoryActivityMs: now - 5 * 60_000, activeDbQueries: 0, nowMs: now }))
      .toMatchObject({ shouldSleep: false, reason: "within_idle_window" });

    recordProjectActivity("proj_a", now - 30 * 60_000);
    expect(evaluateScaleToZeroIdle({ policy, lastMemoryActivityMs: now - 30 * 60_000, activeDbQueries: 0, nowMs: now }))
      .toMatchObject({ shouldSleep: true, reason: "idle_timeout_exceeded" });
  });

  test("sleepProject terminates idle DB sessions + pauses runtime, and wakeProject single-flights concurrent calls", async () => {
    const events: string[] = [];
    let currentConfig: Record<string, unknown> = {
      scale_to_zero: {
        enabled: true,
        idle_timeout_minutes: 10,
        wake_on_request: true,
        state: "active",
      },
    };

    setScalingRuntimeLifecycleForTests({
      async terminateIdleDbSessions(ref) {
        events.push(`terminate:${ref}`);
        return 3;
      },
      async countActiveDbQueries() {
        return 0;
      },
      async pauseTenantRuntime(ref) {
        events.push(`pause:${ref}`);
      },
      async resumeTenantRuntime(ref) {
        events.push(`resume:${ref}`);
        await Bun.sleep(20);
      },
    });

    spies.push(spyOn(projectRepository, "findByRef").mockImplementation(async () => ({
      ref: "proj_stz",
      status: "active",
      config: currentConfig,
    } as Project)));
    spies.push(spyOn(projectRepository, "updateConfig").mockImplementation(async (_ref, nextCfg) => {
      currentConfig = nextCfg as Record<string, unknown>;
      return { ref: "proj_stz", status: "active", config: currentConfig } as Project;
    }));

    const slept = await ScalingService.sleepProject("proj_stz");
    expect(slept.state).toBe("sleeping");
    expect(events).toEqual(["terminate:proj_stz", "pause:proj_stz"]);

    const [wakeA, wakeB] = await Promise.all([
      ScalingService.wakeProject("proj_stz"),
      ScalingService.wakeProject("proj_stz"),
    ]);
    expect(wakeA.state).toBe("active");
    expect(wakeB.state).toBe("active");
    expect(events).toEqual(["terminate:proj_stz", "pause:proj_stz", "resume:proj_stz"]);
  });

  test("sdk-proxy wakes sleeping project transparently on REST request and rejects when wake_on_request is disabled", async () => {
    spies.push(spyOn(sdkProxyInternals, "resolveProjectRefFromApiKey").mockResolvedValue("proj_cold"));
    spies.push(spyOn(sdkProxyInternals, "resolveProjectApiKey").mockResolvedValue(null));

    let stzState: Record<string, unknown> = {
      enabled: true,
      idle_timeout_minutes: 15,
      wake_on_request: false,
      state: "sleeping",
    };

    setSdkProxySqlForTests(async () => [{
      config: {
        gotrue_port: 7400,
        postrust_port: 7401,
        scale_to_zero: stzState,
      },
    }]);

    let wakeCount = 0;
    spies.push(spyOn(ScalingService, "wakeProject").mockImplementation(async () => {
      wakeCount += 1;
      stzState = { ...stzState, state: "active" };
      return {
        enabled: true,
        idle_timeout_minutes: 15,
        wake_on_request: true,
        state: "active",
        last_activity_at: new Date().toISOString(),
        slept_at: null,
        updated_at: new Date().toISOString(),
      };
    }));

    let upstreamCalls = 0;
    setSdkProxyFetchForTests((async () => {
      upstreamCalls += 1;
      if (upstreamCalls === 1) {
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7401"), { code: "ECONNREFUSED" });
      }
      return Response.json([{ id: 1 }]);
    }) as typeof fetch);

    const app = new Elysia().use(sdkProxyRoutes);

    const deniedRes = await app.handle(new Request("http://localhost/rest/v1/todos", {
      headers: { apikey: "fixture" },
    }));
    expect(deniedRes.status).toBe(503);
    expect(await deniedRes.json()).toMatchObject({ code: "PROJECT_SLEEPING" });
    expect(wakeCount).toBe(0);

    stzState = {
      enabled: true,
      idle_timeout_minutes: 15,
      wake_on_request: true,
      state: "sleeping",
    };
    const wokeRes = await app.handle(new Request("http://localhost/rest/v1/todos", {
      headers: { apikey: "fixture" },
    }));
    expect(wokeRes.status).toBe(200);
    expect(wokeRes.headers.get("x-supacloud-cold-wake")).toBe("true");
    expect(wakeCount).toBe(1);
    expect(upstreamCalls).toBe(2);
  });
});
