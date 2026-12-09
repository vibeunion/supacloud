import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Type } from "typebox";
import {
    authStoreFilePath,
    clearAuthStore,
    normalizedAuthProfileName,
    readAuthStore,
    removeAuthProfile,
    saveAuthProfile,
    type StoredCredentialProfile,
} from "../auth-store";
import { canonicalApiOrigin, type ResolvedContext } from "../context";
import { normalizeEnvironmentName } from "../global-options";
import { findProjectConfigFile, readJsoncObject, upsertTopLevelJsoncObjectField } from "../jsonc";
import { optional, stringEnum } from "../schema";
import type { ToolSchema } from "../schema";
import { registerTool, type ToolResult, type ToolServer } from "../tool-server";
import { HttpTransport } from "../transports/http";
import { pullEnvironmentVariables } from "./developer-experience-tools";

export interface CliAuthToolOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    activeContext?: ResolvedContext;
    selectedEnvironment?: string;
    openBrowser?: (url: string) => void;
    readStdin?: () => Promise<string>;
    promptText?: (question: string, secret?: boolean) => Promise<string>;
    confirmPrompt?: (question: string) => Promise<boolean>;
    sleep?: (ms: number) => Promise<void>;
}

interface VerifiedSessionInfo {
    authenticated: boolean;
    kind: string;
    username: string;
    scope: "admin" | "project";
    projectRef: string | null;
    label: string;
    expiresAt: string | null;
}

interface ProjectListItem {
    ref: string;
    name?: string;
}

const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_LOGIN_TIMEOUT_SECONDS = 300;
const REQUEST_TIMEOUT_MS = 10_000;

