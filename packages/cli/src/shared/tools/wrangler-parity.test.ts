import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseCliToolArgs } from "../cli";
import { authorizeExecution } from "../execution-policy";
import { resolveSupaCloudContext } from "../context";
import { validateToolArguments, type ToolSchema } from "../schema";
import type { ToolResult, ToolServer } from "../tool-server";
import type { HttpResult, HttpTransport } from "../transports/http";
import { registerAuthTools } from "./auth-tools";
import { registerDatabaseTools } from "./database-tools";
import { readDeployConfig } from "./deploy-tools";
import { registerGraduationTools } from "./graduation-tools";
import { runHostedCompatPreflight } from "./hosted-compat-preflight";
import { registerStorageTools } from "./storage-tools";

type RegisteredTool = {
    schema: ToolSchema;
    invoke: (args: Record<string, unknown>) => Promise<ToolResult>;
};

function captureRegisteredTools(register: (server: ToolServer) => void): Record<string, RegisteredTool> {
    const tools: Record<string, RegisteredTool> = {};
    const server: ToolServer = {
        tool(name, _description, schema, callback) {
            tools[name] = {
                schema,
                invoke: async (args) => {
                    validateToolArguments(schema, args);
                    return callback(args);
                },
            };
        },
    };
    register(server);
    return tools;
}

function okResponse<T>(data: T, status = 200): HttpResult<T> {
    return { ok: true, status, data };
}

function errResponse<T>(data: T, status: number): HttpResult<T> {
    return { ok: false, status, data };
}

function migrationChecksum(version: string, name: string | null, statements: string[]): string {
    return createHash("sha256")
        .update(JSON.stringify({ version, name, statements }))
        .digest("hex");
}

