// @supacloud-test-isolate
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Elysia } from "elysia";

const authModule = await import("../../src/middleware/auth");
const servicesModule = await import("../../src/services");
const dataPlaneModule = await import("../../src/services/dataplane-runtime.service");
const shadowModule = await import("../../src/services/dataplane-shadow.service");

const requireProjectOrAdminAuth = mock(async () => null);
const getProject = mock(async (ref: string) => ({ ref, config: {} as Record<string, unknown> }));
const updateProjectSettings = mock(async (_ref: string, cfg: Record<string, unknown>) => cfg);
const status = mock(async () => ({
  component: "dataplane",
  desired: "stopped",
  actual: "stopped",
  health: "unknown",
  port: null,
  unit: "supacloud-dataplane@proj_1",
  last_error: null,
  updated_at: null,
  enabled: false,
  provisioned: false,
  active_data_plane: "postrust",
  config_revision: null,
}));
const stop = mock(async () => ({
  component: "dataplane",
  desired: "stopped",
  actual: "stopped",
  health: "unknown",
  port: null,
  unit: "supacloud-dataplane@proj_1",
  last_error: null,
  updated_at: null,
  enabled: true,
  provisioned: false,
  active_data_plane: "postrust",
  config_revision: null,
}));
// Captured before the spy replaces it, so one test can exercise the real gate.
const realStart = dataPlaneModule.dataPlaneRuntimeService.start;
const start = mock(async (): Promise<never> => {
  throw new dataPlaneModule.DataPlaneUnavailableError(
    "DATA_PLANE_DISABLED",
    "Data plane is disabled (DATA_PLANE_ENABLED=false); Postrust remains the project REST data plane",
  );
});
const restart = mock(async () => ({
  component: "dataplane" as const,
  desired: "running" as const,
  actual: "running" as const,
  health: "healthy" as const,
  port: 3411,
  unit: "supacloud-dataplane@proj_1",
  last_error: null,
  updated_at: null,
  enabled: true,
  provisioned: true,
  active_data_plane: "postrust" as const,
  config_revision: "rev1",
}));
const provision = mock(async () => ({
  component: "dataplane" as const,
  project_ref: "proj_1",
  port: 3411,
  env_path: "/etc/supacloud/dataplane/proj_1.env",
  unit: "supacloud-dataplane@proj_1",
  revision: "rev1",
  schemas: ["public", "storage"],
}));
const cutover = mock(async () => ({
  operation_id: "op-1",
  project_ref: "proj_1",
  active_data_plane: "dataplane" as const,
  dataplane_port: 3411,
  postrust_port: 3110,
  rollback_available: true as const,
}));
const rollback = mock(async () => ({
  operation_id: "op-2",
  project_ref: "proj_1",
  active_data_plane: "postrust" as const,
  postrust_port: 3110,
  dataplane_stopped: false,
}));

const spies = [
  spyOn(authModule, "requireProjectOrAdminAuth").mockImplementation(
    requireProjectOrAdminAuth as typeof authModule.requireProjectOrAdminAuth,
  ),
  spyOn(servicesModule.projectService, "getProject").mockImplementation(
    getProject as unknown as typeof servicesModule.projectService.getProject,
  ),
  spyOn(servicesModule.projectService, "updateProjectSettings").mockImplementation(
    updateProjectSettings as unknown as typeof servicesModule.projectService.updateProjectSettings,
  ),
  spyOn(dataPlaneModule.dataPlaneRuntimeService, "status").mockImplementation(
    status as unknown as typeof dataPlaneModule.dataPlaneRuntimeService.status,
  ),
  spyOn(dataPlaneModule.dataPlaneRuntimeService, "stop").mockImplementation(
    stop as unknown as typeof dataPlaneModule.dataPlaneRuntimeService.stop,
  ),
  spyOn(dataPlaneModule.dataPlaneRuntimeService, "start").mockImplementation(
    start as unknown as typeof dataPlaneModule.dataPlaneRuntimeService.start,
  ),
  spyOn(dataPlaneModule.dataPlaneRuntimeService, "restart").mockImplementation(
    restart as unknown as typeof dataPlaneModule.dataPlaneRuntimeService.restart,
  ),
  spyOn(dataPlaneModule.dataPlaneRuntimeService, "provision").mockImplementation(
    provision as unknown as typeof dataPlaneModule.dataPlaneRuntimeService.provision,
  ),
  spyOn(dataPlaneModule.dataPlaneRuntimeService, "cutover").mockImplementation(
    cutover as unknown as typeof dataPlaneModule.dataPlaneRuntimeService.cutover,
  ),
  spyOn(dataPlaneModule.dataPlaneRuntimeService, "rollback").mockImplementation(
    rollback as unknown as typeof dataPlaneModule.dataPlaneRuntimeService.rollback,
  ),
];

const { projectServiceRoutes } = await import(
  "../../src/routes/project-services?project-dataplane-services-routes-test"
);
const app = new Elysia().use(projectServiceRoutes);

function call(path: string, method: "GET" | "POST" | "PUT" = "GET", body?: Record<string, unknown>) {
  return app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: {
      authorization: "Bearer dev-master-token",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }));
}

afterAll(() => spies.forEach((spy) => spy.mockRestore()));

beforeEach(() => {
  requireProjectOrAdminAuth.mockReset();
  requireProjectOrAdminAuth.mockResolvedValue(null);
  getProject.mockReset();
  getProject.mockImplementation(async (ref: string) => ({ ref, config: {} } as never));
  updateProjectSettings.mockClear();
  status.mockClear();
  stop.mockClear();
  start.mockClear();
  restart.mockClear();
  provision.mockClear();
  cutover.mockClear();
  rollback.mockClear();
  shadowModule.resetShadowReport("proj_1");
});