export const loginToolSchema: ToolSchema = {
    url: optional(Type.String(), "Management / Studio URL (e.g. https://studio.example.com)"),
    ref: optional(Type.String(), "Optional project ref hint"),
    profile: optional(Type.String(), "Credential profile name (defaults to --env or 'default')"),
    device: optional(Type.Boolean(), "Use headless device code authorization (ideal for SSH / containers)"),
    token_stdin: optional(Type.Boolean(), "Read an API token from stdin instead of opening a browser"),
    token_prompt: optional(Type.Boolean(), "Prompt interactively for an API token (masked input)"),
    no_browser: optional(Type.Boolean(), "Print the authorization URL instead of launching a browser"),
    link: optional(Type.Boolean(), "Also link the current directory's supacloud.json after login"),
    timeout_seconds: optional(Type.Integer({ minimum: 5, maximum: 900 }), "Browser authorization timeout in seconds (default: 300)"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

export const logoutToolSchema: ToolSchema = {
    profile: optional(Type.String(), "Credential profile to remove (defaults to --env or active default)"),
    all: optional(Type.Boolean(), "Revoke and remove all saved CLI profiles"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

export const whoamiToolSchema: ToolSchema = {
    all: optional(Type.Boolean(), "List all saved credential profiles"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

export const linkToolSchema: ToolSchema = {
    ref: optional(Type.String(), "Project ref to link to this directory"),
    url: optional(Type.String(), "Management / Studio API URL"),
    environment: optional(Type.String(), "Environment name in supacloud.json (default: test)"),
    app_id: optional(Type.String(), "Optional application ID to store in supacloud.json"),
    pull_env: optional(Type.Boolean(), "Pull non-secret public variables (SUPABASE_URL, ANON_KEY, VITE_*) into .env.local"),
    root: optional(Type.String(), "Project directory containing supacloud.json (default: current directory)"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

const OPEN_SECTION_ROUTES: Record<string, string> = {
    overview: "",
    sql: "/sql",
    tables: "/tables",
    database: "/database",
    auth: "/auth",
    storage: "/storage",
    functions: "/functions",
    logs: "/logs",
    hosting: "/hosting",
    settings: "/settings",
    tasks: "/tasks",
};

export const openToolSchema: ToolSchema = {
    section: optional(
        stringEnum(["overview", "sql", "tables", "database", "auth", "storage", "functions", "logs", "hosting", "settings", "tasks"]),
        "Studio project section to open (default: overview)",
    ),
    ref: optional(Type.String(), "Optional project ref override (defaults to linked project)"),
    url: optional(Type.String(), "Optional Studio / Management URL override"),
    print: optional(Type.Boolean(), "Print the Studio URL without opening a browser"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

function textResult(text: string, isError = false): ToolResult {
    return { isError, content: [{ type: "text", text }] };
}

function jsonResult(value: unknown, isError = false): ToolResult {
    return textResult(JSON.stringify(value, null, 2), isError);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function secureEqual(left: string, right: string): boolean {
    const leftHash = createHash("sha256").update(left).digest();
    const rightHash = createHash("sha256").update(right).digest();
    return timingSafeEqual(leftHash, rightHash);
}

async function fetchWithTls(
    url: string,
    init: RequestInit,
    insecureTls: boolean,
    timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, {
            ...init,
            redirect: "error",
            ...(new URL(url).protocol === "https:" ? { tls: { rejectUnauthorized: !insecureTls } } : {}),
            signal: controller.signal,
        } as RequestInit);
    } finally {
        clearTimeout(timer);
    }
}

function openSystemBrowser(url: string): void {
    const command = process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
            ? "cmd"
            : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    try {
        const child = spawn(command, args, {
            detached: true,
            stdio: "ignore",
        });
        child.on("error", () => undefined);
        child.unref();
    } catch {
        // Headless environments fall back to copying the printed URL manually.
    }
}

async function defaultReadStdin(): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

async function defaultPromptText(question: string, secret = false): Promise<string> {
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
        throw new Error("Interactive prompt requires a TTY. Pass flags such as --url or --token-stdin.");
    }
    if (!secret) {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try {
            return await new Promise<string>((resolvePrompt) => {
                rl.question(question, (answer) => resolvePrompt(answer));
            });
        } finally {
            rl.close();
        }
    }

    process.stderr.write(question);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    if (typeof stdin.setRawMode === "function") {
        stdin.setRawMode(true);
    }
    stdin.resume();
    return new Promise<string>((resolvePrompt, rejectPrompt) => {
        let buffer = "";
        const cleanup = () => {
            stdin.removeListener("data", onData);
            if (typeof stdin.setRawMode === "function") {
                stdin.setRawMode(Boolean(wasRaw));
            }
            stdin.pause();
        };
        const onData = (chunk: Buffer | string) => {
            const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            for (const ch of text) {
                if (ch === "\r" || ch === "\n") {
                    process.stderr.write("\n");
                    cleanup();
                    resolvePrompt(buffer);
                    return;
                }
                if (ch === "\u0003") {
                    process.stderr.write("\n");
                    cleanup();
                    rejectPrompt(new Error("Prompt cancelled"));
                    return;
                }
                if (ch === "\u007f" || ch === "\b") {
                    buffer = buffer.slice(0, -1);
                } else {
                    buffer += ch;
                }
            }
        };
        stdin.on("data", onData);
    });
}

export function normalizeLoginUrlInput(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    if (!trimmed) return "";
    let candidate = trimmed;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
        const hostOnly = candidate.split("/")[0]?.split("?")[0]?.split("#")[0] ?? "";
        const isLoopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(hostOnly);
        candidate = `${isLoopback ? "http" : "https"}://${candidate}`;
    }
    try {
        const parsed = new URL(candidate);
        if (parsed.username || parsed.password) return "";
        return canonicalApiOrigin(parsed.origin);
    } catch {
        return "";
    }
}

function validateApiUrl(rawUrl: string): string {
    const canonical = normalizeLoginUrlInput(rawUrl);
    if (!canonical) {
        throw new Error(
            "Invalid Management URL. Use an exact origin such as https://studio.example.com (or http://127.0.0.1:9090 for local development).",
        );
    }
    return canonical;
}

async function defaultConfirmPrompt(question: string): Promise<boolean> {
    if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
        const answer = await new Promise<string>((resolvePrompt) => {
            rl.question(question, (value) => resolvePrompt(value));
        });
        const normalized = answer.trim().toLowerCase();
        return normalized === "" || normalized === "y" || normalized === "yes";
    } finally {
        rl.close();
    }
}

function resolveDefaultApiUrl(
    explicitUrl: unknown,
    options: CliAuthToolOptions,
    profileName?: string,
): string | null {
    if (typeof explicitUrl === "string" && explicitUrl.trim()) {
        return validateApiUrl(explicitUrl);
    }
    if (options.activeContext?.apiUrl) {
        return options.activeContext.apiUrl;
    }
    const store = readAuthStore(options.env);
    const candidateKey = profileName || store.defaultProfile || "default";
    const stored = store.profiles[candidateKey];
    if (stored?.apiUrl) {
        return canonicalApiOrigin(stored.apiUrl) || null;
    }
    return null;
}

async function probeManagementHealth(apiUrl: string, insecureTls: boolean): Promise<void> {
    let response: Response;
    try {
        response = await fetchWithTls(`${apiUrl}/health`, { method: "GET" }, insecureTls, 5_000);
    } catch {
        throw new Error(`Could not reach Management API at ${apiUrl}. Check the URL and network connectivity.`);
    }
    void response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
        throw new Error(`Management API at ${apiUrl} returned HTTP ${response.status} on /health.`);
    }
}

async function verifyBearerSession(
    apiUrl: string,
    token: string,
    projectRef: string | undefined,
    insecureTls: boolean,
): Promise<{ ok: true; session: VerifiedSessionInfo } | { ok: false; status: number | null; message: string }> {
    const refHint = projectRef?.trim();
    const sessionUrl = refHint
        ? `${apiUrl}/auth/cli/session?project_ref=${encodeURIComponent(refHint)}`
        : `${apiUrl}/auth/cli/session`;

    let response: Response;
    try {
        response = await fetchWithTls(
            sessionUrl,
            {
                method: "GET",
                headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            },
            insecureTls,
        );
    } catch {
        return { ok: false, status: null, message: `Could not reach Management API at ${apiUrl}` };
    }

    if (response.status === 200) {
        const data = await response.json().catch(() => null) as Record<string, unknown> | null;
        if (data?.authenticated === true) {
            return {
                ok: true,
                session: {
                    authenticated: true,
                    kind: typeof data.kind === "string" ? data.kind : "token",
                    username: typeof data.username === "string" ? data.username : "",
                    scope: data.scope === "project" ? "project" : "admin",
                    projectRef: typeof data.project_ref === "string" ? data.project_ref : null,
                    label: typeof data.label === "string" ? data.label : "",
                    expiresAt: typeof data.expires_at === "string" ? data.expires_at : null,
                },
            };
        }
    }

    if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => undefined);
        return { ok: false, status: response.status, message: "Authentication rejected by Management API" };
    }

    // Backwards-compatible fallback for servers predating /auth/cli/session.
    if (response.status === 404) {
        void response.body?.cancel().catch(() => undefined);
        const fallbackPath = refHint
            ? `/v1/projects/${encodeURIComponent(refHint)}/health`
            : "/v1/profile";
        let fallbackResponse: Response;
        try {
            fallbackResponse = await fetchWithTls(
                `${apiUrl}${fallbackPath}`,
                {
                    method: "GET",
                    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
                },
                insecureTls,
            );
        } catch {
            return { ok: false, status: null, message: `Could not reach Management API at ${apiUrl}` };
        }
        void fallbackResponse.body?.cancel().catch(() => undefined);
        if (fallbackResponse.ok) {
            return {
                ok: true,
                session: {
                    authenticated: true,
                    kind: "token",
                    username: "",
                    scope: refHint ? "project" : "admin",
                    projectRef: refHint ?? null,
                    label: "",
                    expiresAt: null,
                },
            };
        }
        if (fallbackResponse.status === 404 && refHint) {
            return { ok: false, status: 404, message: `Project '${refHint}' was not found on ${apiUrl}` };
        }
        return {
            ok: false,
            status: fallbackResponse.status,
            message: `Authentication rejected by Management API (HTTP ${fallbackResponse.status})`,
        };
    }

    void response.body?.cancel().catch(() => undefined);
    return {
        ok: false,
        status: response.status,
        message: `Management API returned HTTP ${response.status}`,
    };
}

function browserCallbackHtml(title: string, detail: string, ok: boolean): string {
    const badge = ok ? "#10b981" : "#ef4444";
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #09090b; color: #f4f4f5; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { max-width: 440px; padding: 32px; border-radius: 16px; border: 1px solid #27272a; background: #18181b; text-align: center; }
    .dot { width: 12px; height: 12px; border-radius: 999px; background: ${badge}; margin: 0 auto 16px; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; color: #a1a1aa; margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <div class="dot"></div>
    <h1>${title}</h1>
    <p>${detail}</p>
  </div>
</body>
</html>`;
}

function sendHtml(res: ServerResponse, statusCode: number, title: string, detail: string, ok: boolean): void {
    const body = browserCallbackHtml(title, detail, ok);
    res.writeHead(statusCode, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Connection": "close",
    });
    res.end(body);
}

async function runBrowserLoginFlow(input: {
    apiUrl: string;
    projectRef?: string;
    insecureTls: boolean;
    noBrowser: boolean;
    timeoutSeconds: number;
    openBrowser: (url: string) => void;
}): Promise<{
    accessToken: string;
    username: string;
    scope: "admin" | "project";
    projectRef: string | null;
    expiresAt: string | null;
}> {
    const state = randomBytes(24).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const deviceLabel = hostname().slice(0, 64);

    let settled = false;
    let resolveFlow!: (value: {
        accessToken: string;
        username: string;
        scope: "admin" | "project";
        projectRef: string | null;
        expiresAt: string | null;
    }) => void;
    let rejectFlow!: (error: Error) => void;

    const flowPromise = new Promise<{
        accessToken: string;
        username: string;
        scope: "admin" | "project";
        projectRef: string | null;
        expiresAt: string | null;
    }>((res, rej) => {
        resolveFlow = res;
        rejectFlow = rej;
    });

    let redirectUri = "";
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        void (async () => {
            if (settled) {
                sendHtml(res, 409, "Authorization already finished", "You can close this tab.", false);
                return;
            }
            const reqUrl = new URL(req.url || "/", redirectUri || "http://127.0.0.1");
            if (req.method !== "GET" || reqUrl.pathname !== "/callback") {
                sendHtml(res, 404, "Not found", "Return to your terminal.", false);
                return;
            }

            const returnedState = reqUrl.searchParams.get("state") ?? "";
            if (!returnedState || !secureEqual(returnedState, state)) {
                sendHtml(res, 400, "State mismatch", "Authorization state validation failed.", false);
                return;
            }

            const errorParam = reqUrl.searchParams.get("error");
            if (errorParam) {
                settled = true;
                sendHtml(res, 200, "Login cancelled", "You cancelled CLI authorization. You may close this tab.", false);
                rejectFlow(new Error("Login cancelled in browser."));
                return;
            }

            const code = reqUrl.searchParams.get("code") ?? "";
            if (!code) {
                sendHtml(res, 400, "Missing code", "Authorization callback did not include a code.", false);
                return;
            }

            try {
                const completeResponse = await fetchWithTls(
                    `${input.apiUrl}/auth/cli/complete`,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            Accept: "application/json",
                        },
                        body: JSON.stringify({
                            code,
                            code_verifier: codeVerifier,
                            redirect_uri: redirectUri,
                        }),
                    },
                    input.insecureTls,
                );

                if (completeResponse.status === 404) {
                    void completeResponse.body?.cancel().catch(() => undefined);
                    settled = true;
                    sendHtml(
                        res,
                        400,
                        "Browser login unsupported",
                        "This Management API server requires token login. Check your terminal for instructions.",
                        false,
                    );
                    rejectFlow(
                        new Error(
                            `Management API at ${input.apiUrl} does not support browser login yet. Run: supacloud login --url ${input.apiUrl} --token-stdin`,
                        ),
                    );
                    return;
                }

                const payload = await completeResponse.json().catch(() => null) as {
                    ok?: boolean;
                    access_token?: string;
                    username?: string;
                    scope?: string;
                    project_ref?: string | null;
                    expires_at?: string | null;
                    message?: string;
                } | null;

                if (!completeResponse.ok || !payload?.ok || typeof payload.access_token !== "string" || !payload.access_token) {
                    settled = true;
                    const message = payload?.message || `Authorization exchange failed (HTTP ${completeResponse.status})`;
                    sendHtml(res, 400, "Authorization failed", "Return to your terminal to inspect the error.", false);
                    rejectFlow(new Error(message));
                    return;
                }

                settled = true;
                sendHtml(
                    res,
                    200,
                    "SupaCloud CLI authorized",
                    "Authentication succeeded. You may close this tab and return to your terminal.",
                    true,
                );
                resolveFlow({
                    accessToken: payload.access_token,
                    username: typeof payload.username === "string" ? payload.username : "",
                    scope: payload.scope === "project" ? "project" : "admin",
                    projectRef: typeof payload.project_ref === "string" ? payload.project_ref : null,
                    expiresAt: typeof payload.expires_at === "string" ? payload.expires_at : null,
                });
            } catch (error: unknown) {
                settled = true;
                sendHtml(res, 500, "Authorization error", "Could not complete CLI authorization.", false);
                rejectFlow(error instanceof Error ? error : new Error(String(error)));
            }
        })();
    });

    await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(0, "127.0.0.1", () => resolveListen());
    });

    const address = server.address();
    if (!address || typeof address === "string") {
        server.close();
        throw new Error("Failed to bind loopback callback server");
    }
    redirectUri = `http://127.0.0.1:${address.port}/callback`;

    const authorizeUrl = new URL(`${input.apiUrl}/cli-login`);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("code_challenge", codeChallenge);
    if (deviceLabel) authorizeUrl.searchParams.set("label", deviceLabel);
    if (input.projectRef) authorizeUrl.searchParams.set("project_ref", input.projectRef);

    process.stderr.write(`Opening SupaCloud Studio to authorize CLI...\n`);
    process.stderr.write(`If your browser does not open automatically, visit:\n  ${authorizeUrl.toString()}\n`);
    if ((process.env.SSH_CONNECTION || process.env.SSH_TTY) && !input.noBrowser) {
        process.stderr.write("Tip: Over SSH or headless terminals, pass `supacloud login --device`.\n");
    }

    if (!input.noBrowser) {
        input.openBrowser(authorizeUrl.toString());
    }

    const timeoutMs = input.timeoutSeconds * 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, rejectTimeout) => {
        timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                rejectTimeout(new Error(`Timed out waiting for browser authorization after ${input.timeoutSeconds}s`));
            }
        }, timeoutMs);
    });

    try {
        return await Promise.race([flowPromise, timeoutPromise]);
    } finally {
        if (timer) clearTimeout(timer);
        server.closeAllConnections?.();
        server.close();
    }
}

