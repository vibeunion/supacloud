import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBuildEnvironment, createFrontendArchive, registerDeployTools } from "./deploy-tools";
import { registerFrontendTools } from "./frontend-tools";
import { registerDeveloperExperienceTools } from "./developer-experience-tools";
import { requireProjectDeploymentProtocol } from "./project-deployment";
import { publishFrontendRelease } from "./frontend-release-control";
import type { ToolInvocation, ToolResult } from "../tool-server";
import type { ToolSchema } from "../schema";
import { HttpTransport } from "../transports/http";

const CLI_ENTRYPOINT = fileURLToPath(new URL("../../index.ts", import.meta.url));
const temporaryDirectories: string[] = [];
const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];
const protocol = {
    protocol: "supacloud.project-deployment.v1", project_ref: "test-ref", environment_id: "test",
};

afterEach(async () => {
    for (const server of servers.splice(0)) server.stop(true);
    await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function workspace(config: object = { application: { id: "orders", environmentId: "test" } }) {
    const directory = await mkdtemp(join(tmpdir(), "supacloud-deploy-test-"));
    temporaryDirectories.push(directory);
    await mkdir(join(directory, "dist", "assets"), { recursive: true });
    await writeFile(join(directory, "dist", "index.html"), "<h1>hello</h1>\n");
    await writeFile(join(directory, "dist", "assets", "app.js"), "console.log('hello');\n");
    await writeFile(join(directory, "supacloud.json"), JSON.stringify(config));
    return directory;
}

function server(handler?: (request: Request) => Response | Promise<Response>) {
    const requests: string[] = [];
    const instance = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch(request) {
            const path = new URL(request.url).pathname;
            requests.push(`${request.method} ${path}`);
            return handler?.(request) ?? Response.json(protocol);
        },
    });
    servers.push(instance);
    return { requests, url: instance.url.origin, http: new HttpTransport({ baseUrl: instance.url.origin, token: "fixture" }) };
}

function deploy(http: HttpTransport, directory: string, options: {
    application?: { id: string; environmentId: string; configurationPath?: string; configurationId?: string };
    release?: (args: Record<string, unknown>) => Promise<ToolResult>;
} = {}) {
    let callback: ToolInvocation | undefined;
    let schema: ToolSchema | undefined;
    const calls: Record<string, unknown>[] = [];
    registerDeployTools({
        tool(_name, _description, shape, handler) { callback = handler; schema = shape; },
    }, http, {
        cwd: directory, projectRef: "test-ref", environment: "test",
        application: options.application,
        applicationRelease: async args => {
            calls.push(args);
            return options.release?.(args) ?? { content: [{ type: "text", text: '{"ok":true}' }] };
        },
    });
    return { run: (input: unknown = {}) => callback!(input), calls, schema };
}

