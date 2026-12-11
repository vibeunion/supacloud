import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findProjectConfigFile, parseJsonc } from "../jsonc";
import { validScheduledFunctionCron } from "./schedule-cron";
import type { HttpTransport } from "../transports/http";

export type PreflightSeverity = "blocker" | "warning";

export interface PreflightFinding {
    severity: PreflightSeverity;
    code: string;
    message: string;
    file?: string;
    hint?: string;
}

export interface HostedCompatPreflightReport {
    ok: boolean;
    projectDir: string;
    blockers: PreflightFinding[];
    warnings: PreflightFinding[];
    discovered: {
        migrations: string[];
        functions: string[];
        functionEntries: HostedCompatBackendFunction[];
        functionsManaged: boolean;
        schedules: HostedCompatBackendSchedule[];
        schedulesManaged: boolean;
        backendRoots: {
            migrations: string;
            functions: string;
        };
        hasFrontend: boolean;
        frontendRoot: string | null;
        requiredSecrets: string[];
    };
}

const HOSTED_SUPPORTED_EXTENSIONS = new Set([
    "pgcrypto",
    "uuid-ossp",
    "pg_trgm",
    "vector",
    "pgvector",
    "postgis",
    "pg_stat_statements",
    "citext",
    "hstore",
    "pg_cron",
    "pg_net",
    "pgmq",
    "pg_graphql",
    "pg_textsearch",
    "btree_gin",
    "btree_gist",
    "unaccent",
    "ltree",
    "cube",
    "earthdistance",
    "intarray",
    "fuzzystrmatch",
    "pg_repack",
    "supabase_vault",
    "plpgsql",
    "pgjwt",
    "pgsodium",
]);

const BUILTIN_FUNCTION_ENV_VARS = new Set([
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_PUBLISHABLE_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_DB_URL",
    "DATABASE_URL",
    "NODE_ENV",
    "PORT",
    "HOME",
    "PATH",
    "TZ",
]);

function stripIdentifierQuotes(raw: string): string {
    return raw.trim().replace(/^"|"$/g, "");
}

function normalizeTableRef(raw: string): string {
    const parts = raw.split(".").map(stripIdentifierQuotes).filter(Boolean);
    if (parts.length === 1) return `public.${parts[0]!.toLowerCase()}`;
    return `${parts[0]!.toLowerCase()}.${parts[1]!.toLowerCase()}`;
}

async function safeReadText(path: string): Promise<string | null> {
    try {
        return await readFile(path, "utf8");
    } catch {
        return null;
    }
}

const DEFAULT_BACKEND_ROOTS = {
    migrations: "supabase/migrations",
    functions: "supabase/functions",
} as const;
const SAFE_FUNCTION_SLUG = /^[A-Za-z0-9_-]{1,128}$/;

interface HostedCompatBackendRoots {
    migrations: string;
    functions: string;
}

export interface HostedCompatBackendFunction {
    slug: string;
    entrypoint: string;
    verifyJwt?: boolean;
    backgroundRoutes?: string[];
}

export interface HostedCompatBackendSchedule {
    name: string;
    slug: string;
    cron: string;
    method: "GET" | "POST";
    /** Schedule contract fields; omitted means "leave the server default alone". */
    overlapPolicy?: "skip" | "buffer_one" | "allow";
    maxAttempts?: number;
    timeoutSeconds?: number;
}

function normalizeBackendRoot(projectDir: string, value: unknown, field: string): string {
    if (typeof value !== "string" || !value.trim()) {
        throw new Error(`${field} must be a non-empty relative path`);
    }
    const normalized = value.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
        throw new Error(`${field} must be relative to the project directory`);
    }
    if (normalized.split("/").some((part) => part === "..")) {
        throw new Error(`${field} must not escape the project directory`);
    }
    const absolute = resolve(projectDir, normalized);
    const relativePath = relative(projectDir, absolute);
    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
        throw new Error(`${field} must stay inside the project directory`);
    }
    return normalized === "" ? "." : normalized;
}

