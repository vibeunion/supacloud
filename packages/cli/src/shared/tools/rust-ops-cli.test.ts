import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELEASE_CONTRACT_SCHEMA } from "@supacloud/delivery/release-contract";
import { PROJECT_RELEASE_APPLY_SCHEMA } from "@supacloud/delivery/release-saga-contract";
import type { HttpResult, HttpTransport } from "../transports/http";
import type { ToolInvocation } from "../tool-server";
import { registerReleaseTools } from "./release-tools";
import { registerRemoteDevTools } from "./remote-dev-tools";

const PROJECT_REF = "vxmnblbzsxzutzrjntyu";
const MUTATION_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const DEV_ORIGIN = ["http", "://127.0.0.1:8787"].join("");

describe("CLI Rust Release Saga & SSH-free dev-session controls", () => {
    test("release contract_apply, saga_status, gc, and OUTCOME_UNKNOWN readback work end-to-end", async () => {
        const tempDir = mkdtempSync(join(tmpdir(), "supacloud-cli-saga-"));
        try {
            const applyFile = join(tempDir, "supacloud.release-apply.json");
            writeFileSync(
                applyFile,
                JSON.stringify({
                    schema: PROJECT_RELEASE_APPLY_SCHEMA,
                    mutationId: MUTATION_ID,
                    scope: {
                        schema: RELEASE_CONTRACT_SCHEMA,
                        releaseId: "rel-2026-12-19",
                        sourceCommit: "0123456789abcdef0123456789abcdef01234567",
                        targetProjectRef: PROJECT_REF,
                        targetEnvironmentId: "staging",
                        components: [
                            { kind: "function", slug: "orders", artifactSha256: "a".repeat(64) },
                        ],
                    },
                    expectedFunctionReleaseId: null,
                    stagedFunctions: [
                        {
                            slug: "orders",
                            version: "1",
                            artifactSha256: "a".repeat(64),
                            expectedActivationId: "absent",
                        },
                    ],
                }),
                "utf8",
            );

            let postHandler: (path: string, body?: unknown) => Promise<HttpResult<unknown>> = async () => ({
                ok: true,
                status: 200,
                data: { ok: true, result: { receipt: { phase: "reconciled" } } },
            });
            let getHandler: (path: string) => Promise<HttpResult<unknown>> = async () => ({
                ok: true,
                status: 200,
                data: { ok: true, mutation: { mutation_id: MUTATION_ID, status: "succeeded" } },
            });

            const fakeHttp = {
                postReleaseMutation: (path: string, body?: unknown) => postHandler(path, body),
                get: (path: string) => getHandler(path),
            } as unknown as HttpTransport;

            let releaseInvoke!: ToolInvocation;
            registerReleaseTools(
                {
                    tool(_name, _desc, _schema, handler) {
                        releaseInvoke = handler;
                    },
                },
                fakeHttp,
                { projectRef: PROJECT_REF },
            );

            const okRes = await releaseInvoke({
                action: "contract_apply",
                cwd: tempDir,
                payload_file: "supacloud.release-apply.json",
            });
            expect(okRes.isError).toBeUndefined();
            const parsedOk = JSON.parse(okRes.content[0]!.text) as Record<string, unknown>;
            expect(parsedOk["ok"]).toBe(true);
            expect(parsedOk["operation"]).toBe("release.contract_apply");

            // Transport timeout triggers OUTCOME_UNKNOWN with readback observation
            postHandler = async () => ({
                ok: false,
                status: 500,
                data: null,
                transportError: true,
            });
            const unknownRes = await releaseInvoke({
                action: "contract_apply",
                cwd: tempDir,
                payload_file: "supacloud.release-apply.json",
            });
            expect(unknownRes.isError).toBe(true);
            const parsedUnknown = JSON.parse(unknownRes.content[0]!.text) as {
                error: { code: string };
                observed_mutation: { status: string };
            };
            expect(parsedUnknown.error.code).toBe("OUTCOME_UNKNOWN");
            expect(parsedUnknown.observed_mutation.status).toBe("succeeded");

            const statusRes = await releaseInvoke({
                action: "saga_status",
                mutation_id: MUTATION_ID,
            });
            expect(statusRes.isError).toBeUndefined();

            postHandler = async () => ({
                ok: true,
                status: 200,
                data: { ok: true, unlinked_generations: ["orders@v0"] },
            });
            const gcRes = await releaseInvoke({ action: "gc" });
            expect(gcRes.isError).toBeUndefined();
            expect(JSON.parse(gcRes.content[0]!.text)).toMatchObject({
                ok: true,
                operation: "release.gc",
                unlinked_generations: ["orders@v0"],
            });
        } finally {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    test("remote-dev SSH-free HTTP ephemeral sessions enforce non-production guard and lifecycle", async () => {
        const fakeHttp = {
            post: async (path: string, body?: unknown) => ({
                ok: true,
                status: path.endsWith("/heartbeat") ? 200 : 201,
                data: { session_id: SESSION_ID, path, body },
            }),
            delete: async (path: string) => ({
                ok: true,
                status: 200,
                data: { revoked: true, path },
            }),
        } as unknown as HttpTransport;

        let devInvoke!: ToolInvocation;
        registerRemoteDevTools(
            {
                tool(_name, _desc, _schema, handler) {
                    devInvoke = handler;
                },
            },
            {
                projectRef: PROJECT_REF,
                environment: "staging",
                http: fakeHttp,
            },
        );

        const started = await devInvoke({
            action: "session_start",
            upstream_origin: DEV_ORIGIN,
            function: "orders",
            ttl_seconds: 600,
        });
        expect(started.isError).toBe(false);
        expect(JSON.parse(started.content[0]!.text)).toMatchObject({
            ok: true,
            transport: "http-ephemeral-session",
            action: "session_start",
            status: 201,
        });

        const beat = await devInvoke({
            action: "session_heartbeat",
            session_id: SESSION_ID,
        });
        expect(beat.isError).toBe(false);

        const stopped = await devInvoke({
            action: "session_stop",
            session_id: SESSION_ID,
        });
        expect(stopped.isError).toBe(false);

        let prodInvoke!: ToolInvocation;
        registerRemoteDevTools(
            {
                tool(_name, _desc, _schema, handler) {
                    prodInvoke = handler;
                },
            },
            {
                projectRef: PROJECT_REF,
                environment: "production",
                http: fakeHttp,
            },
        );
        await expect(
            prodInvoke({
                action: "session_start",
                upstream_origin: DEV_ORIGIN,
            }),
        ).rejects.toThrow(/forbidden for production/);
    });
});
