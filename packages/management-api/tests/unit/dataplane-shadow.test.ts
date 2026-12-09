// @supacloud-test-isolate
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import {
  canonicalizeJsonValue,
  compareShadowResponses,
  getShadowReport,
  isShadowEligibleGraphqlRequest,
  isShadowEligibleRestRequest,
  parseDataPlaneShadowConfig,
  recordShadowObservation,
  resetShadowReport,
} from "../../src/services/dataplane-shadow.service";
import {
  sdkProxyInternals,
  sdkProxyRoutes,
  setSdkProxyFetchForTests,
  setSdkProxySqlForTests,
} from "../../src/routes/sdk-proxy";

const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  setSdkProxyFetchForTests();
  setSdkProxySqlForTests();
  for (const spy of spies.splice(0)) spy.mockRestore();
  resetShadowReport("shadow_demo");
  resetShadowReport("shadow_bounds");
});

describe("dataplane shadow comparison unit helpers", () => {
  test("eligibility strictly restricts shadow execution to read-only REST and GraphQL queries", () => {
    expect(isShadowEligibleRestRequest("GET")).toBe(true);
    expect(isShadowEligibleRestRequest("HEAD")).toBe(true);
    expect(isShadowEligibleRestRequest("POST")).toBe(false);
    expect(isShadowEligibleRestRequest("PUT")).toBe(false);
    expect(isShadowEligibleRestRequest("PATCH")).toBe(false);
    expect(isShadowEligibleRestRequest("DELETE")).toBe(false);

    expect(isShadowEligibleGraphqlRequest("GET")).toBe(true);
    expect(isShadowEligibleGraphqlRequest("POST", "query")).toBe(true);
    expect(isShadowEligibleGraphqlRequest("POST", "mutation")).toBe(false);
    expect(isShadowEligibleGraphqlRequest("POST", "subscription")).toBe(false);
    expect(isShadowEligibleGraphqlRequest("POST", null)).toBe(false);
  });

  test("canonicalizes JSON keys and detects status, header, and body mismatches", () => {
    expect(canonicalizeJsonValue({ b: 1, a: [{ z: 2, y: 3 }] })).toEqual({
      a: [{ y: 3, z: 2 }],
      b: 1,
    });

    const equivalent = compareShadowResponses(
      {
        status: 200,
        contentType: "application/json; charset=utf-8",
        contentRange: "0-0/1",
        contentProfile: "public",
        bodyText: JSON.stringify([{ id: 1, name: "a" }]),
      },
      {
        status: 200,
        contentType: "application/json",
        contentRange: "0-0/1",
        contentProfile: "public",
        bodyText: JSON.stringify([{ name: "a", id: 1 }]),
      },
    );
    expect(equivalent).toEqual({ matched: true, reasons: [] });

    const mismatched = compareShadowResponses(
      {
        status: 200,
        contentType: "application/json",
        contentRange: "0-0/1",
        contentProfile: "public",
        bodyText: JSON.stringify({ ok: true }),
      },
      {
        status: 406,
        contentType: "text/plain",
        contentRange: "0-0/2",
        contentProfile: "api",
        bodyText: JSON.stringify({ ok: false }),
      },
    );
    expect(mismatched.matched).toBe(false);
    expect(mismatched.reasons).toEqual([
      "status_mismatch",
      "content_type_mismatch",
      "content_range_mismatch",
      "content_profile_mismatch",
      "body_mismatch",
    ]);
  });

  test("ring buffer bounds recent diffs to 50 and strips query secrets and auth/body PII", () => {
    for (let i = 0; i < 65; i++) {
      recordShadowObservation("shadow_bounds", {
        surface: "rest",
        method: "GET",
        pathname: `/rest/v1/items?apikey=secret-${i}`,
        primaryStatus: 200,
        shadowStatus: 500,
        reasons: ["status_mismatch"],
        primaryDurationMs: 5,
        shadowDurationMs: 12,
      });
    }
    const report = getShadowReport("shadow_bounds");
    expect(report.total).toBe(65);
    expect(report.mismatched).toBe(65);
    expect(report.recent_diffs).toHaveLength(50);
    expect(report.recent_diffs[0]?.pathname).toBe("/rest/v1/items");
    expect(JSON.stringify(report)).not.toContain("secret-");
  });

  test("parses bounded shadow config defaults", () => {
    expect(parseDataPlaneShadowConfig({})).toEqual({
      enabled: false,
      sample_rate: 1,
      timeout_ms: 3000,
    });
    expect(parseDataPlaneShadowConfig({
      dataplane_shadow: { enabled: true, sample_rate: 5, timeout_ms: 50 },
    })).toEqual({
      enabled: true,
      sample_rate: 1,
      timeout_ms: 200,
    });
  });
});

