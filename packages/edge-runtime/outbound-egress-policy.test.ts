import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEdgeOutboundFetch,
  isBlockedEdgeOutboundAddress,
  parseEdgeProjectEgressPolicyPayload,
  parseTrustedEgressOrigins,
  trustedOriginsFromEnv,
} from "./outbound-egress-policy";
import { WorkerPool } from "./worker-pool";

describe("edge-runtime outbound egress policy", () => {
  test("parses both legacy wrapped and plural raw egress policy payloads", () => {
    const fallback = {
      enabled: true,
      mode: "denylist_private_only" as const,
      allowed_domains: [],
      denied_domains: [],
      allowed_ports: [80, 443],
      allow_private_addresses: false,
      max_redirects: 5,
    };
    const rawPolicy = {
      enabled: true,
      mode: "denylist_private_only",
      allowed_domains: ["api.example.com"],
      denied_domains: [],
      allowed_ports: [80, 443, 4018],
      allow_private_addresses: true,
      max_redirects: 3,
      channel_overrides: {
        edge_fetch: { allowed_domains: ["fetch.example.com"] },
      },
    };
    const raw = parseEdgeProjectEgressPolicyPayload(rawPolicy, fallback);
    expect(raw.allowed_ports).toEqual([80, 443, 4018]);
    expect(raw.channel_edge_fetch_domains).toEqual(["fetch.example.com"]);
    const wrapped = parseEdgeProjectEgressPolicyPayload({ policy: rawPolicy }, fallback);
    expect(wrapped.allowed_ports).toEqual([80, 443, 4018]);
    expect(wrapped.channel_edge_fetch_domains).toEqual(["fetch.example.com"]);
  });

  test("blocks private IP literals, metadata hosts, and DNS rebinding by default", async () => {
    const called: string[] = [];
    const safeFetch = createEdgeOutboundFetch(
      (async (input) => {
        called.push(String(input));
        return new Response("ok", { status: 200 });
      }) as typeof globalThis.fetch,
      {
        trustedOrigins: ["http://127.0.0.1:8080"],
        lookupImpl: async (host) => {
          if (host === "rebind.example.com") return [{ address: "127.0.0.1" }];
          return [{ address: "93.184.216.34" }];
        },
      },
    );

    await expect(safeFetch("http://127.0.0.1:9000/internal")).rejects.toThrow("egress policy");
    await expect(safeFetch("http://169.254.169.254/latest/meta-data")).rejects.toThrow("egress policy");
    await expect(safeFetch("http://rebind.example.com/steal")).rejects.toThrow("blocked private address");

    // Trusted SUPABASE_URL origin remains reachable
    const trusted = await safeFetch("http://127.0.0.1:8080/rest/v1/todos");
    expect(trusted.status).toBe(200);

    // Public hostname allowed when no outbound_hosts restriction
    const pub = await safeFetch("https://api.example.com/v1/ping");
    expect(pub.status).toBe(200);
    expect(called).toEqual([
      "http://127.0.0.1:8080/rest/v1/todos",
      "https://api.example.com/v1/ping",
    ]);
  });

  test("re-validates redirect hops and wildcard outbound_hosts", async () => {
    const safeFetch = createEdgeOutboundFetch(
      (async (input) => {
        if (String(input) === "https://public.example.com/redirect") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://10.0.0.5/secret" },
          });
        }
        return new Response("ok", { status: 200 });
      }) as typeof globalThis.fetch,
      {
        allowedHosts: ["*.example.com"],
        lookupImpl: async () => [{ address: "93.184.216.34" }],
      },
    );

    await expect(safeFetch("https://other.org/test")).rejects.toThrow("Function capability policy");
    await expect(safeFetch("https://public.example.com/redirect")).rejects.toThrow("egress policy");
    expect(isBlockedEdgeOutboundAddress("::ffff:192.168.1.1")).toBe(true);
    expect(isBlockedEdgeOutboundAddress("64:ff9b::169.254.169.254")).toBe(true);
    expect(isBlockedEdgeOutboundAddress("2002:7f00:0001::1")).toBe(true);
    expect(isBlockedEdgeOutboundAddress("2001:0000:4136:e378:8000:63bf:3fff:fdd2")).toBe(true);
    expect(isBlockedEdgeOutboundAddress("::127.0.0.1")).toBe(true);
    expect(isBlockedEdgeOutboundAddress("8.8.8.8")).toBe(false);
  });

  test("fails closed when DNS lookup errors or returns empty address set", async () => {
    const throwingDnsFetch = createEdgeOutboundFetch(
      (async () => new Response("should-not-run", { status: 200 })) as typeof globalThis.fetch,
      {
        lookupImpl: async () => {
          throw new Error("ENOTFOUND");
        },
      },
    );
    await expect(throwingDnsFetch("https://api.example.com/v1/ping")).rejects.toThrow("DNS resolution failed");

    const emptyDnsFetch = createEdgeOutboundFetch(
      (async () => new Response("should-not-run", { status: 200 })) as typeof globalThis.fetch,
      {
        lookupImpl: async () => [],
      },
    );
    await expect(emptyDnsFetch("https://api.example.com/v1/ping")).rejects.toThrow("resolved to no addresses");
  });

  test("rejects explicit policy denials before DNS lookup", async () => {
    const lookedUp: string[] = [];
    const lookupImpl = async (host: string) => {
      lookedUp.push(host);
      throw new Error("DNS lookup should not run for a denied host");
    };

    const capabilityFetcher = createEdgeOutboundFetch(
      (async () => new Response("ok")) as typeof globalThis.fetch,
      { allowedHosts: ["allowed.example.com"], lookupImpl },
    );
    await expect(capabilityFetcher("https://blocked.example.com/")).rejects.toThrow("Function capability policy");

    const allowlistFetcher = createEdgeOutboundFetch(
      (async () => new Response("ok")) as typeof globalThis.fetch,
      { mode: "allowlist", policyAllowedHosts: ["allowed.example.com"], lookupImpl },
    );
    await expect(allowlistFetcher("https://blocked.example.com/")).rejects.toThrow("allowlist");

    const denylistFetcher = createEdgeOutboundFetch(
      (async () => new Response("ok")) as typeof globalThis.fetch,
      { deniedHosts: ["blocked.example.com"], lookupImpl },
    );
    await expect(denylistFetcher("https://blocked.example.com/")).rejects.toThrow("denied");

    expect(lookedUp).toEqual([]);
  });

  test("enforces project egress mode allowlist, deniedHosts, and allowedPorts", async () => {
    const safeFetch = createEdgeOutboundFetch(
      (async () => new Response("ok", { status: 200 })) as typeof globalThis.fetch,
      {
        mode: "allowlist",
        policyAllowedHosts: ["api.openai.com", "*.trusted.dev"],
        deniedHosts: ["blocked.trusted.dev"],
        allowedPorts: [443],
        trustedOrigins: ["http://127.0.0.1:8080"],
        lookupImpl: async () => [{ address: "93.184.216.34" }],
      },
    );

    expect((await safeFetch("https://api.openai.com/v1/chat")).status).toBe(200);
    expect((await safeFetch("https://sub.trusted.dev/ok")).status).toBe(200);
    expect((await safeFetch("http://127.0.0.1:8080/rest/v1/items")).status).toBe(200);
    await expect(safeFetch("https://blocked.trusted.dev/secret")).rejects.toThrow("denied");
    await expect(safeFetch("https://unlisted.example.com/path")).rejects.toThrow("allowlist");
    await expect(safeFetch("https://api.openai.com:8443/v1/chat")).rejects.toThrow("port is blocked");
  });

  test("trustedOriginsFromEnv extracts platform origins and the configured loopback S3 endpoint", () => {
    expect(trustedOriginsFromEnv({
      SUPABASE_URL: "https://proj.example.com/auth",
      API_EXTERNAL_URL: "https://proj.example.com/rest",
      SUPACLOUD_INTERNAL_REST_URL: "http://127.0.0.1:3272/rest/v1",
      SUPACLOUD_INTERNAL_SUPABASE_URL: "http://127.0.0.1:9090",
      SUPACLOUD_EDGE_TRUSTED_S3_ENDPOINT: "http://127.0.0.1:9000",
      MALFORMED_URL: "not-a-url",
      FTP_URL: "ftp://files.example.com",
    })).toEqual([
      "https://proj.example.com",
      "http://127.0.0.1:3272",
      "http://127.0.0.1:9090",
      "http://127.0.0.1:9000",
    ]);

    expect(trustedOriginsFromEnv({
      SUPABASE_URL: "not-a-url",
      API_EXTERNAL_URL: "ftp://files.example.com",
      SUPACLOUD_INTERNAL_REST_URL: "http://127.0.0.1:54321",
      SUPACLOUD_EDGE_TRUSTED_S3_ENDPOINT: "https://objects.example.com",
    })).toEqual(["http://127.0.0.1:54321"]);
  });

  test("allows the configured loopback S3 endpoint without allowing other private origins", async () => {
    const s3 = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("s3-ok", { status: 200 });
      },
    });
    try {
      const endpoint = `http://127.0.0.1:${s3.port}`;
      const fetcher = createEdgeOutboundFetch(globalThis.fetch, {
        mode: "allowlist",
        policyAllowedHosts: ["api.example.com"],
        allowedPorts: [80, 443],
        trustedOrigins: trustedOriginsFromEnv({ SUPACLOUD_EDGE_TRUSTED_S3_ENDPOINT: endpoint }),
        allowPrivate: false,
      });
      const response = await fetcher(`${endpoint}/test-bucket/object`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("s3-ok");
      await expect(fetcher("http://127.0.0.1:1/private")).rejects.toThrow("egress policy");
    } finally {
      s3.stop(true);
    }
  });

  test("honors host SUPACLOUD_EDGE_ALLOW_PRIVATE_EGRESS across repeated worker dispatches", async () => {
    const previousAllowPrivate = process.env.SUPACLOUD_EDGE_ALLOW_PRIVATE_EGRESS;
    const projectRoot = await mkdtemp(join(tmpdir(), "supacloud-allow-private-host-"));
    const functionPath = join(projectRoot, "fn.ts");
    let server: ReturnType<typeof Bun.serve> | undefined;
    let pool: WorkerPool | undefined;

    try {
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          return new Response("private-ok", { status: 200 });
        },
      });

      await Bun.write(functionPath, `
        export default {
          async fetch() {
            const res = await fetch("http://127.0.0.1:${server.port}/probe");
            return new Response(await res.text(), { status: res.status });
          }
        }
      `);

      process.env.SUPACLOUD_EDGE_ALLOW_PRIVATE_EGRESS = "true";
      pool = new WorkerPool({ size: 1, requestTimeout: 5_000 });

      const first = await pool.dispatch({
        functionId: "proj_host_allow_private",
        projectRef: "test-project",
        functionPath,
        projectRoot,
        env: {},
        request: new Request("http://edge.local/functions/v1/probe"),
      });
      expect(first.status).toBe(200);
      expect(await first.text()).toBe("private-ok");

      const second = await pool.dispatch({
        functionId: "proj_host_allow_private",
        projectRef: "test-project",
        functionPath,
        projectRoot,
        env: {},
        request: new Request("http://edge.local/functions/v1/probe"),
      });
      expect(second.status).toBe(200);
      expect(await second.text()).toBe("private-ok");
    } finally {
      if (previousAllowPrivate === undefined) {
        delete process.env.SUPACLOUD_EDGE_ALLOW_PRIVATE_EGRESS;
      } else {
        process.env.SUPACLOUD_EDGE_ALLOW_PRIVATE_EGRESS = previousAllowPrivate;
      }
      await pool?.shutdown();
      server?.stop(true);
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  test("trusts SUPACLOUD_INTERNAL_REST_URL under strict project egress policy while blocking other loopback ports", async () => {
    const previousAllowPrivate = process.env.SUPACLOUD_EDGE_ALLOW_PRIVATE_EGRESS;
    const projectRoot = await mkdtemp(join(tmpdir(), "supacloud-internal-rest-origin-"));
    const functionPath = join(projectRoot, "fn.ts");
    let restServer: ReturnType<typeof Bun.serve> | undefined;
    let otherServer: ReturnType<typeof Bun.serve> | undefined;
    let pool: WorkerPool | undefined;

    try {
      restServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          return new Response(`rest:${url.pathname}`, { status: 200 });
        },
      });
      otherServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          return new Response("other-secret", { status: 200 });
        },
      });

      await Bun.write(functionPath, `
        export default {
          async fetch(req: Request) {
            const target = new URL(req.url).searchParams.get("target");
            if (target === "other") {
              try {
                const res = await fetch("http://127.0.0.1:${otherServer.port}/secret");
                return new Response(await res.text(), { status: res.status });
              } catch (error) {
                return new Response(error instanceof Error ? error.message : String(error), { status: 403 });
              }
            }
            const res = await fetch(\`\${process.env.SUPACLOUD_INTERNAL_REST_URL}/todos\`);
            return new Response(await res.text(), { status: res.status });
          }
        }
      `);

      delete process.env.SUPACLOUD_EDGE_ALLOW_PRIVATE_EGRESS;
      pool = new WorkerPool({ size: 1, requestTimeout: 5_000 });
      const strictEgressPolicy = {
        enabled: true,
        mode: "allowlist" as const,
        allowed_domains: ["api.example.com"],
        denied_domains: [],
        allowed_ports: [80, 443],
        allow_private_addresses: false,
        max_redirects: 5,
      };
      const env = {
        SUPACLOUD_INTERNAL_REST_URL: `http://127.0.0.1:${restServer.port}`,
      };

      const restRes = await pool.dispatch({
        functionId: "proj_internal_rest",
        projectRef: "test-project",
        functionPath,
        projectRoot,
        env,
        egressPolicy: strictEgressPolicy,
        request: new Request("http://edge.local/functions/v1/internal-rest"),
      });
      expect(restRes.status).toBe(200);
      expect(await restRes.text()).toBe("rest:/todos");

      const otherRes = await pool.dispatch({
        functionId: "proj_internal_rest",
        projectRef: "test-project",
        functionPath,
        projectRoot,
        env,
        egressPolicy: strictEgressPolicy,
        request: new Request("http://edge.local/functions/v1/internal-rest?target=other"),
      });
      expect(otherRes.status).toBe(403);
      expect(await otherRes.text()).toContain("port is blocked by project egress policy");
    } finally {
      if (previousAllowPrivate === undefined) {
        delete process.env.SUPACLOUD_EDGE_ALLOW_PRIVATE_EGRESS;
      } else {
        process.env.SUPACLOUD_EDGE_ALLOW_PRIVATE_EGRESS = previousAllowPrivate;
      }
      await pool?.shutdown();
      restServer?.stop(true);
      otherServer?.stop(true);
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  test("parseTrustedEgressOrigins normalizes valid http(s) origins and drops malformed entries", () => {
    expect(parseTrustedEgressOrigins(undefined)).toEqual([]);
    expect(parseTrustedEgressOrigins("")).toEqual([]);
    expect(parseTrustedEgressOrigins("  ")).toEqual([]);
    expect(parseTrustedEgressOrigins(
      "https://192.168.1.16:9000, http://10.0.0.5:8080/path, not-a-url, ftp://x, https://192.168.1.16:9000/",
    )).toEqual([
      "https://192.168.1.16:9000",
      "http://10.0.0.5:8080",
    ]);
  });

  test("host trusted egress origins bypass project egress port, private block and allowlist", async () => {
    // Simulates an on-premise internal service (e.g. LIMS) running on a private
    // IP and a non-standard port. Even under a strict allowlist egress policy
    // that would otherwise block it, the host-declared trusted origin remains
    // reachable while unrelated private endpoints stay blocked.
    const internal = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("lims-ok", { status: 200 });
      },
    });
    try {
      // Use a loopback server as the test double but declare a private-IP
      // trusted origin; the trusted check is origin-based, so the bypass
      // behavior under test is identical. We additionally assert the port
      // check is skipped by using the server's real ephemeral port.
      const endpoint = `http://127.0.0.1:${internal.port}`;
      const fetcher = createEdgeOutboundFetch(globalThis.fetch, {
        mode: "allowlist",
        policyAllowedHosts: ["api.example.com"],
        allowedPorts: [80, 443],
        trustedOrigins: parseTrustedEgressOrigins(endpoint),
        allowPrivate: false,
      });
      const res = await fetcher(`${endpoint}/api/auth/login`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("lims-ok");

      // Other private endpoints without a trusted origin remain blocked.
      await expect(fetcher("http://127.0.0.1:1/other")).rejects.toThrow("egress policy");
      // And unrelated public hosts are still subject to the allowlist.
      await expect(fetcher("https://unlisted.example.com/x")).rejects.toThrow("allowlist");
    } finally {
      internal.stop(true);
    }
  });

  test("worker dispatch honors host SUPACLOUD_EDGE_TRUSTED_EGRESS_ORIGINS under strict egress", async () => {
    const previousHostEnv = process.env.SUPACLOUD_EDGE_TRUSTED_EGRESS_ORIGINS;
    const projectRoot = await mkdtemp(join(tmpdir(), "supacloud-trusted-egress-origins-"));
    const functionPath = join(projectRoot, "fn.ts");
    let server: ReturnType<typeof Bun.serve> | undefined;
    let blockedServer: ReturnType<typeof Bun.serve> | undefined;
    let pool: WorkerPool | undefined;

    try {
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          return new Response("trusted-egress-ok", { status: 200 });
        },
      });
      blockedServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          return new Response("untrusted-secret", { status: 200 });
        },
      });

      await Bun.write(functionPath, `
        export default {
          async fetch(req: Request) {
            const target = new URL(req.url).searchParams.get("target");
            const url = target === "untrusted"
              ? "http://127.0.0.1:${blockedServer.port}/probe"
              : "http://127.0.0.1:${server.port}/probe";
            try {
              const res = await fetch(url);
              return new Response(await res.text(), { status: res.status });
            } catch (error) {
              return new Response(error instanceof Error ? error.message : String(error), { status: 403 });
            }
          }
        }
      `);

      // Host operators declare the internal endpoint as trusted. Even under a
      // strict project egress allowlist, the trusted origin remains reachable
      // while an unrelated private endpoint on a neighboring port stays blocked.
      process.env.SUPACLOUD_EDGE_TRUSTED_EGRESS_ORIGINS = `http://127.0.0.1:${server.port}`;

      pool = new WorkerPool({ size: 1, requestTimeout: 5_000 });
      const strictEgressPolicy = {
        enabled: true,
        mode: "allowlist" as const,
        allowed_domains: ["api.example.com"],
        denied_domains: [],
        allowed_ports: [80, 443],
        allow_private_addresses: false,
        max_redirects: 5,
      };

      const res = await pool.dispatch({
        functionId: "proj_trusted_egress",
        projectRef: "test-project",
        functionPath,
        projectRoot,
        env: {},
        egressPolicy: strictEgressPolicy,
        request: new Request("http://edge.local/functions/v1/probe"),
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("trusted-egress-ok");

      const blockedRes = await pool.dispatch({
        functionId: "proj_trusted_egress",
        projectRef: "test-project",
        functionPath,
        projectRoot,
        env: {},
        egressPolicy: strictEgressPolicy,
        request: new Request("http://edge.local/functions/v1/probe?target=untrusted"),
      });
      expect(blockedRes.status).toBe(403);
      expect(await blockedRes.text()).toContain("egress policy");
    } finally {
      if (previousHostEnv === undefined) {
        delete process.env.SUPACLOUD_EDGE_TRUSTED_EGRESS_ORIGINS;
      } else {
        process.env.SUPACLOUD_EDGE_TRUSTED_EGRESS_ORIGINS = previousHostEnv;
      }
      await pool?.shutdown();
      server?.stop(true);
      blockedServer?.stop(true);
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

});
