import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAuthStore, saveAuthProfile } from "../auth-store";
import { resolveSupaCloudContext } from "../context";
import type { ToolSchema } from "../schema";
import { normalizeLoginUrlInput, registerCliAuthTools, type CliAuthToolOptions } from "./cli-auth-tools";

const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];
const tempDirs: string[] = [];

afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function captureAuthTools(options: CliAuthToolOptions) {
    const tools = new Map<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
    registerCliAuthTools({
        tool(name: string, _desc: string, _schema: ToolSchema, cb) {
            tools.set(name, cb as never);
        },
    }, options);
    return tools;
}

describe("cli auth tools (login, logout, whoami, link)", () => {
    test("completes browser PKCE login, saves 0600 credentials, verifies whoami, links, and revokes on logout", async () => {
        const workspace = tempDir("supacloud-auth-ws-");
        const configDir = tempDir("supacloud-auth-cfg-");
        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };

        writeFileSync(join(workspace, "supacloud.json"), JSON.stringify({
            frontend: { root: ".", outputDirectory: "dist" },
        }) + "\n");

        const issuedCodes = new Map<string, { challenge: string; redirectUri: string; scope: "admin" | "project"; projectRef: string | null }>();
        const activeTokens = new Set<string>();
        const revokedTokens = new Set<string>();

        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
                const url = new URL(request.url);
                if (url.pathname === "/health") {
                    return Response.json({ status: "ok" });
                }
                if (url.pathname === "/auth/cli/complete" && request.method === "POST") {
                    const body = await request.json() as { code: string; code_verifier: string; redirect_uri: string };
                    const entry = issuedCodes.get(body.code);
                    if (!entry || entry.redirectUri !== body.redirect_uri) {
                        return Response.json({ ok: false, message: "Invalid code" }, { status: 401 });
                    }
                    const computed = createHash("sha256").update(body.code_verifier).digest("base64url");
                    if (computed !== entry.challenge) {
                        return Response.json({ ok: false, message: "PKCE mismatch" }, { status: 401 });
                    }
                    issuedCodes.delete(body.code);
                    const accessToken = "sc_cli_browser_issued_token_0123456789";
                    activeTokens.add(accessToken);
                    return Response.json({
                        ok: true,
                        access_token: accessToken,
                        username: "admin",
                        scope: entry.scope,
                        project_ref: entry.projectRef,
                        expires_at: "2027-01-01T00:00:00.000Z",
                    });
                }
                if (url.pathname === "/auth/cli/session") {
                    const token = (request.headers.get("authorization") || "").replace(/^Bearer /, "");
                    if (!activeTokens.has(token)) {
                        return Response.json({ authenticated: false }, { status: 401 });
                    }
                    return Response.json({
                        authenticated: true,
                        kind: "cli_session",
                        username: "admin",
                        scope: "project",
                        project_ref: "proj_demo",
                        label: "devbox",
                        expires_at: "2027-01-01T00:00:00.000Z",
                    });
                }
                if (url.pathname === "/v1/projects/proj_demo/health") {
                    const token = (request.headers.get("authorization") || "").replace(/^Bearer /, "");
                    return activeTokens.has(token)
                        ? Response.json({ status: "healthy" })
                        : Response.json({ error: "Unauthorized" }, { status: 401 });
                }
                if (url.pathname === "/auth/cli/logout" && request.method === "POST") {
                    const token = (request.headers.get("authorization") || "").replace(/^Bearer /, "");
                    const had = activeTokens.delete(token);
                    if (had) revokedTokens.add(token);
                    return Response.json({ ok: true, revoked: had });
                }
                return Response.json({ error: "not found" }, { status: 404 });
            },
        });
        servers.push(server);

        const apiUrl = `http://127.0.0.1:${server.port}`;
        const tools = captureAuthTools({
            cwd: workspace,
            env,
            activeContext: resolveSupaCloudContext(env, workspace),
            openBrowser(authorizeUrl) {
                const parsed = new URL(authorizeUrl);
                const redirectUri = parsed.searchParams.get("redirect_uri")!;
                const state = parsed.searchParams.get("state")!;
                const codeChallenge = parsed.searchParams.get("code_challenge")!;
                const code = "cli_code_0123456789abcdef";
                issuedCodes.set(code, {
                    challenge: codeChallenge,
                    redirectUri,
                    scope: "project",
                    projectRef: "proj_demo",
                });
                void fetch(`${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
            },
        });

        const loginResult = await tools.get("login")!({ url: apiUrl, format: "json" });
        expect(loginResult.isError).not.toBe(true);
        const loginPayload = JSON.parse(loginResult.content[0].text) as Record<string, unknown>;
        expect(loginPayload).toMatchObject({
            ok: true,
            apiUrl,
            scope: "project",
            projectRef: "proj_demo",
            username: "admin",
        });
        expect(loginResult.content[0].text).not.toContain("sc_cli_browser_issued_token");

        const credPath = join(configDir, "credentials.json");
        const mode = statSync(credPath).mode & 0o777;
        expect(mode).toBe(0o600);
        expect(readAuthStore(env).profiles.default?.apiToken).toBe("sc_cli_browser_issued_token_0123456789");

        // Link writes non-secret metadata while preserving frontend config
        const linkedContext = resolveSupaCloudContext(env, workspace);
        const linkTools = captureAuthTools({ cwd: workspace, env, activeContext: linkedContext });
        const linkResult = await linkTools.get("link")!({ format: "json" });
        expect(linkResult.isError).not.toBe(true);
        const savedConfig = JSON.parse(readFileSync(join(workspace, "supacloud.json"), "utf8")) as Record<string, unknown>;
        expect(savedConfig).toMatchObject({
            frontend: { root: ".", outputDirectory: "dist" },
            context: {
                default_environment: "test",
                environments: {
                    test: {
                        api_url: apiUrl,
                        project_ref: "proj_demo",
                    },
                },
            },
        });
        expect(JSON.stringify(savedConfig)).not.toContain("sc_cli_browser_issued_token");

        // whoami reflects live verified session
        const afterLinkContext = resolveSupaCloudContext(env, workspace);
        const whoamiResult = await captureAuthTools({ cwd: workspace, env, activeContext: afterLinkContext })
            .get("whoami")!({ format: "json" });
        expect(whoamiResult.isError).not.toBe(true);
        expect(JSON.parse(whoamiResult.content[0].text)).toMatchObject({
            authenticated: true,
            apiUrl,
            projectRef: "proj_demo",
            username: "admin",
            scope: "project",
        });
        expect(whoamiResult.content[0].text).not.toContain("sc_cli_browser_issued_token");

        // logout revokes server token and removes local entry
        const logoutResult = await captureAuthTools({ cwd: workspace, env, activeContext: afterLinkContext })
            .get("logout")!({ format: "json" });
        expect(logoutResult.isError).not.toBe(true);
        expect(JSON.parse(logoutResult.content[0].text)).toMatchObject({
            ok: true,
            removed: true,
            remoteRevoked: true,
        });
        expect(revokedTokens.has("sc_cli_browser_issued_token_0123456789")).toBe(true);
        expect(readAuthStore(env).profiles.default).toBeUndefined();
    });

    test("handles browser denial and --token-stdin fallback for older servers", async () => {
        const workspace = tempDir("supacloud-auth-fallback-");
        const configDir = tempDir("supacloud-auth-fallback-cfg-");
        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };

        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request) {
                const url = new URL(request.url);
                if (url.pathname === "/health") return Response.json({ status: "ok" });
                // Simulate older server without /auth/cli/session
                if (url.pathname === "/v1/profile") {
                    return request.headers.get("authorization") === "Bearer legacy-admin-token"
                        ? Response.json({ username: "admin" })
                        : Response.json({ error: "Unauthorized" }, { status: 401 });
                }
                return Response.json({ error: "not found" }, { status: 404 });
            },
        });
        servers.push(server);

        const apiUrl = `http://127.0.0.1:${server.port}`;

        const denyTools = captureAuthTools({
            cwd: workspace,
            env,
            activeContext: resolveSupaCloudContext(env, workspace),
            openBrowser(authorizeUrl) {
                const parsed = new URL(authorizeUrl);
                const redirectUri = parsed.searchParams.get("redirect_uri")!;
                const state = parsed.searchParams.get("state")!;
                void fetch(`${redirectUri}?error=access_denied&state=${encodeURIComponent(state)}`);
            },
        });
        await expect(denyTools.get("login")!({ url: apiUrl })).rejects.toThrow("Login cancelled in browser");

        const stdinTools = captureAuthTools({
            cwd: workspace,
            env,
            activeContext: resolveSupaCloudContext(env, workspace),
            readStdin: async () => "legacy-admin-token\n",
        });
        const res = await stdinTools.get("login")!({ url: apiUrl, token_stdin: true, format: "json" });
        expect(res.isError).not.toBe(true);
        expect(JSON.parse(res.content[0].text)).toMatchObject({
            ok: true,
            apiUrl,
            kind: "token",
        });
        expect(readAuthStore(env).profiles.default?.apiToken).toBe("legacy-admin-token");
    });

    test("login --device polls headless device authorization and whoami --all lists profiles without secrets", async () => {
        const workspace = tempDir("supacloud-device-ws-");
        const configDir = tempDir("supacloud-device-cfg-");
        let pollCount = 0;
        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(request) {
                const url = new URL(request.url);
                if (url.pathname === "/health") return Response.json({ status: "ok" });
                if (url.pathname === "/auth/cli/device" && request.method === "POST") {
                    return Response.json({
                        ok: true,
                        device_code: "dev_code_0123456789abcdef",
                        user_code: "ABCD-EFGH",
                        verification_uri_complete: "/cli-login?user_code=ABCD-EFGH",
                        interval: 1,
                    });
                }
                if (url.pathname === "/auth/cli/device/poll" && request.method === "POST") {
                    pollCount += 1;
                    if (pollCount === 1) {
                        return Response.json({ status: "pending", interval: 1 });
                    }
                    return Response.json({
                        status: "approved",
                        access_token: "sc_cli_device_secret_token_0123456789",
                        username: "alice",
                        scope: "project",
                        project_ref: "proj_dev",
                        expires_at: "2027-01-01T00:00:00.000Z",
                    });
                }
                if (url.pathname === "/auth/cli/logout" && request.method === "POST") {
                    return Response.json({ ok: true, revoked: true });
                }
                return new Response("Not found", { status: 404 });
            },
        });
        servers.push(server);

        const apiUrl = `http://127.0.0.1:${server.port}`;
        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };
        const tools = captureAuthTools({
            cwd: workspace,
            env,
            activeContext: resolveSupaCloudContext(env, workspace),
            sleep: async () => undefined,
        });

        const loginRes = await tools.get("login")!({
            url: apiUrl,
            device: true,
            profile: "staging",
            format: "json",
        });
        expect(loginRes.isError).not.toBe(true);
        expect(pollCount).toBe(2);
        expect(JSON.parse(loginRes.content[0].text)).toMatchObject({
            ok: true,
            profile: "staging",
            scope: "project",
            projectRef: "proj_dev",
            username: "alice",
        });

        const whoamiAll = await tools.get("whoami")!({ all: true, format: "json" });
        expect(whoamiAll.isError).not.toBe(true);
        expect(whoamiAll.content[0].text).not.toContain("sc_cli_device_secret_token");
        const parsedAll = JSON.parse(whoamiAll.content[0].text) as {
            profiles: Array<{ name: string; projectRef: string | null; scope: string }>;
        };
        expect(parsedAll.profiles).toEqual([
            expect.objectContaining({ name: "staging", projectRef: "proj_dev", scope: "project" }),
        ]);

        // Denied flow surfaces clear error
        const denyServer = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(request) {
                const url = new URL(request.url);
                if (url.pathname === "/health") return Response.json({ status: "ok" });
                if (url.pathname === "/auth/cli/device") {
                    return Response.json({ ok: true, device_code: "dev_deny_0123456789abcdef", user_code: "KLMN-6789", interval: 1 });
                }
                if (url.pathname === "/auth/cli/device/poll") {
                    return Response.json({ status: "denied" });
                }
                return new Response("Not found", { status: 404 });
            },
        });
        servers.push(denyServer);

        const denyTools = captureAuthTools({
            cwd: workspace,
            env,
            activeContext: resolveSupaCloudContext(env, workspace),
            sleep: async () => undefined,
        });
        await expect(denyTools.get("login")!({ url: `http://127.0.0.1:${denyServer.port}`, device: true }))
            .rejects.toThrow("denied");
    });

    test("open opens linked Studio project sections or prints URL with --print and --format json", async () => {
        const workspace = tempDir("supacloud-open-ws-");
        const configDir = tempDir("supacloud-open-cfg-");
        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };
        writeFileSync(join(workspace, "supacloud.json"), JSON.stringify({
            context: {
                default_environment: "test",
                environments: {
                    test: {
                        api_url: "https://studio.example.com",
                        project_ref: "proj_open",
                    },
                },
            },
        }) + "\n");

        const openedUrls: string[] = [];
        const tools = captureAuthTools({
            cwd: workspace,
            env,
            activeContext: resolveSupaCloudContext(env, workspace),
            openBrowser: (url) => openedUrls.push(url),
        });

        const overview = await tools.get("open")!({});
        expect(overview.isError).not.toBe(true);
        expect(openedUrls).toEqual(["https://studio.example.com/project/proj_open"]);

        const sql = await tools.get("open")!({ section: "sql" });
        expect(sql.isError).not.toBe(true);
        expect(openedUrls).toEqual([
            "https://studio.example.com/project/proj_open",
            "https://studio.example.com/project/proj_open/sql",
        ]);

        const printed = await tools.get("open")!({ section: "logs", print: true, format: "json" });
        expect(printed.isError).not.toBe(true);
        expect(openedUrls).toHaveLength(2);
        expect(JSON.parse(printed.content[0].text)).toEqual({
            ok: true,
            url: "https://studio.example.com/project/proj_open/logs",
            projectRef: "proj_open",
            section: "logs",
            opened: false,
        });
    });

    test("normalizes URL inputs, falls back to token prompt on 404, auto-links on confirm, and keeps JSONC comments", async () => {
        expect(normalizeLoginUrlInput("studio.example.com")).toBe("https://studio.example.com");
        expect(normalizeLoginUrlInput("https://studio.example.com/project/abc123?tab=sql")).toBe("https://studio.example.com");
        expect(normalizeLoginUrlInput("127.0.0.1:9090/dashboard")).toBe("http://127.0.0.1:9090");
        expect(normalizeLoginUrlInput("https://user:pass@studio.example.com")).toBe("");
        expect(normalizeLoginUrlInput("http://studio.example.com")).toBe("");

        const workspace = tempDir("supacloud-fallback-ws-");
        const configDir = tempDir("supacloud-fallback-cfg-");
        writeFileSync(join(workspace, "package.json"), "{}\n");
        const jsoncPath = join(workspace, "supacloud.jsonc");
        writeFileSync(jsoncPath, "{\n  // Keep this JSONC team header\n  \"vars\": { \"VITE_APP\": \"demo\" },\n}\n");

        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(request) {
                const url = new URL(request.url);
                if (url.pathname === "/health") return Response.json({ status: "ok" });
                if (url.pathname === "/auth/cli/device") return new Response("Not Found", { status: 404 });
                if (url.pathname === "/auth/cli/session") {
                    const auth = request.headers.get("authorization");
                    if (auth === "Bearer fallback-admin-token") {
                        return Response.json({
                            authenticated: true,
                            kind: "api_token",
                            username: "ops",
                            scope: "admin",
                            project_ref: null,
                        });
                    }
                    return Response.json({ authenticated: false }, { status: 401 });
                }
                if (url.pathname === "/v1/projects") {
                    return Response.json([{ ref: "proj_autolink", name: "Auto App" }]);
                }
                if (url.pathname === "/v1/projects/proj_autolink/health") {
                    return Response.json({ status: "healthy" });
                }
                return new Response("Not found", { status: 404 });
            },
        });
        servers.push(server);

        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };
        const prompts: string[] = [];
        const confirms: string[] = [];
        const tools = captureAuthTools({
            cwd: workspace,
            env,
            activeContext: resolveSupaCloudContext(env, workspace),
            promptText: async (q) => {
                prompts.push(q);
                return "fallback-admin-token\n";
            },
            confirmPrompt: async (q) => {
                confirms.push(q);
                return true;
            },
        });

        const res = await tools.get("login")!({ url: `127.0.0.1:${server.port}/projects`, device: true });
        expect(res.isError).not.toBe(true);
        expect(prompts.length).toBe(1);
        expect(confirms.length).toBe(1);
        expect(res.content[0].text).toContain("Linked project config");
        const jsoncAfter = readFileSync(jsoncPath, "utf8");
        expect(jsoncAfter).toContain("// Keep this JSONC team header");
        expect(jsoncAfter).toContain("proj_autolink");
        expect(readAuthStore(env).profiles.default?.apiToken).toBe("fallback-admin-token");
    });

    test("link --pull-env pulls non-secret public variables into .env.local without leaking service role keys", async () => {
        const workspace = tempDir("supacloud-auth-link-pull-");
        const configDir = tempDir("supacloud-auth-link-cfg-");
        writeFileSync(join(workspace, "package.json"), JSON.stringify({
            name: "web-client",
            dependencies: { vite: "^7.0.0" },
        }));

        const server = Bun.serve({
            port: 0,
            fetch(request) {
                const url = new URL(request.url);
                if (url.pathname === "/v1/projects/proj_pull/health") {
                    return Response.json({ status: "healthy" });
                }
                if (url.pathname === "/v1/projects/proj_pull/endpoint/projection") {
                    return Response.json({ endpoints: { api: { origin: "https://proj_pull.api.example.com" } } });
                }
                if (url.pathname === "/v1/projects/proj_pull/api-keys") {
                    return Response.json([
                        { name: "anon", api_key: "anon-public-from-link" },
                        { name: "service_role", api_key: "super-secret-do-not-write" },
                    ]);
                }
                return new Response("Not found", { status: 404 });
            },
        });
        servers.push(server);

        const apiUrl = `http://127.0.0.1:${server.port}`;
        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };
        saveAuthProfile("default", {
            apiUrl,
            apiToken: "sc_cli_link_token",
            scope: "project",
            projectRef: "proj_pull",
            updatedAt: new Date().toISOString(),
        }, env);

        const tools = captureAuthTools({
            cwd: workspace,
            env,
            activeContext: resolveSupaCloudContext(env, workspace),
        });
        const res = await tools.get("link")!({ ref: "proj_pull", url: apiUrl, pull_env: true });
        expect(res.isError).not.toBe(true);
        const envLocal = readFileSync(join(workspace, ".env.local"), "utf8");
        expect(envLocal).toContain("SUPABASE_URL=https://proj_pull.api.example.com");
        expect(envLocal).toContain("VITE_SUPABASE_URL=https://proj_pull.api.example.com");
        expect(envLocal).toContain("VITE_SUPABASE_ANON_KEY=anon-public-from-link");
        expect(envLocal).not.toContain("super-secret-do-not-write");
        expect(envLocal).not.toContain("sc_cli_link_token");
    });
});
