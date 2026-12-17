import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFrontendTarZstd } from "@supacloud/delivery/frontend-archive";
import { HttpTransport } from "../transports/http";
import type { ToolInvocation } from "../tool-server";
import { registerFrontendTools } from "./frontend-tools";
import {
    activateFrontendRelease,
    getActiveFrontendRelease,
    getFrontendRelease,
    listFrontendReleases,
    pruneFrontendReleases,
    readFrontendReleaseAuthority,
    rollbackFrontendRelease,
    verifyFrontendRelease,
    uploadFrontendRelease,
} from "./frontend-release-control";

const PROJECT_REF = "abcdefghijklmnopqrst";
const DEPLOYMENT_ID = "example-web";
const RELEASE_ID = "a".repeat(64);
const TREE_SHA = "b".repeat(64);
const MUTATION_ID = "00000000-0000-4000-8000-000000000001";
const roots = new Set<string>();
const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];
const ROLLBACK_ID = "00000000-0000-4000-8000-000000000003";
const TARGET_RELEASE_ID = "c".repeat(64);
const boundRollbackArgs = {
    releaseId: TARGET_RELEASE_ID, expectedActiveReleaseId: RELEASE_ID,
    expectedActivationId: MUTATION_ID, mutationId: ROLLBACK_ID,
};

function release(releaseId = RELEASE_ID, treeSha = TREE_SHA) {
    return {
        schema: "supacloud.frontend-release.v2",
        project_ref: PROJECT_REF,
        deployment_id: DEPLOYMENT_ID,
        release_id: releaseId,
        sha256: releaseId,
        tree_sha256: treeSha,
        size_bytes: 3,
        file_count: 1,
        created_at: "2026-08-12T00:00:00.000Z",
        archive_format: "tar.zst" as const, kind: "prebuilt_static",
    };
}

function parsed(response: { content: Array<{ text: string }> }): Record<string, unknown> {
    return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

function boundRollbackFixture() {
    const base = `/v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}`;
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const state = {
        activeReleaseId: RELEASE_ID, activeActivationId: MUTATION_ID,
        activeStatus: 200, postStatus: 200, commit: true, journalVisible: true,
        fingerprint: createHash("sha256").update(JSON.stringify({
            activation_id: ROLLBACK_ID, deployment_id: DEPLOYMENT_ID,
            expected_activation_id: MUTATION_ID, expected_active_release_id: RELEASE_ID,
            project_ref: PROJECT_REF, release_id: TARGET_RELEASE_ID,
        })).digest("hex"),
        artifactProject: PROJECT_REF,
    };
    const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(request) {
            const path = new URL(request.url).pathname;
            const body: unknown = request.method === "POST" ? await request.json() : undefined;
            calls.push({ method: request.method, path, ...(body === undefined ? {} : { body }) });
            if (request.method === "GET" && path === `${base}/active-release`) {
                return Response.json(state.activeStatus === 200 ? {
                    project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                    active_release_id: state.activeReleaseId, active_activation_id: state.activeActivationId,
                    releases: [release(state.activeReleaseId)], next_cursor: null,
                } : { token: "must-not-escape" }, { status: state.activeStatus });
            }
            if (request.method === "GET" && path === `${base}/releases/${TARGET_RELEASE_ID}`) {
                return Response.json({
                    project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                    release: { ...release(TARGET_RELEASE_ID), project_ref: state.artifactProject },
                });
            }
            if (request.method === "GET" && path === `/v1/projects/${PROJECT_REF}/mutations/${ROLLBACK_ID}`) {
                if (!state.journalVisible) return Response.json({}, { status: 404 });
                return Response.json({
                    project_ref: PROJECT_REF,
                    mutation: {
                        project_ref: PROJECT_REF, mutation_id: ROLLBACK_ID,
                        operation: "frontend.release.activate", resource_key: "v1/frontend_release/ZXhhbXBsZS13ZWI",
                        request_fingerprint: state.fingerprint,
                        principal: { type: "project", id: `project:${PROJECT_REF}` },
                        status: "succeeded", checkpoint: {}, receipt: {},
                        response_status: 200, failure_code: null,
                        lease: { owner: null, expires_at: null, fencing_epoch: 1 },
                        completed_at: "2026-08-12T00:00:00.000Z",
                        created_at: "2026-08-12T00:00:00.000Z",
                        updated_at: "2026-08-12T00:00:00.000Z",
                    },
                });
            }
            if (request.method === "POST" && path === `${base}/releases/${TARGET_RELEASE_ID}/activate`) {
                if (state.commit) {
                    state.activeReleaseId = TARGET_RELEASE_ID;
                    state.activeActivationId = ROLLBACK_ID;
                }
                return Response.json(state.postStatus === 200 ? {
                    project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                    active_release_id: TARGET_RELEASE_ID, activation_id: ROLLBACK_ID,
                    release: release(TARGET_RELEASE_ID),
                    mutation: { mutation_id: ROLLBACK_ID, status: "succeeded", replayed: false },
                } : { token: "must-not-escape" }, { status: state.postStatus });
            }
            return Response.json({}, { status: 404 });
        },
    });
    servers.push(server);
    const http = new HttpTransport({ baseUrl: server.url.toString(), token: "local-rollback-fixture" });
    const invoke = (args: Partial<typeof boundRollbackArgs>) => rollbackFrontendRelease(
        http, PROJECT_REF, DEPLOYMENT_ID, args.releaseId, {
            expectedActiveReleaseId: args.expectedActiveReleaseId,
            expectedActivationId: args.expectedActivationId,
            mutationId: args.mutationId,
        },
    );
    return { state, calls, invoke, http };
}

function verifyFixture(liveResponse: () => Response) {
    const base = `/v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}`;
    const calls: string[] = [];
    const state = { activeReleaseId: RELEASE_ID, activeActivationId: MUTATION_ID, activeStatus: 200 };
    const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(request) {
            const url = new URL(request.url);
            calls.push(`${request.method} ${url.pathname}`);
            if (request.method === "GET" && url.pathname === `${base}/active-release`) {
                return Response.json(state.activeStatus === 200 ? {
                    project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                    active_release_id: state.activeReleaseId, active_activation_id: state.activeActivationId,
                    releases: [release(state.activeReleaseId)], next_cursor: null,
                } : { token: "must-not-escape" }, { status: state.activeStatus });
            }
            if (request.method === "GET" && url.pathname === base) {
                return Response.json({
                    id: DEPLOYMENT_ID, name: "Example Web",
                    deployment_url: `${url.origin}/site/`,
                });
            }
            if (request.method === "GET" && url.pathname === "/site/") return liveResponse();
            return Response.json({}, { status: 404 });
        },
    });
    servers.push(server);
    const http = new HttpTransport({ baseUrl: server.url.toString(), token: "local-verify-fixture" });
    return { calls, http, state };
}

afterEach(async () => {
    for (const server of servers.splice(0)) server.stop(true);
    await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })));
    roots.clear();
});

