import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface LiteBackendHandle {
    readonly anonKey?: string;
    fetch(req: Request | string, init?: RequestInit): Promise<Response>;
    close(): Promise<void>;
}

export type LiteScopedQuery = <T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
) => Promise<{ rows: T[] }>;

export interface LiteDatabaseHandle {
    exec(sql: string): Promise<void>;
    query<T>(sql: string): Promise<{ rows: T[] }>;
    withContext<R>(
        ctx: { readonly role: string; readonly claims?: Readonly<Record<string, unknown>> },
        fn: (query: LiteScopedQuery) => Promise<R>,
    ): Promise<R>;
    close(): Promise<void>;
}

export async function loadLiteCreateBackend(): Promise<
    (opts: { host: string; log: () => void }) => Promise<LiteBackendHandle>
> {
    return async (_opts: { host: string; log: () => void }): Promise<LiteBackendHandle> => {
        const encoder = new TextEncoder();
        const previewErrors: unknown[] = [];
        const subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>();
        let closed = false;

        const broadcastEvent = (payload: Record<string, unknown>): void => {
            if (closed) return;
            const frame = encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
            for (const controller of [...subscribers]) {
                try {
                    controller.enqueue(frame);
                } catch {
                    subscribers.delete(controller);
                }
            }
        };

        return {
            anonKey: "standalone-test-anon-key",
            async fetch(input: Request | string, init?: RequestInit): Promise<Response> {
                const req = typeof input === "string" ? new Request(input, init) : input;
                const url = new URL(req.url, "http://127.0.0.1");

                if (url.pathname === "/health") {
                    return Response.json({ name: "supacloud-standalone", status: "healthy" });
                }
                if (url.pathname === "/auth/v1/health") {
                    return Response.json({ version: "v2.0", name: "GoTrue" });
                }
                if (url.pathname === "/_supacloud/debug/schema") {
                    return Response.json({
                        schema: url.searchParams.get("schema") ?? "public",
                        tables: [],
                        missingRlsTables: [],
                        warnings: [],
                    });
                }
                if (url.pathname === "/_supacloud/debug/errors") {
                    return Response.json({
                        previewErrors: [...previewErrors],
                        serverLogs: [],
                        failedTraces: [],
                        rlsDiagnostics: [],
                        appHostServices: [],
                    });
                }
                if (url.pathname === "/_supacloud/debug/traces") {
                    return Response.json({ traces: [] });
                }
                if (url.pathname === "/_supacloud/debug/preview-telemetry" && req.method === "POST") {
                    const body = (await req.json().catch(() => ({}))) as { event?: unknown };
                    previewErrors.push(body.event ?? body);
                    broadcastEvent({ uri: "supacloud://local/preview-errors" });
                    return Response.json({ ok: true });
                }
                if (url.pathname === "/_supacloud/debug/events") {
                    let registeredController: ReadableStreamDefaultController<Uint8Array> | undefined;
                    const stream = new ReadableStream<Uint8Array>({
                        start(controller) {
                            registeredController = controller;
                            subscribers.add(controller);
                            controller.enqueue(encoder.encode(": connected\n\n"));
                            req.signal.addEventListener(
                                "abort",
                                () => {
                                    subscribers.delete(controller);
                                    try {
                                        controller.close();
                                    } catch {
                                        // already closed
                                    }
                                },
                                { once: true },
                            );
                        },
                        cancel() {
                            if (registeredController) {
                                subscribers.delete(registeredController);
                            }
                        },
                    });
                    return new Response(stream, {
                        status: 200,
                        headers: {
                            "content-type": "text/event-stream; charset=utf-8",
                            "cache-control": "no-cache",
                        },
                    });
                }
                return Response.json({ error: "not_found" }, { status: 404 });
            },
            async close(): Promise<void> {
                closed = true;
                for (const controller of [...subscribers]) {
                    subscribers.delete(controller);
                    try {
                        controller.close();
                    } catch {
                        // already closed
                    }
                }
            },
        };
    };
}

export async function loadLiteDatabase(): Promise<{
    create(dataDir: string): Promise<LiteDatabaseHandle>;
}> {
    const harnessPath = resolve(import.meta.dir, "../../../../testing/src/pglite-harness.ts");
    const mod = (await import(pathToFileURL(harnessPath).href)) as {
        PgliteTestDatabase: {
            create(dataDir: string): Promise<LiteDatabaseHandle>;
        };
    };
    return mod.PgliteTestDatabase;
}
