import { describe, expect, test } from "bun:test";
import type { SupabaseClient } from "./supabase-types.js";
import {
  SupaCloudAiClient,
  SupaCloudConnectionsClient,
  SupaCloudCrdtClient,
  SupaCloudInboundEmailClient,
  SupaCloudMcpClient,
  SupaCloudModerationClient,
  SupaCloudNotificationsClient,
  SupaCloudRtcClient,
  SupaCloudSandboxClient,
  SupaCloudSyncClient,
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

describe("supacloud-js Wave 4 clients", () => {
  test("createSupaCloudClient attaches sandbox, connections, crdt, mcp, sync, and rtc sub-clients", () => {
    const client = createSupaCloudClient({
      supabase: makeMinimalSupabase(),
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-w4",
    });

    expect(client.sandbox).toBeInstanceOf(SupaCloudSandboxClient);
    expect(client.connections).toBeInstanceOf(SupaCloudConnectionsClient);
    expect(client.crdt).toBeInstanceOf(SupaCloudCrdtClient);
    expect(client.mcp).toBeInstanceOf(SupaCloudMcpClient);
    expect(client.sync).toBeInstanceOf(SupaCloudSyncClient);
    expect(client.rtc).toBeInstanceOf(SupaCloudRtcClient);
    expect(client.inboundEmail).toBeInstanceOf(SupaCloudInboundEmailClient);
    expect(client.moderation).toBeInstanceOf(SupaCloudModerationClient);
  });

  test("Wave 4 clients and extended notifications/ai methods dispatch exact management API routes", async () => {
    const calls: Array<{ url: string; method: string; cap: string | null; auth: string | null }> = [];
    const opts = {
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-w4",
      capabilityToken: "cap-w4",
      getAccessToken: async () => "mgmt-w4",
      transport: async (url: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(url),
          method: init?.method ?? "GET",
          cap: headers.get("x-supacloud-capability"),
          auth: headers.get("authorization"),
        });
        return Response.json({ ok: true });
      },
    };

    const sandbox = new SupaCloudSandboxClient(opts);
    await sandbox.exec({ language: "python", code: "print(42)" });

    const connections = new SupaCloudConnectionsClient(opts);
    await connections.upsertProvider("github", { client_id: "cid" });
    await connections.getAccessToken({ user_id: "u1", provider_key: "github" });
    await connections.proxy({ user_id: "u1", provider_key: "github", url: "https://api.github.com/user" });

    const crdt = new SupaCloudCrdtClient(opts);
    await crdt.applyUpdate("doc-1", { client_id: "c1", operations: [{ key: "title", value: "v1" }] });
    await crdt.snapshot("doc-1");

    const mcp = new SupaCloudMcpClient(opts);
    await mcp.upsertTool("kb_search", { target_kind: "search_collection", target_config: { collection: "docs" } });
    await mcp.rpc({ method: "tools/call", params: { name: "kb_search", arguments: { query: "hi" } } });

    const sync = new SupaCloudSyncClient(opts);
    await sync.upsertShape("tasks_v1", { table_name: "tasks", cursor_column: "updated_at" });
    await sync.pull("tasks_v1", { since_cursor: "0" });

    const rtc = new SupaCloudRtcClient(opts);
    await rtc.issueTurnCredentials({ user_id: "u1" });
    await rtc.issueRoomToken({ room_name: "room-a", participant_identity: "u1" });

    const notifications = new SupaCloudNotificationsClient(opts);
    await notifications.trigger({ user_id: "u1", title: "Hi", body: "Msg" });
    await notifications.getUnreadCount("u1");

    const ai = new SupaCloudAiClient(opts);
    await ai.renderPrompt("welcome", { variables: { name: "Ada" } });
    await ai.clearSemanticCache({ model: "gpt-4o-mini" });

    const inboundEmail = new SupaCloudInboundEmailClient(opts);
    await inboundEmail.upsertRoute({ route_name: "support", recipient_pattern: "support@acme.example" });
    await inboundEmail.ingest({ from: "a@b.c", to: ["support@acme.example"], subject: "Hello" });

    const moderation = new SupaCloudModerationClient(opts);
    await moderation.check({ text: "hello world" });
    await moderation.resolveReviewItem("item-1", { resolution: "approve" });

    expect(calls).toEqual([
      { url: "https://api.supacloud.local/v1/projects/proj-w4/sandbox/exec", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/connections/providers/github", method: "PUT", cap: null, auth: "Bearer mgmt-w4" },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/connections/token", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/connections/proxy", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/crdt/rooms/doc-1/updates", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/crdt/rooms/doc-1/snapshot", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/mcp/tools/kb_search", method: "PUT", cap: null, auth: "Bearer mgmt-w4" },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/mcp", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/sync/shapes/tasks_v1", method: "PUT", cap: null, auth: "Bearer mgmt-w4" },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/sync/shapes/tasks_v1/pull", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/rtc/turn-credentials", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/rtc/tokens", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/notifications/trigger", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/notifications/in-app/unread-count?user_id=u1", method: "GET", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/ai/prompts/welcome/render", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/ai/cache?model=gpt-4o-mini", method: "DELETE", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/inbound-email/routes", method: "PUT", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/inbound-email/ingest", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/moderation/check", method: "POST", cap: "cap-w4", auth: null },
      { url: "https://api.supacloud.local/v1/projects/proj-w4/moderation/review-queue/item-1/resolve", method: "POST", cap: "cap-w4", auth: null },
    ]);
  });
});
