// @supacloud-test-isolate
import { afterEach, describe, expect, test } from "bun:test";
import { config } from "../../src/config";
import {
  DataPlaneUnavailableError,
  allocateDataPlanePort,
  composeDataPlaneRuntimeStatus,
  dataPlaneConfigRevision,
  dataPlaneDesiredState,
  dataPlaneEnvPath,
  dataPlaneRuntimeInternals,
  dataPlaneRuntimeService,
  dataPlaneUnit,
  mapSystemdUnitState,
  renderDataPlaneEnv,
  type ProjectDataPlaneRow,
} from "../../src/services/dataplane-runtime.service";
import { renderDataPlaneSystemdTemplate } from "../../src/services/dataplane-systemd-template";

const row: ProjectDataPlaneRow = {
  status: "active",
  dataplane_desired: "running",
  dataplane_actual: "running",
  dataplane_health: "healthy",
  dataplane_port: 3110,
  dataplane_last_error: null,
  dataplane_updated_at: "2026-11-24T00:00:00.000Z",
};

describe("data plane desired state", () => {
  test("defaults to stopped so an unprovisioned project never looks live", () => {
    expect(dataPlaneDesiredState(null)).toBe("stopped");
    expect(dataPlaneDesiredState({ ...row, dataplane_desired: null })).toBe("stopped");
    expect(dataPlaneDesiredState({ ...row, dataplane_desired: "unknown-value" })).toBe("stopped");
  });

  test("only an explicit running desired state counts as running", () => {
    expect(dataPlaneDesiredState(row)).toBe("running");
  });
});

describe("systemd unit state mapping", () => {
  test("keeps a crashed unit visible as an error", () => {
    expect(mapSystemdUnitState("failed\n")).toBe("error");
  });

  test("distinguishes running, starting and stopped", () => {
    expect(mapSystemdUnitState("active")).toBe("running");
    expect(mapSystemdUnitState("activating")).toBe("starting");
    expect(mapSystemdUnitState("reloading")).toBe("starting");
    expect(mapSystemdUnitState("inactive")).toBe("stopped");
    expect(mapSystemdUnitState("unknown")).toBe("stopped");
  });
});

describe("data plane runtime status", () => {
  test("keeps the unit name and persisted port", () => {
    const status = composeDataPlaneRuntimeStatus("proj_abc", row, {
      actual: "running",
      health: "healthy",
      enabled: false,
    });
    expect(status).toMatchObject({
      component: "dataplane",
      unit: "supacloud-dataplane@proj_abc",
      port: 3110,
      desired: "running",
      actual: "running",
      health: "healthy",
      enabled: false,
      updated_at: "2026-11-24T00:00:00.000Z",
    });
  });

  test("reports a missing row as stopped with no port instead of throwing", () => {
    expect(composeDataPlaneRuntimeStatus("proj_abc", null, {
      actual: "stopped",
      health: "unknown",
      enabled: true,
    })).toMatchObject({ desired: "stopped", actual: "stopped", port: null, last_error: null });
  });

  test("surfaces a healthy-looking unit that fails its own health probe", () => {
    expect(composeDataPlaneRuntimeStatus("proj_abc", row, {
      actual: "running",
      health: "unhealthy",
      enabled: true,
    }).last_error).toBe("Data plane unit is active but /health did not report healthy");
  });

  test("preserves a previously recorded error over the derived one", () => {
    expect(composeDataPlaneRuntimeStatus("proj_abc", { ...row, dataplane_last_error: "port already bound" }, {
      actual: "error",
      health: "unknown",
      enabled: true,
    }).last_error).toBe("port already bound");
  });

  test("does not invent a unit name per project", () => {
    expect(dataPlaneUnit("abcdefghijkl")).toBe("supacloud-dataplane@abcdefghijkl");
  });
});

