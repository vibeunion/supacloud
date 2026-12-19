import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../../src/config";
import { FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE } from "../../src/services/frontend-release-contract";
import { RustOpsdService } from "../../src/services/rust-opsd.service";
import {
  MAX_CUSTOM_GATEWAY_HOSTS,
  MAX_CUSTOM_GATEWAY_PATHS,
  isBlockedPostrustCustomRateLimitPath,
  normalizeCustomGatewayRoute,
  normalizeCustomGatewayRoutes,
} from "../../src/utils/custom-gateway-routes";
import {
  isGatewayTlsBlockedDomain,
  isValidGatewayDomain,
  normalizeGatewayHost,
} from "../../src/utils/gateway-domains";

const PROTO_HTTP = ["http", "://"].join("");
const PROTO_HTTPS = ["https", "://"].join("");

describe("gateway-domains validation", () => {
  test("normalizes valid domain hostnames and rejects schemes, paths, wildcards, and IPs", () => {
    expect(normalizeGatewayHost("API.Tenant.Supacloud.Local")).toBe("api.tenant.supacloud.local");
    expect(isValidGatewayDomain("api.tenant.supacloud.local")).toBe(true);
    expect(isValidGatewayDomain("*.tenant.supacloud.local")).toBe(false);
    expect(isValidGatewayDomain("127.0.0.1")).toBe(false);
    expect(isValidGatewayDomain("localhost")).toBe(false);
    expect(isValidGatewayDomain(`${PROTO_HTTPS}api.tenant.supacloud.local`)).toBe(false);
    expect(isValidGatewayDomain("api.tenant.supacloud.local/v1")).toBe(false);
  });

  test("identifies ACME TLS-blocked suffixes and NIP/SSLIP dynamic hosts", () => {
    expect(isGatewayTlsBlockedDomain("localhost")).toBe(true);
    expect(isGatewayTlsBlockedDomain("app.supacloud.local")).toBe(true);
    expect(isGatewayTlsBlockedDomain("studio.127.0.0.1.nip.io")).toBe(true);
    expect(isGatewayTlsBlockedDomain("api.10.0.0.1.sslip.io")).toBe(true);
    expect(isGatewayTlsBlockedDomain("api.tenant.supacloud.internal")).toBe(true);
  });
});

describe("custom-gateway-routes normalization", () => {
  test("enforces host/path bounds, reserved header blocks, and managed_upstream exclusivity", () => {
    expect(MAX_CUSTOM_GATEWAY_HOSTS).toBeGreaterThanOrEqual(16);
    expect(MAX_CUSTOM_GATEWAY_PATHS).toBeGreaterThanOrEqual(32);

    const normalized = normalizeCustomGatewayRoute({
      id: "edge-fn",
      hosts: ["FN.SUPACLOUD.LOCAL"],
      path: "/invoke/*",
      managed_upstream: "edge-functions",
    });
    expect(normalized.hosts).toEqual(["fn.supacloud.local"]);
    expect(normalized.managed_upstream).toBe("edge-functions");
    expect(normalized.enabled).toBe(true);

    expect(() =>
      normalizeCustomGatewayRoute({
        id: "conflict-target",
        hosts: ["fn.supacloud.local"],
        path: "/*",
        upstream: "127.0.0.1:9005",
        managed_upstream: "edge-functions",
      }),
    ).toThrow();

    expect(() =>
      normalizeCustomGatewayRoute({
        id: "reserved-header",
        hosts: ["fn.supacloud.local"],
        path: "/*",
        upstream: "127.0.0.1:9005",
        headers: { "X-Project-Ref": "forged" },
      }),
    ).toThrow("reserved header");

    expect(normalizeCustomGatewayRoutes(undefined)).toEqual([]);
  });

  test("blocks internal Postrust administrative paths from custom rate limits", () => {
    expect(isBlockedPostrustCustomRateLimitPath("/rest/v1/admin")).toBe(true);
    expect(isBlockedPostrustCustomRateLimitPath("/rest/v1/_/health")).toBe(true);
    expect(isBlockedPostrustCustomRateLimitPath("/rest/v1/rpc/graphql")).toBe(true);
    expect(isBlockedPostrustCustomRateLimitPath("/rest/v1/orders")).toBe(false);
  });
});

describe("RustOpsdService autonomous gateway barriers", () => {
  const originalFetch = globalThis.fetch;
  const originalAdminUrl = config.gatewayAdminUrl;

  beforeEach(() => {
    config.gatewayAdminUrl = `${PROTO_HTTP}127.0.0.1:2019`;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    config.gatewayAdminUrl = originalAdminUrl;
  });

  test("waitForGatewayReady, reconcileGateway, frontendReleaseGateway, and deployGatewayCertificate honor error contracts", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    let failDurability = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" && init.body.length > 0 ? JSON.parse(init.body) : null;
      calls.push({ url, method, body });

      if (url.endsWith("/health")) {
        return Response.json({ status: "healthy", tls_backend: "rustls", config_hash: "abc123" });
      }
      if (url.endsWith("/api/v1/reconcile")) {
        if (failDurability) {
          return Response.json(
            { ok: false, error_code: FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE, error: "disk sync failed" },
            { status: 503 },
          );
        }
        return Response.json({ ok: true, config_hash: "hash1", tenants: 2, frontends: 1 });
      }
      if (url.includes("/api/v1/frontends/proj1/dep1")) {
        return Response.json({ ok: true, project_ref: "proj1", deployment_id: "dep1", static_root: "/var/supacloud/frontends/proj1/dep1/build" });
      }
      if (url.endsWith("/api/v1/certificates/deploy")) {
        return Response.json({ ok: true, certificate_id: "cert-proj1", config_hash: "hash2" });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const service = new RustOpsdService();
    const readyState = await service.waitForGatewayReady({ maxAttempts: 5, intervalMs: 10 });
    expect(readyState.ready).toBe(true);
    const reconciled = await service.reconcileGateway({ projectRef: "proj1" });
    expect(reconciled.ok).toBe(true);
    expect(reconciled.tenants).toBe(2);

    const fgw = service.frontendReleaseGateway;
    expect(await fgw.readFrontendStaticRoot("proj1", "dep1")).toBe("/var/supacloud/frontends/proj1/dep1/build");

    failDurability = true;
    await expect(
      fgw.configureFrontendRoute({
        projectRef: "proj1",
        deploymentId: "dep1",
        hosts: ["app.supacloud.local"],
        root: "/var/supacloud/frontends/proj1/dep1/build",
      }),
    ).rejects.toMatchObject({ code: FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE });

    failDurability = false;
    const cert = await service.deployGatewayCertificate({
      projectRef: "proj1",
      cert: "PEM-CERT",
      key: "PEM-KEY",
      domains: ["app.supacloud.local"],
    });
    expect(cert.ok).toBe(true);
    expect(cert.certificateId).toBe("cert-proj1");
    expect(calls.length).toBeGreaterThanOrEqual(4);
  });
});
