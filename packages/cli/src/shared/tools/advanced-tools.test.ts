import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAdvancedTools } from "./advanced-tools";
import { buildFunctionAot, validateFunctionAot } from "./function-aot";
import { parseToolArguments } from "../schema";
import type { ToolSchema } from "../schema";

const EXPECTED_ACTIVATION_ID = "a1111111-1111-4111-8111-111111111111";
const COMMITTED_ACTIVATION_ID = "b2222222-2222-4222-8222-222222222222";

function confirmedFunctionMutation(slug: string) {
    return {
        ok: true,
        status: 200,
        data: {
            success: true,
            project_ref: "proj",
            slug,
            previous_active_version: "3",
            expected_activation_id: EXPECTED_ACTIVATION_ID,
            activation_id: COMMITTED_ACTIVATION_ID,
            active_version: "4",
            version: "4",
            config: { version: "4", verify_jwt: false, activation_id: COMMITTED_ACTIVATION_ID },
        },
    };
}

function captureEdgeFunctionsTool(
    http: Record<string, unknown>,
    options: { readOnly?: boolean } = {},
) {
    const releaseMutationHttp = {
        ...http,
        postReleaseMutation: http.postReleaseMutation ?? http.post,
        patchReleaseMutation: http.patchReleaseMutation ?? http.patch,
        deleteReleaseMutation: http.deleteReleaseMutation ?? http.delete,
    };
    let schema: ToolSchema | undefined;
    let callback: ((args: Record<string, unknown>) => Promise<{
        content: Array<{ text: string }>;
        isError?: boolean;
    }>) | undefined;
    registerAdvancedTools({
        tool(name: string, _description: string, toolSchema: ToolSchema, toolCallback: typeof callback) {
            if (name !== "edge_functions") return;
            schema = toolSchema;
            callback = toolCallback;
        },
    }, releaseMutationHttp as any, process.env, options);

    if (!schema || !callback) throw new Error("edge_functions tool was not registered");
    return { schema, callback };
}

