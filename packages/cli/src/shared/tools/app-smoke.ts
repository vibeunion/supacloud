import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runHostedCompatPreflight } from "./hosted-compat-preflight";

export interface BuiltWebBrowserSmokeInput {
    readonly url: string;
    readonly selector?: string;
    readonly timeoutMs: number;
}

export interface BuiltWebBrowserSmokeResult {
    readonly ok: boolean;
    readonly available: boolean;
    readonly title: string;
    readonly bodyTextSnippet: string;
    readonly consoleErrors: readonly string[];
    readonly pageErrors: readonly string[];
    readonly reason?: string;
}

export interface TargetSmokeGateOptions {
    readonly root: string;
    readonly apiUrl?: string;
    readonly liteUrl?: string;
    readonly authUrl?: string;
    readonly functionsUrl?: string;
    readonly databaseUrl?: string;
    readonly distDir?: string;
    readonly maxJsChunkBytes?: number;
    readonly rejectDistPlaceholders?: boolean;
    readonly verifyAgentDiscovery?: boolean;
    readonly oidcClientId?: string;
    readonly oidcLoginHint?: string;
    readonly browserSmoke?: boolean;
    readonly smokePath?: string;
    readonly smokeSelector?: string;
    readonly runtimeConfig?: Readonly<Record<string, string>>;
    readonly browserSmokeRunner?: (input: BuiltWebBrowserSmokeInput) => Promise<BuiltWebBrowserSmokeResult>;
    readonly fetchFn?: typeof fetch;
    readonly timeoutMs?: number;
}

export interface SmokeCheckItem {
    readonly name: string;
    readonly ok: boolean;
    readonly status?: number;
    readonly detail: string;
}

export interface TargetSmokeGateReport {
    readonly version: 1;
    readonly ok: boolean;
    readonly targetKind: "local-lite" | "remote-http" | "static-only";
    readonly checks: readonly SmokeCheckItem[];
    readonly leakedDistFiles: readonly string[];
    readonly probedUnauthRoute?: string;
}

interface ManifestRouteSummary {
    readonly method?: string;
    readonly path?: string;
}

interface ManifestControllerSummary {
    readonly path?: string;
    readonly routes?: readonly ManifestRouteSummary[];
}

interface ManifestModuleSummary {
    readonly controllers?: readonly ManifestControllerSummary[];
}

interface RuntimeSqlInstance {
    unsafe(query: string): Promise<readonly Record<string, unknown>[]>;
    close?: () => Promise<void>;
}

type RuntimeSqlConstructor = new (url: string) => RuntimeSqlInstance;

const DIST_SCAN_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".html", ".css", ".json"]);

function isLoopbackUrl(rawUrl: string): boolean {
    try {
        const host = new URL(rawUrl).hostname.toLowerCase();
        return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    } catch {
        return false;
    }
}

function redactDatabaseUrl(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.password) {
            parsed.password = "***";
        }
        return parsed.toString();
    } catch {
        return "<database-url>";
    }
}

function containsServiceRoleJwt(content: string): boolean {
    for (const match of content.matchAll(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g)) {
        const payload = match[0]?.split(".")[1];
        if (!payload) continue;
        try {
            const claims = JSON.parse(
                Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
            ) as { role?: unknown };
            if (claims.role === "service_role") return true;
        } catch {
            // ignore non-JWT base64 blobs
        }
    }
    return false;
}

function hasBundleServiceRoleLeak(content: string): boolean {
    if (/\b(?:VITE_)?SUPABASE_SERVICE_ROLE_KEY\b/.test(content)) return true;
    return containsServiceRoleJwt(content);
}

const DIST_PLACEHOLDER_TOKEN_REGEX = /\bci-placeholder(?:-[A-Za-z0-9_]+)?\b/;

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".wasm": "application/wasm",
};

