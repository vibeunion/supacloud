import { describe, expect, test } from "bun:test";
import type { ToolInvocation, ToolServer } from "@supacloud/cli/tool-runtime";
import { executionMode, resolveProductionConfirmationTarget } from "../execution-policy";
import type { ResolvedContext } from "../context";
import type { HttpResult, HttpTransport } from "../transports/http";
import { registerAdvancedTools } from "./advanced-tools";

function createTestToolServer() {
    const tools = new Map<string, ToolInvocation>();
    const server: ToolServer = {
        tool(name, _description, _schema, callback) {
            tools.set(name, callback);
        },
    };
    return {
        server,
        callTool(name: string, args: unknown) {
            const cb = tools.get(name);
            if (!cb) throw new Error(`Tool '${name}' not registered`);
            return cb(args);
        },
    };
}

function sampleContext(overrides: Partial<ResolvedContext> = {}): ResolvedContext {
    return {
        apiUrl: `https://studio.ai.xigu.team`,
        apiToken: "sc_admin_test_token",
        host: null,
        sshPort: 22,
        sshUser: "root",
        sshKey: null,
        sshHostFingerprint: null,
        projectRef: null,
        environment: "production",
        production: true,
        readOnly: false,
        ...overrides,
    } as ResolvedContext;
}

describe("supacloud-admin platform cutover & retire_legacy_keys admission tools", () => {
    test("executionMode classifies cutover_plan and dry_run retire_legacy_keys as read, and mutating actions as write", () => {
        expect(executionMode("platform", "cutover_plan", { action: "cutover_plan" })).toBe("read");
        expect(
            executionMode("platform", "retire_legacy_keys", {
                action: "retire_legacy_keys",
                dry_run: true,
            }),
        ).toBe("read");
        expect(
            executionMode("platform", "retire_legacy_keys", {
                action: "retire_legacy_keys",
                dry_run: false,
            }),
        ).toBe("write");
        expect(executionMode("platform", "cutover_apply", { action: "cutover_apply" })).toBe("write");

        const ctx = sampleContext();
        expect(
            resolveProductionConfirmationTarget("platform", { action: "cutover_apply" }, ctx),
        ).toBe("platform:studio.ai.xigu.team");
        expect(
            resolveProductionConfirmationTarget(
                "platform",
                { action: "retire_legacy_keys", ref: "dglewlzugrtygzysqrce" },
                ctx,
            ),
        ).toBe("dglewlzugrtygzysqrce");
    });

    test("platform tool routes cutover_plan, cutover_apply CAS payload, and retire_legacy_keys over control-plane HTTP", async () => {
        const requests: Array<{ method: string; path: string; body?: unknown }> = [];
        const fakeSha = "a".repeat(64);
        const mockHttp = {
            async get(path: string): Promise<HttpResult<unknown>> {
                requests.push({ method: "GET", path });
                return {
                    ok: true,
                    status: 200,
                    data: {
                        schema: "supacloud.platform-cutover-plan.v1",
                        ready: true,
                        planSha256: fakeSha,
                    },
                };
            },
            async post(path: string, body?: unknown): Promise<HttpResult<unknown>> {
                requests.push({ method: "POST", path, body });
                if (path === "/v1/platform/cutover") {
                    return {
                        ok: true,
                        status: 200,
                        data: {
                            schema: "supacloud.platform-cutover-receipt.v1",
                            verifiedPlanSha256: fakeSha,
                        },
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    data: {
                        schema: "supacloud.platform-legacy-key-retirement-receipt.v1",
                        ready: true,
                        retiredCount: 1,
                    },
                };
            },
        } as unknown as HttpTransport;

        const { server, callTool } = createTestToolServer();
        registerAdvancedTools(server, mockHttp);

        const planRes = await callTool("platform", {
            action: "cutover_plan",
            target_version: "0.162.0",
            window_hours: 48,
        });
        expect(planRes.isError).toBeUndefined();
        expect(requests[0]).toEqual({
            method: "GET",
            path: "/v1/platform/cutover-plan?target_version=0.162.0&window_hours=48",
        });

        await expect(
            callTool("platform", {
                action: "cutover_apply",
                target_version: "0.162.0",
                expected_plan_sha256: "not-a-sha",
            }),
        ).rejects.toThrow(/64-character lowercase SHA-256/);

        const applyRes = await callTool("platform", {
            action: "cutover_apply",
            target_version: "0.162.0",
            expected_plan_sha256: fakeSha,
            window_hours: 48,
            auto_reactivate_compat: true,
            retire_legacy_keys: true,
        });
        expect(applyRes.isError).toBeUndefined();
        expect(requests[1]).toEqual({
            method: "POST",
            path: "/v1/platform/cutover",
            body: {
                targetVersion: "0.162.0",
                expectedPlanSha256: fakeSha,
                windowHours: 48,
                autoReactivateCompat: true,
                retireLegacyKeys: true,
            },
        });

        const retireRes = await callTool("platform", {
            action: "retire_legacy_keys",
            ref: "dglewlzugrtygzysqrce",
            window_hours: 24,
            dry_run: true,
        });
        expect(retireRes.isError).toBeUndefined();
        expect(requests[2]).toEqual({
            method: "POST",
            path: "/v1/platform/api-keys/retire-legacy",
            body: {
                projectRef: "dglewlzugrtygzysqrce",
                windowHours: 24,
                dryRun: true,
            },
        });
    });
});
