import { describe, expect, test } from "bun:test";
import type { SupabaseClient } from "./supabase-types.js";
import {
  SupaCloudComplianceClient,
  SupaCloudContentClient,
  SupaCloudFlagsClient,
  SupaCloudInboundWebhooksClient,
  SupaCloudLinksClient,
  SupaCloudLocksClient,
  SupaCloudMeteringClient,
  SupaCloudTabularClient,
  createSupaCloudClient,
} from "./index.js";

function makeMinimalSupabase(): SupabaseClient {
  return {
    auth: {
      getSession: async () => ({ data: { session: { access_token: "user-jwt" } } }),
    },
    functions: {
      invoke: async () => ({ data: null, error: null }),
    },
    rpc: async () => ({ data: null, error: null }),
  } as unknown as SupabaseClient;
}

describe("supacloud-js Wave 1 & Wave 2 clients", () => {
  test("createSupaCloudClient exposes all 8 Wave 1/Wave 2 sub-clients", () => {
    const client = createSupaCloudClient({
      supabase: makeMinimalSupabase(),
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-wave2",
    });
    expect(client.inboundWebhooks).toBeInstanceOf(SupaCloudInboundWebhooksClient);
    expect(client.locks).toBeInstanceOf(SupaCloudLocksClient);
    expect(client.flags).toBeInstanceOf(SupaCloudFlagsClient);
    expect(client.tabular).toBeInstanceOf(SupaCloudTabularClient);
    expect(client.content).toBeInstanceOf(SupaCloudContentClient);
    expect(client.links).toBeInstanceOf(SupaCloudLinksClient);
    expect(client.compliance).toBeInstanceOf(SupaCloudComplianceClient);
    expect(client.metering).toBeInstanceOf(SupaCloudMeteringClient);
  });

  test("Wave 1 & Wave 2 clients hit expected Management API routes and forward auth/capability headers", async () => {
    const calls: Array<{ url: string; method: string; cap: string | null; auth: string | null }> = [];
    const transport = async (url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(url),
        method: init?.method ?? "GET",
        cap: headers.get("x-supacloud-capability"),
        auth: headers.get("authorization"),
      });
      if (String(url).endsWith("/content/og-card")) {
        return new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } });
      }
      return Response.json({ ok: true });
    };

    const baseOpts = {
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-wave2",
      capabilityToken: "cap-wave2-all",
      getAccessToken: async () => "mgmt-tok",
      transport,
    };

    const webhooks = new SupaCloudInboundWebhooksClient(baseOpts);
    await webhooks.listEndpoints();

    const locks = new SupaCloudLocksClient(baseOpts);
    await locks.acquire({ key: "order:1", ttl_ms: 10_000 });
    await locks.idempotencyBegin({ key: "idem:1", request_hash: "hash" });

    const flags = new SupaCloudFlagsClient(baseOpts);
    await flags.evaluate({ key: "new_ui", subject: "user_1" });

    const tabular = new SupaCloudTabularClient(baseOpts);
    await tabular.exportTable({ table: "orders", format: "csv" });

    const content = new SupaCloudContentClient(baseOpts);
    await content.extractUrl({ url: "https://example.com" });
    await content.renderOgCard({ title: "Hi" });

    const links = new SupaCloudLinksClient(baseOpts);
    await links.lookupGeoIp("8.8.8.8");
    await links.matchRedirect("/docs/start");

    const compliance = new SupaCloudComplianceClient(baseOpts);
    await compliance.redactPii({ text: "test@example.com" });

    const metering = new SupaCloudMeteringClient(baseOpts);
    await metering.consumeEntitlement({ subject_id: "org_1", feature_key: "seats", quantity: 1 });

    expect(calls).toEqual([
      {
        url: "https://api.supacloud.local/v1/projects/proj-wave2/inbound-webhooks/endpoints",
        method: "GET",
        cap: null,
        auth: "Bearer mgmt-tok",
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-wave2/locks/acquire",
        method: "POST",
        cap: "cap-wave2-all",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-wave2/idempotency/begin",
        method: "POST",
        cap: "cap-wave2-all",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-wave2/flags/evaluate",
        method: "POST",
        cap: "cap-wave2-all",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-wave2/tabular/export",
        method: "POST",
        cap: "cap-wave2-all",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-wave2/content/extract",
        method: "POST",
        cap: "cap-wave2-all",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-wave2/content/og-card",
        method: "POST",
        cap: "cap-wave2-all",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-wave2/geoip?ip=8.8.8.8",
        method: "GET",
        cap: null,
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-wave2/redirects/match",
        method: "POST",
        cap: null,
        auth: "Bearer mgmt-tok",
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-wave2/compliance/pii/redact",
        method: "POST",
        cap: "cap-wave2-all",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-wave2/metering/consume",
        method: "POST",
        cap: "cap-wave2-all",
        auth: null,
      },
    ]);
  });
});
