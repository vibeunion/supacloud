// @supacloud-test-isolate — spies on shared auth middleware and mutates cutover env flags.
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { RELEASE_CONTRACT_SCHEMA } from "@supacloud/delivery/release-contract";
import { PROJECT_RELEASE_APPLY_SCHEMA } from "@supacloud/delivery/release-saga-contract";
import { RustOpsdService } from "../../src/services/rust-opsd.service";

const PROJECT_REF = "vxmnblbzsxzutzrjntyu";
const MUTATION_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const TEST_ORIGIN = ["http", "://localhost"].join("");
const DEV_TUNNEL_ORIGIN = "https://dev-tunnel.example.com";

const requireProjectOrAdminAuth = mock(() => Promise.resolve(undefined));
const getVerifiedRequestPrincipal = mock(() =>
  Promise.resolve({ id: "admin:test", type: "admin" as const }),
);

const authModule = await import("../../src/middleware/auth");
const authSpy = spyOn(authModule, "requireProjectOrAdminAuth").mockImplementation(
  requireProjectOrAdminAuth as typeof authModule.requireProjectOrAdminAuth,
);
const principalSpy = spyOn(authModule, "getVerifiedRequestPrincipal").mockImplementation(
  getVerifiedRequestPrincipal as typeof authModule.getVerifiedRequestPrincipal,
);

const { createProjectReleaseRoutes } = await import("../../src/routes/project-releases");

let capturedRequests: Array<{ url: string; method: string; headers: Record<string, string>; bodyText: string }> = [];
let mockFetchHandler: (url: string, init?: RequestInit) => Promise<Response>;

const bridge = new RustOpsdService({
  opsdBaseUrl: ["http", "://127.0.0.1:9110"].join(""),
  opsdControlToken: "opsd-secret-token",
  dataGatewayBaseUrl: ["http", "://127.0.0.1:9112"].join(""),
  dataGatewayInternalToken: "dgw-secret-token",
  fetchImpl: async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers));
    const bodyText = typeof init?.body === "string" ? init.body : "";
    capturedRequests.push({ url, method, headers, bodyText });
    return mockFetchHandler(url, init);
  },
});

const app = new Elysia().use(createProjectReleaseRoutes(bridge));

function makeRequest(path: string, init: RequestInit = {}): Promise<Response> {
  return app.handle(
    new Request(`${TEST_ORIGIN}${path}`, {
      ...init,
      headers: {
        authorization: "Bearer test-admin-token",
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...Object.fromEntries(new Headers(init.headers)),
      },
    }),
  );
}

function validReleasePayload() {
  return {
    schema: PROJECT_RELEASE_APPLY_SCHEMA,
    mutationId: MUTATION_ID,
    scope: {
      schema: RELEASE_CONTRACT_SCHEMA,
      releaseId: "rel-2026-12-19",
      sourceCommit: "0123456789abcdef0123456789abcdef01234567",
      targetProjectRef: PROJECT_REF,
      targetEnvironmentId: "staging",
      components: [
        {
          kind: "function",
          slug: "orders",
          artifactSha256: "a".repeat(64),
        },
      ],
    },
    expectedFunctionReleaseId: null,
    stagedFunctions: [
      {
        slug: "orders",
        version: "1",
        artifactSha256: "a".repeat(64),
        expectedActivationId: "absent",
      },
    ],
  };
}

