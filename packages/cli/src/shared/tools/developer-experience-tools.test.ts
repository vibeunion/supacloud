import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readAuthStore, saveAuthProfile } from "../auth-store";
import { resolveSupaCloudContext } from "../context";
import { initializeProject, registerDeveloperExperienceTools } from "./developer-experience-tools";

const temporaryDirectories: string[] = [];

afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function register(options: Parameters<typeof registerDeveloperExperienceTools>[1] = {}) {
    const tools = new Map<string, (args: unknown) => Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>>();
    registerDeveloperExperienceTools({
        tool(name, _description, _schema, callback) {
            tools.set(name, callback);
        },
    }, options);
    return tools;
}

async function workspace(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "supacloud-dx-"));
    temporaryDirectories.push(directory);
    return directory;
}

describe("developer experience tools", () => {
    test("deployment init creates Web build config with optional application binding", async () => {
        const root = await workspace();
        await writeFile(join(root, "package.json"), JSON.stringify({
            scripts: { build: "vite build" },
            devDependencies: { vite: "^7.0.0" },
        }));

        const response = await initializeProject({ root });

        expect(response.isError).not.toBe(true);
        expect(JSON.parse(await readFile(join(root, "supacloud.json"), "utf8"))).toEqual({
            frontend: { root: ".", outputDirectory: "dist" },
        });
        expect(await readFile(join(root, ".env.supacloud.test.example"), "utf8"))
            .toContain("SUPACLOUD_API_TOKEN=<test-management-api-token>");
        expect(await readFile(join(root, ".gitignore"), "utf8"))
            .toContain(".env.supacloud.*");
        expect(response.content[0].text).toContain("supacloud env check");
        expect(response.content[0].text).toContain("SUPACLOUD_APPLICATION_ID");
    });

    test("deployment init never overwrites existing deployment configuration", async () => {
        const root = await workspace();
        await writeFile(join(root, "supacloud.json"), "{}\n");

        await expect(initializeProject({ root })).rejects.toThrow("never overwrites");
        expect(await readFile(join(root, "supacloud.json"), "utf8")).toBe("{}\n");
    });

    test("deployment init merges frontend defaults into a linked context-only supacloud.json", async () => {
        const root = await workspace();
        await writeFile(join(root, "supacloud.json"), JSON.stringify({
            context: {
                default_environment: "test",
                environments: {
                    test: { api_url: "https://studio.example.com", project_ref: "proj_linked" },
                },
            },
        }, null, 2) + "\n");

        const response = await initializeProject({ root });
        expect(response.isError).not.toBe(true);
        expect(JSON.parse(await readFile(join(root, "supacloud.json"), "utf8"))).toEqual({
            context: {
                default_environment: "test",
                environments: {
                    test: { api_url: "https://studio.example.com", project_ref: "proj_linked" },
                },
            },
            frontend: { root: ".", outputDirectory: "dist" },
        });
        await expect(initializeProject({ root })).rejects.toThrow("never overwrites");
    });

    test("deployment init preserves JSONC comments when adding frontend defaults to linked supacloud.jsonc", async () => {
        const root = await workspace();
        const jsoncPath = join(root, "supacloud.jsonc");
        await writeFile(jsoncPath, "{\n  // Keep JSONC comment\n  \"context\": {\n    \"default_environment\": \"test\",\n    \"environments\": { \"test\": { \"project_ref\": \"proj_1\" } }\n  }\n}\n");

        const response = await initializeProject({ root });
        expect(response.isError).not.toBe(true);
        const content = await readFile(jsoncPath, "utf8");
        expect(content).toContain("// Keep JSONC comment");
        expect(content).toContain("\"frontend\"");
        expect(content).toContain("\"proj_1\"");
    });

    test("env list does not expose profile values", async () => {
        const root = await workspace();
        await writeFile(join(root, ".env.supacloud.test"), [
            "SUPACLOUD_ENV=test",
            "SUPACLOUD_API_URL=https://management.test.example.com",
            "SUPACLOUD_API_TOKEN=secret-token",
            "SUPACLOUD_PROJECT_REF=test-ref",
            "",
        ].join("\n"));

        const response = await register().get("env")!({ action: "list", root });

        expect(response.content[0].text).toContain("test");
        expect(response.content[0].text).not.toContain("secret-token");
        expect(response.content[0].text).not.toContain("test-ref");
    });

    test("env check reports ready and incomplete profiles without contacting a server", async () => {
        const root = await workspace();
        await writeFile(join(root, ".env.supacloud.test"), [
            "SUPACLOUD_ENV=test",
            "SUPACLOUD_API_URL=https://management.test.example.com",
            "SUPACLOUD_API_TOKEN=secret-token",
            "SUPACLOUD_PROJECT_REF=test-ref",
            "",
        ].join("\n"));
        await writeFile(join(root, ".env.supacloud.production"), [
            "SUPACLOUD_ENV=production",
            "SUPACLOUD_API_URL=https://management.example.com",
            "SUPACLOUD_PROJECT_REF=prod-ref",
            "",
        ].join("\n"));

        const response = await register().get("env")!({ action: "check", root, format: "json" });
        const result = JSON.parse(response.content[0].text) as {
            ok: boolean;
            environments: Array<{ name: string; statusReady: boolean; statusMissing: string[]; projectRef: string | null }>;
        };

        expect(response.isError).toBe(true);
        expect(result.ok).toBe(false);
        expect(result.environments).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: "test", statusReady: true, projectRef: "test-ref" }),
            expect.objectContaining({
                name: "production",
                statusReady: false,
                statusMissing: ["SUPACLOUD_API_TOKEN"],
                projectRef: "prod-ref",
            }),
        ]));
    });

    test("env pull writes public URL and anon/publishable keys without service_role", async () => {
        const root = await workspace();
        await writeFile(join(root, "package.json"), JSON.stringify({ devDependencies: { vite: "^7.0.0" } }));

        const tools = register({
            cwd: root,
            activeContext: { ...resolveSupaCloudContext({}, root), projectRef: "proj_pull" },
            http: {
                get: async (path: string) => {
                    if (path === "/v1/projects/proj_pull/endpoint/projection") {
                        return { ok: true, status: 200, data: { endpoints: { api: { origin: "https://proj_pull.api.example.com" } } } };
                    }
                    if (path === "/v1/projects/proj_pull/api-keys") {
                        return {
                            ok: true,
                            status: 200,
                            data: [
                                { name: "anon", api_key: "anon-public-key" },
                                { name: "publishable", api_key: "sb_publishable_123" },
                                { name: "service_role", api_key: "********" },
                            ],
                        };
                    }
                    return { ok: false, status: 404, data: null };
                },
            } as never,
        });

        const res = await tools.get("env")!({ action: "pull", root, format: "json" });
        expect(res.isError).not.toBe(true);
        const written = await readFile(join(root, ".env.local"), "utf8");
        expect(written).toContain("SUPABASE_URL=https://proj_pull.api.example.com");
        expect(written).toContain("SUPABASE_ANON_KEY=anon-public-key");
        expect(written).toContain("VITE_SUPABASE_URL=https://proj_pull.api.example.com");
        expect(written).toContain("VITE_SUPABASE_ANON_KEY=anon-public-key");
        expect(written).not.toContain("service_role");
        expect(await readFile(join(root, ".gitignore"), "utf8")).toContain(".dev.vars");
    });

    test("env use switches default_environment while preserving supacloud.jsonc comments", async () => {
        const root = await workspace();
        const jsoncPath = join(root, "supacloud.jsonc");
        await writeFile(jsoncPath, "{\n  // team comment\n  \"default_environment\": \"test\",\n}\n");

        const res = await register().get("env")!({ action: "use", root, environment: "production" });
        expect(res.isError).not.toBe(true);
        const updated = await readFile(jsoncPath, "utf8");
        expect(updated).toContain("// team comment");
        expect(updated).toContain("\"default_environment\": \"production\"");
    });

    test("env migrate previews then writes non-secret metadata and imports tokens into auth-store", async () => {
        const root = await workspace();
        const configDir = await workspace();
        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };
        await writeFile(join(root, ".env.supacloud.test"), [
            "SUPACLOUD_ENV=test",
            "SUPACLOUD_API_URL=https://studio.example.com",
            "SUPACLOUD_API_TOKEN=secret-migrate-token",
            "SUPACLOUD_PROJECT_REF=proj_migrated",
            "VITE_APP_NAME=SupaDemo",
            "CUSTOM_SECRET_KEY=do-not-copy",
            "",
        ].join("\n"));

        const preview = await register({ cwd: root, env }).get("env")!({ action: "migrate", root, format: "json" });
        expect(JSON.parse(preview.content[0].text)).toMatchObject({ ok: true, written: false });
        expect(preview.content[0].text).not.toContain("secret-migrate-token");
        expect(preview.content[0].text).not.toContain("do-not-copy");

        const applied = await register({ cwd: root, env }).get("env")!({ action: "migrate", root, write: true, format: "json" });
        const appliedData = JSON.parse(applied.content[0].text) as { written: boolean };
        expect(appliedData.written).toBe(true);
        const projectJson = JSON.parse(await readFile(join(root, "supacloud.json"), "utf8")) as Record<string, unknown>;
        expect(JSON.stringify(projectJson)).not.toContain("secret-migrate-token");
        expect(JSON.stringify(projectJson)).not.toContain("do-not-copy");
        expect(readAuthStore(env).profiles.test?.apiToken).toBe("secret-migrate-token");
        expect(readAuthStore(env).profiles.test?.projectRef).toBe("proj_migrated");
    });

    test("env list and check recognize top-level supacloud.json and auth_store without .env.supacloud files", async () => {
        const root = await workspace();
        const configDir = await workspace();
        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };

        saveAuthProfile("default", {
            apiUrl: "https://studio.example.com",
            apiToken: "sc_cli_stored_token",
            scope: "admin",
            projectRef: "proj_top",
            updatedAt: new Date().toISOString(),
        }, env);

        await writeFile(join(root, "supacloud.json"), JSON.stringify({
            api_url: "https://studio.example.com",
            project_ref: "proj_top",
            frontend: { root: ".", outputDirectory: "dist" },
        }, null, 2));

        const topTools = register({ cwd: root, env, activeContext: resolveSupaCloudContext(env, root) });
        const listTop = await topTools.get("env")!({ action: "list", root, format: "json" });
        expect(JSON.parse(listTop.content[0].text)).toMatchObject({
            ok: true,
            environments: [{ name: "test", source: "project_config" }],
        });
        const checkTop = await topTools.get("env")!({ action: "check", root, format: "json" });
        expect(JSON.parse(checkTop.content[0].text)).toMatchObject({
            ok: true,
            environments: [{ name: "test", statusReady: true, deployReady: true, projectRef: "proj_top" }],
        });

        const pureAuthRoot = await workspace();
        const authOnlyContext = resolveSupaCloudContext(env, pureAuthRoot);
        const authTools = register({ cwd: pureAuthRoot, env, activeContext: authOnlyContext });
        const checkAuthOnly = await authTools.get("env")!({ action: "check", root: pureAuthRoot, format: "json" });
        expect(JSON.parse(checkAuthOnly.content[0].text)).toMatchObject({
            ok: true,
            environments: [{ statusReady: true, projectRef: "proj_top", source: "auth_store" }],
        });
    });
});
