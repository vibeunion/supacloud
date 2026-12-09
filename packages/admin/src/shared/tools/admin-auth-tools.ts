import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { Type } from "typebox";
import { optional, stringEnum, type ToolSchema, type ToolServer } from "@supacloud/cli/tool-runtime";
import {
    adminAuthStoreFilePath,
    clearAdminAuthStore,
    normalizedAdminProfileName,
    readAdminAuthStore,
    removeAdminAuthProfile,
    saveAdminAuthProfile,
    type StoredAdminProfile,
} from "../auth-store";
import { canonicalAdminApiOrigin, type ResolvedContext } from "../context";
import { normalizeEnvironmentName } from "../global-options";

export interface AdminAuthToolOptions {
    env?: NodeJS.ProcessEnv;
    activeContext?: ResolvedContext;
    selectedEnvironment?: string;
    openBrowser?: (url: string) => void;
    readStdin?: () => Promise<string>;
    promptText?: (question: string, secret?: boolean) => Promise<string>;
    sleep?: (ms: number) => Promise<void>;
}

interface VerifiedAdminSession {
    authenticated: boolean;
    kind: string;
    username: string;
    scope: "admin" | "project";
    expiresAt: string | null;
}

const DEFAULT_LOGIN_TIMEOUT_SECONDS = 300;
const REQUEST_TIMEOUT_MS = 10_000;

