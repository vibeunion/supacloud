import { describe, expect, test } from "bun:test";
import {
  createAiGatewayHookHandler,
  type AiShadowReportPayload,
  type AiUsageEventPayload,
} from "./ai-gateway-hooks.js";

describe("createAiGatewayHookHandler", () => {
  test("enforces internal token and routes pre-request, usage batch, and shadow reports", async () => {
    const receivedUsage: AiUsageEventPayload[] = [];
    const receivedShadow: AiShadowReportPayload[] = [];

    const handler = createAiGatewayHookHandler({
      internalToken: "secret-hook-token",
      onPreRequest: (input) => {
        if (input.model === "blocked-model") {
          return {
            action: "deny",
            status: 403,
            code: "MODEL_POLICY_BLOCKED",
            message: "Model is disabled by workspace policy",
          };
        }
        return {
          action: "mutate",
          overrideModel: "gpt-4o-mini",
        };
      },
      onUsageBatch: (events) => {
        receivedUsage.push(...events);
      },
      onShadowReport: (report) => {
        receivedShadow.push(report);
      },
    });

    // Missing token -> 401
    const unauth = await handler(
      new Request("http://localhost/internal/ai-hooks/pre-request", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-4o" }),
      }),
    );
    expect(unauth.status).toBe(401);

    // Pre-request deny
    const denied = await handler(
      new Request("http://localhost/internal/ai-hooks/pre-request", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-supacloud-internal-auth": "secret-hook-token",
        },
        body: JSON.stringify({
          requestId: "req_1",
          projectRef: "proj_a",
          endpoint: "chat/completions",
          model: "blocked-model",
          stream: false,
          payload: {},
        }),
      }),
    );
    expect(denied.status).toBe(200);
    expect(await denied.json()).toEqual({
      action: "deny",
      status: 403,
      code: "MODEL_POLICY_BLOCKED",
      message: "Model is disabled by workspace policy",
    });

    // Usage batch ingestion
    const usageResp = await handler(
      new Request("http://localhost/internal/ai-hooks/usage", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-hook-token",
        },
        body: JSON.stringify({
          events: [
            {
              requestId: "req_2",
              projectRef: "proj_a",
              virtualKeyId: "vk_1",
              providerId: "up_1",
              providerKind: "openai",
              endpoint: "chat/completions",
              model: "gpt-4o-mini",
              promptTokens: 10,
              completionTokens: 20,
              cachedTokens: 0,
              totalTokens: 30,
              ttftMs: 120,
              durationMs: 450,
              status: 200,
              stream: true,
              aborted: false,
              shadow: false,
              timestampMs: 1_700_000_000_000,
            },
          ],
        }),
      }),
    );
    expect(usageResp.status).toBe(200);
    expect(await usageResp.json()).toEqual({ ok: true, accepted: 1 });
    expect(receivedUsage).toHaveLength(1);
    expect(receivedUsage[0]?.totalTokens).toBe(30);

    // Shadow mirror report
    const shadowResp = await handler(
      new Request("http://localhost/internal/ai-hooks/shadow", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-supacloud-internal-auth": "secret-hook-token",
        },
        body: JSON.stringify({
          requestId: "req_2",
          projectRef: "proj_a",
          primaryUpstreamId: "up_1",
          shadowUpstreamId: "up_2",
          model: "gpt-4o-mini",
          primaryStatus: 200,
          shadowStatus: 200,
          primaryLatencyMs: 400,
          shadowLatencyMs: 510,
        }),
      }),
    );
    expect(shadowResp.status).toBe(200);
    expect(receivedShadow).toHaveLength(1);
    expect(receivedShadow[0]?.shadowUpstreamId).toBe("up_2");
  });
});
