import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import { Type, type TProperties } from "typebox";
import { resolveSupaCloudContext } from "../context";
import { authorizeExecution } from "../execution-policy";
import type { ToolServer } from "../tool-server";
import type { HttpResult, HttpTransport } from "../transports/http";
import {
    buildAndPublishFrontendDirectory,
    createBuildEnvironment,
    readDeployConfig,
    synthesizeFrontendRuntimeConfig,
} from "./deploy-tools";
import { registerGraduationTools } from "./graduation-tools";
import { runHostedCompatPreflight } from "./hosted-compat-preflight";
import { parseStorageByteSize, registerStorageTools } from "./storage-tools";

const tempDirs: string[] = [];

async function makeTempProject(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-storage-ssot-"));
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) await rm(dir, { recursive: true, force: true });
    }
});

interface CapturedTool {
    schema: TProperties;
    invoke: (args: Record<string, unknown>) => Promise<{
        content: Array<{ type: "text"; text: string }>;
        isError?: boolean;
    }>;
}

function captureTools(register: (server: ToolServer) => void): Record<string, CapturedTool> {
    const tools: Record<string, CapturedTool> = {};
    const server: ToolServer = {
        tool(name, _description, schema, handler) {
            const compiled = Type.Object(schema);
            tools[name] = {
                schema,
                invoke: async (rawArgs) => {
                    const converted = Value.Convert(compiled, structuredClone(rawArgs));
                    const decoded = Value.Decode(compiled, converted) as Record<string, unknown>;
                    return await handler(decoded);
                },
            };
        },
    };
    register(server);
    return tools;
}

function okResult<T>(data: T, status = 200): HttpResult<T> {
    return { ok: true, status, data };
}

