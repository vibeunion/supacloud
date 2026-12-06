import { describe, expect, test } from "bun:test";
import { createApplicationRoutes } from "../../src/routes/applications";
import { jwtService } from "../../src/services/jwt.service";

describe("Application Sandbox Proxy & Mock JWT", () => {
  test("generateSandboxJwt signs short-lived tokens and strips reserved claim overrides", async () => {
    const minted = await jwtService.generateSandboxJwt("super-secret-jwt-key-32-characters-long", {
      role: "authenticated",
      sub: "user_alice",
      email: "alice@example.com",
      claims: {
        role: "service_role",
        iss: "evil",
        org_id: "org_42",
      },
      ttlSec: 5000,
    });

    expect(minted.payload["role"]).toBe("authenticated");
    expect(minted.payload["iss"]).toBe("supabase");
    expect(minted.payload["supacloud_sandbox"]).toBe(true);
    expect(minted.payload["org_id"]).toBe("org_42");
    expect(minted.payload["sub"]).toBe("user_alice");
    const iat = Number(minted.payload["iat"]);
    const exp = Number(minted.payload["exp"]);
    expect(exp - iat).toBe(900);
    expect(minted.token.split(".")).toHaveLength(3);
  });

  test("POST /sandbox/invoke rejects SSRF paths, mints sandbox JWT, and forwards to Edge Runtime", async () => {
    const forwarded: Array<{ url: string; headers: Headers; method: string; body?: string }> = [];
    const routes = createApplicationRoutes({
      authorize: async () => undefined,
      projectExists: async () => true,
      sandboxProjectLookup: async () => ({
        jwt_secret: "test-jwt-secret-key-at-least-32-chars",
        anon_key: "anon-key-1",
      }),
      sandboxFetch: async (input, init) => {
        forwarded.push({
          url: String(input),
          headers: new Headers(init?.headers),
          method: init?.method ?? "GET",
          ...(typeof init?.body === "string" ? { body: init.body } : {}),
        });
        return new Response(JSON.stringify({ ok: true, echoed: true }), {
          status: 200,
          headers: { "content-type": "application/json", "x-supacloud-trace-id": "tr-abc123" },
        });
      },
    });

    const ssrfRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_alpha/applications/sandbox/invoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          method: "GET",
          path: "http://169.254.169.254/latest/meta-data",
        }),
      }),
    );
    expect(ssrfRes.status).toBe(400);

    const traversalRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_alpha/applications/sandbox/invoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          method: "GET",
          path: "/../../etc/passwd",
        }),
      }),
    );
    expect(traversalRes.status).toBe(400);

    const okRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_alpha/applications/sandbox/invoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          method: "POST",
          path: "/applications/commands/orders.create",
          role: "authenticated",
          sub: "u_99",
          claims: { tenant_id: "t_1" },
          idempotency_key: "idem-sandbox-1",
          body: { amount: 500 },
        }),
      }),
    );
    expect(okRes.status).toBe(200);
    const json = (await okRes.json()) as {
      status: number;
      trace_id: string;
      sandbox_jwt_claims: { role: string; sub: string; tenant_id: string };
      body: { ok: boolean };
    };
    expect(json.status).toBe(200);
    expect(json.trace_id).toBe("tr-abc123");
    expect(json.sandbox_jwt_claims.role).toBe("authenticated");
    expect(json.sandbox_jwt_claims.sub).toBe("u_99");
    expect(json.sandbox_jwt_claims.tenant_id).toBe("t_1");
    expect(json.body.ok).toBe(true);

    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]!.url).toContain("/functions/v1/applications/commands/orders.create");
    expect(forwarded[0]!.headers.get("authorization")).toMatch(/^Bearer /);
    expect(forwarded[0]!.headers.get("idempotency-key")).toBe("idem-sandbox-1");
    expect(forwarded[0]!.headers.get("x-supacloud-sandbox-role")).toBe("authenticated");
  });
});
