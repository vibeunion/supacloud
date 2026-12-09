import { existsSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { runHostedCompatPreflight } from "./hosted-compat-preflight";

export interface TargetSmokeGateOptions {
    readonly root: string;
    readonly apiUrl?: string;
    readonly liteUrl?: string;
    readonly authUrl?: string;
    readonly functionsUrl?: string;
    readonly databaseUrl?: string;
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

async function scanDistForSecretLeaks(root: string): Promise<string[]> {
    const distDir = resolve(root, "web/dist");
    if (!existsSync(distDir)) return [];
    const leaked: string[] = [];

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
            if (!info.isFile() || !DIST_SCAN_EXTENSIONS.has(extname(entry).toLowerCase())) continue;
            const text = await readFile(full, "utf8").catch(() => "");
            if (hasBundleServiceRoleLeak(text)) {
                leaked.push(relative(root, full).replaceAll("\\", "/"));
            }
        }
    }

    await walk(distDir);
    return leaked;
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
    init?: { readonly method?: string; readonly headers?: Record<string, string> },
): Promise<{ status: number; ok: boolean; body: string; headers: Headers | null; error?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetchFn(url, {
            method: init?.method ?? "GET",
            ...(init?.headers ? { headers: init.headers } : {}),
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

    // 2. Compiled frontend dist leak scan
    const leakedDistFiles = await scanDistForSecretLeaks(root);
    const distExists = existsSync(resolve(root, "web/dist"));
    checks.push({
        name: "web_dist_secret_scan",
        ok: leakedDistFiles.length === 0,
        detail: !distExists
            ? "web/dist not present (skipped bundle scan)"
            : leakedDistFiles.length === 0
                ? "web/dist bundle clean (0 service_role leaks)"
                : `service_role leak found in built frontend asset(s): ${leakedDistFiles.join(", ")}`,
    });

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

    // 4b. GoTrue / Auth health probe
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

    return {
        version: 1,
        ok: checks.every((c) => c.ok),
        targetKind,
        checks,
        leakedDistFiles,
        ...(probedUnauthRoute ? { probedUnauthRoute } : {}),
    };
}
