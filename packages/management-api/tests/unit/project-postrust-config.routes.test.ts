// @supacloud-test-isolate
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Elysia } from "elysia";

const authModule = await import("../../src/middleware/auth");
const databaseModule = await import("../../src/db");
const servicesModule = await import("../../src/services");
const runtimeModule = await import("../../src/services/tenant-runtime.service");

const requireProjectOrAdminAuth = mock(async () => null);
const getProjectSettings = mock(async () => ({ postrust: { exposed_schemas: ["api"] } }));
const updateProjectSettings = mock(async (_ref: string, settings: unknown) => settings);
const databaseUnsafe = mock(async () => [
  { nspname: "api" },
  { nspname: "pgmq_public" },
  { nspname: "public" },
  { nspname: "storage" },
]);
const statusPostrust = mock(async () => ({ desired: "running", actual: "running", health: "healthy" }));
const restartPostrust = mock(async () => ({ desired: "running", actual: "running", health: "healthy" }));

const spies = [
  spyOn(authModule, "requireProjectOrAdminAuth").mockImplementation(
    requireProjectOrAdminAuth as typeof authModule.requireProjectOrAdminAuth,
  ),
  spyOn(databaseModule, "resolveDbName").mockResolvedValue("supa_proj_1"),
  spyOn(databaseModule, "getProjectDb").mockImplementation(
    () => ({ unsafe: databaseUnsafe }) as never,
  ),
  spyOn(servicesModule.projectService, "getProjectSettings").mockImplementation(
    getProjectSettings as typeof servicesModule.projectService.getProjectSettings,
  ),
  spyOn(servicesModule.projectService, "updateProjectSettings").mockImplementation(
    updateProjectSettings as typeof servicesModule.projectService.updateProjectSettings,
  ),
  spyOn(runtimeModule.tenantRuntimeService, "statusPostrust").mockImplementation(
    statusPostrust as typeof runtimeModule.tenantRuntimeService.statusPostrust,
  ),
  spyOn(runtimeModule.tenantRuntimeService, "restartPostrust").mockImplementation(
    restartPostrust as typeof runtimeModule.tenantRuntimeService.restartPostrust,
  ),
];

const { projectConfigRoutes } = await import(
  "../../src/routes/project-config?project-postrust-config-routes-test"
);
const app = new Elysia().use(projectConfigRoutes);

function request(method: "GET" | "PATCH", body?: Record<string, unknown>) {
  return app.handle(new Request("http://localhost/v1/projects/proj_1/config/postrust", {
    method,
    headers: {
      authorization: "Bearer dev-master-token",
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  }));
}

afterAll(() => spies.forEach((spy) => spy.mockRestore()));

beforeEach(() => {
  getProjectSettings.mockReset();
  getProjectSettings.mockResolvedValue({ postrust: { exposed_schemas: ["api"] } } as never);
  updateProjectSettings.mockReset();
  updateProjectSettings.mockImplementation(async (_ref, settings) => settings as never);
  databaseUnsafe.mockReset();
  databaseUnsafe.mockResolvedValue([
    { nspname: "api" }, { nspname: "pgmq_public" },
    { nspname: "public" }, { nspname: "rpc" }, { nspname: "storage" },
  ]);
  statusPostrust.mockReset();
  statusPostrust.mockResolvedValue({ desired: "running", actual: "running", health: "healthy" } as never);
  restartPostrust.mockReset();
  restartPostrust.mockResolvedValue({ desired: "running", actual: "running", health: "healthy" } as never);
});

describe("project Postrust schema config routes", () => {
  test("GET reports custom, effective, and missing schemas", async () => {
    const response = await request("GET");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      exposed_schemas: ["api"],
      effective_schemas: ["public", "storage", "pgmq_public", "api"],
      missing_schemas: [],
    });
  });

  test("PATCH persists a normalized schema set and restarts a running runtime", async () => {
    const response = await request("PATCH", { exposed_schemas: ["RPC", "api"] });
    expect(response.status).toBe(200);
    expect(updateProjectSettings).toHaveBeenCalledWith("proj_1", expect.objectContaining({
      postrust: { exposed_schemas: ["api", "rpc"] },
    }));
    expect(restartPostrust).toHaveBeenCalledTimes(1);
    expect(await response.json()).toMatchObject({
      exposed_schemas: ["api", "rpc"],
      runtime_applied: true,
      idempotent: false,
    });
  });

  test("PATCH rejects missing schemas before persistence", async () => {
    databaseUnsafe.mockResolvedValue([{ nspname: "public" }, { nspname: "storage" }]);
    const response = await request("PATCH", { exposed_schemas: ["missing_api"] });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "POSTRUST_SCHEMA_NOT_FOUND",
      missing_schemas: ["missing_api"],
    });
    expect(updateProjectSettings).not.toHaveBeenCalled();
  });

  test("PATCH rejects stale revisions without side effects", async () => {
    const response = await request("PATCH", {
      exposed_schemas: ["api", "rpc"],
      expected_revision: "0".repeat(64),
    });
    expect(response.status).toBe(409);
    expect(updateProjectSettings).not.toHaveBeenCalled();
    expect(restartPostrust).not.toHaveBeenCalled();
  });

  test("PATCH persists paused runtime changes without restarting Postrust", async () => {
    statusPostrust.mockResolvedValue({
      desired: "stopped",
      actual: "stopped",
      health: "unknown",
    } as never);

    const response = await request("PATCH", { exposed_schemas: ["api", "rpc"] });

    expect(response.status).toBe(200);
    expect(restartPostrust).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({
      runtime_applied: false,
      restart_required: true,
    });
  });

  test("PATCH restores persisted and running state after restart failure", async () => {
    restartPostrust.mockRejectedValueOnce(new Error("restart failed"));
    restartPostrust.mockResolvedValueOnce({
      desired: "running",
      actual: "running",
      health: "healthy",
    } as never);

    const response = await request("PATCH", { exposed_schemas: ["api", "rpc"] });

    expect(response.status).toBe(503);
    expect(updateProjectSettings).toHaveBeenCalledTimes(2);
    expect(updateProjectSettings.mock.calls[1]?.[1]).toMatchObject({
      postrust: { exposed_schemas: ["api"] },
    });
    expect(restartPostrust).toHaveBeenCalledTimes(2);
    expect(await response.json()).toMatchObject({
      code: "POSTRUST_SCHEMA_APPLY_FAILED",
      rollback: { attempted: true, succeeded: true },
    });
  });
});