type BackendPathStatus = "ok" | "missing" | "unsafe";

async function inspectBackendPath(
    projectDir: string,
    path: string,
    expected: "file" | "directory",
): Promise<BackendPathStatus> {
    const segments = path === "." ? [] : path.split("/").filter((part) => part !== "" && part !== ".");
    if (segments.length === 0 && expected === "file") return "missing";
    let current = projectDir;
    for (const [index, segment] of segments.entries()) {
        current = join(current, segment);
        const info = await lstat(current).catch(() => null);
        if (!info) return "missing";
        if (info.isSymbolicLink()) return "unsafe";
        if (index < segments.length - 1 && !info.isDirectory()) return "missing";
    }
    if (segments.length > 0) {
        const finalInfo = await lstat(current).catch(() => null);
        if (!finalInfo || finalInfo.isSymbolicLink()) return "missing";
        if (expected === "file" ? !finalInfo.isFile() : !finalInfo.isDirectory()) return "missing";
    }
    let projectRealPath: string;
    let pathRealPath: string;
    try {
        [projectRealPath, pathRealPath] = await Promise.all([
            realpath(projectDir),
            realpath(current),
        ]);
    } catch {
        return "missing";
    }
    const relativeRealPath = relative(projectRealPath, pathRealPath);
    if (relativeRealPath === ".." || relativeRealPath.startsWith(`..${sep}`) || isAbsolute(relativeRealPath)) {
        return "unsafe";
    }
    return "ok";
}

function parseBackendFunctions(projectDir: string, value: unknown): HostedCompatBackendFunction[] {
    if (!Array.isArray(value) || value.length > 128) {
        throw new Error("backend.functions must contain 0-128 entries");
    }
    const slugs = new Set<string>();
    return value.map((candidate, index) => {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
            throw new Error(`backend.functions[${index}] must be an object`);
        }
        const entry = candidate as Record<string, unknown>;
        if (typeof entry["slug"] !== "string" || !SAFE_FUNCTION_SLUG.test(entry["slug"])) {
            throw new Error(`backend.functions[${index}].slug is invalid`);
        }
        const slug = entry["slug"];
        if (slugs.has(slug)) throw new Error(`backend.functions contains a duplicate slug: ${slug}`);
        slugs.add(slug);
        const entrypoint = normalizeBackendRoot(projectDir, entry["entrypoint"], `backend.functions[${index}].entrypoint`);
        if (entry["verifyJwt"] !== undefined && typeof entry["verifyJwt"] !== "boolean") {
            throw new Error(`backend.functions[${index}].verifyJwt must be boolean`);
        }
        const backgroundRoutes = parseBackgroundRoutes(entry["backgroundRoutes"], index);
        return {
            slug,
            entrypoint,
            ...(entry["verifyJwt"] === undefined ? {} : { verifyJwt: entry["verifyJwt"] as boolean }),
            ...(backgroundRoutes === undefined ? {} : { backgroundRoutes }),
        };
    });
}

function parseBackgroundRoutes(value: unknown, index: number): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 128) {
        throw new Error(`backend.functions[${index}].backgroundRoutes must be an array of 0-128 paths`);
    }
    return value.map((candidate) => {
        if (typeof candidate !== "string" || !candidate.startsWith("/")) {
            throw new Error(`backend.functions[${index}].backgroundRoutes entries must start with '/'`);
        }
        return candidate;
    });
}

const OVERLAP_POLICIES = ["skip", "buffer_one", "allow"] as const;

