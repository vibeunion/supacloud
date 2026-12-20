import { describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { projectConfigRoutes } from "../../src/routes/project-config";
import { rustOpsdService } from "../../src/services/rust-opsd.service";

const PROTO_HTTP = ["http", "://"].join("");
const PROTO_HTTPS = ["https", "://"].join("");
const MAX_CUSTOM_GATEWAY_PATHS = 32;
const masterHeaders = { Authorization: "Bearer dev-master-token", "Content-Type": "application/json" };
const app = new Elysia().use(projectConfigRoutes);

function request(path: string, init?: RequestInit) {
  return app.handle(new Request(`${PROTO_HTTP}localhost${path}`, init));
}

describe("controlled custom gateway routes API (Rust edge-gateway forwarding)", () => {
  test("requires admin auth", async () => {
    const response = await request("/v1/projects/proj123/gateway/routes");
    expect(response.status).toBe(401);
  });

  test("forwards GET, POST, PUT, and DELETE custom routes to Rust supacloud-edge-gateway", async () => {
    const redirectTarget = `${PROTO_HTTPS}www.supacloud.local{http.request.uri}`;
    const forward = spyOn(rustOpsdService, "forwardProjectGateway")
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        body: {
          routes: [
            {
              id: "canonical-https",
              hosts: ["www.supacloud.local"],
              path: "/*",
              protocol: "http",
              redirect_to: redirectTarget,
              redirect_status: 308,
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        body: {
          success: true,
          route: { id: "sync-function", hosts: ["functions.supacloud.local"], path: "/invoke/*", managed_upstream: "edge-functions" },
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        body: {
          success: true,
          route: { id: "sync-function", hosts: ["functions.supacloud.local"], path: "/invoke/*", managed_upstream: "edge-functions" },
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        body: { success: true, deleted: true },
      });

    try {
      const getRes = await request("/v1/projects/proj123/gateway/routes", { headers: masterHeaders });
      expect(getRes.status).toBe(200);
      expect(forward).toHaveBeenNthCalledWith(1, "proj123", "routes", "GET");

      const postRes = await request("/v1/projects/proj123/gateway/routes", {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({
          id: "sync-function",
          hosts: ["functions.supacloud.local"],
          path: "/invoke/*",
          managed_upstream: "edge-functions",
        }),
      });
      expect(postRes.status).toBe(200);
      expect(forward).toHaveBeenNthCalledWith(
        2,
        "proj123",
        "routes",
        "POST",
        expect.objectContaining({ id: "sync-function", managed_upstream: "edge-functions" }),
      );

      const putRes = await request("/v1/projects/proj123/gateway/routes/sync-function", {
        method: "PUT",
        headers: masterHeaders,
        body: JSON.stringify({
          hosts: ["functions.supacloud.local"],
          path: "/invoke/*",
          managed_upstream: "edge-functions",
        }),
      });
      expect(putRes.status).toBe(200);
      expect(forward).toHaveBeenNthCalledWith(
        3,
        "proj123",
        "routes/sync-function",
        "PUT",
        expect.objectContaining({ managed_upstream: "edge-functions" }),
      );

      const delRes = await request("/v1/projects/proj123/gateway/routes/sync-function", {
        method: "DELETE",
        headers: masterHeaders,
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ success: true, deleted: true });
      expect(forward).toHaveBeenNthCalledWith(4, "proj123", "routes/sync-function", "DELETE");
    } finally {
      forward.mockRestore();
    }
  });

  test("enforces schema boundaries (unknown managed_upstream & MAX_CUSTOM_GATEWAY_PATHS) and propagates Rust 400/500 errors", async () => {
    const unknownManaged = await request("/v1/projects/proj123/gateway/routes", {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({
        id: "unknown-managed",
        hosts: ["functions.supacloud.local"],
        path: "/invoke/*",
        managed_upstream: "not-a-managed-upstream",
      }),
    });
    expect(unknownManaged.status).toBe(422);

    const excessivePaths = Array.from({ length: MAX_CUSTOM_GATEWAY_PATHS + 1 }, (_, i) => `/p-${i}`);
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

    const forward = spyOn(rustOpsdService, "forwardProjectGateway")
      .mockResolvedValueOnce({
        status: 400,
        ok: false,
        body: { code: "400", message: "Custom proxy route headers must not override reserved header: X-Project-Ref" },
      })
      .mockResolvedValueOnce({
        status: 500,
        ok: false,
        body: { code: "500", message: "host conflict in compiler" },
      });

    try {
      const badHdr = await request("/v1/projects/proj123/gateway/routes", {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({
          id: "unsafe-hdr",
          hosts: ["api.supacloud.local"],
          path: "/*",
          upstream: "127.0.0.1:8080",
          headers: { "X-Project-Ref": "other" },
        }),
      });
      expect(badHdr.status).toBe(400);

      const conflict = await request("/v1/projects/proj123/gateway/routes", {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({
          id: "conflict",
          hosts: ["www.supacloud.local"],
          path: "/*",
          upstream: "127.0.0.1:8080",
        }),
      });
      expect(conflict.status).toBe(500);
    } finally {
      forward.mockRestore();
    }
  });

  test("rebuild-all delegates clean truth-source compilation to rustOpsdService.reconcileGateway", async () => {
    const reconcile = spyOn(rustOpsdService, "reconcileGateway")
      .mockResolvedValueOnce({ ok: true, status: 200, tenants: 2, frontends: 1 })
      .mockResolvedValueOnce({ ok: false, status: 500, error: "brokenref: missing port config" });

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

      const failResponse = await request("/v1/projects/proj123/gateway/rebuild-all?clean=true", {
        method: "POST",
        headers: masterHeaders,
      });
      expect(failResponse.status).toBe(200);
      expect(await failResponse.json()).toMatchObject({
        success: false,
        failed: ["brokenref: missing port config"],
      });
    } finally {
      reconcile.mockRestore();
    }
  });
});
