// @supacloud-test-isolate
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Elysia } from "elysia";

const requireProjectOrAdminAuth = mock(() => Promise.resolve(null));
const getProjectSettings = mock(() => Promise.resolve(null));
const updateProjectSettings = mock(() => Promise.resolve({}));

const authModule = await import("../../src/middleware/auth");
const servicesModule = await import("../../src/services");

const requireProjectOrAdminAuthSpy = spyOn(authModule, "requireProjectOrAdminAuth").mockImplementation(
  requireProjectOrAdminAuth as typeof authModule.requireProjectOrAdminAuth,
);
const getProjectSettingsSpy = spyOn(servicesModule.projectService, "getProjectSettings").mockImplementation(
  getProjectSettings as typeof servicesModule.projectService.getProjectSettings,
);
const updateProjectSettingsSpy = spyOn(servicesModule.projectService, "updateProjectSettings").mockImplementation(
  updateProjectSettings as typeof servicesModule.projectService.updateProjectSettings,
);

const { projectConfigRoutes } = await import("../../src/routes/project-config");

const app = new Elysia().use(projectConfigRoutes);

function request(path: string, init: RequestInit = {}) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      ...init,
      headers: {
        Authorization: "Bearer dev-master-token",
        "content-type": "application/json",
        ...(init.headers || {}),
      },
    }),
  );
}

