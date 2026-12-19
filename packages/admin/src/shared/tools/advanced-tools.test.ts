import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseToolArguments } from "../schema";
import type { ToolSchema } from "../schema";
import { validateExecutionPolicyCoverage } from "../execution-policy";
import { registerAdvancedTools } from "./advanced-tools";

type ToolResponse = { content: Array<{ text: string }>; isError?: boolean };

function platformTool(http: Record<string, unknown>) {
    let schema: ToolSchema | undefined;
    let callback: ((args: Record<string, unknown>) => Promise<ToolResponse>) | undefined;
    registerAdvancedTools({
        tool(name, _description, toolSchema, toolCallback) {
            if (name !== "platform") return;
            schema = toolSchema;
            callback = toolCallback;
        },
    }, http as never);
    if (!schema || !callback) throw new Error("platform tool was not registered");
    return { schema, callback };
}

function edgeFunctionsTool(http: Record<string, unknown>) {
    let callback: ((args: Record<string, unknown>) => Promise<ToolResponse>) | undefined;
    registerAdvancedTools({
        tool(name, _description, _toolSchema, toolCallback) {
            if (name === "edge_functions") callback = toolCallback;
        },
    }, http as never);
    if (!callback) throw new Error("edge_functions tool was not registered");
    return callback;
}

