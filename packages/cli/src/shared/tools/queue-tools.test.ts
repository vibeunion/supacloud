import { describe, expect, test } from "bun:test";
import type { HttpTransport } from "../transports/http";
import { registerQueueTools } from "./queue-tools";

function captureQueueTool(http: Partial<HttpTransport>, projectRef?: string) {
    let schema: Record<string, unknown> | undefined;
    let callback: ((args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>) | undefined;
    registerQueueTools({
        tool(name: string, _description: string, toolSchema: Record<string, unknown>, toolCallback: typeof callback) {
            if (name !== "queue") return;
            schema = toolSchema;
            callback = toolCallback;
        },
    }, http as HttpTransport, { projectRef });

    if (!schema || !callback) throw new Error("queue tool was not registered");
    return { schema, callback };
}

describe("queue CLI tool", () => {
    test("prefers an explicit ref over the auto-linked project", async () => {
        const calls: string[] = [];
        const { callback } = captureQueueTool({
            get: async <T = unknown>(path: string) => {
                calls.push(path);
                return { ok: true as const, status: 200, data: [] as unknown as T };
            },
        }, "default-ref");

        await callback({ action: "list", ref: "override-ref", queue: "emails" });

        expect(calls).toEqual(["/v1/projects/override-ref/tasks/queues/emails/messages"]);
    });

    test("sends and releases queue messages with PGMQ sleepSeconds", async () => {
        const calls: Array<{ method: string; path: string; body: unknown }> = [];
        const { callback } = captureQueueTool({
            post: async <T = unknown>(path: string, body?: unknown) => {
                calls.push({ method: "post", path, body });
                return { ok: true as const, status: 200, data: { id: "msg_1" } as unknown as T };
            },
        });

        const result = await callback({
            action: "send",
            ref: "proj",
            queue: "emails",
            payload: { to: "user@example.com" },
            sleep_seconds: 5,
        });
        const released = await callback({
            action: "release",
            ref: "proj",
            queue: "emails",
            message_id: "msg_1",
            sleep_seconds: 15,
            error: "transient failure",
        });

        expect(calls).toEqual([
            {
                method: "post",
                path: "/v1/projects/proj/tasks/queues/emails/messages",
                body: {
                    payload: { to: "user@example.com" },
                    sleepSeconds: 5,
                },
            },
            {
                method: "post",
                path: "/v1/projects/proj/tasks/queues/emails/messages/msg_1/release",
                body: {
                    sleepSeconds: 15,
                    error: "transient failure",
                },
            },
        ]);
        expect(result.content[0]?.text).toContain("Message sent");
        expect(released.content[0]?.text).toContain("released back to queue");
    });

    test("retrieves queue settings and stats", async () => {
        const calls: Array<{ method: string; path: string }> = [];
        const { callback } = captureQueueTool({
            get: async <T = unknown>(path: string) => {
                calls.push({ method: "get", path });
                if (path.endsWith("/stats")) {
                    return { ok: true as const, status: 200, data: { pending: 1, in_flight: 2 } as unknown as T };
                }
                return { ok: true as const, status: 200, data: { max_in_flight: 20, default_visibility_timeout_sec: 60, max_attempts: 3, rate_limit_per_minute: 100 } as unknown as T };
            },
        });

        await callback({ action: "stats", ref: "proj", queue: "emails" });
        const settings = await callback({ action: "get_settings", ref: "proj", queue: "emails" });

        expect(calls).toEqual([
            { method: "get", path: "/v1/projects/proj/tasks/queues/emails/stats" },
            { method: "get", path: "/v1/projects/proj/tasks/queues/emails/settings" },
        ]);
        expect(settings.content[0]?.text).toContain("Queue Settings");
    });

    test("rejects removed non-PGMQ actions and fields at the schema boundary", async () => {
        const { callback } = captureQueueTool({});

        for (const action of ["get_message", "fail", "retry"] as const) {
            await expect(callback({ action, ref: "proj", queue: "emails", message_id: "msg_1" }))
                .rejects.toThrow("Invalid arguments");
        }
        await expect(callback({
            action: "send",
            ref: "proj",
            queue: "emails",
            payload: { ok: true },
            correlation_id: "legacy-field",
        })).rejects.toThrow("Invalid arguments");
        await expect(callback({
            action: "send",
            ref: "proj",
            queue: "emails",
            payload: { ok: true },
            delay_ms: 5000,
        })).rejects.toThrow("Invalid arguments");
        await expect(callback({
            action: "release",
            ref: "proj",
            queue: "emails",
            message_id: "msg_1",
            delay_ms_release: 5000,
        })).rejects.toThrow("Invalid arguments");
    });

    test("emits deprecation notice for non-PGMQ actions get_message, fail, and retry", async () => {
        const { callback } = captureQueueTool({
            get: async () => ({ ok: true, status: 200, data: { id: "msg_1" } }),
            post: async () => ({ ok: true, status: 200, data: { id: "msg_1" } }),
        });

        for (const action of ["get_message", "fail", "retry"] as const) {
            const res = await callback({ action, ref: "proj", queue: "emails", message_id: "msg_1" });
            expect(res.content[0].text).toContain("[DEPRECATED]");
            expect(res.content[0].text).toContain(`'${action}'`);
        }
    });
});
