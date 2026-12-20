// @supacloud-test-isolate
import { afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Elysia } from "elysia";
import {
  POSTRUST_GRAPHQL_EVALUATION_ENV,
  POSTRUST_GRAPHQL_EVALUATION_PATHS,
  POSTRUST_GRAPHQL_UPSTREAM_URI,
  postrustGraphqlEvaluationEnabled,
} from "../../src/services/postrust-graphql-evaluation";
import {
  sdkProxyInternals,
  sdkProxyRoutes,
  setSdkProxyFetchForTests,
  setSdkProxySqlForTests,
} from "../../src/routes/sdk-proxy";

const PROTO_HTTP = ["http", "://"].join("");
const PUBLISHED_POSTRUST_PATHS = [
  "/api/graphql",
  "/v1/graphql",
  "/v1alpha1/graphql",
  "/v1/graphql/ws",
  "/admin/graphql",
  "/internal/postrust/graphql/ws",
];

const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  delete process.env[POSTRUST_GRAPHQL_EVALUATION_ENV];
  setSdkProxyFetchForTests();
  setSdkProxySqlForTests();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

test("the evaluation flag is closed unless the value is the exact string true", () => {
  expect(postrustGraphqlEvaluationEnabled(undefined)).toBe(false);
  expect(postrustGraphqlEvaluationEnabled("")).toBe(false);
  expect(postrustGraphqlEvaluationEnabled("false")).toBe(false);
  expect(postrustGraphqlEvaluationEnabled("1")).toBe(false);
  expect(postrustGraphqlEvaluationEnabled("yes")).toBe(false);
  expect(postrustGraphqlEvaluationEnabled("TRUE")).toBe(false);
  expect(postrustGraphqlEvaluationEnabled(" true")).toBe(false);
  expect(postrustGraphqlEvaluationEnabled("true")).toBe(true);
  expect(process.env[POSTRUST_GRAPHQL_EVALUATION_ENV]).toBeUndefined();
  expect(postrustGraphqlEvaluationEnabled()).toBe(false);
});

test("Rust Pingap compiler rewrites /graphql/v1 to /v1/graphql and never exposes raw evaluation paths on public tenant hosts", () => {
  const compilerSource = readFileSync(
    resolve(import.meta.dir, "../../../../crates/pingap-edge/src/compiler.rs"),
    "utf8",
  );
  expect(compilerSource).toContain('path: Some("/graphql/v1".to_owned())');
  expect(compilerSource).toContain(`TomlValue::String("${POSTRUST_GRAPHQL_UPSTREAM_URI}".to_owned())`);
  for (const blocked of [...PUBLISHED_POSTRUST_PATHS.filter((p) => p !== POSTRUST_GRAPHQL_UPSTREAM_URI), ...POSTRUST_GRAPHQL_EVALUATION_PATHS]) {
    expect(compilerSource).not.toContain(`path: Some("${blocked}".to_owned())`);
  }
});

test("the management listener opens the evaluation path only for a project service_role credential", async () => {
  const forwarded: Array<{ url: string; headers: Headers }> = [];
  spies.push(spyOn(sdkProxyInternals, "resolveProjectRefFromApiKey").mockResolvedValue("evalref"));
  spies.push(
    spyOn(sdkProxyInternals, "resolveProjectApiKey").mockImplementation(async (candidate: string) =>
      candidate === "service-key"
        ? { ref: "evalref", role: "service_role", kind: "service_role", upstreamKey: "legacy-service-jwt" }
        : null,
    ),
  );
  spies.push(spyOn(sdkProxyInternals, "resolveProjectServiceRoleKey").mockResolvedValue("legacy-service-jwt"));
  setSdkProxySqlForTests(async () => [{ config: { postrust_port: 7361, gotrue_port: 8361 } }]);
  setSdkProxyFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
    forwarded.push({
      url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      headers: new Headers(init?.headers),
    });
    return Response.json({ data: { __typename: "query" } });
  }) as typeof fetch);
  const app = new Elysia().use(sdkProxyRoutes);
  const headers = { apikey: "fixture", "content-type": "application/json" };
  const body = JSON.stringify({ query: "query { __typename }" });

  const publicGraphql = await app.handle(
    new Request(`${PROTO_HTTP}127.0.0.1/graphql/v1`, { method: "POST", headers, body }),
  );
  expect(publicGraphql.status).toBe(200);
  expect(forwarded.map((call) => call.url)).toEqual([`${PROTO_HTTP}127.0.0.1:7361/v1/graphql`]);
  expect(forwarded[0]?.headers.get("accept-profile")).toBeNull();
  expect(forwarded[0]?.headers.get("content-profile")).toBeNull();

  forwarded.length = 0;
  const closed = await app.handle(
    new Request(`${PROTO_HTTP}127.0.0.1/internal/postrust/graphql`, { method: "POST", headers, body }),
  );
  expect(closed.status).toBe(404);
  expect(forwarded).toEqual([]);

  process.env[POSTRUST_GRAPHQL_EVALUATION_ENV] = "true";
  for (const path of ["/internal/postrust/graphql", "/v1/graphql", "/api/graphql"]) {
    const response = await app.handle(
      new Request(`${PROTO_HTTP}127.0.0.1${path}`, {
        method: "POST",
        headers: { ...headers, authorization: "Bearer user.jwt" },
        body,
      }),
    );
    expect(response.status).toBe(path === "/internal/postrust/graphql" ? 401 : 404);
  }
  expect(forwarded).toEqual([]);

  const opened = await app.handle(
    new Request(`${PROTO_HTTP}127.0.0.1/internal/postrust/graphql`, {
      method: "POST",
      headers: {
        apikey: "service-key",
        authorization: "Bearer user.jwt",
        "content-type": "application/json",
      },
      body,
    }),
  );
  expect(opened.status).toBe(200);
  expect(forwarded.map((call) => call.url)).toEqual([`${PROTO_HTTP}127.0.0.1:7361/v1/graphql`]);
  expect(forwarded[0]?.headers.get("authorization")).toBe("Bearer user.jwt");
  expect(forwarded[0]?.headers.get("accept-profile")).toBeNull();
  expect(forwarded[0]?.headers.get("content-profile")).toBeNull();
});