describe("immutable frontend release control", () => {
    test("reads only the active release authority without scanning release history", async () => {
        const calls: string[] = [];
        const response = await getActiveFrontendRelease({
            get: async (path: string) => {
                calls.push(path);
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        active_release_id: RELEASE_ID,
                        active_activation_id: MUTATION_ID,
                        releases: [release()],
                        next_cursor: null,
                    },
                };
            },
        } as never, PROJECT_REF, DEPLOYMENT_ID);

        expect(response.isError).not.toBe(true);
        expect(calls).toEqual([
            `/v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}/active-release`,
        ]);
        expect(parsed(response)).toMatchObject({
            active_release_id: RELEASE_ID,
            active_activation_id: MUTATION_ID,
        });
    });

    test("requires an upgrade without a history fallback for an unsupported active endpoint", async () => {
        const calls: string[] = [];
        const response = await readFrontendReleaseAuthority({
            get: async (path: string) => {
                calls.push(path);
                if (path.endsWith("/active-release")) return { ok: false, status: 404, data: null };
                if (path.endsWith(`/${RELEASE_ID}`)) {
                    return {
                        ok: true, status: 200,
                        data: {
                            project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                            release: release(),
                        },
                    };
                }
                return {
                    ok: true, status: 200,
                    data: {
                        project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                        active_release_id: RELEASE_ID, active_activation_id: MUTATION_ID,
                        releases: [release("c".repeat(64))], next_cursor: "c".repeat(64),
                    },
                };
            },
        } as never, PROJECT_REF, DEPLOYMENT_ID);
        expect(response.isError).toBe(true);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toEndWith("/active-release");
        expect(parsed(response)).toMatchObject({ error: { code: "DEPLOYMENT_UPGRADE_REQUIRED" } });
    });

    test.each([401, 403, 500])("never downgrades a failed active snapshot HTTP %s", async (status) => {
        let reads = 0;
        const response = await readFrontendReleaseAuthority({
            get: async () => {
                reads += 1;
                return { ok: false, status, data: { token: "must-not-escape" } };
            },
        } as never, PROJECT_REF, DEPLOYMENT_ID);
        expect(response.isError).toBe(true);
        expect(reads).toBe(1);
        expect(response.content[0].text).not.toContain("must-not-escape");
    });

    test("rejects malformed or foreign native snapshots without downgrading to history", async () => {
        const valid = {
            project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
            active_release_id: RELEASE_ID, active_activation_id: MUTATION_ID,
            releases: [release()], next_cursor: null,
        };
        for (const data of [
            { ...valid, project_ref: "other-project" },
            { ...valid, releases: [] },
            { ...valid, releases: [release("c".repeat(64))] },
            { ...valid, next_cursor: RELEASE_ID },
            { ...valid, token: "must-not-escape" },
            { ...valid, active_release_id: null, active_activation_id: null },
        ]) {
            let reads = 0;
            const response = await readFrontendReleaseAuthority({
                get: async () => {
                    reads++;
                    return { ok: true, status: 200, data };
                },
            } as never, PROJECT_REF, DEPLOYMENT_ID);
            expect(response.isError).toBe(true);
            expect(reads).toBe(1);
            expect(response.content[0].text).not.toContain("must-not-escape");
        }
    });

    test.each([true, false])("rolls back with one high-level command (explicit target: %s)", async (explicit) => {
        const calls: Array<{ path: string; body?: unknown }> = [];
        const targetReleaseId = "c".repeat(64);
        let activeReleaseId = RELEASE_ID;
        let activationId = MUTATION_ID;
        const response = await rollbackFrontendRelease({
            get: async (path: string) => {
                calls.push({ path });
                if (path.endsWith("/rollback-release")) {
                    return {
                        ok: true, status: 200,
                        data: {
                            schema: "supacloud.frontend-rollback-snapshot.v1",
                            project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                            active_release_id: RELEASE_ID, active_activation_id: MUTATION_ID,
                            previous_release: release(targetReleaseId),
                            previous_activation_id: "00000000-0000-4000-8000-000000000002",
                        },
                    };
                }
                if (path.endsWith("/active-release")) {
                    return {
                        ok: true, status: 200,
                        data: {
                            project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                            active_release_id: activeReleaseId, active_activation_id: activationId,
                            releases: [release(activeReleaseId)], next_cursor: null,
                        },
                    };
                }
                if (path.endsWith(`/${targetReleaseId}`)) {
                    return {
                        ok: true, status: 200,
                        data: {
                            project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                            release: release(targetReleaseId),
                        },
                    };
                }
                throw new Error(`unexpected GET ${path}`);
            },
            post: async (path: string, body: unknown) => {
                calls.push({ path, body });
                const input = body as Record<string, string>;
                activationId = input.mutation_id!;
                activeReleaseId = targetReleaseId;
                return {
                    ok: true, status: 200,
                    data: {
                        project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                        active_release_id: targetReleaseId, activation_id: activationId,
                        release: release(targetReleaseId),
                        mutation: {
                            mutation_id: activationId,
                            status: "succeeded", replayed: false,
                        },
                    },
                };
            },
        } as never, PROJECT_REF, DEPLOYMENT_ID, explicit ? targetReleaseId : undefined);

        expect(response.isError).not.toBe(true);
        expect(parsed(response)).toMatchObject({
            rollback: true,
            previous_release_id: RELEASE_ID,
            previous_activation_id: MUTATION_ID,
            active_release_id: targetReleaseId,
        });
        expect(calls.find(({ body }) => body !== undefined)?.body).toMatchObject({
            expected_active_release_id: RELEASE_ID,
            expected_activation_id: MUTATION_ID,
        });
        expect(activationId).toMatch(/^[0-9a-f-]{36}$/);
        expect(calls.map(({ path }) => path)).toEqual([
            `/v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}/${explicit ? "active-release" : "rollback-release"}`,
            ...(explicit ? [`/v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}/releases/${targetReleaseId}`] : []),
            `/v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}/releases/${targetReleaseId}/activate`,
            `/v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}/active-release`,
            `/v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}/releases/${targetReleaseId}`,
        ]);
    });

    test.each([401, 403, 404, 409, 500])("default rollback never guesses from history after HTTP %s", async (status) => {
        const calls: string[] = [];
        const response = await rollbackFrontendRelease({
            get: async (path: string) => {
                calls.push(path);
                return { ok: false, status, data: { token: "must-not-escape" } };
            },
            post: async () => { throw new Error("Unexpected mutation"); },
        } as never, PROJECT_REF, DEPLOYMENT_ID);
        expect(response.isError).toBe(true);
        expect(parsed(response)).toMatchObject({
            error: { code: status === 404 ? "PREVIOUS_RELEASE_UNSUPPORTED" : "HTTP_ERROR" },
        });
        expect(calls).toEqual([`/v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}/rollback-release`]);
        expect(response.content[0].text).not.toContain("must-not-escape");
    });

    test.each([
        { activeReleaseId: "d".repeat(64) },
        { activeActivationId: "00000000-0000-4000-8000-000000000004" },
        { activeReleaseId: TARGET_RELEASE_ID },
    ])("bound rollback refuses changed authority without POST: %j", async change => {
        const fixture = boundRollbackFixture();
        Object.assign(fixture.state, change);
        const response = await fixture.invoke(boundRollbackArgs);
        expect(response.isError).toBe(true);
        expect(parsed(response)).toMatchObject({
            operation: "frontend.rollback", mutation_id: ROLLBACK_ID,
            expected_active_release_id: RELEASE_ID, expected_activation_id: MUTATION_ID,
            error: { code: "STALE_AUTHORITY", http_status: 409 },
        });
        expect(fixture.calls.map(call => call.method)).toEqual(["GET"]);
    });

    test.each([200, 503])("bound rollback verifies commit with response HTTP %s and replays read-only", async status => {
        const fixture = boundRollbackFixture();
        fixture.state.postStatus = status;
        const response = await fixture.invoke(boundRollbackArgs);
        expect(response.isError).not.toBe(true);
        expect(parsed(response)).toMatchObject({
            operation: "frontend.rollback", rollback: true, mutation_id: ROLLBACK_ID,
            active_release_id: TARGET_RELEASE_ID, activation_id: ROLLBACK_ID,
            previous_release_id: RELEASE_ID, previous_activation_id: MUTATION_ID,
        });
        const replay = await fixture.invoke(boundRollbackArgs);
        expect(replay.isError).not.toBe(true);
        expect(parsed(replay)).toEqual(parsed(response));
        expect(fixture.calls.filter(call => call.method === "POST").map(call => call.body)).toEqual([{
            expected_active_release_id: RELEASE_ID, expected_activation_id: MUTATION_ID,
            mutation_id: ROLLBACK_ID,
        }]);
        expect(fixture.calls.some(call => call.path.endsWith(`/mutations/${ROLLBACK_ID}`))).toBe(true);
        expect(response.content[0].text + replay.content[0].text).not.toContain("must-not-escape");
    });

    test.each(["missing-journal", "wrong-fingerprint", "foreign-artifact"] as const)(
        "bound replay cannot succeed with %s",
        async fault => {
            const fixture = boundRollbackFixture();
            fixture.state.activeReleaseId = TARGET_RELEASE_ID;
            fixture.state.activeActivationId = ROLLBACK_ID;
            if (fault === "missing-journal") fixture.state.journalVisible = false;
            if (fault === "wrong-fingerprint") fixture.state.fingerprint = "d".repeat(64);
            if (fault === "foreign-artifact") fixture.state.artifactProject = "other";
            const response = await fixture.invoke(boundRollbackArgs);
            expect(response.isError).toBe(true);
            expect(parsed(response)).toMatchObject({
                mutation_id: ROLLBACK_ID, error: { code: "OUTCOME_UNKNOWN" },
            });
            expect(fixture.calls.every(call => call.method === "GET")).toBe(true);
        },
    );

    test.each([409, 503])("bound rollback never refreshes CAS or auto-retries HTTP %s", async status => {
        const fixture = boundRollbackFixture();
        fixture.state.postStatus = status;
        fixture.state.commit = false;
        fixture.state.journalVisible = false;
        const response = await fixture.invoke(boundRollbackArgs);
        expect(response.isError).toBe(true);
        expect(parsed(response)).toMatchObject({
            mutation_id: ROLLBACK_ID, target_release_id: TARGET_RELEASE_ID,
            expected_active_release_id: RELEASE_ID, expected_activation_id: MUTATION_ID,
            error: { code: status === 409 ? "HTTP_ERROR" : "OUTCOME_UNKNOWN" },
        });
        expect(fixture.calls.filter(call => call.method === "POST")).toHaveLength(1);
        expect(response.content[0].text).not.toContain("must-not-escape");
    });

    test.each([
        "releaseId", "expectedActiveReleaseId", "expectedActivationId", "mutationId",
    ] as const)("bound rollback rejects missing %s before HTTP", async field => {
        const fixture = boundRollbackFixture();
        await expect(fixture.invoke({ ...boundRollbackArgs, [field]: undefined })).rejects.toThrow("required together");
        expect(fixture.calls).toEqual([]);
    });

    test.each([
        { releaseId: "latest" }, { expectedActiveReleaseId: "absent" },
        { expectedActivationId: "absent" }, { mutationId: "invalid" },
        { releaseId: RELEASE_ID }, { mutationId: MUTATION_ID },
    ])("bound rollback rejects invalid binding %j before HTTP", async override => {
        const fixture = boundRollbackFixture();
        await expect(fixture.invoke({ ...boundRollbackArgs, ...override })).rejects.toThrow();
        expect(fixture.calls).toEqual([]);
    });

    test("bound rollback preserves identity on a denied authority read", async () => {
        const fixture = boundRollbackFixture();
        fixture.state.activeStatus = 403;
        const response = await fixture.invoke(boundRollbackArgs);
        expect(response.isError).toBe(true);
        expect(parsed(response)).toMatchObject({
            operation: "frontend.rollback", mutation_id: ROLLBACK_ID,
            error: { code: "HTTP_ERROR", http_status: 403 },
        });
        expect(fixture.calls.map(call => call.method)).toEqual(["GET"]);
        expect(response.content[0].text).not.toContain("must-not-escape");
    });

    test.each(["rollback", "get"])("frontend tool rejects internal binding fields for %s before HTTP", async action => {
        const fixture = boundRollbackFixture();
        let invoke: ToolInvocation | undefined;
        registerFrontendTools({
            tool(name, _description, _schema, handler) {
                if (name === "frontend") invoke = handler;
            },
        }, fixture.http);
        if (!invoke) throw new Error("Frontend tool not registered");
        await expect(invoke({
            action, ref: PROJECT_REF, id: DEPLOYMENT_ID, release_id: TARGET_RELEASE_ID,
            expected_active_release_id: RELEASE_ID, expected_activation_id: MUTATION_ID,
            mutation_id: ROLLBACK_ID,
        })).rejects.toThrow("Invalid arguments");
        expect(fixture.calls).toEqual([]);
    });

    test("default rollback requires a strict scoped previous-release snapshot before any mutation", async () => {
        const valid = {
            schema: "supacloud.frontend-rollback-snapshot.v1",
            project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
            active_release_id: RELEASE_ID, active_activation_id: MUTATION_ID,
            previous_release: release("c".repeat(64)),
            previous_activation_id: "00000000-0000-4000-8000-000000000002",
        };
        for (const data of [
            { ...valid, project_ref: "other" },
            { ...valid, schema: "unknown" },
            { ...valid, previous_release: { ...valid.previous_release, deployment_id: "other" } },
            { ...valid, previous_release: null },
            { ...valid, active_release_id: null, active_activation_id: null },
            { ...valid, previous_activation_id: null },
            { ...valid, token: "must-not-escape" },
        ]) {
            let reads = 0;
            const response = await rollbackFrontendRelease({
                get: async () => { reads++; return { ok: true, status: 200, data }; },
                post: async () => { throw new Error("Unexpected mutation"); },
            } as never, PROJECT_REF, DEPLOYMENT_ID);
            expect(response.isError).toBe(true);
            expect(parsed(response)).toMatchObject({ error: { code: "INVALID_RESPONSE" } });
            expect(reads).toBe(1);
            expect(response.content[0].text).not.toContain("must-not-escape");
        }
    });

    test("default rollback without a previous immutable release does not activate", async () => {
        const response = await rollbackFrontendRelease({
            get: async () => ({
                ok: true, status: 200,
                data: {
                    schema: "supacloud.frontend-rollback-snapshot.v1",
                    project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                    active_release_id: RELEASE_ID, active_activation_id: MUTATION_ID,
                    previous_release: null, previous_activation_id: null,
                },
            }),
            post: async () => { throw new Error("Unexpected mutation"); },
        } as never, PROJECT_REF, DEPLOYMENT_ID);
        expect(response.isError).toBe(true);
        expect(parsed(response)).toMatchObject({ error: { code: "NO_PREVIOUS_RELEASE" } });
    });

    test.each([
        { status: 409, explicit: true }, { status: 500, explicit: true },
        { status: 409, explicit: false }, { status: 500, explicit: false },
    ])("rollback never retries a conflicting or uncertain mutation: %j", async ({ status, explicit }) => {
        const targetReleaseId = "c".repeat(64);
        let writes = 0;
        let mutationId = "";
        const reads: string[] = [];
        const response = await rollbackFrontendRelease({
            get: async (path: string) => {
                reads.push(path);
                if (path.includes("/mutations/")) return { ok: false, status: 404, data: null };
                if (path.endsWith("/rollback-release")) {
                    return {
                        ok: true, status: 200,
                        data: {
                            schema: "supacloud.frontend-rollback-snapshot.v1",
                            project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                            active_release_id: RELEASE_ID, active_activation_id: MUTATION_ID,
                            previous_release: release(targetReleaseId),
                            previous_activation_id: "00000000-0000-4000-8000-000000000002",
                        },
                    };
                }
                return {
                    ok: true, status: 200,
                    data: path.endsWith("/active-release") ? {
                        project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                        active_release_id: RELEASE_ID, active_activation_id: MUTATION_ID,
                        releases: [release()], next_cursor: null,
                    } : {
                        project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                        release: release(targetReleaseId),
                    },
                };
            },
            post: async (_path: string, body: { mutation_id: string }) => {
                writes++;
                mutationId = body.mutation_id;
                return { ok: false, status, data: { token: "must-not-escape" } };
            },
        } as never, PROJECT_REF, DEPLOYMENT_ID, explicit ? targetReleaseId : undefined);
        expect(response.isError).toBe(true);
        expect(writes).toBe(1);
        expect(parsed(response)).toMatchObject({
            operation: "frontend.rollback",
            mutation_id: mutationId,
            target_release_id: targetReleaseId,
            expected_active_release_id: RELEASE_ID,
            expected_activation_id: MUTATION_ID,
            error: { code: status === 409 ? "HTTP_ERROR" : "OUTCOME_UNKNOWN" },
        });
        expect(reads.filter((path) => path.includes("/mutations/"))).toHaveLength(status === 409 ? 0 : 1);
        expect(response.content[0].text).not.toContain("must-not-escape");
    });

    test.each([null, RELEASE_ID])("rollback does not mutate an absent or already selected release: %s", async (activeId) => {
        const calls: string[] = [];
        const response = await rollbackFrontendRelease({
            get: async (path: string) => {
                calls.push(path);
                return {
                    ok: true, status: 200,
                    data: {
                        project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID,
                        active_release_id: activeId,
                        active_activation_id: activeId ? MUTATION_ID : null,
                        releases: activeId ? [release()] : [], next_cursor: null,
                    },
                };
            },
            post: async () => { throw new Error("unexpected mutation"); },
        } as never, PROJECT_REF, DEPLOYMENT_ID, RELEASE_ID);
        expect(calls).toHaveLength(1);
        if (activeId) {
            expect(parsed(response)).toMatchObject({ unchanged: true, active_release_id: RELEASE_ID });
        } else {
            expect(response.isError).toBe(true);
            expect(parsed(response)).toMatchObject({ error: { code: "NO_ACTIVE_RELEASE" } });
        }
    });

    test("lists and gets only strict secret-free release projections", async () => {
        const inventory = {
            project_ref: PROJECT_REF,
            deployment_id: DEPLOYMENT_ID,
            active_release_id: null,
            active_activation_id: null,
            releases: [{ ...release(), token: "must-not-escape" }],
            next_cursor: null,
        };
        const http = {
            get: async (path: string) => path.includes(`/${RELEASE_ID}`)
                ? {
                    ok: true, status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        release: release(),
                    },
                }
                : { ok: true, status: 200, data: inventory },
        };
        const malformedList = await listFrontendReleases(http as never, PROJECT_REF, DEPLOYMENT_ID);
        expect(malformedList.isError).toBe(true);
        expect(malformedList.content[0].text).not.toContain("must-not-escape");

        inventory.releases = [release() as never];
        const listed = await listFrontendReleases(http as never, PROJECT_REF, DEPLOYMENT_ID, undefined, 25);
        const read = await getFrontendRelease(http as never, PROJECT_REF, DEPLOYMENT_ID, RELEASE_ID);
        expect(parsed(listed).releases).toEqual([expect.objectContaining({ release_id: RELEASE_ID })]);
        expect((parsed(read).release as Record<string, unknown>).tree_sha256).toBe(TREE_SHA);
    });

    test("prunes releases only with explicit retention and dry-run/apply receipts", async () => {
        const calls: Array<{ path: string; body: unknown; options: unknown }> = [];
        const receipt = (dryRun: boolean) => ({
            schema: "supacloud.frontend-release-prune.v1",
            project_ref: PROJECT_REF,
            deployment_id: DEPLOYMENT_ID,
            dry_run: dryRun,
            keep: 5,
            active_release_id: RELEASE_ID,
            protected_release_ids: [RELEASE_ID],
            retained_release_ids: [RELEASE_ID],
            candidate_release_ids: [],
            pruned_release_ids: [],
            pruned_count: 0,
            blob_gc: dryRun ? null : {
                schema: "supacloud.frontend-blob-gc.v1",
                project_ref: PROJECT_REF,
                deployment_id: DEPLOYMENT_ID,
                retained_blobs: 1,
                deleted_blobs: 0,
                freed_bytes: 0,
            },
            reclaimable_bytes: 0,
            freed_bytes: 0,
        });
        const http = {
            post: async (path: string, body: { dry_run: boolean }, options: unknown) => {
                calls.push({ path, body, options });
                return { ok: true, status: 200, data: receipt(body.dry_run) };
            },
        };

        const preview = await pruneFrontendReleases(http as never, PROJECT_REF, DEPLOYMENT_ID, 5);
        expect(preview.isError).not.toBe(true);
        expect(parsed(preview)).toMatchObject({
            schema: "supacloud.frontend-release-prune.v1",
            dry_run: true,
            keep: 5,
            blob_gc: null,
        });
        const applied = await pruneFrontendReleases(http as never, PROJECT_REF, DEPLOYMENT_ID, 5, true);
        expect(applied.isError).not.toBe(true);
        expect(parsed(applied)).toMatchObject({
            dry_run: false,
            blob_gc: { schema: "supacloud.frontend-blob-gc.v1", deleted_blobs: 0 },
        });
        expect(calls).toEqual([
            {
                path: `/v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}/releases/prune`,
                body: { keep: 5, dry_run: true },
                options: expect.objectContaining({
                    timeoutMs: 10 * 60_000,
                    responseTimeoutMs: 10 * 60_000,
                }),
            },
            {
                path: `/v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}/releases/prune`,
                body: { keep: 5, dry_run: false },
                options: expect.objectContaining({
                    timeoutMs: 10 * 60_000,
                    responseTimeoutMs: 10 * 60_000,
                }),
            },
        ]);
        await expect(pruneFrontendReleases(http as never, PROJECT_REF, DEPLOYMENT_ID, 0))
            .rejects.toThrow("between 1 and 1000");

        const malformed = await pruneFrontendReleases({
            post: async () => ({ ok: true, status: 200, data: { ...receipt(false), blob_gc: null } }),
        } as never, PROJECT_REF, DEPLOYMENT_ID, 5, true);
        expect(malformed.isError).toBe(true);
        expect(parsed(malformed)).toMatchObject({ error: { code: "INVALID_RESPONSE" } });

        const rejected = await pruneFrontendReleases({
            post: async () => ({ ok: false, status: 409, data: null }),
        } as never, PROJECT_REF, DEPLOYMENT_ID, 5, true);
        expect(rejected.isError).toBe(true);
        expect(parsed(rejected)).toMatchObject({
            error: { code: "HTTP_ERROR", http_status: 409 },
        });
    });

    test("uploads raw verified bytes and requires exact immutable readback", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-frontend-release-"));
        roots.add(root);
        const path = join(root, "site.tar.zst");
        const archiveBytes = await createFrontendTarZstd(new Map([["index.html", Buffer.from("ok")]]));
        await Bun.write(path, archiveBytes);
        const calls: Array<{ method: string; path: string; options?: Record<string, unknown> }> = [];
        const http = {
            postBinary: async (endpoint: string, body: {
                stream: ReadableStream<Uint8Array>;
            }, options: Record<string, unknown>) => {
                calls.push({ method: "POST", path: endpoint, options });
                const bytes = new Uint8Array(await new Response(body.stream).arrayBuffer());
                expect(bytes).toEqual(new Uint8Array(archiveBytes));
                const digest = String(options.contentSha256);
                return {
                    ok: true,
                    status: 201,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        release: { ...release(), release_id: digest, sha256: digest, size_bytes: archiveBytes.byteLength },
                    },
                };
            },
            get: async (endpoint: string) => {
                calls.push({ method: "GET", path: endpoint });
                const digest = endpoint.split("/").at(-1)!;
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        release: { ...release(), release_id: digest, sha256: digest, size_bytes: archiveBytes.byteLength },
                    },
                };
            },
        };

        const response = await uploadFrontendRelease(http as never, PROJECT_REF, DEPLOYMENT_ID, path);
        expect(response.isError).not.toBe(true);
        expect(calls.map((call) => call.method)).toEqual(["POST", "GET"]);
        expect(calls[0].options).toMatchObject({
            contentType: "application/vnd.supacloud.frontend.tar+zstd", contentLength: archiveBytes.byteLength,
        });
    });

    test("streams archive bytes in bounded chunks without buffering the file", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-frontend-release-stream-"));
        roots.add(root);
        const path = join(root, "site.zip");
        const archiveBytes = new Uint8Array(64 * 1024 * 2 + 17).fill(0x61);
        await writeFile(path, archiveBytes);
        const chunkLengths: number[] = [];
        const response = await uploadFrontendRelease({
            postBinary: async (_endpoint: string, body: {
                stream: ReadableStream<Uint8Array>;
                byteLength: number;
            }, options: Record<string, unknown>) => {
                const reader = body.stream.getReader();
                let streamedBytes = 0;
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    chunkLengths.push(value.byteLength);
                    streamedBytes += value.byteLength;
                }
                expect(streamedBytes).toBe(body.byteLength);
                const digest = String(options.contentSha256);
                return {
                    ok: true,
                    status: 201,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        release: release(digest),
                    },
                };
            },
            get: async (endpoint: string) => {
                const digest = endpoint.split("/").at(-1)!;
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        release: release(digest),
                    },
                };
            },
        } as never, PROJECT_REF, DEPLOYMENT_ID, path);

        expect(response.isError).not.toBe(true);
        expect(chunkLengths).toEqual([64 * 1024, 64 * 1024, 17]);
    });

    test("rejects upload readback envelopes and records for another deployment", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-frontend-release-identity-"));
        roots.add(root);
        const path = join(root, "site.zip");
        await writeFile(path, "zip");
        const response = await uploadFrontendRelease({
            postBinary: async (_endpoint: string, _body: unknown, options: Record<string, unknown>) => {
                const digest = String(options.contentSha256);
                return {
                    ok: true,
                    status: 201,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        release: { ...release(), release_id: digest, sha256: digest },
                    },
                };
            },
            get: async (endpoint: string) => {
                const digest = endpoint.split("/").at(-1)!;
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: "other-web",
                        release: {
                            ...release(),
                            deployment_id: "other-web",
                            release_id: digest,
                            sha256: digest,
                        },
                    },
                };
            },
        } as never, PROJECT_REF, DEPLOYMENT_ID, path);

        expect(parsed(response).error).toEqual({ code: "OUTCOME_UNKNOWN", http_status: 200 });
    });

    test("converges on the content-addressed release after the upload response body times out", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-frontend-release-readback-"));
        roots.add(root);
        const path = join(root, "site.zip");
        await writeFile(path, "zip");
        let digest = "";
        const response = await uploadFrontendRelease({
            postBinary: async (_endpoint: string, _body: unknown, options: Record<string, unknown>) => {
                digest = String(options.contentSha256);
                return {
                    ok: false,
                    status: 201,
                    data: { token: "must-not-escape" },
                    responseReadError: true,
                };
            },
            get: async () => ({
                ok: true,
                status: 200,
                data: {
                    project_ref: PROJECT_REF,
                    deployment_id: DEPLOYMENT_ID,
                    release: { ...release(), release_id: digest, sha256: digest },
                },
            }),
        } as never, PROJECT_REF, DEPLOYMENT_ID, path);

        expect(response.isError).not.toBe(true);
        expect((parsed(response).release as Record<string, unknown>).release_id).toBe(digest);
        expect(response.content[0].text).not.toContain("must-not-escape");
    });

    test.each([400, 401, 403, 409, 429])(
        "preserves deterministic HTTP %s upload failures without readback",
        async (status) => {
            const root = await mkdtemp(join(tmpdir(), "supacloud-frontend-release-4xx-"));
            roots.add(root);
            const path = join(root, "site.zip");
            await writeFile(path, "zip");
            let reads = 0;
            const response = await uploadFrontendRelease({
                postBinary: async () => ({
                    ok: false,
                    status,
                    data: { token: "must-not-escape" },
                    responseError: true,
                }),
                get: async () => {
                    reads += 1;
                    return { ok: true, status: 200, data: {} };
                },
            } as never, PROJECT_REF, DEPLOYMENT_ID, path);

            expect(parsed(response).error).toEqual({ code: "HTTP_ERROR", http_status: status });
            expect(reads).toBe(0);
            expect(response.content[0].text).not.toContain("must-not-escape");
        },
    );

    test("reads back an HTTP 408 upload outcome", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-frontend-release-408-"));
        roots.add(root);
        const path = join(root, "site.zip");
        await writeFile(path, "zip");
        let digest = "";
        let reads = 0;
        const response = await uploadFrontendRelease({
            postBinary: async (_endpoint: string, _body: unknown, options: Record<string, unknown>) => {
                digest = String(options.contentSha256);
                return { ok: false, status: 408, data: null };
            },
            get: async () => {
                reads += 1;
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        release: release(digest),
                    },
                };
            },
        } as never, PROJECT_REF, DEPLOYMENT_ID, path);

        expect(response.isError).not.toBe(true);
        expect(reads).toBe(1);
    });

    test("rejects a symlink archive before any HTTP request", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-frontend-release-link-"));
        roots.add(root);
        await writeFile(join(root, "site.zip"), "zip");
        await symlink(join(root, "site.zip"), join(root, "link.zip"));
        let requests = 0;
        await expect(uploadFrontendRelease({
            postBinary: async () => {
                requests += 1;
                return { ok: true, status: 201, data: {} };
            },
        } as never, PROJECT_REF, DEPLOYMENT_ID, join(root, "link.zip"))).rejects.toThrow();
        expect(requests).toBe(0);
    });

    test("activates with exact CAS and proves the activation generation by inventory", async () => {
        const calls: Array<{ method: string; body?: unknown }> = [];
        const http = {
            post: async (_path: string, body: unknown, options: Record<string, unknown>) => {
                calls.push({ method: "POST", body });
                expect(options).toEqual({
                    maxJsonBytes: 1024 * 1024,
                    responseTimeoutMs: 5_000,
                });
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        active_release_id: RELEASE_ID,
                        activation_id: MUTATION_ID,
                        release: release(),
                        mutation: { mutation_id: MUTATION_ID, status: "succeeded", replayed: false },
                    },
                };
            },
            get: async (path: string) => {
                calls.push({ method: "GET" });
                if (path.endsWith(`/${RELEASE_ID}`)) {
                    return {
                        ok: true,
                        status: 200,
                        data: {
                            project_ref: PROJECT_REF,
                            deployment_id: DEPLOYMENT_ID,
                            release: release(),
                        },
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        active_release_id: RELEASE_ID,
                        active_activation_id: MUTATION_ID,
                        releases: [release()],
                        next_cursor: null,
                    },
                };
            },
        };
        const response = await activateFrontendRelease(http as never, {
            projectRef: PROJECT_REF,
            deploymentId: DEPLOYMENT_ID,
            releaseId: RELEASE_ID,
            expectedActiveReleaseId: "absent",
            expectedActivationId: "absent",
            mutationId: MUTATION_ID,
        });
        expect(response.isError).not.toBe(true);
        expect(calls).toEqual([
            {
                method: "POST",
                body: {
                    expected_active_release_id: "absent",
                    expected_activation_id: "absent",
                    mutation_id: MUTATION_ID,
                },
            },
            { method: "GET" },
            { method: "GET" },
        ]);
    });

    test("rejects activation inventories that exceed the requested page limit", async () => {
        let reads = 0;
        const response = await activateFrontendRelease({
            post: async () => ({
                ok: true,
                status: 200,
                data: {
                    project_ref: PROJECT_REF,
                    deployment_id: DEPLOYMENT_ID,
                    active_release_id: RELEASE_ID,
                    activation_id: MUTATION_ID,
                    release: release(),
                    mutation: { mutation_id: MUTATION_ID, status: "succeeded", replayed: false },
                },
            }),
            get: async () => {
                reads += 1;
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        active_release_id: RELEASE_ID,
                        active_activation_id: MUTATION_ID,
                        releases: Array.from({ length: 101 }, (_, index) => release(
                            index.toString(16).padStart(64, "0"),
                            (index + 101).toString(16).padStart(64, "0"),
                        )),
                        next_cursor: RELEASE_ID,
                    },
                };
            },
        } as never, {
            projectRef: PROJECT_REF,
            deploymentId: DEPLOYMENT_ID,
            releaseId: RELEASE_ID,
            expectedActiveReleaseId: "absent",
            expectedActivationId: "absent",
            mutationId: MUTATION_ID,
        });

        expect(parsed(response).error).toEqual({ code: "OUTCOME_UNKNOWN", http_status: 200 });
        expect(reads).toBe(1);
    });

    test("rejects activation inventory records for another project", async () => {
        const response = await activateFrontendRelease({
            post: async () => ({
                ok: true,
                status: 200,
                data: {
                    project_ref: PROJECT_REF,
                    deployment_id: DEPLOYMENT_ID,
                    active_release_id: RELEASE_ID,
                    activation_id: MUTATION_ID,
                    release: release(),
                    mutation: { mutation_id: MUTATION_ID, status: "succeeded", replayed: false },
                },
            }),
            get: async () => ({
                ok: true,
                status: 200,
                data: {
                    project_ref: PROJECT_REF,
                    deployment_id: DEPLOYMENT_ID,
                    active_release_id: RELEASE_ID,
                    active_activation_id: MUTATION_ID,
                    releases: [{ ...release(), project_ref: "other-project" }],
                    next_cursor: null,
                },
            }),
        } as never, {
            projectRef: PROJECT_REF,
            deploymentId: DEPLOYMENT_ID,
            releaseId: RELEASE_ID,
            expectedActiveReleaseId: "absent",
            expectedActivationId: "absent",
            mutationId: MUTATION_ID,
        });

        expect(parsed(response).error).toEqual({ code: "OUTCOME_UNKNOWN", http_status: 200 });
    });

    test("rejects an exact activation readback for another release", async () => {
        const response = await activateFrontendRelease({
            post: async () => ({
                ok: true,
                status: 200,
                data: {
                    project_ref: PROJECT_REF,
                    deployment_id: DEPLOYMENT_ID,
                    active_release_id: RELEASE_ID,
                    activation_id: MUTATION_ID,
                    release: release(),
                    mutation: { mutation_id: MUTATION_ID, status: "succeeded", replayed: false },
                },
            }),
            get: async (path: string) => path.endsWith(`/${RELEASE_ID}`)
                ? {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        release: release("c".repeat(64)),
                    },
                }
                : {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        active_release_id: RELEASE_ID,
                        active_activation_id: MUTATION_ID,
                        releases: [],
                        next_cursor: RELEASE_ID,
                    },
                },
        } as never, {
            projectRef: PROJECT_REF,
            deploymentId: DEPLOYMENT_ID,
            releaseId: RELEASE_ID,
            expectedActiveReleaseId: "absent",
            expectedActivationId: "absent",
            mutationId: MUTATION_ID,
        });

        expect(parsed(response).error).toEqual({ code: "OUTCOME_UNKNOWN", http_status: 200 });
    });

    test("does not reflect malformed or failed remote activation bodies", async () => {
        let readbacks = 0;
        const response = await activateFrontendRelease({
            post: async () => ({
                ok: false,
                status: 503,
                data: { token: "remote-secret", detail: "private detail" },
            }),
            get: async () => {
                readbacks += 1;
                return { ok: false, status: 404, data: { detail: "private readback" } };
            },
        } as never, {
            projectRef: PROJECT_REF,
            deploymentId: DEPLOYMENT_ID,
            releaseId: RELEASE_ID,
            expectedActiveReleaseId: "absent",
            expectedActivationId: "absent",
            mutationId: MUTATION_ID,
        });
        expect(parsed(response).error).toEqual({ code: "OUTCOME_UNKNOWN", http_status: 503 });
        expect(readbacks).toBe(1);
        expect(response.content[0].text).not.toContain("remote-secret");
        expect(response.content[0].text).not.toContain("private detail");
    });

    test("proves a lost activation response with durable mutation and inventory readback", async () => {
        let reads = 0;
        const olderReleases = Array.from({ length: 100 }, (_, index) => {
            const releaseId = (index + 1).toString(16).padStart(64, "0");
            return release(releaseId, (index + 101).toString(16).padStart(64, "0"));
        });
        const response = await activateFrontendRelease({
            post: async () => ({ ok: false, status: 500, data: null, transportError: true }),
            get: async (path: string) => {
                reads += 1;
                if (reads === 1) {
                    return {
                        ok: true,
                        status: 200,
                        data: {
                            project_ref: PROJECT_REF,
                            mutation: {
                                project_ref: PROJECT_REF,
                                mutation_id: MUTATION_ID,
                                operation: "frontend.release.activate",
                                resource_key: "v1/frontend_release/ZXhhbXBsZS13ZWI",
                                request_fingerprint: "96538fc75bd2e3354b072cfe530f39536519471f561df0cfd3873db0d9f6e320",
                                principal: { type: "project", id: `project:${PROJECT_REF}` },
                                status: "succeeded",
                                checkpoint: {},
                                receipt: {},
                                response_status: 200,
                                failure_code: null,
                                lease: { owner: null, expires_at: null, fencing_epoch: 1 },
                                completed_at: "2026-08-12T00:00:00.000Z",
                                created_at: "2026-08-12T00:00:00.000Z",
                                updated_at: "2026-08-12T00:00:00.000Z",
                            },
                        },
                    };
                }
                if (path.endsWith(`/${RELEASE_ID}`)) {
                    return {
                        ok: true,
                        status: 200,
                        data: {
                            project_ref: PROJECT_REF,
                            deployment_id: DEPLOYMENT_ID,
                            release: release(),
                        },
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        active_release_id: RELEASE_ID,
                        active_activation_id: MUTATION_ID,
                        releases: path.endsWith("/active-release") ? [release()] : olderReleases.slice(0, 1),
                        next_cursor: path.endsWith("/active-release") ? null : olderReleases[0]!.release_id,
                    },
                };
            },
        } as never, {
            projectRef: PROJECT_REF,
            deploymentId: DEPLOYMENT_ID,
            releaseId: RELEASE_ID,
            expectedActiveReleaseId: "absent",
            expectedActivationId: "absent",
            mutationId: MUTATION_ID,
        });

        expect(response.isError).not.toBe(true);
        expect(parsed(response).activation_id).toBe(MUTATION_ID);
        expect(reads).toBe(3);
    });

    test("proves activation after the mutation response body times out", async () => {
        let reads = 0;
        const response = await activateFrontendRelease({
            post: async () => ({
                ok: false,
                status: 200,
                data: { error: "Response body unavailable" },
                responseReadError: true,
            }),
            get: async (path: string) => {
                reads += 1;
                if (reads === 1) {
                    return {
                        ok: true,
                        status: 200,
                        data: {
                            project_ref: PROJECT_REF,
                            mutation: {
                                project_ref: PROJECT_REF,
                                mutation_id: MUTATION_ID,
                                operation: "frontend.release.activate",
                                resource_key: "v1/frontend_release/ZXhhbXBsZS13ZWI",
                                request_fingerprint: "96538fc75bd2e3354b072cfe530f39536519471f561df0cfd3873db0d9f6e320",
                                principal: { type: "project", id: `project:${PROJECT_REF}` },
                                status: "succeeded",
                                checkpoint: {},
                                receipt: {},
                                response_status: 200,
                                failure_code: null,
                                lease: { owner: null, expires_at: null, fencing_epoch: 1 },
                                completed_at: "2026-08-12T00:00:00.000Z",
                                created_at: "2026-08-12T00:00:00.000Z",
                                updated_at: "2026-08-12T00:00:00.000Z",
                            },
                        },
                    };
                }
                if (path.endsWith(`/${RELEASE_ID}`)) {
                    return {
                        ok: true,
                        status: 200,
                        data: {
                            project_ref: PROJECT_REF,
                            deployment_id: DEPLOYMENT_ID,
                            release: release(),
                        },
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        active_release_id: RELEASE_ID,
                        active_activation_id: MUTATION_ID,
                        releases: [release()],
                        next_cursor: null,
                    },
                };
            },
        } as never, {
            projectRef: PROJECT_REF,
            deploymentId: DEPLOYMENT_ID,
            releaseId: RELEASE_ID,
            expectedActiveReleaseId: "absent",
            expectedActivationId: "absent",
            mutationId: MUTATION_ID,
        });

        expect(response.isError).not.toBe(true);
        expect(parsed(response).activation_id).toBe(MUTATION_ID);
        expect(reads).toBe(3);
    });

    test("rejects a lost-response mutation for a different CAS request", async () => {
        let reads = 0;
        const response = await activateFrontendRelease({
            post: async () => ({ ok: false, status: 500, data: null, transportError: true }),
            get: async () => {
                reads += 1;
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        mutation: {
                            project_ref: PROJECT_REF,
                            mutation_id: MUTATION_ID,
                            operation: "frontend.release.activate",
                            resource_key: "v1/frontend_release/ZXhhbXBsZS13ZWI",
                            request_fingerprint: "c".repeat(64),
                            principal: { type: "project", id: `project:${PROJECT_REF}` },
                            status: "succeeded",
                            checkpoint: {},
                            receipt: {},
                            response_status: 200,
                            failure_code: null,
                            lease: { owner: null, expires_at: null, fencing_epoch: 1 },
                            completed_at: "2026-08-12T00:00:00.000Z",
                            created_at: "2026-08-12T00:00:00.000Z",
                            updated_at: "2026-08-12T00:00:00.000Z",
                        },
                    },
                };
            },
        } as never, {
            projectRef: PROJECT_REF,
            deploymentId: DEPLOYMENT_ID,
            releaseId: RELEASE_ID,
            expectedActiveReleaseId: "absent",
            expectedActivationId: "absent",
            mutationId: MUTATION_ID,
        });

        expect(parsed(response).error).toEqual({ code: "OUTCOME_UNKNOWN", http_status: 500 });
        expect(reads).toBe(1);
    });

    test("reads back an HTTP 408 activation outcome", async () => {
        let reads = 0;
        const response = await activateFrontendRelease({
            post: async () => ({ ok: false, status: 408, data: null }),
            get: async () => {
                reads += 1;
                return { ok: false, status: 404, data: null };
            },
        } as never, {
            projectRef: PROJECT_REF,
            deploymentId: DEPLOYMENT_ID,
            releaseId: RELEASE_ID,
            expectedActiveReleaseId: "absent",
            expectedActivationId: "absent",
            mutationId: MUTATION_ID,
        });

        expect(parsed(response).error).toEqual({ code: "OUTCOME_UNKNOWN", http_status: 408 });
        expect(reads).toBe(1);
    });

    test.each([400, 401, 403, 409, 429])(
        "preserves deterministic HTTP %s activation failures with malformed bodies",
        async (status) => {
            let reads = 0;
            const response = await activateFrontendRelease({
                post: async () => ({
                    ok: false,
                    status,
                    data: { token: "must-not-escape" },
                    responseError: true,
                }),
                get: async () => {
                    reads += 1;
                    return { ok: true, status: 200, data: {} };
                },
            } as never, {
                projectRef: PROJECT_REF,
                deploymentId: DEPLOYMENT_ID,
                releaseId: RELEASE_ID,
                expectedActiveReleaseId: "absent",
                expectedActivationId: "absent",
                mutationId: MUTATION_ID,
            });

            expect(parsed(response).error).toEqual({ code: "HTTP_ERROR", http_status: status });
            expect(reads).toBe(0);
            expect(response.content[0].text).not.toContain("must-not-escape");
        },
    );

    test("rejects a non-canonical timestamp and missing activation mutation id", async () => {
        const malformed = release();
        malformed.created_at = "2026-02-30T00:00:00.000Z";
        const read = await getFrontendRelease({
            get: async () => ({
                ok: true,
                status: 200,
                data: { project_ref: PROJECT_REF, deployment_id: DEPLOYMENT_ID, release: malformed },
            }),
        } as never, PROJECT_REF, DEPLOYMENT_ID, RELEASE_ID);
        expect(read.isError).toBe(true);
        await expect(activateFrontendRelease({} as never, {
            projectRef: PROJECT_REF,
            deploymentId: DEPLOYMENT_ID,
            releaseId: RELEASE_ID,
            expectedActiveReleaseId: "absent",
            expectedActivationId: "absent",
            mutationId: "",
        })).rejects.toThrow("'mutation_id' must be a UUIDv4");
    });

    test("verifies the active release and live deployment URL in one receipt", async () => {
        const { calls, http } = verifyFixture(() => new Response(
            "<!doctype html><title>Example</title>",
            { headers: { "content-type": "text/html; charset=utf-8" } },
        ));
        const response = await verifyFrontendRelease(http, PROJECT_REF, DEPLOYMENT_ID);
        expect(response.isError).not.toBe(true);
        const receipt = parsed(response);
        expect(receipt).toMatchObject({
            schema: "supacloud.frontend-release-verification.v1",
            ok: true,
            project_ref: PROJECT_REF,
            deployment_id: DEPLOYMENT_ID,
            active_release_id: RELEASE_ID,
            active_activation_id: MUTATION_ID,
            release: { release_id: RELEASE_ID, tree_sha256: TREE_SHA },
            live: { status: 200, content_type: "text/html; charset=utf-8", error_code: null },
        });
        expect((receipt.live as Record<string, unknown>).url).toMatch(/\/site\/$/u);
        expect(calls).toEqual([
            `GET /v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}/active-release`,
            `GET /v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}`,
            "GET /site/",
            `GET /v1/projects/${PROJECT_REF}/frontend/deployments/${DEPLOYMENT_ID}/active-release`,
        ]);
    });

    test("stops reading an oversized live stream without a content-length header", async () => {
        const { http } = verifyFixture(() => new Response("unused"));
        let chunks = 0;
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (chunks === 32) return controller.close();
                chunks++;
                controller.enqueue(new Uint8Array(64 * 1024));
            },
            cancel() { cancelled = true; },
        });
        const originalFetch = globalThis.fetch;
        const liveFetch = Object.assign((input: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
            if (typeof input === "string" && input.endsWith("/site/")) {
                return Promise.resolve(new Response(body));
            }
            return originalFetch(input, options);
        }, { preconnect: originalFetch.preconnect });
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(liveFetch);
        try {
            const response = await verifyFrontendRelease(http, PROJECT_REF, DEPLOYMENT_ID);
            expect(response.isError).toBe(true);
            expect(parsed(response)).toMatchObject({
                ok: false, live: { status: 200, error_code: "LIVE_RESPONSE_TOO_LARGE" },
            });
            expect(cancelled).toBe(true);
            expect(chunks).toBeLessThan(32);
        } finally {
            fetchSpy.mockRestore();
        }
    });

    test.each([
        { activeReleaseId: TARGET_RELEASE_ID },
        { activeActivationId: ROLLBACK_ID },
    ])("fails verification when the active authority changes during the live request: %j", async (change) => {
        const { http, state } = verifyFixture(() => {
            Object.assign(state, change);
            return new Response("healthy new deployment");
        });
        const response = await verifyFrontendRelease(http, PROJECT_REF, DEPLOYMENT_ID);
        expect(response.isError).toBe(true);
        expect(parsed(response)).toMatchObject({
            ok: false, error_code: "STALE_AUTHORITY",
            active_release_id: RELEASE_ID, active_activation_id: MUTATION_ID,
            live: { status: 200, error_code: null },
        });
    });

    test("fails verification when active authority cannot be read back", async () => {
        const { http, state } = verifyFixture(() => {
            state.activeStatus = 403;
            return new Response("healthy deployment");
        });
        const response = await verifyFrontendRelease(http, PROJECT_REF, DEPLOYMENT_ID);
        expect(response.isError).toBe(true);
        expect(parsed(response)).toMatchObject({
            ok: false, error_code: "ACTIVE_RELEASE_READBACK_FAILED",
            live: { status: 200, error_code: null },
        });
        expect(response.content[0].text).not.toContain("must-not-escape");
    });

    test.each([
        { body: "", errorCode: "LIVE_RESPONSE_EMPTY" },
        { body: "x".repeat(1024 * 1024 + 1), errorCode: "LIVE_RESPONSE_TOO_LARGE" },
    ])("rejects an empty or oversized live response: $errorCode", async ({ body, errorCode }) => {
        const { http } = verifyFixture(() => new Response(body));
        const response = await verifyFrontendRelease(http, PROJECT_REF, DEPLOYMENT_ID);
        expect(response.isError).toBe(true);
        expect(parsed(response)).toMatchObject({
            ok: false, live: { status: 200, error_code: errorCode },
        });
    });

    test("marks the receipt as failed when the live deployment is unhealthy", async () => {
        const { http } = verifyFixture(() => new Response("unavailable", { status: 503 }));
        const response = await verifyFrontendRelease(http, PROJECT_REF, DEPLOYMENT_ID);
        expect(response.isError).toBe(true);
        expect(parsed(response)).toMatchObject({
            schema: "supacloud.frontend-release-verification.v1",
            ok: false,
            active_release_id: RELEASE_ID,
            live: { status: 503, error_code: "LIVE_RESPONSE_INVALID" },
        });
    });
});