async function runDeviceLoginFlow(input: {
    apiUrl: string;
    projectRef?: string;
    insecureTls: boolean;
    timeoutSeconds: number;
    sleep: (ms: number) => Promise<void>;
}): Promise<{
    accessToken: string;
    username: string;
    scope: "admin" | "project";
    projectRef: string | null;
    expiresAt: string | null;
}> {
    const deviceLabel = hostname().slice(0, 64);
    const startResponse = await fetchWithTls(
        `${input.apiUrl}/auth/cli/device`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({
                ...(deviceLabel ? { label: deviceLabel } : {}),
                ...(input.projectRef ? { project_ref: input.projectRef } : {}),
            }),
        },
        input.insecureTls,
    );
    const started = await startResponse.json().catch(() => null) as {
        ok?: boolean;
        device_code?: string;
        user_code?: string;
        verification_path?: string;
        verification_uri_complete?: string;
        interval?: number;
        message?: string;
    } | null;

    if (!startResponse.ok || !started?.ok || !started.device_code || !started.user_code) {
        throw new Error(started?.message || `Device authorization start failed (HTTP ${startResponse.status})`);
    }

    const verifyPath = started.verification_uri_complete || `/cli-login?user_code=${encodeURIComponent(started.user_code)}`;
    const verifyUrl = verifyPath.startsWith("http") ? verifyPath : `${input.apiUrl}${verifyPath}`;
    const intervalMs = Math.max(250, (typeof started.interval === "number" ? started.interval : 3) * 1000);

    process.stderr.write("Approve this device in any signed-in SupaCloud Studio browser:\n");
    process.stderr.write(`  URL:  ${verifyUrl}\n`);
    process.stderr.write(`  Code: ${started.user_code}\n`);
    process.stderr.write("Waiting for confirmation...\n");

    const deadline = Date.now() + input.timeoutSeconds * 1000;
    while (Date.now() < deadline) {
        await input.sleep(intervalMs);
        const pollResponse = await fetchWithTls(
            `${input.apiUrl}/auth/cli/device/poll`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify({ device_code: started.device_code }),
            },
            input.insecureTls,
        );
        const polled = await pollResponse.json().catch(() => null) as {
            status?: string;
            access_token?: string;
            username?: string;
            scope?: string;
            project_ref?: string | null;
            expires_at?: string | null;
            interval?: number;
            message?: string;
        } | null;
        if (!pollResponse.ok || !polled?.status) {
            throw new Error(polled?.message || `Device authorization poll failed (HTTP ${pollResponse.status})`);
        }
        if (polled.status === "pending") continue;
        if (polled.status === "denied") {
            throw new Error("Device authorization was denied in Studio.");
        }
        if (polled.status === "expired") {
            throw new Error("Device authorization expired. Run `supacloud login --device` again.");
        }
        if (polled.status === "approved" && typeof polled.access_token === "string" && polled.access_token) {
            return {
                accessToken: polled.access_token,
                username: typeof polled.username === "string" ? polled.username : "",
                scope: polled.scope === "project" ? "project" : "admin",
                projectRef: typeof polled.project_ref === "string" ? polled.project_ref : null,
                expiresAt: typeof polled.expires_at === "string" ? polled.expires_at : null,
            };
        }
        throw new Error("Invalid response received from device authorization poll.");
    }
    throw new Error(`Timed out waiting for device authorization after ${input.timeoutSeconds}s`);
}

