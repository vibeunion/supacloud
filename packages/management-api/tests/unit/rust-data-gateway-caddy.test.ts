// @supacloud-test-isolate — overrides globalThis.fetch and shared gateway config flags.
import { afterEach, describe, expect, mock, test } from "bun:test";
import { DATA_PLANE_SNAPSHOT_SCHEMA } from "@supacloud/delivery/release-saga-contract";
import { config } from "../../src/config";
import { allocateDataPlanePort } from "../../src/services/dataplane-runtime.service";
import { CaddyGatewayProvider } from "../../src/services/gateway.service";
import { RustOpsdService } from "../../src/services/rust-opsd.service";

type CapturedCall = { url: string; method: string; body: unknown };

const originalRustDataGatewayEnabled = config.rustDataGatewayEnabled;
const originalRustDataGatewayInternal = config.rustDataGatewayInternal;

afterEach(() => {
    config.rustDataGatewayEnabled = originalRustDataGatewayEnabled;
    config.rustDataGatewayInternal = originalRustDataGatewayInternal;
});

function recordFrom(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
}

function captureFetch(calls: CapturedCall[]) {
    const originalFetch = globalThis.fetch;
    let loadedConfig: unknown = null;
    globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string"
            ? input
            : input instanceof URL
                ? input.toString()
                : input.url;
        const method = init?.method || "GET";
        let body: unknown = null;
        if (typeof init?.body === "string" && init.body.length > 0) {
            try {
                body = JSON.parse(init.body) as unknown;
            } catch {
                body = init.body;
            }
        }
        calls.push({ url, method, body });
        if (method === "POST" && url.endsWith("/load")) loadedConfig = body;
        if (method === "GET" && url.endsWith("/config/")) {
            return Promise.resolve(Response.json(loadedConfig ?? {}));
        }
        if (method === "GET" && url.endsWith("/config/apps/http/servers/supacloud/routes")) {
            const configRecord = recordFrom(loadedConfig);
            const apps = recordFrom(configRecord["apps"]);
            const http = recordFrom(apps["http"]);
            const servers = recordFrom(http["servers"]);
            const server = recordFrom(servers["supacloud"]);
            return Promise.resolve(Response.json(server["routes"] ?? []));
        }
        return Promise.resolve(new Response(JSON.stringify({ id: "cert_123", data: [] })));
    }) as unknown as typeof fetch;
    return () => {
        globalThis.fetch = originalFetch;
    };
}

function findHandlerDeep(value: unknown, handlerName: string): Record<string, unknown> | undefined {
    if (Array.isArray(value)) {
        for (const child of value) {
            const found = findHandlerDeep(child, handlerName);
            if (found) return found;
        }
        return undefined;
    }
    if (value === null || typeof value !== "object") return undefined;
    const record = value as Record<string, unknown>;
    if (record["handler"] === handlerName) return record;
    for (const child of Object.values(record)) {
        const found = findHandlerDeep(child, handlerName);
        if (found) return found;
    }
    return undefined;
}

function loadRoutes(calls: CapturedCall[]): Record<string, unknown>[] {
    const load = calls.filter((call) => call.method === "POST" && call.url.endsWith("/load")).at(-1);
    const body = recordFrom(load?.body);
    const apps = recordFrom(body["apps"]);
    const http = recordFrom(apps["http"]);
    const servers = recordFrom(http["servers"]);
    const server = recordFrom(servers["supacloud"]);
    const routes = server["routes"];
    return Array.isArray(routes) ? routes.map(recordFrom) : [];
}

function findRoute(routes: Record<string, unknown>[], id: string): Record<string, unknown> {
    const route = routes.find((candidate) => candidate["@id"] === id);
    expect(route).toBeDefined();
    return route ?? {};
}

function proxyOf(route: Record<string, unknown>): Record<string, unknown> {
    const proxy = findHandlerDeep(route, "reverse_proxy");
    expect(proxy).toBeDefined();
    return proxy ?? {};
}

function requestHeadersOf(proxy: Record<string, unknown>): Record<string, unknown> {
    const headers = recordFrom(proxy["headers"]);
    const request = recordFrom(headers["request"]);
    return recordFrom(request["set"]);
}

