import { describe, expect, test } from "bun:test";
import {
  normalizeFrontendCacheRules,
  normalizeFrontendResponseHeaders,
} from "../../src/utils/frontend-response-policy";
import {
  parseFrontendDeployment,
  parseFrontendDeploymentUpdate,
} from "../../src/utils/frontend-deployment-record";

const validConfig = {
  name: "volt-im",
  framework: "static" as const,
  domain: "im.example.com",
  custom_domains: [] as string[],
  build_command: "",
  output_dir: "dist",
  install_command: "",
  node_version: "20",
  health_check_path: "/",
  response_headers: {
    "Content-Security-Policy": "default-src 'self'; frame-ancestors 'self' https://app.example.com",
    "Permissions-Policy": 'camera=(), microphone=(self "https://app.example.com"), geolocation=()',
  },
  cache_rules: [{ path: "/config.json", cache_control: "no-store" }],
  env_vars: {},
};

describe("frontend response headers", () => {
  test("keeps declared header names and values", () => {
    const headers = normalizeFrontendResponseHeaders(validConfig.response_headers);
    expect(headers).toEqual(validConfig.response_headers);
  });

  test("returns undefined when omitted", () => {
    expect(normalizeFrontendResponseHeaders(undefined)).toBeUndefined();
  });

  test("rejects header names with separators or whitespace", () => {
    expect(() => normalizeFrontendResponseHeaders({ "X Bad": "value" })).toThrow();
    expect(() => normalizeFrontendResponseHeaders({ "X-Test:": "value" })).toThrow();
    expect(() => normalizeFrontendResponseHeaders({ "": "value" })).toThrow();
  });

  test("rejects control characters in header values", () => {
    expect(() => normalizeFrontendResponseHeaders({ "X-Test": "ok\r\nInjected: 1" })).toThrow();
    expect(() => normalizeFrontendResponseHeaders({ "X-Test": "line\nbreak" })).toThrow();
  });

  test("rejects duplicate header names ignoring case", () => {
    expect(() => normalizeFrontendResponseHeaders({ "X-Test": "a", "x-test": "b" })).toThrow();
  });

  test("rejects more headers than the limit", () => {
    const headers: Record<string, string> = {};
    for (let index = 0; index < 33; index++) headers[`X-Test-${index}`] = "value";
    expect(() => normalizeFrontendResponseHeaders(headers)).toThrow();
  });
});

describe("frontend cache rules", () => {
  test("keeps declared path overrides", () => {
    expect(normalizeFrontendCacheRules([{ path: "/config.json", cache_control: "no-store" }])).toEqual([
      { path: "/config.json", cache_control: "no-store" },
    ]);
    expect(normalizeFrontendCacheRules([{ path: "/assets/*", cache_control: "public, max-age=60" }])).toEqual([
      { path: "/assets/*", cache_control: "public, max-age=60" },
    ]);
  });

  test("returns undefined when omitted", () => {
    expect(normalizeFrontendCacheRules(undefined)).toBeUndefined();
  });

  test("rejects paths that do not start with a slash or contain unsafe characters", () => {
    expect(() => normalizeFrontendCacheRules([{ path: "config.json", cache_control: "no-store" }])).toThrow();
    expect(() => normalizeFrontendCacheRules([{ path: "/a b", cache_control: "no-store" }])).toThrow();
    expect(() => normalizeFrontendCacheRules([{ path: "/a\nb", cache_control: "no-store" }])).toThrow();
  });

  test("rejects unknown rule keys and invalid Cache-Control values", () => {
    expect(() => normalizeFrontendCacheRules([{ path: "/config.json", cache_control: "no-store", extra: "x" }])).toThrow();
    expect(() => normalizeFrontendCacheRules([{ path: "/config.json", cache_control: "" }])).toThrow();
    expect(() => normalizeFrontendCacheRules([{ path: "/config.json", cache_control: "no-store\r\n" }])).toThrow();
    expect(() => normalizeFrontendCacheRules("no-store")).toThrow();
  });
});

describe("frontend deployment record", () => {
  test("parses response policy fields from deployment configuration and record", () => {
    const update = parseFrontendDeploymentUpdate({
      response_headers: validConfig.response_headers,
      cache_rules: validConfig.cache_rules,
    });
    expect(update.response_headers).toEqual(validConfig.response_headers);
    expect(update.cache_rules).toEqual(validConfig.cache_rules);

    const created = new Date().toISOString();
    const deployment = parseFrontendDeployment({
      id: "dep123",
      project_ref: "proj123",
      status: "success",
      created_at: created,
      updated_at: created,
      deployment_url: "https://im.example.com",
      ...validConfig,
    }, "proj123", "dep123");
    expect(deployment.response_headers).toEqual(validConfig.response_headers);
    expect(deployment.cache_rules).toEqual(validConfig.cache_rules);
  });

  test("rejects malformed response policy fields", () => {
    expect(() => parseFrontendDeploymentUpdate({ response_headers: { "X-Test": 1 } })).toThrow();
    expect(() => parseFrontendDeploymentUpdate({ cache_rules: [{ path: "/config.json" }] })).toThrow();
    expect(() => parseFrontendDeploymentUpdate({ cache_rules: "no-store" })).toThrow();
  });
});