async function writeLinkedProjectConfig(input: {
    root: string;
    environment: string;
    apiUrl: string;
    projectRef: string;
    applicationId?: string;
}): Promise<string> {
    await mkdir(input.root, { recursive: true });
    const configPath = findProjectConfigFile(input.root) ?? join(input.root, "supacloud.json");
    const config = existsSync(configPath) ? await readJsoncObject(configPath) : {};

    const existingContext = isRecord(config.context) ? config.context : {};
    const existingEnvironments = isRecord(existingContext.environments) ? existingContext.environments : {};
    const existingEnv = isRecord(existingEnvironments[input.environment])
        ? existingEnvironments[input.environment] as Record<string, unknown>
        : {};

    const nextEnv: Record<string, unknown> = {
        ...existingEnv,
        api_url: input.apiUrl,
        project_ref: input.projectRef,
        ...(input.applicationId ? { application_id: input.applicationId } : {}),
    };

    const nextContext = {
        ...existingContext,
        default_environment: input.environment,
        environments: {
            ...existingEnvironments,
            [input.environment]: nextEnv,
        },
    };

    if (configPath.endsWith(".jsonc") && existsSync(configPath)) {
        const currentContent = await readFile(configPath, "utf8");
        const nextContent = upsertTopLevelJsoncObjectField(currentContent, "context", nextContext);
        await writeFile(configPath, nextContent, { encoding: "utf8", mode: 0o644 });
        return configPath;
    }

    config.context = nextContext;
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
    return configPath;
}

async function fetchAvailableProjects(
    apiUrl: string,
    token: string,
    insecureTls: boolean,
): Promise<ProjectListItem[]> {
    const response = await fetchWithTls(
        `${apiUrl}/v1/projects`,
        {
            method: "GET",
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        },
        insecureTls,
    );
    if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return [];
    }
    const payload = await response.json().catch(() => null) as unknown;
    if (!Array.isArray(payload)) return [];
    return payload.filter((entry): entry is ProjectListItem =>
        isRecord(entry) && typeof entry.ref === "string" && PROJECT_REF_PATTERN.test(entry.ref),
    );
}

async function verifyProjectAccess(
    apiUrl: string,
    token: string,
    projectRef: string,
    insecureTls: boolean,
): Promise<void> {
    const response = await fetchWithTls(
        `${apiUrl}/v1/projects/${encodeURIComponent(projectRef)}/health`,
        {
            method: "GET",
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        },
        insecureTls,
    );
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) {
        throw new Error(`Current credentials are not authorized for project '${projectRef}'.`);
    }
    if (response.status === 404) {
        throw new Error(`Project '${projectRef}' was not found on ${apiUrl}.`);
    }
}