function captureSecretsTool(
    http: Record<string, unknown>,
    environment: NodeJS.ProcessEnv = {},
) {
    let schema: ToolSchema | undefined;
    let callback: ((args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>) | undefined;
    registerAdvancedTools({
        tool(name: string, _description: string, toolSchema: ToolSchema, toolCallback: typeof callback) {
            if (name !== "secrets") return;
            schema = toolSchema;
            callback = toolCallback;
        },
    }, http as any, environment);

    if (!schema || !callback) throw new Error("secrets tool was not registered");
    return { schema, callback };
}

function captureTaskEventsTool(http: Record<string, unknown>) {
    let schema: ToolSchema | undefined;
    let callback: ((args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>) | undefined;
    registerAdvancedTools({
        tool(name: string, _description: string, toolSchema: ToolSchema, toolCallback: typeof callback) {
            if (name !== "task_events") return;
            schema = toolSchema;
            callback = toolCallback;
        },
    }, http as any);

    if (!schema || !callback) throw new Error("task_events tool was not registered");
    return { schema, callback };
}

describe("edge_functions CLI tool", () => {
    test.each([false, true])("builds and uploads exact AOT bytes while preserving runtime auth, validation and environment (minify=%j)", async (minify) => {
        const directory = mkdtempSync(join(tmpdir(), "supacloud-aot-cli-"));
        const appEntry = join(directory, "app.ts");
        const handler = join(directory, "index.ts");
        const built = join(directory, "index.js");
        const activationId = "b2222222-2222-4222-8222-222222222222";
        const previous = process.env.SUPACLOUD_AOT_PARENT_SECRET;
        process.env.SUPACLOUD_AOT_PARENT_SECRET = "must-not-be-inherited";
        try {
            symlinkSync(join(import.meta.dir, "../../../../elysia/node_modules"), join(directory, "node_modules"));
            writeFileSync(join(directory, "package.json"), '{"type":"module"}');
            writeFileSync(join(directory, ".env"), "SUPACLOUD_AOT_PARENT_SECRET=must-not-load\n");
            writeFileSync(appEntry, `
                import { Elysia, t } from "elysia";
                if (process.env.ELYSIA_AOT_BUILD === "1" && process.env.SUPACLOUD_AOT_PARENT_SECRET) {
                    throw new Error("inherited secret");
                }
                const startupValue = process.env.FUNCTION_RUNTIME_VALUE;
                export const app = new Elysia()
                    .onBeforeHandle(({ request, status }) =>
                        request.headers.get("authorization") === "Bearer test" ? undefined : status(401))
                    .post("/hello/:name", { body: t.Object({ count: t.Number() }) }, ({ params, body }) => ({
                        name: params.name, count: body.count, value: process.env.FUNCTION_RUNTIME_VALUE, startupValue,
                        capture: process.env.ELYSIA_AOT_BUILD === "1"
                    }));
            `);
            writeFileSync(handler, 'import { app } from "./app"; export default { fetch: (request: Request) => app.handle(request) };');
            const prepared = await buildFunctionAot(handler, built, { appEntry, minify });
            expect(prepared.prebundled).toBe(true);
            expect(prepared.expectedSha256).toBe(createHash("sha256").update(prepared.code).digest("hex"));
            expect(prepared.code).not.toContain("must-not-be-inherited");
            expect(prepared.code).not.toContain('from "elysia"');
            const runtime = Bun.spawn(["bun", "--no-env-file", "--eval", `
                const { default: handler } = await import(${JSON.stringify(built)});
                const call = (authorization, body) => handler.fetch(new Request("http://localhost/hello/test", {
                    method: "POST", headers: { "content-type": "application/json", authorization },
                    body: JSON.stringify(body)
                }));
                const unauthorized = await call("", { count: 1 });
                const invalid = await call("Bearer test", { count: "wrong" });
                const response = await call("Bearer test", { count: 2 });
                console.log(JSON.stringify({
                    unauthorized: unauthorized.status, invalid: invalid.status,
                    status: response.status, body: await response.json()
                }));
            `], {
                env: { PATH: process.env.PATH, FUNCTION_RUNTIME_VALUE: "runtime-not-build" },
                stdout: "pipe", stderr: "pipe",
            });
            const [stdout, stderr, exitCode] = await Promise.all([
                new Response(runtime.stdout).text(), new Response(runtime.stderr).text(), runtime.exited,
            ]);
            expect(stderr).toBe("");
            expect(exitCode).toBe(0);
            expect(JSON.parse(stdout)).toEqual({
                unauthorized: 401, invalid: 422, status: 200,
                body: { name: "test", count: 2, value: "runtime-not-build", startupValue: "runtime-not-build", capture: false },
            });
            let uploaded: Record<string, unknown> | undefined;
            const { callback } = captureEdgeFunctionsTool({
                post: async (_path: string, payload: Record<string, unknown>) => {
                    uploaded = payload;
                    return {
                        ok: true, status: 200, data: {
                            success: true, project_ref: "proj", slug: "hello", previous_active_version: "absent",
                            expected_activation_id: "legacy", activation_id: activationId,
                            active_version: "1", version: "1",
                            config: { version: "1", verify_jwt: false, framework: "elysia", activation_id: activationId },
                        },
                    };
                },
            });
            const response = await callback({
                action: "deploy", ref: "proj", slug: "hello", path: handler, aot: true,
                "aot-entry": appEntry, framework: "elysia", minify,
                "expected-active-version": "absent", "expected-activation-id": "legacy",
            });
            expect(response.isError, JSON.stringify(response)).not.toBe(true);
            expect(uploaded?.prebundled).toBe(true);
            expect(uploaded?.minify).toBeUndefined();
            expect(uploaded?.expected_sha256).toBe(createHash("sha256").update(String(uploaded?.code)).digest("hex"));
            expect(uploaded?.expected_active_version).toBe("absent");
        } finally {
            if (previous === undefined) delete process.env.SUPACLOUD_AOT_PARENT_SECRET;
            else process.env.SUPACLOUD_AOT_PARENT_SECRET = previous;
            rmSync(directory, { recursive: true, force: true });
        }
    }, 30_000);

    test("blocks AOT in read-only mode before local source execution or HTTP dispatch", async () => {
        let calls = 0;
        const { callback } = captureEdgeFunctionsTool({ post: async () => { calls++; } }, { readOnly: true });
        const result = await callback({
            action: "deploy", ref: "proj", slug: "hello", framework: "elysia", aot: true,
            path: "/source-must-not-be-read/index.ts",
            "expected-active-version": "absent", "expected-activation-id": "legacy",
        });
        expect(result.isError).toBe(true);
        expect(result.content[0]?.text).toContain("read-only mode");
        expect(calls).toBe(0);
    });

    test("--auto-cas resolves current version/activation ID automatically and rejects mixed explicit CAS flags", async () => {
        const requests: Array<{ method: string; path: string; body?: unknown }> = [];
        const activationId = "11111111-1111-4111-8111-111111111111";
        const nextActivationId = "22222222-2222-4222-8222-222222222222";
        const { callback } = captureEdgeFunctionsTool({
            get: async (path: string) => {
                requests.push({ method: "GET", path });
                if (path.endsWith("/new-fn/config")) {
                    return { ok: false, status: 404, data: {} };
                }
                return {
                    ok: true,
                    status: 200,
                    data: { active_version: 3, activation_id: activationId },
                };
            },
            post: async (path: string, body: unknown) => {
                requests.push({ method: "POST", path, body });
                return {
                    ok: true,
                    status: 200,
                    data: {
                        success: true,
                        project_ref: "proj",
                        slug: path.includes("new-fn") ? "new-fn" : "hello",
                        previous_active_version: path.includes("new-fn") ? "absent" : "3",
                        expected_activation_id: path.includes("new-fn") ? "legacy" : activationId,
                        activation_id: nextActivationId,
                        active_version: path.includes("new-fn") ? "1" : "4",
                        version: path.includes("new-fn") ? "1" : "4",
                        config: {
                            version: path.includes("new-fn") ? "1" : "4",
                            verify_jwt: false,
                            framework: "fetch",
                            activation_id: nextActivationId,
                        },
                    },
                };
            },
        });

        await expect(callback({
            action: "deploy",
            ref: "proj",
            slug: "hello",
            code: "export default { fetch: () => new Response('ok') }",
            "auto-cas": true,
            "expected-active-version": "3",
        })).rejects.toThrow("cannot be combined");

        const existingRes = await callback({
            action: "deploy",
            ref: "proj",
            slug: "hello",
            code: "export default { fetch: () => new Response('ok') }",
            "auto-cas": true,
        });
        expect(existingRes.isError).not.toBe(true);
        expect(requests[0]).toEqual({ method: "GET", path: "/v1/projects/proj/functions/hello/config" });
        expect(requests[1]?.body).toMatchObject({
            expected_active_version: "3",
            expected_activation_id: activationId,
        });

        const newRes = await callback({
            action: "deploy",
            ref: "proj",
            slug: "new-fn",
            code: "export default { fetch: () => new Response('ok') }",
            "auto-cas": true,
        });
        expect(newRes.isError).not.toBe(true);
        expect(requests[3]?.body).toMatchObject({
            expected_active_version: "absent",
            expected_activation_id: "legacy",
        });
    });

    test("rejects a disconnected AOT app entry instead of uploading a plain bundle", async () => {
        const directory = mkdtempSync(join(tmpdir(), "supacloud-disconnected-aot-"));
        try {
            symlinkSync(join(import.meta.dir, "../../../node_modules"), join(directory, "node_modules"));
            writeFileSync(join(directory, "package.json"), '{"type":"module"}');
            writeFileSync(join(directory, "app.ts"), 'import { Elysia } from "elysia"; export const app = new Elysia().get("/", () => "ok");');
            writeFileSync(join(directory, "index.ts"), 'export default { fetch: () => new Response("not the app") };');
            await expect(buildFunctionAot(join(directory, "index.ts"), join(directory, "index.js"), {
                appEntry: join(directory, "app.ts"),
            })).rejects.toThrow("compiled manifest was not injected");
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 30_000);

    test.each([
        { action: "deploy", "aot-entry": "app.ts" },
        { action: "deploy", aot: true, framework: "elysia", "prebundled-path": "out.js" },
        { action: "scaffold", aot: true, path: "app", framework: "elysia" },
        { action: "deploy_bundle", aot: true, framework: "elysia" },
    ])("rejects invalid AOT configuration before HTTP: %j", async (args) => {
        let calls = 0;
        const { callback } = captureEdgeFunctionsTool({ post: async () => { calls++; } });
        await expect(callback(args)).rejects.toThrow();
        expect(calls).toBe(0);
    });

    test("accepts AOT only for an Elysia deploy from a local path", () => {
        expect(() => validateFunctionAot({
            action: "deploy",
            framework: "elysia",
            path: "./index.ts",
            aot: true,
        })).not.toThrow();
    });

    test("rejects AOT for non-Elysia or inline Function sources", () => {
        expect(() => validateFunctionAot({
            action: "deploy",
            framework: "hono",
            path: "./index.ts",
            aot: true,
        })).toThrow("'--aot' requires 'framework=elysia'");
        expect(() => validateFunctionAot({
            action: "deploy",
            framework: "elysia",
            code: "export default () => new Response('ok')",
            aot: true,
        })).toThrow("'--aot' requires '--path'");
    });

    test("rejects AOT flags outside deploy without touching HTTP", () => {
        expect(() => validateFunctionAot({
            action: "activate",
            framework: "elysia",
            aot: true,
        })).toThrow("'--aot' is only supported for 'deploy'");
    });

    test("scaffolds an API-only SvelteKit Function without HTTP access", async () => {
        const root = mkdtempSync(join(tmpdir(), "supacloud-sveltekit-scaffold-"));
        const target = join(root, "api");
        let requestCount = 0;
        const { callback } = captureEdgeFunctionsTool({
            post: async () => {
                requestCount += 1;
                throw new Error("unexpected HTTP request");
            },
        });
        try {
            const response = await callback({
                action: "scaffold",
                slug: "api",
                framework: "sveltekit-function",
                path: target,
            });
            expect(requestCount).toBe(0);
            expect(JSON.parse(response.content[0].text)).toMatchObject({
                success: true,
                framework: "sveltekit-function",
                path: target,
            });
            expect(await Bun.file(join(target, "vite.config.ts")).text())
                .toContain("sveltekit-adapter");
            expect(await Bun.file(join(target, "src/routes/+server.ts")).text())
                .toContain("export function GET");
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test.each([
        ["elysia", "elysia", "2.0.0-rc.9"],
        ["hono", "hono", "^4.13.5"],
    ] as const)("scaffolds installable %s functions", async (framework, dependency, version) => {
        const root = mkdtempSync(join(tmpdir(), `supacloud-${framework}-scaffold-`));
        const target = join(root, "api");
        const { schema, callback } = captureEdgeFunctionsTool({});
        try {
            const args = parseToolArguments(schema, {
                action: "scaffold",
                slug: "api",
                framework,
                path: target,
            });
            await callback(args);
            expect(JSON.parse(await Bun.file(join(target, "package.json")).text()))
                .toMatchObject({ dependencies: { [dependency]: version } });
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("rejects a deploy receipt that confirms the wrong framework", async () => {
        const { callback } = captureEdgeFunctionsTool({
            post: async () => ({
                ...confirmedFunctionMutation("api"),
                data: {
                    ...confirmedFunctionMutation("api").data,
                    config: {
                        version: "4",
                        verify_jwt: true,
                        framework: "fetch",
                        activation_id: COMMITTED_ACTIVATION_ID,
                    },
                },
            }),
        });

        const response = await callback({
            action: "deploy",
            ref: "proj",
            slug: "api",
            code: "export default () => new Response('ok');",
            framework: "hono",
            "expected-active-version": "3",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });

        expect(JSON.parse(response.content[0].text)).toMatchObject({
            ok: false,
            operation: "edge_functions.deploy",
            error: { code: "OUTCOME_UNKNOWN" },
        });
    });

    test("accepts an exact top-level deploy identity when config omits version", async () => {
        const base = confirmedFunctionMutation("api");
        const { version: _version, ...configWithoutVersion } = base.data.config;
        const { callback } = captureEdgeFunctionsTool({
            post: async () => ({
                ...base,
                data: { ...base.data, config: configWithoutVersion },
            }),
        });

        const response = await callback({
            action: "deploy",
            ref: "proj",
            slug: "api",
            code: "export default () => new Response('ok');",
            "expected-active-version": "3",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });

        expect(JSON.parse(response.content[0].text)).toMatchObject({
            ok: true,
            operation: "edge_functions.deploy",
            project_ref: "proj",
            slug: "api",
            active_version: "4",
            version: "4",
            activation_id: COMMITTED_ACTIVATION_ID,
        });
    });

    test("aborts deploy and check when source contains type suppression directives", async () => {
        let mutationCount = 0;
        const { callback } = captureEdgeFunctionsTool({
            post: async () => { mutationCount += 1; return confirmedFunctionMutation("api"); },
        });

        const checkRes = await callback({
            action: "check",
            code: "// @ts-ignore\nexport default () => new Response('ok');",
        });
        expect(checkRes.content[0].text).toContain("❌ Syntax check failed");
        expect(checkRes.content[0].text).toContain("Vibecoding guardrail violation: Type suppression directive");

        const deployRes = await callback({
            action: "deploy",
            ref: "proj",
            slug: "api",
            code: "/* @ts-nocheck */\nexport default () => new Response('ok');",
            framework: "fetch",
            "expected-active-version": "3",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });
        expect(deployRes.content[0].text).toContain("❌ Deployment aborted. Syntax check failed");
        expect(deployRes.content[0].text).toContain("Vibecoding guardrail violation: Type suppression directive");
        expect(mutationCount).toBe(0);
    });

    test("accepts quoted suppression examples while rejecting actual directive comments", async () => {
        const { callback } = captureEdgeFunctionsTool({});
        for (const example of ["// @ts-ignore", "/* @ts-nocheck */", "// @ts-expect-error"]) {
            const response = await callback({
                action: "check",
                code: `export default () => new Response(${JSON.stringify(example)});`,
            });
            expect(response.content[0].text).toContain("✅ Syntax check passed");
        }
        for (const comment of ["// @ts-expect-error", "/**\n * @ts-ignore\n */"]) {
            const response = await callback({ action: "check", code: `${comment}\nexport default () => new Response('ok');` });
            expect(response.content[0].text).toContain("Vibecoding guardrail violation: Type suppression directive");
        }
    });

    test("parses a bundle file map from a CLI JSON string", () => {
        const { schema } = captureEdgeFunctionsTool({});
        const parsed = parseToolArguments(schema, {
            action: "deploy_bundle",
            ref: "proj",
            slug: "worker",
            files: '{"index.ts":"export default {}","_shared/http.ts":"export const ok = true"}',
        });

        expect(parsed.files).toEqual({
            "index.ts": "export default {}",
            "_shared/http.ts": "export const ok = true",
        });
    });

    test("returns a friendly error for invalid bundle file JSON", () => {
        const { schema } = captureEdgeFunctionsTool({});
        expect(() => parseToolArguments(schema, {
            action: "deploy_bundle",
            ref: "proj",
            slug: "worker",
            files: "{invalid",
        })).toThrow("Invalid files JSON object");
    });

    test("parses background routes from CLI-friendly comma-separated input", () => {
        const { schema } = captureEdgeFunctionsTool({});
        const parsed = parseToolArguments(schema, {
            action: "config",
            ref: "proj",
            slug: "render",
            verify_jwt: false,
            background_routes: "/queue/*,/render/*",
        });

        expect(parsed.background_routes).toEqual(["/queue/*", "/render/*"]);
    });

    test("parses background routes from JSON array input", () => {
        const { schema } = captureEdgeFunctionsTool({});
        const parsed = parseToolArguments(schema, {
            action: "config",
            ref: "proj",
            slug: "render",
            background_routes: '["/queue/*","/render/*"]',
        });

        expect(parsed.background_routes).toEqual(["/queue/*", "/render/*"]);
    });

    test("returns a friendly error for invalid background route JSON", () => {
        const { schema } = captureEdgeFunctionsTool({});
        expect(() => parseToolArguments(schema, {
            action: "config",
            ref: "proj",
            slug: "render",
            background_routes: "[invalid",
        })).toThrow("Invalid background_routes JSON array");
    });

    test("parses execution limits from a CLI JSON string and supports uploads beyond 30MB", () => {
        const { schema } = captureEdgeFunctionsTool({});
        const parsed = parseToolArguments(schema, {
            action: "config",
            ref: "proj",
            slug: "render",
            limits: '{"max_request_body_bytes": 524288000, "max_heap_bytes": 268435456}',
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });
        expect(parsed.limits).toEqual({
            max_request_body_bytes: 524288000,
            max_heap_bytes: 268435456,
        });
    });

    test("returns a friendly error for invalid limits JSON", () => {
        const { schema } = captureEdgeFunctionsTool({});
        expect(() => parseToolArguments(schema, {
            action: "config",
            ref: "proj",
            slug: "render",
            limits: "invalid-json",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        })).toThrow("Invalid limits JSON object");
    });

    test("configures upload size limit via max_body_size_mb shorthand", async () => {
        const calls: Array<{ path: string; body: unknown }> = [];
        const { callback } = captureEdgeFunctionsTool({
            patch: async (path: string, body: unknown) => {
                calls.push({ path, body });
                return {
                    ok: true,
                    status: 200,
                    data: {
                        success: true,
                        project_ref: "proj",
                        slug: "upload",
                        limits: { max_request_body_bytes: 524288000 },
                        verify_jwt: true,
                        background_routes: [],
                        expected_activation_id: EXPECTED_ACTIVATION_ID,
                        activation_id: COMMITTED_ACTIVATION_ID,
                    },
                };
            },
        });

        const result = await callback({
            action: "config",
            ref: "proj",
            slug: "upload",
            max_body_size_mb: 500,
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });

        expect(calls).toEqual([
            {
                path: "/v1/projects/proj/functions/upload/config",
                body: {
                    limits: { max_request_body_bytes: 500 * 1024 * 1024 },
                    expected_activation_id: EXPECTED_ACTIVATION_ID,
                },
            },
        ]);
        expect(JSON.parse(result.content[0].text)).toMatchObject({
            ok: true,
            operation: "edge_functions.config",
            project_ref: "proj",
            slug: "upload",
            limits: { max_request_body_bytes: 524288000 },
            activation_id: COMMITTED_ACTIVATION_ID,
        });
    });

    test("deploys function with max_request_body_bytes limit beyond 30MB", async () => {
        const calls: Array<{ path: string; body: unknown }> = [];
        const { callback } = captureEdgeFunctionsTool({
            post: async (path: string, body: unknown) => {
                calls.push({ path, body });
                return {
                    ok: true,
                    status: 200,
                    data: {
                        success: true,
                        project_ref: "proj",
                        slug: "example-upload",
                        previous_active_version: "absent",
                        version: "1",
                        active_version: "1",
                        expected_activation_id: "legacy",
                        activation_id: COMMITTED_ACTIVATION_ID,
                        config: {
                            version: "1",
                            verify_jwt: true,
                            activation_id: COMMITTED_ACTIVATION_ID,
                            limits: { max_request_body_bytes: 524288000 },
                        },
                    },
                };
            },
        });

        const result = await callback({
            action: "deploy",
            ref: "proj",
            slug: "example-upload",
            code: "export default () => new Response('ok');",
            max_request_body_bytes: 524288000,
            "expected-active-version": "absent",
            "expected-activation-id": "legacy",
        });

        expect(calls[0].body).toMatchObject({
            limits: { max_request_body_bytes: 524288000 },
        });
        expect(JSON.parse(result.content[0].text)).toMatchObject({
            ok: true,
            operation: "edge_functions.deploy",
            project_ref: "proj",
            slug: "example-upload",
            active_version: "1",
            limits: { max_request_body_bytes: 524288000 },
        });
    });

    test("updates Edge Function config through the management API", async () => {
        const calls: Array<{ path: string; body: unknown }> = [];
        const { callback } = captureEdgeFunctionsTool({
            patch: async (path: string, body: unknown) => {
                calls.push({ path, body });
                return {
                    ok: true,
                    status: 200,
                    data: {
                        success: true,
                        project_ref: "proj",
                        slug: "render",
                        verify_jwt: false,
                        background_routes: ["/queue/*"],
                        expected_activation_id: EXPECTED_ACTIVATION_ID,
                        activation_id: COMMITTED_ACTIVATION_ID,
                    },
                };
            },
        });

        const result = await callback({
            action: "config",
            ref: "proj",
            slug: "render",
            verify_jwt: false,
            background_routes: ["/queue/*"],
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });

        expect(calls).toEqual([
            {
                path: "/v1/projects/proj/functions/render/config",
                body: {
                    verify_jwt: false,
                    background_routes: ["/queue/*"],
                    expected_activation_id: EXPECTED_ACTIVATION_ID,
                },
            },
        ]);
        expect(JSON.parse(result.content[0].text)).toMatchObject({
            ok: true,
            operation: "edge_functions.config",
            project_ref: "proj",
            slug: "render",
            activation_id: COMMITTED_ACTIVATION_ID,
        });
    });

    test("projects the Function list without unknown response fields", async () => {
        const unknownFieldSentinel = "function-list-unknown-field-sentinel";
        const functions = [
            {
                slug: "legacy-hook",
                version: 0,
                activation_id: "legacy",
                verify_jwt: true,
                status: "ACTIVE",
                private: unknownFieldSentinel,
            },
            { slug: "example-api", version: 7, activation_id: EXPECTED_ACTIVATION_ID, verify_jwt: true, status: "ACTIVE" },
        ];
        const { callback } = captureEdgeFunctionsTool({
            get: async () => ({ ok: true, status: 200, data: functions }),
        });

        const response = await callback({ action: "list", ref: "proj" });
        const payload = JSON.parse(response.content[0].text);

        expect(response.isError).toBeUndefined();
        expect(payload).toEqual([
            { slug: "legacy-hook", version: 0, activation_id: "legacy", verify_jwt: true, status: "ACTIVE" },
            { slug: "example-api", version: 7, activation_id: EXPECTED_ACTIVATION_ID, verify_jwt: true, status: "ACTIVE" },
        ]);
        expect(payload.map(({ version }: { version: number }) => version)).toEqual([0, 7]);
        expect(response.content[0].text).not.toContain(unknownFieldSentinel);
    });

    test("reads a tombstone Function identity without reflecting unknown config fields", async () => {
        const unknownFieldSentinel = "function-config-unknown-field-sentinel";
        const { callback } = captureEdgeFunctionsTool({
            get: async () => ({
                ok: true,
                status: 200,
                data: {
                    project_ref: "proj",
                    slug: "deleted-hook",
                    active_version: "absent",
                    activation_id: EXPECTED_ACTIVATION_ID,
                    verify_jwt: true,
                    background_routes: [],
                    private: unknownFieldSentinel,
                },
            }),
        });

        const response = await callback({ action: "get_config", ref: "proj", slug: "deleted-hook" });

        expect(JSON.parse(response.content[0].text)).toEqual({
            project_ref: "proj",
            slug: "deleted-hook",
            active_version: "absent",
            verify_jwt: true,
            background_routes: [],
            activation_id: EXPECTED_ACTIVATION_ID,
        });
        expect(response.content[0].text).not.toContain(unknownFieldSentinel);
    });

    test.each([
        ["wrong project", { project_ref: "other" }],
        ["wrong slug", { slug: "other-hook" }],
        ["incoherent absent version", { active_version: "absent", version: "1" }],
        ["invalid activation ID", { activation_id: "legacy-invalid" }],
    ])("rejects a get_config response with %s without reflecting it", async (_label, override) => {
        const { callback } = captureEdgeFunctionsTool({
            get: async () => ({
                ok: true,
                status: 200,
                data: {
                    project_ref: "proj",
                    slug: "hook",
                    active_version: "1",
                    version: "1",
                    activation_id: EXPECTED_ACTIVATION_ID,
                    verify_jwt: true,
                    background_routes: [],
                    private: "get-config-private-sentinel",
                    ...override,
                },
            }),
        });

        const response = await callback({ action: "get_config", ref: "proj", slug: "hook" });
        const payload = JSON.parse(response.content[0].text);

        expect(response.isError).toBe(true);
        expect(payload.error).toEqual({ code: "INVALID_RESPONSE", http_status: 200 });
        expect(response.content[0].text).not.toContain("sentinel");
    });

    test.each([
        ["an object", { slug: "example-api", version: 7, activation_id: EXPECTED_ACTIVATION_ID }],
        ["a non-object entry", ["list-response-sentinel"]],
        ["a missing slug", [{ version: 7, activation_id: EXPECTED_ACTIVATION_ID, private: "list-response-sentinel" }]],
        ["an invalid slug", [{ slug: "../example-api", version: 7, activation_id: EXPECTED_ACTIVATION_ID, private: "list-response-sentinel" }]],
        ["a string version", [{ slug: "example-api", version: "7", activation_id: EXPECTED_ACTIVATION_ID, private: "list-response-sentinel" }]],
        ["a negative version", [{ slug: "example-api", version: -1, activation_id: EXPECTED_ACTIVATION_ID, private: "list-response-sentinel" }]],
        ["a fractional version", [{ slug: "example-api", version: 1.5, activation_id: EXPECTED_ACTIVATION_ID, private: "list-response-sentinel" }]],
        ["an unsafe version", [{ slug: "example-api", version: Number.MAX_SAFE_INTEGER + 1, activation_id: EXPECTED_ACTIVATION_ID, private: "list-response-sentinel" }]],
        ["a missing activation ID", [{ slug: "example-api", version: 7, private: "list-response-sentinel" }]],
        ["a non-canonical activation ID", [{ slug: "example-api", version: 7, activation_id: EXPECTED_ACTIVATION_ID.toUpperCase(), private: "list-response-sentinel" }]],
        ["duplicate slugs", [
            { slug: "example-api", version: 7, activation_id: EXPECTED_ACTIVATION_ID },
            { slug: "example-api", version: 8, activation_id: COMMITTED_ACTIVATION_ID },
        ]],
    ])("rejects a Function list containing %s without reflecting it", async (_label, payload) => {
        const { callback } = captureEdgeFunctionsTool({
            get: async () => ({ ok: true, status: 200, data: payload }),
        });

        const response = await callback({ action: "list", ref: "proj" });

        expect(response.isError).toBe(true);
        expect(response.content[0].text).toBe("❌ Edge Function list response is invalid");
        expect(response.content[0].text).not.toContain("sentinel");
    });

    test("projects an exact Function source object", async () => {
        const { callback } = captureEdgeFunctionsTool({
            get: async () => ({
                ok: true,
                status: 200,
                data: { code: "export default {};", private: "source-response-sentinel" },
            }),
        });

        const response = await callback({ action: "source", ref: "proj", slug: "example-api" });

        expect(response.isError).toBeUndefined();
        expect(JSON.parse(response.content[0].text)).toEqual({ code: "export default {};" });
        expect(response.content[0].text).not.toContain("sentinel");
    });

    test("binds source readback to an immutable version across an active-version ABA", async () => {
        const requestedPaths: string[] = [];
        const activeTransitions = [7];
        let activeVersion = 7;
        const { callback } = captureEdgeFunctionsTool({
            get: async (path: string) => {
                requestedPaths.push(path);
                if (path.endsWith("/versions/7")) {
                    activeVersion = 8;
                    activeTransitions.push(activeVersion);
                    activeVersion = 7;
                    activeTransitions.push(activeVersion);
                    return {
                        ok: true,
                        status: 200,
                        data: {
                            source_code: "export const immutable = 7;",
                            bundle_code: "export const bundled = 7;",
                            private: "source-response-sentinel",
                        },
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    data: [{
                        slug: "example-api",
                        version: activeVersion,
                        activation_id: EXPECTED_ACTIVATION_ID,
                        verify_jwt: true,
                    }],
                };
            },
        });

        const before = await callback({ action: "list", ref: "proj" });
        const source = await callback({ action: "source", ref: "proj", slug: "example-api", version: "7" });
        const after = await callback({ action: "list", ref: "proj" });

        expect(JSON.parse(before.content[0].text)[0].version).toBe(7);
        expect(JSON.parse(source.content[0].text)).toEqual({ code: "export const immutable = 7;" });
        expect(JSON.parse(after.content[0].text)[0].version).toBe(7);
        expect(activeTransitions).toEqual([7, 8, 7]);
        expect(requestedPaths).toEqual([
            "/v1/projects/proj/functions",
            "/v1/projects/proj/functions/example-api/versions/7",
            "/v1/projects/proj/functions",
        ]);
        expect(source.content[0].text).not.toContain("sentinel");
    });

    test("falls back to an immutable Function bundle when original source is unavailable", async () => {
        const { callback } = captureEdgeFunctionsTool({
            get: async () => ({
                ok: true,
                status: 200,
                data: {
                    source_code: null,
                    bundle_code: "export const bundled = 60;",
                    has_source: false,
                    has_bundle: true,
                    private: "version-source-response-sentinel",
                },
            }),
        });

        const response = await callback({
            action: "source",
            ref: "proj",
            slug: "supauth",
            version: "60",
        });

        expect(response.isError).toBeUndefined();
        expect(JSON.parse(response.content[0].text)).toEqual({ code: "export const bundled = 60;" });
        expect(response.content[0].text).not.toContain("sentinel");
    });

    test.each([-1, 0, "0", "01", 1.5, "9007199254740992", true, {}])(
        "rejects invalid immutable source version %j before HTTP dispatch",
        async (version) => {
            let requestCount = 0;
            const { callback } = captureEdgeFunctionsTool({
                get: async () => {
                    requestCount += 1;
                    return { ok: true, status: 200, data: {} };
                },
            });

            await expect(callback({
                action: "source",
                ref: "proj",
                slug: "example-api",
                version,
            })).rejects.toThrow(/- version:|Function version must be a canonical positive safe integer/);
            expect(requestCount).toBe(0);
        },
    );

    test("rejects a malformed immutable source response without reflecting it", async () => {
        const { callback } = captureEdgeFunctionsTool({
            get: async () => ({
                ok: true,
                status: 200,
                data: { code: "wrong-active-source", private: "version-source-response-sentinel" },
            }),
        });

        const response = await callback({ action: "source", ref: "proj", slug: "example-api", version: "7" });

        expect(response.isError).toBe(true);
        expect(response.content[0].text).toBe("❌ Edge Function source response is invalid");
        expect(response.content[0].text).not.toContain("sentinel");
    });

    test.each([
        ["free text", "source-response-sentinel"],
        ["an array", [{ code: "source-response-sentinel" }]],
        ["a missing code field", { private: "source-response-sentinel" }],
        ["a non-string code field", { code: 7, private: "source-response-sentinel" }],
    ])("rejects a Function source response containing %s without reflecting it", async (_label, payload) => {
        const { callback } = captureEdgeFunctionsTool({
            get: async () => ({ ok: true, status: 200, data: payload }),
        });

        const response = await callback({ action: "source", ref: "proj", slug: "example-api" });

        expect(response.isError).toBe(true);
        expect(response.content[0].text).toBe("❌ Edge Function source response is invalid");
        expect(response.content[0].text).not.toContain("sentinel");
    });

    test.each([
        ["list", { action: "list", ref: "../proj" }],
        ["deploy_bundle", {
            action: "deploy_bundle",
            ref: "proj",
            slug: "../hook",
            files: { "index.ts": "export default {}" },
            "expected-active-version": "absent",
            "expected-activation-id": "legacy",
        }],
        ["source", { action: "source", ref: "proj", slug: "../hook" }],
    ])("rejects %s path segments before HTTP dispatch", async (_action, args) => {
        let requestCount = 0;
        const request = async () => {
            requestCount += 1;
            return { ok: true, status: 200, data: {} };
        };
        const { callback } = captureEdgeFunctionsTool({ get: request, post: request });

        await expect(callback(args)).rejects.toThrow("invalid");
        expect(requestCount).toBe(0);
    });

    test.each(["deploy", "deploy_bundle", "activate"])(
        "rejects %s without expected-active-version before HTTP dispatch",
        async (action) => {
            let requestCount = 0;
            const { callback } = captureEdgeFunctionsTool({
                post: async () => {
                    requestCount += 1;
                    return { ok: true, status: 200, data: {} };
                },
            });
            const actionInput = action === "deploy"
                ? { action, ref: "proj", slug: "hook", path: "/definitely/missing.ts" }
                : action === "deploy_bundle"
                    ? { action, ref: "proj", slug: "hook", files: { "index.ts": "export default {}" } }
                    : { action, ref: "proj", slug: "hook", version: "2" };

            await expect(callback(actionInput)).rejects.toThrow(
                ["deploy", "deploy_bundle"].includes(action) ? "--auto-cas" : "--expected-active-version",
            );
            expect(requestCount).toBe(0);
        },
    );

    test.each(["deploy", "deploy_bundle", "config", "activate", "delete"])(
        "rejects %s without expected-activation-id before HTTP dispatch",
        async (action) => {
            let requestCount = 0;
            const request = async () => {
                requestCount += 1;
                return { ok: true, status: 200, data: {} };
            };
            const { callback } = captureEdgeFunctionsTool({
                post: request,
                patch: request,
                delete: request,
            });
            const actionInput = {
                deploy: {
                    action,
                    ref: "proj",
                    slug: "hook",
                    code: "export default {};",
                    "expected-active-version": "1",
                },
                deploy_bundle: {
                    action,
                    ref: "proj",
                    slug: "hook",
                    files: { "index.ts": "export default {};" },
                    "expected-active-version": "1",
                },
                config: { action, ref: "proj", slug: "hook", verify_jwt: true },
                activate: {
                    action,
                    ref: "proj",
                    slug: "hook",
                    version: "2",
                    "expected-active-version": "1",
                },
                delete: { action, ref: "proj", slug: "hook" },
            }[action]!;

            await expect(callback(actionInput)).rejects.toThrow("--expected-activation-id");
            expect(requestCount).toBe(0);
        },
    );

    test.each([
        EXPECTED_ACTIVATION_ID.toUpperCase(),
        "00000000-0000-0000-0000-000000000000",
        "11111111-1111-6111-8111-111111111111",
        "not-a-uuid",
        7,
    ])("rejects invalid expected activation ID %j during argument parsing", (expectedActivationId) => {
        const { schema } = captureEdgeFunctionsTool({});

        expect(() => parseToolArguments(schema, {
            action: "activate",
            ref: "proj",
            slug: "hook",
            version: "2",
            "expected-active-version": "1",
            "expected-activation-id": expectedActivationId,
        })).toThrow("Invalid arguments");
    });

    test.each([-1, "-1", "01", "9007199254740992"])(
        "rejects invalid expected active version %j during argument parsing",
        (expectedActiveVersion) => {
            const { schema } = captureEdgeFunctionsTool({});
            expect(() => parseToolArguments(schema, {
                action: "activate",
                ref: "proj",
                slug: "hook",
                version: "2",
                "expected-active-version": expectedActiveVersion,
            })).toThrow("Invalid arguments");
        },
    );

    test.each([-1, "-1", "01", "9007199254740992", true, {}])(
        "rejects direct invalid expected active version %j before HTTP dispatch",
        async (expectedActiveVersion) => {
            let requestCount = 0;
            const { callback } = captureEdgeFunctionsTool({
                post: async () => {
                    requestCount += 1;
                    return { ok: true, status: 200, data: {} };
                },
            });

            await expect(callback({
                action: "deploy_bundle",
                ref: "proj",
                slug: "hook",
                files: { "index.ts": "export default {}" },
                "expected-active-version": expectedActiveVersion,
            })).rejects.toThrow(/expected-active-version:|Expected active version must be a canonical non-negative safe integer/);
            expect(requestCount).toBe(0);
        },
    );

    test("uploads verified prebundled bytes without minify or local bundling fields", async () => {
        const directory = mkdtempSync(join(tmpdir(), "supacloud-prebundled-cli-"));
        const bundlePath = join(directory, "example-api.js");
        const code = "export default { fetch: () => new Response('精确字节') };\r\n";
        const expectedSha256 = createHash("sha256").update(code).digest("hex");
        writeFileSync(bundlePath, code);
        let requestBody: Record<string, unknown> | undefined;
        const { callback } = captureEdgeFunctionsTool({
            post: async (_path: string, body: Record<string, unknown>) => {
                requestBody = body;
                return {
                    ok: true,
                    status: 200,
                    data: {
                        success: true,
                        project_ref: "proj",
                        slug: "example-api",
                        previous_active_version: "3",
                        expected_activation_id: EXPECTED_ACTIVATION_ID,
                        activation_id: COMMITTED_ACTIVATION_ID,
                        active_version: "4",
                        version: "4",
                        config: {
                            version: "4",
                            verify_jwt: true,
                            activation_id: COMMITTED_ACTIVATION_ID,
                        },
                    },
                };
            },
        });

        try {
            const response = await callback({
                action: "deploy",
                ref: "proj",
                slug: "example-api",
                "prebundled-path": bundlePath,
                "expected-sha256": expectedSha256,
                "expected-active-version": "3",
                "expected-activation-id": EXPECTED_ACTIVATION_ID,
            });

            expect(requestBody).toEqual({
                code,
                prebundled: true,
                expected_sha256: expectedSha256,
                expected_active_version: "3",
                expected_activation_id: EXPECTED_ACTIVATION_ID,
            });
            expect(JSON.parse(response.content[0].text)).toMatchObject({
                ok: true,
                operation: "edge_functions.deploy",
                active_version: "4",
            });
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test.each([
        [undefined, undefined],
        [true, ["pgredis", "project_api"]],
    ] as const)("deploys a new Function with a scoped database secret (project_api=%j)", async (projectApi, bindings) => {
        const code = "export default { fetch: () => new Response('ok') };";
        const { schema, callback } = captureEdgeFunctionsTool({
            post: async (_path: string, body: Record<string, unknown>) => {
                expect(body.capabilities).toEqual({
                    secrets: ["APP_ORDERS_DATABASE_URL"],
                    ...(bindings ? { bindings } : {}),
                });
                const receipt = confirmedFunctionMutation("orders");
                return {
                    ...receipt,
                    data: {
                        ...receipt.data,
                        previous_active_version: "absent",
                        expected_activation_id: "legacy",
                        config: { ...receipt.data.config, capabilities: body.capabilities },
                    },
                };
            },
        });
        const response = await callback(parseToolArguments(schema, {
            action: "deploy",
            ref: "proj",
            slug: "orders",
            code,
            "expected-active-version": "absent",
            "expected-activation-id": "legacy",
            "database-secret": "APP_ORDERS_DATABASE_URL",
            ...(projectApi === undefined ? {} : { "project-api": projectApi }),
        }));
        expect(JSON.parse(response.content[0].text)).toMatchObject({ ok: true, active_version: "4" });
    });

    test("adds a database secret to the observed Function policy without dropping unrelated restrictions", async () => {
        const receipt = confirmedFunctionMutation("orders");
        const policy = {
            secrets: ["ORDERS_ISSUER"],
            outbound_hosts: ["id.example.com"],
            bindings: ["project_api"],
            background: false,
        };
        const { callback } = captureEdgeFunctionsTool({
            get: async (path: string) => {
                expect(path).toBe("/v1/projects/proj/functions/orders/config");
                return {
                    ok: true,
                    data: {
                        project_ref: "proj", slug: "orders", active_version: "3", version: "3",
                        activation_id: EXPECTED_ACTIVATION_ID, verify_jwt: true, background_routes: [],
                        capabilities: policy,
                    },
                };
            },
            post: async (_path: string, body: Record<string, unknown>) => {
                expect(body.capabilities).toEqual({
                    ...policy, secrets: ["ORDERS_ISSUER", "APP_ORDERS_DATABASE_URL"], bindings: [],
                });
                expect(body.expected_activation_id).toBe(EXPECTED_ACTIVATION_ID);
                return { ...receipt, data: { ...receipt.data, config: { ...receipt.data.config, capabilities: body.capabilities } } };
            },
        });
        const response = await callback({
            action: "deploy",
            ref: "proj",
            slug: "orders",
            code: "export default { fetch: () => new Response('ok') };",
            "expected-active-version": "3",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
            "database-secret": "APP_ORDERS_DATABASE_URL",
            "project-api": false,
        });
        expect(JSON.parse(response.content[0].text)).toMatchObject({ ok: true, active_version: "4" });
    });

    test("does not deploy if the Function activation changed before reading database binding defaults", async () => {
        const { callback } = captureEdgeFunctionsTool({
            get: async () => ({
                ok: true,
                data: {
                    project_ref: "proj", slug: "orders", active_version: "3", version: "3",
                    activation_id: COMMITTED_ACTIVATION_ID, verify_jwt: true, background_routes: [],
                },
            }),
        });
        await expect(callback({
            action: "deploy", ref: "proj", slug: "orders",
            "expected-active-version": "3", "expected-activation-id": EXPECTED_ACTIVATION_ID,
            "database-secret": "APP_ORDERS_DATABASE_URL",
        })).rejects.toThrow("Function activation changed");
    });

    test("rejects a URL as a database secret without including its value in the error", async () => {
        const { callback } = captureEdgeFunctionsTool({});
        const url = "postgresql://user:password@localhost/app";
        await expect(callback({ action: "deploy", "database-secret": url }))
            .rejects.toThrow(/^'--database-secret' expects an APP_\*_DATABASE_URL secret name \(max 64 characters\), not a connection string$/);
        await expect(callback({ action: "deploy", "project-api": true }))
            .rejects.toThrow("'--project-api' requires '--database-secret'");
        await expect(callback({ action: "deploy_manifest", "database-secret": "APP_ORDERS_DATABASE_URL" }))
            .rejects.toThrow("'--database-secret' is not supported for 'deploy_manifest'");
    });

    test("uploads a self-contained multi-file bundle directory without node_modules", async () => {
        const directory = mkdtempSync(join(tmpdir(), "supacloud-bundle-dir-"));
        mkdirSync(join(directory, "admin-console", "build"), { recursive: true });
        writeFileSync(join(directory, "index.ts"), "export default {};\n");
        writeFileSync(join(directory, "admin-console", "build", "index.html"), "<!doctype html>\n");
        let requestBody: Record<string, unknown> | undefined;
        const { callback } = captureEdgeFunctionsTool({
            post: async (_path: string, body: Record<string, unknown>) => {
                requestBody = body;
                return confirmedFunctionMutation("supauth");
            },
        });

        try {
            await callback({
                action: "deploy_bundle",
                ref: "proj",
                slug: "supauth",
                "bundle-dir": directory,
                entrypoint: "index.ts",
                "expected-active-version": "3",
                "expected-activation-id": EXPECTED_ACTIVATION_ID,
            });
            expect(requestBody).toMatchObject({
                files: {
                    "index.ts": "export default {};\n",
                    "admin-console/build/index.html": "<!doctype html>\n",
                },
                entrypoint: "index.ts",
            });
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test.each(["node_modules", ".git", "._metadata"])(
        "rejects forbidden bundle directory entry %s before HTTP dispatch",
        async (entryName) => {
            const directory = mkdtempSync(join(tmpdir(), "supacloud-forbidden-bundle-dir-"));
            const entryPath = join(directory, entryName);
            if (entryName.startsWith(".")) writeFileSync(entryPath, "forbidden");
            else {
                mkdirSync(entryPath);
                writeFileSync(join(entryPath, "dependency.js"), "forbidden");
            }
            let requestCount = 0;
            const { callback } = captureEdgeFunctionsTool({
                post: async () => {
                    requestCount += 1;
                    return confirmedFunctionMutation("supauth");
                },
            });

            try {
                await expect(callback({
                    action: "deploy_bundle",
                    ref: "proj",
                    slug: "supauth",
                    "bundle-dir": directory,
                    "expected-active-version": "3",
                    "expected-activation-id": EXPECTED_ACTIVATION_ID,
                })).rejects.toThrow("forbidden path");
                expect(requestCount).toBe(0);
            } finally {
                rmSync(directory, { recursive: true, force: true });
            }
        },
    );

    test("rejects symlinks in a bundle directory before HTTP dispatch", async () => {
        const directory = mkdtempSync(join(tmpdir(), "supacloud-symlink-bundle-dir-"));
        const target = join(directory, "target.ts");
        writeFileSync(target, "export default {};\n");
        symlinkSync(target, join(directory, "index.ts"));
        const { callback } = captureEdgeFunctionsTool({ post: async () => confirmedFunctionMutation("supauth") });

        try {
            await expect(callback({
                action: "deploy_bundle",
                ref: "proj",
                slug: "supauth",
                "bundle-dir": directory,
                "expected-active-version": "3",
                "expected-activation-id": EXPECTED_ACTIVATION_ID,
            })).rejects.toThrow("must not contain symlinks");
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("rejects a prebundled file replaced after caller hashing before HTTP dispatch", async () => {
        const directory = mkdtempSync(join(tmpdir(), "supacloud-prebundled-replaced-"));
        const bundlePath = join(directory, "example-api.js");
        const approvedCode = "export default { fetch: () => new Response('approved') };\n";
        const expectedSha256 = createHash("sha256").update(approvedCode).digest("hex");
        writeFileSync(bundlePath, "export default { fetch: () => new Response('replaced') };\n");
        let requestCount = 0;
        const { callback } = captureEdgeFunctionsTool({
            post: async () => {
                requestCount += 1;
                return { ok: true, status: 200, data: {} };
            },
        });

        try {
            await expect(callback({
                action: "deploy",
                ref: "proj",
                slug: "example-api",
                "prebundled-path": bundlePath,
                "expected-sha256": expectedSha256,
                "expected-active-version": "absent",
                "expected-activation-id": "legacy",
            })).rejects.toThrow("SHA-256 does not match");
            expect(requestCount).toBe(0);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("rejects invalid UTF-8 and non-regular prebundled inputs before HTTP dispatch", async () => {
        const directory = mkdtempSync(join(tmpdir(), "supacloud-prebundled-invalid-"));
        const invalidUtf8Path = join(directory, "invalid.js");
        const nestedDirectory = join(directory, "directory.js");
        const invalidUtf8 = Buffer.from([0xc3, 0x28]);
        writeFileSync(invalidUtf8Path, invalidUtf8);
        mkdirSync(nestedDirectory);
        let requestCount = 0;
        const { callback } = captureEdgeFunctionsTool({
            post: async () => {
                requestCount += 1;
                return { ok: true, status: 200, data: {} };
            },
        });

        try {
            await expect(callback({
                action: "deploy",
                ref: "proj",
                slug: "example-api",
                "prebundled-path": invalidUtf8Path,
                "expected-sha256": createHash("sha256").update(invalidUtf8).digest("hex"),
                "expected-active-version": "absent",
                "expected-activation-id": "legacy",
            })).rejects.toThrow("valid UTF-8");
            await expect(callback({
                action: "deploy",
                ref: "proj",
                slug: "example-api",
                "prebundled-path": nestedDirectory,
                "expected-sha256": "0".repeat(64),
                "expected-active-version": "absent",
                "expected-activation-id": "legacy",
            })).rejects.toThrow("regular file");
            expect(requestCount).toBe(0);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test.each([
        ["code and path", { code: "export default {};", path: "function.ts" }],
        ["path and prebundled path", { path: "function.ts", "prebundled-path": "bundle.js", "expected-sha256": "0".repeat(64) }],
        ["prebundled path without hash", { "prebundled-path": "bundle.js" }],
        ["hash without prebundled path", { code: "export default {};", "expected-sha256": "0".repeat(64) }],
        ["prebundled path with minify", { "prebundled-path": "bundle.js", "expected-sha256": "0".repeat(64), minify: false }],
    ])("rejects %s before HTTP dispatch", async (_label, deploymentInput) => {
        let requestCount = 0;
        const { callback } = captureEdgeFunctionsTool({
            post: async () => {
                requestCount += 1;
                return { ok: true, status: 200, data: {} };
            },
        });

        await expect(callback({
            action: "deploy",
            ref: "proj",
            slug: "example-api",
            "expected-active-version": "absent",
            "expected-activation-id": "legacy",
            ...deploymentInput,
        })).rejects.toThrow();
        expect(requestCount).toBe(0);
    });

    test.each([0, "0"])(
        "deploys over legacy active version %j with a confirmed CAS receipt",
        async (expectedActiveVersion) => {
            const calls: Array<{ path: string; body: unknown }> = [];
            const { callback, schema } = captureEdgeFunctionsTool({
                post: async (path: string, body: unknown) => {
                    calls.push({ path, body });
                    return {
                        ok: true,
                        status: 200,
                        data: {
                            success: true,
                            project_ref: "proj",
                            slug: "legacy-hook",
                            previous_active_version: "0",
                            expected_activation_id: "legacy",
                            activation_id: COMMITTED_ACTIVATION_ID,
                            active_version: "1",
                            version: "1",
                            config: {
                                version: "1",
                                verify_jwt: true,
                                activation_id: COMMITTED_ACTIVATION_ID,
                            },
                        },
                    };
                },
            });
            const args = parseToolArguments(schema, {
                action: "deploy_bundle",
                ref: "proj",
                slug: "legacy-hook",
                files: { "index.ts": "export default {}" },
                "expected-active-version": expectedActiveVersion,
                "expected-activation-id": "legacy",
            });

            const response = await callback(args);

            expect(calls).toEqual([{
                path: "/v1/projects/proj/functions/legacy-hook/bundle",
                body: {
                    files: { "index.ts": "export default {}" },
                    entrypoint: undefined,
                    minify: undefined,
                    expected_active_version: "0",
                    expected_activation_id: "legacy",
                },
            }]);
            expect(JSON.parse(response.content[0].text)).toMatchObject({
                ok: true,
                previous_active_version: "0",
                active_version: "1",
            });
        },
    );

    test("sends bundle config inline without a follow-up PATCH", async () => {
        const calls: Array<{ method: string; path: string; body: unknown }> = [];
        const { callback } = captureEdgeFunctionsTool({
            post: async (path: string, body: unknown) => {
                calls.push({ method: "post", path, body });
                return {
                    ok: true,
                    status: 200,
                    data: {
                        success: true,
                        project_ref: "proj",
                        slug: "worker",
                        previous_active_version: "absent",
                        expected_activation_id: "legacy",
                        activation_id: COMMITTED_ACTIVATION_ID,
                        active_version: "1",
                        version: "1",
                        config: {
                            version: "1",
                            verify_jwt: true,
                            background_routes: ["/work/*"],
                            activation_id: COMMITTED_ACTIVATION_ID,
                        },
                    },
                };
            },
        });

        const result = await callback({
            action: "deploy_bundle",
            ref: "proj",
            slug: "worker",
            files: { "index.ts": "export default {}" },
            verify_jwt: true,
            background_routes: ["/work/*"],
            "expected-active-version": "absent",
            "expected-activation-id": "legacy",
        });

        expect(calls).toEqual([
            {
                method: "post",
                path: "/v1/projects/proj/functions/worker/bundle",
                body: {
                    files: { "index.ts": "export default {}" },
                    entrypoint: undefined,
                    minify: undefined,
                    expected_active_version: "absent",
                    expected_activation_id: "legacy",
                    verify_jwt: true,
                    background_routes: ["/work/*"],
                },
            },
        ]);
        expect(JSON.parse(result.content[0].text)).toMatchObject({
            ok: true,
            operation: "edge_functions.deploy_bundle",
            project_ref: "proj",
            slug: "worker",
            previous_active_version: "absent",
            active_version: "1",
        });
    });

    test("sends single-file config inline without a follow-up PATCH", async () => {
        const calls: Array<{ method: string; path: string; body: unknown }> = [];
        const { callback } = captureEdgeFunctionsTool({
            post: async (path: string, body: unknown) => {
                calls.push({ method: "post", path, body });
                return {
                    ok: true,
                    status: 200,
                    data: {
                        success: true,
                        project_ref: "proj",
                        slug: "public-hook",
                        previous_active_version: "3",
                        expected_activation_id: EXPECTED_ACTIVATION_ID,
                        activation_id: COMMITTED_ACTIVATION_ID,
                        active_version: "4",
                        version: "4",
                        config: {
                            version: "4",
                            verify_jwt: false,
                            activation_id: COMMITTED_ACTIVATION_ID,
                        },
                    },
                };
            },
        });

        const result = await callback({
            action: "deploy",
            ref: "proj",
            slug: "public-hook",
            code: "export default { fetch: () => new Response('ok') }",
            verify_jwt: false,
            "expected-active-version": "3",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });

        expect(calls).toEqual([{
            method: "post",
            path: "/v1/projects/proj/functions/public-hook",
            body: {
                code: "export default { fetch: () => new Response('ok') }",
                minify: undefined,
                expected_active_version: "3",
                expected_activation_id: EXPECTED_ACTIVATION_ID,
                verify_jwt: false,
            },
        }]);
        expect(JSON.parse(result.content[0].text)).toMatchObject({
            ok: true,
            operation: "edge_functions.deploy",
            project_ref: "proj",
            slug: "public-hook",
            previous_active_version: "3",
            active_version: "4",
        });
    });

    test("rejects an unconfirmed bundle policy without a follow-up PATCH", async () => {
        const calls: Array<{ method: string; path: string; body: unknown }> = [];
        const { callback } = captureEdgeFunctionsTool({
            post: async (path: string, body: unknown) => {
                calls.push({ method: "post", path, body });
                return { ok: true, status: 200, data: { success: true } };
            },
            patch: async (path: string, body: unknown) => {
                calls.push({ method: "patch", path, body });
                throw new Error("deploy must not patch policy after activation");
            },
        });

        const response = await callback({
            action: "deploy_bundle",
            ref: "proj",
            slug: "legacy-hook",
            files: { "index.ts": "export default {}" },
            verify_jwt: false,
            "expected-active-version": "1",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });

        expect(calls.map(({ method, path }) => ({ method, path }))).toEqual([
            { method: "post", path: "/v1/projects/proj/functions/legacy-hook/bundle" },
        ]);
        expect(response.isError).toBe(true);
        expect(JSON.parse(response.content[0].text).error).toEqual({
            code: "OUTCOME_UNKNOWN",
            http_status: 200,
        });
    });

    test("rejects a mismatched single-file policy without a follow-up PATCH", async () => {
        const calls: Array<{ method: string; path: string }> = [];
        const { callback } = captureEdgeFunctionsTool({
            post: async (path: string) => {
                calls.push({ method: "post", path });
                return { ok: true, status: 200, data: { success: true, verify_jwt: true } };
            },
            patch: async (path: string) => {
                calls.push({ method: "patch", path });
                throw new Error("deploy must not patch policy after activation");
            },
        });

        const response = await callback({
            action: "deploy",
            ref: "proj",
            slug: "public-hook-mismatch",
            code: "export default { fetch: () => new Response('ok') }",
            verify_jwt: false,
            "expected-active-version": "1",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });

        expect(calls).toEqual([
            { method: "post", path: "/v1/projects/proj/functions/public-hook-mismatch" },
        ]);
        expect(response.isError).toBe(true);
        expect(JSON.parse(response.content[0].text).error).toEqual({
            code: "OUTCOME_UNKNOWN",
            http_status: 200,
        });
    });

    test("rejects version zero in a deploy receipt", async () => {
        const { callback } = captureEdgeFunctionsTool({
            post: async () => ({
                ok: true,
                status: 200,
                data: {
                    success: true,
                    project_ref: "proj",
                    slug: "public-hook",
                    previous_active_version: "absent",
                    expected_activation_id: "legacy",
                    activation_id: COMMITTED_ACTIVATION_ID,
                    active_version: "0",
                    version: "0",
                    config: {
                        version: "0",
                        verify_jwt: true,
                        activation_id: COMMITTED_ACTIVATION_ID,
                    },
                },
            }),
        });

        const response = await callback({
            action: "deploy_bundle",
            ref: "proj",
            slug: "public-hook",
            files: { "index.ts": "export default {}" },
            "expected-active-version": "absent",
            "expected-activation-id": "legacy",
        });

        expect(response.isError).toBe(true);
        expect(JSON.parse(response.content[0].text).error).toEqual({
            code: "OUTCOME_UNKNOWN",
            http_status: 200,
        });
    });

    test.each([
        ["a missing expected activation ID", {
            success: true,
            project_ref: "proj",
            slug: "public-hook",
            previous_active_version: "1",
            activation_id: COMMITTED_ACTIVATION_ID,
            active_version: "2",
            version: "2",
            config: { version: "2", verify_jwt: true, activation_id: COMMITTED_ACTIVATION_ID },
        }],
        ["a mismatched expected activation ID", {
            success: true,
            project_ref: "proj",
            slug: "public-hook",
            previous_active_version: "1",
            expected_activation_id: "legacy",
            activation_id: COMMITTED_ACTIVATION_ID,
            active_version: "2",
            version: "2",
            config: { version: "2", verify_jwt: true, activation_id: COMMITTED_ACTIVATION_ID },
        }],
        ["a legacy committed activation ID", {
            success: true,
            project_ref: "proj",
            slug: "public-hook",
            previous_active_version: "1",
            expected_activation_id: EXPECTED_ACTIVATION_ID,
            activation_id: "legacy",
            active_version: "2",
            version: "2",
            config: { version: "2", verify_jwt: true, activation_id: "legacy" },
        }],
        ["a mismatched config activation ID", {
            success: true,
            project_ref: "proj",
            slug: "public-hook",
            previous_active_version: "1",
            expected_activation_id: EXPECTED_ACTIVATION_ID,
            activation_id: COMMITTED_ACTIVATION_ID,
            active_version: "2",
            version: "2",
            config: { version: "2", verify_jwt: true, activation_id: EXPECTED_ACTIVATION_ID },
        }],
    ])("rejects a successful mutation receipt containing %s", async (_label, data) => {
        const { callback } = captureEdgeFunctionsTool({
            post: async () => ({ ok: true, status: 200, data }),
        });

        const response = await callback({
            action: "deploy_bundle",
            ref: "proj",
            slug: "public-hook",
            files: { "index.ts": "export default {}" },
            "expected-active-version": "1",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });

        expect(response.isError).toBe(true);
        expect(JSON.parse(response.content[0].text).error).toEqual({
            code: "OUTCOME_UNKNOWN",
            http_status: 200,
        });
    });

    test("sends and binds the expected activation ID when deleting a Function", async () => {
        const calls: Array<{ path: string; body: unknown }> = [];
        const { callback } = captureEdgeFunctionsTool({
            delete: async (path: string, body: unknown) => {
                calls.push({ path, body });
                return {
                    ok: true,
                    status: 200,
                    data: {
                        success: true,
                        project_ref: "proj",
                        slug: "public-hook",
                        expected_activation_id: EXPECTED_ACTIVATION_ID,
                        activation_id: COMMITTED_ACTIVATION_ID,
                        previous_active_version: "4",
                        active_version: "absent",
                        config: {
                            verify_jwt: true,
                            activation_id: COMMITTED_ACTIVATION_ID,
                        },
                    },
                };
            },
        });

        const response = await callback({
            action: "delete",
            ref: "proj",
            slug: "public-hook",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });

        expect(calls).toEqual([{
            path: "/v1/projects/proj/functions/public-hook",
            body: { expected_activation_id: EXPECTED_ACTIVATION_ID },
        }]);
        expect(response.isError).toBeUndefined();
        expect(JSON.parse(response.content[0].text)).toMatchObject({
            ok: true,
            operation: "edge_functions.delete",
            activation_id: COMMITTED_ACTIVATION_ID,
            active_version: "absent",
        });
    });

    test.each(["config", "delete"])(
        "fails %s closed when the bounded mutation response cannot prove the outcome",
        async (action) => {
            const responseSentinel = `${action}-private-response-sentinel`;
            const mutationFailure = {
                ok: false,
                status: 200,
                data: { error: responseSentinel },
                responseReadError: true,
            };
            const { callback } = captureEdgeFunctionsTool({
                patchReleaseMutation: async () => mutationFailure,
                deleteReleaseMutation: async () => mutationFailure,
            });
            const args = action === "config"
                ? {
                    action,
                    ref: "proj",
                    slug: "hook",
                    verify_jwt: false,
                    "expected-activation-id": EXPECTED_ACTIVATION_ID,
                }
                : {
                    action,
                    ref: "proj",
                    slug: "hook",
                    "expected-activation-id": EXPECTED_ACTIVATION_ID,
                };

            const response = await callback(args);
            const payload = JSON.parse(response.content[0].text);

            expect(response.isError).toBe(true);
            expect(payload.error).toEqual({ code: "OUTCOME_UNKNOWN", http_status: 200 });
            expect(response.content[0].text).not.toContain(responseSentinel);
        },
    );

    test("rejects legacy Function version zero before activation dispatch", async () => {
        let requestCount = 0;
        const { callback } = captureEdgeFunctionsTool({
            post: async () => {
                requestCount += 1;
                return { ok: true, status: 200, data: {} };
            },
        });

        await expect(callback({
            action: "activate",
            ref: "proj",
            slug: "public-hook",
            version: 0,
            "expected-active-version": 2,
        })).rejects.toThrow("- version:");
        expect(requestCount).toBe(0);
    });

    test.each([
        ["zero", 0],
        ["a negative", -1],
        ["a fractional", 1.5],
        ["an unsafe integer", "9007199254740992"],
    ])("rejects %s Function version before dispatch", async (_label, version) => {
        const { schema } = captureEdgeFunctionsTool({});

        expect(() => parseToolArguments(schema, {
            action: "activate",
            ref: "proj",
            slug: "public-hook",
            version,
        })).toThrow("Invalid arguments");
    });

    test("routes every release-control Function mutation through the bounded response transport", async () => {
        const releaseMutationPaths: string[] = [];
        const releaseMutationTimeouts: Array<number | undefined> = [];
        let ordinaryPostCount = 0;
        const { callback } = captureEdgeFunctionsTool({
            post: async () => {
                ordinaryPostCount += 1;
                throw new Error("release mutation used the ordinary POST reader");
            },
            postReleaseMutation: async (
                path: string,
                body: Record<string, unknown>,
                options?: { timeoutMs?: number },
            ) => {
                releaseMutationPaths.push(path);
                releaseMutationTimeouts.push(options?.timeoutMs);
                const slug = path.split("/functions/")[1].split("/")[0];
                const previousActiveVersion = String(body.expected_active_version);
                const expectedActivationId = String(body.expected_activation_id);
                const activeVersion = { single: "2", bundle: "3", restore: "1" }[slug];
                return {
                    ok: true,
                    status: 200,
                    data: {
                        success: true,
                        project_ref: "proj",
                        slug,
                        previous_active_version: previousActiveVersion,
                        expected_activation_id: expectedActivationId,
                        activation_id: COMMITTED_ACTIVATION_ID,
                        active_version: activeVersion,
                        version: activeVersion,
                        config: {
                            version: activeVersion,
                            verify_jwt: true,
                            activation_id: COMMITTED_ACTIVATION_ID,
                        },
                    },
                };
            },
        });

        const mutations = [
            {
                action: "deploy",
                ref: "proj",
                slug: "single",
                code: "export default {};",
                "expected-active-version": "1",
                "expected-activation-id": EXPECTED_ACTIVATION_ID,
            },
            {
                action: "deploy_bundle",
                ref: "proj",
                slug: "bundle",
                files: { "index.ts": "export default {};" },
                "expected-active-version": "2",
                "expected-activation-id": EXPECTED_ACTIVATION_ID,
            },
            {
                action: "activate",
                ref: "proj",
                slug: "restore",
                version: "1",
                "expected-active-version": "3",
                "expected-activation-id": EXPECTED_ACTIVATION_ID,
            },
        ];
        const responses = [];
        for (const mutation of mutations) responses.push(await callback(mutation));

        expect(responses.every((response) => response.isError !== true)).toBe(true);
        expect(ordinaryPostCount).toBe(0);
        expect(releaseMutationPaths).toEqual([
            "/v1/projects/proj/functions/single",
            "/v1/projects/proj/functions/bundle/bundle",
            "/v1/projects/proj/functions/restore/versions/1/activate",
        ]);
        expect(releaseMutationTimeouts).toEqual([300_000, 300_000, undefined]);
    });

    test.each([
        ["HTTP 503 after possible commit", { ok: false, status: 503, data: { error: "private-server-detail" } }, "OUTCOME_UNKNOWN", 503],
        ["HTTP 408 after possible commit", { ok: false, status: 408, data: { error: "private-server-detail" } }, "OUTCOME_UNKNOWN", 408],
        ["explicit HTTP rejection", { ok: false, status: 409, data: { error: "private-server-detail" } }, "HTTP_ERROR", 409],
        ["response read failure after HTTP 409", {
            ok: false,
            status: 409,
            data: { error: "private-server-detail" },
            responseReadError: true,
        }, "OUTCOME_UNKNOWN", 409],
        ["transport failure", {
            ok: false,
            status: 500,
            data: { error: "private-server-detail" },
            transportError: true,
        }, "OUTCOME_UNKNOWN", null],
        ["malformed success", {
            ok: true,
            status: 200,
            data: { success: true, version: "5" },
        }, "OUTCOME_UNKNOWN", 200],
    ])("fails Function activation closed for %s without echoing response data", async (
        _label,
        activation,
        expectedCode,
        expectedStatus,
    ) => {
        const { callback } = captureEdgeFunctionsTool({ post: async () => activation });

        const response = await callback({
            action: "activate",
            ref: "proj",
            slug: "hook",
            version: "5",
            "expected-active-version": "4",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        });
        const payload = JSON.parse(response.content[0].text);

        expect(response.isError).toBe(true);
        expect(payload.error).toEqual({ code: expectedCode, http_status: expectedStatus });
        expect(response.content[0].text).not.toContain("private-server-detail");
    });

    test("rejects activate-only policy flags before HTTP dispatch", async () => {
        let requestCount = 0;
        const { callback } = captureEdgeFunctionsTool({
            post: async () => {
                requestCount += 1;
                return { ok: true, status: 200, data: {} };
            },
        });

        await expect(callback({
            action: "activate",
            ref: "proj",
            slug: "hook",
            version: "5",
            verify_jwt: false,
            "expected-active-version": "4",
            "expected-activation-id": EXPECTED_ACTIVATION_ID,
        })).rejects.toThrow("not supported for 'activate'");
        expect(requestCount).toBe(0);
    });

    test("rejects activate path before any local bundle or HTTP work", async () => {
        let requestCount = 0;
        const { callback } = captureEdgeFunctionsTool({
            post: async () => {
                requestCount += 1;
                return { ok: true, status: 200, data: {} };
            },
        });

        await expect(callback({
            action: "activate",
            ref: "proj",
            slug: "hook",
            version: "5",
            path: "/definitely/not/exist/private-source.ts",
        })).rejects.toThrow("'path' is not supported for 'activate'");
        expect(requestCount).toBe(0);
    });

    test("blocks activate in read-only mode before handler validation or HTTP dispatch", async () => {
        let requestCount = 0;
        const { callback } = captureEdgeFunctionsTool({
            post: async () => {
                requestCount += 1;
                return { ok: true, status: 200, data: {} };
            },
        }, { readOnly: true });

        const response = await callback({
            action: "activate",
            ref: "../unsafe-ref",
            slug: "../unsafe-slug",
            version: 1,
            path: "/definitely/not/exist/private-source.ts",
        });

        expect(response.isError).toBe(true);
        expect(response.content[0].text).toContain("read-only");
        expect(requestCount).toBe(0);
    });
});

describe("secrets CLI tool", () => {
    test("fails closed without echoing the response body when listing secrets fails", async () => {
        const responseBodySentinel = "server-secret-shaped-error-sentinel";
        const { callback } = captureSecretsTool({
            get: async () => ({
                ok: false,
                status: 503,
                data: { error: responseBodySentinel },
            }),
        });

        const response = await callback({ action: "list", ref: "proj" });

        expect(response.content[0].text).toBe("❌ Failed (503)");
        expect(response.content[0].text).not.toContain(responseBodySentinel);
    });

    test("projects valid masked secret lists without unknown response fields", async () => {
        const unknownFieldSentinel = "unknown-field-secret-sentinel";
        const { callback } = captureSecretsTool({
            get: async () => ({
                ok: true,
                status: 200,
                data: [
                    { name: "API_KEY", value: "********", internal: unknownFieldSentinel },
                    { name: "WEBHOOK_SECRET", value: "********" },
                ],
            }),
        });

        const response = await callback({ action: "list", ref: "proj" });

        expect(JSON.parse(response.content[0].text)).toEqual([
            { name: "API_KEY", value: "********" },
            { name: "WEBHOOK_SECRET", value: "********" },
        ]);
        expect(response.content[0].text).not.toContain(unknownFieldSentinel);
    });

    test.each([
        ["free text", "list-free-text-secret-sentinel"],
        ["object", { error: "list-object-secret-sentinel" }],
        ["plaintext value", [{ name: "API_KEY", value: "plaintext-secret-sentinel" }]],
        ["non-string name", [{ name: 7, value: "********", leak: "non-string-name-sentinel" }]],
        ["dangerous name", [{ name: "API-KEY", value: "********", leak: "dangerous-name-sentinel" }]],
        ["duplicate name", [
            { name: "API_KEY", value: "********" },
            { name: "API_KEY", value: "********", leak: "duplicate-name-sentinel" },
        ]],
        ["too many entries", Array.from({ length: 1025 }, (_, index) => ({
            name: `KEY_${index}`,
            value: "********",
            leak: index === 0 ? "too-many-entries-sentinel" : undefined,
        }))],
        ["oversized response", [{
            name: "API_KEY",
            value: "********",
            leak: `oversized-list-sentinel-${"x".repeat(1024 * 1024)}`,
        }]],
    ])("rejects a 2xx %s secret list without reflecting it", async (_label, payload) => {
        const { callback } = captureSecretsTool({
            get: async () => ({ ok: true, status: 200, data: payload }),
        });

        const response = await callback({ action: "list", ref: "proj" });

        expect(response.content[0].text).toBe("❌ Project secret list response is invalid");
        expect(response.content[0].text).not.toContain("sentinel");
    });

    test("parses JSON array secrets passed as a CLI string", () => {
        const { schema } = captureSecretsTool({});
        const parsed = parseToolArguments(schema, {
            action: "upsert",
            ref: "proj",
            secrets: '[{"name":"API_KEY","value":"secret"}]',
        });

        expect(parsed.secrets).toEqual([{ name: "API_KEY", value: "secret" }]);
    });

    test("parses comma-separated KEY=VALUE secrets", () => {
        const { schema } = captureSecretsTool({});
        const parsed = parseToolArguments(schema, {
            action: "upsert",
            ref: "proj",
            secrets: "API_KEY=secret,OTHER=value=with=equals",
        });

        expect(parsed.secrets).toEqual([
            { name: "API_KEY", value: "secret" },
            { name: "OTHER", value: "value=with=equals" },
        ]);
    });

    test("parses explicit environment variable names from the kebab-case flag", () => {
        const { schema } = captureSecretsTool({});
        const parsed = parseToolArguments(schema, {
            action: "upsert",
            ref: "proj",
            "from-env": " API_KEY,WEBHOOK_SECRET ",
        });

        expect(parsed["from-env"]).toEqual(["API_KEY", "WEBHOOK_SECRET"]);
    });

    test.each([
        ["empty entries", "API_KEY,,WEBHOOK_SECRET"],
        ["invalid names", "API-KEY-secret-name-sentinel"],
        ["overlong names", `A${"B".repeat(256)}-secret-name-sentinel`],
        ["duplicate names", "API_KEY,API_KEY"],
        ["too many names", Array.from({ length: 1025 }, (_, index) => `KEY_${index}`).join(",")],
    ])("rejects %s without reflecting input", (_label, names) => {
        const { schema } = captureSecretsTool({});

        expect(() => parseToolArguments(schema, {
            action: "upsert",
            ref: "proj",
            "from-env": names,
        })).toThrow("Environment secret names are invalid");

        try {
            parseToolArguments(schema, { action: "upsert", ref: "proj", "from-env": names });
        } catch (error) {
            expect(String(error)).not.toContain("secret-name-sentinel");
        }
    });

    test("reads secret values from the CLI environment without echoing them", async () => {
        const requests: Array<{ path: string; body: unknown }> = [];
        const primarySecret = "unit-primary-secret-sentinel";
        const secondarySecret = "unit-secondary-secret-sentinel";
        const { callback } = captureSecretsTool({
            post: async (path: string, body: unknown) => {
                requests.push({ path, body });
                return { ok: true, status: 200, data: {} };
            },
        }, {
            API_KEY: primarySecret,
            WEBHOOK_SECRET: secondarySecret,
        });

        const response = await callback({
            action: "upsert",
            ref: "proj",
            "from-env": "API_KEY,WEBHOOK_SECRET",
        });

        expect(requests).toEqual([{
            path: "/v1/projects/proj/secrets",
            body: [
                { name: "API_KEY", value: primarySecret },
                { name: "WEBHOOK_SECRET", value: secondarySecret },
            ],
        }]);
        expect(response.content[0].text).toBe("✅ Updated 2 secrets");
        expect(response.content[0].text).not.toContain(primarySecret);
        expect(response.content[0].text).not.toContain(secondarySecret);
    });

    test("rejects decoded environment-name arrays at the external invocation boundary", async () => {
        let requests = 0;
        let reads = 0;
        const environment = new Proxy<Record<string, string>>({ API_KEY: "boundary-secret-sentinel" }, {
            get(target, name) {
                reads++;
                return typeof name === "string" ? target[name] : undefined;
            },
        });
        const { callback } = captureSecretsTool({
            post: async () => {
                requests++;
                return { ok: true, status: 200, data: {} };
            },
        }, environment);

        await expect(callback({
            action: "upsert", ref: "proj", "from-env": ["API_KEY"],
        })).rejects.toThrow("- from-env:");
        expect(requests).toBe(0);
        expect(reads).toBe(0);
    });

    test.each([
        ["missing", {}],
        ["empty", { API_KEY: "" }],
    ])("fails closed when an environment value is %s", async (_label, environment) => {
        let requestCount = 0;
        const { callback } = captureSecretsTool({
            post: async () => {
                requestCount += 1;
                return { ok: true, status: 200, data: {} };
            },
        }, environment);

        await expect(callback({
            action: "upsert",
            ref: "proj",
            "from-env": "API_KEY",
        })).rejects.toThrow("Environment secret values are missing or exceed safe limits");
        expect(requestCount).toBe(0);
    });

    test("reads each requested environment value exactly once", async () => {
        const reads = new Map<string, number>();
        const environment = new Proxy({ API_KEY: "primary", WEBHOOK_SECRET: "secondary" }, {
            get(target, name: string) {
                reads.set(name, (reads.get(name) ?? 0) + 1);
                return target[name as keyof typeof target];
            },
        });
        const { callback } = captureSecretsTool({
            post: async () => ({ ok: true, status: 200, data: {} }),
        }, environment);

        await callback({
            action: "upsert",
            ref: "proj",
            "from-env": "API_KEY,WEBHOOK_SECRET",
        });

        expect(Object.fromEntries(reads)).toEqual({ API_KEY: 1, WEBHOOK_SECRET: 1 });
    });

    test("accepts an environment value at the exact UTF-8 byte limit", async () => {
        const boundarySecret = "界".repeat(8192);
        let requestBody: unknown;
        const { callback } = captureSecretsTool({
            post: async (_path: string, body: unknown) => {
                requestBody = body;
                return { ok: true, status: 200, data: {} };
            },
        }, { API_KEY: boundarySecret });

        await callback({ action: "upsert", ref: "proj", "from-env": "API_KEY" });

        expect(Buffer.byteLength(boundarySecret)).toBe(24 * 1024);
        expect(requestBody).toEqual([{ name: "API_KEY", value: boundarySecret }]);
    });

    test.each([
        ["oversized value", ["API_KEY"], { API_KEY: "x".repeat(24 * 1024 + 1) }],
        ["oversized multibyte value", ["API_KEY"], { API_KEY: "界".repeat(8193) }],
        ["oversized request", Array.from({ length: 1024 }, (_, index) => `KEY_${index}`),
            Object.fromEntries(Array.from({ length: 1024 }, (_, index) => [`KEY_${index}`, "x".repeat(1024)]))],
    ])("rejects an %s before HTTP", async (_label, names, environment) => {
        let requestCount = 0;
        const { callback } = captureSecretsTool({
            post: async () => {
                requestCount += 1;
                return { ok: true, status: 200, data: {} };
            },
        }, environment);

        await expect(callback({ action: "upsert", ref: "proj", "from-env": names.join(",") }))
            .rejects.toThrow("Environment secret values are missing or exceed safe limits");
        expect(requestCount).toBe(0);
    });

    test("rejects mixed from-env and inline inputs before HTTP", async () => {
        let requestCount = 0;
        const inlineSecret = "unit-inline-secret-sentinel";
        const { callback } = captureSecretsTool({
            post: async () => {
                requestCount += 1;
                return { ok: true, status: 200, data: {} };
            },
        }, { API_KEY: "unit-environment-secret-sentinel" });

        await expect(callback({
            action: "upsert",
            ref: "proj",
            secrets: [{ name: "INLINE_KEY", value: inlineSecret }],
            "from-env": "API_KEY",
        })).rejects.toThrow("'--from-env' cannot be combined with '--secrets'");
        expect(requestCount).toBe(0);
    });

    test("secrets put reads from stdin without echoing the secret value", async () => {
        const calls: Array<{ path: string; body: unknown }> = [];
        const tools = new Map<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }>>();
        registerAdvancedTools({
            tool(name, _desc, _schema, cb) {
                tools.set(name, cb as (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }>);
            },
        }, {
            post: async (path: string, body: unknown) => {
                calls.push({ path, body });
                return { ok: true, status: 200, data: {} };
            },
        } as never, {}, {
            projectRef: "proj_put",
            readStdin: async () => "super-secret-value-123\n",
        });

        const res = await tools.get("secrets")!({ action: "put", name: "OPENAI_API_KEY" });
        expect(res.content[0].text).toContain("OPENAI_API_KEY");
        expect(res.content[0].text).not.toContain("super-secret-value-123");
        expect(calls).toEqual([{
            path: "/v1/projects/proj_put/secrets",
            body: [{ name: "OPENAI_API_KEY", value: "super-secret-value-123" }],
        }]);
    });

    test("secrets bulk parses .dev.vars and JSON files without echoing secret values", async () => {
        const dir = mkdtempSync(join(tmpdir(), "supacloud-secrets-bulk-"));
        try {
            const devVarsPath = join(dir, ".dev.vars");
            writeFileSync(devVarsPath, [
                "# local dev secrets",
                "export JWT_SECRET=\"jwt-bulk-secret\"",
                "WEBHOOK_KEY=webhook-bulk-secret # inline comment",
                "",
            ].join("\n"));

            const posted: unknown[] = [];
            const tools = new Map<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }>>();
            registerAdvancedTools({
                tool(name, _desc, _schema, cb) {
                    tools.set(name, cb as (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }>);
                },
            }, {
                post: async (_path: string, body: unknown) => {
                    posted.push(body);
                    return { ok: true, status: 200, data: {} };
                },
            } as never, {}, { projectRef: "proj_bulk", cwd: dir });

            const resDotenv = await tools.get("secrets")!({ action: "bulk", file: ".dev.vars" });
            expect(resDotenv.content[0].text).toContain("JWT_SECRET, WEBHOOK_KEY");
            expect(resDotenv.content[0].text).not.toContain("jwt-bulk-secret");
            expect(resDotenv.content[0].text).not.toContain("webhook-bulk-secret");
            expect(posted[0]).toEqual([
                { name: "JWT_SECRET", value: "jwt-bulk-secret" },
                { name: "WEBHOOK_KEY", value: "webhook-bulk-secret" },
            ]);

            const jsonPath = join(dir, "secrets.json");
            writeFileSync(jsonPath, JSON.stringify({ API_SECRET: "json-bulk-secret" }));
            const resJson = await tools.get("secrets")!({ action: "bulk", file: "secrets.json" });
            expect(resJson.content[0].text).toContain("API_SECRET");
            expect(resJson.content[0].text).not.toContain("json-bulk-secret");
            expect(posted[1]).toEqual([{ name: "API_SECRET", value: "json-bulk-secret" }]);

            // Without --file: auto-reads .dev.vars from cwd
            const resDefault = await tools.get("secrets")!({ action: "bulk" });
            expect(resDefault.content[0].text).toContain("from .dev.vars");
            expect(posted[2]).toEqual([
                { name: "JWT_SECRET", value: "jwt-bulk-secret" },
                { name: "WEBHOOK_KEY", value: "webhook-bulk-secret" },
            ]);

            // Piped stdin JSON without --file
            const stdinPosted: unknown[] = [];
            const stdinTools = new Map<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }>>();
            registerAdvancedTools({
                tool(name, _desc, _schema, cb) {
                    stdinTools.set(name, cb as (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }>);
                },
            }, {
                post: async (_path: string, body: unknown) => {
                    stdinPosted.push(body);
                    return { ok: true, status: 200, data: {} };
                },
            } as never, {}, {
                projectRef: "proj_bulk",
                cwd: dir,
                readStdin: async () => "STDIN_SECRET=from-pipe\n",
            });
            const resStdin = await stdinTools.get("secrets")!({ action: "bulk" });
            expect(resStdin.content[0].text).toContain("STDIN_SECRET");
            expect(resStdin.content[0].text).toContain("from <stdin>");
            expect(resStdin.content[0].text).not.toContain("from-pipe");
            expect(stdinPosted[0]).toEqual([{ name: "STDIN_SECRET", value: "from-pipe" }]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("task_events CLI tool", () => {
    test("registers a task webhook through management api", async () => {
        const calls: Array<{ method: string; path: string; body: unknown }> = [];
        const { callback } = captureTaskEventsTool({
            post: async (path: string, body: unknown) => {
                calls.push({ method: "post", path, body });
                return { ok: true, status: 200, data: { registered: true } };
            },
        });

        const result = await callback({
            action: "register_webhook",
            ref: "proj",
            url: "https://example.com/webhook",
            secret: "secret",
        });

        expect(calls).toEqual([
            {
                method: "post",
                path: "/v1/projects/proj/task-events/webhook",
                body: { url: "https://example.com/webhook", secret: "secret" },
            },
        ]);
        expect(result.content[0].text).toContain("Webhook registered");
    });
});