describe("project storage config routes", () => {
  afterAll(() => {
    requireProjectOrAdminAuthSpy.mockRestore();
    getProjectSettingsSpy.mockRestore();
    updateProjectSettingsSpy.mockRestore();
  });

  beforeEach(() => {
    requireProjectOrAdminAuth.mockReset();
    requireProjectOrAdminAuth.mockResolvedValue(null);
    getProjectSettings.mockReset();
    getProjectSettings.mockResolvedValue({
      storage: {
        features: {
          icebergCatalog: { enabled: true, maxTables: 99 },
          vectorBuckets: { enabled: true, maxBuckets: 12 },
        },
        capabilities: {
          iceberg_catalog: true,
          storage_iceberg: true,
          storage_vectors: true,
        },
      },
    } as never);
    updateProjectSettings.mockReset();
    updateProjectSettings.mockImplementation(async (_ref, settings) => settings as never);
  });

  test("GET rejects failed project authorization before reading settings", async () => {
    requireProjectOrAdminAuth.mockResolvedValue({
      status: 403,
      body: { error: "Missing capability: tenant.config.read" },
    });

    const res = await request("/v1/projects/proj_1/config/storage");

    expect(res.status).toBe(403);
    expect(requireProjectOrAdminAuth).toHaveBeenCalledTimes(1);
    expect(getProjectSettings).not.toHaveBeenCalled();
  });

  test("GET advertises vectors while keeping Iceberg unavailable", async () => {
    const res = await request("/v1/projects/proj_1/config/storage");
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.features.icebergCatalog).toMatchObject({ enabled: false, maxTables: 99 });
    expect(body.features.vectorBuckets).toMatchObject({
      enabled: true,
      experimental: true,
      dataPlane: "bounded_exact_scan",
      maxBuckets: 100,
      maxIndexes: 10,
      maxValuesPerIndex: 1_000_000,
    });
    expect(body.capabilities).toMatchObject({
      iceberg_catalog: false,
      storage_iceberg: false,
      storage_vectors: true,
      storage_vectors_experimental: true,
    });
  });

  test("PATCH response preserves the implemented vector capability", async () => {
    const res = await request("/v1/projects/proj_1/config/storage", {
      method: "PATCH",
      body: JSON.stringify({
        features: {
          vectorBuckets: { enabled: true, maxIndexes: 3 },
        },
        capabilities: {
          storage_vectors: true,
        },
      }),
    });
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.features.vectorBuckets).toMatchObject({
      enabled: true,
      experimental: true,
      dataPlane: "bounded_exact_scan",
      maxBuckets: 100,
      maxIndexes: 10,
      maxValuesPerIndex: 1_000_000,
    });
    expect(body.capabilities.storage_vectors).toBe(true);
    expect(requireProjectOrAdminAuth).toHaveBeenCalledTimes(1);
    expect(requireProjectOrAdminAuth).toHaveBeenCalledWith(expect.any(Request), "proj_1");
  });

  test("GET defaults fileSizeLimit to 1 GiB and PATCH supports custom size strings, reset, and platform ceiling checks", async () => {
    const {
      resetRuntimePlatformKnobsForTests,
      setRuntimePlatformKnobsOverrideForTests,
    } = await import("../../src/services/platform-settings.service");
    const { clearProjectStorageLimitOverridesForTests } = await import(
      "../../src/services/storage-upload-limits"
    );

    try {
      resetRuntimePlatformKnobsForTests();
      clearProjectStorageLimitOverridesForTests();

      const initialRes = await request("/v1/projects/proj_1/config/storage");
      expect(initialRes.status).toBe(200);
      const initialBody = await initialRes.json();
      expect(initialBody.fileSizeLimit).toBe(1024 * 1024 * 1024);
      expect(initialBody.customFileSizeLimit).toBeNull();
      expect(initialBody.platformMaxUploadBytes).toBe(1024 * 1024 * 1024);
      expect(initialBody.tusMaxSizeBytes).toBe(1024 * 1024 * 1024);

      const customRes = await request("/v1/projects/proj_1/config/storage", {
        method: "PATCH",
        body: JSON.stringify({ fileSizeLimit: "500MiB" }),
      });
      expect(customRes.status).toBe(200);
      const customBody = await customRes.json();
      expect(customBody.fileSizeLimit).toBe(500 * 1024 * 1024);
      expect(customBody.customFileSizeLimit).toBe(500 * 1024 * 1024);

      const invalidRes = await request("/v1/projects/proj_1/config/storage", {
        method: "PATCH",
        body: JSON.stringify({ fileSizeLimit: "0mb" }),
      });
      expect(invalidRes.status).toBe(400);
      expect(await invalidRes.json()).toMatchObject({
        code: "STORAGE_CONFIG_INVALID",
      });

      const overCeilingRes = await request("/v1/projects/proj_1/config/storage", {
        method: "PATCH",
        body: JSON.stringify({ fileSizeLimit: "2GiB" }),
      });
      expect(overCeilingRes.status).toBe(400);
      expect(await overCeilingRes.json()).toMatchObject({
        code: "STORAGE_LIMIT_EXCEEDS_PLATFORM_CEILING",
        max_bytes: 1024 * 1024 * 1024,
      });

      setRuntimePlatformKnobsOverrideForTests([
        { key: "storage_upload_max_bytes", value: "2GiB" },
      ]);
      const raisedRes = await request("/v1/projects/proj_1/config/storage", {
        method: "PATCH",
        body: JSON.stringify({ file_size_limit: "2GiB" }),
      });
      expect(raisedRes.status).toBe(200);
      const raisedBody = await raisedRes.json();
      expect(raisedBody.fileSizeLimit).toBe(2 * 1024 * 1024 * 1024);
      expect(raisedBody.customFileSizeLimit).toBe(2 * 1024 * 1024 * 1024);

      const resetRes = await request("/v1/projects/proj_1/config/storage", {
        method: "PATCH",
        body: JSON.stringify({ fileSizeLimit: null }),
      });
      expect(resetRes.status).toBe(200);
      const resetBody = await resetRes.json();
      expect(resetBody.customFileSizeLimit).toBeNull();
      expect(resetBody.fileSizeLimit).toBe(2 * 1024 * 1024 * 1024);
    } finally {
      resetRuntimePlatformKnobsForTests();
      clearProjectStorageLimitOverridesForTests();
    }
  });
});