describe("data plane systemd template", () => {
  const rendered = renderDataPlaneSystemdTemplate({
    runtimeDir: "/etc/supacloud/dataplane",
    bunBinary: "/usr/local/bin/bun",
    entrypoint: "/usr/local/libexec/supacloud/dataplane-main.js",
    memoryMax: "512M",
    cpuWeight: 40,
  });

  test("keeps one unit per project with a graceful stop window", () => {
    expect(rendered).toContain("Description=SupaCloud Data API for tenant %i");
    expect(rendered).toContain("User=supacloud-%i");
    expect(rendered).toContain("KillSignal=SIGTERM");
    expect(rendered).toContain("TimeoutStopSec=30");
  });

  test("runs the bundled data plane entrypoint with the shared runtime directory", () => {
    expect(rendered).toContain("ExecStart=/usr/local/bin/bun /usr/local/libexec/supacloud/dataplane-main.js");
    expect(rendered).toContain('Environment="SUPACLOUD_DATAPLANE_RUNTIME_DIR=/etc/supacloud/dataplane"');
    expect(rendered).toContain("EnvironmentFile=-/etc/supacloud/dataplane/%i.env");
  });

  test("does not depend on Postrust", () => {
    expect(rendered.toLowerCase()).not.toContain("postrust");
  });
});
describe("data plane start gate", () => {
  test("distinguishes disabled from enabled-but-unprovisioned", async () => {
    const previous = config.dataPlaneEnabled;
    try {
      config.dataPlaneEnabled = false;
      await expect(dataPlaneRuntimeService.start("proj_1")).rejects.toMatchObject({
        code: "DATA_PLANE_DISABLED",
      });

      config.dataPlaneEnabled = true;
      await expect(dataPlaneRuntimeService.start("proj_1")).rejects.toMatchObject({
        code: "DATA_PLANE_NOT_PROVISIONED",
      });
    } finally {
      config.dataPlaneEnabled = previous;
    }
  });

  test("the refusal names the required next step", async () => {
    const previous = config.dataPlaneEnabled;
    config.dataPlaneEnabled = true;
    try {
      const error = await dataPlaneRuntimeService.start("proj_1").catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DataPlaneUnavailableError);
      expect((error as Error).message).toContain("configuration generation");
    } finally {
      config.dataPlaneEnabled = previous;
    }
  });
});

describe("data plane port allocation and env rendering", () => {
  test("allocates a deterministic port in [3400, 3599] skipping occupied and reserved ports", () => {
    const first = allocateDataPlanePort("proj_alpha", [], 3400, 200);
    expect(first).toBeGreaterThanOrEqual(3400);
    expect(first).toBeLessThan(3600);
    expect(allocateDataPlanePort("proj_alpha", [], 3400, 200)).toBe(first);

    const collided = allocateDataPlanePort("proj_alpha", [first], 3400, 200);
    expect(collided).not.toBe(first);
    expect(collided).toBeGreaterThanOrEqual(3400);
    expect(collided).toBeLessThan(3600);

    // Never returns reserved platform ports even when base overlaps
    const avoidingReserved = allocateDataPlanePort("proj_res", [4001], 4000, 5);
    expect(avoidingReserved).not.toBe(4000);
  });

  test("renders env with authenticator_<ref> DB role, pool cap, JWKS, reload channels and GraphQL allowlist", () => {
    const env = renderDataPlaneEnv({
      projectRef: "proj_env",
      port: 3412,
      databaseUri: "postgres://authenticator_proj_env:pw@127.0.0.1:5432/supa_proj_env",
      jwtSecret: "super-secret",
      jwtJwks: '{"keys":[{"kty":"EC","crv":"P-256"}]}',
      schemas: ["public", "storage", "pgmq_public"],
      dbPoolMax: 4,
      graphqlEnabled: true,
      graphqlAllowlistMode: "enforce",
      graphqlAllowedOperations: [{ name: "GetOrders", sha256: "a".repeat(64) }],
    });
    expect(env).toContain('DATA_PLANE_PROJECT_REF="proj_env"');
    expect(env).toContain("DATA_PLANE_PORT=3412");
    expect(env).toContain("authenticator_proj_env");
    expect(env).not.toContain("postgres://postgres:");
    expect(env).toContain("DATA_PLANE_DB_POOL=4");
    expect(env).toContain('DATA_PLANE_JWT_JWKS="{\\"keys\\":[{\\"kty\\":\\"EC\\",\\"crv\\":\\"P-256\\"}]}"');
    expect(env).toContain('DATA_PLANE_SCHEMA_RELOAD_CHANNELS="pgrst_proj_env,pgrst,supacloud_schema_reload"');
    expect(env).toContain("DATA_PLANE_GRAPHQL_ENABLED=true");
    expect(env).toContain('DATA_PLANE_GRAPHQL_ALLOWLIST_MODE="enforce"');
    expect(env).toContain("DATA_PLANE_GRAPHQL_ALLOWED_OPERATIONS=");
  });

  test("rejects invalid project references in dataPlaneEnvPath", () => {
    expect(() => dataPlaneEnvPath("../etc/passwd")).toThrow("Invalid project reference");
  });
});

