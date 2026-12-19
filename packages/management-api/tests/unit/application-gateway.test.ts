// @supacloud-test-isolate
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../../src/config";
import {
  applicationGatewayProjectRef,
  applicationGatewayRoute,
  verifyPingapApplicationGateway,
  verifyPingapApplicationGatewayAbsent,
  type ApplicationGatewayInput,
  type PingapConfigReadback,
} from "../../src/services/application-gateway";
import { RustOpsdService } from "../../src/services/rust-opsd.service";
import { runtimeInput } from "../helpers/application-runtime";

const PROTO_HTTP = ["http", "://"].join("");
const originalFetch = globalThis.fetch;
const originalGatewayUrl = config.gatewayAdminUrl;

function input(): ApplicationGatewayInput {
  return { runtime: runtimeInput(), hosts: { api: ["reviews.supacloud.local"] } };
}

function buildPingapDoc(desired: ApplicationGatewayInput): PingapConfigReadback {
  const expected = applicationGatewayRoute(desired);
  const locations: PingapConfigReadback["locations"] = {};
  const upstreams: PingapConfigReadback["upstreams"] = {};
  const locationNames: string[] = [];

  for (const target of expected.targets) {
    const locName = `loc_app_${target.target}`;
    const upName = `up_app_${target.target}`;
    upstreams[upName] = { addrs: [`127.0.0.1:${target.port}`] };
    locations[locName] = {
      host: target.hosts.join(","),
      path: "/",
      upstream: upName,
      weight: 2048,
      remark: `@id:${target.remarkId}`,
    };
    locationNames.push(locName);
  }

  locations["loc_fallback"] = {
    path: "/",
    upstream: "up_fallback",
    weight: 100,
    remark: "@id:fallback",
  };
  upstreams["up_fallback"] = { addrs: ["127.0.0.1:9090"] };
  locationNames.push("loc_fallback");

  return {
    locations,
    upstreams,
    servers: {
      supacloud_http: { locations: locationNames },
    },
  };
}

beforeEach(() => {
  config.gatewayAdminUrl = `${PROTO_HTTP}127.0.0.1:2019`;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  config.gatewayAdminUrl = originalGatewayUrl;
});

describe("application gateway Pingap contract & RustOpsdService RPCs", () => {
  test("binds activation and all HTTP targets, leaving worker targets unrouted", () => {
    const desired = input();
    const { id, targets } = applicationGatewayRoute(desired);
    expect(id).toStartWith("route-application-demo-");
    expect(applicationGatewayProjectRef(id)).toBe("demo");
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      target: "api",
      hosts: ["reviews.supacloud.local"],
      port: 31000,
    });
    expect(targets[0]?.remarkId).toContain(desired.runtime.activationId);

    const doc = buildPingapDoc(desired);
    expect(() => verifyPingapApplicationGateway(doc, desired)).not.toThrow();

    const moved = structuredClone(desired);
    moved.runtime.activationId = "11234567-89ab-4def-8123-456789abcdef";
    expect(applicationGatewayRoute(moved).id).toBe(id);
    expect(() => verifyPingapApplicationGateway(doc, moved)).toThrow("READBACK_MISMATCH");
  });

  test("rejects missing bindings, worker bindings, wildcard hosts, and duplicate hosts", () => {
    const invalidSchemeHost = `${PROTO_HTTP}reviews.supacloud.local`;
    const bindings: ApplicationGatewayInput["hosts"][] = [
      {},
      { jobs: ["jobs.supacloud.local"] },
      { api: ["*.supacloud.local"] },
      { api: ["reviews.supacloud.local", "REVIEWS.SUPACLOUD.LOCAL"] },
      { api: [invalidSchemeHost] },
    ];
    for (const hosts of bindings) {
      expect(() => applicationGatewayRoute({ ...input(), hosts })).toThrow();
    }
  });

  test("verifies multi-target Pingap readback and detects host or weight shadowing conflicts", () => {
    const desired = input();
    desired.runtime.release.targets.push({
      name: "web",
      kind: "http",
      object_id: "d".repeat(64),
      entrypoint: "bundle/index.js",
    });
    desired.runtime.ports = { api: 31000, web: 31001 };
    desired.hosts = { api: ["reviews.supacloud.local"], web: ["web.supacloud.local"] };

    const doc = buildPingapDoc(desired);
    expect(() => verifyPingapApplicationGateway(doc, desired)).not.toThrow();

    // Host-unrestricted location with equal/higher weight conflicts
    const shadowed = structuredClone(doc);
    shadowed.locations["loc_shadow"] = {
      path: "/",
      upstream: "up_fallback",
      weight: 4096,
    };
    shadowed.servers["supacloud_http"]!.locations!.push("loc_shadow");
    expect(() => verifyPingapApplicationGateway(shadowed, desired)).toThrow("HOST_CONFLICT");

    // Overlapping wildcard host conflicts
    const wildcardConflict = structuredClone(doc);
    wildcardConflict.locations["loc_wild"] = {
      host: "*.supacloud.local",
      path: "/",
      upstream: "up_fallback",
      weight: 500,
    };
    wildcardConflict.servers["supacloud_http"]!.locations!.push("loc_wild");
    expect(() => verifyPingapApplicationGateway(wildcardConflict, desired)).toThrow("HOST_CONFLICT");
  });

  test("verifies retired activation and port absence cleanly", () => {
    const old = input();
    const activeDoc = buildPingapDoc(old);
    expect(() => verifyPingapApplicationGatewayAbsent(activeDoc, old)).toThrow("STILL_ROUTED");

    const next = structuredClone(old);
    next.runtime.activationId = "11234567-89ab-4def-8123-456789abcdef";
    next.runtime.ports = { api: 32000 };
    const nextDoc = buildPingapDoc(next);
    expect(() => verifyPingapApplicationGatewayAbsent(nextDoc, old)).not.toThrow();

    // Aliased upstream pointing to old port is still considered routed
    nextDoc.upstreams["up_alias"] = { addrs: ["127.0.0.1:31000"] };
    nextDoc.locations["loc_alias"] = { host: "other.supacloud.local", path: "/", upstream: "up_alias", weight: 100 };
    nextDoc.servers["supacloud_http"]!.locations!.push("loc_alias");
    expect(() => verifyPingapApplicationGatewayAbsent(nextDoc, old)).toThrow("STILL_ROUTED");
  });

  test("RustOpsdService.applicationDeploymentGateway dispatches stage, verify, verify-absent, and remove barriers", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (req: string | URL | Request, init?: RequestInit) => {
      const url = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, body });
      return Response.json({ ok: true, config_hash: "h1" });
    }) as typeof fetch;

    const opsd = new RustOpsdService();
    const gw = opsd.applicationDeploymentGateway;
    const desired = input();

    await gw.configureApplicationRoute(desired);
    await gw.verifyApplicationRoute(desired);
    await gw.removeApplicationRoute(desired);
    await gw.verifyApplicationRouteAbsent(desired);

    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      "/api/v1/reconcile",
      "/api/v1/applications/verify",
      "/api/v1/reconcile",
      "/api/v1/applications/verify-absent",
    ]);
    expect(calls[0]?.body).toMatchObject({
      project_ref: "demo",
      application_upsert: desired,
    });
    expect(calls[2]?.body).toMatchObject({
      project_ref: "demo",
      application_remove: {
        project_ref: "demo",
        application_id: desired.runtime.release.application_id,
        environment_id: desired.runtime.environmentId,
        activation_id: desired.runtime.activationId,
      },
    });
  });
});