describe("project data plane service routes", () => {
  test("GET status reports observed state without pretending to provision", async () => {
    const response = await call("/v1/projects/proj_1/services/dataplane/status");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      component: "dataplane",
      desired: "stopped",
      actual: "stopped",
      unit: "supacloud-dataplane@proj_1",
      enabled: false,
    });
    expect(status).toHaveBeenCalledWith("proj_1");
  });

  test("status returns 404 for an unknown project", async () => {
    getProject.mockResolvedValue(null as never);
    const response = await call("/v1/projects/proj_1/services/dataplane/status");
    expect(response.status).toBe(404);
    expect(status).not.toHaveBeenCalled();
  });

  test("stop is allowed: it is the rollback action while both planes coexist", async () => {
    const response = await call("/v1/projects/proj_1/services/dataplane/stop", "POST");
    expect(response.status).toBe(200);
    expect(stop).toHaveBeenCalledWith("proj_1");
    expect(await response.json()).toMatchObject({ service: "dataplane", action: "stop" });
  });

  test("start fails closed with an actionable code instead of a fake success", async () => {
    const response = await call("/v1/projects/proj_1/services/dataplane/start", "POST");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "DATA_PLANE_DISABLED",
      message: expect.stringContaining("Postrust remains"),
    });
    expect(stop).not.toHaveBeenCalled();
  });

  test("an enabled data plane surfaces its own 409 code over HTTP", async () => {
    const { config } = await import("../../src/config");
    const previous = config.dataPlaneEnabled;
    config.dataPlaneEnabled = true;
    start.mockImplementationOnce(realStart);
    try {
      const response = await call("/v1/projects/proj_1/services/dataplane/start", "POST");
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "DATA_PLANE_NOT_PROVISIONED" });
    } finally {
      config.dataPlaneEnabled = previous;
    }
  });

  test("status action through the service-control route reads without mutating", async () => {
    const response = await call("/v1/projects/proj_1/services/dataplane/status", "POST");
    expect(response.status).toBe(200);
    expect(status).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  test("an unknown action is still rejected before reaching the service", async () => {
    const response = await call("/v1/projects/proj_1/services/dataplane/frobnicate", "POST");
    expect(response.status).toBe(400);
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  test("provision, cutover, rollback, restart, and 409 conflict mappings work", async () => {
    const provRes = await call("/v1/projects/proj_1/services/dataplane/provision", "POST");
    expect(provRes.status).toBe(200);
    expect(await provRes.json()).toMatchObject({ port: 3411, revision: "rev1" });

    const restartRes = await call("/v1/projects/proj_1/services/dataplane/restart", "POST");
    expect(restartRes.status).toBe(200);
    expect(restart).toHaveBeenCalledWith("proj_1");

    const cutoverRes = await call("/v1/projects/proj_1/services/dataplane/cutover", "POST");
    expect(cutoverRes.status).toBe(200);
    expect(await cutoverRes.json()).toMatchObject({ active_data_plane: "dataplane" });

    cutover.mockRejectedValueOnce(new dataPlaneModule.DataPlaneUnavailableError("DATA_PLANE_UNHEALTHY", "not healthy"));
    const unhealthyCutover = await call("/v1/projects/proj_1/services/dataplane/cutover", "POST");
    expect(unhealthyCutover.status).toBe(409);
    expect(await unhealthyCutover.json()).toMatchObject({ code: "DATA_PLANE_UNHEALTHY" });

    stop.mockRejectedValueOnce(new dataPlaneModule.DataPlaneUnavailableError("DATA_PLANE_ACTIVE_TRAFFIC", "active traffic"));
    const activeStop = await call("/v1/projects/proj_1/services/dataplane/stop", "POST");
    expect(activeStop.status).toBe(409);
    expect(await activeStop.json()).toMatchObject({ code: "DATA_PLANE_ACTIVE_TRAFFIC" });

    const rollbackRes = await call("/v1/projects/proj_1/services/dataplane/rollback", "POST", { stop_dataplane: true });
    expect(rollbackRes.status).toBe(200);
    expect(rollback).toHaveBeenCalledWith("proj_1", { stopDataPlane: true });
  });

  test("GET and PUT shadow endpoints read, update config, and reset counters", async () => {
    const initial = await call("/v1/projects/proj_1/services/dataplane/shadow", "GET");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({
      config: { enabled: false, sample_rate: 1, timeout_ms: 3000 },
      report: { total: 0, matched: 0, mismatched: 0, errors: 0 },
    });

    shadowModule.recordShadowObservation("proj_1", {
      surface: "rest",
      method: "GET",
      pathname: "/rest/v1/items",
      primaryStatus: 200,
      shadowStatus: 500,
      reasons: ["status_mismatch"],
      primaryDurationMs: 4,
      shadowDurationMs: 6,
    });

    const updated = await call("/v1/projects/proj_1/services/dataplane/shadow", "PUT", {
      enabled: true,
      sample_rate: 0.25,
      timeout_ms: 1500,
      reset: true,
    });
    expect(updated.status).toBe(200);
    expect(updateProjectSettings).toHaveBeenCalled();
    expect(await updated.json()).toMatchObject({
      config: { enabled: true, sample_rate: 0.25, timeout_ms: 1500 },
      report: { total: 0, matched: 0, mismatched: 0, errors: 0 },
    });
  });
});