async function verifyManualTokenLogin(input: {
    apiUrl: string;
    rawToken: string;
    projectRefHint: string | undefined;
    insecureTls: boolean;
}): Promise<{ verifiedKind: string; profileToSave: StoredCredentialProfile }> {
    const token = input.rawToken.trim();
    if (!token || /[\r\n]/.test(token)) {
        throw new Error("A single-line non-empty API token is required");
    }
    const verified = await verifyBearerSession(input.apiUrl, token, input.projectRefHint, input.insecureTls);
    if (!verified.ok) {
        throw new Error(verified.message);
    }
    return {
        verifiedKind: verified.session.kind,
        profileToSave: {
            apiUrl: input.apiUrl,
            apiToken: token,
            scope: verified.session.scope,
            authKind: "token",
            ...(verified.session.projectRef ?? input.projectRefHint
                ? { projectRef: verified.session.projectRef ?? input.projectRefHint }
                : {}),
            ...(verified.session.username ? { username: verified.session.username } : {}),
            ...(verified.session.expiresAt ? { expiresAt: verified.session.expiresAt } : {}),
            updatedAt: new Date().toISOString(),
        },
    };
}

function shouldOfferAutoLink(directory: string): boolean {
    return existsSync(join(directory, "package.json"))
        || existsSync(join(directory, ".git"))
        || existsSync(join(directory, "supabase"));
}

async function runLogin(args: Record<string, unknown>, options: CliAuthToolOptions): Promise<ToolResult> {
    const env = options.env ?? process.env;
    const insecureTls = options.activeContext?.insecureTls ?? true;
    const rawProfile = typeof args.profile === "string" ? args.profile : options.selectedEnvironment;
    const profileName = normalizedAuthProfileName(rawProfile);
    const promptText = options.promptText ?? defaultPromptText;
    const confirmPrompt = options.confirmPrompt ?? defaultConfirmPrompt;
    const readStdin = options.readStdin ?? defaultReadStdin;
    const openBrowser = options.openBrowser ?? openSystemBrowser;

    let apiUrl = resolveDefaultApiUrl(args.url, options, profileName);
    if (!apiUrl) {
        if ((process.stdin.isTTY && process.stderr.isTTY) || options.promptText) {
            const entered = (await promptText("SupaCloud Studio / Management URL (e.g. https://studio.example.com): ")).trim();
            apiUrl = validateApiUrl(entered);
        } else {
            throw new Error(
                "Missing Management URL. Run `supacloud login --url https://studio.example.com`.",
            );
        }
    }

    const projectRefHint = typeof args.ref === "string" && args.ref.trim()
        ? args.ref.trim()
        : options.activeContext?.projectRef || undefined;
    if (projectRefHint && !PROJECT_REF_PATTERN.test(projectRefHint)) {
        throw new Error(`Invalid project ref '${projectRefHint}'`);
    }

    await probeManagementHealth(apiUrl, insecureTls);

    const tokenStdin = args.token_stdin === true;
    const tokenPrompt = args.token_prompt === true;
    const deviceFlow = args.device === true;
    if ((tokenStdin && tokenPrompt) || (deviceFlow && (tokenStdin || tokenPrompt))) {
        throw new Error("--device, --token-stdin, and --token-prompt are mutually exclusive");
    }

    let profileToSave: StoredCredentialProfile;
    let verifiedKind: string;
    const canFallbackToTokenPrompt = args.format !== "json"
        && (options.promptText !== undefined || (process.stdin.isTTY && process.stderr.isTTY && !env.CI?.trim()));

    if (tokenStdin || tokenPrompt) {
        const rawToken = tokenStdin
            ? await readStdin()
            : await promptText("Management API token: ", true);
        ({ verifiedKind, profileToSave } = await verifyManualTokenLogin({
            apiUrl,
            rawToken,
            projectRefHint,
            insecureTls,
        }));
    } else if (deviceFlow) {
        const timeoutSeconds = typeof args.timeout_seconds === "number"
            ? args.timeout_seconds
            : DEFAULT_LOGIN_TIMEOUT_SECONDS;
        const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
        try {
            const completed = await runDeviceLoginFlow({
                apiUrl,
                projectRef: projectRefHint,
                insecureTls,
                timeoutSeconds,
                sleep,
            });
            verifiedKind = "cli_session";
            profileToSave = {
                apiUrl,
                apiToken: completed.accessToken,
                scope: completed.scope,
                authKind: "browser",
                ...(completed.projectRef ? { projectRef: completed.projectRef } : {}),
                ...(completed.username ? { username: completed.username } : {}),
                ...(completed.expiresAt ? { expiresAt: completed.expiresAt } : {}),
                updatedAt: new Date().toISOString(),
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!canFallbackToTokenPrompt || !/(?:\b404\b|does not support (?:browser|device) login)/i.test(message)) {
                throw error;
            }
            process.stderr.write(`Server at ${apiUrl} does not support device login yet. Falling back to API token login.\n`);
            const rawToken = await promptText("Management API token: ", true);
            ({ verifiedKind, profileToSave } = await verifyManualTokenLogin({
                apiUrl,
                rawToken,
                projectRefHint,
                insecureTls,
            }));
        }
    } else {
        const noBrowser = args.no_browser === true || env.SUPACLOUD_NO_BROWSER === "1";
        const timeoutSeconds = typeof args.timeout_seconds === "number"
            ? args.timeout_seconds
            : DEFAULT_LOGIN_TIMEOUT_SECONDS;
        try {
            const completed = await runBrowserLoginFlow({
                apiUrl,
                projectRef: projectRefHint,
                insecureTls,
                noBrowser,
                timeoutSeconds,
                openBrowser,
            });
            verifiedKind = "cli_session";
            profileToSave = {
                apiUrl,
                apiToken: completed.accessToken,
                scope: completed.scope,
                authKind: "browser",
                ...(completed.projectRef ? { projectRef: completed.projectRef } : {}),
                ...(completed.username ? { username: completed.username } : {}),
                ...(completed.expiresAt ? { expiresAt: completed.expiresAt } : {}),
                updatedAt: new Date().toISOString(),
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!canFallbackToTokenPrompt || !/(?:\b404\b|does not support (?:browser|device) login)/i.test(message)) {
                throw error;
            }
            process.stderr.write(`Server at ${apiUrl} does not support browser login yet. Falling back to API token login.\n`);
            const rawToken = await promptText("Management API token: ", true);
            ({ verifiedKind, profileToSave } = await verifyManualTokenLogin({
                apiUrl,
                rawToken,
                projectRefHint,
                insecureTls,
            }));
        }
    }

    const saved = saveAuthProfile(profileName, profileToSave, env);

    const cwdRoot = resolve(options.cwd ?? process.cwd());
    let linkedPath: string | null = null;
    const effectiveRef = profileToSave.projectRef || projectRefHint;
    if (args.link === true && effectiveRef) {
        const linkEnv = options.selectedEnvironment
            ? normalizeEnvironmentName(options.selectedEnvironment)
            : (profileName !== "default" ? profileName : "test");
        linkedPath = await writeLinkedProjectConfig({
            root: cwdRoot,
            environment: linkEnv,
            apiUrl,
            projectRef: effectiveRef,
        });
    } else if (
        args.link !== true
        && args.link !== false
        && !options.activeContext?.projectRef
        && args.format !== "json"
        && (options.confirmPrompt !== undefined || (process.stdin.isTTY && process.stderr.isTTY && !env.CI?.trim()))
        && shouldOfferAutoLink(cwdRoot)
    ) {
        if (await confirmPrompt("Link this directory to a SupaCloud project now? [Y/n] ")) {
            try {
                const linkResult = await runLink(
                    { ...(effectiveRef ? { ref: effectiveRef } : {}), format: "json" },
                    {
                        ...options,
                        cwd: cwdRoot,
                        activeContext: {
                            host: "",
                            sshUser: "root",
                            sshPort: 22,
                            sshKey: "",
                            sshPass: "",
                            apiUrl,
                            apiToken: profileToSave.apiToken,
                            projectRef: effectiveRef ?? "",
                            readOnly: false,
                            environment: profileName !== "default" ? profileName : "test",
                            production: profileName === "production",
                            inferredSupabaseUrl: "",
                            inferredServiceRoleKey: "",
                            credentialScope: "management",
                            source: "auth_store",
                            sourcePath: saved.path,
                            environmentVariables: {},
                            applicationId: "",
                            applicationEnvironmentId: "",
                            applicationConfigurationPath: "",
                            applicationConfigurationId: "",
                            applicationManifestPath: "",
                            insecureTls,
                        },
                    },
                );
                const parsedLink = JSON.parse(linkResult.content[0]?.text ?? "{}") as { configPath?: string };
                if (typeof parsedLink.configPath === "string") {
                    linkedPath = parsedLink.configPath;
                }
            } catch (linkError) {
                const msg = linkError instanceof Error ? linkError.message : String(linkError);
                process.stderr.write(`   Skipped auto-link: ${msg}\n`);
            }
        }
    }

    const payload = {
        ok: true,
        profile: saved.profileName,
        credentialsFile: saved.path,
        apiUrl,
        kind: verifiedKind,
        scope: profileToSave.scope ?? "admin",
        projectRef: profileToSave.projectRef ?? null,
        username: profileToSave.username ?? null,
        expiresAt: profileToSave.expiresAt ?? null,
        linkedConfig: linkedPath,
    };
    if (args.format === "json") return jsonResult(payload);
    const lines = [
        `✅ Logged in to ${apiUrl} (profile: ${saved.profileName}${profileToSave.username ? `, user: ${profileToSave.username}` : ""})`,
        `   Scope: ${payload.scope}${payload.projectRef ? ` (${payload.projectRef})` : ""}`,
        `   Saved credentials: ${saved.path}`,
        ...(linkedPath ? [`   Linked project config: ${linkedPath}`] : []),
        ...(!linkedPath && !options.activeContext?.projectRef
            ? ["   Tip: Run `supacloud link` inside a project directory to bind it in supacloud.json."]
            : []),
    ];
    return textResult(lines.join("\n"));
}