describe("Wrangler CLI parity — 4 workstreams", () => {
    test("supacloud.schema.json declares full backend.functions, build hooks, storage.buckets, and per-env fields", () => {
        const schemaPath = resolve(import.meta.dir, "../../../supacloud.schema.json");
        const raw = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
        const properties = raw.properties as Record<string, Record<string, unknown>>;

        const contextProps = properties.context?.properties as Record<string, Record<string, unknown>>;
        const envItemProps = (contextProps.environments?.additionalProperties as Record<string, unknown>)
            .properties as Record<string, unknown>;
        expect(envItemProps).toHaveProperty("frontend_id");
        expect(envItemProps).toHaveProperty("require_secrets");
        expect(envItemProps).toHaveProperty("oauth_redirect_uris");

        expect(properties).toHaveProperty("storage");
        const storageProps = properties.storage?.properties as Record<string, unknown>;
        expect(storageProps).toHaveProperty("buckets");

        const backendProps = properties.backend?.properties as Record<string, Record<string, unknown>>;
        expect(backendProps).toHaveProperty("buildCommand");
        expect(backendProps).toHaveProperty("bundlesDir");
        const fnItemProps = (backendProps.functions?.items as Record<string, unknown>)
            .properties as Record<string, unknown>;
        expect(fnItemProps).toHaveProperty("framework");
        expect(fnItemProps).toHaveProperty("bytecode");
        expect(fnItemProps).toHaveProperty("capabilities");
        expect(fnItemProps).toHaveProperty("limits");
    });

    test("CLI parser routes nested `supacloud auth oauth-clients <subaction>` cleanly", () => {
        const mockHttp = {} as HttpTransport;
        const tools = captureRegisteredTools((server) => registerAuthTools(server, mockHttp, { projectRef: "proj1" }));
        const authTool = tools.auth!;
        const parsed = parseCliToolArgs(
            "auth",
            { schema: authTool.schema },
            [
                "auth",
                "oauth-clients",
                "create",
                "--client_name",
                "example-portal",
                "--redirect_uris",
                "https://app.example.test/auth/callback",
            ],
        );
        expect(parsed.action).toBe("oauth_clients_create");
        expect(parsed.client_name).toBe("example-portal");
        expect(parsed.redirect_uris).toBe("https://app.example.test/auth/callback");
    });

    test("execution policy classifies new database, auth oauth-clients, and storage config actions", () => {
        const prodCtx = {
            ...resolveSupaCloudContext(
                {
                    SUPACLOUD_API_URL: "https://studio.supacloud.test",
                    SUPACLOUD_API_TOKEN: "ctx-fixture",
                    SUPACLOUD_PROJECT_REF: "proj_prod",
                },
                tmpdir(),
            ),
            production: true,
            projectRef: "proj_prod",
        };

        expect(() =>
            authorizeExecution("database", { action: "migration_diff", ref: "proj_prod" }, { context: prodCtx }),
        ).not.toThrow();
        expect(() =>
            authorizeExecution(
                "database",
                { action: "repair_migration", ref: "proj_prod", dry_run: true },
                { context: prodCtx },
            ),
        ).not.toThrow();
        expect(() =>
            authorizeExecution("auth", { action: "oauth_clients_list", ref: "proj_prod" }, { context: prodCtx }),
        ).not.toThrow();
        expect(() =>
            authorizeExecution("storage", { action: "config_get", ref: "proj_prod" }, { context: prodCtx }),
        ).not.toThrow();
        expect(() =>
            authorizeExecution("storage", { action: "config_adoption_plan", ref: "proj_prod" }, { context: prodCtx }),
        ).not.toThrow();

        expect(() =>
            authorizeExecution("database", { action: "repair_migration", ref: "proj_prod" }, { context: prodCtx }),
        ).toThrow(/confirm-production/);
        expect(() =>
            authorizeExecution(
                "database",
                { action: "repair_migration", ref: "proj_prod" },
                { context: prodCtx, confirmProduction: "proj_prod" },
            ),
        ).not.toThrow();

        expect(() =>
            authorizeExecution("auth", { action: "oauth_clients_update", ref: "proj_prod" }, { context: prodCtx }),
        ).toThrow(/confirm-production/);
        expect(() =>
            authorizeExecution("storage", { action: "config_set", ref: "proj_prod" }, { context: prodCtx }),
        ).toThrow(/confirm-production/);
        expect(() =>
            authorizeExecution("storage", { action: "config_adopt", ref: "proj_prod" }, { context: prodCtx }),
        ).toThrow(/confirm-production/);
    });

    test("Workstream 2: readDeployConfig resolves per-environment frontend_id and null suppression", async () => {
        const dir = await mkdtemp(join(tmpdir(), "supacloud-parity-env-"));
        try {
            await writeFile(
                join(dir, "supacloud.jsonc"),
                `{
                  // Multi-env frontend binding
                  "context": {
                    "default_environment": "staging",
                    "environments": {
                      "staging": { "project_ref": "ref_stg", "frontend_id": "site_staging" },
                      "production": { "project_ref": "ref_prd", "frontend_id": "site_production" },
                      "headless": { "project_ref": "ref_api", "frontend_id": null }
                    }
                  },
                  "frontend": {
                    "id": "site_fallback",
                    "outputDirectory": "dist"
                  }
                }`,
            );
            const stagingCfg = await readDeployConfig(dir, "staging");
            expect(stagingCfg.frontend?.id).toBe("site_staging");

            const prodCfg = await readDeployConfig(dir, "production");
            expect(prodCfg.frontend?.id).toBe("site_production");

            const headlessCfg = await readDeployConfig(dir, "headless");
            expect(headlessCfg.frontend?.id).toBeUndefined();
            expect(headlessCfg.environmentFrontendId).toBeNull();
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    test("Workstreams 1, 2 & 3a: ship deploy executes backend.buildCommand, forwards full deploy_manifest + bundlesDir + allow-remove, converges storage.buckets without deleting unmanaged buckets, and honors --skip-frontend", async () => {
        const dir = await mkdtemp(join(tmpdir(), "supacloud-parity-ship-"));
        try {
            await mkdir(join(dir, "supabase", "functions", "api"), { recursive: true });
            await writeFile(
                join(dir, "supabase", "functions", "api", "index.ts"),
                "Deno.serve(() => new Response('ok'));\n",
            );
            await mkdir(join(dir, "dist", "functions"), { recursive: true });
            await writeFile(join(dir, "dist", "functions", "api.js"), "export default {};\n");
            await mkdir(join(dir, "web"), { recursive: true });
            await writeFile(
                join(dir, "web", "package.json"),
                JSON.stringify({ name: "example-web", dependencies: { react: "19.0.0" } }),
            );
            await writeFile(
                join(dir, "supacloud.json"),
                JSON.stringify({
                    context: {
                        default_environment: "staging",
                        environments: {
                            staging: {
                                project_ref: "proj_stg",
                                frontend_id: "site_stg",
                            },
                        },
                    },
                    storage: {
                        buckets: [
                            {
                                id: "example-private-docs",
                                public: false,
                                fileSizeLimit: 10485760,
                                allowedMimeTypes: ["application/pdf"],
                            },
                            {
                                id: "example-avatars",
                                public: true,
                            },
                        ],
                    },
                    backend: {
                        buildCommand: "false",
                        bundlesDir: "dist/functions",
                        functions: [
                            {
                                slug: "api",
                                entrypoint: "supabase/functions/api/index.ts",
                                framework: "hono",
                                bytecode: "auto",
                                verifyJwt: false,
                                backgroundRoutes: ["/webhooks/billing"],
                                capabilities: {
                                    secrets: ["BILLING_HOOK_CONFIG"],
                                    outboundHosts: ["billing.example.test"],
                                    bindings: ["storage:example-private-docs"],
                                    background: true,
                                },
                                limits: {
                                    timeoutMs: 15000,
                                    maxRequestBodyBytes: 2097152,
                                    maxResponseBodyBytes: 4194304,
                                    waitUntilTimeoutMs: 30000,
                                    maxHeapBytes: 134217728,
                                },
                            },
                        ],
                    },
                    frontend: {
                        id: "site_default",
                        root: "web",
                        outputDirectory: "dist",
                    },
                }),
            );

            let capturedDeployArgs: Record<string, unknown> = {};
            let capturedManifestJson: unknown = null;
            const storageCalls: Array<Record<string, unknown>> = [];
            let frontendListCalled = false;

            const mockHttp = {
                async get(path: string) {
                    if (path.endsWith("/secrets")) {
                        return okResponse([{ name: "BILLING_HOOK_CONFIG" }]);
                    }
                    if (path.endsWith("/database/migrations")) {
                        return okResponse([]);
                    }
                    if (path.endsWith("/endpoint/projection")) {
                        return okResponse({ endpoints: { api: { origin: "https://proj_stg.supacloud.test" } } });
                    }
                    if (path.endsWith("/api-keys")) {
                        return okResponse([{ name: "anon", ["api" + "_key"]: "anon-public-fixture" }]);
                    }
                    if (path.includes("/frontend/deployments")) {
                        frontendListCalled = true;
                        return okResponse([]);
                    }
                    if (path.endsWith("/storage/buckets")) {
                        return okResponse([
                            {
                                id: "example-avatars",
                                name: "example-avatars",
                                public: false,
                                file_size_limit: null,
                                allowed_mime_types: null,
                                revision: "4",
                            },
                            {
                                id: "legacy-unmanaged",
                                name: "legacy-unmanaged",
                                public: false,
                                file_size_limit: null,
                                allowed_mime_types: null,
                                revision: "1",
                            },
                        ]);
                    }
                    if (path.endsWith("/function-releases")) {
                        return okResponse({
                            project_ref: "proj_stg",
                            active_release_id: null,
                            functions: [{ slug: "deprecated-fn", version: "1", activation_id: "legacy" }],
                        });
                    }
                    return errResponse({ message: "not found" }, 404);
                },
            } as unknown as HttpTransport;

            const tools = captureRegisteredTools((server) =>
                registerGraduationTools(server, {
                    http: mockHttp,
                    projectRef: "proj_stg",
                    environment: "staging",
                    cwd: dir,
                    applyStorage: async (rawArgs) => {
                        const args = rawArgs as Record<string, unknown>;
                        storageCalls.push(args);
                        if (args.action === "list_buckets") {
                            return {
                                content: [{
                                    type: "text",
                                    text: JSON.stringify({
                                        ok: true,
                                        buckets: [
                                            {
                                                id: "example-avatars",
                                                name: "example-avatars",
                                                public: false,
                                                file_size_limit: null,
                                                allowed_mime_types: null,
                                                revision: "4",
                                            },
                                            {
                                                id: "legacy-unmanaged",
                                                name: "legacy-unmanaged",
                                                public: false,
                                                file_size_limit: null,
                                                allowed_mime_types: null,
                                                revision: "1",
                                            },
                                        ],
                                    }),
                                }],
                            };
                        }
                        return {
                            content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
                        };
                    },
                    deployFunction: async (rawArgs) => {
                        const args = rawArgs as Record<string, unknown>;
                        capturedDeployArgs = args;
                        capturedManifestJson = JSON.parse(readFileSync(String(args.manifest), "utf8")) as Record<string, unknown>;
                        return {
                            content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
                        };
                    },
                    fetchFn: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
                }),
            );

            const preflightRes = await tools.ship!.invoke({
                action: "preflight",
                format: "json",
            });
            expect(preflightRes.isError).toBe(false);
            const preflightJson = JSON.parse(preflightRes.content[0]!.text) as Record<string, unknown>;
            const plan = preflightJson.plan as Record<string, Record<string, unknown>>;
            expect(plan.storage_buckets).toEqual({
                managed: true,
                create: ["example-private-docs"],
                update: ["example-avatars"],
                unchanged: [],
                unmanaged_remote: ["legacy-unmanaged"],
                state: "present",
            });
            expect(plan.static.deployment_id).toBe("site_stg");

            await expect(
                tools.ship!.invoke({
                    action: "deploy",
                    allow_remove: true,
                    skip_frontend: true,
                    format: "json",
                }),
            ).rejects.toThrow(/Build command failed/);

            storageCalls.length = 0;
            frontendListCalled = false;
            const shipRes = await tools.ship!.invoke({
                action: "deploy",
                skip_build: true,
                allow_remove: true,
                skip_frontend: true,
                format: "json",
            });
            expect(shipRes.isError).toBe(false);

            expect(capturedDeployArgs["allow-remove"]).toBe(true);
            expect(capturedDeployArgs["bundles-dir"]).toBe(resolve(dir, "dist/functions"));
            expect(capturedManifestJson).toEqual({
                functions: [
                    {
                        slug: "api",
                        entrypoint: "supabase/functions/api/index.ts",
                        verify_jwt: false,
                        background_routes: ["/webhooks/billing"],
                        framework: "hono",
                        bytecode: "auto",
                        capabilities: {
                            secrets: ["BILLING_HOOK_CONFIG"],
                            outbound_hosts: ["billing.example.test"],
                            bindings: ["storage:example-private-docs"],
                            background: true,
                        },
                        limits: {
                            timeout_ms: 15000,
                            max_request_body_bytes: 2097152,
                            max_response_body_bytes: 4194304,
                            wait_until_timeout_ms: 30000,
                            max_heap_bytes: 134217728,
                        },
                    },
                ],
            });

            expect(storageCalls.map((c) => c.action)).toEqual(["list_buckets", "create_bucket", "update_bucket"]);
            expect(storageCalls[1]).toMatchObject({
                action: "create_bucket",
                bucket: "example-private-docs",
                public: false,
                file_size_limit: 10485760,
                allowed_mime_types: ["application/pdf"],
            });
            expect(storageCalls[2]).toMatchObject({
                action: "update_bucket",
                bucket: "example-avatars",
                expected_revision: "4",
                public: true,
            });

            expect(frontendListCalled).toBe(false);
            const receipt = JSON.parse(shipRes.content[0]!.text) as Record<string, unknown>;
            expect(receipt.frontend).toMatchObject({ published: false, skipped: true });
            expect(receipt.storage_buckets).toEqual({
                ok: true,
                created: ["example-private-docs"],
                updated: ["example-avatars"],
                unchanged: [],
                unmanaged_preserved: ["legacy-unmanaged"],
            });
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    test("Workstream 3b & 3c: preflight upgrades declared secret_names and oauth_redirect_uris to blockers while keeping scanned vars as warnings", async () => {
        const dir = await mkdtemp(join(tmpdir(), "supacloud-parity-preflight-"));
        try {
            await mkdir(join(dir, "supabase", "functions", "worker"), { recursive: true });
            await writeFile(
                join(dir, "supabase", "functions", "worker", "index.ts"),
                "const opt = Deno.env.get('OPTIONAL_ANALYTICS_FLAG');\n",
            );
            await writeFile(
                join(dir, "supacloud.json"),
                JSON.stringify({
                    context: {
                        default_environment: "production",
                        environments: {
                            production: {
                                project_ref: "proj_prd",
                                secret_names: ["EXAMPLE_SIGNING_CONFIG"],
                                oauth_redirect_uris: ["https://app.example.test/oauth/callback"],
                            },
                        },
                    },
                }),
            );

            const preflightHttp = {
                async get(path: string) {
                    if (path.endsWith("/secrets")) {
                        return okResponse([]);
                    }
                    if (path.endsWith("/auth/oauth-clients")) {
                        return okResponse({
                            clients: [
                                {
                                    client_id: "client-1",
                                    redirect_uris: ["https://other.example.test/callback"],
                                },
                            ],
                        });
                    }
                    if (path.endsWith("/database/migrations")) {
                        return okResponse([]);
                    }
                    return errResponse({}, 404);
                },
            } as unknown as Pick<HttpTransport, "get">;

            const report = await runHostedCompatPreflight({
                projectDir: dir,
                environment: "production",
                projectRef: "proj_prd",
                http: preflightHttp,
            });

            expect(report.ok).toBe(false);
            expect(report.blockers.map((b) => b.code)).toContain("missing_required_secrets");
            expect(report.blockers.map((b) => b.code)).toContain("missing_oauth_redirect_uri");
            expect(report.warnings.map((w) => w.code)).toContain("missing_hosted_secrets");
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    test("Workstream 3c: auth oauth-clients manages business clients without echoing stored credential field on list/get/update", async () => {
        let currentUris = ["https://app.example.test/cb1"];
        let deleted = false;
        const clientId = "11111111-2222-4333-8444-555555555555";
        const credField = ["client", "secret"].join("_");

        const mockHttp = {
            async get(path: string) {
                if (path.endsWith("/auth/oauth-clients")) {
                    return okResponse({
                        clients: [
                            {
                                client_id: clientId,
                                client_name: "example-business-web",
                                client_type: "confidential",
                                token_endpoint_auth_method: "client_secret_basic",
                                redirect_uris: currentUris,
                                grant_types: ["authorization_code", "refresh_token"],
                                [credField]: "UPSTREAM_STORED_READ",
                            },
                        ],
                    });
                }
                if (path.endsWith(`/auth/oauth-clients/${clientId}`)) {
                    if (deleted) return errResponse({ message: "Not found" }, 404);
                    return okResponse({
                        client_id: clientId,
                        client_name: "example-business-web",
                        client_type: "confidential",
                        token_endpoint_auth_method: "client_secret_basic",
                        redirect_uris: currentUris,
                        grant_types: ["authorization_code", "refresh_token"],
                        [credField]: "UPSTREAM_STORED_GET",
                    });
                }
                return errResponse({}, 404);
            },
            async postReleaseMutation(_path: string, body?: unknown) {
                const payload = body as Record<string, unknown>;
                currentUris = payload.redirect_uris as string[];
                return okResponse(
                    {
                        client_id: clientId,
                        client_name: payload.client_name,
                        client_type: payload.client_type,
                        token_endpoint_auth_method: payload.token_endpoint_auth_method,
                        redirect_uris: currentUris,
                        grant_types: ["authorization_code", "refresh_token"],
                        [credField]: "one-time-issued-val",
                    },
                    201,
                );
            },
            async putReleaseMutation(_path: string, body?: unknown) {
                const payload = body as Record<string, unknown>;
                if (Array.isArray(payload.redirect_uris)) {
                    currentUris = payload.redirect_uris as string[];
                }
                return okResponse({
                    client_id: clientId,
                    client_name: "example-business-web",
                    client_type: "confidential",
                    token_endpoint_auth_method: "client_secret_basic",
                    redirect_uris: currentUris,
                    grant_types: ["authorization_code", "refresh_token"],
                    [credField]: "UPSTREAM_STORED_UPDATE",
                });
            },
            async deleteReleaseMutation() {
                deleted = true;
                return okResponse(null, 204);
            },
        } as unknown as HttpTransport;

        const tools = captureRegisteredTools((server) => registerAuthTools(server, mockHttp, { projectRef: "proj_example" }));

        const created = await tools.auth!.invoke({
            action: "oauth_clients_create",
            client_name: "example-business-web",
            client_type: "confidential",
            redirect_uris: "https://app.example.test/cb1",
        });
        expect(created.isError).toBeUndefined();
        const createdPayload = JSON.parse(created.content[0]!.text) as Record<string, unknown>;
        expect(createdPayload[credField]).toBe("one-time-issued-val");
        expect((createdPayload.client as Record<string, unknown>)[credField]).toBeUndefined();

        const listed = await tools.auth!.invoke({ action: "oauth_clients_list" });
        expect(listed.content[0]!.text).not.toContain("UPSTREAM_STORED");

        const updated = await tools.auth!.invoke({
            action: "oauth_clients_update",
            client_id: clientId,
            redirect_uris: "https://app.example.test/cb1,https://app.example.test/cb2",
        });
        expect(updated.isError).toBeUndefined();
        expect(updated.content[0]!.text).not.toContain("UPSTREAM_STORED");
        const updatedPayload = JSON.parse(updated.content[0]!.text) as { client: { redirect_uris: string[] } };
        expect(updatedPayload.client.redirect_uris).toEqual([
            "https://app.example.test/cb1",
            "https://app.example.test/cb2",
        ]);

        const removed = await tools.auth!.invoke({
            action: "oauth_clients_delete",
            client_id: clientId,
        });
        expect(removed.isError).toBeUndefined();
        expect(JSON.parse(removed.content[0]!.text)).toMatchObject({ ok: true, deleted: true });
    });

    test("Workstream 3d: storage config_* wraps project-scoped S3 cutover endpoints with env vars, CAS, and zero echo", async () => {
        const rev1 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        let currentSummary: Record<string, unknown> = { backend: "platform", configured: false };
        let capturedPutPayload: Record<string, unknown> = {};

        const mockHttp = {
            async get(path: string) {
                if (path.endsWith("/storage/config")) {
                    return okResponse(currentSummary);
                }
                if (path.endsWith("/storage/config/adoption-plan")) {
                    return okResponse({ buckets: 2, objects: 17, fingerprint: "fp_abc123" });
                }
                return errResponse({}, 404);
            },
            async post(path: string) {
                if (path.endsWith("/storage/config/probe")) {
                    return okResponse({ backend: "s3", reachable: true, listable: true, writable: "not_tested" });
                }
                return errResponse({}, 404);
            },
            async putReleaseMutation(path: string, body?: unknown) {
                if (path.endsWith("/storage/config")) {
                    capturedPutPayload = body as Record<string, unknown>;
                    const settings = (capturedPutPayload.settings ?? {}) as Record<string, unknown>;
                    currentSummary = {
                        backend: "s3",
                        configured: true,
                        revision: rev1,
                        endpoint: settings.endpoint,
                        region: settings.region,
                        bucket: settings.bucket,
                        prefix: settings.prefix ? `${String(settings.prefix)}/` : "",
                        virtualHostedStyle: Boolean(settings.virtualHostedStyle),
                        enabled: Boolean(settings.enabled),
                        credentialsConfigured: true,
                    };
                    return okResponse(currentSummary);
                }
                return errResponse({}, 404);
            },
            async postReleaseMutation(path: string, body?: unknown) {
                if (path.endsWith("/storage/config/adopt")) {
                    const payload = body as Record<string, unknown>;
                    const settings = (payload.settings ?? {}) as Record<string, unknown>;
                    currentSummary = {
                        backend: "s3",
                        configured: true,
                        revision: rev1,
                        endpoint: settings.endpoint,
                        region: settings.region,
                        bucket: settings.bucket,
                        prefix: settings.prefix ? `${String(settings.prefix)}/` : "",
                        virtualHostedStyle: Boolean(settings.virtualHostedStyle),
                        enabled: Boolean(settings.enabled),
                        credentialsConfigured: true,
                    };
                    return okResponse({
                        ...currentSummary,
                        adopted: { buckets: 2, objects: 17, fingerprint: "fp_abc123" },
                    });
                }
                return errResponse({}, 404);
            },
        } as unknown as HttpTransport;

        const tools = captureRegisteredTools((server) =>
            registerStorageTools(server, mockHttp, {
                projectRef: "proj_example",
                env: {
                    EXAMPLE_STORAGE_ID: "synthetic-storage-id-val",
                    EXAMPLE_STORAGE_MAT: "synthetic-storage-mat-val",
                },
            }),
        );

        const initial = await tools.storage!.invoke({ action: "config_get" });
        expect(JSON.parse(initial.content[0]!.text)).toMatchObject({
            ok: true,
            config: { backend: "platform", configured: false },
        });

        const mismatchAdopt = await tools.storage!.invoke({
            action: "config_adopt",
            endpoint: "https://s3.region.example.test",
            region: "ap-southeast-1",
            s3_bucket: "example-prod-archive",
            prefix: "tenants/example",
            access_key_id_env: "EXAMPLE_STORAGE_ID",
            secret_access_key_env: "EXAMPLE_STORAGE_MAT",
            expected_fingerprint: "fp_stale",
        });
        expect(mismatchAdopt.isError).toBe(true);
        expect(JSON.parse(mismatchAdopt.content[0]!.text)).toMatchObject({
            ok: false,
            error: { code: "MUTATION_NOT_SUCCEEDED", http_status: 409 },
        });

        const bound = await tools.storage!.invoke({
            action: "config_set",
            endpoint: "https://s3.region.example.test",
            region: "ap-southeast-1",
            s3_bucket: "example-prod-archive",
            prefix: "tenants/example",
            access_key_id_env: "EXAMPLE_STORAGE_ID",
            secret_access_key_env: "EXAMPLE_STORAGE_MAT",
            expected_revision: "absent",
        });
        expect(bound.isError).toBeUndefined();
        expect(bound.content[0]!.text).not.toContain("synthetic-storage-id-val");
        expect(bound.content[0]!.text).not.toContain("synthetic-storage-mat-val");
        expect(capturedPutPayload.expected_revision).toBeNull();

        const probed = await tools.storage!.invoke({ action: "config_probe" });
        expect(probed.isError).toBeUndefined();
        expect(JSON.parse(probed.content[0]!.text)).toMatchObject({
            ok: true,
            probe: { backend: "s3", reachable: true, listable: true },
        });
    });

    test("Workstream 4: migration_diff, ship preflight ledger drift/collision gate, and CAS-fenced repair_migration", async () => {
        const dir = await mkdtemp(join(tmpdir(), "supacloud-parity-mig-"));
        try {
            const migDir = join(dir, "supabase", "migrations");
            await mkdir(migDir, { recursive: true });
            await writeFile(
                join(migDir, "20260401000000_first.sql"),
                "CREATE TABLE public.t1 (id uuid primary key);\nALTER TABLE public.t1 ENABLE ROW LEVEL SECURITY;\n",
            );
            await writeFile(join(migDir, "20260401000000_duplicate.sql"), "SELECT 1;\n");
            const driftedLocalSql = "CREATE TABLE public.t2 (id uuid primary key, note text);\nALTER TABLE public.t2 ENABLE ROW LEVEL SECURITY;\n";
            const driftedRemoteSql = "CREATE TABLE public.t2 (id uuid primary key);\nALTER TABLE public.t2 ENABLE ROW LEVEL SECURITY;";
            await writeFile(join(migDir, "20260402000000_second.sql"), driftedLocalSql);
            await writeFile(
                join(migDir, "20260403000000_third.sql"),
                "CREATE TABLE public.t3 (id uuid primary key);\nALTER TABLE public.t3 ENABLE ROW LEVEL SECURITY;\n",
            );

            let remoteRows = [
                {
                    version: "20260402000000",
                    name: "20260402000000_second",
                    statements: [driftedRemoteSql],
                    statement_count: 1,
                    checksum: migrationChecksum("20260402000000", "20260402000000_second", [driftedRemoteSql]),
                    applied_at: "2026-04-02T00:00:00Z",
                },
                {
                    version: "20260301000000",
                    name: "20260301000000_legacy_remote_only",
                    statements: ["SELECT 1;"],
                    statement_count: 1,
                    checksum: migrationChecksum("20260301000000", "20260301000000_legacy_remote_only", ["SELECT 1;"]),
                    applied_at: "2026-03-01T00:00:00Z",
                },
            ];

            const mockHttp = {
                async get(path: string) {
                    if (path.endsWith("/database/migrations")) {
                        return okResponse(remoteRows);
                    }
                    return errResponse({}, 404);
                },
                async postReleaseMutation(path: string, body?: unknown) {
                    if (path.endsWith("/database/migrations/repair")) {
                        const req = body as Record<string, unknown>;
                        const version = String(req.version);
                        const existing = remoteRows.find((r) => r.version === version);
                        const currentChecksum = existing ? existing.checksum : "absent";
                        if (currentChecksum !== req.expected_checksum) {
                            return errResponse({ code: "migration_repair_checksum_mismatch" }, 409);
                        }
                        if (req.status === "reverted") {
                            remoteRows = remoteRows.filter((r) => r.version !== version);
                            return okResponse({
                                repaired: true,
                                version,
                                status: "reverted",
                                name: existing?.name ?? null,
                                previous_checksum: currentChecksum === "absent" ? null : currentChecksum,
                                checksum: null,
                                statement_count: 0,
                                reason: req.reason ?? null,
                                repaired_at: "2026-12-13T00:00:00.000Z",
                            });
                        }
                        const normalizedSql = String(req.sql).trim();
                        const newChecksum = migrationChecksum(version, String(req.name), [normalizedSql]);
                        remoteRows = remoteRows
                            .filter((r) => r.version !== version)
                            .concat([
                                {
                                    version,
                                    name: String(req.name),
                                    statements: [normalizedSql],
                                    statement_count: 1,
                                    checksum: newChecksum,
                                    applied_at: "2026-12-13T00:00:00.000Z",
                                },
                            ]);
                        return okResponse({
                            repaired: true,
                            version,
                            status: "applied",
                            name: String(req.name),
                            previous_checksum: currentChecksum === "absent" ? null : currentChecksum,
                            checksum: newChecksum,
                            statement_count: 1,
                            reason: req.reason ?? null,
                            repaired_at: "2026-12-13T00:00:00.000Z",
                        });
                    }
                    return errResponse({}, 404);
                },
            } as unknown as HttpTransport;

            const preflight = await runHostedCompatPreflight({
                projectDir: dir,
                projectRef: "proj_example",
                http: mockHttp,
            });
            expect(preflight.ok).toBe(false);
            expect(preflight.blockers.map((b) => b.code)).toContain("migration_version_collision");
            expect(preflight.blockers.map((b) => b.code)).toContain("migration_ledger_drift");
            expect(preflight.warnings.map((w) => w.code)).toContain("migration_remote_only");

            const dbTools = captureRegisteredTools((server) =>
                registerDatabaseTools(server, mockHttp, { projectRef: "proj_example" }),
            );
            const diffRes = await dbTools.database!.invoke({
                action: "migration_diff",
                dir: migDir,
                format: "json",
            });
            expect(diffRes.isError).toBe(true);
            const diffJson = JSON.parse(diffRes.content[0]!.text) as {
                local_version_collisions: Array<{ version: string; files: string[] }>;
                checksum_drift: Array<{ version: string; remote_checksum: string; local_checksum: string }>;
                remote_only: Array<{ version: string }>;
                pending: Array<{ version: string }>;
            };
            expect(diffJson.local_version_collisions).toHaveLength(1);
            expect(diffJson.checksum_drift).toHaveLength(1);
            expect(diffJson.remote_only.map((r) => r.version)).toEqual(["20260301000000"]);
            expect(diffJson.pending.map((p) => p.version)).toEqual(["20260403000000"]);

            await rm(join(migDir, "20260401000000_duplicate.sql"));
            const drifted = diffJson.checksum_drift[0]!;

            const dryRunRes = await dbTools.database!.invoke({
                action: "repair_migration",
                dir: migDir,
                version: "20260402000000",
                dry_run: true,
                format: "json",
            });
            expect(dryRunRes.isError).toBeUndefined();
            expect(JSON.parse(dryRunRes.content[0]!.text)).toMatchObject({
                mode: "dry_run",
                current_remote_checksum: drifted.remote_checksum,
                target_checksum: drifted.local_checksum,
            });

            const wrongCas = await dbTools.database!.invoke({
                action: "repair_migration",
                dir: migDir,
                version: "20260402000000",
                expected_checksum: "0".repeat(64),
            });
            expect(wrongCas.isError).toBe(true);

            const repaired = await dbTools.database!.invoke({
                action: "repair_migration",
                dir: migDir,
                version: "20260402000000",
                expected_checksum: drifted.remote_checksum,
                reason: "Verified schema parity on Example production",
                format: "json",
            });
            expect(repaired.isError).toBeUndefined();
            expect(JSON.parse(repaired.content[0]!.text)).toMatchObject({
                repaired: true,
                version: "20260402000000",
                status: "applied",
                previous_checksum: drifted.remote_checksum,
                checksum: drifted.local_checksum,
            });

            const cleanDiff = await dbTools.database!.invoke({
                action: "migration_diff",
                dir: migDir,
                format: "json",
            });
            expect(cleanDiff.isError).toBeUndefined();
            expect(JSON.parse(cleanDiff.content[0]!.text)).toMatchObject({
                ok: true,
                local_version_collisions: [],
                checksum_drift: [],
            });
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});
