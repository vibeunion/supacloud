import { resolve } from "node:path";
import { Type } from "typebox";
import type { ResolvedContext } from "../context";
import { projectRefPathSegment } from "../project-ref";
import { optional, stringEnum } from "../schema";
import { registerTool, type ToolServer } from "../tool-server";
import { LOCAL_MCP_TOOLS, resolveLocalLiteUrl, runLocalMcpStdioServer } from "./mcp-stdio-server";

function projectMcpEndpoint(context: ResolvedContext): string {
    if (context.credentialScope !== "management" || !context.apiUrl || !context.apiToken) {
        throw new Error("MCP configuration requires Management API context. Run `supacloud login` (or use `supacloud mcp config --local`).");
    }
    if (!context.projectRef) {
        throw new Error("MCP configuration requires SUPACLOUD_PROJECT_REF. Run `supacloud link` or pass --local.");
    }
    return `${context.apiUrl}/mcp/projects/${projectRefPathSegment(context.projectRef, "MCP")}`;
}

export function mcpConfiguration(context: ResolvedContext): Record<string, unknown> {
    const endpoint = projectMcpEndpoint(context);
    const projectRef = context.projectRef;
    return {
        project_ref: projectRef,
        scope: "project",
        transport: "streamable-http",
        endpoint,
        authorization: {
            type: "bearer",
            environment_variable: "SUPACLOUD_API_TOKEN",
            header_template: "Bearer ${SUPACLOUD_API_TOKEN}",
            requires_client_configuration: true,
        },
        client_config: {
            mcpServers: {
                [`supacloud-${projectRef}`]: {
                    url: endpoint,
                    headers: {
                        Authorization: "Bearer ${SUPACLOUD_API_TOKEN}",
                    },
                },
            },
        },
        safety: {
            project_binding: projectRef,
            cross_project_requests: "rejected",
            secrets_in_output: false,
        },
    };
}

export function localMcpConfiguration(options: {
    projectDir?: string;
    liteUrl?: string;
} = {}): Record<string, unknown> {
    const projectDir = resolve(options.projectDir || process.cwd());
    const liteUrl = resolveLocalLiteUrl(options.liteUrl);
    return {
        scope: "local_workspace",
        transport: "stdio",
        project_dir: projectDir,
        lite_url: liteUrl,
        tools: LOCAL_MCP_TOOLS.map((tool) => tool.name),
        client_config: {
            mcpServers: {
                "supacloud-local": {
                    command: "supacloud",
                    args: ["mcp", "serve", "--project_dir", projectDir, "--lite_url", liteUrl],
                },
            },
        },
        safety: {
            service_role_exposed: false,
            loopback_only: true,
        },
    };
}

export function registerMcpTools(
    server: ToolServer,
    context: ResolvedContext,
    options: { cwd?: string } = {},
): void {
    const defaultCwd = options.cwd ?? process.cwd();
    registerTool(
        server,
        "mcp",
        "Local stdio MCP server (`serve`) and MCP client configuration (`config`) without exposing credentials.",
        {
            action: stringEnum(["config", "serve"]),
            local: optional(Type.Boolean(), "[config] Emit local stdio MCP configuration without Management API credentials"),
            project_dir: optional(Type.String(), "[serve/config] Workspace directory (default: current directory)"),
            lite_url: optional(Type.String(), "[serve/config] Loopback SupaCloud Lite URL (default: http://127.0.0.1:54321)"),
        },
        async (args) => {
            const projectDir = typeof args.project_dir === "string" && args.project_dir.trim()
                ? resolve(defaultCwd, args.project_dir.trim())
                : resolve(defaultCwd);
            const liteUrl = typeof args.lite_url === "string" && args.lite_url.trim()
                ? args.lite_url.trim()
                : undefined;

            if (args.action === "serve") {
                await runLocalMcpStdioServer({ projectDir, liteUrl });
                return { content: [] };
            }

            const hasRemoteContext = context.credentialScope === "management"
                && Boolean(context.apiUrl)
                && Boolean(context.apiToken)
                && Boolean(context.projectRef);

            if (args.local === true || (!hasRemoteContext && args.local !== false)) {
                return {
                    content: [{ type: "text", text: JSON.stringify(localMcpConfiguration({ projectDir, liteUrl }), null, 2) }],
                };
            }

            return {
                content: [{ type: "text", text: JSON.stringify(mcpConfiguration(context), null, 2) }],
            };
        },
    );
}