async function revokeRemoteSession(apiUrl: string, token: string, insecureTls: boolean): Promise<boolean> {
    if (!token.startsWith("sc_cli_")) return false;
    try {
        const response = await fetchWithTls(
            `${apiUrl}/auth/cli/logout`,
            {
                method: "POST",
                headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            },
            insecureTls,
            5_000,
        );
        const body = await response.json().catch(() => null) as { revoked?: boolean } | null;
        return Boolean(response.ok && body?.revoked);
    } catch {
        return false;
    }
}

async function runLogout(args: Record<string, unknown>, options: CliAuthToolOptions): Promise<ToolResult> {
    const env = options.env ?? process.env;
    const insecureTls = options.activeContext?.insecureTls ?? true;
    const store = readAuthStore(env);

    if (args.all === true) {
        let remoteRevoked = 0;
        for (const profile of Object.values(store.profiles)) {
            if (await revokeRemoteSession(profile.apiUrl, profile.apiToken, insecureTls)) {
                remoteRevoked += 1;
            }
        }
        const cleared = clearAuthStore(env);
        const payload = { ok: true, all: true, removedProfiles: cleared.removedCount, remoteRevoked, credentialsFile: cleared.path };
        return args.format === "json"
            ? jsonResult(payload)
            : textResult(`✅ Cleared ${cleared.removedCount} saved CLI profile(s).`);
    }

    const targetProfile = typeof args.profile === "string" && args.profile.trim()
        ? normalizedAuthProfileName(args.profile)
        : (options.selectedEnvironment
            ? normalizedAuthProfileName(options.selectedEnvironment)
            : (store.defaultProfile || "default"));
    const existing = store.profiles[targetProfile];
    const remoteRevoked = existing
        ? await revokeRemoteSession(existing.apiUrl, existing.apiToken, insecureTls)
        : false;
    const removed = removeAuthProfile(targetProfile, env);

    const payload = {
        ok: true,
        profile: removed.profileName,
        removed: removed.removed,
        remoteRevoked,
        credentialsFile: removed.path,
    };
    if (args.format === "json") return jsonResult(payload);
    return textResult(
        removed.removed
            ? `✅ Logged out profile '${removed.profileName}'${remoteRevoked ? " (session revoked on server)" : ""}.`
            : `No saved credentials found for profile '${removed.profileName}'.`,
    );
}

