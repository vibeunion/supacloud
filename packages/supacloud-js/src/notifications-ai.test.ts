import { describe, expect, test } from "bun:test";
import type { SupabaseClient } from "./supabase-types.js";
import {
  SupaCloudAiClient,
  SupaCloudApiError,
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

describe("supacloud-js notifications and ai clients", () => {
  test("createSupaCloudClient exposes notifications and ai sub-clients", () => {
    const client = createSupaCloudClient({
      supabase: makeMinimalSupabase(),
      managementApiUrl: "https://api.supacloud.local/",
      projectRef: "proj-1",
    });
    expect(client.notifications).toBeInstanceOf(SupaCloudNotificationsClient);
    expect(client.ai).toBeInstanceOf(SupaCloudAiClient);
  });

  test("SupaCloudNotificationsClient calls notification endpoints with bearer or capability headers", async () => {
    const requests: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
    const notifications = new SupaCloudNotificationsClient({
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-1",
      capabilityToken: "cap-notif",
      transport: async (url, init) => {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          headers[k] = v;
        });
        requests.push({
          url: String(url),
          method: init?.method ?? "GET",
          headers,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (String(url).includes("/inbox")) {
          return Response.json({ project_ref: "proj-1", messages: [{ id: "inbox_1", recipient: "u@example.com" }] });
        }
        return Response.json({ notification_id: "notif_1", status: "intercepted" });
      },
    });

    const emailRes = await notifications.sendEmail({ to: "u@example.com", subject: "Hi", text: "Hello" });
    expect(emailRes.notification_id).toBe("notif_1");
    await notifications.sendSms({ to: "+8613800138000", code: "123456" });
    const inbox = await notifications.listInbox({ channel: "email", limit: 10 });
    expect(inbox.messages[0]?.id).toBe("inbox_1");

    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST https://api.supacloud.local/v1/projects/proj-1/notifications/email",
      "POST https://api.supacloud.local/v1/projects/proj-1/notifications/sms",
      "GET https://api.supacloud.local/v1/projects/proj-1/notifications/inbox?channel=email&limit=10",
    ]);
    expect(requests[0]?.headers["x-supacloud-capability"]).toBe("cap-notif");
  });

  test("SupaCloudAiClient handles JSON chat, SSE chatStream, embeddings, and SupaCloudApiError", async () => {
    const encoder = new TextEncoder();
    const ai = new SupaCloudAiClient({
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-1",
      getAccessToken: () => "mgmt-token",
      transport: async (url, init) => {
        const path = String(url);
        if (path.endsWith("/embeddings")) {
          return Response.json({ data: [{ embedding: [0.25, 0.75] }] });
        }
        const payload = JSON.parse(String(init?.body)) as { stream?: boolean; model?: string };
        if (payload.model === "forbidden-model") {
          return Response.json({ message: "Model not allowed", code: "AI_MODEL_NOT_ALLOWED" }, { status: 403 });
        }
        if (payload.stream) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n'));
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n'));
              controller.close();
            },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ id: "chat-1", choices: [{ message: { content: "Hi!" } }] });
      },
    });

    const chat = await ai.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(chat.id).toBe("chat-1");

    const chunks: unknown[] = [];
    for await (const chunk of ai.chatStream({ messages: [{ role: "user", content: "stream" }] })) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBe(2);

    const emb = await ai.embeddings({ input: "hello" });
    expect(emb.data).toEqual([{ embedding: [0.25, 0.75] }]);

    await expect(
      ai.chat({ model: "forbidden-model", messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toBeInstanceOf(SupaCloudApiError);
  });
});