describe("data plane phase 2 lifecycle, cutover, and rollback", () => {
  const originalInternals = { ...dataPlaneRuntimeInternals };
  const originalEnabled = config.dataPlaneEnabled;

  afterEach(() => {
    Object.assign(dataPlaneRuntimeInternals, originalInternals);
    config.dataPlaneEnabled = originalEnabled;
  });

  test("provision writes env with authenticator_<ref>, installs template, and persists port/revision", async () => {
    config.dataPlaneEnabled = true;
    let writtenContent = "";
    let persistedPort = 0;
    let persistedRevision = "";
    let templateInstalled = false;

    dataPlaneRuntimeInternals.loadProjectProvisionMaterial = async () => ({
      ref: "proj_p2",
      dbName: "supa_proj_p2",
      dbPassword: "db-pw",
      jwtSecret: "jwt-sec",
      jwtJwks: null,
      customSchemas: ["app"],
      includePgmqPublic: true,
      graphqlAllowlistMode: "off",
      graphqlAllowedOperations: [],
      existingPort: null,
      postrustPort: 3110,
      gotruePort: 3210,
      config: { postrust_port: 3110, gotrue_port: 3210 },
    });
    dataPlaneRuntimeInternals.listOccupiedPorts = async () => [3110, 3210];
    dataPlaneRuntimeInternals.writeEnvFile = async (ref, content) => {
      writtenContent = content;
      return `/tmp/dp/${ref}.env`;
    };
    dataPlaneRuntimeInternals.installSystemdTemplate = async () => {
      templateInstalled = true;
    };
    dataPlaneRuntimeInternals.persistProvisionState = async (_ref, port, revision) => {
      persistedPort = port;
      persistedRevision = revision;
    };

    const result = await dataPlaneRuntimeService.provision("proj_p2");
    expect(templateInstalled).toBe(true);
    expect(persistedPort).toBe(result.port);
    expect(persistedRevision).toBe(dataPlaneConfigRevision("proj_p2", writtenContent));
    expect(writtenContent).toContain("authenticator_proj_p2");
    expect(result.schemas).toEqual(["public", "storage", "pgmq_public", "app"]);
  });

  test("start, cutover, stop guard, and rollback obey safety invariants", async () => {
    config.dataPlaneEnabled = true;
    dataPlaneRuntimeInternals.healthPollAttempts = 1;
    dataPlaneRuntimeInternals.healthPollIntervalMs = 0;

    let currentConfig: Record<string, unknown> = {
      postrust_port: 3110,
      gotrue_port: 3210,
      dataplane_port: 3455,
    };
    let currentDesired: "running" | "stopped" = "stopped";
    let unitRunning = false;
    let gatewayActivePlane = "postrust";
    let gatewayCallShouldFail = false;
    const systemdCalls: string[][] = [];

    dataPlaneRuntimeInternals.hasEnvFile = async () => true;
    dataPlaneRuntimeInternals.readRow = async () => ({
      status: "active",
      dataplane_desired: currentDesired,
      dataplane_actual: unitRunning ? "running" : "stopped",
      dataplane_health: unitRunning ? "healthy" : "unknown",
      dataplane_port: 3455,
      dataplane_last_error: null,
      dataplane_updated_at: "2026-12-08T00:00:00.000Z",
      config: currentConfig,
    });
    dataPlaneRuntimeInternals.setDesiredState = async (_ref, desired) => {
      currentDesired = desired;
    };
    dataPlaneRuntimeInternals.runSystemctl = async (args) => {
      systemdCalls.push([...args]);
      if (args[0] === "start" || args[0] === "restart") unitRunning = true;
      if (args[0] === "stop") unitRunning = false;
      return { exitCode: 0, stdout: unitRunning ? "active" : "inactive", stderr: "" };
    };
    dataPlaneRuntimeInternals.observeUnit = async () => (unitRunning ? "running" : "stopped");
    dataPlaneRuntimeInternals.probeHealth = async () => (unitRunning ? "healthy" : "unknown");
    dataPlaneRuntimeInternals.persistObservation = async () => {};
    dataPlaneRuntimeInternals.persistActiveDataPlane = async (_ref, active, meta) => {
      currentConfig = { ...currentConfig, active_data_plane: active, ...meta };
      return currentConfig;
    };
    dataPlaneRuntimeInternals.setupGatewayUpstream = async (_ref, _pgrst, _gotrue, cfg) => {
      if (gatewayCallShouldFail) return { success: false, error: "Edge gateway unreachable" };
      gatewayActivePlane = String(cfg["active_data_plane"] ?? "postrust");
      return { success: true };
    };

    // Cutover before start fails with DATA_PLANE_UNHEALTHY
    await expect(dataPlaneRuntimeService.cutover("proj_p2")).rejects.toMatchObject({
      code: "DATA_PLANE_UNHEALTHY",
    });

    // Start succeeds and transitions unit to running/healthy
    const started = await dataPlaneRuntimeService.start("proj_p2");
    expect(started.actual).toBe("running");
    expect(started.health).toBe("healthy");
    expect(systemdCalls.some((c) => c[0] === "start" && c[1] === "supacloud-dataplane@proj_p2")).toBe(true);

    // Gateway failure during cutover reverts active_data_plane to postrust
    gatewayCallShouldFail = true;
    await expect(dataPlaneRuntimeService.cutover("proj_p2")).rejects.toThrow("reverted active_data_plane to postrust");
    expect(currentConfig["active_data_plane"]).toBe("postrust");

    // Successful cutover switches gateway without stopping Postrust
    gatewayCallShouldFail = false;
    const cutoverRes = await dataPlaneRuntimeService.cutover("proj_p2");
    expect(cutoverRes.active_data_plane).toBe("dataplane");
    expect(cutoverRes.rollback_available).toBe(true);
    expect(gatewayActivePlane).toBe("dataplane");

    // Stopping dataplane while active_data_plane === "dataplane" is blocked
    await expect(dataPlaneRuntimeService.stop("proj_p2")).rejects.toMatchObject({
      code: "DATA_PLANE_ACTIVE_TRAFFIC",
    });

    // Rollback switches gateway back to postrust and optionally stops dataplane
    const rollbackRes = await dataPlaneRuntimeService.rollback("proj_p2", { stopDataPlane: true });
    expect(rollbackRes.active_data_plane).toBe("postrust");
    expect(rollbackRes.dataplane_stopped).toBe(true);
    expect(gatewayActivePlane).toBe("postrust");
    expect(unitRunning).toBe(false);
  });
});