async function runWhoami(args: Record<string, unknown>, options: CliAuthToolOptions): Promise<ToolResult> {
    if (args.all === true) {
        const store = readAuthStore(options.env);
        const credentialsFile = authStoreFilePath(options.env);
        const profiles = Object.entries(store.profiles)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([name, profile]) => {
                const expiresAtMs = profile.expiresAt ? Date.parse(profile.expiresAt) : Number.NaN;
                const expired = Boolean(profile.expiresAt && !Number.isNaN(expiresAtMs) && expiresAtMs <= Date.now());
                return {
                    name,
                    default: (store.defaultProfile || "default") === name,
                    apiUrl: profile.apiUrl,
                    username: profile.username ?? null,
                    scope: profile.scope ?? "admin",
                    projectRef: profile.projectRef ?? null,
                    authKind: profile.authKind ?? "token",
                    expiresAt: profile.expiresAt ?? null,
                    expired,
                    updatedAt: profile.updatedAt,
                };
            });
        const payload = {
            credentialsFile,
            defaultProfile: store.defaultProfile ?? null,
            profiles,
        };
        if (args.format === "json") return jsonResult(payload);
        if (profiles.length === 0) {
            return textResult("No saved CLI profiles found. Run `supacloud login` to authenticate.");
        }
        return textResult([
            `Saved CLI profiles (${credentialsFile ?? "memory"}):`,
            ...profiles.map((p) => {
                const marker = p.default ? "*" : " ";
                const target = p.projectRef ? `${p.scope}:${p.projectRef}` : p.scope;
                const status = p.expired ? " [EXPIRED]" : "";
                return `${marker} ${p.name}  ${p.apiUrl}  (${target})${p.username ? `  user=${p.username}` : ""}${status}`;
            }),
        ].join("\n"));
    }

    const context = options.activeContext;
    if (!context || context.credentialScope !== "management" || !context.apiUrl || !context.apiToken) {
        const payload = {
            authenticated: false,
            source: context?.source ?? "none",
            environment: context?.environment || null,
            apiUrl: context?.apiUrl || null,
            projectRef: context?.projectRef || null,
            next: ["supacloud login", "supacloud link"],
        };
        if (args.format === "json") return jsonResult(payload, true);
        return textResult([
            "Not logged in to SupaCloud.",
            "",
            "Run `supacloud login` to authenticate interactively,",
            "or set SUPACLOUD_API_TOKEN for CI/automation.",
        ].join("\n"), true);
    }

    const verified = await verifyBearerSession(
        context.apiUrl,
        context.apiToken,
        context.projectRef || undefined,
        context.insecureTls,
    );
    if (!verified.ok) {
        const payload = {
            authenticated: false,
            source: context.source,
            sourcePath: context.sourcePath,
            environment: context.environment || null,
            apiUrl: context.apiUrl,
            projectRef: context.projectRef || null,
            error: verified.message,
            httpStatus: verified.status,
        };
        if (args.format === "json") return jsonResult(payload, true);
        return textResult(
            `❌ Stored credentials for ${context.apiUrl} could not be verified: ${verified.message}\nRun \`supacloud login --url ${context.apiUrl}\` to re-authenticate.`,
            true,
        );
    }

    const payload = {
        authenticated: true,
        source: context.source,
        sourcePath: context.sourcePath,
        environment: context.environment || null,
        apiUrl: context.apiUrl,
        projectRef: context.projectRef || verified.session.projectRef || null,
        username: verified.session.username || null,
        scope: verified.session.scope,
        kind: verified.session.kind,
        expiresAt: verified.session.expiresAt,
        credentialsFile: authStoreFilePath(options.env),
    };
    if (args.format === "json") return jsonResult(payload);
    return textResult([
        `Authenticated with ${payload.apiUrl}`,
        `  User:        ${payload.username || "(token)"}`,
        `  Scope:       ${payload.scope}${payload.projectRef ? ` (project: ${payload.projectRef})` : ""}`,
        `  Environment: ${payload.environment || "(default)"}`,
        `  Source:      ${payload.source}${payload.sourcePath ? ` (${payload.sourcePath})` : ""}`,
        ...(payload.expiresAt ? [`  Expires:     ${payload.expiresAt}`] : []),
    ].join("\n"));
}

