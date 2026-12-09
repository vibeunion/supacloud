import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolServer } from "@supacloud/cli/tool-runtime";
import { readAdminAuthStore, saveAdminAuthProfile } from "../auth-store";
import { resolveSupaCloudContext } from "../context";
import { normalizeAdminLoginUrlInput, registerAdminAuthTools, type AdminAuthToolOptions } from "./admin-auth-tools";

const tempDirs: string[] = [];
const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];

afterEach(async () => {
    for (const server of servers.splice(0)) server.stop(true);
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setupConfigDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-admin-auth-"));
    tempDirs.push(dir);
    return dir;
}

function captureTools(options: AdminAuthToolOptions) {
    const tools = new Map<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>>();
    const server: ToolServer = {
        tool(name, _description, _schema, callback) {
            tools.set(name, callback as (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>);
        },
    };
    registerAdminAuthTools(server, options);
    return tools;
}

describe("admin auth tools", () => {
    test("completes browser PKCE admin login, enforces 0o600 permissions, verifies whoami, and revokes on logout", async () => {
        const configDir = await setupConfigDir();
        const revokedTokens: string[] = [];

        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(request) {
                const url = new URL(request.url);
                if (url.pathname === "/health") return Response.json({ status: "ok" });
                if (url.pathname === "/auth/cli/complete" && request.method === "POST") {
                    const body = await request.json() as { code: string; code_verifier: string; redirect_uri: string };
                    if (body.code === "admin_code_123" && body.code_verifier.length >= 32) {
                        return Response.json({
                            ok: true,
                            access_token: "sc_cli_admin_session_0123456789abcdef",
                            username: "ops-admin",
                            scope: "admin",
                            project_ref: null,
                            expires_at: "2027-01-01T00:00:00.000Z",
                        });
                    }
                    return Response.json({ ok: false, message: "invalid" }, { status: 401 });
                }
                if (url.pathname === "/auth/cli/session") {
                    const auth = request.headers.get("authorization");
                    if (auth === "Bearer sc_cli_admin_session_0123456789abcdef") {
                        return Response.json({
                            authenticated: true,
                            kind: "cli_session",
                            username: "ops-admin",
                            scope: "admin",
                            project_ref: null,
                            expires_at: "2027-01-01T00:00:00.000Z",
                        });
                    }
                    return Response.json({ authenticated: false }, { status: 401 });
                }
                if (url.pathname === "/auth/cli/logout" && request.method === "POST") {
                    const auth = request.headers.get("authorization") ?? "";
                    revokedTokens.push(auth.replace(/^Bearer\s+/i, ""));
                    return Response.json({ ok: true, revoked: true });
                }
                return new Response("Not found", { status: 404 });
            },
        });
        servers.push(server);

        const apiUrl = `http://127.0.0.1:${server.port}`;
        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };

        const loginTools = captureTools({
            env,
            activeContext: resolveSupaCloudContext(env, configDir),
            openBrowser(authorizeUrl) {
                const parsed = new URL(authorizeUrl);
                expect(parsed.searchParams.get("scope")).toBe("admin");
                const redirectUri = parsed.searchParams.get("redirect_uri")!;
                const state = parsed.searchParams.get("state")!;
                const callback = new URL(redirectUri);
                callback.searchParams.set("code", "admin_code_123");
                callback.searchParams.set("state", state);
                void fetch(callback.toString()).then((res) => res.text());
            },
        });

        const loginRes = await loginTools.get("login")!({ url: apiUrl, format: "json" });
        expect(loginRes.isError).not.toBe(true);
        const loginData = JSON.parse(loginRes.content[0].text) as { ok: boolean; scope: string; credentialsFile: string; username: string };
        expect(loginData).toMatchObject({ ok: true, scope: "admin", username: "ops-admin" });
        expect(stat(loginData.credentialsFile).then((s) => s.mode & 0o777)).resolves.toBe(0o600);

        const activeContext = resolveSupaCloudContext(env, configDir);
        expect(activeContext.source).toBe("auth_store");
        expect(activeContext.apiUrl).toBe(apiUrl);

        const authedTools = captureTools({ env, activeContext });
        const whoamiRes = await authedTools.get("whoami")!({ format: "json" });
        expect(whoamiRes.isError).not.toBe(true);
        expect(JSON.parse(whoamiRes.content[0].text)).toMatchObject({
            authenticated: true,
            mode: "admin",
            scope: "admin",
            username: "ops-admin",
        });

        const logoutRes = await authedTools.get("logout")!({ format: "json" });
        expect(logoutRes.isError).not.toBe(true);
        expect(JSON.parse(logoutRes.content[0].text)).toMatchObject({ ok: true, removed: true, remoteRevoked: true });
        expect(revokedTokens).toEqual(["sc_cli_admin_session_0123456789abcdef"]);
    });

    test("rejects project-scoped sessions during --token-stdin and --device login", async () => {
        const configDir = await setupConfigDir();
        const revoked: string[] = [];

        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(request) {
                const url = new URL(request.url);
                if (url.pathname === "/health") return Response.json({ status: "ok" });
                if (url.pathname === "/auth/cli/session") {
                    return Response.json({
                        authenticated: true,
                        kind: "cli_session",
                        username: "dev",
                        scope: "project",
                        project_ref: "proj_only",
                    });
                }
                if (url.pathname === "/auth/cli/device" && request.method === "POST") {
                    const body = await request.json().catch(() => null) as { scope?: string } | null;
                    expect(body?.scope).toBe("admin");
                    return Response.json({ ok: true, device_code: "dev_proj_0123456789abcdef", user_code: "ABCD-EFGH", interval: 1 });
                }
                if (url.pathname === "/auth/cli/device/poll" && request.method === "POST") {
                    return Response.json({
                        status: "approved",
                        access_token: "sc_cli_project_only_0123456789abcdef",
                        username: "dev",
                        scope: "project",
                        project_ref: "proj_only",
                    });
                }
                if (url.pathname === "/auth/cli/logout" && request.method === "POST") {
                    revoked.push(request.headers.get("authorization") ?? "");
                    return Response.json({ ok: true, revoked: true });
                }
                return new Response("Not found", { status: 404 });
            },
        });
        servers.push(server);

        const apiUrl = `http://127.0.0.1:${server.port}`;
        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };

        const tools = captureTools({
            env,
            activeContext: resolveSupaCloudContext(env, configDir),
            readStdin: async () => "sc_cli_project_only_0123456789abcdef\n",
            sleep: async () => undefined,
        });

        await expect(tools.get("login")!({ url: apiUrl, token_stdin: true }))
            .rejects.toThrow("requires an admin-scoped session");
        await expect(tools.get("login")!({ url: apiUrl, device: true }))
            .rejects.toThrow("requires an admin-scoped session");
        expect(revoked).toEqual(["Bearer sc_cli_project_only_0123456789abcdef"]);
        expect(Object.keys(readAdminAuthStore(env).profiles)).toHaveLength(0);
    });

    test("whoami --all lists saved admin profiles without leaking tokens", async () => {
        const configDir = await setupConfigDir();
        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };
        saveAdminAuthProfile("production", {
            apiUrl: "https://studio.example.com",
            apiToken: "sc_cli_secret_never_show_0123456789",
            scope: "admin",
            username: "root-op",
            authKind: "browser",
            updatedAt: "2026-12-08T00:00:00.000Z",
        }, env);

        const tools = captureTools({ env, activeContext: resolveSupaCloudContext(env, configDir) });
        const res = await tools.get("whoami")!({ all: true, format: "json" });
        expect(res.isError).not.toBe(true);
        expect(res.content[0].text).not.toContain("sc_cli_secret_never_show");
        const parsed = JSON.parse(res.content[0].text) as { profiles: Array<{ name: string; username: string | null }> };
        expect(parsed.profiles).toEqual([
            expect.objectContaining({ name: "production", username: "root-op" }),
        ]);
    });

    test("normalizes admin login URLs and falls back to masked token prompt on 404", async () => {
        expect(normalizeAdminLoginUrlInput("studio.admin.example.com/platform")).toBe("https://studio.admin.example.com");
        expect(normalizeAdminLoginUrlInput("127.0.0.1:9090/cli-login")).toBe("http://127.0.0.1:9090");
        expect(normalizeAdminLoginUrlInput("http://studio.admin.example.com")).toBe("");

        const configDir = await setupConfigDir();
        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch(request) {
                const url = new URL(request.url);
                if (url.pathname === "/health") return Response.json({ status: "ok" });
                if (url.pathname === "/auth/cli/device") return new Response("Not Found", { status: 404 });
                if (url.pathname === "/auth/cli/session") {
                    return Response.json({
                        authenticated: true,
                        kind: "api_token",
                        username: "ops-fallback",
                        scope: "admin",
                    });
                }
                return new Response("Not found", { status: 404 });
            },
        });
        servers.push(server);

        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };
        const tools = captureTools({
            env,
            activeContext: resolveSupaCloudContext(env, configDir),
            promptText: async () => "legacy-admin-fallback-token",
        });

        const res = await tools.get("login")!({ url: `127.0.0.1:${server.port}/admin`, device: true });
        expect(res.isError).not.toBe(true);
        expect(res.content[0].text).toContain("ops-fallback");
        expect(readAdminAuthStore(env).profiles.default?.apiToken).toBe("legacy-admin-fallback-token");
    });
});
