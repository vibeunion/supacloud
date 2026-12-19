import { describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { projectConfigRoutes } from "../../src/routes/project-config";
import { projectService } from "../../src/services/project.service";
import { rustOpsdService } from "../../src/services/rust-opsd.service";
import { MAX_CUSTOM_GATEWAY_PATHS } from "../../src/utils/custom-gateway-routes";

const PROTO_HTTP = ["http", "://"].join("");
const PROTO_HTTPS = ["https", "://"].join("");
const masterHeaders = { Authorization: "Bearer dev-master-token", "Content-Type": "application/json" };
const app = new Elysia().use(projectConfigRoutes);

function request(path: string, init?: RequestInit) {
  return app.handle(new Request(`${PROTO_HTTP}localhost${path}`, init));
}

describe("controlled custom gateway routes API", () => {
  test("requires admin auth", async () => {
    const response = await request("/v1/projects/proj123/gateway/routes");
    expect(response.status).toBe(401);
  });

  test("GET returns persisted redirect routes with normalized defaults", async () => {
    const redirectTarget = `${PROTO_HTTPS}www.supacloud.local{http.request.uri}`;
    const getSettings = spyOn(projectService, "getProjectSettings").mockResolvedValue({
      gateway_routes: [
        {
          id: "canonical-https",
          hosts: ["WWW.SUPACLOUD.LOCAL"],
          path: "/*",
          protocol: "http",
          redirect_to: redirectTarget,
        },
      ],
    });

    try {
      const response = await request("/v1/projects/proj123/gateway/routes", {
        headers: masterHeaders,
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        routes: [
          expect.objectContaining({
            id: "canonical-https",
            hosts: ["www.supacloud.local"],
            protocol: "http",
            redirect_to: redirectTarget,
            redirect_status: 308,
          }),
        ],
      });
    } finally {
      getSettings.mockRestore();
    }
  });

  test("POST persists normalized routes before invoking rustOpsdService.reconcileGateway", async () => {
    const order: string[] = [];
    const upstreamOrigin = `${PROTO_HTTPS}10.20.0.12:4001`;
    const corsOrigin = `${PROTO_HTTPS}app.supacloud.local`;
    const getSettings = spyOn(projectService, "getProjectSettings").mockResolvedValue({
      gateway_routes: [],
    });
    const updateSettings = spyOn(projectService, "updateProjectSettings").mockImplementation(async (_ref, next) => {
      order.push("db:update");
      return next;
    });
    const reconcile = spyOn(rustOpsdService, "reconcileGateway").mockImplementation(async () => {
      order.push("gateway:reconcile");
      return { ok: true, configHash: "h1" };
    });

    try {
      const response = await request("/v1/projects/proj123/gateway/routes", {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({
          id: "ocr",
          hosts: ["OCR.SUPACLOUD.LOCAL"],
          path: "/api/*",
          upstream: upstreamOrigin,
          upstream_tls_insecure_skip_verify: true,
          rewrite_uri: "/functions/v1/supauth{http.request.uri.path}",
          headers: { "X-Upstream": "ocr" },
          cors: [corsOrigin],
          priority: 5,
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: true,
        route: expect.objectContaining({
          id: "ocr",
          hosts: ["ocr.supacloud.local"],
          path: "/api/*",
          upstream: upstreamOrigin,
          upstream_tls_insecure_skip_verify: true,
          rewrite_uri: "/functions/v1/supauth{http.request.uri.path}",
          priority: 5,
          enabled: true,
        }),
      });
      expect(order).toEqual(["db:update", "gateway:reconcile"]);
      expect(reconcile).toHaveBeenCalledWith({ projectRef: "proj123" });
      expect(updateSettings).toHaveBeenCalledWith("proj123", {
        gateway_routes: [
          expect.objectContaining({
            id: "ocr",
            hosts: ["ocr.supacloud.local"],
            upstream_tls_insecure_skip_verify: true,
          }),
        ],
      });
    } finally {
      getSettings.mockRestore();
      updateSettings.mockRestore();
      reconcile.mockRestore();
    }
  });

  test("POST and PUT persist the managed Edge Functions symbol without resolving a port", async () => {
    const getSettings = spyOn(projectService, "getProjectSettings").mockResolvedValue({
      gateway_routes: [],
    });
    const updateSettings = spyOn(projectService, "updateProjectSettings").mockImplementation(async (_ref, next) => next);
    const reconcile = spyOn(rustOpsdService, "reconcileGateway").mockResolvedValue({ ok: true });

    try {
      const postResponse = await request("/v1/projects/proj123/gateway/routes", {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({
          id: "sync-function",
          hosts: ["functions.supacloud.local"],
          path: "/invoke/*",
          managed_upstream: "edge-functions",
        }),
      });

      expect(postResponse.status).toBe(200);
      expect(await postResponse.json()).toEqual({
        success: true,
        route: expect.objectContaining({
          id: "sync-function",
          managed_upstream: "edge-functions",
        }),
      });
      expect(reconcile).toHaveBeenCalledWith({ projectRef: "proj123" });

      getSettings.mockResolvedValue({
        gateway_routes: [
          {
            id: "sync-function",
            hosts: ["functions.supacloud.local"],
            path: "/invoke/*",
            managed_upstream: "edge-functions",
          },
        ],
      });
      updateSettings.mockClear();
      reconcile.mockClear();

      const putResponse = await request("/v1/projects/proj123/gateway/routes/sync-function", {
        method: "PUT",
        headers: masterHeaders,
        body: JSON.stringify({
          hosts: ["functions.supacloud.local"],
          path: "/invoke/*",
          managed_upstream: "edge-functions",
        }),
      });

      expect(putResponse.status).toBe(200);
      expect(reconcile).toHaveBeenCalledWith({ projectRef: "proj123" });
    } finally {
      getSettings.mockRestore();
      updateSettings.mockRestore();
      reconcile.mockRestore();
    }
  });

  test("rejects an unknown managed upstream at the API schema boundary", async () => {
    const response = await request("/v1/projects/proj123/gateway/routes", {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({
        id: "unknown-managed",
        hosts: ["functions.supacloud.local"],
        path: "/invoke/*",
        managed_upstream: "not-a-managed-upstream",
      }),
    });

    expect(response.status).toBe(422);
  });

  test("POST and PUT reject reserved internal proxy headers before changing DB or gateway state", async () => {
    const getSettings = spyOn(projectService, "getProjectSettings").mockResolvedValue({
      gateway_routes: [
        { id: "proxy", hosts: ["api.supacloud.local"], path: "/*", upstream: "127.0.0.1:8080" },
      ],
    });
    const updateSettings = spyOn(projectService, "updateProjectSettings").mockResolvedValue({});
    const reconcile = spyOn(rustOpsdService, "reconcileGateway").mockResolvedValue({ ok: true });

    try {
      const postRes = await request("/v1/projects/proj123/gateway/routes", {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({
          id: "unsafe-project-ref",
          hosts: ["api.supacloud.local"],
          path: "/*",
          upstream: "127.0.0.1:8080",
          headers: { "X-pRoJeCt-ReF": "other-project" },
        }),
      });
      expect(postRes.status).toBe(400);

      const putRes = await request("/v1/projects/proj123/gateway/routes/proxy", {
        method: "PUT",
        headers: masterHeaders,
        body: JSON.stringify({
          hosts: ["api.supacloud.local"],
          path: "/*",
          upstream: "127.0.0.1:8080",
          headers: { "x-SUPACLOUD-internal-token": "untrusted-token" },
        }),
      });
      expect(putRes.status).toBe(400);

      expect(updateSettings).not.toHaveBeenCalled();
      expect(reconcile).not.toHaveBeenCalled();
    } finally {
      getSettings.mockRestore();
      updateSettings.mockRestore();
      reconcile.mockRestore();
    }
  });

  test("POST accepts twenty-one paths and rejects path arrays above MAX_CUSTOM_GATEWAY_PATHS", async () => {
    const hostedPaths = Array.from({ length: 21 }, (_, index) => `/hosted-${index}`);
    const getSettings = spyOn(projectService, "getProjectSettings").mockResolvedValue({
      gateway_routes: [],
    });
    const updateSettings = spyOn(projectService, "updateProjectSettings").mockImplementation(async (_ref, next) => next);
    const reconcile = spyOn(rustOpsdService, "reconcileGateway").mockResolvedValue({ ok: true });

    try {
      const okRes = await request("/v1/projects/proj123/gateway/routes", {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({
          id: "hosted-auth",
          hosts: ["auth.supacloud.local"],
          path: hostedPaths,
          upstream: "127.0.0.1:9000",
        }),
      });
      expect(okRes.status).toBe(200);
      expect(reconcile).toHaveBeenCalledWith({ projectRef: "proj123" });

      const excessivePaths = Array.from(
        { length: MAX_CUSTOM_GATEWAY_PATHS + 1 },
        (_, index) => `/excessive-${index}`,
      );
      const overflowRes = await request("/v1/projects/proj123/gateway/routes", {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({
          id: "too-many-paths",
          hosts: ["auth.supacloud.local"],
          path: excessivePaths,
          upstream: "127.0.0.1:9000",
        }),
      });
      expect(overflowRes.status).toBe(422);
    } finally {
      getSettings.mockRestore();
      updateSettings.mockRestore();
      reconcile.mockRestore();
    }
  });

  test("rolls back persisted DB routes when gateway reconciliation rejects the candidate", async () => {
    const redirectTarget = `${PROTO_HTTPS}www.supacloud.local{http.request.uri}`;
    const existingRoutes = [
      { id: "docs", hosts: ["docs.supacloud.local"], path: "/*", static_root: "/var/supacloud/custom-sites/docs" },
    ];
    const getSettings = spyOn(projectService, "getProjectSettings").mockResolvedValue({
      gateway_routes: existingRoutes,
    });
    const updateSettings = spyOn(projectService, "updateProjectSettings").mockImplementation(async (_ref, next) => next);
    const reconcile = spyOn(rustOpsdService, "reconcileGateway")
      .mockResolvedValueOnce({ ok: false, error: "host conflict in compiler" })
      .mockResolvedValueOnce({ ok: true });

    try {
      const response = await request("/v1/projects/proj123/gateway/routes", {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({
          id: "canonical-https",
          hosts: ["www.supacloud.local"],
          path: "/*",
          protocol: "http",
          redirect_to: redirectTarget,
        }),
      });

      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        code: "500",
        message: expect.stringContaining("host conflict in compiler"),
      });
      expect(updateSettings).toHaveBeenCalledTimes(2);
      expect(updateSettings.mock.calls[1]?.[1]).toEqual({
        gateway_routes: [expect.objectContaining({ id: "docs" })],
      });
      expect(reconcile).toHaveBeenCalledTimes(2);
    } finally {
      getSettings.mockRestore();
      updateSettings.mockRestore();
      reconcile.mockRestore();
    }
  });

  test("DELETE removes the route from DB state and reconciles the gateway", async () => {
    const getSettings = spyOn(projectService, "getProjectSettings").mockResolvedValue({
      gateway_routes: [
        { id: "ocr", hosts: ["ocr.supacloud.local"], path: "/*", upstream: "10.20.0.12:4001" },
        { id: "docs", hosts: ["docs.supacloud.local"], path: "/*", static_root: "/var/supacloud/custom-sites/docs" },
      ],
    });
    const updateSettings = spyOn(projectService, "updateProjectSettings").mockImplementation(async (_ref, next) => next);
    const reconcile = spyOn(rustOpsdService, "reconcileGateway").mockResolvedValue({ ok: true });

    try {
      const response = await request("/v1/projects/proj123/gateway/routes/ocr", {
        method: "DELETE",
        headers: masterHeaders,
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, deleted: true });
      expect(updateSettings).toHaveBeenCalledWith("proj123", {
        gateway_routes: [expect.objectContaining({ id: "docs" })],
      });
      expect(reconcile).toHaveBeenCalledWith({ projectRef: "proj123" });
    } finally {
      getSettings.mockRestore();
      updateSettings.mockRestore();
      reconcile.mockRestore();
    }
  });

  test("rebuild-all delegates clean truth-source compilation to rustOpsdService.reconcileGateway", async () => {
    const reconcile = spyOn(rustOpsdService, "reconcileGateway")
      .mockResolvedValueOnce({ ok: true, tenants: 2, frontends: 1 })
      .mockResolvedValueOnce({ ok: false, error: "brokenref: missing port config" });

    try {
      const okResponse = await request("/v1/projects/proj123/gateway/rebuild-all?clean=true", {
        method: "POST",
        headers: masterHeaders,
      });
      expect(okResponse.status).toBe(200);
      expect(await okResponse.json()).toEqual({
        success: true,
        updated: 2,
        failed: [],
        frontend: { total: 1, configured: 1, skipped: 0, errors: [] },
        clean: true,
      });
      expect(reconcile).toHaveBeenCalledWith({ clean: true });

      const failResponse = await request("/v1/projects/proj123/gateway/rebuild-all?clean=true", {
        method: "POST",
        headers: masterHeaders,
      });
      expect(failResponse.status).toBe(200);
      expect(await failResponse.json()).toEqual({
        success: false,
        updated: 0,
        failed: ["brokenref: missing port config"],
        frontend: { total: 0, configured: 0, skipped: 0, errors: ["brokenref: missing port config"] },
        clean: true,
        message: "Rebuild failed",
      });
    } finally {
      reconcile.mockRestore();
    }
  });
});
