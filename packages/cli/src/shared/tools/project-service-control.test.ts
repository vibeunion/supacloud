import { describe, expect, test } from "bun:test";
import { parseToolArguments, schemaEnumValues } from "../schema";
import type { ToolSchema } from "../schema";
import {
    authorizeExecution,
    executionMode,
    validateExecutionPolicyCoverage,
} from "../execution-policy";
import {
    registerAdminProjectCliTools,
    registerUserProjectCliTools,
} from "./project-cli-tools";
import type { ResolvedContext } from "../context";

type ToolCallback = (
    args: Record<string, unknown>,
) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

interface RegisteredProjectTool {
    schema: ToolSchema;
    callback: ToolCallback;
}

const SYNTHETIC_REF = "abcdefghijklmnopqrst";
const RUNTIME_REVISION = `hmac-sha256:${"a".repeat(64)}`;

function captureUserProject(http: Record<string, unknown>, projectRef = SYNTHETIC_REF): RegisteredProjectTool {
    let captured: RegisteredProjectTool | undefined;
    registerUserProjectCliTools(
        {
            tool(name: string, _description: string, schema: ToolSchema, callback: ToolCallback) {
                if (name === "project") captured = { schema, callback };
            },
        },
        http as never,
        { projectRef },
    );
    if (!captured) throw new Error("user project tool was not registered");
    return captured;
}

function captureAdminProject(http: Record<string, unknown>): RegisteredProjectTool {
    let captured: RegisteredProjectTool | undefined;
    registerAdminProjectCliTools(
        {
            tool(name: string, _description: string, schema: ToolSchema, callback: ToolCallback) {
                if (name === "project") captured = { schema, callback };
            },
        },
        http as never,
    );
    if (!captured) throw new Error("admin project tool was not registered");
    return captured;
}

function prodContext(overrides: Partial<ResolvedContext> = {}): ResolvedContext {
    return {
        host: "",
        sshUser: "",
        sshPort: 22,
        sshKey: "",
        sshPass: "",
        apiUrl: "https://management.example.test",
        apiToken: "token",
        projectRef: SYNTHETIC_REF,
        readOnly: false,
        environment: "production",
        production: true,
        inferredSupabaseUrl: "",
        inferredServiceRoleKey: "",
        credentialScope: "project_application",
        source: "process_env",
        sourcePath: null,
        environmentVariables: {},
        applicationId: "",
        applicationEnvironmentId: "",
        applicationConfigurationPath: "",
        applicationConfigurationId: "",
        applicationManifestPath: "",
        insecureTls: false,
        ...overrides,
    };
}

