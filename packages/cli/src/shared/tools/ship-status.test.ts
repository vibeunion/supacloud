import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSupaCloudContext } from "../context";
import { authorizeExecution, validateExecutionPolicyCoverage } from "../execution-policy";
import type { ToolSchema } from "../schema";
import type { ToolResult, ToolServer } from "../tool-server";
import { HttpTransport } from "../transports/http";
import { registerConfigurationTools } from "./configuration-tools";
import { registerDeveloperExperienceTools } from "./developer-experience-tools";
import { registerGraduationTools } from "./graduation-tools";

const tempDirs: string[] = [];

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function createTempDir(prefix = "supacloud-ship-status-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function captureTools(register: (server: ToolServer) => void) {
    const tools: Record<string, { schema: ToolSchema; callback: (args: unknown) => Promise<ToolResult> }> = {};
    const server: ToolServer = {
        tool(name, _description, schema, callback) {
            tools[name] = { schema, callback };
        },
    };
    register(server);
    return tools;
}

describe("supacloud ship status & XDG profile tooling", () => {
    test("reports healthy topology status for frontend.name + backend.functions + backend.schedules", async () => {
        const root = createTempDir();
        writeFileSync(join(root, "supacloud.json"), JSON.stringify({
            frontend: {
                name: "fa-web",
                root: "app/fa-web",
                outputDirectory: "dist",
            },
            backend: {
                functions: [
                    { slug: "fa-api", entrypoint: "supabase/functions/fa-api/index.ts", verifyJwt: false },
                    { slug: "fa-worker-scheduled", entrypoint: "supabase/functions/fa-worker-scheduled/index.ts", verifyJwt: true },
                ],
                schedules: [
                    { name: "fa-worker-minute", slug: "fa-worker-scheduled", cron: "* * * * *", method: "POST" },
                ],
            },
        }, null, 2) + "\n");

        const routes: Record<string, unknown> = {
            "/v1/projects/stmiwixcxpdjuftnjxqu/health": { status: "healthy" },
            "/v1/projects/stmiwixcxpdjuftnjxqu/frontend/deployments": [
                { id: "dep_fa_web_staging", name: "fa-web", deployment_url: "https://reviews.example.test" },
            ],
            "/v1/projects/stmiwixcxpdjuftnjxqu/frontend/deployments/dep_fa_web_staging/active-release": {
                active_release_id: "a".repeat(64),
                active_activation_id: "018f4b2a-0000-7000-8000-000000000001",
            },
            "/v1/projects/stmiwixcxpdjuftnjxqu/functions": [
                { slug: "fa-api", version: 12, verify_jwt: false, activation_id: "act-1" },
                { slug: "fa-worker-scheduled", version: 8, verify_jwt: true, activation_id: "act-2" },
            ],
            "/v1/projects/stmiwixcxpdjuftnjxqu/scheduled-functions": {
                schedules: [
                    { id: "sched-1", name: "fa-worker-minute", slug: "fa-worker-scheduled", cron: "* * * * *", enabled: true },
                ],
            },
        };

        const mockHttp = {
            async get<T = unknown>(path: string) {
                if (Object.hasOwn(routes, path)) {
                    return { ok: true, status: 200, data: routes[path] as T };
                }
                return { ok: false, status: 404, data: { error: "not_found" } as T };
            },
        } as unknown as HttpTransport;

        const tools = captureTools((server) => registerGraduationTools(server, {
            http: mockHttp,
            projectRef: "stmiwixcxpdjuftnjxqu",
            environment: "staging",
            cwd: root,
        }));

        validateExecutionPolicyCoverage(tools);

        const jsonRes = await tools.ship!.callback({ action: "status", format: "json" });
        expect(jsonRes.isError).toBe(false);
        const parsed = JSON.parse(jsonRes.content[0]!.text);
        expect(parsed).toMatchObject({
            schema: "supacloud.ship.status.v1",
            ok: true,
            project_ref: "stmiwixcxpdjuftnjxqu",
            environment: "staging",
            topology: {
                has_frontend: true,
                functions_managed: true,
                schedules_managed: true,
                application_id: null,
            },
            project_health: { ok: true, http_status: 200, status: "healthy" },
            frontend: {
                configured: true,
                state: "present",
                deployment_id: "dep_fa_web_staging",
                deployment_name: "fa-web",
                active_release_id: "a".repeat(64),
                url: "https://reviews.example.test",
            },
            functions: {
                managed: true,
                state: "present",
                declared: ["fa-api", "fa-worker-scheduled"],
                missing: [],
                unmanaged: [],
            },
            schedules: {
                managed: true,
                state: "present",
                declared: ["fa-worker-scheduled"],
                missing: [],
                disabled: [],
            },
        });

        const textRes = await tools.ship!.callback({ action: "status", format: "text" });
        expect(textRes.isError).toBe(false);
        expect(textRes.content[0]!.text).toContain("Ship status healthy (stmiwixcxpdjuftnjxqu / staging)");
        expect(textRes.content[0]!.text).toContain("Frontend (fa-web): release");
        expect(textRes.content[0]!.text).toContain("fa-api@v12");
    });

    test("flags degraded status when a declared function is missing and classifies ship.status as read-only", async () => {
        const root = createTempDir();
        writeFileSync(join(root, "supacloud.json"), JSON.stringify({
            backend: {
                functions: [
                    { slug: "fa-api", entrypoint: "supabase/functions/fa-api/index.ts" },
                    { slug: "fa-worker", entrypoint: "supabase/functions/fa-worker/index.ts" },
                ],
            },
        }) + "\n");

        const mockHttp = {
            async get<T = unknown>(path: string) {
                if (path.endsWith("/health")) {
                    return { ok: true, status: 200, data: { status: "healthy" } as T };
                }
                if (path.endsWith("/functions")) {
                    return { ok: true, status: 200, data: [{ slug: "fa-api", version: 3 }] as T };
                }
                return { ok: false, status: 404, data: {} as T };
            },
        } as unknown as HttpTransport;

        const tools = captureTools((server) => registerGraduationTools(server, {
            http: mockHttp,
            projectRef: "vxmnblbzsxzutzrjntyu",
            environment: "production",
            cwd: root,
        }));

        const prodReadOnlyCtx = resolveSupaCloudContext({
            SUPACLOUD_ENV: "production",
            SUPACLOUD_API_URL: "https://studio.example.com",
            SUPACLOUD_API_TOKEN: "prod-token",
            SUPACLOUD_PROJECT_REF: "vxmnblbzsxzutzrjntyu",
            SUPACLOUD_READ_ONLY: "true",
        }, root);

        // Read-only production permits ship status without --confirm-production, while blocking foreign --ref
        expect(() => authorizeExecution("ship", { action: "status" }, { context: prodReadOnlyCtx })).not.toThrow();
        expect(() => authorizeExecution("ship", { action: "status", ref: "other-ref" }, { context: prodReadOnlyCtx }))
            .toThrow("Production profiles cannot target a different project with --ref");

        const res = await tools.ship!.callback({ action: "status", format: "json" });
        expect(res.isError).toBe(true);
        const parsed = JSON.parse(res.content[0]!.text);
        expect(parsed.ok).toBe(false);
        expect(parsed.functions.missing).toEqual(["fa-worker"]);
    });

    test("discovers external XDG profiles in env list/check and redacts proxy userinfo in config explain", async () => {
        const parent = createTempDir();
        const projectDir = join(parent, "xigu-fa");
        const configDir = createTempDir("supacloud-xdg-");
        mkdirSync(projectDir, { recursive: true });
        writeFileSync(join(projectDir, "supacloud.json"), JSON.stringify({
            frontend: { name: "fa-web", outputDirectory: "dist" },
        }) + "\n");

        const profileDir = join(configDir, "profiles", "xigu-fa");
        mkdirSync(profileDir, { recursive: true });
        const proxyWithAuth = ["http://", "proxyuser:proxypass@", "127.0.0.1:18081"].join("");
        writeFileSync(join(profileDir, "staging.env"), [
            "SUPACLOUD_ENV=staging",
            "SUPACLOUD_API_URL=https://studio.example.com",
            "SUPACLOUD_API_TOKEN=sc_secret_token",
            "SUPACLOUD_PROJECT_REF=stmiwixcxpdjuftnjxqu",
            `HTTPS_PROXY=${proxyWithAuth}`,
        ].join("\n") + "\n");

        const env = { SUPACLOUD_CONFIG_DIR: configDir };
        const activeContext = resolveSupaCloudContext(env, projectDir, { environmentName: "staging" });

        const dxTools = captureTools((server) => registerDeveloperExperienceTools(server, {
            cwd: projectDir,
            env,
            activeContext,
        }));
        const listRes = await dxTools.env!.callback({ action: "list", format: "json" });
        const listed = JSON.parse(listRes.content[0]!.text);
        expect(listed.environments).toHaveLength(1);
        expect(listed.environments[0]).toMatchObject({
            name: "staging",
            active: true,
        });

        const checkRes = await dxTools.env!.callback({ action: "check", format: "json" });
        expect(checkRes.isError).toBe(false);

        const cfgTools = captureTools((server) => registerConfigurationTools(server, {
            cwd: projectDir,
            env,
            activeContext,
        }));
        const explainRes = await cfgTools.config!.callback({ action: "explain", key: "HTTPS_PROXY", format: "json" });
        const explained = JSON.parse(explainRes.content[0]!.text);
        expect(explained.entries).toEqual([
            {
                name: "HTTPS_PROXY",
                kind: "platform",
                source: "named_env_file",
                configured: true,
                value: "http://127.0.0.1:18081",
            },
        ]);
        expect(explainRes.content[0]!.text).not.toContain("proxypass");
    });
});