function optionalSchedulePolicy(entry: Record<string, unknown>, index: number): {
    overlapPolicy?: "skip" | "buffer_one" | "allow";
    maxAttempts?: number;
    timeoutSeconds?: number;
} {
    const overlap = entry["overlapPolicy"];
    if (overlap !== undefined && !OVERLAP_POLICIES.includes(overlap as "skip")) {
        throw new Error(`backend.schedules[${index}].overlapPolicy must be one of ${OVERLAP_POLICIES.join(", ")}`);
    }
    const attempts = entry["maxAttempts"];
    if (attempts !== undefined
        && (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 1 || attempts > 10)) {
        throw new Error(`backend.schedules[${index}].maxAttempts must be an integer from 1 to 10`);
    }
    const timeoutSeconds = entry["timeoutSeconds"];
    if (timeoutSeconds !== undefined
        && (typeof timeoutSeconds !== "number" || !Number.isInteger(timeoutSeconds)
            || timeoutSeconds < 1 || timeoutSeconds > 300)) {
        throw new Error(`backend.schedules[${index}].timeoutSeconds must be an integer from 1 to 300`);
    }
    return {
        ...(overlap === undefined ? {} : { overlapPolicy: overlap as "skip" | "buffer_one" | "allow" }),
        ...(attempts === undefined ? {} : { maxAttempts: attempts as number }),
        ...(timeoutSeconds === undefined ? {} : { timeoutSeconds: timeoutSeconds as number }),
    };
}

function parseBackendSchedules(value: unknown, functionSlugs: ReadonlySet<string>): HostedCompatBackendSchedule[] {
    if (!Array.isArray(value) || value.length > 128) {
        throw new Error("backend.schedules must be an array");
    }
    const slugs = new Set<string>();
    const names = new Set<string>();
    return value.map((candidate, index) => {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
            throw new Error(`backend.schedules[${index}] must be an object`);
        }
        const entry = candidate as Record<string, unknown>;
        const name = typeof entry["name"] === "string" ? entry["name"].trim() : "";
        const slug = typeof entry["slug"] === "string" ? entry["slug"].trim() : "";
        const cron = typeof entry["cron"] === "string" ? entry["cron"].trim() : "";
        const method = entry["method"];
        if (!name || !SAFE_FUNCTION_SLUG.test(slug) || !functionSlugs.has(slug)) {
            throw new Error(`backend.schedules[${index}] has an invalid name or function slug`);
        }
        if (slugs.has(slug)) throw new Error(`backend.schedules contains a duplicate slug: ${slug}`);
        slugs.add(slug);
        if (names.has(name)) throw new Error(`backend.schedules contains a duplicate name: ${name}`);
        names.add(name);
        if (!validScheduledFunctionCron(cron)) throw new Error(`backend.schedules[${index}].cron must be a valid five-field cron expression`);
        if (method !== "GET" && method !== "POST") throw new Error(`backend.schedules[${index}].method must be GET or POST`);
        return { name, slug, cron, method, ...optionalSchedulePolicy(entry, index) };
    });
}

