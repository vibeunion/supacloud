import { PassThrough } from "node:stream";
import { expect, test } from "bun:test";
import { resolveSupaCloudContext } from "../context";
import { mcpConfiguration, remoteStdioMcpConfiguration, runRemoteMcpStdioBridge } from "./mcp-tools";

const context = resolveSupaCloudContext({
    SUPACLOUD_API_URL: "https://control.example.com",
    SUPACLOUD_API_TOKEN: "project-a-token",
    SUPACLOUD_PROJECT_REF: "project-a",
}, "/tmp");

test("prints project connection metadata without credentials", () => {
    const configuration = mcpConfiguration(context, { projectDir: "/workspace/app" });
    expect(configuration).toMatchObject({
        project_ref: "project-a",
        endpoint: "https://control.example.com/mcp/projects/project-a",
        client_config: {
            mcpServers: {
                "supacloud-project-a": {
                    url: "https://control.example.com/mcp/projects/project-a",
                },
            },
        },
        stdio_client_config: {
            mcpServers: {
                "supacloud-project-a": {
                    command: "supacloud",
                    args: ["mcp", "serve", "--remote", "--project_dir", "/workspace/app"],
                },
            },
        },
        safety: {
            project_binding: "project-a",
            cross_project_requests: "rejected",
        },
    });
    expect(JSON.stringify(configuration)).not.toContain("project-a-token");

    const stdioOnly = remoteStdioMcpConfiguration(context, { projectDir: "/workspace/app" });
    expect(stdioOnly).toMatchObject({
        transport: "stdio",
        authorization: { requires_client_configuration: false },
        client_config: {
            mcpServers: {
                "supacloud-project-a": {
                    command: "supacloud",
                    args: ["mcp", "serve", "--remote", "--project_dir", "/workspace/app"],
                },
            },
        },
    });
    expect(JSON.stringify(stdioOnly)).not.toContain("project-a-token");
});

test("rejects application-only credentials and unsafe project references", () => {
    expect(() => mcpConfiguration({ ...context, credentialScope: "project_application" })).toThrow();
    expect(() => mcpConfiguration({ ...context, apiToken: "" })).toThrow();
    for (const projectRef of ["", "..", "a/b", "a?b", "%2e%2e"]) {
        expect(() => mcpConfiguration({ ...context, projectRef })).toThrow();
    }
});

test("runRemoteMcpStdioBridge proxies JSON-RPC with bearer token and session tracking across JSON and SSE", async () => {
    const seenHeaders: Array<{ auth: string | null; session: string | null; body: string }> = [];
    const server = Bun.serve({
        port: 0,
        async fetch(request) {
            const url = new URL(request.url);
            if (url.pathname !== "/mcp/projects/project-a") {
                return new Response("Not found", { status: 404 });
            }
            const body = await request.text();
            seenHeaders.push({
                auth: request.headers.get("authorization"),
                session: request.headers.get("mcp-session-id"),
                body,
            });
            const rpc = JSON.parse(body) as { id: number; method: string };
            if (rpc.method === "initialize") {
                return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18" } }), {
                    headers: {
                        "content-type": "application/json",
                        "mcp-session-id": "sess-123",
                    },
                });
            }
            return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { ok: true } })}\n\n`, {
                headers: { "content-type": "text/event-stream" },
            });
        },
    });
    try {
        const localContext = resolveSupaCloudContext({
            SUPACLOUD_API_URL: `http://127.0.0.1:${server.port}`,
            SUPACLOUD_API_TOKEN: "bridge-secret-token",
            SUPACLOUD_PROJECT_REF: "project-a",
        }, "/tmp");
        const input = new PassThrough();
        const output = new PassThrough();
        const chunks: string[] = [];
        output.on("data", (chunk) => chunks.push(chunk.toString("utf8")));

        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
        input.end();

        await runRemoteMcpStdioBridge(localContext, { input, output });
        const lines = chunks.join("").trim().split("\n").map((line) => JSON.parse(line) as {
            jsonrpc: string;
            id: number;
            result: Record<string, unknown>;
        });
        expect(lines).toEqual([
            { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
            { jsonrpc: "2.0", id: 2, result: { ok: true } },
        ]);
        expect(seenHeaders[0]?.auth).toBe("Bearer bridge-secret-token");
        expect(seenHeaders[1]?.session).toBe("sess-123");
    } finally {
        server.stop(true);
    }
});

test("runRemoteMcpStdioBridge emits chunked multi-line SSE events immediately before stream close", async () => {
    let releaseStreamClose!: () => void;
    const streamCloseGate = new Promise<void>((resolve) => {
        releaseStreamClose = resolve;
    });
    let firstEventReady!: () => void;
    const firstEventObserved = new Promise<void>((resolve) => {
        firstEventReady = resolve;
    });

    const encoder = new TextEncoder();
    let streamWasClosed = false;
    const customFetch = (async () => {
        const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
                // Split multi-line data: fields mid-line across chunks
                controller.enqueue(encoder.encode("event: message\ndata: {\n"));
                controller.enqueue(encoder.encode('data:   "jsonrpc": "2.0",\n'));
                controller.enqueue(encoder.encode('data:   "id": 42,\n'));
                controller.enqueue(encoder.encode('data:   "result": { "streamed": true }\n'));
                controller.enqueue(encoder.encode("data: }\n\n"));
                await streamCloseGate;
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                controller.close();
                streamWasClosed = true;
            },
        });
        return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
    }) as unknown as typeof fetch;

    const input = new PassThrough();
    const output = new PassThrough();
    const emittedLines: string[] = [];

    output.on("data", (chunk) => {
        const text = chunk.toString("utf8").trim();
        if (text) {
            emittedLines.push(text);
            firstEventReady();
        }
    });

    const bridgeDone = runRemoteMcpStdioBridge(context, {
        fetchImpl: customFetch,
        input,
        output,
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/call" })}\n`);

    await firstEventObserved;
    // Proof that event was emitted BEFORE the ReadableStream closed!
    expect(streamWasClosed).toBe(false);
    expect(emittedLines).toHaveLength(1);
    expect(JSON.parse(emittedLines[0]!)).toEqual({
        jsonrpc: "2.0",
        id: 42,
        result: { streamed: true },
    });

    releaseStreamClose();
    input.end();
    await bridgeDone;
});