describe("Unified Storage SSOT convergence & frontend public build env preservation", () => {
    test("parseStorageByteSize parses byte integers and human-readable units while rejecting fractional numbers", () => {
        expect(parseStorageByteSize(1_073_741_824)).toBe(1_073_741_824);
        expect(parseStorageByteSize("1073741824")).toBe(1_073_741_824);
        expect(parseStorageByteSize("500MiB")).toBe(524_288_000);
        expect(parseStorageByteSize("1GiB")).toBe(1_073_741_824);
        expect(parseStorageByteSize("1.5MiB")).toBe(1_572_864);
        expect(parseStorageByteSize("2TiB")).toBe(2 * 1024 ** 4);
        expect(parseStorageByteSize(0)).toBeNull();
        expect(parseStorageByteSize(-10)).toBeNull();
        expect(parseStorageByteSize(1.5)).toBeNull();
        expect(parseStorageByteSize("0MiB")).toBeNull();
        expect(parseStorageByteSize("invalid")).toBeNull();
    });

    test("preflight blocks when supabase/config.toml is 500MiB while SQL migration declares 1GiB bucket limit", async () => {
        const dir = await makeTempProject();
        await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
        await writeFile(
            join(dir, "supabase", "config.toml"),
            [
                "[storage]",
                "enabled = true",
                'file_size_limit = "500MiB"',
                "",
            ].join("\n"),
        );
        await writeFile(
            join(dir, "supabase", "migrations", "20261217010000_storage.sql"),
            [
                "INSERT INTO storage.buckets (id, name, public, file_size_limit)",
                "VALUES ('attachments', 'attachments', false, 1073741824)",
                "ON CONFLICT (id) DO UPDATE SET file_size_limit = EXCLUDED.file_size_limit;",
            ].join("\n"),
        );

        const report = await runHostedCompatPreflight({
            projectDir: dir,
            env: {},
        });

        expect(report.ok).toBe(false);
        expect(report.blockers.some((b) => b.code === "storage_config_limit_conflict")).toBe(true);
        const conflict = report.blockers.find((b) => b.code === "storage_config_limit_conflict");
        expect(conflict?.message).toContain("524288000");
        expect(conflict?.message).toContain("1073741824");
    });

    test("preflight inherits single-place supabase/config.toml 1GiB limit and blocks when exceeding platform ceiling", async () => {
        const dir = await makeTempProject();
        await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
        await writeFile(
            join(dir, "supabase", "config.toml"),
            [
                "[storage]",
                'file_size_limit = "1GiB"',
                "",
                "[storage.buckets.attachments]",
                "public = false",
                'file_size_limit = "1GiB"',
                'allowed_mime_types = ["application/pdf", "application/zip"]',
            ].join("\n"),
        );
        await writeFile(
            join(dir, "supabase", "migrations", "20261217010000_storage.sql"),
            "INSERT INTO storage.buckets (id, name, public, file_size_limit) VALUES ('attachments', 'attachments', false, 1024 * 1024 * 1024);\n",
        );

        const alignedReport = await runHostedCompatPreflight({
            projectDir: dir,
            projectRef: "proj_demo",
            env: {},
            http: {
                get: async <T>(path: string) => {
                    if (path.endsWith("/storage/config")) {
                        return okResult({
                            fileSizeLimit: 1_073_741_824,
                            customFileSizeLimit: null,
                            platformMaxUploadBytes: 1_073_741_824,
                        } as unknown as T);
                    }
                    return { ok: false, status: 404, data: null as unknown as T };
                },
            },
        });

        expect(alignedReport.ok).toBe(true);
        expect(alignedReport.discovered.storageFileSizeLimitManaged).toBe(true);
        expect(alignedReport.discovered.storageFileSizeLimit).toBe(1_073_741_824);
        expect(alignedReport.discovered.storageBucketsManaged).toBe(true);
        expect(alignedReport.discovered.storageBuckets).toEqual([
            {
                id: "attachments",
                public: false,
                fileSizeLimit: 1_073_741_824,
                allowedMimeTypes: ["application/pdf", "application/zip"],
            },
        ]);

        const cappedClusterReport = await runHostedCompatPreflight({
            projectDir: dir,
            projectRef: "proj_demo",
            env: {},
            http: {
                get: async <T>(path: string) => {
                    if (path.endsWith("/storage/config")) {
                        return okResult({
                            fileSizeLimit: 524_288_000,
                            customFileSizeLimit: null,
                            platformMaxUploadBytes: 524_288_000,
                        } as unknown as T);
                    }
                    return { ok: false, status: 404, data: null as unknown as T };
                },
            },
        });

        expect(cappedClusterReport.ok).toBe(false);
        expect(
            cappedClusterReport.blockers.some((b) => b.code === "storage_limit_exceeds_platform_ceiling"),
        ).toBe(true);
    });

    test("preflight warns when referenced VITE_* feature flags are unset or excluded by explicit frontend.buildEnv", async () => {
        const dir = await makeTempProject();
        await mkdir(join(dir, "src"), { recursive: true });
        await writeFile(
            join(dir, "package.json"),
            JSON.stringify({ name: "demo-web", dependencies: { vite: "^6.0.0" } }),
        );
        await writeFile(
            join(dir, "src", "upload.ts"),
            [
                "const url = import.meta.env.VITE_SUPABASE_URL;",
                "export const resumable = import.meta.env.VITE_EXAMPLE_RESUMABLE_UPLOADS === 'true';",
            ].join("\n"),
        );
        await writeFile(
            join(dir, "supacloud.json"),
            JSON.stringify({
                frontend: {
                    outputDirectory: "dist",
                    buildEnv: ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY"],
                },
            }),
        );

        const report = await runHostedCompatPreflight({
            projectDir: dir,
            env: {},
        });

        expect(report.ok).toBe(true);
        expect(
            report.warnings.some((w) =>
                w.code === "frontend_public_env_excluded_by_build_env"
                && w.message.includes("VITE_EXAMPLE_RESUMABLE_UPLOADS"),
            ),
        ).toBe(true);
        expect(
            report.warnings.some((w) =>
                w.code === "frontend_public_env_unset"
                && w.message.includes("VITE_EXAMPLE_RESUMABLE_UPLOADS"),
            ),
        ).toBe(true);
    });

    test("createBuildEnvironment and buildAndPublishFrontendDirectory preserve all VITE_* flags when buildEnv is omitted", async () => {
        const dir = await makeTempProject();
        await writeFile(
            join(dir, "package.json"),
            JSON.stringify({
                name: "demo-web",
                scripts: {
                    build: "node -e \"require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/env.json',JSON.stringify({url:process.env.VITE_SUPABASE_URL,anon:process.env.VITE_SUPABASE_ANON_KEY,resumable:process.env.VITE_EXAMPLE_RESUMABLE_UPLOADS,envFlag:process.env.VITE_EXAMPLE_UPLOAD_CHUNK_MB}))\"",
                },
            }),
        );
        await writeFile(
            join(dir, "supacloud.json"),
            JSON.stringify({
                vars: {
                    VITE_EXAMPLE_RESUMABLE_UPLOADS: "true",
                },
                context: {
                    default_environment: "production",
                    environments: {
                        production: {
                            public: {
                                VITE_EXAMPLE_UPLOAD_CHUNK_MB: "16",
                            },
                        },
                    },
                },
                frontend: {
                    id: "dep_1",
                    buildCommand: "node -e \"require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/env.json',JSON.stringify({url:process.env.VITE_SUPABASE_URL,anon:process.env.VITE_SUPABASE_ANON_KEY,resumable:process.env.VITE_EXAMPLE_RESUMABLE_UPLOADS,chunkMb:process.env.VITE_EXAMPLE_UPLOAD_CHUNK_MB}))\"",
                    outputDirectory: "dist",
                },
            }),
        );

        const parsedCfg = await readDeployConfig(dir, "production");
        expect(parsedCfg.publicVars).toEqual({
            VITE_EXAMPLE_RESUMABLE_UPLOADS: "true",
            VITE_EXAMPLE_UPLOAD_CHUNK_MB: "16",
        });

        const buildEnvCheck = createBuildEnvironment(
            undefined,
            { VITE_EXAMPLE_RESUMABLE_UPLOADS: "true" },
            ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY"],
        );
        expect(buildEnvCheck.env.VITE_EXAMPLE_RESUMABLE_UPLOADS).toBe("true");
        expect(buildEnvCheck.missing).toEqual(["VITE_SUPABASE_ANON_KEY", "VITE_SUPABASE_URL"]);

        const fakeHttp = {
            get: async (path: string) => {
                if (path === "/v1/projects/proj_demo/frontend/deployments") {
                    return okResult([
                        {
                            id: "dep_1",
                            name: "demo-web",
                            framework: "vite",
                            build_command: "",
                            output_dir: "dist",
                            deployment_url: "https://app.example.com",
                        },
                    ]);
                }
                if (path === "/v1/projects/proj_demo/endpoint/projection") {
                    return okResult({
                        endpoints: {
                            api: { origin: "https://api.example.com" },
                        },
                    });
                }
                if (path === "/v1/projects/proj_demo/api-keys") {
                    return okResult([
                        { name: "anon", api_key: "anon-public-jwt" },
                    ]);
                }
                if (path === "/v1/projects/proj_demo/frontend/deployments/dep_1/releases/rel_1") {
                    return okResult({
                        release: {
                            id: "rel_1",
                            deployment_id: "dep_1",
                            status: "ready",
                            file_count: 1,
                            total_bytes: 120,
                            tree_sha256: "a".repeat(64),
                        },
                    });
                }
                if (path === "/v1/projects/proj_demo/frontend/deployments/dep_1/active-release") {
                    return okResult({
                        deployment_id: "dep_1",
                        active_release_id: "rel_1",
                        deployment_url: "https://app.example.com",
                    });
                }
                return { ok: false, status: 404, data: {} };
            },
            post: async () => okResult({}),
            postForm: async () => okResult({}),
            postReleaseMutation: async (path: string) => {
                if (path.endsWith("/releases")) {
                    return okResult({
                        release: {
                            id: "rel_1",
                            deployment_id: "dep_1",
                            status: "ready",
                            file_count: 1,
                            total_bytes: 120,
                        },
                    });
                }
                if (path.endsWith("/activate")) {
                    return okResult({
                        activation_id: "act_1",
                        deployment_id: "dep_1",
                        active_release_id: "rel_1",
                        deployment_url: "https://app.example.com",
                    });
                }
                return { ok: false, status: 404, data: {} };
            },
        } as unknown as HttpTransport;

        await buildAndPublishFrontendDirectory(fakeHttp, {
            projectRef: "proj_demo",
            projectDirectory: dir,
            configRoot: dir,
            deploymentId: "dep_1",
            buildCommand: parsedCfg.frontend?.buildCommand,
            outputDirectory: "dist",
            buildEnv: undefined,
            defaultBuildEnv: ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY"],
            environmentName: "production",
            environmentVariables: {},
            json: true,
        });

        const builtEnv = JSON.parse(await readFile(join(dir, "dist", "env.json"), "utf8")) as Record<string, string>;
        expect(builtEnv).toEqual({
            url: "https://api.example.com",
            anon: "anon-public-jwt",
            resumable: "true",
            chunkMb: "16",
        });
    });

    test("ship converges project Storage fileSizeLimit from supabase/config.toml via PATCH /storage/config", async () => {
        const dir = await makeTempProject();
        await mkdir(join(dir, "supabase"), { recursive: true });
        await writeFile(
            join(dir, "supabase", "config.toml"),
            '[storage]\nfile_size_limit = "1GiB"\n',
        );

        const patches: Array<{ path: string; body: unknown }> = [];
        const fakeHttp = {
            get: async (path: string) => {
                if (path === "/v1/projects/proj_demo/storage/config") {
                    return okResult({
                        fileSizeLimit: 1_073_741_824,
                        customFileSizeLimit: null,
                        platformMaxUploadBytes: 1_073_741_824,
                    });
                }
                if (path === "/v1/projects/proj_demo/api-keys") {
                    return okResult({
                        url: "https://api.example.com",
                        anon_key: "anon-public-jwt",
                    });
                }
                return { ok: false, status: 404, data: {} };
            },
            patch: async (path: string, body: unknown) => {
                patches.push({ path, body });
                return okResult({
                    fileSizeLimit: 1_073_741_824,
                    customFileSizeLimit: 1_073_741_824,
                    platformMaxUploadBytes: 1_073_741_824,
                });
            },
        } as unknown as HttpTransport;

        const tools = captureTools((server) =>
            registerGraduationTools(server, {
                http: fakeHttp,
                projectRef: "proj_demo",
                cwd: dir,
                fetchFn: (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch,
            }),
        );

        const shipRes = await tools.ship!.invoke({
            action: "deploy",
            skip_frontend: true,
            skip_smoke: true,
            format: "json",
        });
        expect(shipRes.isError).not.toBe(true);
        expect(patches).toEqual([
            {
                path: "/v1/projects/proj_demo/storage/config",
                body: { fileSizeLimit: 1_073_741_824 },
            },
        ]);
        const receipt = JSON.parse(shipRes.content[0]!.text) as Record<string, unknown>;
        expect(receipt.storage_config).toEqual({
            converged: true,
            file_size_limit: 1_073_741_824,
        });
    });

    test("storage CLI supports human-readable file_size_limit, limits_get, limits_set, and execution-policy classification", async () => {
        const prodCtx = {
            ...resolveSupaCloudContext(
                {
                    SUPACLOUD_API_URL: "https://studio.supacloud.test",
                    SUPACLOUD_API_TOKEN: "ctx-fixture",
                    SUPACLOUD_PROJECT_REF: "proj_demo",
                },
                tmpdir(),
            ),
            production: true,
            projectRef: "proj_demo",
        };
        expect(() =>
            authorizeExecution("storage", { action: "limits_get", ref: "proj_demo" }, { context: prodCtx }),
        ).not.toThrow();
        expect(() =>
            authorizeExecution("storage", { action: "limits_set", ref: "proj_demo" }, { context: prodCtx }),
        ).toThrow(/confirm-production/);

        let customLimit: number | null = null;
        const fakeHttp = {
            get: async (path: string) => {
                if (path === "/v1/projects/proj_demo/storage/config") {
                    return okResult({
                        fileSizeLimit: customLimit ?? 1_073_741_824,
                        customFileSizeLimit: customLimit,
                        platformMaxUploadBytes: 1_073_741_824,
                        oneShotMaxUploadBytes: 1_073_741_824,
                        tusMaxSizeBytes: 1_073_741_824,
                    });
                }
                if (path === "/v1/projects/proj_demo/storage/buckets/docs") {
                    return okResult({
                        id: "docs",
                        name: "docs",
                        public: false,
                        file_size_limit: 1_073_741_824,
                        allowed_mime_types: null,
                        revision: "1",
                    });
                }
                return { ok: false, status: 404, data: {} };
            },
            post: async (path: string, body: Record<string, unknown>) => {
                if (path === "/v1/projects/proj_demo/storage/buckets") {
                    expect(body.file_size_limit).toBe(1_073_741_824);
                    return okResult({
                        id: "docs",
                        name: "docs",
                        public: false,
                    });
                }
                return { ok: false, status: 404, data: {} };
            },
            patch: async (path: string, body: Record<string, unknown>) => {
                expect(path).toBe("/v1/projects/proj_demo/storage/config");
                customLimit = (body.fileSizeLimit as number | null) ?? null;
                return okResult({
                    fileSizeLimit: customLimit ?? 1_073_741_824,
                    customFileSizeLimit: customLimit,
                    platformMaxUploadBytes: 1_073_741_824,
                });
            },
        } as unknown as HttpTransport;

        const tools = captureTools((server) => registerStorageTools(server, fakeHttp));

        const createRes = await tools.storage!.invoke({
            action: "create_bucket",
            ref: "proj_demo",
            bucket: "docs",
            file_size_limit: "1GiB",
        });
        expect(createRes.isError).toBeUndefined();

        const setRes = await tools.storage!.invoke({
            action: "limits_set",
            ref: "proj_demo",
            file_size_limit: "500MiB",
        });
        expect(setRes.isError).toBeUndefined();
        expect(JSON.parse(setRes.content[0]!.text)).toMatchObject({
            ok: true,
            operation: "storage.limits_set",
            file_size_limit: 524_288_000,
            custom_file_size_limit: 524_288_000,
        });

        const getRes = await tools.storage!.invoke({
            action: "limits_get",
            ref: "proj_demo",
        });
        expect(getRes.isError).toBeUndefined();
        expect(JSON.parse(getRes.content[0]!.text)).toMatchObject({
            ok: true,
            operation: "storage.limits_get",
            file_size_limit: 524_288_000,
            platform_max_upload_bytes: 1_073_741_824,
        });

        const resetRes = await tools.storage!.invoke({
            action: "limits_set",
            ref: "proj_demo",
            reset: true,
        });
        expect(resetRes.isError).toBeUndefined();
        expect(JSON.parse(resetRes.content[0]!.text)).toMatchObject({
            ok: true,
            operation: "storage.limits_set",
            file_size_limit: 1_073_741_824,
            custom_file_size_limit: null,
        });
    });

    test("runtimeConfig injects /_supacloud/runtime-config.json on skipBuild and blocks placeholder/service_role leaks", async () => {
        expect(() =>
            synthesizeFrontendRuntimeConfig({
                VITE_FA_SUPAUTH_CLIENT_ID: "ci-placeholder-client",
            }),
        ).toThrow("Refusing to publish placeholder value");

        const fakeServiceJwt = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ role: "service_role" })).toString("base64url")}.sig`;
        expect(() =>
            synthesizeFrontendRuntimeConfig({
                VITE_SUPABASE_ANON_KEY: fakeServiceJwt,
            }),
        ).toThrow("service_role");

        const dir = await makeTempProject();
        await mkdir(join(dir, "dist"), { recursive: true });
        await writeFile(join(dir, "dist", "index.html"), "<!doctype html><html><body>app</body></html>\n");
        await writeFile(
            join(dir, "package.json"),
            JSON.stringify({ name: "fa-web", private: true }),
        );
        await writeFile(
            join(dir, "supacloud.json"),
            JSON.stringify({
                context: {
                    default_environment: "production",
                    environments: {
                        production: {
                            public: {
                                VITE_FA_SUPAUTH_CLIENT_ID: "a8098c1a-f86e-11da-bd1a-00112444be1e",
                                VITE_FA_IM_WEB_URL: "https://im.prod.example.com",
                            },
                        },
                    },
                },
                frontend: {
                    outputDirectory: "dist",
                    runtimeConfig: true,
                },
            }),
        );

        let createdDeploymentBody: Record<string, unknown> | undefined;
        const fakeHttp = {
            get: async (path: string) => {
                if (path === "/v1/projects/proj_fa/frontend/deployments") {
                    return okResult([]);
                }
                if (path === "/v1/projects/proj_fa/endpoint/projection") {
                    return okResult({ endpoints: { api: { origin: "https://api.prod.example.com" } } });
                }
                if (path === "/v1/projects/proj_fa/api-keys") {
                    return okResult([{ name: "anon", api_key: "anon-prod-key" }]);
                }
                if (path === "/v1/projects/proj_fa/frontend/deployments/dep_fa/releases/rel_fa") {
                    return okResult({
                        release: {
                            id: "rel_fa",
                            deployment_id: "dep_fa",
                            status: "ready",
                            file_count: 2,
                            total_bytes: 256,
                            tree_sha256: "b".repeat(64),
                        },
                    });
                }
                if (path === "/v1/projects/proj_fa/frontend/deployments/dep_fa/active-release") {
                    return okResult({
                        deployment_id: "dep_fa",
                        active_release_id: "rel_fa",
                        deployment_url: "https://fa.prod.example.com",
                    });
                }
                return { ok: false, status: 404, data: {} };
            },
            post: async (path: string, body: Record<string, unknown>) => {
                if (path === "/v1/projects/proj_fa/frontend/deployments") {
                    createdDeploymentBody = body;
                    return okResult({
                        id: "dep_fa",
                        name: "fa-web",
                        framework: "svelte",
                        build_command: "",
                        output_dir: "dist",
                        deployment_url: "https://fa.prod.example.com",
                    });
                }
                return okResult({});
            },
            postForm: async () => okResult({}),
            postReleaseMutation: async (path: string) => {
                if (path.endsWith("/releases")) {
                    return okResult({
                        release: { id: "rel_fa", deployment_id: "dep_fa", status: "ready", file_count: 2, total_bytes: 256 },
                    });
                }
                if (path.endsWith("/activate")) {
                    return okResult({
                        activation_id: "act_fa",
                        deployment_id: "dep_fa",
                        active_release_id: "rel_fa",
                        deployment_url: "https://fa.prod.example.com",
                    });
                }
                return { ok: false, status: 404, data: {} };
            },
        } as unknown as HttpTransport;

        await buildAndPublishFrontendDirectory(fakeHttp, {
            projectRef: "proj_fa",
            projectDirectory: dir,
            configRoot: dir,
            framework: "svelte",
            environmentName: "production",
            skipBuild: true,
            defaultBuildEnv: ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY"],
            environmentVariables: {},
        });

        expect(createdDeploymentBody?.cache_rules).toEqual([
            { path: "/_supacloud/runtime-config.json", cache_control: "no-store" },
        ]);
        const runtimeCfgRaw = await readFile(join(dir, "dist", "_supacloud", "runtime-config.json"), "utf8");
        expect(JSON.parse(runtimeCfgRaw)).toEqual({
            VITE_FA_IM_WEB_URL: "https://im.prod.example.com",
            VITE_FA_SUPAUTH_CLIENT_ID: "a8098c1a-f86e-11da-bd1a-00112444be1e",
            VITE_SUPABASE_ANON_KEY: "anon-prod-key",
            VITE_SUPABASE_URL: "https://api.prod.example.com",
        });
    });

    test("preflight detects CI Bun runtime drift (.cnb.yml), placeholder SUPAUTH_CLIENT_ID, and unregistered OAuth client_id", async () => {
        const dir = await makeTempProject();
        await writeFile(
            join(dir, "package.json"),
            JSON.stringify({ name: "xigu-fa", packageManager: "bun@1.5.0" }),
        );
        await writeFile(
            join(dir, ".cnb.yml"),
            "main:\n  push:\n    - docker:\n        image: oven/bun:1.4.5\n",
        );

        // 1. Offline with ci-placeholder-client -> warning for both CI drift and placeholder client_id
        const offlineReport = await runHostedCompatPreflight({
            projectDir: dir,
            env: { VITE_FA_SUPAUTH_CLIENT_ID: "ci-placeholder-client" },
        });
        expect(offlineReport.ok).toBe(true);
        expect(offlineReport.discovered.packageManager).toBe("bun@1.5.0");
        expect(offlineReport.warnings.some((w) => w.code === "ci_runtime_version_drift" && w.file === ".cnb.yml")).toBe(true);
        expect(offlineReport.warnings.some((w) => w.code === "placeholder_oauth_client_id")).toBe(true);

        // 2. Hosted target with ci-placeholder-client -> blocker
        const placeholderHosted = await runHostedCompatPreflight({
            projectDir: dir,
            projectRef: "proj_fa",
            env: { VITE_FA_SUPAUTH_CLIENT_ID: "ci-placeholder-client" },
        });
        expect(placeholderHosted.ok).toBe(false);
        expect(placeholderHosted.blockers.some((b) => b.code === "placeholder_oauth_client_id")).toBe(true);

        // 3. Fix .cnb.yml to bun 1.5.0, pass real UUID not yet registered on remote project -> unregistered_oauth_client_id blocker
        await writeFile(
            join(dir, ".cnb.yml"),
            "main:\n  push:\n    - docker:\n        image: oven/bun:1.5.0\n",
        );
        const unregisteredHosted = await runHostedCompatPreflight({
            projectDir: dir,
            projectRef: "proj_fa",
            env: { VITE_FA_SUPAUTH_CLIENT_ID: "a8098c1a-f86e-11da-bd1a-00112444be1e" },
            http: {
                get: async <T>(path: string) => {
                    if (path.endsWith("/auth/oauth-clients")) {
                        return okResult({
                            clients: [{ client_id: "other-registered-client", redirect_uris: ["https://fa.example.com/callback"] }],
                        } as unknown as T);
                    }
                    return { ok: false, status: 404, data: null as unknown as T };
                },
            },
        });
        expect(unregisteredHosted.ok).toBe(false);
        expect(unregisteredHosted.warnings.some((w) => w.code === "ci_runtime_version_drift")).toBe(false);
        expect(unregisteredHosted.blockers.some((b) => b.code === "unregistered_oauth_client_id")).toBe(true);

        // 4. Registered client_id passes cleanly
        const registeredHosted = await runHostedCompatPreflight({
            projectDir: dir,
            projectRef: "proj_fa",
            env: { VITE_FA_SUPAUTH_CLIENT_ID: "a8098c1a-f86e-11da-bd1a-00112444be1e" },
            http: {
                get: async <T>(path: string) => {
                    if (path.endsWith("/auth/oauth-clients")) {
                        return okResult({
                            clients: [{ client_id: "a8098c1a-f86e-11da-bd1a-00112444be1e", redirect_uris: ["https://fa.example.com/callback"] }],
                        } as unknown as T);
                    }
                    return { ok: false, status: 404, data: null as unknown as T };
                },
            },
        });
        expect(registeredHosted.ok).toBe(true);
    });
});