async function resolveBackendConfig(projectDir: string): Promise<{
    roots: HostedCompatBackendRoots;
    functionEntries: HostedCompatBackendFunction[] | null;
    schedules: HostedCompatBackendSchedule[];
    schedulesManaged: boolean;
    requireRls: boolean;
    findings: PreflightFinding[];
}> {
    const findings: PreflightFinding[] = [];
    const roots: HostedCompatBackendRoots = { ...DEFAULT_BACKEND_ROOTS };
    const configuredRoots: Array<{ label: "migrations" | "functions"; root: string }> = [];
    let functionEntries: HostedCompatBackendFunction[] | null = null;
    let schedules: HostedCompatBackendSchedule[] = [];
    let schedulesManaged = false;
    let requireRls = true;
    const configFile = findProjectConfigFile(projectDir);
    if (configFile) {
        const raw = await safeReadText(configFile);
        if (raw) {
            try {
                const parsed = parseJsonc(raw) as Record<string, unknown> | null;
                const backend = parsed && typeof parsed === "object" ? parsed["backend"] : null;
                if (backend !== undefined && (backend === null || typeof backend !== "object" || Array.isArray(backend))) {
                    throw new Error("backend must be an object");
                }
                if (backend && typeof backend === "object") {
                    const backendRecord = backend as Record<string, unknown>;
                    if (backendRecord["migrationsRoot"] !== undefined) {
                        roots.migrations = normalizeBackendRoot(projectDir, backendRecord["migrationsRoot"], "backend.migrationsRoot");
                        configuredRoots.push({ label: "migrations", root: roots.migrations });
                    }
                    if (backendRecord["functionsRoot"] !== undefined) {
                        roots.functions = normalizeBackendRoot(projectDir, backendRecord["functionsRoot"], "backend.functionsRoot");
                        configuredRoots.push({ label: "functions", root: roots.functions });
                    }
                    if (backendRecord["functions"] !== undefined) {
                        functionEntries = parseBackendFunctions(projectDir, backendRecord["functions"]);
                    }
                    const preflight = backendRecord["preflight"];
                    if (preflight !== undefined) {
                        if (preflight === null || typeof preflight !== "object" || Array.isArray(preflight)) {
                            throw new Error("backend.preflight must be an object");
                        }
                        const requireRlsValue = (preflight as Record<string, unknown>)["requireRls"];
                        if (requireRlsValue !== undefined && typeof requireRlsValue !== "boolean") {
                            throw new Error("backend.preflight.requireRls must be boolean");
                        }
                        if (requireRlsValue === false) requireRls = false;
                    }
                    if (backendRecord["schedules"] !== undefined) {
                        schedulesManaged = true;
                        if (!functionEntries) {
                            throw new Error("backend.schedules requires backend.functions to declare the managed function set");
                        }
                        schedules = parseBackendSchedules(
                            backendRecord["schedules"],
                            new Set(functionEntries.map((entry) => entry.slug)),
                        );
                    }
                }
            } catch (error) {
                findings.push({
                    severity: "blocker",
                    code: "backend_config_invalid",
                    file: relative(projectDir, configFile).replaceAll("\\", "/"),
                    message: error instanceof Error ? error.message : "backend configuration is invalid",
                    hint: "Use relative backend roots and declare functions/schedules explicitly when overriding discovery.",
                });
            }
        }
    }
    for (const { label, root } of configuredRoots) {
        if (label === "functions" && functionEntries !== null) continue;
        const status = await inspectBackendPath(projectDir, root, "directory");
        if (status === "ok") continue;
        findings.push({
            severity: "blocker",
            code: status === "missing" ? "backend_root_missing" : "backend_root_invalid",
            file: root,
            message: status === "missing"
                ? `Configured backend ${label} root does not exist as a real directory: ${root}`
                : `Configured backend ${label} root must not contain symlinks or resolve outside the project: ${root}`,
            hint: status === "missing"
                ? "Create the directory or fix backend.migrationsRoot/backend.functionsRoot in supacloud.json."
                : "Use a real directory inside the project without symlinked path components.",
        });
    }
    return { roots, functionEntries, schedules, schedulesManaged, requireRls, findings };
}

async function listMigrationFiles(projectDir: string, migrationsRoot: string): Promise<Array<{ name: string; relPath: string; sql: string }>> {
    const migrationsDir = join(projectDir, migrationsRoot);
    let entries: string[] = [];
    try {
        entries = await readdir(migrationsDir);
    } catch {
        return [];
    }
    const out: Array<{ name: string; relPath: string; sql: string }> = [];
    for (const entry of entries.sort()) {
        const full = join(migrationsDir, entry);
        const info = await lstat(full).catch(() => null);
        if (!info || info.isSymbolicLink()) continue;
        if (info.isFile() && entry.endsWith(".sql")) {
            const sql = await safeReadText(full);
            if (sql !== null) out.push({ name: entry, relPath: `${migrationsRoot}/${entry}`, sql });
        } else if (info.isDirectory() && /^\d/.test(entry)) {
            const nested = join(full, "migration.sql");
            const sql = await safeReadText(nested);
            if (sql !== null) out.push({ name: entry, relPath: `${migrationsRoot}/${entry}/migration.sql`, sql });
        }
    }
    return out;
}

