import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectAiRoutes } from "../../src/routes/project-ai";
import {
  createSseUsageMeteringStream,
  extractAiTokenUsageFromSseEvent,
  hashAiInput,
  type AiUsage,
  type ProjectAiUsageSummary,
} from "../../src/services/ai-usage-ledger.service";
import {
  ProjectAiGatewayService,
  projectAiGatewayInternals,
} from "../../src/services/project-ai-gateway.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(configPatch: Record<string, unknown>): Project {
  return {
    id: "proj-ai-1",
    ref: "tenant-ai",
    organization_id: null,
    name: "AI Project",
    db_name: "supa_tenant_ai",
    db_user: "supa_tenant_ai",
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: configPatch,
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

function createFakeAiDb(recentCount = 0) {
  const fn = async (strings: TemplateStringsArray): Promise<unknown[]> => {
    const query = strings.join("?");
    if (query.includes("COUNT(*)::int AS count")) {
      return [{ count: recentCount }];
    }
    return [];
  };
  return Object.assign(fn, { unsafe: async () => [] }) as unknown as SQL;
}

describe("project AI gateway service", () => {
  test("extractAiTokenUsageFromSseEvent and createSseUsageMeteringStream meter OpenAI & Anthropic SSE chunks", async () => {
    expect(extractAiTokenUsageFromSseEvent("data: [DONE]\n\n")).toBeNull();
    expect(
      extractAiTokenUsageFromSseEvent(
        'event: message_delta\ndata: {"type":"message_delta","usage":{"input_tokens":12,"output_tokens":8}}\n\n',
      ),
    ).toEqual({
      promptTokens: 12,
      completionTokens: 8,
      totalTokens: 20,
    });

    const encoder = new TextEncoder();
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'));
        controller.enqueue(
          encoder.encode('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\ndata: [DONE]\n\n'),
        );
        controller.close();
      },
    });

    let metered: { usage: unknown; status: string } | null = null;
    const meteredStream = createSseUsageMeteringStream(upstream, (result) => {
      metered = result;
    });
    const text = await new Response(meteredStream).text();
    expect(text).toContain("data: [DONE]");
    expect(metered).toEqual({
      status: "streamed",
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
  });

  test("enforces model allowlists and daily/monthly token budgets with privacy-safe input hashes", async () => {
    const recorded: AiUsage[] = [];
    let summary: ProjectAiUsageSummary = {
      project_ref: "tenant-ai",
      daily: { requests: 1, prompt_tokens: 400, completion_tokens: 100, total_tokens: 500, cost_microunits: 10 },
      monthly: { requests: 1, prompt_tokens: 400, completion_tokens: 100, total_tokens: 500, cost_microunits: 10 },
    };
    const project = makeProject({
      ai_gateway: {
        enabled: true,
        default_provider: "openai",
        default_model: "gpt-4o-mini",
        allowed_models: ["gpt-4o*"],
        rpm_limit: 50,
        daily_token_budget: 500,
        providers: {
          openai: { kind: "openai", base_url: "https://api.openai.com/v1" },
        },
      },
    });
    const service = new ProjectAiGatewayService({
      db: createFakeAiDb(0),
      findProject: async () => project,
      readSecret: async () => "sk-test",
      evaluateEgress: async (_ref, url) => ({ url, bypassAllowed: true }),
      recordUsage: async (entry) => {
        recorded.push(entry);
        return true;
      },
      summarizeUsage: async () => summary,
    });

    await expect(
      service.chatCompletions("tenant-ai", {
        model: "claude-3-5-sonnet",
        messages: [{ role: "user", content: "secret prompt text" }],
      }),
    ).rejects.toThrow(/not in project allowed_models/);

    await expect(
      service.chatCompletions("tenant-ai", {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "secret prompt text" }],
      }),
    ).rejects.toThrow(/Daily AI token budget exceeded/);

    expect(recorded[0]?.status).toBe("budget_exceeded");
    expect(recorded[0]?.inputHash).toBe(
      hashAiInput({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "secret prompt text" }],
        stream: false,
      }),
    );
    expect(JSON.stringify(recorded)).not.toContain("secret prompt text");
    summary = {
      project_ref: "tenant-ai",
      daily: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
      monthly: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
    };
  });

  test("falls back to secondary provider on 503 and meters SSE chat + embeddings", async () => {
    const recorded: AiUsage[] = [];
    const calls: string[] = [];
    const project = makeProject({
      ai_gateway: {
        enabled: true,
        default_provider: "primary",
        fallback_providers: ["backup"],
        default_model: "gpt-4o-mini",
        rpm_limit: 60,
        providers: {
          primary: {
            kind: "openai",
            base_url: "https://primary.example.com/v1",
            secret_name: "provider_primary_api_key",
            input_microunits_per_million: 1_000_000,
            output_microunits_per_million: 2_000_000,
          },
          backup: {
            kind: "anthropic",
            base_url: "https://api.anthropic.com/v1",
            default_model: "claude-3-5-haiku",
            secret_name: "provider_backup_api_key",
            input_microunits_per_million: 500_000,
            output_microunits_per_million: 1_000_000,
          },
        },
      },
    });
    const service = new ProjectAiGatewayService({
      db: createFakeAiDb(0),
      findProject: async () => project,
      readSecret: async (_ref, name) => `secret:${name}`,
      evaluateEgress: async (_ref, url) => ({ url, bypassAllowed: true }),
      recordUsage: async (entry) => {
        recorded.push(entry);
        return true;
      },
      summarizeUsage: async () => ({
        project_ref: "tenant-ai",
        daily: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
        monthly: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
      }),
      fetcher: (async (url: string) => {
        calls.push(url);
        if (url.startsWith("https://primary.example.com")) {
          return new Response("overloaded", { status: 503 });
        }
        return Response.json({
          id: "msg_123",
          model: "claude-3-5-haiku",
          content: [{ type: "text", text: "Fallback answer" }],
          usage: { input_tokens: 20, output_tokens: 10 },
          stop_reason: "end_turn",
        });
      }) as unknown as typeof fetch,
    });

    const response = await service.chatCompletions("tenant-ai", {
      messages: [{ role: "system", content: "Be brief" }, { role: "user", content: "Hi" }],
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-supacloud-ai-provider")).toBe("backup");
    const json = await response.json() as { choices: Array<{ message: { content: string } }>; usage: { total_tokens: number } };
    expect(json.choices[0]?.message.content).toBe("Fallback answer");
    expect(json.usage.total_tokens).toBe(30);
    expect(calls).toEqual([
      "https://primary.example.com/v1/chat/completions",
      "https://api.anthropic.com/v1/messages",
    ]);
    expect(recorded.map((entry) => entry.status)).toEqual(["upstream_error", "succeeded"]);
    expect(recorded[1]?.costMicrounits).toBe(20);
  });

  test("AI routes accept capability token for inference and reject capability token on management routes", async () => {
    const app = createProjectAiRoutes({
      capabilitySecret: "ai-cap-secret-123",
      requireProject: async (req) => {
        if (req.headers.get("authorization") === "Bearer admin-ok") return undefined;
        return { status: 401, body: { error: "Unauthorized" } };
      },
      service: {
        getConfigStatus: async (ref) => ({
          project_ref: ref,
          config: projectAiGatewayInternals.normalizeProjectAiGatewayConfig({}),
          providers: [],
          usage: {
            project_ref: ref,
            daily: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
            monthly: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
          },
        }),
        updateConfig: async () => {
          throw new Error("unused");
        },
        getUsageReport: async (ref) => ({
          summary: {
            project_ref: ref,
            daily: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
            monthly: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
          },
          entries: [],
        }),
        chatCompletions: async () => Response.json({ id: "chat-ok", choices: [] }),
        embeddings: async () => Response.json({ object: "list", data: [{ embedding: [0.1, 0.2] }] }),
      },
    });

    const aiToken = createPlatformCapability("ai-cap-secret-123", {
      projectRef: "proj-ai",
      subject: "fn-rag",
      scopes: ["ai"],
      ttlMs: 60_000,
    });
    const chatRes = await app.handle(new Request("http://localhost/v1/projects/proj-ai/ai/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supacloud-capability": aiToken },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    }));
    expect(chatRes.status).toBe(200);

    const embRes = await app.handle(new Request("http://localhost/v1/projects/proj-ai/ai/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supacloud-capability": aiToken },
      body: JSON.stringify({ input: "hello world" }),
    }));
    expect(embRes.status).toBe(200);

    const usageDenied = await app.handle(new Request("http://localhost/v1/projects/proj-ai/ai/usage", {
      method: "GET",
      headers: { "x-supacloud-capability": aiToken },
    }));
    expect(usageDenied.status).toBe(401);

    const usageOk = await app.handle(new Request("http://localhost/v1/projects/proj-ai/ai/usage", {
      method: "GET",
      headers: { authorization: "Bearer admin-ok" },
    }));
    expect(usageOk.status).toBe(200);
  });
});