const PLAYWRIGHT_BUILT_SMOKE_SCRIPT = `
import { pathToFileURL } from "node:url";

const MARKER = "__SUPACLOUD_BUILT_SMOKE__";
const payload = JSON.parse(process.env.SUPACLOUD_BUILT_SMOKE_INPUT ?? "{}");

let chromium = null;
try {
  const mod = payload.playwrightPath
    ? await import(pathToFileURL(payload.playwrightPath).href)
    : await import("playwright-core");
  chromium = mod?.chromium ?? null;
} catch {
  chromium = null;
}

if (!chromium || typeof chromium.launch !== "function") {
  console.log(MARKER + JSON.stringify({
    ok: false,
    available: false,
    title: "",
    bodyTextSnippet: "",
    consoleErrors: [],
    pageErrors: [],
    reason: "playwright-core package is not installed in workspace",
  }));
  process.exit(0);
}

const consoleErrors = [];
const pageErrors = [];
const browser = await chromium.launch({ executablePath: payload.chromePath, headless: true });
try {
  const page = await browser.newPage();
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });
  await page.goto(payload.url, { waitUntil: "domcontentloaded", timeout: payload.timeoutMs || 15000 });
  if (payload.selector) {
    await page.waitForSelector(payload.selector, { timeout: Math.min(payload.timeoutMs || 10000, 10000) });
  } else {
    await page.waitForTimeout(250);
  }
  const title = await page.title();
  const bodyTextSnippet = await page.evaluate(() => String(document.body?.innerHTML ?? "").trim().slice(0, 800));
  const ok = pageErrors.length === 0 && consoleErrors.length === 0 && bodyTextSnippet.length > 0;
  console.log(MARKER + JSON.stringify({
    ok,
    available: true,
    title,
    bodyTextSnippet,
    consoleErrors,
    pageErrors,
    ...(ok ? {} : { reason: pageErrors[0] || consoleErrors[0] || "Blank rendered DOM in built frontend" }),
  }));
} catch (err) {
  console.log(MARKER + JSON.stringify({
    ok: false,
    available: true,
    title: "",
    bodyTextSnippet: "",
    consoleErrors,
    pageErrors,
    reason: err instanceof Error ? err.message : String(err),
  }));
} finally {
  await browser.close().catch(() => {});
}
`;

function resolveSmokeDistDirectory(root: string, customDistDir: string | undefined): {
    absDir: string;
    relLabel: string;
} {
    if (customDistDir && customDistDir.trim()) {
        const resolved = resolve(root, customDistDir.trim());
        const rel = relative(root, resolved);
        if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
            throw new Error(`distDir must stay inside project root: ${customDistDir}`);
        }
        return { absDir: resolved, relLabel: rel.replaceAll("\\", "/") || "." };
    }
    const webDist = resolve(root, "web/dist");
    if (existsSync(webDist)) {
        return { absDir: webDist, relLabel: "web/dist" };
    }
    const rootDist = resolve(root, "dist");
    if (existsSync(rootDist)) {
        return { absDir: rootDist, relLabel: "dist" };
    }
    return { absDir: webDist, relLabel: "web/dist" };
}

async function scanDistArtifacts(
    root: string,
    distAbsDir: string,
): Promise<{
    leakedFiles: string[];
    placeholderFiles: string[];
    jsChunks: Array<{ relPath: string; sizeBytes: number }>;
}> {
    if (!existsSync(distAbsDir)) {
        return { leakedFiles: [], placeholderFiles: [], jsChunks: [] };
    }
    const leakedFiles: string[] = [];
    const placeholderFiles: string[] = [];
    const jsChunks: Array<{ relPath: string; sizeBytes: number }> = [];

    async function walk(dir: string): Promise<void> {
        const entries = await readdir(dir).catch(() => [] as string[]);
        for (const entry of entries.sort()) {
            const full = join(dir, entry);
            const info = await lstat(full).catch(() => null);
            if (!info || info.isSymbolicLink()) continue;
            if (info.isDirectory()) {
                await walk(full);
                continue;
            }
            if (!info.isFile()) continue;
            const ext = extname(entry).toLowerCase();
            const rel = relative(root, full).replaceAll("\\", "/");
            if (ext === ".js" || ext === ".mjs") {
                jsChunks.push({ relPath: rel, sizeBytes: info.size });
            }
            if (!DIST_SCAN_EXTENSIONS.has(ext)) continue;
            const text = await readFile(full, "utf8").catch(() => "");
            if (hasBundleServiceRoleLeak(text)) {
                leakedFiles.push(rel);
            }
            if (DIST_PLACEHOLDER_TOKEN_REGEX.test(text)) {
                placeholderFiles.push(rel);
            }
        }
    }

    await walk(distAbsDir);
    return { leakedFiles, placeholderFiles, jsChunks };
}

function findSmokeChromeExecutable(): string | null {
    const candidates = [
        process.env.CHROME_PATH?.trim() || "",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
    ].filter(Boolean);
    return candidates.find((p) => existsSync(p)) ?? null;
}

