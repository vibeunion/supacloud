import { describe, expect, test } from "bun:test";
import type { SupabaseClient } from "./supabase-types.js";
import {
  SupaCloudAuditClient,
  SupaCloudBrowserClient,
  SupaCloudDocumentsClient,
  SupaCloudGovernanceClient,
  SupaCloudLinksClient,
  SupaCloudMediaPipelineClient,
  SupaCloudNotificationsClient,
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

describe("supacloud-js Wave 3 (Section A & B) clients", () => {
  test("createSupaCloudClient attaches browser and audit sub-clients alongside existing ones", () => {
    const client = createSupaCloudClient({
      supabase: makeMinimalSupabase(),
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-w3",
    });
    expect(client.browser).toBeInstanceOf(SupaCloudBrowserClient);
    expect(client.audit).toBeInstanceOf(SupaCloudAuditClient);
    expect(client.notifications).toBeInstanceOf(SupaCloudNotificationsClient);
    expect(client.documents).toBeInstanceOf(SupaCloudDocumentsClient);
    expect(client.links).toBeInstanceOf(SupaCloudLinksClient);
    expect(client.media).toBeInstanceOf(SupaCloudMediaPipelineClient);
    expect(client.governance).toBeInstanceOf(SupaCloudGovernanceClient);
  });

  test("Wave 3 clients route push, document ingest, browser pool, audit sink, cache purge, and media extensions", async () => {
    const calls: Array<{ url: string; method: string; cap: string | null; auth: string | null }> = [];
    const transport = async (url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(url),
        method: init?.method ?? "GET",
        cap: headers.get("x-supacloud-capability"),
        auth: headers.get("authorization"),
      });
      if (String(url).endsWith("/browser/screenshot")) {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { "content-type": "image/png" },
        });
      }
      return Response.json({ ok: true });
    };

    const opts = {
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-w3",
      capabilityToken: "cap-w3",
      getAccessToken: async () => "mgmt-w3",
      transport,
    };

    const notifications = new SupaCloudNotificationsClient(opts);
    await notifications.registerDevice({ platform: "web_push", token: "https://push.example/sub/1", user_id: "u1" });
    await notifications.sendPush({ to_user_id: "u1", title: "Hello", body: "World" });

    const docs = new SupaCloudDocumentsClient(opts);
    await docs.parse({ content_base64: Buffer.from("# Title").toString("base64"), filename: "doc.md" });
    await docs.ingest({ collection: "kb", content_base64: Buffer.from("# Title").toString("base64"), filename: "doc.md" });

    const browser = new SupaCloudBrowserClient(opts);
    const pngRes = await browser.screenshot({ url: "https://example.com" });
    expect(pngRes).toBeInstanceOf(Response);
    await browser.scrape({ url: "https://example.com", selectors: { h1: "h1" } });

    const audit = new SupaCloudAuditClient(opts);
    await audit.record({ actor: "svc_orders", action: "order.refund", resource_type: "order", resource_id: "o1" });
    await audit.flushSinks({ batch_size: 100 });

    const links = new SupaCloudLinksClient(opts);
    await links.purgeCache({ prefixes: ["/docs/"] });

    const media = new SupaCloudMediaPipelineClient(opts);
    await media.submitJob({
      bucket: "media",
      path: "podcast.mp3",
      operations: [{ type: "audio_transcribe", search_collection: "podcasts" }],
    });

    expect(calls).toEqual([
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/notifications/devices",
        method: "POST",
        cap: "cap-w3",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/notifications/push",
        method: "POST",
        cap: "cap-w3",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/documents/parse",
        method: "POST",
        cap: "cap-w3",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/documents/ingest",
        method: "POST",
        cap: "cap-w3",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/browser/screenshot",
        method: "POST",
        cap: "cap-w3",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/browser/scrape",
        method: "POST",
        cap: "cap-w3",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/audit-sinks/record",
        method: "POST",
        cap: "cap-w3",
        auth: null,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/audit-sinks/flush",
        method: "POST",
        cap: null,
        auth: "Bearer mgmt-w3",
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/cache/purge",
        method: "POST",
        cap: null,
        auth: "Bearer mgmt-w3",
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/media-pipeline/jobs",
        method: "POST",
        cap: "cap-w3",
        auth: null,
      },
    ]);
  });

  test("SupaCloudGovernanceClient routes overview, policy, circuits, and failed-job replay", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const client = createSupaCloudClient({
      supabase: makeMinimalSupabase(),
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-w3",
      getAccessToken: async () => "mgmt-w3",
      transport: async (url: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(url),
          method: init?.method ?? "GET",
          auth: headers.get("authorization"),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json({ ok: true });
      },
    });

    await client.governance.getOverview();
    await client.governance.getPolicy();
    await client.governance.updatePolicy({ paused: false, capabilities: { ai: { rpm_limit: 60 } } });
    await client.governance.tripCircuit("browser", { cooldown_ms: 15_000, reason: "overload" });
    await client.governance.resetCircuit("browser");
    await client.governance.listFailedJobs({ limit: 15 });
    await client.governance.replayFailedJob({ subsystem: "media", job_id: "job-1" });

    expect(calls).toEqual([
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/platform-governance/overview",
        method: "GET",
        auth: "Bearer mgmt-w3",
        body: undefined,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/platform-governance/policy",
        method: "GET",
        auth: "Bearer mgmt-w3",
        body: undefined,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/platform-governance/policy",
        method: "PUT",
        auth: "Bearer mgmt-w3",
        body: { paused: false, capabilities: { ai: { rpm_limit: 60 } } },
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/platform-governance/circuits/browser/trip",
        method: "POST",
        auth: "Bearer mgmt-w3",
        body: { cooldown_ms: 15_000, reason: "overload" },
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/platform-governance/circuits/browser/reset",
        method: "POST",
        auth: "Bearer mgmt-w3",
        body: {},
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/platform-governance/failed-jobs?limit=15",
        method: "GET",
        auth: "Bearer mgmt-w3",
        body: undefined,
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-w3/platform-governance/failed-jobs/replay",
        method: "POST",
        auth: "Bearer mgmt-w3",
        body: { subsystem: "media", job_id: "job-1" },
      },
    ]);
  });
});