async function runCli(directory: string, apiUrl: string, args: readonly string[], env: Record<string, string> = {}) {
    const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => (
        !name.startsWith("SUPACLOUD_") && !name.startsWith("SUPABASE_")
        && !name.startsWith("MANAGEMENT_API_")
    )));
    const child = Bun.spawn([process.execPath, CLI_ENTRYPOINT, ...args], {
        cwd: directory,
        env: {
            ...environment, SUPACLOUD_API_URL: apiUrl, SUPACLOUD_API_TOKEN: "fixture",
            SUPACLOUD_PROJECT_REF: "test-ref", SUPACLOUD_ENV: "test", ...env,
        },
        stdout: "pipe", stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
}

describe("current deployment only", () => {
    test("uses the repository application and selected environment, then delegates once", async () => {
        const directory = await workspace({ application: { id: "orders", environmentId: "production" } });
        const api = server();
        const tool = deploy(api.http, directory);
        await tool.run({ format: "json" });
        expect(tool.calls).toEqual([{
            action: "release", ref: "test-ref", id: "orders", environment_id: "test",
            root: directory, format: "json",
        }]);
        expect(api.requests).toEqual([
            "GET /v1/projects/test-ref/environments/test/deployments/protocol",
            "GET /v1/projects/test-ref/applications/orders/environments/test/runtime",
        ]);
    });

    test("profile binding needs neither frontend configuration nor a local configuration revision", async () => {
        const directory = await workspace({});
        const api = server();
        const tool = deploy(api.http, directory, { application: { id: "orders", environmentId: "test" } });
        await tool.run();
        expect(tool.calls).toHaveLength(1);
        expect(tool.calls[0]).not.toHaveProperty("configuration_id");
        expect(tool.calls[0]).not.toHaveProperty("web_release");
    });

    test("initialization makes application binding optional for static assets", async () => {
        const directory = await workspace();
        const api = server();
        await rm(join(directory, "supacloud.json"));
        const tools = deploy(api.http, directory);
        const result = await tools.run({ action: "init", root: directory, format: "json" });
        expect(result.content[0]?.text).toContain("SUPACLOUD_APPLICATION_ID");
        expect(await readFile(join(directory, ".env.supacloud.test.example"), "utf8"))
            .toContain("# Optional for executable application delivery: SUPACLOUD_APPLICATION_ID=<application-id>");
    });

    test.each([
        { application: { id: "orders", environmentId: "test" } },
        { frontend: { outputDirectory: "dist" } },
    ])("environment inspection accepts application or standalone frontend configuration: %j", async config => {
        const directory = await workspace(config);
        await writeFile(join(directory, ".env.supacloud.test"), [
            "SUPACLOUD_ENV=test", "SUPACLOUD_API_URL=https://management.example.com",
            "SUPACLOUD_API_TOKEN=private-profile-token", "SUPACLOUD_PROJECT_REF=test-ref",
        ].join("\n"));
        const tools = new Map<string, ToolInvocation>();
        registerDeveloperExperienceTools({
            tool(name, _description, _schema, handler) { tools.set(name, handler); },
        });
        const result = await tools.get("env")!({ action: "check", root: directory, format: "json" });
        expect(JSON.parse(result.content[0]!.text)).toMatchObject({
            environments: [{ deployReady: true, deployMissing: [] }],
        });
        expect(result.content[0]?.text).not.toContain("private-profile-token");
    });

    test.each(["target", "id", "build_command", "output_dir", "plan", "diff", "dry_run"])(
        "rejects removed %s even when false, before HTTP or delegation", async flag => {
            const directory = await workspace();
            const api = server();
            const tool = deploy(api.http, directory);
            await expect(tool.run({ [flag]: false })).rejects.toThrow("DEPLOYMENT_UPGRADE_REQUIRED");
            expect(tool.schema).not.toHaveProperty(flag);
            expect(tool.calls).toEqual([]);
            expect(api.requests).toEqual([]);
        },
    );

    test.each([
        {},
        { targets: { api: { type: "edge_function", root: "." } } },
    ])("rejects standalone deployment configuration without guessing an application: %j", async config => {
        const directory = await workspace(config);
        const api = server();
        const tool = deploy(api.http, directory);
        await expect(tool.run({ skip_build: true })).rejects.toThrow("supacloud deploy");
        expect(api.requests).toEqual([]);
        expect(tool.calls).toEqual([]);
    });

    test("rejects a historical release manifest before any remote access", async () => {
        const directory = await workspace();
        await writeFile(join(directory, "deploy-manifest.json"), "{}");
        const api = server();
        await expect(deploy(api.http, directory).run()).rejects.toThrow("DEPLOYMENT_UPGRADE_REQUIRED");
        expect(api.requests).toEqual([]);
    });

    test("runs two-phase deploy for edge_function targets and aborts before applicationRelease if phase 1 fails", async () => {
        const directory = await workspace({
            application: { id: "orders" },
            targets: { api: { type: "edge_function", root: ".", slug: "api", entrypoint: "index.ts" } },
        });
        await writeFile(join(directory, "index.ts"), "export default { fetch: () => new Response('ok') };\n");
        const api = server(() =>
            Response.json({ message: "function release unavailable" }, { status: 500 }),
        );
        const tool = deploy(api.http, directory);
        await expect(tool.run()).rejects.toThrow("Two-phase deployment aborted");
        expect(api.requests.some((r) => r.includes("/function-releases"))).toBe(true);
        expect(tool.calls).toEqual([]);
    });

    test("rejects conflicting configuration sources before remote access", async () => {
        const directory = await workspace();
        const api = server();
        const tool = deploy(api.http, directory, {
            application: { id: "orders", environmentId: "test", configurationId: "id", configurationPath: "path" },
        });
        await expect(tool.run()).rejects.toThrow("only one");
        expect(api.requests).toEqual([]);
    });

    test.each([
        { status: 404, data: {} }, { status: 200, data: { ...protocol, protocol: "old" } },
        { status: 200, data: { ...protocol, environment_id: "production" } },
        { status: 200, data: { ...protocol, project_ref: "other" } },
    ])("fails closed on a missing, old or cross-environment protocol: %j", async scenario => {
        const directory = await workspace({
            application: { id: "orders" },
            frontend: { buildCommand: "touch build-ran", outputDirectory: "dist" },
        });
        const api = server(() => Response.json(scenario.data, { status: scenario.status }));
        const tool = deploy(api.http, directory);
        await expect(tool.run()).rejects.toThrow("DEPLOYMENT_PROTOCOL_MISMATCH");
        expect(api.requests).toHaveLength(1);
        expect(tool.calls).toEqual([]);
        await expect(readFile(join(directory, "build-ran"))).rejects.toThrow();
    });

    test.each([401, 403, 429, 503])("does not mislabel HTTP %s as a version mismatch or retry", async status => {
        const api = server(() => Response.json({}, { status }));
        await expect(requireProjectDeploymentProtocol(api.http, "test-ref", "test"))
            .rejects.toThrow("DEPLOYMENT_PROTOCOL_UNAVAILABLE");
        expect(api.requests).toHaveLength(1);
    });

    test("an unreadable protocol response stops before any write", async () => {
        const api = server(() => Response.json(null));
        await expect(requireProjectDeploymentProtocol(api.http, "test-ref", "test"))
            .rejects.toThrow("DEPLOYMENT_PROTOCOL_UNAVAILABLE");
        expect(api.requests).toHaveLength(1);
    });

    test.each(["deploy_git", "deploy_upload", "redeploy", "upload_release", "activate_release"])(
        "removes frontend %s from metadata and rejects it before HTTP", async action => {
            const api = server();
            let callback: ToolInvocation | undefined;
            let shape: ToolSchema | undefined;
            registerFrontendTools({
                tool(_name, _description, schema, handler) { callback = handler; shape = schema; },
            }, api.http);
            expect(JSON.stringify(shape)).not.toContain(`"${action}"`);
            await expect(callback!({ action })).rejects.toThrow("npm install -g @supacloud/cli@latest");
            expect(api.requests).toEqual([]);
        },
    );

    test.each([
        { args: ["deploy", "--target=web"] }, { args: ["deploy", "--plan"] },
        { args: ["frontend", "upload_release", "--archive_path", "does-not-exist"] },
    ])("CLI gives upgrade guidance for removed invocation %j", async ({ args }) => {
        const directory = await workspace();
        const api = server();
        const result = await runCli(directory, api.url, args);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("DEPLOYMENT_UPGRADE_REQUIRED");
        expect(api.requests).toEqual([]);
    });

    test("retains read-only and production confirmation protection before protocol reads", async () => {
        const directory = await workspace();
        const api = server();
        const environments: Record<string, string>[] = [
            { SUPACLOUD_READ_ONLY: "true" }, { SUPACLOUD_ENV: "production" },
        ];
        for (const env of environments) {
            const result = await runCli(directory, api.url, ["deploy"], env);
            expect(result.exitCode).toBe(1);
        }
        expect(api.requests).toEqual([]);
    });

    test("explicit backend deployment neither builds nor uploads the configured frontend", async () => {
        const directory = await workspace({
            application: { id: "orders", environmentId: "test" },
            frontend: { id: "web", root: ".", buildCommand: "touch build-ran", outputDirectory: "dist" },
        });
        const api = server();
        const tool = deploy(api.http, directory);
        await tool.run({ backend: true, format: "json" });
        expect(tool.calls).toHaveLength(1);
        expect(tool.calls[0]).not.toHaveProperty("web_release");
        expect(api.requests).toEqual([
            "GET /v1/projects/test-ref/environments/test/deployments/protocol",
            "GET /v1/projects/test-ref/applications/orders/environments/test/runtime",
        ]);
        await expect(readFile(join(directory, "build-ran"))).rejects.toThrow();
    });

    test.each([
        "static", "mixed", "initial", "conflict", "unknown", "unchanged", "tree-mismatch",
        "cli", "lazy", "upload-unknown", "upload-malformed", "upload-rejected", "upload-pending",
        "active-stale", "activation-stale", "active-tree-mismatch", "active-unavailable",
        "active-nonfinal", "active-foreign", "active-malformed",
    ] as const)(
        "assets-only publication preserves backend boundaries: %s", async mode => {
            const directory = await workspace({
                ...(mode === "mixed" ? { application: { id: "orders" },
                    targets: {
                        api: { type: "edge_function", root: "." },
                        web: { type: "frontend", root: ".", id: "web", outputDirectory: "dist" },
                    },
                } : { frontend: {
                    id: "web", root: ".", outputDirectory: "dist",
                    ...(mode === "cli" ? {
                        buildCommand: "node -e \"require('node:fs').appendFileSync('build-ran','once'); console.log('build-output'); console.error('build-diagnostic')\"",
                    } : {}),
                } }),
            });
            if (mode === "mixed") {
                await mkdir(join(directory, "supacloud", "example"), { recursive: true });
                await writeFile(join(directory, "supacloud", "example", "deploy-manifest.json"), '{"keep":true}');
            }
            const archive = await createFrontendArchive(join(directory, "dist"));
            const release = {
                schema: "supacloud.frontend-release.v2", project_ref: "test-ref", deployment_id: "web",
                release_id: archive.sha256, sha256: archive.sha256, tree_sha256: archive.treeSha256,
                size_bytes: archive.archiveBytes, file_count: archive.fileCount,
                created_at: "2026-10-14T00:00:00.000Z", kind: "prebuilt_static", archive_format: "tar.zst",
            };
            await archive.cleanup();
            const previous = { ...release, release_id: "a".repeat(64), sha256: "a".repeat(64),
                tree_sha256: mode === "unchanged" ? release.tree_sha256 : "b".repeat(64) };
            let active = previous;
            const previousActivation = crypto.randomUUID();
            let activationId: string = previousActivation;
            let activations = 0;
            const base = "/v1/projects/test-ref/frontend/deployments/web";
            const api = server(async request => {
                const path = new URL(request.url).pathname;
                if (path.endsWith("/protocol")) return Response.json(protocol);
                if (request.method === "GET" && path.endsWith("/frontend/deployments")) {
                    return Response.json([{ id: "web", name: "web", framework: "static", output_dir: "dist" }]);
                }
                if (request.method === "GET" && path === `${base}/active-release`) {
                    if (activations > 0 && mode === "active-unavailable") return Response.json({}, { status: 403 });
                    const observed = activations > 0 && mode === "active-stale" ? previous
                        : activations > 0 && mode === "active-tree-mismatch" ? { ...active, tree_sha256: "e".repeat(64) }
                        : active;
                    return Response.json({
                        project_ref: activations > 0 && mode === "active-foreign" ? "foreign" : "test-ref",
                        deployment_id: "web",
                        active_release_id: mode === "initial" && activations === 0 ? null : observed.release_id,
                        active_activation_id: mode === "initial" && activations === 0 ? null
                            : activations > 0 && mode === "activation-stale" ? previousActivation : activationId,
                        releases: (mode === "initial" && activations === 0)
                            || (activations > 0 && mode === "active-malformed") ? [] : [observed],
                        next_cursor: null,
                    }, { status: activations > 0 && mode === "active-nonfinal" ? 202 : 200 });
                }
                if (path === `${base}/releases` && request.method === "POST") {
                    expect((await request.arrayBuffer()).byteLength).toBe(release.size_bytes);
                    expect(request.headers.get("x-supacloud-content-sha256")).toBe(release.sha256);
                    if (mode === "upload-rejected") return Response.json({}, { status: 403 });
                    if (mode === "upload-unknown") return Response.json({}, { status: 503 });
                    if (mode === "upload-malformed") return Response.json({}, { status: 201 });
                    return Response.json({ project_ref: "test-ref", deployment_id: "web",
                        release: mode === "tree-mismatch" ? { ...release, tree_sha256: "c".repeat(64) } : release,
                    }, { status: mode === "upload-pending" ? 202 : 201 });
                }
                if (path === `${base}/releases/${release.release_id}` && request.method === "GET") {
                    return Response.json({ project_ref: "test-ref", deployment_id: "web", release },
                        { status: mode === "upload-pending" ? 202 : 200 });
                }
                if (path === `${base}/releases/${release.release_id}/activate` && request.method === "POST") {
                    activations++;
                    const body = await request.json() as Record<string, unknown>;
                    expect(body.expected_active_release_id).toBe(mode === "initial" ? "absent" : previous.release_id);
                    expect(body.expected_activation_id).toBe(mode === "initial" ? "absent" : previousActivation);
                    expect(typeof body.mutation_id).toBe("string");
                    if (mode === "conflict") return Response.json({ code: "CONFLICT" }, { status: 409 });
                    active = release;
                    activationId = String(body.mutation_id);
                    if (mode === "unknown") return Response.json({}, { status: 503 });
                    return Response.json({
                        project_ref: "test-ref", deployment_id: "web",
                        active_release_id: release.release_id, activation_id: activationId, release,
                        mutation: { mutation_id: activationId, status: "succeeded", replayed: false },
                    });
                }
                return Response.json({ code: "UNEXPECTED_REQUEST" }, { status: 404 });
            });
            const tool = deploy(api.http, directory);
            let result: ToolResult;
            if (mode === "cli") {
                const processResult = await runCli(directory, api.url, ["deploy", "--format", "json"]);
                expect(processResult.exitCode).toBe(0);
                expect(processResult.stderr).toContain("build-output");
                expect(processResult.stderr).toContain("build-diagnostic");
                expect(await readFile(join(directory, "build-ran"), "utf8")).toBe("once");
                result = { content: [{ type: "text", text: processResult.stdout }] };
            } else if (mode === "lazy") {
                let created = 0;
                let archivePath = "";
                result = await publishFrontendRelease(api.http, "test-ref", "web", async () => {
                    created++;
                    const archive = await createFrontendArchive(join(directory, "dist"));
                    archivePath = archive.archivePath;
                    return archive;
                }, release.tree_sha256);
                expect(created).toBe(1);
                await expect(readFile(archivePath)).rejects.toThrow();
            } else {
                const compression = mode === "unchanged" ? spyOn(Bun, "zstdCompress").mockImplementation(() => {
                    throw new Error("Unchanged deployment must not compress an archive");
                }) : undefined;
                try {
                    result = await tool.run({ skip_build: true });
                    if (compression) expect(compression).not.toHaveBeenCalled();
                } finally {
                    compression?.mockRestore();
                }
            }
            const receipt = JSON.parse(result.content[0]!.text);
            expect(tool.calls).toEqual([]);
            expect(activations).toBe(["unchanged", "tree-mismatch", "upload-rejected", "upload-pending"].includes(mode) ? 0 : 1);
            if (mode === "conflict" || mode === "unknown" || mode.startsWith("active-") || mode === "activation-stale") {
                expect(result.isError).toBe(true);
                expect(receipt.mutation_id).toBeString();
                expect(receipt.target_release_id).toBe(release.release_id);
                expect(receipt.error.code).toBe(mode === "conflict" ? "HTTP_ERROR" : "OUTCOME_UNKNOWN");
            } else if (mode === "tree-mismatch" || mode === "upload-rejected" || mode === "upload-pending") {
                expect(result.isError).toBe(true);
            } else {
                expect(result.isError).not.toBe(true);
                expect(receipt.active_release_id).toBe(mode === "unchanged" ? previous.release_id : release.release_id);
            }
            if (mode === "mixed") {
                expect(await readFile(join(directory, "supacloud", "example", "deploy-manifest.json"), "utf8"))
                    .toBe('{"keep":true}');
            }
            expect(api.requests.every(path => path.includes("/frontend/") || path.endsWith("/protocol")
                || (mode === "unknown" && path.includes("/mutations/")))).toBe(true);
            const preflight = mode === "lazy" ? [] : [
                "GET /v1/projects/test-ref/environments/test/deployments/protocol",
                "GET /v1/projects/test-ref/frontend/deployments",
            ];
            if (mode === "unchanged") {
                expect(api.requests).toEqual([...preflight, `GET ${base}/active-release`]);
            } else if (!result.isError) {
                expect(api.requests).toEqual([
                    ...preflight, `GET ${base}/active-release`, ...(mode === "lazy" ? [] : [`POST ${base}/releases/plan`]), `POST ${base}/releases`,
                    ...(["upload-unknown", "upload-malformed"].includes(mode) ? [`GET ${base}/releases/${release.release_id}`] : []),
                    `POST ${base}/releases/${release.release_id}/activate`, `GET ${base}/active-release`,
                ]);
            }
        },
    );

    test("does not prepare an archive after a failed authority read", async () => {
        const api = server(() => Response.json({}, { status: 409 }));
        let prepared = false;
        const result = await publishFrontendRelease(api.http, "test-ref", "web", async () => {
            prepared = true;
            throw new Error("Archive preparation must not run");
        }, "a".repeat(64));
        expect(result.isError).toBe(true);
        expect(prepared).toBe(false);
        expect(api.requests).toEqual(["GET /v1/projects/test-ref/frontend/deployments/web/active-release"]);
    });

    test("cleans a lazily prepared archive when its upload fails", async () => {
        const api = server(() => Response.json({
            project_ref: "test-ref", deployment_id: "web",
            active_release_id: null, active_activation_id: null, releases: [], next_cursor: null,
        }));
        const directory = await workspace();
        let cleaned = false;
        await expect(publishFrontendRelease(api.http, "test-ref", "web", async () => ({
            archivePath: join(directory, "missing.tar.zst"),
            cleanup: async () => { cleaned = true; },
        }), "a".repeat(64))).rejects.toThrow();
        expect(cleaned).toBe(true);
        expect(api.requests).toHaveLength(1);
    });

    test("assets-only requires explicit frontend configuration before remote access", async () => {
        const directory = await workspace();
        const api = server();
        await expect(deploy(api.http, directory).run({ assets_only: true })).rejects.toThrow("frontend configuration");
        expect(api.requests).toEqual([]);
    });

    test("status is read-only in production and never builds or publishes", async () => {
        const directory = await workspace({ frontend: { buildCommand: "touch build-ran", outputDirectory: "dist" } });
        const deploymentId = "11234567-89ab-4def-8123-456789abcdef";
        const api = server(() => Response.json({
            schema: "supacloud.project-deployment-status.v1", deployment_id: deploymentId,
            operation: "application.release.deploy", project_ref: "test-ref", application_id: "orders",
            environment_id: "production", status: "pending", phase: "queued",
        }));
        const result = await runCli(directory, api.url, ["deploy", "--status", deploymentId], {
            SUPACLOUD_ENV: "production", SUPACLOUD_READ_ONLY: "true",
        });
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ status: "pending", phase: "queued" });
        expect(api.requests).toEqual([`GET /v1/projects/test-ref/environments/production/deployments/${deploymentId}`]);
        await expect(readFile(join(directory, "build-ran"))).rejects.toThrow();
    });

    test.each(["exact", "missing", "duplicate"] as const)(
        "assets-only selects an exact named site among multiple deployments: %s", async mode => {
            const directory = await workspace({ frontend: { name: "example-web", outputDirectory: "dist" } });
            const selected: string[] = [];
            const api = server(request => {
                const path = new URL(request.url).pathname;
                if (path.endsWith("/protocol")) return Response.json(protocol);
                if (path.endsWith("/frontend/deployments")) return Response.json([
                    { id: "fonts", name: "example-font-assets", framework: "static" },
                    ...(mode === "missing" ? [] : [{ id: "web", name: "example-web", framework: "static" }]),
                    ...(mode === "duplicate" ? [{ id: "other", name: "example-web", framework: "static" }] : []),
                ]);
                if (path.endsWith("/active-release")) selected.push(path);
                return Response.json({}, { status: 409 });
            });
            if (mode === "exact") {
                expect((await deploy(api.http, directory).run({ skip_build: true })).isError).toBe(true);
                expect(selected).toEqual(["/v1/projects/test-ref/frontend/deployments/web/active-release"]);
            } else {
                await expect(deploy(api.http, directory).run({ skip_build: true }))
                    .rejects.toThrow("Expected exactly one");
                expect(selected).toEqual([]);
            }
            expect(api.requests.every(value => value.startsWith("GET "))).toBe(true);
        },
    );

    test("explicit backend deployment still rejects a legacy manifest", async () => {
        const directory = await workspace({ frontend: { outputDirectory: "dist" } });
        await writeFile(join(directory, "deploy-manifest.json"), "{}");
        const api = server();
        await expect(deploy(api.http, directory).run({ skip_build: true, backend: true })).rejects.toThrow("DEPLOYMENT_UPGRADE_REQUIRED");
        expect(api.requests).toEqual([]);
    });

    test("assets-only retains production, read-only and target guards", async () => {
        const directory = await workspace({ frontend: { outputDirectory: "dist" } });
        const api = server();
        const guardEnvironments: Array<Record<string, string>> = [
            { SUPACLOUD_READ_ONLY: "true" }, { SUPACLOUD_ENV: "production" },
        ];
        for (const env of guardEnvironments) {
            const result = await runCli(directory, api.url, ["deploy", "--assets_only"], env);
            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain(env.SUPACLOUD_READ_ONLY ? "read-only" : "--confirm-production");
        }
        const foreign = await runCli(directory, api.url, [
            "deploy", "--assets_only", "--ref", "foreign", "--confirm-production", "foreign",
        ], { SUPACLOUD_ENV: "production" });
        expect(foreign.exitCode).toBe(1);
        expect(foreign.stderr).toContain("cannot target a different project");
        expect(api.requests).toEqual([]);
    });

    test("keeps sensitive build variables out and reports missing names without values", () => {
        const build = createBuildEnvironment(["VITE_API_URL", "PUBLIC_MISSING"], {
            VITE_API_URL: "https://test.example.com", SUPACLOUD_API_TOKEN: "private-token",
            SUPABASE_SERVICE_ROLE_KEY: "private-key",
        });
        expect(build.env.VITE_API_URL).toBe("https://test.example.com");
        expect(build.env.SUPACLOUD_API_TOKEN).toBeUndefined();
        expect(build.env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
        expect(build.missing).toEqual(["PUBLIC_MISSING"]);
    });

    test("rejects credential allowlists before HTTP", async () => {
        const directory = await workspace({
            application: { id: "orders" }, frontend: { buildEnv: ["SUPACLOUD_API_TOKEN"] },
        });
        const api = server();
        await expect(deploy(api.http, directory).run()).rejects.toThrow("sensitive variable");
        expect(api.requests).toEqual([]);
    });

    test("creates deterministic archives and rejects symlink contents", async () => {
        const directory = await workspace();
        const first = await createFrontendArchive(join(directory, "dist"));
        const second = await createFrontendArchive(join(directory, "dist"));
        try {
            expect(first.sha256).toBe(second.sha256);
            expect(first.treeSha256).toBe(second.treeSha256);
            expect(first.fileCount).toBe(2);
            expect(await readFile(first.archivePath)).toEqual(await readFile(second.archivePath));
        } finally {
            await first.cleanup();
            await second.cleanup();
        }
        await symlink(join(directory, "supacloud.json"), join(directory, "dist", "secret"));
        await expect(createFrontendArchive(join(directory, "dist"))).rejects.toThrow("symbolic links");
    });

    test("auto-resolves public Supabase build variables from .env.local and Management API", async () => {
        const directory = await workspace({
            frontend: {
                id: "web",
                outputDirectory: "dist",
                buildCommand: "node -e \"if (process.env.VITE_SUPABASE_URL !== 'https://test-ref.api.example.com' || process.env.VITE_SUPABASE_ANON_KEY !== 'anon-key-from-api' || process.env.VITE_LOCAL_FLAG !== 'enabled' || process.env.SUPABASE_SERVICE_ROLE_KEY) process.exit(2)\"",
                buildEnv: ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY", "VITE_LOCAL_FLAG"],
            },
        });
        await writeFile(join(directory, ".env.local"), "VITE_LOCAL_FLAG=enabled\nSUPABASE_SERVICE_ROLE_KEY=should-not-leak\n");

        const archive = await createFrontendArchive(join(directory, "dist"));
        const releaseSpec = {
            schema: "supacloud.frontend-release.v2",
            project_ref: "test-ref",
            deployment_id: "web",
            release_id: archive.sha256,
            sha256: archive.sha256,
            tree_sha256: archive.treeSha256,
            size_bytes: archive.archiveBytes,
            file_count: archive.fileCount,
            created_at: "2026-10-14T00:00:00.000Z",
            kind: "prebuilt_static",
            archive_format: "tar.zst",
        };
        await archive.cleanup();

        let activated = false;
        let activationId: string | null = null;
        const base = "/v1/projects/test-ref/frontend/deployments/web";
        const api = server(async (request) => {
            const path = new URL(request.url).pathname;
            if (path.endsWith("/protocol")) return Response.json(protocol);
            if (path === "/v1/projects/test-ref/endpoint/projection") {
                return Response.json({ endpoints: { api: { origin: "https://test-ref.api.example.com" } } });
            }
            if (path === "/v1/projects/test-ref/api-keys") {
                return Response.json([
                    { name: "anon", api_key: "anon-key-from-api" },
                    { name: "service_role", api_key: "********" },
                ]);
            }
            if (request.method === "GET" && path === "/v1/projects/test-ref/frontend/deployments") {
                return Response.json([{ id: "web", name: "web", framework: "static", output_dir: "dist" }]);
            }
            if (request.method === "GET" && path === `${base}/active-release`) {
                return Response.json({
                    project_ref: "test-ref",
                    deployment_id: "web",
                    active_release_id: activated ? releaseSpec.release_id : null,
                    active_activation_id: activated ? activationId : null,
                    releases: activated ? [releaseSpec] : [],
                    next_cursor: null,
                });
            }
            if (path === `${base}/releases` && request.method === "POST") {
                return Response.json({ project_ref: "test-ref", deployment_id: "web", release: releaseSpec }, { status: 201 });
            }
            if (path === `${base}/releases/${releaseSpec.release_id}` && request.method === "GET") {
                return Response.json({ project_ref: "test-ref", deployment_id: "web", release: releaseSpec });
            }
            if (path === `${base}/releases/${releaseSpec.release_id}/activate` && request.method === "POST") {
                const body = await request.json() as { mutation_id: string };
                activated = true;
                activationId = body.mutation_id;
                return Response.json({
                    project_ref: "test-ref",
                    deployment_id: "web",
                    active_release_id: releaseSpec.release_id,
                    activation_id: body.mutation_id,
                    release: releaseSpec,
                    mutation: { mutation_id: body.mutation_id, status: "succeeded", replayed: false },
                });
            }
            return Response.json({ code: "UNEXPECTED_REQUEST" }, { status: 404 });
        });

        const result = await deploy(api.http, directory).run({});
        expect(result.isError).not.toBe(true);
        expect(api.requests).toContain("GET /v1/projects/test-ref/endpoint/projection");
        expect(api.requests).toContain("GET /v1/projects/test-ref/api-keys");
    });

    test("--create-site creates a frontend deployment automatically when none exists", async () => {
        const directory = await workspace({
            frontend: { root: ".", outputDirectory: "dist" },
        });
        await writeFile(join(directory, "package.json"), JSON.stringify({ name: "starter-web" }));
        const archive = await createFrontendArchive(join(directory, "dist"));
        const releaseSpec = {
            schema: "supacloud.frontend-release.v2",
            project_ref: "test-ref",
            deployment_id: "web",
            release_id: archive.sha256,
            sha256: archive.sha256,
            tree_sha256: archive.treeSha256,
            size_bytes: archive.archiveBytes,
            file_count: archive.fileCount,
            created_at: "2026-10-14T00:00:00.000Z",
            kind: "prebuilt_static",
            archive_format: "tar.zst",
        };
        await archive.cleanup();

        let createdSite = false;
        let activated = false;
        let activationId = "";
        const api = server((request) => {
            const path = new URL(request.url).pathname;
            const base = "/v1/projects/test-ref/frontend/deployments/web";
            if (path.endsWith("/protocol")) return Response.json(protocol);
            if (request.method === "GET" && path === "/v1/projects/test-ref/frontend/deployments") {
                return Response.json(createdSite ? [{ id: "web", name: "starter-web", framework: "static", output_dir: "dist" }] : []);
            }
            if (request.method === "POST" && path === "/v1/projects/test-ref/frontend/deployments") {
                createdSite = true;
                return Response.json({ id: "web", name: "starter-web", framework: "static", output_dir: "dist" }, { status: 201 });
            }
            if (request.method === "GET" && path === `${base}/active-release`) {
                return Response.json({
                    project_ref: "test-ref",
                    deployment_id: "web",
                    active_release_id: activated ? releaseSpec.release_id : null,
                    active_activation_id: activated ? activationId : null,
                    releases: activated ? [releaseSpec] : [],
                    next_cursor: null,
                });
            }
            if (path === `${base}/releases` && request.method === "POST") {
                return Response.json({ project_ref: "test-ref", deployment_id: "web", release: releaseSpec }, { status: 201 });
            }
            if (path === `${base}/releases/${releaseSpec.release_id}` && request.method === "GET") {
                return Response.json({ project_ref: "test-ref", deployment_id: "web", release: releaseSpec });
            }
            if (path === `${base}/releases/${releaseSpec.release_id}/activate` && request.method === "POST") {
                const body = request.json().then((payload) => {
                    const parsed = payload as { mutation_id: string };
                    activated = true;
                    activationId = parsed.mutation_id;
                    return {
                        project_ref: "test-ref",
                        deployment_id: "web",
                        active_release_id: releaseSpec.release_id,
                        activation_id: parsed.mutation_id,
                        release: releaseSpec,
                        mutation: { mutation_id: parsed.mutation_id, status: "succeeded", replayed: false },
                    };
                });
                return body.then((res) => Response.json(res));
            }
            return Response.json({ code: "UNEXPECTED_REQUEST" }, { status: 404 });
        });

        await expect(deploy(api.http, directory).run({ skip_build: true })).rejects.toThrow("--create-site");
        const createdRes = await deploy(api.http, directory).run({ skip_build: true, create_site: true });
        expect(createdRes.isError).not.toBe(true);
        expect(api.requests).toContain("POST /v1/projects/test-ref/frontend/deployments");
    });

    test("defaults frontend deploy environment to test when no default_environment or --env is set", async () => {
        const directory = await workspace({
            frontend: { root: ".", outputDirectory: "dist" },
        });
        const archive = await createFrontendArchive(join(directory, "dist"));
        const releaseSpec = {
            schema: "supacloud.frontend-release.v2",
            project_ref: "test-ref",
            deployment_id: "web",
            release_id: archive.sha256,
            sha256: archive.sha256,
            tree_sha256: archive.treeSha256,
            size_bytes: archive.archiveBytes,
            file_count: archive.fileCount,
            created_at: "2026-10-14T00:00:00.000Z",
            kind: "prebuilt_static",
            archive_format: "tar.zst",
        };
        await archive.cleanup();

        let activated = false;
        let activationId = "";
        const base = "/v1/projects/test-ref/frontend/deployments/web";
        const api = server(async (request) => {
            const path = new URL(request.url).pathname;
            if (path.endsWith("/protocol")) return Response.json(protocol);
            if (request.method === "GET" && path === "/v1/projects/test-ref/frontend/deployments") {
                return Response.json([{ id: "web", name: "web", framework: "static", output_dir: "dist" }]);
            }
            if (request.method === "GET" && path === `${base}/active-release`) {
                return Response.json({
                    project_ref: "test-ref",
                    deployment_id: "web",
                    active_release_id: activated ? releaseSpec.release_id : null,
                    active_activation_id: activated ? activationId : null,
                    releases: activated ? [releaseSpec] : [],
                    next_cursor: null,
                });
            }
            if (path === `${base}/releases` && request.method === "POST") {
                return Response.json({ project_ref: "test-ref", deployment_id: "web", release: releaseSpec }, { status: 201 });
            }
            if (path === `${base}/releases/${releaseSpec.release_id}` && request.method === "GET") {
                return Response.json({ project_ref: "test-ref", deployment_id: "web", release: releaseSpec });
            }
            if (path === `${base}/releases/${releaseSpec.release_id}/activate` && request.method === "POST") {
                const body = await request.json() as { mutation_id: string };
                activated = true;
                activationId = body.mutation_id;
                return Response.json({
                    project_ref: "test-ref",
                    deployment_id: "web",
                    active_release_id: releaseSpec.release_id,
                    activation_id: body.mutation_id,
                    release: releaseSpec,
                    mutation: { mutation_id: body.mutation_id, status: "succeeded", replayed: false },
                });
            }
            return Response.json({ code: "UNEXPECTED_REQUEST" }, { status: 404 });
        });

        let callback: ToolInvocation | undefined;
        registerDeployTools({
            tool(_name, _description, _shape, handler) { callback = handler; },
        }, api.http, { cwd: directory, projectRef: "test-ref", environment: "" });

        const res = await callback!({ skip_build: true });
        expect(res.isError).not.toBe(true);
        expect(api.requests).toContain("GET /v1/projects/test-ref/environments/test/deployments/protocol");
    });
});