describe("Rust data-gateway Caddy routing, reserved ports, and snapshot sync", () => {
    test("keeps legacy tenant function and storage routes when rust data gateway is disabled", async () => {
        config.rustDataGatewayEnabled = false;
        config.rustDataGatewayInternal = "127.0.0.1:9112";
        const calls: CapturedCall[] = [];
        const restore = captureFetch(calls);
        try {
            const result = await new CaddyGatewayProvider().setupUpstream("testref123", 3000, 9999, {
                rust_data_gateway_enabled: false,
            });
            expect(result.success).toBe(true);
            const routes = loadRoutes(calls);
            const functions = findRoute(routes, "route-project-testref123-functions");
            const storage = findRoute(routes, "route-project-testref123-storage");
            const storageResumable = findRoute(routes, "route-project-testref123-storage-resumable");

            const functionsProxy = proxyOf(functions);
            const storageProxy = proxyOf(storage);
            const storageResumableProxy = proxyOf(storageResumable);

            expect(functionsProxy["upstreams"]).toEqual([
                { dial: `127.0.0.1:${config.port}` },
                { dial: config.edgeRuntimeInternal },
            ]);
            expect(storageProxy["upstreams"]).toEqual([
                { dial: `127.0.0.1:${config.port}` },
                { dial: config.storageDataPlaneInternal },
            ]);
            expect(storageResumableProxy["upstreams"]).toEqual(storageProxy["upstreams"]);

            for (const proxy of [functionsProxy, storageProxy, storageResumableProxy]) {
                const headers = requestHeadersOf(proxy);
                expect(headers["x-supacloud-project-ref"]).toBeUndefined();
            }
        } finally {
            restore();
        }
    });

    test("routes functions and storage through rust data-gateway with project-ref header when enabled", async () => {
        config.rustDataGatewayEnabled = true;
        config.rustDataGatewayInternal = "127.0.0.1:9112";
        const calls: CapturedCall[] = [];
        const restore = captureFetch(calls);
        try {
            const result = await new CaddyGatewayProvider().setupUpstream("testref123", 3000, 9999);
            expect(result.success).toBe(true);
            const routes = loadRoutes(calls);
            const functions = findRoute(routes, "route-project-testref123-functions");
            const storage = findRoute(routes, "route-project-testref123-storage");
            const storageResumable = findRoute(routes, "route-project-testref123-storage-resumable");

            const functionsProxy = proxyOf(functions);
            const storageProxy = proxyOf(storage);
            const storageResumableProxy = proxyOf(storageResumable);

            expect(originalRustDataGatewayEnabled).toBe(true);
            expect(config.dataGatewayEngine).toBe("rust");
            expect(functionsProxy["upstreams"]).toEqual([
                { dial: config.rustDataGatewayInternal },
            ]);
            expect(storageProxy["upstreams"]).toEqual([
                { dial: config.rustDataGatewayInternal },
                { dial: config.storageDataPlaneInternal },
            ]);
            expect(storageResumableProxy["upstreams"]).toEqual(storageProxy["upstreams"]);

            for (const proxy of [functionsProxy, storageProxy, storageResumableProxy]) {
                const headers = requestHeadersOf(proxy);
                expect(headers["x-supacloud-project-ref"]).toEqual(["testref123"]);
                expect(headers["Host"]).toEqual([`testref123.api.${config.baseDomain}`]);
                expect(headers["X-Forwarded-Host"]).toEqual([`testref123.api.${config.baseDomain}`]);
            }
        } finally {
            restore();
        }
    });

    test("honors per-project rust_data_gateway_enabled and explicit storagePort overrides", async () => {
        config.rustDataGatewayEnabled = false;
        config.rustDataGatewayInternal = "127.0.0.1:9112";
        const calls: CapturedCall[] = [];
        const restore = captureFetch(calls);
        try {
            const result = await new CaddyGatewayProvider().setupUpstream(
                "testref123",
                3000,
                9999,
                { rust_data_gateway_enabled: true },
                { storagePort: 9125 },
            );
            expect(result.success).toBe(true);
            const routes = loadRoutes(calls);
            const functions = findRoute(routes, "route-project-testref123-functions");
            const storage = findRoute(routes, "route-project-testref123-storage");

            expect(proxyOf(functions)["upstreams"]).toEqual([
                { dial: config.rustDataGatewayInternal },
            ]);
            expect(proxyOf(storage)["upstreams"]).toEqual([{ dial: "127.0.0.1:9125" }]);
            expect(requestHeadersOf(proxyOf(storage))["x-supacloud-project-ref"]).toBeUndefined();
        } finally {
            restore();
        }
    });

    test("reserves Rust daemon ports from dynamic tenant allocation", () => {
        const candidates = [9110, 9111, 9112, 9113, 9114];
        const occupied = candidates.filter((port) => port !== 9110 && port !== 9112 && port !== 9114);
        expect(() => allocateDataPlanePort("reserved-port-probe", occupied, 9110, candidates.length))
            .toThrow("No available data plane port");
    });

    test("publishes a snapshot to opsd and reloads data-gateway in order", async () => {
        const calls: Array<{
            url: string;
            method: string;
            headers: Record<string, string>;
            body: unknown;
        }> = [];
        const service = new RustOpsdService({
            opsdBaseUrl: "http://127.0.0.1:9110",
            opsdControlToken: "opsd-secret-token",
            dataGatewayBaseUrl: "http://127.0.0.1:9112",
            dataGatewayInternalToken: "dgw-secret-token",
            fetchImpl: async (input, init) => {
                const url = typeof input === "string"
                    ? input
                    : input instanceof URL
                        ? input.toString()
                        : input.url;
                let body: unknown = null;
                if (typeof init?.body === "string" && init.body.length > 0) {
                    body = JSON.parse(init.body) as unknown;
                }
                calls.push({
                    url,
                    method: init?.method ?? "GET",
                    headers: Object.fromEntries(new Headers(init?.headers)),
                    body,
                });
                return new Response(JSON.stringify({ ok: true, generation: 42 }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            },
        });

        const tenant = {
            projectRef: "testref123",
            status: "active" as const,
            postrustPort: 3101,
            rateLimitRps: 240,
            storageMaxObjectBytes: 1_073_741_824,
            opaqueKeys: [],
            jwksPublicKeys: [],
            backgroundRoutes: {},
            activeFunctionReleaseId: null,
            activeFrontendReleaseId: null,
        };
        const result = await service.syncTenantsToDataPlane({
            generation: 42,
            globalMaintenanceQuiesced: false,
            tenants: { testref123: tenant },
        });

        expect(calls.map((call) => call.url)).toEqual([
            "http://127.0.0.1:9110/v1/ops/snapshot/publish",
            "http://127.0.0.1:9112/internal/snapshot/reload",
        ]);
        expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
        expect(calls[0]?.headers["authorization"]).toBe("Bearer opsd-secret-token");
        expect(calls[1]?.headers["authorization"]).toBe("Bearer dgw-secret-token");
        const published = recordFrom(calls[0]?.body);
        expect(published["schema"]).toBe(DATA_PLANE_SNAPSHOT_SCHEMA);
        expect(published["generation"]).toBe(42);
        expect(published["globalMaintenanceQuiesced"]).toBe(false);
        expect(typeof published["issuedAt"]).toBe("string");
        expect(published["signatureHmacSha256"]).toBe("0".repeat(64));
        expect(recordFrom(published["tenants"])["testref123"]).toEqual(tenant);
        expect(result.ok).toBe(true);
        expect(result.status).toBe(200);
        expect(result.publish.ok).toBe(true);
        expect(result.reload?.ok).toBe(true);

        const reconciled = await service.reconcileTenantsFromDatabase({
            loadProjects: async () => [
                {
                    ref: "testref123",
                    status: "active",
                    config: { pgrst_port: 3109, background_routes: { orders: ["/async/*"] } },
                    publishable_key: "sb_publishable_live_abc",
                    secret_key_hash: "a".repeat(64),
                },
            ],
        });
        expect(reconciled.ok).toBe(true);
        expect(reconciled.tenantCount).toBe(1);
        const postrustReload = await service.reloadPostrustSchema("testref123");
        expect(postrustReload.ok).toBe(true);
        expect(calls.at(-1)?.url.endsWith("/v1/projects/testref123/postrust/reload")).toBe(true);
    });
});
