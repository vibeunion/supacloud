import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectAiRoutes } from "../../src/routes/project-ai";
import { createProjectMcpRoutes } from "../../src/routes/project-mcp";
import { ProjectAiGatewayService } from "../../src/services/project-ai-gateway.service";
import { ProjectMcpGatewayService } from "../../src/services/project-mcp-gateway.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(ref = "proj-ai2"): Project {
  return {
    id: `${ref}-id`,
    ref,
    organization_id: null,
    name: ref,
    db_name: `supa_${ref}`,
    db_user: `supa_${ref}`,
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: {
      ai_gateway: {
        enabled: true,
        default_provider: "openai",
        default_model: "gpt-4o-mini",
        semantic_cache_enabled: true,
        semantic_cache_threshold: 0.8,
        semantic_cache_ttl_sec: 3600,
        providers: {
          openai: {
            name: "openai",
            kind: "openai",
            base_url: "https://api.openai.com/v1",
            secret_name: "ai_openai_api_key",
          },
        },
      },
    },
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("AI Gateway Phase 2 (Semantic Cache & Prompt Registry) & Remote MCP Gateway", () => {
  test("chatCompletions caches responses semantically and Prompt Registry manages versions, canary rendering, and rollback", async () => {
    const semCache: Array<Record<string, unknown>> = [];
    const prompts = new Map<string, Record<string, unknown>>();
    const promptHistory: Array<Record<string, unknown>> = [];
    let upstreamCalls = 0;

    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.includes("COUNT(*)::int AS count FROM ai_usage_ledger")) {
          return [{ count: 0 }];
        }
        if (q.startsWith("SELECT id, vector_json, response_json FROM project_ai_semantic_cache")) {
          return semCache.filter((r) => r["project_ref"] === String(values[0]) && r["model"] === String(values[1]));
        }
        if (q.startsWith("INSERT INTO project_ai_semantic_cache")) {
          semCache.push({
            id: values[0],
            project_ref: values[1],
            model: values[2],
            prompt_text: values[3],
            vector_json: JSON.parse(String(values[4])),
            response_json: JSON.parse(String(values[5])),
            hits: 0,
            expires_at: values[6],
          });
          return [];
        }
        if (q.startsWith("DELETE FROM project_ai_semantic_cache")) {
          const count = semCache.splice(0, semCache.length);
          return count.map((c) => ({ id: c["id"] }));
        }
        if (q.startsWith("SELECT version FROM project_ai_prompts")) {
          const p = prompts.get(`${String(values[0])}:${String(values[1])}`);
          return p ? [{ version: p["version"] }] : [];
        }
        if (q.startsWith("INSERT INTO project_ai_prompts")) {
          const [ref, name, version, desc, tpl, sys, modelOvr, vars, rollout, canary] = values;
          const row = {
            project_ref: String(ref),
            name: String(name),
            version: Number(version),
            description: desc,
            template: String(tpl),
            system_prompt: sys,
            model_override: modelOvr,
            variables: JSON.parse(String(vars)),
            rollout_percentage: Number(rollout),
            canary_template: canary,
            updated_at: "2026-01-01T00:00:00.000Z",
          };
          prompts.set(`${String(ref)}:${String(name)}`, row);
          return [row];
        }
        if (q.startsWith("INSERT INTO project_ai_prompt_versions")) {
          const [, ref, name, version, desc, tpl, sys, modelOvr, vars, rollout, canary] = values;
          promptHistory.push({
            project_ref: String(ref),
            name: String(name),
            version: Number(version),
            description: desc,
            template: String(tpl),
            system_prompt: sys,
            model_override: modelOvr,
            variables: JSON.parse(String(vars)),
            rollout_percentage: Number(rollout),
            canary_template: canary,
            created_at: "2026-01-01T00:00:00.000Z",
          });
          return [];
        }
        if (q.startsWith("SELECT * FROM project_ai_prompt_versions")) {
          const [ref, name, ver] = values;
          return promptHistory
            .filter((h) => h["project_ref"] === String(ref) && h["name"] === String(name) && (ver === undefined || Number(h["version"]) === Number(ver)))
            .reverse();
        }
        if (q.startsWith("SELECT * FROM project_ai_prompts WHERE project_ref = ? AND name =")) {
          const p = prompts.get(`${String(values[0])}:${String(values[1])}`);
          return p ? [p] : [];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const svc = new ProjectAiGatewayService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref),
      readSecret: async () => "sk-test",
      evaluateEgress: async (_ref, url) => ({ url, bypassAllowed: true }),
      recordUsage: async () => undefined,
      summarizeUsage: async (ref) => ({
        project_ref: ref,
        daily: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
        monthly: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
      }),
      fetcher: async () => {
        upstreamCalls += 1;
        return Response.json({
          id: `chat-${upstreamCalls}`,
          choices: [{ message: { role: "assistant", content: "30 days refund window" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      },
    });

    // First call -> cache miss -> hits upstream
    const r1 = await svc.chatCompletions("proj-ai2", {
      messages: [{ role: "user", content: "What is your refund deadline policy for orders?" }],
    });
    expect(r1.headers.get("x-supacloud-ai-cache")).toBe("miss");
    expect(upstreamCalls).toBe(1);

    // Near-identical prompt -> semantic cache hit without calling upstream!
    const r2 = await svc.chatCompletions("proj-ai2", {
      messages: [{ role: "user", content: "What is your refund deadline policy on orders?" }],
    });
    expect(r2.headers.get("x-supacloud-ai-cache")).toBe("hit");
    expect(upstreamCalls).toBe(1);

    // Cache bypass skips cache
    const r3 = await svc.chatCompletions("proj-ai2", {
      messages: [{ role: "user", content: "What is your refund deadline policy on orders?" }],
      cache_bypass: true,
    });
    expect(upstreamCalls).toBe(2);
    expect(r3.status).toBe(200);

    // Prompt Registry CRUD + render + rollback
    const p1 = await svc.upsertPrompt("proj-ai2", "support_reply", {
      template: "Reply to {{customer}}: {{issue}}",
      system_prompt: "You are concise.",
      variables: ["customer", "issue"],
    });
    expect(p1.version).toBe(1);

    const p2 = await svc.upsertPrompt("proj-ai2", "support_reply", {
      template: "Formal reply to {{customer}}: {{issue}}",
      variables: ["customer", "issue"],
    });
    expect(p2.version).toBe(2);

    const rendered = await svc.renderPrompt("proj-ai2", "support_reply", { customer: "Bob", issue: "Delay" });
    expect(rendered.prompt).toBe("Formal reply to Bob: Delay");

    const rolled = await svc.rollbackPrompt("proj-ai2", "support_reply", 1);
    expect(rolled.version).toBe(3);
    expect(rolled.template).toBe("Reply to {{customer}}: {{issue}}");

    const aiRoutes = createProjectAiRoutes({ service: svc, requireProject: async () => undefined });
    const clearRes = await aiRoutes.handle(
      new Request("http://localhost/v1/projects/proj-ai2/ai/cache", { method: "DELETE" }),
    );
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({ cleared: 1 });
  });

  test("ProjectMcpGatewayService handles initialize, tools/list, and tools/call across targets with audit logging", async () => {
    const tools = new Map<string, Record<string, unknown>>();
    const audits: Array<Record<string, unknown>> = [];

    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("INSERT INTO project_mcp_tools")) {
          const [ref, name, desc, kind, targetCfg, inputSchema, enabled] = values;
          const row = {
            project_ref: String(ref),
            name: String(name),
            description: String(desc),
            target_kind: String(kind),
            target_config: JSON.parse(String(targetCfg)),
            input_schema: JSON.parse(String(inputSchema)),
            enabled: Boolean(enabled),
            updated_at: "2026-01-01T00:00:00.000Z",
          };
          tools.set(`${String(ref)}:${String(name)}`, row);
          return [row];
        }
        if (q.startsWith("SELECT * FROM project_mcp_tools WHERE project_ref = ? AND name =")) {
          const t = tools.get(`${String(values[0])}:${String(values[1])}`);
          return t && t["enabled"] ? [t] : [];
        }
        if (q.startsWith("SELECT * FROM project_mcp_tools WHERE project_ref =")) {
          return [...tools.values()].filter((t) => t["project_ref"] === String(values[0]));
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const svc = new ProjectMcpGatewayService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref),
      searchCollection: async (_ref, collection, query) => ({
        collection,
        hits: [{ source_id: "kb-1", snippet: `match for ${query}` }],
      }),
      recordAudit: async (_ref, entry) => {
        audits.push(entry);
      },
    });

    await svc.upsertTool("proj-ai2", "kb_search", {
      description: "Search internal docs",
      target_kind: "search_collection",
      target_config: { collection: "docs" },
      input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    });

    const init = await svc.handleJsonRpc("proj-ai2", { id: 1, method: "initialize" });
    expect((init.result as Record<string, unknown>)["protocolVersion"]).toBe("2024-11-05");

    const listed = await svc.handleJsonRpc("proj-ai2", { id: 2, method: "tools/list" });
    expect(((listed.result as { tools: unknown[] }).tools).length).toBe(1);

    const secret = "mcp-secret";
    const cap = createPlatformCapability(secret, {
      projectRef: "proj-ai2",
      subject: "claude-desktop",
      scopes: ["mcp"],
      ttlMs: 60_000,
    });
    const routes = createProjectMcpRoutes({
      service: svc,
      governance: { guardExecution: async (_ref, _cap, fn) => await fn() },
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "nope" } }),
    });

    const callRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj-ai2/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-supacloud-capability": cap },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "kb_search", arguments: { query: "refund" } },
        }),
      }),
    );
    expect(callRes.status).toBe(200);
    const rpcBody = (await callRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(rpcBody.result.content[0]?.text).toContain("match for refund");
    expect(audits.length).toBe(1);
    expect(audits[0]?.["action"]).toBe("mcp.tools.call.ok");
  });
});