describe("developer CLI project services, runtime_snapshot, and service_control", () => {
    test("exposes only project-owned services in user scope and full services in admin scope", () => {
        const userTool = captureUserProject({});
        const adminTool = captureAdminProject({});

        expect(() => validateExecutionPolicyCoverage({ project: { schema: userTool.schema } })).not.toThrow();
        expect(schemaEnumValues(userTool.schema.action)).toEqual(
            expect.arrayContaining(["services", "runtime_snapshot", "service_control"]),
        );
        expect(schemaEnumValues(userTool.schema.service)).toEqual([
            "postrust",
            "gotrue",
            "dataplane",
        ]);
        expect(schemaEnumValues(adminTool.schema.service)).toEqual([
            "postrust",
            "gotrue",
            "dataplane",
            "storage",
            "postgresql",
            "realtime",
            "gateway",
        ]);

        for (const sharedService of ["storage", "postgresql", "realtime", "gateway"]) {
            expect(() =>
                parseToolArguments(userTool.schema, {
                    action: "service_control",
                    service: sharedService,
                    service_action: "restart",
                }),
            ).toThrow("Invalid arguments");
        }
    });

    test("classifies status/services/runtime_snapshot as read and service mutations as write", () => {
        expect(executionMode("project", "services", {})).toBe("read");
        expect(executionMode("project", "runtime_snapshot", {})).toBe("read");
        expect(
            executionMode("project", "service_control", {
                service: "postrust",
                service_action: "status",
            }),
        ).toBe("read");
        expect(
            executionMode("project", "service_control", {
                service: "postrust",
                service_action: "restart",
            }),
        ).toBe("write");

        expect(() =>
            authorizeExecution(
                "project",
                {
                    action: "service_control",
                    service: "gotrue",
                    service_action: "status",
                },
                { context: prodContext({ readOnly: true }) },
            ),
        ).not.toThrow();

        expect(() =>
            authorizeExecution(
                "project",
                {
                    action: "service_control",
                    service: "postrust",
                    service_action: "restart",
                },
                { context: prodContext() },
            ),
        ).toThrow(`--confirm-production ${SYNTHETIC_REF}`);

        expect(() =>
            authorizeExecution(
                "project",
                {
                    action: "service_control",
                    service: "postrust",
                    service_action: "restart",
                },
                {
                    context: prodContext(),
                    confirmProduction: SYNTHETIC_REF,
                },
            ),
        ).not.toThrow();
    });

    test("validates 6-service Studio inventory including dataplane and strips extra fields", async () => {
        const inventory = [
            { id: "db", name: "db", status: "ACTIVE_HEALTHY", healthy: true, service_host_ids: [`${SYNTHETIC_REF}-db`] },
            { id: "rest", name: "rest", status: "ACTIVE_HEALTHY", healthy: true, service_host_ids: [`${SYNTHETIC_REF}-rest`] },
            { id: "auth", name: "auth", status: "INACTIVE", healthy: false, service_host_ids: ["owner-project-auth"] },
            { id: "realtime", name: "realtime", status: "ACTIVE_HEALTHY", healthy: true, service_host_ids: [`${SYNTHETIC_REF}-realtime`] },
            { id: "storage", name: "storage", status: "ACTIVE_HEALTHY", healthy: true, service_host_ids: [`${SYNTHETIC_REF}-storage`] },
            { id: "dataplane", name: "dataplane", status: "INACTIVE", healthy: false, service_host_ids: [`${SYNTHETIC_REF}-dataplane`] },
        ];
        const { callback } = captureUserProject({
            get: async (path: string) => {
                expect(path).toBe(`/v1/projects/${SYNTHETIC_REF}/services`);
                return {
                    ok: true,
                    status: 200,
                    data: inventory.map((entry) => ({ ...entry, secret: "must-not-leak" })),
                };
            },
        });

        const res = await callback({ action: "services" });
        expect(res.isError).not.toBe(true);
        expect(res.content[0]?.text).not.toContain("must-not-leak");
        expect(JSON.parse(res.content[0]!.text)).toEqual({
            project_ref: SYNTHETIC_REF,
            services: inventory,
        });
    });

    test("validates runtime_snapshot and fails closed on responseReadError", async () => {
        const snapshot = {
            schema: "supacloud.runtime-snapshot.v1",
            project_ref: SYNTHETIC_REF,
            captured_at: "2026-12-17T00:00:00.000Z",
            secrets: {
                desired_revision: RUNTIME_REVISION,
                loaded_revision: RUNTIME_REVISION,
                load_state: "current",
                load_source: "management_api",
                matches_desired: true,
                loaded_at: "2026-12-17T00:00:00.000Z",
            },
            postrust: {
                desired_revision: RUNTIME_REVISION,
                loaded_revision: RUNTIME_REVISION,
                attestation_state: "loaded",
                matches_desired: true,
                desired: "running",
                actual: "running",
                health: "healthy",
                port: 3101,
                unit: `supacloud-postrust@${SYNTHETIC_REF}`,
                loaded_at: "2026-12-17T00:00:00.000Z",
            },
        };
        let failRead = false;
        const { callback } = captureUserProject({
            get: async (path: string, options?: { maxJsonBytes?: number }) => {
                expect(path).toBe(`/v1/projects/${SYNTHETIC_REF}/runtime-snapshot`);
                expect(options?.maxJsonBytes).toBe(64 * 1024);
                if (failRead) {
                    return { ok: false, status: 200, data: null, responseReadError: true };
                }
                return { ok: true, status: 200, data: snapshot };
            },
        });

        const okRes = await callback({ action: "runtime_snapshot" });
        expect(okRes.isError).not.toBe(true);
        expect(JSON.parse(okRes.content[0]!.text)).toEqual(snapshot);

        failRead = true;
        const errRes = await callback({ action: "runtime_snapshot" });
        expect(errRes.isError).toBe(true);
        expect(errRes.content[0]?.text).toBe("❌ Project runtime snapshot response is invalid");
    });

    test("dispatches postrust, gotrue, and dataplane service_control and preserves SupAuth 409 owner boundary", async () => {
        const calls: string[] = [];
        const { callback } = captureUserProject({
            post: async (path: string) => {
                calls.push(path);
                if (path.endsWith("/gotrue/restart")) {
                    return {
                        ok: false,
                        status: 409,
                        data: {
                            code: "AUTH_RUNTIME_MANAGED_BY_OWNER",
                            authority_project_ref: "owner-project",
                            message: "do-not-reflect-free-text",
                        },
                    };
                }
                if (path.endsWith("/gotrue/status")) {
                    return {
                        ok: true,
                        status: 200,
                        data: {
                            service: "gotrue",
                            action: "status",
                            success: true,
                            message: "GoTrue status succeeded",
                            runtime: {
                                component: "gotrue",
                                desired: "stopped",
                                actual: "running",
                                health: "healthy",
                                port: 9999,
                                unit: "supacloud-gotrue@owner-project",
                                runtime_mode: "shared",
                                managed_by_ref: "owner-project",
                                last_error: "secret-error-text",
                            },
                        },
                    };
                }
                const parts = path.split("/");
                const svc = parts[5]!;
                const act = parts[6]!;
                return {
                    ok: true,
                    status: 200,
                    data: {
                        service: svc,
                        action: act,
                        success: true,
                        message: "ok",
                    },
                };
            },
        });

        await expect(
            callback({
                action: "service_control",
                service: "gotrue",
                service_action: "pause",
            }),
        ).rejects.toThrow("'pause' is not supported for service 'gotrue'");

        const postrustRes = await callback({
            action: "service_control",
            service: "postrust",
            service_action: "restart",
        });
        expect(postrustRes.isError).not.toBe(true);
        expect(JSON.parse(postrustRes.content[0]!.text)).toEqual({
            project_ref: SYNTHETIC_REF,
            service: "postrust",
            action: "restart",
            success: true,
        });

        const dpRes = await callback({
            action: "service_control",
            service: "dataplane",
            service_action: "restart",
        });
        expect(dpRes.isError).not.toBe(true);

        const gotrueStatus = await callback({
            action: "service_control",
            service: "gotrue",
            service_action: "status",
        });
        expect(gotrueStatus.isError).not.toBe(true);
        expect(gotrueStatus.content[0]?.text).not.toContain("secret-error-text");
        expect(JSON.parse(gotrueStatus.content[0]!.text)).toEqual({
            project_ref: SYNTHETIC_REF,
            service: "gotrue",
            action: "status",
            success: true,
            runtime: {
                component: "gotrue",
                desired: "stopped",
                actual: "running",
                health: "healthy",
                port: 9999,
                unit: "supacloud-gotrue@owner-project",
                runtime_mode: "shared",
                managed_by_ref: "owner-project",
            },
        });

        const gotrueOwnerConflict = await callback({
            action: "service_control",
            service: "gotrue",
            service_action: "restart",
        });
        expect(gotrueOwnerConflict.isError).toBe(true);
        expect(gotrueOwnerConflict.content[0]?.text).toBe(
            '❌ {"status":409,"code":"AUTH_RUNTIME_MANAGED_BY_OWNER","authority_project_ref":"owner-project"}',
        );
        expect(calls).toEqual([
            `/v1/projects/${SYNTHETIC_REF}/services/postrust/restart`,
            `/v1/projects/${SYNTHETIC_REF}/services/dataplane/restart`,
            `/v1/projects/${SYNTHETIC_REF}/services/gotrue/status`,
            `/v1/projects/${SYNTHETIC_REF}/services/gotrue/restart`,
        ]);
    });
});