describe("admin edge function runner", () => {
    test("checks source and bundled paths through the Node-compatible build runner", async () => {
        const callback = edgeFunctionsTool({});
        const fromCode = await callback({
            action: "check",
            ref: "demo",
            code: "export default { fetch: () => new Response('ok') };",
        });
        expect(fromCode.content[0]!.text).toContain("Syntax check passed");
        const invalid = await callback({ action: "check", ref: "demo", code: "export default {" });
        expect(invalid.content[0]!.text).toContain("Syntax check failed");

        const directory = mkdtempSync(join(tmpdir(), "supacloud-admin-edge-"));
        try {
            writeFileSync(join(directory, "index.ts"), "export default { fetch: () => new Response('ok') };");
            const fromPath = await callback({ action: "check", ref: "demo", path: directory });
            expect(fromPath.content[0]!.text).toContain("Syntax check passed");
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
});

describe("admin platform backup & Admin Key control-plane CLI", () => {
    test("passes complete execution policy coverage for registered platform tool schema", () => {
        const { schema } = platformTool({});
        expect(() => validateExecutionPolicyCoverage({ platform: { schema } })).not.toThrow();
    });

    test("dispatches Admin Key settings, logs, service_control, GC, upgrades, and Patroni HA maintenance", async () => {
        const calls: Array<{ method: string; path: string; body?: unknown }> = [];
        const { callback } = platformTool({
            get: async (path: string) => {
                calls.push({ method: "GET", path });
                return { ok: true, status: 200, data: { ok: true, path } };
            },
            put: async (path: string, body: unknown) => {
                calls.push({ method: "PUT", path, body });
                return { ok: true, status: 200, data: { success: true, updated: 1 } };
            },
            post: async (path: string, body?: unknown) => {
                calls.push({ method: "POST", path, body });
                return { ok: true, status: 200, data: { success: true, path } };
            },
        });

        expect((await callback({ action: "effective_settings" })).isError).not.toBe(true);
        expect((await callback({
            action: "set_settings",
            setting_key: "management_api_write_rate_limit_max",
            setting_value: "240",
        })).isError).not.toBe(true);
        expect((await callback({
            action: "logs",
            unit: "edge_runtime",
            limit: 50,
            log_source: "victorialogs",
        })).isError).not.toBe(true);
        expect((await callback({
            action: "service_control",
            service: "edge_runtime",
            service_action: "restart",
        })).isError).not.toBe(true);
        expect((await callback({ action: "gc_plan", keep_latest: 2 })).isError).not.toBe(true);
        expect((await callback({
            action: "gc_apply",
            plan_sha256: "a".repeat(64),
        })).isError).not.toBe(true);
        expect((await callback({
            action: "upgrade_trigger",
            version: "0.139.3",
            edge_runtime_version: "0.139.3",
        })).isError).not.toBe(true);
        expect((await callback({
            action: "upgrade_inspect",
            transaction_id: "11111111-2222-4333-8444-555555555555",
        })).isError).not.toBe(true);
        expect((await callback({
            action: "db_switchover",
            cluster: "pg-meta",
            candidate: "pg-node-2",
        })).isError).not.toBe(true);
        expect((await callback({
            action: "db_reload",
            node_ip: "10.0.0.12",
        })).isError).not.toBe(true);

        expect(calls).toEqual([
            { method: "GET", path: "/v1/platform/settings/runtime/effective" },
            {
                method: "PUT",
                path: "/v1/platform/settings",
                body: {
                    items: [{
                        key: "management_api_write_rate_limit_max",
                        value: "240",
                    }],
                },
            },
            {
                method: "GET",
                path: "/v1/system/logs?unit=edge_runtime&limit=50&source=victorialogs",
            },
            {
                method: "POST",
                path: "/v1/system/services/edge_runtime/restart",
                body: undefined,
            },
            { method: "GET", path: "/v1/system/gc?keep_latest=2" },
            {
                method: "POST",
                path: "/v1/system/gc",
                body: { expected_plan_sha256: "a".repeat(64) },
            },
            {
                method: "POST",
                path: "/v1/system/upgrades",
                body: { version: "0.139.3", edge_runtime_version: "0.139.3" },
            },
            {
                method: "GET",
                path: "/v1/system/upgrades/11111111-2222-4333-8444-555555555555",
            },
            {
                method: "POST",
                path: "/v1/maintenance/switchover",
                body: { cluster: "pg-meta", candidate: "pg-node-2" },
            },
            {
                method: "POST",
                path: "/v1/maintenance/reload",
                body: { ip: "10.0.0.12" },
            },
        ]);
    });

    test("platform doctor aggregates project health and backup readiness without exposing values", async () => {
        const { callback } = platformTool({
            get: async (path: string) => {
                if (path === "/v1/projects") return { ok: true, status: 200, data: [{ ref: "demo" }] };
                if (path.endsWith("/health")) return { ok: true, status: 200, data: { ok: true } };
                return { ok: true, status: 200, data: { backups: [{ secret: "hidden" }] } };
            },
        });
        const result = await callback({ action: "doctor" });
        expect(result.isError).not.toBe(true);
        expect(result.content[0].text).toContain("supacloud.platform-doctor.v1");
        expect(result.content[0].text).not.toContain("hidden");
    });

    test("requires an explicit full physical backup type", async () => {
        const { schema, callback } = platformTool({});

        expect(parseToolArguments(schema, {
            action: "create_backup",
            ref: "example_staging",
            backup_type: "full",
        }).backup_type).toBe("full");
        expect(() => parseToolArguments(schema, {
            action: "create_backup",
            ref: "example_staging",
            backup_type: "incr",
        })).toThrow("Invalid arguments");
        await expect(callback({ action: "create_backup", ref: "example_staging" }))
            .rejects.toThrow("'backup_type' required for 'create_backup'");
    });

    test("requires the complete verified logical restore identity", async () => {
        const { schema, callback } = platformTool({});
        const backupId = "logical-full_example_staging_0123456789abcdef0123456789abcdef";
        const sha256 = "a".repeat(64);
        const confirmation = `RESTORE_PROJECT:example_staging:${backupId}:${sha256}`;

        expect(parseToolArguments(schema, {
            action: "restore_logical_backup",
            ref: "example_staging",
            backup_id: backupId,
            expected_sha256: sha256,
            confirmation,
        })).toMatchObject({ backup_id: backupId, expected_sha256: sha256, confirmation });
        await expect(callback({ action: "create_logical_backup" }))
            .rejects.toThrow("'ref' required for 'create_logical_backup'");
        await expect(callback({ action: "restore_logical_backup", ref: "example_staging" }))
            .rejects.toThrow("'backup_id' required for 'restore_logical_backup'");
        await expect(callback({
            action: "restore_logical_backup", ref: "example_staging", backup_id: backupId,
        })).rejects.toThrow("'expected_sha256' required for 'restore_logical_backup'");
        await expect(callback({
            action: "restore_logical_backup", ref: "example_staging", backup_id: backupId,
            expected_sha256: sha256,
        })).rejects.toThrow("'confirmation' required for 'restore_logical_backup'");
    });

    test("dispatches verified logical list, create, and restore through bounded contracts", async () => {
        const backupId = "logical-full_example_staging_0123456789abcdef0123456789abcdef";
        const sha256 = "a".repeat(64);
        const confirmation = `RESTORE_PROJECT:example_staging:${backupId}:${sha256}`;
        const backup = {
            backup_id: backupId,
            project_ref: "example_staging",
            database: "supa_example_staging",
            kind: "logical-full",
            created_at: "2026-08-12T00:00:00.000Z",
            completed_at: "2026-08-12T00:00:01.000Z",
            bytes: 8192,
            sha256,
        };
        const calls: Array<{ method: string; path: string; body?: unknown }> = [];
        let inventoryRead = 0;
        const { callback } = platformTool({
            get: async (path: string) => {
                calls.push({ method: "GET", path });
                inventoryRead += 1;
                return {
                    ok: true,
                    status: 200,
                    data: { backups: inventoryRead === 2 ? [] : [backup] },
                };
            },
            post: async (path: string, body: unknown) => {
                calls.push({ method: "POST", path, body });
                return path.endsWith("/restore")
                    ? { ok: true, status: 200, data: { restored_backup: backup } }
                    : { ok: true, status: 200, data: { backup } };
            },
        });

        const listed = await callback({ action: "list_logical_backups", ref: "example_staging" });
        const created = await callback({ action: "create_logical_backup", ref: "example_staging" });
        const restored = await callback({
            action: "restore_logical_backup",
            ref: "example_staging",
            backup_id: backupId,
            expected_sha256: sha256,
            confirmation,
        });

        expect(listed.isError).not.toBe(true);
        expect(created.isError).not.toBe(true);
        expect(restored.isError).not.toBe(true);
        expect(calls).toEqual([
            { method: "GET", path: "/v1/projects/example_staging/database/backups/logical" },
            { method: "GET", path: "/v1/projects/example_staging/database/backups/logical" },
            { method: "POST", path: "/v1/projects/example_staging/database/backups/logical", body: {} },
            { method: "GET", path: "/v1/projects/example_staging/database/backups/logical" },
            { method: "GET", path: "/v1/projects/example_staging/database/backups/logical" },
            {
                method: "POST",
                path: "/v1/projects/example_staging/database/backups/logical/restore",
                body: { backup_id: backupId, expected_sha256: sha256, confirmation },
            },
        ]);
    });

    test("dispatches platform runtime_reconcile and marks circuit-broken or failed sweeps as errors", async () => {
        const calls: Array<{ path: string; body: unknown }> = [];
        let shouldAbort = false;
        const { callback } = platformTool({
            post: async (path: string, body: unknown) => {
                calls.push({ path, body });
                return {
                    ok: true,
                    status: 200,
                    data: {
                        schema: "supacloud.system.runtime-reconcile.v1",
                        dry_run: false,
                        aborted: shouldAbort,
                        abort_reason: shouldAbort ? "Canary failed" : null,
                        restarted: shouldAbort ? 0 : 2,
                        rolled_back: shouldAbort ? 1 : 0,
                        errors: shouldAbort ? 1 : 0,
                    },
                };
            },
        });

        const okResult = await callback({
            action: "runtime_reconcile",
            ref: "tenant-a",
            refs: ["tenant-a", "tenant-b"],
            components: ["postrust", "gotrue"],
            canary_count: 1,
            concurrency: 2,
            soak_ms: 500,
            max_failures: 1,
        });
        expect(okResult.isError).not.toBe(true);
        expect(calls[0]).toEqual({
            path: "/v1/system/runtimes/reconcile",
            body: {
                refs: ["tenant-a", "tenant-b"],
                components: ["postrust", "gotrue"],
                canary_count: 1,
                concurrency: 2,
                soak_ms: 500,
                max_failures: 1,
            },
        });

        shouldAbort = true;
        const abortedResult = await callback({
            action: "runtime_reconcile",
            force: true,
        });
        expect(abortedResult.isError).toBe(true);
        expect(calls[1]).toEqual({
            path: "/v1/system/runtimes/reconcile",
            body: { force: true },
        });
    });
});
