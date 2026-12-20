import { describe, test, expect, spyOn } from "bun:test";
import {
  ScalingService,
  attachReplicaTelemetry,
  buildReplicaRoutingSummary,
  normalizeScaleToZeroPolicy,
  type ReadReplicaRecord,
  type ReadReplicaTelemetry,
} from "../../src/services/scaling.service";
import * as MonitorService from "../../src/services/monitor.service";
import { shellService } from "../../src/services/shell.service";
import { projectRepository } from "../../src/repositories/project.repository";
import { rustOpsdService } from "../../src/services/rust-opsd.service";
import * as db from "../../src/db";
import type { Project } from "../../src/db";

const mockProject: Partial<Project> = {
  ref: "test-proj",
  status: "active",
  config: {},
};

describe("ScalingService", () => {
  test("checkAndScale should trigger vertical scale on high CPU", async () => {
    const projectSpy = spyOn(projectRepository, "findByRef").mockResolvedValue(
      mockProject as Project,
    );
    const monitorSpy = spyOn(MonitorService, "getMetrics").mockResolvedValue({
      qps: 10,
      active_connections: 5,
      slow_queries: 0,
      cpu_usage: 95,
      mem_usage: 40,
    });
    const shellSpy = spyOn(shellService, "execute").mockResolvedValue({ success: true, output: "" });
    const dbSpy = spyOn(db, "resolveDbName").mockResolvedValue("supa_test-proj");
    const updateSpy = spyOn(projectRepository, "updateConfig").mockImplementation(async (_ref, config) => ({
      ...mockProject,
      config,
    } as Project));

    const result = await ScalingService.checkAndScale("test-proj");

    expect(result.action).toBe("vertical_scale");
    expect(result.reason).toContain("CPU");
    expect(shellSpy).toHaveBeenCalledWith("ha_manager.sh", ["vertical_scale", "supa_test-proj", "cpu=4,mem=8g"]);
    expect(updateSpy).toHaveBeenCalledWith("test-proj", expect.objectContaining({
      compute: expect.objectContaining({ tier: "pro", status: "active" }),
    }));

    updateSpy.mockRestore();
    dbSpy.mockRestore();
    shellSpy.mockRestore();
    monitorSpy.mockRestore();
    projectSpy.mockRestore();
  });

  test("checkAndScale should trigger horizontal scale on high QPS", async () => {
    const projectSpy = spyOn(projectRepository, "findByRef").mockResolvedValue(
      mockProject as Project,
    );
    const monitorSpy = spyOn(MonitorService, "getMetrics").mockResolvedValue({
      qps: 1200,
      active_connections: 5,
      slow_queries: 0,
      cpu_usage: 10,
      mem_usage: 10,
    });
    const shellSpy = spyOn(shellService, "execute").mockResolvedValue({ success: true, output: "" });
    const gatewaySpy = spyOn(rustOpsdService, "reconcileGateway").mockResolvedValue({
      ok: true,
      status: 200,
      configHash: "hash-1",
    });
    const dbSpy = spyOn(db, "resolveDbName").mockResolvedValue("supa_test-proj");
    const updateSpy = spyOn(projectRepository, "updateConfig").mockImplementation(async (_ref, config) => ({
      ...mockProject,
      config,
    } as Project));

    const result = await ScalingService.checkAndScale("test-proj");

    expect(result.action).toBe("horizontal_scale");
    expect(gatewaySpy).toHaveBeenCalledWith({ projectRef: "test-proj" });
    expect(updateSpy).toHaveBeenCalledWith("test-proj", expect.objectContaining({
      read_replicas: expect.arrayContaining([
        expect.objectContaining({ status: "active" }),
      ]),
    }));

    updateSpy.mockRestore();
    dbSpy.mockRestore();
    gatewaySpy.mockRestore();
    shellSpy.mockRestore();
    monitorSpy.mockRestore();
    projectSpy.mockRestore();
  });

  test("getScalingState normalizes compute and read replica config", async () => {
    const projectSpy = spyOn(projectRepository, "findByRef").mockResolvedValue({
      ...mockProject,
      config: {
        compute: { tier: "team", status: "active", cpu: 8, memory: "16g", updated_at: "2026-01-01T00:00:00.000Z" },
        read_replicas: [
          { id: "rr_1", ip: "10.0.0.2", region: "local", status: "active", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" },
          { id: "rr_2", ip: "10.0.0.3", status: "deleted" },
        ],
      },
    } as Project);
    const telemetrySpy = spyOn(ScalingService, "collectReplicationTelemetry").mockResolvedValue({
      available: false,
      replicas: [],
    });

    const state = await ScalingService.getScalingState("test-proj");

    expect(state?.compute).toEqual(expect.objectContaining({ tier: "team", cpu: 8, memory: "16g" }));
    expect(state?.read_replicas).toEqual([
      expect.objectContaining({ id: "rr_1", ip: "10.0.0.2", status: "active" }),
    ]);

    telemetrySpy.mockRestore();
    projectSpy.mockRestore();
  });

  test("removeReadReplica deregisters target and tombstones metadata", async () => {
    const projectSpy = spyOn(projectRepository, "findByRef").mockResolvedValue({
      ...mockProject,
      config: {
        read_replicas: [
          { id: "rr_1", ip: "10.0.0.2", region: "local", status: "active", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" },
        ],
      },
    } as Project);
    const shellSpy = spyOn(shellService, "execute").mockResolvedValue({ success: true, output: "" });
    const gatewaySpy = spyOn(rustOpsdService, "reconcileGateway").mockResolvedValue({
      ok: true,
      status: 200,
      configHash: "hash-2",
    });
    const updateSpy = spyOn(projectRepository, "updateConfig").mockImplementation(async (_ref, config) => ({
      ...mockProject,
      config,
    } as Project));

    const removed = await ScalingService.removeReadReplica("test-proj", "rr_1");

    expect(removed).toEqual(expect.objectContaining({ id: "rr_1", status: "deleted" }));
    expect(gatewaySpy).toHaveBeenCalledWith({ projectRef: "test-proj" });
    expect(updateSpy).toHaveBeenCalledWith("test-proj", expect.objectContaining({
      read_replicas: [expect.objectContaining({ id: "rr_1", status: "deleted" })],
    }));

    updateSpy.mockRestore();
    gatewaySpy.mockRestore();
    shellSpy.mockRestore();
    projectSpy.mockRestore();
  });

  test("matches pg_stat_replication rows to configured read replicas and summarizes routing", () => {
    const configured: ReadReplicaRecord[] = [
      {
        id: "rep-us",
        ip: "10.20.1.10",
        region: "us-east-1",
        status: "active",
        created_at: "2026-12-06T00:00:00Z",
        updated_at: "2026-12-06T00:00:00Z",
      },
      {
        id: "rep-ap",
        ip: "10.30.1.20",
        region: "ap-southeast-1",
        status: "active",
        created_at: "2026-12-06T00:00:00Z",
        updated_at: "2026-12-06T00:00:00Z",
      },
    ];
    const live: ReadReplicaTelemetry[] = [
      {
        application_name: "standby_us",
        client_addr: "10.20.1.10",
        state: "streaming",
        sync_state: "async",
        write_lag_ms: 12.4,
        flush_lag_ms: 18.2,
        replay_lag_ms: 24.6,
        sent_lsn: "0/5000100",
        replay_lsn: "0/5000000",
        replay_lag_bytes: 256,
      },
      {
        application_name: "standby_ap",
        client_addr: "10.30.1.20",
        state: "streaming",
        sync_state: "async",
        write_lag_ms: 48.1,
        flush_lag_ms: 62.5,
        replay_lag_ms: 142.8,
        sent_lsn: "0/5000100",
        replay_lsn: "0/4FFE000",
        replay_lag_bytes: 8448,
      },
    ];

    const enriched = attachReplicaTelemetry(configured, live);
    expect(enriched[0]?.telemetry?.replay_lag_ms).toBe(24.6);
    expect(enriched[1]?.telemetry?.replay_lag_bytes).toBe(8448);

    const summary = buildReplicaRoutingSummary(enriched, { available: true, replicas: live }, "eu-central-1");
    expect(summary).toEqual({
      strategy: "geo_nearest",
      primary_region: "eu-central-1",
      healthy_replica_count: 2,
      total_replica_count: 2,
      max_replay_lag_ms: 142.8,
      regions: ["eu-central-1", "us-east-1", "ap-southeast-1"],
    });
  });

  test("normalizes scale-to-zero policy bounds cleanly", () => {
    const defaulted = normalizeScaleToZeroPolicy({});
    expect(defaulted).toMatchObject({
      enabled: false,
      idle_timeout_minutes: 15,
      wake_on_request: true,
      state: "active",
    });

    const configured = normalizeScaleToZeroPolicy({
      scale_to_zero: {
        enabled: true,
        idle_timeout_minutes: 30,
        wake_on_request: false,
        state: "sleeping",
        slept_at: "2026-12-06T01:00:00Z",
      },
    });
    expect(configured).toMatchObject({
      enabled: true,
      idle_timeout_minutes: 30,
      wake_on_request: false,
      state: "sleeping",
      slept_at: "2026-12-06T01:00:00Z",
    });
  });
});