function resolveSmokePlaywrightPath(root: string): string | null {
    const candidates = [
        resolve(root, "node_modules/playwright-core/index.mjs"),
        resolve(process.cwd(), "node_modules/playwright-core/index.mjs"),
        resolve(import.meta.dir, "../../../../..", "node_modules/playwright-core/index.mjs"),
    ];
    return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

async function runDefaultPlaywrightSmoke(
    root: string,
    input: BuiltWebBrowserSmokeInput,
): Promise<BuiltWebBrowserSmokeResult> {
    const chromePath = findSmokeChromeExecutable();
    if (!chromePath) {
        return {
            ok: false,
            available: false,
            title: "",
            bodyTextSnippet: "",
            consoleErrors: [],
            pageErrors: [],
            reason: "Chrome/Chromium binary not found (set CHROME_PATH or install Chrome)",
        };
    }
    const playwrightPath = resolveSmokePlaywrightPath(root);
    const child = Bun.spawn([process.execPath, "-e", PLAYWRIGHT_BUILT_SMOKE_SCRIPT], {
        cwd: root,
        env: {
            ...process.env,
            SUPACLOUD_BUILT_SMOKE_INPUT: JSON.stringify({
                url: input.url,
                ...(input.selector ? { selector: input.selector } : {}),
                timeoutMs: Math.max(3000, input.timeoutMs),
                chromePath,
                playwrightPath,
            }),
        },
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdoutText, stderrText, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    const marker = "__SUPACLOUD_BUILT_SMOKE__";
    const markerIdx = stdoutText.lastIndexOf(marker);
    if (markerIdx >= 0) {
        try {
            return JSON.parse(stdoutText.slice(markerIdx + marker.length).trim()) as BuiltWebBrowserSmokeResult;
        } catch {
            // fall through to generic error
        }
    }
    return {
        ok: false,
        available: false,
        title: "",
        bodyTextSnippet: "",
        consoleErrors: [],
        pageErrors: [],
        reason: `Playwright smoke subprocess exited (${exitCode}): ${stderrText.trim() || stdoutText.trim() || "no output"}`,
    };
}

async function runBuiltWebLoopbackSmoke(options: {
    readonly root: string;
    readonly distAbsDir: string;
    readonly runtimeConfig: Readonly<Record<string, string>>;
    readonly authUpstream?: string;
    readonly apiUpstream?: string;
    readonly smokePath: string;
    readonly smokeSelector?: string;
    readonly timeoutMs: number;
    readonly fetchFn: typeof fetch;
    readonly runner: (input: BuiltWebBrowserSmokeInput) => Promise<BuiltWebBrowserSmokeResult>;
}): Promise<BuiltWebBrowserSmokeResult> {
    const runtimeJson = `${JSON.stringify(options.runtimeConfig, null, 2)}\n`;
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (req) => {
            const url = new URL(req.url);
            const pathname = decodeURIComponent(url.pathname);

            if (pathname === "/_supacloud/runtime-config.json") {
                return new Response(runtimeJson, {
                    status: 200,
                    headers: {
                        "content-type": "application/json; charset=utf-8",
                        "cache-control": "no-store",
                    },
                });
            }

            if (
                options.authUpstream
                && (pathname.startsWith("/auth/v1/") || pathname === "/auth/v1" || pathname.startsWith("/.well-known/oauth-authorization-server"))
            ) {
                const targetUrl = `${options.authUpstream}${url.pathname}${url.search}`;
                const init: RequestInit = {
                    method: req.method,
                    headers: req.headers,
                    redirect: "manual",
                };
                if (req.method !== "GET" && req.method !== "HEAD") {
                    init.body = await req.arrayBuffer();
                }
                return options.fetchFn(targetUrl, init);
            }

            if (
                options.apiUpstream
                && (pathname.startsWith("/api/") || pathname === "/api" || pathname.startsWith("/rest/v1/") || pathname.startsWith("/functions/v1/"))
            ) {
                const stripped = pathname.startsWith("/api/")
                    ? pathname.slice(4)
                    : pathname === "/api"
                        ? "/"
                        : pathname;
                const targetUrl = `${options.apiUpstream}${stripped}${url.search}`;
                const init: RequestInit = {
                    method: req.method,
                    headers: req.headers,
                    redirect: "manual",
                };
                if (req.method !== "GET" && req.method !== "HEAD") {
                    init.body = await req.arrayBuffer();
                }
                return options.fetchFn(targetUrl, init);
            }

            const relCandidate = pathname.replace(/^\/+/, "") || "index.html";
            const candidateAbs = resolve(options.distAbsDir, relCandidate);
            const relInside = relative(options.distAbsDir, candidateAbs);
            const isSafeInside = relInside !== ".." && !relInside.startsWith(`..${sep}`) && !isAbsolute(relInside);
            if (isSafeInside) {
                const st = await lstat(candidateAbs).catch(() => null);
                if (st?.isFile() && !st.isSymbolicLink()) {
                    const ext = extname(candidateAbs).toLowerCase();
                    return new Response(await readFile(candidateAbs), {
                        status: 200,
                        headers: {
                            "content-type": STATIC_MIME_TYPES[ext] ?? "application/octet-stream",
                        },
                    });
                }
            }

            // SPA fallback for extensionless client routes
            if (!extname(pathname)) {
                const indexAbs = join(options.distAbsDir, "index.html");
                const indexStat = await lstat(indexAbs).catch(() => null);
                if (indexStat?.isFile() && !indexStat.isSymbolicLink()) {
                    return new Response(await readFile(indexAbs), {
                        status: 200,
                        headers: { "content-type": "text/html; charset=utf-8" },
                    });
                }
            }

            return new Response("Not Found", { status: 404 });
        },
    });

    try {
        const cleanSmokePath = options.smokePath.startsWith("/") ? options.smokePath : `/${options.smokePath}`;
        return await options.runner({
            url: `http://127.0.0.1:${server.port}${cleanSmokePath}`,
            ...(options.smokeSelector ? { selector: options.smokeSelector } : {}),
            timeoutMs: options.timeoutMs,
        });
    } finally {
        server.stop(true);
    }
}

function joinHttpPath(prefix: string | undefined, suffix: string | undefined): string {
    const cleanPrefix = (prefix ?? "").trim().replace(/\/+$/, "");
    const cleanSuffix = (suffix ?? "").trim().replace(/^\/+/, "");
    const combined = cleanPrefix && cleanSuffix
        ? `${cleanPrefix}/${cleanSuffix}`
        : cleanPrefix || (cleanSuffix ? `/${cleanSuffix}` : "/");
    return combined.startsWith("/") ? combined : `/${combined}`;
}

async function findFirstProtectedGetRoute(root: string): Promise<string | undefined> {
    const manifestPath = resolve(root, "generated/app.manifest.json");
    if (!existsSync(manifestPath)) return undefined;
    try {
        const raw = JSON.parse(await readFile(manifestPath, "utf8")) as {
            modules?: readonly ManifestModuleSummary[];
        };
        for (const mod of raw.modules ?? []) {
            for (const ctrl of mod.controllers ?? []) {
                for (const route of ctrl.routes ?? []) {
                    if ((route.method ?? "").toUpperCase() !== "GET") continue;
                    const fullPath = joinHttpPath(ctrl.path, route.path);
                    if (fullPath === "/health" || fullPath.startsWith("/health/") || fullPath.includes(":")) {
                        continue;
                    }
                    return fullPath;
                }
            }
        }
    } catch {
        return undefined;
    }
    return undefined;
}

async function listFunctionDirectorySlugs(root: string): Promise<string[]> {
    const fnDir = resolve(root, "supabase/functions");
    if (!existsSync(fnDir)) return [];
    const entries = await readdir(fnDir, { withFileTypes: true }).catch(() => []);
    return entries
        .filter((e) => e.isDirectory() && !e.name.startsWith("_") && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort();
}

async function fetchWithTimeout(
    fetchFn: typeof fetch,
    url: string,
    timeoutMs: number,
    init?: {
        readonly method?: string;
        readonly headers?: Record<string, string>;
        readonly body?: string;
        readonly redirect?: RequestRedirect;
    },
): Promise<{ status: number; ok: boolean; body: string; headers: Headers | null; error?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetchFn(url, {
            method: init?.method ?? "GET",
            ...(init?.headers ? { headers: init.headers } : {}),
            ...(init?.body !== undefined ? { body: init.body } : {}),
            ...(init?.redirect ? { redirect: init.redirect } : {}),
            signal: controller.signal,
        });
        const body = await resp.text();
        return { status: resp.status, ok: resp.ok, body, headers: resp.headers };
    } catch (err) {
        return {
            status: 0,
            ok: false,
            body: "",
            headers: null,
            error: err instanceof Error ? err.message : String(err),
        };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Target-aware pre-deploy and live smoke verification gate covering hosted compatibility,
 * compiled `web/dist` bundle secret leak scanning, live API health + fail-closed auth,
 * SupaCloud Lite RLS coverage, and optional direct PostgreSQL `Bun.SQL` checks.
 */
export async function runTargetSmokeGate(options: TargetSmokeGateOptions): Promise<TargetSmokeGateReport> {
    const root = resolve(options.root);
    const apiUrl = options.apiUrl?.trim().replace(/\/+$/, "") || undefined;
    const liteUrl = options.liteUrl?.trim().replace(/\/+$/, "") || undefined;
    const authUrl = (options.authUrl?.trim() || liteUrl)?.replace(/\/+$/, "") || undefined;
    const functionsUrl = (options.functionsUrl?.trim() || liteUrl)?.replace(/\/+$/, "") || undefined;
    const databaseUrl = options.databaseUrl?.trim() || undefined;
    const fetchFn = options.fetchFn ?? fetch;
    const timeoutMs = Math.max(500, Math.trunc(options.timeoutMs ?? 5000));

    const targetKind: TargetSmokeGateReport["targetKind"] = liteUrl || (apiUrl && isLoopbackUrl(apiUrl))
        ? "local-lite"
        : (apiUrl || databaseUrl)
            ? "remote-http"
            : "static-only";

    const checks: SmokeCheckItem[] = [];

    // 1. Hosted compatibility preflight
    const preflight = await runHostedCompatPreflight({
        projectDir: root,
        ...(liteUrl ? { liteUrl } : {}),
        fetchFn,
    });
    checks.push({
        name: "hosted_compat_preflight",
        ok: preflight.ok,
        detail: preflight.ok
            ? `Preflight clean (${preflight.discovered.migrations.length} migration(s), ${preflight.warnings.length} warning(s))`
            : `${preflight.blockers.length} blocking preflight issue(s): ${preflight.blockers.map((b) => b.code).join(", ")}`,
    });

    // 2. Compiled frontend dist leak scan, placeholder scan, chunk budget, and Agent discovery parity
    const resolvedDist = resolveSmokeDistDirectory(root, options.distDir);
    const distExists = existsSync(resolvedDist.absDir);
    const distScan = await scanDistArtifacts(root, resolvedDist.absDir);
    const leakedDistFiles = distScan.leakedFiles;
    checks.push({
        name: "web_dist_secret_scan",
        ok: leakedDistFiles.length === 0,
        detail: !distExists
            ? `${resolvedDist.relLabel} not present (skipped bundle scan)`
            : leakedDistFiles.length === 0
                ? `${resolvedDist.relLabel} bundle clean (0 service_role leaks)`
                : `service_role leak found in built frontend asset(s): ${leakedDistFiles.join(", ")}`,
    });

    if (options.rejectDistPlaceholders) {
        checks.push({
            name: "web_dist_placeholder_scan",
            ok: distExists && distScan.placeholderFiles.length === 0,
            detail: !distExists
                ? `${resolvedDist.relLabel} not present for placeholder scan`
                : distScan.placeholderFiles.length === 0
                    ? `${resolvedDist.relLabel} contains 0 baked CI placeholder values`
                    : `CI placeholder token found in built asset(s): ${distScan.placeholderFiles.join(", ")}`,
        });
    }

    if (options.maxJsChunkBytes !== undefined) {
        const maxBytes = Math.max(1024, Math.trunc(options.maxJsChunkBytes));
        const overBudget = distScan.jsChunks.filter((c) => c.sizeBytes > maxBytes);
        checks.push({
            name: "web_dist_chunk_budget",
            ok: distExists && overBudget.length === 0,
            detail: !distExists
                ? `${resolvedDist.relLabel} not present for JS chunk budget check`
                : overBudget.length === 0
                    ? `All ${distScan.jsChunks.length} JS chunk(s) within ${(maxBytes / 1024).toFixed(0)} KiB budget`
                    : `JS chunk size budget (${(maxBytes / 1024).toFixed(0)} KiB) exceeded by: ${overBudget.map((c) => `${c.relPath} (${(c.sizeBytes / 1024).toFixed(1)} KiB)`).join(", ")}`,
        });
    }

    if (options.verifyAgentDiscovery) {
        const pairs: ReadonlyArray<{ rel: string }> = [
            { rel: "llms.txt" },
            { rel: ".well-known/model-context.json" },
        ];
        const mismatches: string[] = [];
        for (const pair of pairs) {
            const genPath = join(root, "generated", pair.rel);
            const builtPath = join(resolvedDist.absDir, pair.rel);
            if (!existsSync(builtPath)) {
                mismatches.push(`missing ${resolvedDist.relLabel}/${pair.rel}`);
                continue;
            }
            if (existsSync(genPath)) {
                const [genBuf, builtBuf] = await Promise.all([readFile(genPath), readFile(builtPath)]);
                if (!genBuf.equals(builtBuf)) {
                    mismatches.push(`byte mismatch on ${pair.rel}`);
                }
            }
        }
        checks.push({
            name: "web_dist_agent_discovery",
            ok: distExists && mismatches.length === 0,
            detail: !distExists
                ? `${resolvedDist.relLabel} not present for Agent discovery check`
                : mismatches.length === 0
                    ? "Agent discovery assets (llms.txt & .well-known/model-context.json) verified byte-identical"
                    : `Agent discovery asset verification failed: ${mismatches.join("; ")}`,
        });
    }

    let probedUnauthRoute: string | undefined;

    // 3. Live API health + 4. Fail-closed unauthenticated GET route
    if (apiUrl) {
        const healthProbe = await fetchWithTimeout(fetchFn, `${apiUrl}/health`, timeoutMs);
        checks.push({
            name: "api_health",
            ok: healthProbe.ok,
            status: healthProbe.status,
            detail: healthProbe.ok
                ? `GET ${apiUrl}/health returned ${healthProbe.status}`
                : `GET ${apiUrl}/health failed (${healthProbe.status}${healthProbe.error ? `: ${healthProbe.error}` : ""})`,
        });

        const candidateRoute = await findFirstProtectedGetRoute(root);
        if (candidateRoute) {
            probedUnauthRoute = candidateRoute;
            const unauthUrl = `${apiUrl}${candidateRoute}`;
            const unauthProbe = await fetchWithTimeout(fetchFn, unauthUrl, timeoutMs);
            const closedOk = unauthProbe.status === 401 || unauthProbe.status === 403;
            checks.push({
                name: "unauth_route_fail_closed",
                ok: closedOk,
                status: unauthProbe.status,
                detail: closedOk
                    ? `Unauthenticated GET ${candidateRoute} failed closed with HTTP ${unauthProbe.status}`
                    : `Expected HTTP 401/403 for unauthenticated GET ${candidateRoute}, got ${unauthProbe.status}${unauthProbe.error ? ` (${unauthProbe.error})` : ""}`,
            });

            const badTokenProbe = await fetchWithTimeout(fetchFn, unauthUrl, timeoutMs, {
                method: "GET",
                headers: { authorization: "Bearer malformed.invalid.token" },
            });
            const badTokenOk = badTokenProbe.status === 401 || badTokenProbe.status === 403;
            checks.push({
                name: "invalid_token_rejected",
                ok: badTokenOk,
                status: badTokenProbe.status,
                detail: badTokenOk
                    ? `Malformed Bearer token rejected on GET ${candidateRoute} with HTTP ${badTokenProbe.status}`
                    : `Expected HTTP 401/403 for malformed Bearer token on GET ${candidateRoute}, got ${badTokenProbe.status}${badTokenProbe.error ? ` (${badTokenProbe.error})` : ""}`,
            });
        }
    }

    // 4b. GoTrue / Auth health probe & optional OIDC PKCE S256 loopback login round-trip
    if (authUrl) {
        const authProbe = await fetchWithTimeout(fetchFn, `${authUrl}/auth/v1/health`, timeoutMs);
        checks.push({
            name: "auth_health",
            ok: authProbe.ok,
            status: authProbe.status,
            detail: authProbe.ok
                ? `GET ${authUrl}/auth/v1/health returned ${authProbe.status}`
                : `GET ${authUrl}/auth/v1/health failed (${authProbe.status}${authProbe.error ? `: ${authProbe.error}` : ""})`,
        });

        if (options.oidcClientId && options.oidcClientId.trim()) {
            const clientId = options.oidcClientId.trim();
            const callbackUri = "http://127.0.0.1:4173/auth/callback";
            const stateToken = randomBytes(12).toString("hex");
            const verifier = randomBytes(32).toString("base64url");
            const challenge = createHash("sha256").update(verifier).digest("base64url");
            const discProbe = await fetchWithTimeout(
                fetchFn,
                `${authUrl}/auth/v1/.well-known/openid-configuration`,
                timeoutMs,
            );
            let oidcOk = false;
            let oidcDetail = `OIDC discovery failed (${discProbe.status})`;
            if (discProbe.ok) {
                try {
                    const disc = JSON.parse(discProbe.body) as {
                        authorization_endpoint?: unknown;
                        token_endpoint?: unknown;
                        userinfo_endpoint?: unknown;
                    };
                    const authzBase = typeof disc.authorization_endpoint === "string"
                        ? disc.authorization_endpoint
                        : `${authUrl}/auth/v1/oauth/authorize`;
                    const tokenUrl = typeof disc.token_endpoint === "string"
                        ? disc.token_endpoint
                        : `${authUrl}/auth/v1/oauth/token`;
                    const userinfoUrl = typeof disc.userinfo_endpoint === "string"
                        ? disc.userinfo_endpoint
                        : `${authUrl}/auth/v1/oauth/userinfo`;

                    const authzParams = new URLSearchParams({
                        response_type: "code",
                        client_id: clientId,
                        redirect_uri: callbackUri,
                        code_challenge: challenge,
                        code_challenge_method: "S256",
                        state: stateToken,
                        ...(options.oidcLoginHint ? { login_hint: options.oidcLoginHint } : {}),
                    });
                    const authzResp = await fetchWithTimeout(
                        fetchFn,
                        `${authzBase}?${authzParams.toString()}`,
                        timeoutMs,
                        { redirect: "manual" },
                    );
                    const location = authzResp.headers?.get("location") ?? "";
                    const parsedLoc = location ? new URL(location) : null;
                    const code = parsedLoc?.searchParams.get("code") ?? "";
                    const returnedState = parsedLoc?.searchParams.get("state") ?? "";
                    if ((authzResp.status === 302 || authzResp.status === 303) && code && returnedState === stateToken) {
                        const tokenForm = new URLSearchParams({
                            grant_type: "authorization_code",
                            code,
                            client_id: clientId,
                            redirect_uri: callbackUri,
                            code_verifier: verifier,
                        });
                        const tokenResp = await fetchWithTimeout(fetchFn, tokenUrl, timeoutMs, {
                            method: "POST",
                            headers: { "content-type": "application/x-www-form-urlencoded" },
                            body: tokenForm.toString(),
                        });
                        if (tokenResp.ok) {
                            const tokenJson = JSON.parse(tokenResp.body) as {
                                access_token?: unknown;
                                id_token?: unknown;
                            };
                            const accessToken = typeof tokenJson.access_token === "string" ? tokenJson.access_token : "";
                            const idToken = typeof tokenJson.id_token === "string" ? tokenJson.id_token : "";
                            if (accessToken && idToken) {
                                const uiResp = await fetchWithTimeout(fetchFn, userinfoUrl, timeoutMs, {
                                    headers: { authorization: `Bearer ${accessToken}` },
                                });
                                oidcOk = uiResp.ok;
                                oidcDetail = uiResp.ok
                                    ? `OIDC PKCE S256 login round-trip verified for client "${clientId}" (token + id_token + userinfo 200)`
                                    : `OIDC userinfo returned HTTP ${uiResp.status}`;
                            } else {
                                oidcDetail = "OIDC token response missing access_token or id_token";
                            }
                        } else {
                            oidcDetail = `OIDC token exchange failed with HTTP ${tokenResp.status}`;
                        }
                    } else {
                        oidcDetail = `OIDC authorize expected 302 redirect with matching state & code, got HTTP ${authzResp.status}`;
                    }
                } catch (err) {
                    oidcDetail = `OIDC PKCE probe error: ${err instanceof Error ? err.message : String(err)}`;
                }
            }
            checks.push({
                name: "oidc_pkce_loopback_login",
                ok: oidcOk,
                detail: oidcDetail,
            });
        }
    }

    // 4c. Edge Functions CORS preflight probe when functions exist
    if (functionsUrl) {
        const fnSlugs = await listFunctionDirectorySlugs(root);
        if (fnSlugs.length > 0) {
            const firstSlug = fnSlugs[0]!;
            const corsProbe = await fetchWithTimeout(fetchFn, `${functionsUrl}/functions/v1/${firstSlug}`, timeoutMs, {
                method: "OPTIONS",
                headers: {
                    origin: "http://127.0.0.1:5173",
                    "access-control-request-method": "POST",
                },
            });
            const allowOrigin = corsProbe.headers?.get("access-control-allow-origin") ?? "";
            const corsOk = corsProbe.ok && allowOrigin.length > 0;
            checks.push({
                name: "functions_cors_preflight",
                ok: corsOk,
                status: corsProbe.status,
                detail: corsOk
                    ? `OPTIONS /functions/v1/${firstSlug} returned ${corsProbe.status} with Access-Control-Allow-Origin=${allowOrigin}`
                    : `OPTIONS /functions/v1/${firstSlug} failed CORS preflight (${corsProbe.status}, allowOrigin=${JSON.stringify(allowOrigin)})`,
            });
        }
    }

    // 5. SupaCloud Lite health & RLS coverage
    if (liteUrl) {
        const liteHealth = await fetchWithTimeout(fetchFn, `${liteUrl}/health`, timeoutMs);
        checks.push({
            name: "lite_health",
            ok: liteHealth.ok,
            status: liteHealth.status,
            detail: liteHealth.ok
                ? `GET ${liteUrl}/health returned ${liteHealth.status}`
                : `GET ${liteUrl}/health failed (${liteHealth.status}${liteHealth.error ? `: ${liteHealth.error}` : ""})`,
        });

        const schemaProbe = await fetchWithTimeout(fetchFn, `${liteUrl}/_supacloud/debug/schema`, timeoutMs);
        let schemaOk = false;
        let schemaDetail = `GET ${liteUrl}/_supacloud/debug/schema failed (${schemaProbe.status})`;
        if (schemaProbe.ok) {
            try {
                const parsed = JSON.parse(schemaProbe.body) as { missingRlsTables?: readonly string[] };
                const missing = Array.isArray(parsed.missingRlsTables) ? parsed.missingRlsTables : [];
                schemaOk = missing.length === 0;
                schemaDetail = schemaOk
                    ? "Lite schema RLS check passed (0 missingRlsTables)"
                    : `Lite schema missing RLS on: ${missing.join(", ")}`;
            } catch (err) {
                schemaDetail = `Failed parsing Lite schema JSON: ${err instanceof Error ? err.message : String(err)}`;
            }
        }
        checks.push({
            name: "lite_schema_rls",
            ok: schemaOk,
            status: schemaProbe.status,
            detail: schemaDetail,
        });
    }

    // 6. Optional direct PostgreSQL connectivity & RLS check via runtime Bun.SQL
    if (databaseUrl) {
        const redactedUrl = redactDatabaseUrl(databaseUrl);
        const sqlCtor = Reflect.get(Bun, "SQL") as RuntimeSqlConstructor | undefined;
        if (typeof sqlCtor !== "function") {
            checks.push({
                name: "database_connectivity",
                ok: false,
                detail: `Bun.SQL runtime not available for ${redactedUrl}`,
            });
        } else {
            let dbConn: RuntimeSqlInstance | undefined;
            try {
                dbConn = new sqlCtor(databaseUrl);
                const pingRows = await dbConn.unsafe("SELECT current_database() AS db_name");
                const dbName = String(pingRows[0]?.db_name ?? "unknown");
                checks.push({
                    name: "database_connectivity",
                    ok: true,
                    detail: `Connected to PostgreSQL database ${dbName} (${redactedUrl})`,
                });

                const rlsRows = await dbConn.unsafe(
                    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND rowsecurity = false AND tablename <> 'schema_migrations' AND tablename NOT LIKE '_supacloud_%' AND tablename NOT LIKE 'supacloud_%' ORDER BY tablename`,
                );
                const unprotected = rlsRows
                    .map((row) => row.tablename)
                    .filter((name): name is string => typeof name === "string" && name.length > 0);
                checks.push({
                    name: "database_rls_coverage",
                    ok: unprotected.length === 0,
                    detail: unprotected.length === 0
                        ? "All public application tables have RLS enabled"
                        : `Public tables missing RLS: ${unprotected.join(", ")}`,
                });
            } catch (err) {
                checks.push({
                    name: "database_connectivity",
                    ok: false,
                    detail: `PostgreSQL smoke failed (${redactedUrl}): ${err instanceof Error ? err.message : String(err)}`,
                });
            } finally {
                if (typeof dbConn?.close === "function") {
                    await dbConn.close().catch(() => {});
                }
            }
        }
    }

    // 7. Optional built-frontend loopback static server + headless Playwright smoke
    if (options.browserSmoke) {
        if (!distExists || !existsSync(join(resolvedDist.absDir, "index.html"))) {
            checks.push({
                name: "built_web_browser_smoke",
                ok: false,
                detail: `Built frontend index.html not found in ${resolvedDist.relLabel}; build the frontend before running --browser-smoke`,
            });
        } else {
            const effectiveRuntimeConfig: Record<string, string> = {
                ...(liteUrl ? { VITE_SUPABASE_URL: liteUrl } : {}),
                ...(options.oidcClientId ? { VITE_SUPAUTH_CLIENT_ID: options.oidcClientId } : {}),
                ...(options.runtimeConfig ?? {}),
            };
            const browserRes = await runBuiltWebLoopbackSmoke({
                root,
                distAbsDir: resolvedDist.absDir,
                runtimeConfig: effectiveRuntimeConfig,
                ...(authUrl ? { authUpstream: authUrl } : {}),
                ...(apiUrl || liteUrl ? { apiUpstream: apiUrl ?? liteUrl! } : {}),
                smokePath: options.smokePath ?? "/",
                ...(options.smokeSelector ? { smokeSelector: options.smokeSelector } : {}),
                timeoutMs,
                fetchFn,
                runner: options.browserSmokeRunner ?? ((inp) => runDefaultPlaywrightSmoke(root, inp)),
            });
            checks.push({
                name: "built_web_browser_smoke",
                ok: browserRes.ok,
                detail: browserRes.ok
                    ? `Built frontend rendered cleanly in headless browser (title=${JSON.stringify(browserRes.title)}, 0 console/page errors)`
                    : `Built frontend browser smoke failed: ${browserRes.reason ?? "errors detected"}`,
            });
        }
    }

    return {
        version: 1,
        ok: checks.every((c) => c.ok),
        targetKind,
        checks,
        leakedDistFiles,
        ...(probedUnauthRoute ? { probedUnauthRoute } : {}),
    };
}
