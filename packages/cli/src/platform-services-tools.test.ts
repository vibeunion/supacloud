import { describe, expect, test } from "bun:test";
import { executionMode } from "./shared/execution-policy";
import { registerPlatformServicesTools } from "./shared/tools/platform-services-tools";
import type { ToolInvocation, ToolServer } from "./shared/tool-server";
import type { HttpResult, HttpTransport } from "./shared/transports/http";

const READ_ACTIONS = [
    "overview",
    "governance_policy",
    "failed_jobs",
    "inbox",
    "push_devices",
    "flags_list",
    "audit_sinks",
    "ai_config",
    "browser_status",
    "cache_purges",
    "metering_plans",
    "sandbox_status",
    "connections_list",
    "crdt_rooms",
    "ai_prompts",
    "mcp_tools",
    "sync_shapes",
    "rtc_config",
    "inbound_emails",
    "moderation_policy",
    "moderation_queue",
] as const;

const WRITE_ACTIONS = [
    "update_governance_policy",
    "circuit_trip",
    "circuit_reset",
    "replay_failed_job",
    "clear_inbox",
    "flag_upsert",
    "flag_rollback",
    "audit_sink_flush",
    "ai_update_config",
    "cache_purge",
    "lifecycle_sweep",
    "sandbox_exec",
    "crdt_snapshot",
    "ai_cache_clear",
    "escalations_process",
    "moderation_check",
    "moderation_resolve",
    "inbound_email_replay",
] as const;

