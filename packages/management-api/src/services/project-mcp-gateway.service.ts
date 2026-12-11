import { randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { config } from "../config";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { auditSinkService } from "./audit-sink.service";
import { hybridSearchService } from "./hybrid-search.service";
import { projectAiGatewayService } from "./project-ai-gateway.service";
import { tenantSandboxService, type SandboxLanguage } from "./tenant-sandbox.service";
import { NotFoundError, ValidationError } from "../utils/errors";
import { createPlatformCapability } from "../utils/platform-capability";

export type McpToolTargetKind = "edge_function" | "search_collection" | "prompt" | "sandbox";

export interface McpToolDefinition {
  project_ref: string;
  name: string;
  description: string;
  target_kind: McpToolTargetKind;
  target_config: Record<string, unknown>;
  input_schema: Record<string, unknown>;
  enabled: boolean;
  updated_at: string;
}

export interface UpsertMcpToolInput {
  description?: string;
  target_kind: McpToolTargetKind;
  target_config?: Record<string, unknown>;
  input_schema?: Record<string, unknown>;
  enabled?: boolean;
}

export interface ProjectMcpGatewayDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  invokeFunction?: (projectRef: string, slug: string, args: Record<string, unknown>) => Promise<unknown>;
  searchCollection?: (
    projectRef: string,
    collection: string,
    query: string,
    topK?: number,
  ) => Promise<unknown>;
  renderPrompt?: (
    projectRef: string,
    name: string,
    variables: Record<string, unknown>,
  ) => Promise<unknown>;
  runSandbox?: (
    projectRef: string,
    input: { language: SandboxLanguage; code: string; args?: string[] },
  ) => Promise<unknown>;
  recordAudit?: (
    projectRef: string,
    entry: { actor: string; action: string; resource_type: string; resource_id: string; metadata?: Record<string, unknown> },
  ) => Promise<void>;
  now?: () => number;
}

