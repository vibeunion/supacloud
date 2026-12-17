import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpTransport } from "../transports/http";
import { readDeployConfig } from "./deploy-tools";
import {
    ensureApplicationRuntimeReady,
    planStoppedRuntimeRecovery,
} from "./project-deployment";

describe("multi-environment supacloud.json & stopped runtime recovery", () => {
    test("readDeployConfig resolves environment-specific frontend_id and application overrides without mutating disk", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-multienv-"));
        try {
            await writeFile(
                join(root, "supacloud.json"),
                JSON.stringify({
                    context: {
                        default_environment: "staging",
                        environments: {
                            staging: {
                                project_ref: "proj-staging",
                                frontend_id: "fe-staging-uuid",
                                frontend_name: "portal-staging",
                            },
                            production: {
                                project_ref: "proj-prod",
                                frontend_id: "fe-prod-uuid",
                                frontend_name: "portal-prod",
                                application_id: "portal-app",
                                environment_id: "production",
                            },
                        },
                    },
                    application: {
                        id: "portal",
                        environmentId: "staging",
                    },
                    frontend: {
                        root: ".",
                        outputDirectory: "dist",
                    },
                    targets: {
                        web: {
                            type: "frontend",
                            root: ".",
                            outputDirectory: "dist",
                        },
                    },
                }),
                "utf8",
            );

            const staging = await readDeployConfig(root, "staging");
            expect(staging.environmentFrontendId).toBe("fe-staging-uuid");
            expect(staging.frontend?.id).toBe("fe-staging-uuid");
            expect(staging.frontend?.name).toBe("portal-staging");
            expect(staging.application).toEqual({
                id: "portal",
                environmentId: "staging",
            });

            const production = await readDeployConfig(root, "production");
            expect(production.environmentFrontendId).toBe("fe-prod-uuid");
            expect(production.frontend?.id).toBe("fe-prod-uuid");
            expect(production.frontend?.name).toBe("portal-prod");
            expect(production.application).toEqual({
                id: "portal-app",
                environmentId: "production",
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("ensureApplicationRuntimeReady detects PROCESS_CHANGED(pid=0) and activates committed release/configuration", async () => {
        const calls: Array<{ method: string; path: string; body?: unknown }> = [];
        const releaseId = "a".repeat(64);
        const configurationId = "21234567-89ab-4def-8123-456789abcdef";
        const activationId = "31234567-89ab-4def-8123-456789abcdef";

        const runtimeSnapshot = {
            project_ref: "demo",
            application_id: "portal",
            environment_id: "production",
            configuration_id: configurationId,
            readiness: {
                release_id: releaseId,
                activation_id: activationId,
                ready: false,
                targets: [
                    { target: "api", ready: false, code: "PROCESS_CHANGED", pid: 0 },
                ],
            },
        };

        expect(planStoppedRuntimeRecovery(runtimeSnapshot)).toEqual({
            releaseId,
            configurationId,
            expectedActivationId: activationId,
            reasons: ["api:PROCESS_CHANGED(pid=0)"],
        });

        const mockHttp = {
            async get(path: string) {
                calls.push({ method: "GET", path });
                return { ok: true, status: 200, data: runtimeSnapshot };
            },
            async post(path: string, body: unknown) {
                calls.push({ method: "POST", path, body });
                return {
                    ok: true,
                    status: 200,
                    data: { ok: true, activation_id: "41234567-89ab-4def-8123-456789abcdef" },
                };
            },
        } as unknown as HttpTransport;

        const outcome = await ensureApplicationRuntimeReady(mockHttp, {
            projectRef: "demo",
            applicationId: "portal",
            environmentId: "production",
        });

        expect(outcome.recovered).toBe(true);
        expect(outcome.reasons).toEqual(["api:PROCESS_CHANGED(pid=0)"]);
        expect(typeof outcome.activationId).toBe("string");
        expect(calls).toEqual([
            {
                method: "GET",
                path: "/v1/projects/demo/applications/portal/environments/production/runtime",
            },
            {
                method: "POST",
                path: "/v1/projects/demo/applications/portal/environments/production/activations",
                body: {
                    activation_id: outcome.activationId,
                    release_id: releaseId,
                    configuration_id: configurationId,
                    expected_activation_id: activationId,
                },
            },
        ]);
    });
});
