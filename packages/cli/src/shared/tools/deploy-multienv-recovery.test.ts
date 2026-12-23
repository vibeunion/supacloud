import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpTransport } from "../transports/http";
import { readDeployConfig } from "./deploy-tools";
import {
    assertRecoveredRuntimeReady,
    ensureApplicationRuntimeReady,
    isUnverifiedDeployPlanFailure,
    planStoppedRuntimeRecovery,
    runProjectDeployment,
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

    test("ensureApplicationRuntimeReady verifies post-activation readiness and detects per-target unready states", async () => {
        const releaseId = "b".repeat(64);
        const configurationId = "21234567-89ab-4def-8123-456789abcdef";
        const initialActivationId = "31234567-89ab-4def-8123-456789abcdef";
        let committedActivationId: string | null = null;
        let runtimeCalls = 0;

        // Top-level ready=true with one crashed target must still trigger recovery
        const degradedSnapshot = {
            project_ref: "demo",
            application_id: "portal",
            environment_id: "production",
            configuration_id: configurationId,
            readiness: {
                release_id: releaseId,
                activation_id: initialActivationId,
                ready: true,
                targets: [
                    { target: "api", ready: true, pid: 1024 },
                    { target: "worker", ready: false, code: "PROCESS_CHANGED", pid: 0 },
                ],
            },
        };
        expect(planStoppedRuntimeRecovery(degradedSnapshot)?.reasons).toEqual([
            "worker:PROCESS_CHANGED(pid=0)",
        ]);

        const mockHttp = {
            async get(path: string) {
                runtimeCalls += 1;
                if (runtimeCalls === 1) {
                    return { ok: true, status: 200, data: degradedSnapshot };
                }
                return {
                    ok: true,
                    status: 200,
                    data: {
                        ...degradedSnapshot,
                        readiness: {
                            release_id: releaseId,
                            activation_id: committedActivationId ?? initialActivationId,
                            ready: true,
                            targets: [
                                { target: "api", ready: true, pid: 2048 },
                                { target: "worker", ready: true, pid: 2049 },
                            ],
                        },
                    },
                };
            },
            async post(_path: string, body: unknown) {
                committedActivationId = (body as { activation_id: string }).activation_id;
                return {
                    ok: true,
                    status: 200,
                    data: { ok: true, activation_id: committedActivationId },
                };
            },
        } as unknown as HttpTransport;

        const outcome = await ensureApplicationRuntimeReady(mockHttp, {
            projectRef: "demo",
            applicationId: "portal",
            environmentId: "production",
            verifyPostActivation: true,
        });
        expect(outcome.recovered).toBe(true);
        expect(outcome.activationId).toBe(committedActivationId);
        expect(runtimeCalls).toBe(2);

        expect(() =>
            assertRecoveredRuntimeReady(degradedSnapshot, initialActivationId),
        ).toThrow("worker:PROCESS_CHANGED(pid=0)");
    });

    test("runProjectDeployment reactively recovers stopped runtime on APPLICATION_DEPLOY_PLAN_UNVERIFIED and retries once", async () => {
        const releaseId = "c".repeat(64);
        const candidateReleaseId = "d".repeat(64);
        const configurationId = "21234567-89ab-4def-8123-456789abcdef";
        const oldActivationId = "31234567-89ab-4def-8123-456789abcdef";
        const mutationId = "51234567-89ab-4def-8123-456789abcdef";
        let recoveredActivationId: string | null = null;
        let deployAttempts = 0;

        expect(
            isUnverifiedDeployPlanFailure(500, {
                error: { code: "APPLICATION_DEPLOY_PLAN_UNVERIFIED", message: "Active runtime unready" },
            }),
        ).toBe(true);

        const mockHttp = {
            async get(path: string) {
                if (path.endsWith("/runtime")) {
                    if (!recoveredActivationId) {
                        return {
                            ok: true,
                            status: 200,
                            data: {
                                project_ref: "demo",
                                application_id: "portal",
                                environment_id: "staging",
                                configuration_id: configurationId,
                                readiness: {
                                    release_id: releaseId,
                                    activation_id: oldActivationId,
                                    ready: false,
                                    targets: [{ target: "api", ready: false, code: "PROCESS_CHANGED", pid: 0 }],
                                },
                            },
                        };
                    }
                    return {
                        ok: true,
                        status: 200,
                        data: {
                            project_ref: "demo",
                            application_id: "portal",
                            environment_id: "staging",
                            configuration_id: configurationId,
                            readiness: {
                                release_id: releaseId,
                                activation_id: recoveredActivationId,
                                ready: true,
                                targets: [{ target: "api", ready: true, pid: 4321 }],
                            },
                        },
                    };
                }
                return { ok: false, status: 404, data: { code: "NOT_FOUND" } };
            },
            async post(path: string, body: unknown) {
                if (path.endsWith("/activations")) {
                    recoveredActivationId = (body as { activation_id: string }).activation_id;
                    return { ok: true, status: 200, data: { ok: true, activation_id: recoveredActivationId } };
                }
                deployAttempts += 1;
                if (deployAttempts === 1) {
                    return {
                        ok: false,
                        status: 500,
                        data: {
                            code: "APPLICATION_DEPLOY_PLAN_UNVERIFIED",
                            message: "Active runtime stopped across reboot",
                        },
                    };
                }
                const { mutationRequestFingerprint } = await import("../mutation-protocol");
                return {
                    ok: true,
                    status: 202,
                    data: {
                        schema: "supacloud.project-deployment-accepted.v1",
                        ok: true,
                        status: "accepted",
                        deployment_id: mutationId,
                        project_ref: "demo",
                        application_id: "portal",
                        environment_id: "staging",
                        release_id: candidateReleaseId,
                        request_sha256: mutationRequestFingerprint({
                            mutation_id: mutationId,
                            release_id: candidateReleaseId,
                            configuration_id: configurationId,
                        }),
                        replayed: false,
                    },
                };
            },
        } as unknown as HttpTransport;

        const res = await runProjectDeployment(mockHttp, {
            ref: "demo",
            id: "portal",
            environment_id: "staging",
            mutation_id: mutationId,
            release_id: candidateReleaseId,
            configuration_id: configurationId,
        });
        expect(res.isError).not.toBe(true);
        expect(deployAttempts).toBe(2);
        expect(typeof recoveredActivationId).toBe("string");
        const payload = JSON.parse(res.content[0]?.text ?? "{}") as { ok: boolean; status: string; deployment_id: string };
        expect(payload.ok).toBe(true);
        expect(payload.status).toBe("accepted");
        expect(payload.deployment_id).toBe(mutationId);
    });
});