export const adminLoginToolSchema: ToolSchema = {
    url: optional(Type.String(), "Management / Studio URL (e.g. https://studio.example.com)"),
    profile: optional(Type.String(), "Admin credential profile name (defaults to --env or 'default')"),
    environment: optional(Type.String(), "Default environment to bind to this saved admin profile (test, staging, production)"),
    device: optional(Type.Boolean(), "Use headless device code authorization (ideal for SSH / servers)"),
    token_stdin: optional(Type.Boolean(), "Read an admin API token from stdin instead of opening a browser"),
    token_prompt: optional(Type.Boolean(), "Prompt interactively for an admin API token (masked input)"),
    no_browser: optional(Type.Boolean(), "Print the authorization URL instead of launching a browser"),
    timeout_seconds: optional(Type.Integer({ minimum: 5, maximum: 900 }), "Authorization timeout in seconds (default: 300)"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

export const adminLogoutToolSchema: ToolSchema = {
    profile: optional(Type.String(), "Admin credential profile to remove (defaults to --env or active default)"),
    all: optional(Type.Boolean(), "Revoke and remove all saved admin profiles"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

export const adminWhoamiToolSchema: ToolSchema = {
    all: optional(Type.Boolean(), "List all saved admin credential profiles"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

function textResult(text: string, isError = false) {
    return { isError, content: [{ type: "text" as const, text }] };
}

function jsonResult(value: unknown, isError = false) {
    return textResult(JSON.stringify(value, null, 2), isError);
}

function secureEqual(left: string, right: string): boolean {
    const leftHash = createHash("sha256").update(left).digest();
    const rightHash = createHash("sha256").update(right).digest();
    return timingSafeEqual(leftHash, rightHash);
}

async function fetchWithTls(
    url: string,
    init: RequestInit,
    timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, {
            ...init,
            redirect: "error",
            ...(new URL(url).protocol === "https:" ? { tls: { rejectUnauthorized: false } } : {}),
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
        // Headless servers fall back to the printed authorization URL.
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

export function normalizeAdminLoginUrlInput(rawUrl: string): string {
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
        return canonicalAdminApiOrigin(parsed.origin);
    } catch {
        return "";
    }
}

function validateApiUrl(rawUrl: string): string {
    const canonical = normalizeAdminLoginUrlInput(rawUrl);
    if (!canonical) {
        throw new Error(
            "Invalid Management URL. Use an exact origin such as https://studio.example.com (or http://127.0.0.1:9090).",
        );
    }
    return canonical;
}

function resolveDefaultApiUrl(
    explicitUrl: unknown,
    options: AdminAuthToolOptions,
    profileName?: string,
): string | null {
    if (typeof explicitUrl === "string" && explicitUrl.trim()) {
        return validateApiUrl(explicitUrl);
    }
    if (options.activeContext?.apiUrl) {
        return canonicalAdminApiOrigin(options.activeContext.apiUrl) || null;
    }
    const store = readAdminAuthStore(options.env);
    const candidateKey = profileName || store.defaultProfile || "default";
    const stored = store.profiles[candidateKey];
    if (stored?.apiUrl) {
        return canonicalAdminApiOrigin(stored.apiUrl) || null;
    }
    return null;
}

async function probeManagementHealth(apiUrl: string): Promise<void> {
    let response: Response;
    try {
        response = await fetchWithTls(`${apiUrl}/health`, { method: "GET" }, 5_000);
    } catch {
        throw new Error(`Could not reach Management API at ${apiUrl}. Check the URL and network connectivity.`);
    }
    void response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
        throw new Error(`Management API at ${apiUrl} returned HTTP ${response.status} on /health.`);
    }
}

async function revokeRemoteSession(apiUrl: string, token: string): Promise<boolean> {
    if (!token.startsWith("sc_cli_")) return false;
    try {
        const response = await fetchWithTls(
            `${apiUrl}/auth/cli/logout`,
            {
                method: "POST",
                headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            },
            5_000,
        );
        const body = await response.json().catch(() => null) as { revoked?: boolean } | null;
        return Boolean(response.ok && body?.revoked);
    } catch {
        return false;
    }
}

async function verifyAdminBearerSession(
    apiUrl: string,
    token: string,
): Promise<{ ok: true; session: VerifiedAdminSession } | { ok: false; status: number | null; message: string }> {
    let response: Response;
    try {
        response = await fetchWithTls(`${apiUrl}/auth/cli/session`, {
            method: "GET",
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        });
    } catch {
        return { ok: false, status: null, message: `Could not reach Management API at ${apiUrl}` };
    }

    if (response.status === 200) {
        const data = await response.json().catch(() => null) as Record<string, unknown> | null;
        if (data?.authenticated === true) {
            const scope = data.scope === "project" ? "project" : "admin";
            return {
                ok: true,
                session: {
                    authenticated: true,
                    kind: typeof data.kind === "string" ? data.kind : "token",
                    username: typeof data.username === "string" ? data.username : "",
                    scope,
                    expiresAt: typeof data.expires_at === "string" ? data.expires_at : null,
                },
            };
        }
    }

    if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => undefined);
        return { ok: false, status: response.status, message: "Authentication rejected by Management API" };
    }

    if (response.status === 404) {
        void response.body?.cancel().catch(() => undefined);
        let fallbackResponse: Response;
        try {
            fallbackResponse = await fetchWithTls(`${apiUrl}/v1/profile`, {
                method: "GET",
                headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            });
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
                    scope: "admin",
                    expiresAt: null,
                },
            };
        }
        return {
            ok: false,
            status: fallbackResponse.status,
            message: `Admin authentication rejected by Management API (HTTP ${fallbackResponse.status})`,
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
    const safeTitle = title.replace(/[<>&"]/g, "");
    const safeDetail = detail.replace(/[<>&"]/g, "");
    const accent = ok ? "#10b981" : "#ef4444";
    return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${safeTitle}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0b0b0f; color: #f4f4f5; display: flex; min-height: 100vh; align-items: center; justify-content: center; margin: 0; }
  .card { max-width: 420px; border: 1px solid #27272a; border-radius: 16px; background: #141418; padding: 28px; text-align: center; }
  .dot { width: 12px; height: 12px; border-radius: 999px; background: ${accent}; display: inline-block; margin-bottom: 12px; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 13px; color: #a1a1aa; margin: 0; line-height: 1.5; }
</style></head>
<body><div class="card"><span class="dot"></span><h1>${safeTitle}</h1><p>${safeDetail}</p></div></body>
</html>`;
}

function sendHtml(res: ServerResponse, statusCode: number, title: string, detail: string, ok: boolean): void {
    res.writeHead(statusCode, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Connection": "close",
    });
    res.end(browserCallbackHtml(title, detail, ok));
}

async function runBrowserAdminLoginFlow(input: {
    apiUrl: string;
    noBrowser: boolean;
    timeoutSeconds: number;
    openBrowser: (url: string) => void;
}): Promise<{
    accessToken: string;
    username: string;
    expiresAt: string | null;
}> {
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const state = randomBytes(24).toString("base64url");
    const deviceLabel = `admin:${hostname()}`.slice(0, 64);

    let redirectUri = "";
    let settled = false;
    let resolveFlow: (value: { accessToken: string; username: string; expiresAt: string | null }) => void = () => undefined;
    let rejectFlow: (reason: Error) => void = () => undefined;

    const flowPromise = new Promise<{ accessToken: string; username: string; expiresAt: string | null }>((res, rej) => {
        resolveFlow = res;
        rejectFlow = rej;
    });

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        void (async () => {
            if (settled) {
                sendHtml(res, 409, "Session already completed", "You may close this tab.", true);
                return;
            }
            const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
            if (reqUrl.pathname !== "/callback") {
                res.writeHead(404, { "Content-Type": "text/plain", "Connection": "close" });
                res.end("Not found");
                return;
            }

            const returnedState = reqUrl.searchParams.get("state") ?? "";
            if (!returnedState || !secureEqual(returnedState, state)) {
                sendHtml(res, 400, "Invalid callback state", "Return to the terminal and try again.", false);
                return;
            }

            const errorParam = reqUrl.searchParams.get("error");
            if (errorParam) {
                settled = true;
                sendHtml(res, 200, "Authorization cancelled", "You may close this tab and return to your terminal.", false);
                rejectFlow(new Error(errorParam === "access_denied" ? "Login cancelled in browser" : `Login failed: ${errorParam}`));
                return;
            }

            const code = reqUrl.searchParams.get("code") ?? "";
            if (!code) {
                settled = true;
                sendHtml(res, 400, "Missing authorization code", "Return to your terminal and try again.", false);
                rejectFlow(new Error("Missing authorization code in callback"));
                return;
            }

            try {
                const completeResponse = await fetchWithTls(`${input.apiUrl}/auth/cli/complete`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Accept: "application/json" },
                    body: JSON.stringify({
                        code,
                        code_verifier: codeVerifier,
                        redirect_uri: redirectUri,
                    }),
                });
                const payload = await completeResponse.json().catch(() => null) as {
                    ok?: boolean;
                    access_token?: string;
                    username?: string;
                    scope?: string;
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

                if (payload.scope !== "admin") {
                    await revokeRemoteSession(input.apiUrl, payload.access_token);
                    settled = true;
                    sendHtml(
                        res,
                        403,
                        "Admin scope required",
                        "Select 'All projects (Admin console access)' when authorizing supacloud-admin.",
                        false,
                    );
                    rejectFlow(new Error("Admin CLI requires an admin-scoped session; project-scoped credentials are not accepted"));
                    return;
                }

                settled = true;
                sendHtml(
                    res,
                    200,
                    "SupaCloud Admin CLI authorized",
                    "Authentication succeeded. You may close this tab and return to your terminal.",
                    true,
                );
                resolveFlow({
                    accessToken: payload.access_token,
                    username: typeof payload.username === "string" ? payload.username : "",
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
    authorizeUrl.searchParams.set("scope", "admin");
    if (deviceLabel) authorizeUrl.searchParams.set("label", deviceLabel);

    process.stderr.write("Opening SupaCloud Studio to authorize Admin CLI...\n");
    process.stderr.write(`If your browser does not open automatically, visit:\n  ${authorizeUrl.toString()}\n`);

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

async function runDeviceAdminLoginFlow(input: {
    apiUrl: string;
    timeoutSeconds: number;
    sleep: (ms: number) => Promise<void>;
}): Promise<{
    accessToken: string;
    username: string;
    expiresAt: string | null;
}> {
    const deviceLabel = `admin:${hostname()}`.slice(0, 64);
    const startResponse = await fetchWithTls(`${input.apiUrl}/auth/cli/device`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
            ...(deviceLabel ? { label: deviceLabel } : {}),
            scope: "admin",
        }),
    });
    const started = await startResponse.json().catch(() => null) as {
        ok?: boolean;
        device_code?: string;
        user_code?: string;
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

    process.stderr.write("Approve this admin device in any signed-in SupaCloud Studio browser (select Admin scope):\n");
    process.stderr.write(`  URL:  ${verifyUrl}\n`);
    process.stderr.write(`  Code: ${started.user_code}\n`);
    process.stderr.write("Waiting for confirmation...\n");

    const deadline = Date.now() + input.timeoutSeconds * 1000;
    while (Date.now() < deadline) {
        await input.sleep(intervalMs);
        const pollResponse = await fetchWithTls(`${input.apiUrl}/auth/cli/device/poll`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ device_code: started.device_code }),
        });
        const polled = await pollResponse.json().catch(() => null) as {
            status?: string;
            access_token?: string;
            username?: string;
            scope?: string;
            expires_at?: string | null;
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
            throw new Error("Device authorization expired. Run `supacloud-admin login --device` again.");
        }
        if (polled.status === "approved" && typeof polled.access_token === "string" && polled.access_token) {
            if (polled.scope !== "admin") {
                await revokeRemoteSession(input.apiUrl, polled.access_token);
                throw new Error("Admin CLI requires an admin-scoped session; project-scoped credentials are not accepted");
            }
            return {
                accessToken: polled.access_token,
                username: typeof polled.username === "string" ? polled.username : "",
                expiresAt: typeof polled.expires_at === "string" ? polled.expires_at : null,
            };
        }
        throw new Error("Invalid response received from device authorization poll.");
    }
    throw new Error(`Timed out waiting for device authorization after ${input.timeoutSeconds}s`);
}

async function verifyManualAdminTokenLogin(
    apiUrl: string,
    rawToken: string,
): Promise<{ verifiedKind: string; profileToSave: StoredAdminProfile }> {
    const token = rawToken.trim();
    if (!token || /[\r\n]/.test(token)) {
        throw new Error("A single-line non-empty API token is required");
    }
    const verified = await verifyAdminBearerSession(apiUrl, token);
    if (!verified.ok) {
        throw new Error(verified.message);
    }
    if (verified.session.scope !== "admin") {
        throw new Error("Admin CLI requires an admin-scoped session; project-scoped credentials are not accepted");
    }
    return {
        verifiedKind: verified.session.kind,
        profileToSave: {
            apiUrl,
            apiToken: token,
            scope: "admin",
            authKind: "token",
            ...(verified.session.username ? { username: verified.session.username } : {}),
            ...(verified.session.expiresAt ? { expiresAt: verified.session.expiresAt } : {}),
            updatedAt: new Date().toISOString(),
        },
    };
}

async function runAdminLogin(args: Record<string, unknown>, options: AdminAuthToolOptions) {
    const env = options.env ?? process.env;
    const rawProfile = typeof args.profile === "string" ? args.profile : options.selectedEnvironment;
    const profileName = normalizedAdminProfileName(rawProfile);
    const boundEnvironment = typeof args.environment === "string" && args.environment.trim()
        ? normalizeEnvironmentName(args.environment)
        : (options.selectedEnvironment ? normalizeEnvironmentName(options.selectedEnvironment) : undefined);
    const promptText = options.promptText ?? defaultPromptText;
    const readStdin = options.readStdin ?? defaultReadStdin;
    const openBrowser = options.openBrowser ?? openSystemBrowser;

    let apiUrl = resolveDefaultApiUrl(args.url, options, profileName);
    if (!apiUrl) {
        if ((process.stdin.isTTY && process.stderr.isTTY) || options.promptText) {
            const entered = (await promptText("SupaCloud Studio / Management URL (e.g. https://studio.example.com): ")).trim();
            apiUrl = validateApiUrl(entered);
        } else {
            throw new Error("Missing Management URL. Run `supacloud-admin login --url https://studio.example.com`.");
        }
    }

    await probeManagementHealth(apiUrl);

    const tokenStdin = args.token_stdin === true;
    const tokenPrompt = args.token_prompt === true;
    const deviceFlow = args.device === true;
    if ((tokenStdin && tokenPrompt) || (deviceFlow && (tokenStdin || tokenPrompt))) {
        throw new Error("--device, --token-stdin, and --token-prompt are mutually exclusive");
    }

    let profileToSave: StoredAdminProfile;
    let verifiedKind: string;
    const canFallbackToTokenPrompt = args.format !== "json"
        && (options.promptText !== undefined || (process.stdin.isTTY && process.stderr.isTTY && !env.CI?.trim()));

    if (tokenStdin || tokenPrompt) {
        const rawToken = tokenStdin
            ? await readStdin()
            : await promptText("Admin Management API token: ", true);
        ({ verifiedKind, profileToSave } = await verifyManualAdminTokenLogin(apiUrl, rawToken));
    } else if (deviceFlow) {
        const timeoutSeconds = typeof args.timeout_seconds === "number"
            ? args.timeout_seconds
            : DEFAULT_LOGIN_TIMEOUT_SECONDS;
        const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
        try {
            const completed = await runDeviceAdminLoginFlow({ apiUrl, timeoutSeconds, sleep });
            verifiedKind = "cli_session";
            profileToSave = {
                apiUrl,
                apiToken: completed.accessToken,
                scope: "admin",
                authKind: "browser",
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
            const rawToken = await promptText("Admin Management API token: ", true);
            ({ verifiedKind, profileToSave } = await verifyManualAdminTokenLogin(apiUrl, rawToken));
        }
    } else {
        const noBrowser = args.no_browser === true || env.SUPACLOUD_NO_BROWSER === "1";
        const timeoutSeconds = typeof args.timeout_seconds === "number"
            ? args.timeout_seconds
            : DEFAULT_LOGIN_TIMEOUT_SECONDS;
        try {
            const completed = await runBrowserAdminLoginFlow({
                apiUrl,
                noBrowser,
                timeoutSeconds,
                openBrowser,
            });
            verifiedKind = "cli_session";
            profileToSave = {
                apiUrl,
                apiToken: completed.accessToken,
                scope: "admin",
                authKind: "browser",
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
            const rawToken = await promptText("Admin Management API token: ", true);
            ({ verifiedKind, profileToSave } = await verifyManualAdminTokenLogin(apiUrl, rawToken));
        }
    }

    if (boundEnvironment) {
        profileToSave = { ...profileToSave, environment: boundEnvironment };
    }
    const saved = saveAdminAuthProfile(profileName, profileToSave, env);
    const payload = {
        ok: true,
        mode: "admin",
        profile: saved.profileName,
        credentialsFile: saved.path,
        apiUrl,
        kind: verifiedKind,
        scope: "admin",
        environment: profileToSave.environment ?? null,
        username: profileToSave.username ?? null,
        expiresAt: profileToSave.expiresAt ?? null,
    };
    if (args.format === "json") return jsonResult(payload);
    return textResult([
        `✅ Logged in to ${apiUrl} as admin (profile: ${saved.profileName}${profileToSave.username ? `, user: ${profileToSave.username}` : ""})`,
        `   Saved credentials: ${saved.path}`,
    ].join("\n"));
}

async function runAdminLogout(args: Record<string, unknown>, options: AdminAuthToolOptions) {
    const env = options.env ?? process.env;
    const store = readAdminAuthStore(env);

    if (args.all === true) {
        let remoteRevoked = 0;
        for (const profile of Object.values(store.profiles)) {
            if (await revokeRemoteSession(profile.apiUrl, profile.apiToken)) {
                remoteRevoked += 1;
            }
        }
        const cleared = clearAdminAuthStore(env);
        const payload = { ok: true, all: true, removedProfiles: cleared.removedCount, remoteRevoked, credentialsFile: cleared.path };
        return args.format === "json"
            ? jsonResult(payload)
            : textResult(`✅ Cleared ${cleared.removedCount} saved admin profile(s).`);
    }

    const targetProfile = typeof args.profile === "string" && args.profile.trim()
        ? normalizedAdminProfileName(args.profile)
        : (options.selectedEnvironment
            ? normalizedAdminProfileName(options.selectedEnvironment)
            : (store.defaultProfile || "default"));
    const existing = store.profiles[targetProfile];
    const remoteRevoked = existing ? await revokeRemoteSession(existing.apiUrl, existing.apiToken) : false;
    const removed = removeAdminAuthProfile(targetProfile, env);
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
            ? `✅ Logged out admin profile '${removed.profileName}'${remoteRevoked ? " (session revoked on server)" : ""}.`
            : `No saved admin credentials found for profile '${removed.profileName}'.`,
    );
}

async function runAdminWhoami(args: Record<string, unknown>, options: AdminAuthToolOptions) {
    if (args.all === true) {
        const store = readAdminAuthStore(options.env);
        const credentialsFile = adminAuthStoreFilePath(options.env);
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
                    scope: profile.scope,
                    environment: profile.environment ?? null,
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
            return textResult("No saved admin profiles found. Run `supacloud-admin login` to authenticate.");
        }
        return textResult([
            `Saved admin profiles (${credentialsFile ?? "memory"}):`,
            ...profiles.map((p) => `${p.default ? "*" : " "} ${p.name}  ${p.apiUrl}${p.username ? `  user=${p.username}` : ""}${p.expired ? " [EXPIRED]" : ""}`),
        ].join("\n"));
    }

    const context = options.activeContext;
    if (!context || !context.apiUrl || !context.apiToken) {
        const payload = {
            authenticated: false,
            mode: "admin",
            source: context?.source ?? "none",
            environment: context?.environment || null,
            apiUrl: context?.apiUrl || null,
            next: ["supacloud-admin login"],
        };
        if (args.format === "json") return jsonResult(payload, true);
        return textResult([
            "Not logged in to SupaCloud Admin CLI.",
            "",
            "Run `supacloud-admin login` to authenticate interactively,",
            "or set SUPACLOUD_API_URL + SUPACLOUD_API_TOKEN.",
        ].join("\n"), true);
    }

    const verified = await verifyAdminBearerSession(context.apiUrl, context.apiToken);
    if (!verified.ok) {
        const payload = {
            authenticated: false,
            mode: "admin",
            source: context.source,
            sourcePath: context.sourcePath,
            environment: context.environment || null,
            apiUrl: context.apiUrl,
            error: verified.message,
            httpStatus: verified.status,
        };
        if (args.format === "json") return jsonResult(payload, true);
        return textResult(
            `❌ Stored admin credentials for ${context.apiUrl} could not be verified: ${verified.message}\nRun \`supacloud-admin login --url ${context.apiUrl}\` to re-authenticate.`,
            true,
        );
    }

    const payload = {
        authenticated: verified.session.scope === "admin",
        mode: "admin",
        source: context.source,
        sourcePath: context.sourcePath,
        environment: context.environment || null,
        apiUrl: context.apiUrl,
        username: verified.session.username || null,
        scope: verified.session.scope,
        kind: verified.session.kind,
        expiresAt: verified.session.expiresAt,
        credentialsFile: adminAuthStoreFilePath(options.env),
    };
    if (verified.session.scope !== "admin") {
        if (args.format === "json") return jsonResult(payload, true);
        return textResult("❌ Active credentials are project-scoped; supacloud-admin requires admin scope.", true);
    }
    if (args.format === "json") return jsonResult(payload);
    return textResult([
        `Authenticated with ${payload.apiUrl} (admin)`,
        `  User:        ${payload.username || "(token)"}`,
        `  Scope:       admin`,
        `  Environment: ${payload.environment || "(default)"}`,
        `  Source:      ${payload.source}${payload.sourcePath ? ` (${payload.sourcePath})` : ""}`,
        ...(payload.expiresAt ? [`  Expires:     ${payload.expiresAt}`] : []),
    ].join("\n"));
}

export async function runAdminLoginAction(
    args: Record<string, unknown>,
    options: AdminAuthToolOptions = {},
) {
    return runAdminLogin(args, options);
}

export function registerAdminAuthTools(server: ToolServer, options: AdminAuthToolOptions = {}): void {
    server.tool(
        "login",
        "Authenticate this machine as a platform administrator (saved to ~/.config/supacloud/admin-credentials.json).",
        adminLoginToolSchema,
        (args) => runAdminLogin(args as Record<string, unknown>, options),
    );
    server.tool(
        "logout",
        "Revoke and remove saved SupaCloud Admin CLI credentials.",
        adminLogoutToolSchema,
        (args) => runAdminLogout(args as Record<string, unknown>, options),
    );
    server.tool(
        "whoami",
        "Show the active SupaCloud Admin authentication identity and credential source.",
        adminWhoamiToolSchema,
        (args) => runAdminWhoami(args as Record<string, unknown>, options),
    );
}