describe("sdk-proxy data plane routing and read-only shadow comparison", () => {
  function setupSdkProxy(projectConfig: Record<string, unknown>) {
    spies.push(spyOn(sdkProxyInternals, "resolveProjectRefFromApiKey").mockResolvedValue("shadow_demo"));
    spies.push(spyOn(sdkProxyInternals, "resolveProjectApiKey").mockResolvedValue(null));

    const fetched: Array<{ url: string; method: string; body?: string }> = [];
    setSdkProxySqlForTests(async () => [{ config: projectConfig }]);
    setSdkProxyFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      fetched.push({ url, method, ...(body !== undefined ? { body } : {}) });
      if (url.includes(":3456") && url.includes("mismatch=1")) {
        return new Response(JSON.stringify([{ id: 1, extra: "drift" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify([{ id: 1 }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch);

    return {
      app: new Elysia().use(sdkProxyRoutes),
      fetched,
    };
  }

  test("shadows read-only REST GET and GraphQL query without delaying or shadowing mutations", async () => {
    const { app, fetched } = setupSdkProxy({
      gotrue_port: 3210,
      postrust_port: 3110,
      dataplane_port: 3456,
      active_data_plane: "postrust",
      dataplane_shadow: { enabled: true, sample_rate: 1, timeout_ms: 2000 },
    });

    // 1. Read-only REST GET shadows to :3456/rest/v1/...
    const restGet = await app.handle(new Request("http://localhost/rest/v1/items?select=id&mismatch=1", {
      method: "GET",
      headers: { apikey: "anon-token" },
    }));
    expect(restGet.status).toBe(200);
    expect(await restGet.json()).toEqual([{ id: 1 }]);

    // 2. Write REST POST must NEVER shadow
    const restPost = await app.handle(new Request("http://localhost/rest/v1/items", {
      method: "POST",
      headers: { apikey: "anon-token", "content-type": "application/json" },
      body: JSON.stringify({ name: "write-once" }),
    }));
    expect(restPost.status).toBe(200);

    // 3. Read-only GraphQL query shadows to :3456/graphql/v1
    const gqlQuery = await app.handle(new Request("http://localhost/graphql/v1", {
      method: "POST",
      headers: { apikey: "anon-token", "content-type": "application/json" },
      body: JSON.stringify({ query: "query Q { items { id } }" }),
    }));
    expect(gqlQuery.status).toBe(200);

    // 4. GraphQL mutation (even with governance off) must NEVER shadow
    const gqlMutation = await app.handle(new Request("http://localhost/graphql/v1", {
      method: "POST",
      headers: { apikey: "anon-token", "content-type": "application/json" },
      body: JSON.stringify({ query: "mutation M { insert_items(objects: []) { affected_rows } }" }),
    }));
    expect(gqlMutation.status).toBe(200);

    await Bun.sleep(30);

    const shadowCalls = fetched.filter((entry) => entry.url.includes(":3456"));
    expect(shadowCalls).toHaveLength(2);
    expect(shadowCalls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /rest/v1/items",
      "POST /graphql/v1",
    ]);

    const report = getShadowReport("shadow_demo");
    expect(report.total).toBe(2);
    expect(report.matched).toBe(1);
    expect(report.mismatched).toBe(1);
    expect(report.recent_diffs[0]?.reasons).toEqual(["body_mismatch"]);
  });

  test("routes directly to dataplane when active_data_plane is dataplane", async () => {
    const { app, fetched } = setupSdkProxy({
      gotrue_port: 3210,
      postrust_port: 3110,
      dataplane_port: 3456,
      active_data_plane: "dataplane",
      dataplane_shadow: { enabled: true, sample_rate: 1, timeout_ms: 2000 },
    });

    const restRes = await app.handle(new Request("http://localhost/rest/v1/items?select=id", {
      method: "GET",
      headers: { apikey: "anon-token" },
    }));
    expect(restRes.status).toBe(200);

    const gqlRes = await app.handle(new Request("http://localhost/graphql/v1", {
      method: "POST",
      headers: { apikey: "anon-token", "content-type": "application/json" },
      body: JSON.stringify({ query: "query Q { items { id } }" }),
    }));
    expect(gqlRes.status).toBe(200);

    expect(fetched.map((c) => new URL(c.url).host + new URL(c.url).pathname)).toEqual([
      "127.0.0.1:3456/rest/v1/items",
      "127.0.0.1:3456/graphql/v1",
    ]);
  });
});