describe("project-releases routes -> Rust opsd & data-gateway bridge", () => {
  afterAll(() => {
    delete process.env["SUPACLOUD_CUTOVER_QUIESCED"];
    authSpy.mockRestore();
    principalSpy.mockRestore();
  });

  beforeEach(() => {
    delete process.env["SUPACLOUD_CUTOVER_QUIESCED"];
    capturedRequests = [];
    requireProjectOrAdminAuth.mockReset();
    requireProjectOrAdminAuth.mockResolvedValue(undefined);
    getVerifiedRequestPrincipal.mockReset();
    getVerifiedRequestPrincipal.mockResolvedValue({ id: "admin:test", type: "admin" });
    mockFetchHandler = async () =>
      new Response(JSON.stringify({ ok: true, result: { phase: "reconciled" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
  });

  test("validates Release Saga v2 contract and forwards verified principal headers to Rust opsd", async () => {
    const res = await makeRequest(`/v1/projects/${PROJECT_REF}/releases`, {
      method: "POST",
      body: JSON.stringify(validReleasePayload()),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, result: { phase: "reconciled" } });
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]?.method).toBe("POST");
    expect(capturedRequests[0]?.url).toContain(`/v1/projects/${PROJECT_REF}/releases`);
    expect(capturedRequests[0]?.headers["x-supacloud-principal-type"]).toBe("admin");
    expect(capturedRequests[0]?.headers["x-supacloud-principal-id"]).toBe("admin:test");
    expect(capturedRequests[0]?.headers["authorization"]).toBe("Bearer opsd-secret-token");
  });

  test("fences mutations with 503 MAINTENANCE_CUTOVER_IN_PROGRESS when SUPACLOUD_CUTOVER_QUIESCED=1", async () => {
    process.env["SUPACLOUD_CUTOVER_QUIESCED"] = "1";

    const res = await makeRequest(`/v1/projects/${PROJECT_REF}/releases`, {
      method: "POST",
      body: JSON.stringify(validReleasePayload()),
    });

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      error_code: "MAINTENANCE_CUTOVER_IN_PROGRESS",
    });
    expect(capturedRequests).toHaveLength(0);
  });

  test("streams SSE invocation tail from Rust data-gateway and blocks production dev-sessions", async () => {
    mockFetchHandler = async () =>
      new Response("event: invocation\nid: req-1\ndata: {\"status\":200}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });

    const tailRes = await makeRequest(
      `/v1/projects/${PROJECT_REF}/tail?slug=orders&min_status=200`,
    );
    expect(tailRes.status).toBe(200);
    expect(tailRes.headers.get("content-type")).toContain("text/event-stream");
    expect(await tailRes.text()).toContain("event: invocation");

    const prodDevRes = await makeRequest(`/v1/projects/${PROJECT_REF}/dev-sessions`, {
      method: "POST",
      body: JSON.stringify({
        environment_id: "production",
        function_slug: "orders",
        upstream_origin: DEV_TUNNEL_ORIGIN,
      }),
    });
    expect(prodDevRes.status).toBe(400);
    expect(await prodDevRes.json()).toMatchObject({
      error_code: "DEV_SESSION_REJECTED",
    });

    mockFetchHandler = async () =>
      new Response(
        JSON.stringify({
          session_id: SESSION_ID,
          project_ref: PROJECT_REF,
          environment_id: "staging",
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );

    const stagingDevRes = await makeRequest(`/v1/projects/${PROJECT_REF}/dev-sessions`, {
      method: "POST",
      body: JSON.stringify({
        environment_id: "staging",
        function_slug: "orders",
        upstream_origin: DEV_TUNNEL_ORIGIN,
        ttl_seconds: 600,
      }),
    });
    expect(stagingDevRes.status).toBe(201);
    expect(await stagingDevRes.json()).toMatchObject({
      session_id: SESSION_ID,
      environment_id: "staging",
    });
  });

  test("delegatedProjectCapability covers /releases, /tail, and /dev-sessions", () => {
    expect(
      authModule.delegatedProjectCapability(
        new Request(`${TEST_ORIGIN}/v1/projects/${PROJECT_REF}/releases`, { method: "POST" }),
        PROJECT_REF,
      ),
    ).toBe("operations.manage");
    expect(
      authModule.delegatedProjectCapability(
        new Request(`${TEST_ORIGIN}/v1/projects/${PROJECT_REF}/releases/${MUTATION_ID}`, {
          method: "GET",
        }),
        PROJECT_REF,
      ),
    ).toBe("operations.read");
    expect(
      authModule.delegatedProjectCapability(
        new Request(`${TEST_ORIGIN}/v1/projects/${PROJECT_REF}/tail`, { method: "GET" }),
        PROJECT_REF,
      ),
    ).toBe("operations.read");
    expect(
      authModule.delegatedProjectCapability(
        new Request(`${TEST_ORIGIN}/v1/projects/${PROJECT_REF}/dev-sessions`, { method: "POST" }),
        PROJECT_REF,
      ),
    ).toBe("operations.manage");
  });
});