describe("CLI platform services tool", () => {
    test("registers all 39 actions under ACTION_POLICY.services with matching read/write modes", () => {
        for (const action of READ_ACTIONS) {
            expect(executionMode("services", action, {})).toBe("read");
        }
        for (const action of WRITE_ACTIONS) {
            expect(executionMode("services", action, {})).toBe("write");
        }
        expect(executionMode("services", "non_existent", {})).toBeUndefined();
    });

    test("dispatches read and write operations to the expected management API paths and propagates errors", async () => {
        const calls: Array<{ method: string; path: string; body?: unknown }> = [];
        let nextResult: HttpResult<unknown> = { ok: true, status: 200, data: { ok: true } };

        const mockHttp = {
            get: async (path: string) => {
                calls.push({ method: "GET", path });
                return nextResult;
            },
            post: async (path: string, body?: unknown) => {
                calls.push({ method: "POST", path, body });
                return nextResult;
            },
            put: async (path: string, body?: unknown) => {
                calls.push({ method: "PUT", path, body });
                return nextResult;
            },
            delete: async (path: string, body?: unknown) => {
                calls.push({ method: "DELETE", path, body });
                return nextResult;
            },
        } as unknown as HttpTransport;

        let capturedHandler: ToolInvocation | null = null;
        let capturedName = "";
        const server: ToolServer = {
            tool(name, _desc, _schema, callback) {
                capturedName = name;
                capturedHandler = callback;
            },
        };

        registerPlatformServicesTools(server, mockHttp, { projectRef: "proj-cli" });
        expect(capturedName).toBe("services");
        expect(capturedHandler).not.toBeNull();

        await capturedHandler!({ action: "overview" });
        await capturedHandler!({ action: "failed_jobs", limit: 25 });
        await capturedHandler!({ action: "inbox", channel: "email", recipient: "dev@example.com" });
        await capturedHandler!({
            action: "update_governance_policy",
            paused: true,
            pause_reason: "Maint",
        });
        await capturedHandler!({
            action: "circuit_trip",
            capability: "browser",
            cooldown_ms: 15000,
            reason: "upstream timeout",
        });
        await capturedHandler!({
            action: "replay_failed_job",
            subsystem: "inbound_webhook",
            job_id: "evt-9",
        });
        await capturedHandler!({
            action: "flag_upsert",
            flag_key: "new_checkout",
            enabled: true,
            value_type: "boolean",
            default_value: true,
        });
        await capturedHandler!({ action: "cache_purge", prefixes: ["/assets/"] });
        await capturedHandler!({ action: "lifecycle_sweep", dry_run: true });
        await capturedHandler!({ action: "sandbox_status" });
        await capturedHandler!({ action: "connections_list", user_id: "u1" });
        await capturedHandler!({ action: "crdt_rooms" });
        await capturedHandler!({ action: "ai_prompts" });
        await capturedHandler!({ action: "mcp_tools" });
        await capturedHandler!({ action: "sync_shapes" });
        await capturedHandler!({ action: "rtc_config" });
        await capturedHandler!({ action: "sandbox_exec", language: "python", code: "print(1)" });
        await capturedHandler!({ action: "crdt_snapshot", room_id: "doc-1" });
        await capturedHandler!({ action: "ai_cache_clear", model: "gpt-4o-mini" });
        await capturedHandler!({ action: "escalations_process", limit: 10 });
        await capturedHandler!({ action: "inbound_emails", status: "failed", limit: 5 });
        await capturedHandler!({ action: "moderation_policy" });
        await capturedHandler!({ action: "moderation_queue", status: "pending" });
        await capturedHandler!({ action: "moderation_check", text: "hello" });
        await capturedHandler!({ action: "moderation_resolve", review_item_id: "q-1", resolution: "approve" });
        await capturedHandler!({ action: "inbound_email_replay", email_id: "em-1" });

        expect(calls).toEqual([
            { method: "GET", path: "/v1/projects/proj-cli/platform-governance/overview" },
            { method: "GET", path: "/v1/projects/proj-cli/platform-governance/failed-jobs?limit=25" },
            {
                method: "GET",
                path: "/v1/projects/proj-cli/notifications/inbox?channel=email&recipient=dev%40example.com",
            },
            {
                method: "PUT",
                path: "/v1/projects/proj-cli/platform-governance/policy",
                body: { paused: true, pause_reason: "Maint" },
            },
            {
                method: "POST",
                path: "/v1/projects/proj-cli/platform-governance/circuits/browser/trip",
                body: { cooldown_ms: 15000, reason: "upstream timeout" },
            },
            {
                method: "POST",
                path: "/v1/projects/proj-cli/platform-governance/failed-jobs/replay",
                body: { subsystem: "inbound_webhook", job_id: "evt-9" },
            },
            {
                method: "PUT",
                path: "/v1/projects/proj-cli/flags/new_checkout",
                body: { enabled: true, value_type: "boolean", default_value: true },
            },
            {
                method: "POST",
                path: "/v1/projects/proj-cli/cache/purge",
                body: { prefixes: ["/assets/"] },
            },
            {
                method: "POST",
                path: "/v1/projects/proj-cli/compliance/lifecycle/sweep",
                body: { dry_run: true },
            },
            { method: "GET", path: "/v1/projects/proj-cli/sandbox/status" },
            { method: "GET", path: "/v1/projects/proj-cli/connections?user_id=u1" },
            { method: "GET", path: "/v1/projects/proj-cli/crdt/rooms" },
            { method: "GET", path: "/v1/projects/proj-cli/ai/prompts" },
            { method: "GET", path: "/v1/projects/proj-cli/mcp/tools" },
            { method: "GET", path: "/v1/projects/proj-cli/sync/shapes" },
            { method: "GET", path: "/v1/projects/proj-cli/rtc/config" },
            {
                method: "POST",
                path: "/v1/projects/proj-cli/sandbox/exec",
                body: { language: "python", code: "print(1)" },
            },
            {
                method: "POST",
                path: "/v1/projects/proj-cli/crdt/rooms/doc-1/snapshot",
                body: {},
            },
            {
                method: "DELETE",
                path: "/v1/projects/proj-cli/ai/cache?model=gpt-4o-mini",
                body: undefined,
            },
            {
                method: "POST",
                path: "/v1/projects/proj-cli/notifications/escalations/process",
                body: { limit: 10 },
            },
            { method: "GET", path: "/v1/projects/proj-cli/inbound-email/messages?status=failed&limit=5" },
            { method: "GET", path: "/v1/projects/proj-cli/moderation/policy" },
            { method: "GET", path: "/v1/projects/proj-cli/moderation/review-queue?status=pending" },
            {
                method: "POST",
                path: "/v1/projects/proj-cli/moderation/check",
                body: { text: "hello" },
            },
            {
                method: "POST",
                path: "/v1/projects/proj-cli/moderation/review-queue/q-1/resolve",
                body: { resolution: "approve" },
            },
            {
                method: "POST",
                path: "/v1/projects/proj-cli/inbound-email/messages/em-1/replay",
                body: {},
            },
        ]);

        nextResult = { ok: false, status: 503, data: { error: "CAPABILITY_PAUSED" } };
        const errRes = await capturedHandler!({ action: "browser_status" });
        expect(errRes.isError).toBe(true);
        expect(errRes.content[0]?.text).toContain("503");
    });
});
