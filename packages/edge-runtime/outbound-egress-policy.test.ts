import { describe, expect, test } from "bun:test";
import { createEdgeOutboundFetch, isBlockedEdgeOutboundAddress } from "./outbound-egress-policy";

describe("edge-runtime outbound egress policy", () => {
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
    expect(isBlockedEdgeOutboundAddress("8.8.8.8")).toBe(false);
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
});