const TOOL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export class ProjectMcpGatewayService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: ProjectMcpGatewayDependencies;

  constructor(deps: ProjectMcpGatewayDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_mcp_tools (
        project_ref text NOT NULL,
        name text NOT NULL,
        description text NOT NULL DEFAULT '',
        target_kind text NOT NULL CHECK (target_kind IN ('edge_function', 'search_collection', 'prompt', 'sandbox')),
        target_config jsonb NOT NULL DEFAULT '{}'::jsonb,
        input_schema jsonb NOT NULL DEFAULT '{"type":"object","properties":{}}'::jsonb,
        enabled boolean NOT NULL DEFAULT true,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, name)
      );
    `).then(() => undefined).catch((err: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw err;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private validateToolName(raw: string): string {
    const clean = raw?.trim();
    if (!clean || !TOOL_NAME_RE.test(clean)) {
      throw new ValidationError("MCP tool name must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$");
    }
    return clean;
  }

  private mapToolRow(row: Record<string, unknown>): McpToolDefinition {
    return {
      project_ref: String(row["project_ref"]),
      name: String(row["name"]),
      description: String(row["description"] ?? ""),
      target_kind: String(row["target_kind"]) as McpToolTargetKind,
      target_config: (row["target_config"] as Record<string, unknown>) ?? {},
      input_schema: (row["input_schema"] as Record<string, unknown>) ?? { type: "object", properties: {} },
      enabled: row["enabled"] !== false,
      updated_at: new Date((row["updated_at"] as string | number | Date) ?? Date.now()).toISOString(),
    };
  }

  async listTools(projectRef: string): Promise<McpToolDefinition[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT *
      FROM project_mcp_tools
      WHERE project_ref = ${projectRef}
      ORDER BY name ASC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapToolRow(r));
  }

  async upsertTool(
    projectRef: string,
    rawName: string,
    input: UpsertMcpToolInput,
  ): Promise<McpToolDefinition> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const name = this.validateToolName(rawName);
    const schema = input.input_schema ?? { type: "object", properties: {} };
    const rows = await this.db`
      INSERT INTO project_mcp_tools (
        project_ref, name, description, target_kind, target_config, input_schema, enabled, updated_at
      )
      VALUES (
        ${projectRef}, ${name}, ${input.description ?? ""}, ${input.target_kind},
        ${JSON.stringify(input.target_config ?? {})}::text::jsonb, ${JSON.stringify(schema)}::text::jsonb,
        ${input.enabled !== false}, NOW()
      )
      ON CONFLICT (project_ref, name)
      DO UPDATE SET
        description = EXCLUDED.description,
        target_kind = EXCLUDED.target_kind,
        target_config = EXCLUDED.target_config,
        input_schema = EXCLUDED.input_schema,
        enabled = EXCLUDED.enabled,
        updated_at = NOW()
      RETURNING *
    `;
    return this.mapToolRow((rows[0] as Record<string, unknown>) ?? {});
  }

  async deleteTool(projectRef: string, rawName: string): Promise<{ deleted: boolean; name: string }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const name = this.validateToolName(rawName);
    const rows = await this.db`
      DELETE FROM project_mcp_tools
      WHERE project_ref = ${projectRef} AND name = ${name}
      RETURNING name
    `;
    if (rows.length === 0) throw new NotFoundError("MCP tool", name);
    return { deleted: true, name };
  }

  private async defaultInvokeFunction(
    projectRef: string,
    slug: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const baseUrl = (config.edgeRuntimeUrl || `http://127.0.0.1:${config.edgeRuntimePort || 9001}`).replace(/\/+$/, "");
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-project-ref": projectRef,
    };
    if (config.platformCapabilitySecret) {
      headers["x-supacloud-capability"] = createPlatformCapability(config.platformCapabilitySecret, {
        projectRef,
        subject: "mcp-gateway",
        scopes: ["ai", "search", "flags"],
        ttlMs: 60_000,
      });
    }
    const res = await fetch(`${baseUrl}/${encodeURIComponent(slug)}`, {
      method: "POST",
      headers,
      body: JSON.stringify(args),
    });
    const text = await res.text();
    try {
      return text ? JSON.parse(text) : { status: res.status };
    } catch {
      return { status: res.status, text };
    }
  }

  private async writeAudit(projectRef: string, toolName: string, targetKind: string, ok: boolean): Promise<void> {
    if (this.deps.recordAudit) {
      await this.deps.recordAudit(projectRef, {
        actor: "mcp-gateway",
        action: `mcp.tools.call.${ok ? "ok" : "error"}`,
        resource_type: "mcp_tool",
        resource_id: toolName,
        metadata: { target_kind: targetKind },
      }).catch(() => undefined);
      return;
    }
    await auditSinkService.appendAppAuditEvent(projectRef, {
      actor: "mcp-gateway",
      action: `mcp.tools.call.${ok ? "ok" : "error"}`,
      resource_type: "mcp_tool",
      resource_id: toolName,
      details: { target_kind: targetKind },
    }).catch(() => undefined);
  }

  async handleJsonRpc(
    projectRef: string,
    payload: { jsonrpc?: string; id?: string | number | null; method: string; params?: Record<string, unknown> },
  ): Promise<{ jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } }> {
    await this.getProjectOrThrow(projectRef);
    const id = payload.id ?? randomUUID();

    if (payload.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: `supacloud-${projectRef}-mcp`, version: "1.0.0" },
        },
      };
    }

    if (payload.method === "tools/list") {
      const tools = (await this.listTools(projectRef)).filter((t) => t.enabled);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.input_schema,
          })),
        },
      };
    }

    if (payload.method === "resources/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { resources: [] },
      };
    }

    if (payload.method === "tools/call") {
      await this.ensureSchema();
      const params = payload.params ?? {};
      const toolName = typeof params["name"] === "string" ? params["name"].trim() : "";
      const args = (params["arguments"] && typeof params["arguments"] === "object" && !Array.isArray(params["arguments"]))
        ? (params["arguments"] as Record<string, unknown>)
        : {};
      if (!toolName) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } };
      }

      const rows = await this.db`
        SELECT * FROM project_mcp_tools
        WHERE project_ref = ${projectRef} AND name = ${toolName} AND enabled = true
        LIMIT 1
      `;
      const row = rows[0] as Record<string, unknown> | undefined;
      if (!row) {
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `MCP tool '${toolName}' not found or disabled` } };
      }
      const def = this.mapToolRow(row);

      try {
        let output: unknown;
        if (def.target_kind === "edge_function") {
          const slug = String(def.target_config["slug"] ?? toolName);
          output = this.deps.invokeFunction
            ? await this.deps.invokeFunction(projectRef, slug, args)
            : await this.defaultInvokeFunction(projectRef, slug, args);
        } else if (def.target_kind === "search_collection") {
          const collection = String(def.target_config["collection"] ?? "default");
          const query = String(args["query"] ?? "");
          const topK = typeof args["top_k"] === "number" ? args["top_k"] : 5;
          output = this.deps.searchCollection
            ? await this.deps.searchCollection(projectRef, collection, query, topK)
            : await hybridSearchService.queryCollection(projectRef, collection, { query, limit: topK });
        } else if (def.target_kind === "prompt") {
          const promptName = String(def.target_config["prompt_name"] ?? toolName);
          output = this.deps.renderPrompt
            ? await this.deps.renderPrompt(projectRef, promptName, args)
            : await projectAiGatewayService.renderPrompt(projectRef, promptName, args);
        } else if (def.target_kind === "sandbox") {
          const language = (String(def.target_config["language"] ?? "python") as SandboxLanguage);
          const code = typeof args["code"] === "string"
            ? args["code"]
            : String(def.target_config["code"] ?? "");
          output = this.deps.runSandbox
            ? await this.deps.runSandbox(projectRef, { language, code })
            : await tenantSandboxService.execute(projectRef, { language, code });
        }

        await this.writeAudit(projectRef, def.name, def.target_kind, true);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }],
          },
        };
      } catch (err: unknown) {
        await this.writeAudit(projectRef, def.name, def.target_kind, false);
        const msg = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: msg },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${payload.method}` },
    };
  }
}

export const projectMcpGatewayService = new ProjectMcpGatewayService();
