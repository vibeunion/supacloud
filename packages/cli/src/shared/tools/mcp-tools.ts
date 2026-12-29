import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { createParser } from "eventsource-parser";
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

export function remoteStdioMcpConfiguration(
    context: ResolvedContext,
    options: { projectDir?: string } = {},
): Record<string, unknown> {
    const endpoint = projectMcpEndpoint(context);
    const projectRef = context.projectRef;
    const projectDir = resolve(options.projectDir || process.cwd());
    return {
        project_ref: projectRef,
        scope: "project",
        transport: "stdio",
        endpoint,
        authorization: {
            type: "auth_store_or_env",
            requires_client_configuration: false,
        },
        client_config: {
            mcpServers: {
                [`supacloud-${projectRef}`]: {
                    command: "supacloud",
                    args: ["mcp", "serve", "--remote", "--project_dir", projectDir],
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

export function mcpConfiguration(
    context: ResolvedContext,
    options: { projectDir?: string } = {},
): Record<string, unknown> {
    const endpoint = projectMcpEndpoint(context);
    const projectRef = context.projectRef;
    const projectDir = resolve(options.projectDir || process.cwd());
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
        stdio_client_config: {
            mcpServers: {
                [`supacloud-${projectRef}`]: {
                    command: "supacloud",
                    args: ["mcp", "serve", "--remote", "--project_dir", projectDir],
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

export interface RemoteMcpStdioBridgeOptions {
    fetchImpl?: typeof fetch;
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
}

function formatSingleLineSsePayload(rawData: string): string | null {
    const trimmed = rawData.trim();
    if (!trimmed || trimmed === "[DONE]") return null;
    if (!trimmed.includes("\n") && !trimmed.includes("\r")) {
        return trimmed;
    }
    try {
        return JSON.stringify(JSON.parse(trimmed));
    } catch {
        return trimmed.replace(/\s*\r?\n\s*/g, "");
    }
}

export async function runRemoteMcpStdioBridge(
    context: ResolvedContext,
    options: RemoteMcpStdioBridgeOptions = {},
): Promise<void> {
    const endpoint = projectMcpEndpoint(context);
    const fetchImpl = options.fetchImpl ?? fetch;
    const input = options.input ?? process.stdin;
    const output = options.output ?? process.stdout;
    let sessionId: string | null = null;

    const rl = createInterface({ input, crlfDelay: Infinity });
    for await (const rawLine of rl) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;

        let requestId: unknown = null;
        try {
            const parsed = JSON.parse(trimmed) as { id?: unknown };
            if (parsed && typeof parsed === "object" && "id" in parsed) {
                requestId = parsed.id ?? null;
            }
        } catch {
            output.write(`${JSON.stringify({
                jsonrpc: "2.0",
                id: null,
                error: { code: -32700, message: "Parse error" },
            })}\n`);
            continue;
        }

        try {
            const headers: Record<string, string> = {
                Authorization: `Bearer ${context.apiToken}`,
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
            };
            if (sessionId) headers["Mcp-Session-Id"] = sessionId;

            const response = await fetchImpl(endpoint, {
                method: "POST",
                headers,
                body: trimmed,
                redirect: "error",
                ...(new URL(endpoint).protocol === "https:"
                    ? { tls: { rejectUnauthorized: !context.insecureTls } }
                    : {}),
            } as RequestInit);

            const nextSession = response.headers.get("mcp-session-id");
            if (nextSession) sessionId = nextSession;

            const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
            if (!response.ok) {
                void response.body?.cancel().catch(() => undefined);
                if (requestId !== null) {
                    output.write(`${JSON.stringify({
                        jsonrpc: "2.0",
                        id: requestId,
                        error: { code: -32000, message: `Remote MCP request failed (HTTP ${response.status})` },
                    })}\n`);
                }
                continue;
            }

            if (contentType.includes("text/event-stream")) {
                const parser = createParser({
                    onEvent(event) {
                        const line = formatSingleLineSsePayload(event.data);
                        if (line !== null) {
                            output.write(`${line}\n`);
                        }
                    },
                });
                if (response.body) {
                    const decoder = new TextDecoder("utf-8");
                    for await (const chunk of response.body) {
                        const textChunk = typeof chunk === "string"
                            ? chunk
                            : decoder.decode(chunk, { stream: true });
                        if (textChunk) {
                            parser.feed(textChunk);
                        }
                    }
                    const tail = decoder.decode();
                    if (tail) {
                        parser.feed(tail);
                    }
                } else {
                    const bodyText = await response.text();
                    if (bodyText) {
                        parser.feed(bodyText);
                    }
                }
            } else {
                const bodyText = await response.text();
                if (!bodyText.trim()) continue;
                output.write(`${bodyText.trim()}\n`);
            }
        } catch (error) {
            const rawMessage = error instanceof Error ? error.message : String(error);
            const safeMessage = context.apiToken ? rawMessage.replaceAll(context.apiToken, "[REDACTED]") : rawMessage;
            if (requestId !== null) {
                output.write(`${JSON.stringify({
                    jsonrpc: "2.0",
                    id: requestId,
                    error: { code: -32000, message: safeMessage || "Remote MCP transport error" },
                })}\n`);
            }
        }
    }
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
        "Local/remote stdio MCP server (`serve`) and MCP client configuration (`config`) without exposing credentials.",
        {
            action: stringEnum(["config", "serve"]),
            local: optional(Type.Boolean(), "[config] Emit local stdio MCP configuration without Management API credentials"),
            remote: optional(Type.Boolean(), "[serve] Proxy MCP stdio to the linked remote project endpoint using saved login credentials"),
            stdio: optional(Type.Boolean(), "[config] Emit zero-env stdio proxy MCP client_config using saved login credentials"),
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
                if (args.remote === true) {
                    await runRemoteMcpStdioBridge(context);
                    return { content: [] };
                }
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

            const config = args.stdio === true
                ? remoteStdioMcpConfiguration(context, { projectDir })
                : mcpConfiguration(context, { projectDir });
            return {
                content: [{ type: "text", text: JSON.stringify(config, null, 2) }],
            };
        },
    );
}