function stripSqlComments(sql: string): string {
    return sql
        .replace(/--[^\r\n]*/g, " ")
        .replace(/\/\*[\s\S]*?\*\//g, " ");
}

async function listFunctionSlugs(projectDir: string, functionsRoot: string): Promise<Array<{ slug: string; files: string[] }>> {
    const functionsDir = join(projectDir, functionsRoot);
    let entries: string[] = [];
    try {
        entries = await readdir(functionsDir);
    } catch {
        return [];
    }
    const out: Array<{ slug: string; files: string[] }> = [];
    for (const entry of entries.sort()) {
        if (entry.startsWith("_") || entry.startsWith(".")) continue;
        const dir = join(functionsDir, entry);
        const info = await lstat(dir).catch(() => null);
        if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
        const files = await collectSourceFiles(dir, 3);
        if (files.length > 0) {
            out.push({ slug: entry, files });
        }
    }
    return out;
}

async function collectSourceFiles(rootDir: string, maxDepth: number, depth = 0): Promise<string[]> {
    if (depth > maxDepth) return [];
    let entries: string[] = [];
    try {
        entries = await readdir(rootDir);
    } catch {
        return [];
    }
    const results: string[] = [];
    for (const entry of entries.sort()) {
        if (["node_modules", ".git", "dist", ".next", ".svelte-kit", "build", ".supacloud-lite"].includes(entry)) {
            continue;
        }
        const full = join(rootDir, entry);
        const info = await lstat(full).catch(() => null);
        if (!info || info.isSymbolicLink()) continue;
        if (info.isDirectory()) {
            results.push(...(await collectSourceFiles(full, maxDepth, depth + 1)));
        } else if (info.isFile()) {
            results.push(full);
        }
    }
    return results;
}

function extractJwtServiceRoleLeak(content: string): boolean {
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

function hasFrontendServiceRoleReference(content: string, relPath: string): boolean {
    if (extractJwtServiceRoleLeak(content)) return true;
    if (/(?:VITE|NEXT_PUBLIC|NUXT_PUBLIC|ASTRO_PUBLIC|PUBLIC)_SUPABASE_SERVICE_ROLE_KEY\b/.test(content)) {
        return true;
    }
    if (/(?:import\.meta\.env|process\.env)\s*(?:\.|\[\s*["'])SUPABASE_SERVICE_ROLE_KEY\b/.test(content)) {
        return true;
    }
    const name = basename(relPath);
    if ((name.startsWith(".env") && !name.includes("example")) || name === "supacloud.json" || name === "supacloud.jsonc") {
        if (/\bSUPABASE_SERVICE_ROLE_KEY\b/.test(content)) return true;
    }
    return false;
}

function extractEnvSecretRefs(content: string): string[] {
    const names = new Set<string>();
    const patterns = [
        /Deno\.env\.get\(\s*["']([A-Z0-9_]+)["']\s*\)/g,
        /process\.env\.([A-Z0-9_]+)/g,
        /process\.env\[\s*["']([A-Z0-9_]+)["']\s*\]/g,
    ];
    for (const re of patterns) {
        for (const match of content.matchAll(re)) {
            const name = match[1];
            if (!name) continue;
            if (BUILTIN_FUNCTION_ENV_VARS.has(name) || name.startsWith("SUPACLOUD_")) continue;
            names.add(name);
        }
    }
    return [...names].sort();
}

async function detectFrontend(projectDir: string): Promise<{ hasFrontend: boolean; frontendRoot: string | null }> {
    const configFile = findProjectConfigFile(projectDir);
    if (configFile) {
        const raw = await safeReadText(configFile);
        if (raw) {
            try {
                const parsed = parseJsonc(raw) as Record<string, unknown> | null;
                if (parsed && typeof parsed === "object") {
                    const frontend = parsed["frontend"];
                    if (frontend && typeof frontend === "object") {
                        const frontendRecord = frontend as Record<string, unknown>;
                        const root = typeof frontendRecord["root"] === "string" ? frontendRecord["root"] : ".";
                        return { hasFrontend: true, frontendRoot: root };
                    }
                    const targets = parsed["targets"];
                    if (targets && typeof targets === "object") {
                        for (const target of Object.values(targets as Record<string, unknown>)) {
                            if (!target || typeof target !== "object") continue;
                            const targetRecord = target as Record<string, unknown>;
                            if (targetRecord["type"] !== "frontend") continue;
                            const root = typeof targetRecord["root"] === "string" ? targetRecord["root"] : ".";
                            return { hasFrontend: true, frontendRoot: root };
                        }
                    }
                }
            } catch {
                // handled elsewhere
            }
        }
    }

    for (const pkgCandidate of [join(projectDir, "package.json"), join(projectDir, "web", "package.json")]) {
        const pkgRaw = await safeReadText(pkgCandidate);
        if (!pkgRaw) continue;
        try {
            const pkg = JSON.parse(pkgRaw) as {
                dependencies?: Record<string, string>;
                devDependencies?: Record<string, string>;
            };
            const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
            const frontendIndicators = ["vite", "react", "next", "svelte", "@sveltejs/kit", "nuxt", "astro", "vue"];
            if (frontendIndicators.some((dep) => dep in allDeps)) {
                return {
                    hasFrontend: true,
                    frontendRoot: pkgCandidate.includes(`${join("web", "package.json")}`) ? "web" : ".",
                };
            }
        } catch {
            // ignore invalid package.json
        }
    }
    return { hasFrontend: false, frontendRoot: null };
}

export async function runHostedCompatPreflight(options: {
    projectDir: string;
    liteUrl?: string;
    http?: Pick<HttpTransport, "get">;
    projectRef?: string;
    fetchFn?: typeof fetch;
}): Promise<HostedCompatPreflightReport> {
    const projectDir = resolve(options.projectDir);
    const findings: PreflightFinding[] = [];
    const fetchImpl = options.fetchFn ?? fetch;

    const backend = await resolveBackendConfig(projectDir);
    findings.push(...backend.findings);

    // 1. Migrations: RLS coverage + extension compatibility
    const migrations = await listMigrationFiles(projectDir, backend.roots.migrations);
    const createdTables = new Map<string, string>();
    const rlsEnabledTables = new Set<string>();
    const droppedTables = new Set<string>();

    for (const mig of migrations) {
        const cleaned = stripSqlComments(mig.sql);
        for (const match of cleaned.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))?)/gi)) {
            const table = normalizeTableRef(match[1]!);
            if (table.startsWith("public.") && !createdTables.has(table)) {
                createdTables.set(table, mig.relPath);
            }
        }
        for (const match of cleaned.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z0-9_]*))?)/gi)) {
            droppedTables.add(normalizeTableRef(match[1]!));
        }
        for (const match of cleaned.matchAll(/ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))?)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/gi)) {
            rlsEnabledTables.add(normalizeTableRef(match[1]!));
        }
        for (const match of cleaned.matchAll(/CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_-]*))/gi)) {
            const ext = (match[1] ?? match[2] ?? "").toLowerCase();
            if (ext && !HOSTED_SUPPORTED_EXTENSIONS.has(ext)) {
                findings.push({
                    severity: "warning",
                    code: "extension_compat_warning",
                    file: mig.relPath,
                    message: `Extension "${ext}" is not in the standard hosted PostgreSQL allowlist.`,
                    hint: "Verify extension availability on the target hosted cluster before shipping.",
                });
            }
        }
    }

    for (const [table, file] of createdTables.entries()) {
        if (!backend.requireRls || droppedTables.has(table)) continue;
        if (!rlsEnabledTables.has(table)) {
            findings.push({
                severity: "blocker",
                code: "migration_rls_missing",
                file,
                message: `Table "${table}" is created in migrations without ENABLE ROW LEVEL SECURITY.`,
                hint: `Add: ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; and explicit policies in a forward migration.`,
            });
        }
    }

    // 2. supabase/config.toml checks
    const configToml = await safeReadText(join(projectDir, "supabase", "config.toml"));
    if (configToml !== null) {
        if (/site_url\s*=\s*["']https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(configToml)) {
            findings.push({
                severity: "warning",
                code: "loopback_site_url",
                file: "supabase/config.toml",
                message: "supabase/config.toml site_url points to localhost/127.0.0.1.",
                hint: "Hosted preview/ship will inject the deployed site URL; update Auth redirect URLs for hosted domains.",
            });
        }
        if (/^\s*(?:experimental_|enable_lite_|local_auth_bypass)\w*\s*=/im.test(configToml)) {
            findings.push({
                severity: "warning",
                code: "experimental_auth_config",
                file: "supabase/config.toml",
                message: "supabase/config.toml contains Lite-only or experimental auth flags.",
                hint: "Review hosted GoTrue auth settings before promoting to production.",
            });
        }
    }

    // 3. Frontend & env service_role leak scan
    const frontendScanTargets: string[] = [];
    for (const dirName of ["src", "app", "pages", "public", "web"]) {
        frontendScanTargets.push(...(await collectSourceFiles(join(projectDir, dirName), 5)));
    }
    for (const topFile of [
        "index.html",
        "web/index.html",
        "supacloud.json",
        "supacloud.jsonc",
        ".env",
        ".env.local",
        ".env.production",
        "web/.env",
        "web/.env.local",
        "web/.env.production",
    ]) {
        const candidate = join(projectDir, topFile);
        const info = await lstat(candidate).catch(() => null);
        if (info?.isFile() && !info.isSymbolicLink()) {
            frontendScanTargets.push(candidate);
        }
    }

    for (const filePath of [...new Set(frontendScanTargets)]) {
        if (!/\.(?:ts|tsx|js|jsx|svelte|vue|astro|html|json|jsonc|env(?:\.[a-z]+)?)$/i.test(filePath)
            && !basename(filePath).startsWith(".env")) {
            continue;
        }
        const content = await safeReadText(filePath);
        if (!content) continue;
        const rel = relative(projectDir, filePath).replaceAll("\\", "/");
        if (hasFrontendServiceRoleReference(content, rel)) {
            findings.push({
                severity: "blocker",
                code: "service_role_exposed_to_frontend",
                file: rel,
                message: `Potential service_role credential or env reference detected in frontend/public file "${rel}".`,
                hint: "Remove service_role keys from frontend code/buildEnv; use anon/publishable keys on the client and Edge Functions for privileged operations.",
            });
        }
    }

    // 4. Edge Functions discovery & required secrets scan
    const fnList: Array<{ slug: string; files: string[] }> = [];
    const functionEntries: HostedCompatBackendFunction[] = backend.functionEntries
        ?? (await listFunctionSlugs(projectDir, backend.roots.functions)).map((discovered) => ({
            slug: discovered.slug,
            entrypoint: `${backend.roots.functions}/${discovered.slug}/index.ts`,
        }));
    if (backend.functionEntries) {
        for (const entry of backend.functionEntries) {
            const status = await inspectBackendPath(projectDir, entry.entrypoint, "file");
            if (status !== "ok") {
                findings.push({
                    severity: "blocker",
                    code: status === "missing" ? "backend_function_missing" : "backend_function_invalid",
                    file: entry.entrypoint,
                    message: status === "missing"
                        ? `Configured backend function '${entry.slug}' entrypoint is not a real file: ${entry.entrypoint}`
                        : `Configured backend function '${entry.slug}' entrypoint must not contain symlinks or resolve outside the project: ${entry.entrypoint}`,
                    hint: "Fix backend.functions[].entrypoint in supacloud.json.",
                });
                continue;
            }
            fnList.push({ slug: entry.slug, files: [join(projectDir, entry.entrypoint)] });
        }
    } else {
        fnList.push(...(await listFunctionSlugs(projectDir, backend.roots.functions)));
    }
    const secretSet = new Set<string>();
    for (const fn of fnList) {
        for (const file of fn.files) {
            const content = await safeReadText(file);
            if (!content) continue;
            for (const name of extractEnvSecretRefs(content)) {
                secretSet.add(name);
            }
        }
    }
    const requiredSecrets = [...secretSet].sort();

    if (options.http && options.projectRef && requiredSecrets.length > 0) {
        const secretsRes = await options.http
            .get(`/v1/projects/${encodeURIComponent(options.projectRef)}/secrets`)
            .catch(() => null);
        if (secretsRes?.ok && Array.isArray(secretsRes.data)) {
            const present = new Set<string>();
            for (const row of secretsRes.data) {
                if (row && typeof row === "object" && typeof (row as { name?: unknown }).name === "string") {
                    present.add((row as { name: string }).name);
                }
            }
            const missing = requiredSecrets.filter((s) => !present.has(s));
            if (missing.length > 0) {
                findings.push({
                    severity: "warning",
                    code: "missing_hosted_secrets",
                    message: `Edge functions reference secret(s) not yet set on project ${options.projectRef}: ${missing.join(", ")}.`,
                    hint: `Run: supacloud secrets upsert --ref ${options.projectRef} --from-env ${missing.join(",")}`,
                });
            }
        }
    }

    // 5. Optional live Lite schema RLS check
    if (options.liteUrl && backend.requireRls) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1_500);
        try {
            const url = `${options.liteUrl.replace(/\/+$/, "")}/_supacloud/debug/schema?schema=public`;
            const res = await fetchImpl(url, { signal: controller.signal });
            if (res.ok) {
                const summary = (await res.json()) as { missingRlsTables?: unknown };
                if (Array.isArray(summary.missingRlsTables)) {
                    for (const tableName of summary.missingRlsTables) {
                        if (typeof tableName !== "string" || tableName === "public.supacloud_pgredis_kv") continue;
                        if (findings.some((f) => f.code === "migration_rls_missing" && f.message.includes(tableName))) {
                            continue;
                        }
                        findings.push({
                            severity: "blocker",
                            code: "live_rls_disabled",
                            message: `Live Lite table "${tableName}" has RLS disabled.`,
                            hint: `Enable RLS via a forward migration: ALTER TABLE ${tableName} ENABLE ROW LEVEL SECURITY;`,
                        });
                    }
                }
            }
        } catch {
            // Lite may not be running; skip live check gracefully
        } finally {
            clearTimeout(timer);
        }
    }

    const frontendInfo = await detectFrontend(projectDir);
    const blockers = findings.filter((f) => f.severity === "blocker");
    const warnings = findings.filter((f) => f.severity === "warning");

    return {
        ok: blockers.length === 0,
        projectDir,
        blockers,
        warnings,
        discovered: {
            migrations: migrations.map((m) => m.name),
            functions: fnList.map((f) => f.slug),
            functionEntries,
            functionsManaged: backend.functionEntries !== null,
            schedules: backend.schedules,
            schedulesManaged: backend.schedulesManaged,
            backendRoots: backend.roots,
            hasFrontend: frontendInfo.hasFrontend,
            frontendRoot: frontendInfo.frontendRoot,
            requiredSecrets,
        },
    };
}