async function runLink(args: Record<string, unknown>, options: CliAuthToolOptions): Promise<ToolResult> {
    const env = options.env ?? process.env;
    const root = resolve(typeof args.root === "string" && args.root.trim() ? args.root.trim() : (options.cwd ?? process.cwd()));
    const context = options.activeContext;
    const insecureTls = context?.insecureTls ?? true;
    const promptText = options.promptText ?? defaultPromptText;

    const environment = typeof args.environment === "string" && args.environment.trim()
        ? normalizeEnvironmentName(args.environment.trim())
        : (options.selectedEnvironment
            ? normalizeEnvironmentName(options.selectedEnvironment)
            : (context?.environment || "test"));

    const apiUrl = resolveDefaultApiUrl(args.url, options, environment);
    if (!apiUrl) {
        throw new Error("No SupaCloud API URL found. Run `supacloud login --url https://studio.example.com` first or pass `--url`.");
    }

    const token = context?.apiToken || readAuthStore(env).profiles[environment]?.apiToken
        || readAuthStore(env).profiles[readAuthStore(env).defaultProfile || "default"]?.apiToken || "";

    let projectRef = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : "";
    if (!projectRef && context?.projectRef) {
        projectRef = context.projectRef;
    }

    if (!projectRef && token) {
        const projects = await fetchAvailableProjects(apiUrl, token, insecureTls);
        if (projects.length === 1) {
            projectRef = projects[0].ref;
        } else if (projects.length > 1) {
            if (process.stdin.isTTY && process.stderr.isTTY) {
                process.stderr.write("Available projects:\n");
                projects.forEach((p, idx) => {
                    process.stderr.write(`  ${idx + 1}. ${p.name ? `${p.name} (${p.ref})` : p.ref}\n`);
                });
                const answer = (await promptText(`Select project [1-${projects.length}]: `)).trim();
                const index = Number(answer) - 1;
                if (!Number.isInteger(index) || index < 0 || index >= projects.length) {
                    throw new Error("Invalid project selection");
                }
                projectRef = projects[index].ref;
            } else {
                throw new Error(
                    `Multiple projects found (${projects.map((p) => p.ref).join(", ")}). Pass \`--ref <project-ref>\`.`,
                );
            }
        }
    }

    if (!projectRef) {
        throw new Error("Project ref is required. Pass `--ref <project-ref>` (or run `supacloud login` first).");
    }
    if (!PROJECT_REF_PATTERN.test(projectRef)) {
        throw new Error(`Invalid project ref '${projectRef}'`);
    }

    if (token) {
        await verifyProjectAccess(apiUrl, token, projectRef, insecureTls);
    }

    const applicationId = typeof args.app_id === "string" && args.app_id.trim() ? args.app_id.trim() : undefined;
    const configPath = await writeLinkedProjectConfig({
        root,
        environment,
        apiUrl,
        projectRef,
        applicationId,
    });

    let pulledEnv: { file: string; variables: string[] } | null = null;
    const autoPullEligible = Boolean(
        process.stdin.isTTY
        && process.stderr.isTTY
        && !env.CI?.trim()
        && args.format !== "json"
        && args.pull_env !== false
        && !existsSync(join(root, ".env.local"))
        && existsSync(join(root, "package.json")),
    );
    if (token && (args.pull_env === true || autoPullEligible)) {
        try {
            const pulled = await pullEnvironmentVariables({
                root,
                http: new HttpTransport({ baseUrl: apiUrl, token, insecureTls }),
                projectRef,
            });
            pulledEnv = { file: pulled.file, variables: pulled.variables };
        } catch (pullError) {
            if (args.pull_env === true) {
                throw pullError;
            }
            const msg = pullError instanceof Error ? pullError.message : String(pullError);
            process.stderr.write(`   Skipped .env.local pull: ${msg}\n`);
        }
    }

    const payload = {
        ok: true,
        root,
        configPath,
        environment,
        apiUrl,
        projectRef,
        ...(applicationId ? { applicationId } : {}),
        ...(pulledEnv ? { pulledEnvFile: pulledEnv.file, pulledVariables: pulledEnv.variables } : {}),
    };
    if (args.format === "json") return jsonResult(payload);
    return textResult([
        `✅ Linked ${root} to project '${projectRef}' (${environment})`,
        `   Config: ${configPath}`,
        `   API URL: ${apiUrl}`,
        ...(pulledEnv ? [`   Pulled public env: ${pulledEnv.file} (${pulledEnv.variables.join(", ")})`] : []),
        "",
        "You can now run commands without repeating environment variables, e.g.:",
        "  supacloud status",
        "  supacloud project get",
    ].join("\n"));
}

export async function runLoginAction(args: Record<string, unknown>, options: CliAuthToolOptions = {}): Promise<ToolResult> {
    return runLogin(args, options);
}

export async function runLinkAction(args: Record<string, unknown>, options: CliAuthToolOptions = {}): Promise<ToolResult> {
    return runLink(args, options);
}

async function runOpen(args: Record<string, unknown>, options: CliAuthToolOptions): Promise<ToolResult> {
    const env = options.env ?? process.env;
    const rawProfile = options.selectedEnvironment;
    const profileName = normalizedAuthProfileName(rawProfile);
    const apiUrl = resolveDefaultApiUrl(args.url, options, profileName);
    if (!apiUrl) {
        throw new Error("No SupaCloud Studio URL found. Run `supacloud login` or pass --url <studio-url>.");
    }

    const store = readAuthStore(env);
    const storedProfile = store.profiles[profileName] ?? store.profiles[store.defaultProfile || "default"];
    const projectRef = typeof args.ref === "string" && args.ref.trim()
        ? args.ref.trim()
        : (options.activeContext?.projectRef || storedProfile?.projectRef || "");
    if (projectRef && !PROJECT_REF_PATTERN.test(projectRef)) {
        throw new Error(`Invalid project ref '${projectRef}'`);
    }

    const section = typeof args.section === "string" && args.section in OPEN_SECTION_ROUTES
        ? args.section
        : "overview";
    const routeSuffix = OPEN_SECTION_ROUTES[section] ?? "";
    const targetUrl = projectRef
        ? `${apiUrl}/project/${encodeURIComponent(projectRef)}${routeSuffix}`
        : apiUrl;

    const canLaunch = args.print !== true
        && args.format !== "json"
        && !env.CI?.trim()
        && (options.openBrowser !== undefined || Boolean(process.stdin.isTTY && process.stderr.isTTY));
    if (canLaunch) {
        (options.openBrowser ?? openSystemBrowser)(targetUrl);
    }

    const payload = {
        ok: true,
        url: targetUrl,
        projectRef: projectRef || null,
        section,
        opened: canLaunch,
    };
    if (args.format === "json") return jsonResult(payload);
    return textResult(canLaunch ? `Opening SupaCloud Studio: ${targetUrl}` : targetUrl);
}

export function registerCliAuthTools(server: ToolServer, options: CliAuthToolOptions = {}): void {
    registerTool(
        server,
        "login",
        "Authenticate this machine with SupaCloud Studio or an API token (saved to ~/.config/supacloud/credentials.json).",
        loginToolSchema,
        (args) => runLogin(args as Record<string, unknown>, options),
    );
    registerTool(
        server,
        "logout",
        "Revoke and remove saved SupaCloud CLI credentials.",
        logoutToolSchema,
        (args) => runLogout(args as Record<string, unknown>, options),
    );
    registerTool(
        server,
        "whoami",
        "Show the active SupaCloud authentication identity, scope, and linked project.",
        whoamiToolSchema,
        (args) => runWhoami(args as Record<string, unknown>, options),
    );
    registerTool(
        server,
        "link",
        "Bind the current project directory to a SupaCloud project in supacloud.json.",
        linkToolSchema,
        (args) => runLink(args as Record<string, unknown>, options),
    );
    registerTool(
        server,
        "open",
        "Open the SupaCloud Studio dashboard (or a specific project section) in your browser.",
        openToolSchema,
        (args) => runOpen(args as Record<string, unknown>, options),
    );
}
