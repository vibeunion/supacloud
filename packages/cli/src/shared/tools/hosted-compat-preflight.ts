import { lstat, readdir } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { analyzeHostedCompatMigrationSql, type HostedCompatMigrationSqlAnalysis } from "@supacloud/db";
import { classifyMigrationRollbackSafety, classifySqlRuntimeCompat } from "@supacloud/delivery";
import { parse as parseToml } from "smol-toml";
import { findProjectConfigFile, parseJsonc } from "../jsonc";
import { parseStorageByteSize } from "../storage-byte-size";
import {
    reconcileMigrationDirectoryWithRemote,
    type MigrationLedgerReconciliation,
} from "./database-tools";
import type { HttpTransport } from "../transports/http";
import {
    BUILTIN_FUNCTION_ENV_VARS,
    HOSTED_SUPPORTED_EXTENSIONS,
    type HostedCompatBackendFunction,
    type HostedCompatPreflightReport,
    type HostedCompatStorageBucket,
    OAUTH_CLIENT_ID_ENV_KEY_PATTERN,
    PLACEHOLDER_CLIENT_ID_PATTERN,
    type PreflightFinding,
    SAFE_BUCKET_ID,
    SAFE_MIME_TYPE,
    detectCiBunVersionDrift,
    inspectBackendPath,
    normalizeTableRef,
    resolveBackendConfig,
    safeReadText,
} from "./hosted-compat-config";
export { type PreflightSeverity, type PreflightFinding, type HostedCompatFunctionFramework, type HostedCompatFunctionBytecode, type HostedCompatBackendFunctionCapabilities, type HostedCompatBackendFunctionLimits, type HostedCompatBackendFunction, type HostedCompatBackendSchedule, type HostedCompatStorageBucket, type HostedCompatPreflightReport } from "./hosted-compat-config";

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

const LOOPBACK_SITE_URL_PATTERN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i;
const EXPERIMENTAL_AUTH_KEY_PATTERN = /^(?:experimental_|enable_lite_|local_auth_bypass)/i;

function isTomlTable(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}

function parseTomlDocument(tomlText: string): Record<string, unknown> {
    const parsed: unknown = typeof Bun !== "undefined" && Bun.TOML
        ? Bun.TOML.parse(tomlText)
        : parseToml(tomlText);
    if (!isTomlTable(parsed)) {
        throw new Error("TOML root must be a table");
    }
    return parsed;
}

function tableHasExperimentalAuthKeys(table: Record<string, unknown>, recurseSubtables: boolean): boolean {
    for (const [key, value] of Object.entries(table)) {
        if (EXPERIMENTAL_AUTH_KEY_PATTERN.test(key)) {
            return true;
        }
        if (recurseSubtables && isTomlTable(value) && tableHasExperimentalAuthKeys(value, true)) {
            return true;
        }
    }
    return false;
}

function parseSupabaseConfigTomlStorage(tomlText: string): {
    hasLoopbackSiteUrl: boolean;
    hasExperimentalAuthConfig: boolean;
    enabled: boolean;
    fileSizeLimit: number | null;
    buckets: HostedCompatStorageBucket[];
    errors: string[];
} {
    let enabled = true;
    let fileSizeLimit: number | null = null;
    const buckets: HostedCompatStorageBucket[] = [];
    const errors: string[] = [];

    let doc: Record<string, unknown>;
    try {
        doc = parseTomlDocument(tomlText);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        errors.push(`supabase/config.toml is invalid TOML: ${detail}`);
        return {
            hasLoopbackSiteUrl: false,
            hasExperimentalAuthConfig: false,
            enabled,
            fileSizeLimit,
            buckets,
            errors,
        };
    }

    const authTable = isTomlTable(doc["auth"]) ? doc["auth"] : null;
    const siteUrls: string[] = [];
    if (typeof doc["site_url"] === "string") siteUrls.push(doc["site_url"].trim());
    if (authTable && typeof authTable["site_url"] === "string") siteUrls.push(authTable["site_url"].trim());
    const hasLoopbackSiteUrl = siteUrls.some((url) => LOOPBACK_SITE_URL_PATTERN.test(url));

    const hasExperimentalAuthConfig =
        tableHasExperimentalAuthKeys(doc, false)
        || (authTable !== null && tableHasExperimentalAuthKeys(authTable, true));

    const storageTable = isTomlTable(doc["storage"]) ? doc["storage"] : null;
    if (storageTable) {
        if (typeof storageTable["enabled"] === "boolean") {
            enabled = storageTable["enabled"];
        }
        if ("file_size_limit" in storageTable && storageTable["file_size_limit"] !== undefined) {
            const rawLimit = storageTable["file_size_limit"];
            const parsedLimit = parseStorageByteSize(rawLimit);
            if (parsedLimit === null) {
                errors.push(`supabase/config.toml [storage].file_size_limit is invalid: ${String(rawLimit)}`);
            } else {
                fileSizeLimit = parsedLimit;
            }
        }
        const bucketsTable = isTomlTable(storageTable["buckets"]) ? storageTable["buckets"] : null;
        if (bucketsTable) {
            for (const [rawId, rawBucket] of Object.entries(bucketsTable)) {
                const bucketId = rawId.trim();
                if (!bucketId || !SAFE_BUCKET_ID.test(bucketId) || !isTomlTable(rawBucket)) {
                    continue;
                }
                const entry: HostedCompatStorageBucket = {
                    id: bucketId,
                    public: typeof rawBucket["public"] === "boolean" ? rawBucket["public"] : false,
                };
                if ("file_size_limit" in rawBucket && rawBucket["file_size_limit"] !== undefined) {
                    const rawBucketLimit = rawBucket["file_size_limit"];
                    const parsedBucketLimit = parseStorageByteSize(rawBucketLimit);
                    if (parsedBucketLimit === null) {
                        errors.push(
                            `supabase/config.toml [storage.buckets.${bucketId}].file_size_limit is invalid: ${String(rawBucketLimit)}`,
                        );
                    } else {
                        entry.fileSizeLimit = parsedBucketLimit;
                    }
                }
                if (Array.isArray(rawBucket["allowed_mime_types"])) {
                    entry.allowedMimeTypes = rawBucket["allowed_mime_types"]
                        .filter((item): item is string => typeof item === "string")
                        .map((mime) => mime.trim())
                        .filter((mime) => Boolean(mime) && SAFE_MIME_TYPE.test(mime));
                }
                buckets.push(entry);
            }
        }
    }

    return {
        hasLoopbackSiteUrl,
        hasExperimentalAuthConfig,
        enabled,
        fileSizeLimit,
        buckets,
        errors,
    };
}

function fallbackAnalyzeMigrationSql(sql: string): HostedCompatMigrationSqlAnalysis {
    const cleaned = sql
        .replace(/--[^\r\n]*/g, " ")
        .replace(/\/\*[\s\S]*?\*\//g, " ");
    const createdPublicTables: string[] = [];
    const droppedTables: string[] = [];
    const rlsEnabledTables: string[] = [];
    const rlsDisabledTables: string[] = [];
    const createdExtensions: string[] = [];

    for (const match of cleaned.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))?)/gi)) {
        const table = normalizeTableRef(match[1]!);
        if (table.startsWith("public.")) createdPublicTables.push(table);
    }
    for (const match of cleaned.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))?)/gi)) {
        droppedTables.push(normalizeTableRef(match[1]!));
    }
    for (const match of cleaned.matchAll(/ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))?)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/gi)) {
        rlsEnabledTables.push(normalizeTableRef(match[1]!));
    }
    for (const match of cleaned.matchAll(/ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))?)\s+DISABLE\s+ROW\s+LEVEL\s+SECURITY/gi)) {
        rlsDisabledTables.push(normalizeTableRef(match[1]!));
    }
    for (const match of cleaned.matchAll(/CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_-]*))/gi)) {
        const ext = (match[1] ?? match[2] ?? "").toLowerCase();
        if (ext) createdExtensions.push(ext);
    }

    return {
        createdPublicTables,
        droppedTables,
        rlsEnabledTables,
        rlsDisabledTables,
        createdExtensions,
        storageBucketLimits: [],
    };
}

const AUTO_INJECTED_SUPABASE_PUBLIC_ENV = new Set([
    "VITE_SUPABASE_URL",
    "VITE_SUPABASE_ANON_KEY",
    "VITE_SUPABASE_PUBLISHABLE_KEY",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
    "PUBLIC_SUPABASE_URL",
    "PUBLIC_SUPABASE_ANON_KEY",
    "PUBLIC_SUPABASE_PUBLISHABLE_KEY",
    "NUXT_PUBLIC_SUPABASE_URL",
    "NUXT_PUBLIC_SUPABASE_ANON_KEY",
    "ASTRO_PUBLIC_SUPABASE_URL",
    "ASTRO_PUBLIC_SUPABASE_ANON_KEY",
]);

function extractFrontendPublicEnvRefs(content: string): string[] {
    const found = new Set<string>();
    for (const m of content.matchAll(/import\.meta\.env\.((?:VITE|PUBLIC|NUXT_PUBLIC|ASTRO_PUBLIC)_[A-Z0-9_]+)\b/g)) {
        if (m[1]) found.add(m[1]);
    }
    for (const m of content.matchAll(/import\.meta\.env\[\s*["|']((?:VITE|PUBLIC|NUXT_PUBLIC|ASTRO_PUBLIC)_[A-Z0-9_]+)["|']\s*\]/g)) {
        if (m[1]) found.add(m[1]);
    }
    for (const m of content.matchAll(/process\.env\.((?:NEXT_PUBLIC|VITE|PUBLIC)_[A-Z0-9_]+)\b/g)) {
        if (m[1]) found.add(m[1]);
    }
    for (const m of content.matchAll(/import\s*\{([^}]+)\}\s*from\s*["|']\$env\/static\/public["|']/g)) {
        for (const token of (m[1] ?? "").split(",")) {
            const name = token.trim().split(/\s+as\s+/)[0]?.trim() ?? "";
            if (/^PUBLIC_[A-Z0-9_]+$/.test(name)) found.add(name);
        }
    }
    return [...found].filter(
        (name) =>
            !AUTO_INJECTED_SUPABASE_PUBLIC_ENV.has(name)
            && !/(?:SERVICE_ROLE|SECRET|PRIVATE_KEY|PASSWORD|ACCESS_TOKEN)/i.test(name),
    );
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
        if (["node_modules", ".git", "dist", ".next", ".svelte-kit", "build", ".supacloud", ".supacloud-lite"].includes(entry)) {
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

function hasLegacyGoTruePasswordAuthCall(content: string): boolean {
    return /\.auth\.(?:signInWithPassword|signUp|resetPasswordForEmail|reauthenticate)\s*\(/.test(content)
        || /\/auth\/v1\/(?:signup|recover|magiclink|reauthenticate)\b/i.test(content)
        || /\bgrant_type=password\b/i.test(content);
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

async function detectFrontend(
    projectDir: string,
    environmentFrontendId?: string | null,
): Promise<{ hasFrontend: boolean; frontendRoot: string | null }> {
    if (environmentFrontendId === null) {
        return { hasFrontend: false, frontendRoot: null };
    }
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
                    if (typeof environmentFrontendId === "string" && environmentFrontendId) {
                        return { hasFrontend: true, frontendRoot: "." };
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
    environment?: string | null;
    liteUrl?: string;
    http?: Pick<HttpTransport, "get">;
    projectRef?: string;
    fetchFn?: typeof fetch;
    env?: Readonly<Record<string, string | undefined>>;
}): Promise<HostedCompatPreflightReport> {
    const projectDir = resolve(options.projectDir);
    const findings: PreflightFinding[] = [];
    const fetchImpl = options.fetchFn ?? fetch;

    const backend = await resolveBackendConfig(projectDir, options.environment);
    findings.push(...backend.findings);

    // 1. Migrations: RLS coverage + extension compatibility + version collisions + remote ledger drift
    const migrations = await listMigrationFiles(projectDir, backend.roots.migrations);
    const createdTables = new Map<string, string>();
    const rlsEnabledTables = new Set<string>();
    const sqlBucketLimits = new Map<string, { fileSizeLimit: number; file: string }>();

    for (const mig of migrations) {
        const runtimeCompat = classifySqlRuntimeCompat([mig.sql]);
        for (const finding of runtimeCompat.findings) {
            findings.push({
                severity: "blocker",
                code: "migration_retired_runtime_guc",
                file: mig.relPath,
                message: finding.summary,
                hint: `Replace retired GUC 'request.jwt.claim.${finding.claimField}' with (current_setting('request.jwt.claims', true)::jsonb ->> '${finding.claimField}') or auth.uid() / auth.jwt().`,
            });
        }

        let sqlAnalysis: HostedCompatMigrationSqlAnalysis;
        try {
            sqlAnalysis = await analyzeHostedCompatMigrationSql(mig.sql, {
                parseByteSize: parseStorageByteSize,
            });
        } catch {
            sqlAnalysis = fallbackAnalyzeMigrationSql(mig.sql);
        }

        for (const sqlBucket of sqlAnalysis.storageBucketLimits) {
            sqlBucketLimits.set(sqlBucket.bucketId, {
                fileSizeLimit: sqlBucket.fileSizeLimit,
                file: mig.relPath,
            });
        }

        const createdInThisFile = new Set(sqlAnalysis.createdPublicTables);
        for (const dropped of sqlAnalysis.droppedTables) {
            if (!createdInThisFile.has(dropped)) {
                createdTables.delete(dropped);
                rlsEnabledTables.delete(dropped);
            }
        }
        for (const table of sqlAnalysis.createdPublicTables) {
            if (!createdTables.has(table)) {
                createdTables.set(table, mig.relPath);
            }
        }

        const enabledInThisFile = new Set(sqlAnalysis.rlsEnabledTables);
        for (const disabled of sqlAnalysis.rlsDisabledTables) {
            if (!enabledInThisFile.has(disabled)) {
                rlsEnabledTables.delete(disabled);
            }
        }
        for (const table of sqlAnalysis.rlsEnabledTables) {
            rlsEnabledTables.add(table);
        }

        for (const ext of sqlAnalysis.createdExtensions) {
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
        if (!backend.requireRls) continue;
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

    let migrationReconciliation: MigrationLedgerReconciliation | undefined;
    const migrationsAbsDir = join(projectDir, backend.roots.migrations);
    try {
        let remoteLedgerPayload: unknown;
        if (options.http && options.projectRef) {
            const migLedgerRes = await options.http
                .get(`/v1/projects/${encodeURIComponent(options.projectRef)}/database/migrations`)
                .catch(() => null);
            if (migLedgerRes?.ok && Array.isArray(migLedgerRes.data)) {
                remoteLedgerPayload = migLedgerRes.data;
            }
        }
        migrationReconciliation = reconcileMigrationDirectoryWithRemote(migrationsAbsDir, remoteLedgerPayload);
        for (const collision of migrationReconciliation.local_version_collisions) {
            findings.push({
                severity: "blocker",
                code: "migration_version_collision",
                file: `${backend.roots.migrations}/${collision.files[0]!}`,
                message: `Local migration version collision on version ${collision.version}: ${collision.files.join(", ")}.`,
                hint: "Assign distinct migration timestamps/versions; SupaCloud rejects duplicate migration versions like Wrangler D1.",
            });
        }
        for (const drift of migrationReconciliation.checksum_drift) {
            findings.push({
                severity: "blocker",
                code: "migration_ledger_drift",
                file: `${backend.roots.migrations}/${drift.file}`,
                message: `Remote migration ledger drift (${drift.reason}) on ${drift.file} (version ${drift.version}): local checksum ${drift.local_checksum} vs remote(${drift.remote_version}, name=${drift.remote_name ?? "null"}) ${drift.remote_checksum}.`,
                hint: options.projectRef
                    ? `Inspect with \`supacloud database migration_diff --ref ${options.projectRef}\`, or align an audited schema-equivalent ledger entry with \`supacloud database repair_migration --ref ${options.projectRef} --version ${drift.remote_version} --expected_checksum ${drift.remote_checksum}\`.`
                    : "Inspect remote migration ledger with `supacloud database migration_diff` before shipping.",
            });
        }
        if (migrationReconciliation.remote_only.length > 0) {
            const remoteVersions = migrationReconciliation.remote_only
                .slice(0, 8)
                .map((entry) => `${entry.version}${entry.name ? ` (${entry.name})` : ""}`)
                .join(", ");
            const more = migrationReconciliation.remote_only.length > 8
                ? ` (+${migrationReconciliation.remote_only.length - 8} more)`
                : "";
            findings.push({
                severity: "warning",
                code: "migration_remote_only",
                file: backend.roots.migrations,
                message: `Remote ledger records ${migrationReconciliation.remote_only.length} migration(s) absent locally: ${remoteVersions}${more}.`,
                hint: options.projectRef
                    ? `Run \`supacloud database migration_diff --ref ${options.projectRef}\` to audit remote-only migrations.`
                    : "Run `supacloud database migration_diff` to audit remote-only migrations.",
            });
        }
    } catch (error) {
        findings.push({
            severity: "blocker",
            code: "migration_filename_invalid",
            file: backend.roots.migrations,
            message: error instanceof Error ? error.message : "Migration directory contains an invalid migration version",
            hint: "Use positive PostgreSQL bigint migration version prefixes in migration filenames.",
        });
    }

    // 2. supabase/config.toml checks + Storage SSOT convergence & cross-source drift guardrails
    let resolvedStorageLimit = backend.storageFileSizeLimit;
    let resolvedStorageLimitManaged = backend.storageFileSizeLimitManaged;
    let resolvedStorageBuckets = backend.storageBuckets;
    let resolvedStorageBucketsManaged = backend.storageBucketsManaged;

    const configToml = await safeReadText(join(projectDir, "supabase", "config.toml"));
    if (configToml !== null) {
        const tomlStorage = parseSupabaseConfigTomlStorage(configToml);
        if (tomlStorage.hasLoopbackSiteUrl) {
            findings.push({
                severity: "warning",
                code: "loopback_site_url",
                file: "supabase/config.toml",
                message: "supabase/config.toml site_url points to localhost/127.0.0.1.",
                hint: "Hosted preview/ship will inject the deployed site URL; update Auth redirect URLs for hosted domains.",
            });
        }
        if (tomlStorage.hasExperimentalAuthConfig) {
            findings.push({
                severity: "warning",
                code: "experimental_auth_config",
                file: "supabase/config.toml",
                message: "supabase/config.toml contains Lite-only or experimental auth flags.",
                hint: "Review hosted GoTrue auth settings before promoting to production.",
            });
        }
        for (const errMsg of tomlStorage.errors) {
            findings.push({
                severity: "blocker",
                code: "storage_config_invalid",
                file: "supabase/config.toml",
                message: errMsg,
                hint: "Use a positive byte count or human-readable size string such as \"500MiB\" or \"1GiB\".",
            });
        }
        if (tomlStorage.enabled) {
            if (tomlStorage.fileSizeLimit !== null) {
                if (resolvedStorageLimitManaged && resolvedStorageLimit !== null) {
                    if (resolvedStorageLimit !== tomlStorage.fileSizeLimit) {
                        findings.push({
                            severity: "blocker",
                            code: "storage_config_limit_conflict",
                            file: "supabase/config.toml",
                            message: `supacloud.json storage.fileSizeLimit (${resolvedStorageLimit} bytes) conflicts with supabase/config.toml [storage].file_size_limit (${tomlStorage.fileSizeLimit} bytes).`,
                            hint: "Configure Storage file_size_limit in one place or align both files to the same value.",
                        });
                    }
                } else {
                    resolvedStorageLimit = tomlStorage.fileSizeLimit;
                    resolvedStorageLimitManaged = true;
                }
            }
            if (tomlStorage.buckets.length > 0) {
                if (!resolvedStorageBucketsManaged) {
                    resolvedStorageBuckets = tomlStorage.buckets;
                    resolvedStorageBucketsManaged = true;
                } else {
                    const byId = new Map(resolvedStorageBuckets.map((b) => [b.id, b] as const));
                    for (const tb of tomlStorage.buckets) {
                        const sb = byId.get(tb.id);
                        if (sb && sb.fileSizeLimit !== undefined && tb.fileSizeLimit !== undefined && sb.fileSizeLimit !== tb.fileSizeLimit) {
                            findings.push({
                                severity: "blocker",
                                code: "storage_config_limit_conflict",
                                file: "supabase/config.toml",
                                message: `Bucket '${tb.id}' fileSizeLimit in supacloud.json (${sb.fileSizeLimit} bytes) conflicts with supabase/config.toml (${tb.fileSizeLimit} bytes).`,
                                hint: "Declare bucket file_size_limit in one place or align both configurations.",
                            });
                        }
                    }
                }
            }
        }
    }

    const declaredBucketById = new Map(resolvedStorageBuckets.map((b) => [b.id, b] as const));
    for (const bucket of resolvedStorageBuckets) {
        if (resolvedStorageLimit !== null && bucket.fileSizeLimit !== undefined && bucket.fileSizeLimit > resolvedStorageLimit) {
            findings.push({
                severity: "blocker",
                code: "storage_config_limit_conflict",
                file: configToml !== null ? "supabase/config.toml" : "supacloud.json",
                message: `Project Storage file_size_limit (${resolvedStorageLimit} bytes) is smaller than bucket '${bucket.id}' file_size_limit (${bucket.fileSizeLimit} bytes).`,
                hint: "Raise project [storage].file_size_limit / storage.fileSizeLimit to at least the bucket limit (e.g. \"1GiB\").",
            });
        }
    }
    for (const [bucketId, sqlEntry] of sqlBucketLimits.entries()) {
        const declaredBucket = declaredBucketById.get(bucketId);
        if (declaredBucket?.fileSizeLimit !== undefined && declaredBucket.fileSizeLimit !== sqlEntry.fileSizeLimit) {
            findings.push({
                severity: "blocker",
                code: "storage_config_limit_conflict",
                file: sqlEntry.file,
                message: `SQL migration bucket '${bucketId}' file_size_limit (${sqlEntry.fileSizeLimit} bytes) conflicts with declarative bucket config (${declaredBucket.fileSizeLimit} bytes).`,
                hint: "Align the SQL migration and supacloud.json / supabase/config.toml bucket file_size_limit.",
            });
        }
        if (resolvedStorageLimit !== null && sqlEntry.fileSizeLimit > resolvedStorageLimit) {
            findings.push({
                severity: "blocker",
                code: "storage_config_limit_conflict",
                file: sqlEntry.file,
                message: `Project Storage file_size_limit (${resolvedStorageLimit} bytes) is smaller than SQL migration bucket '${bucketId}' file_size_limit (${sqlEntry.fileSizeLimit} bytes in ${sqlEntry.file}). Uploads above ${resolvedStorageLimit} bytes will be blocked.`,
                hint: "Raise [storage].file_size_limit in supabase/config.toml (or storage.fileSizeLimit in supacloud.json) to match the SQL migration (e.g. \"1GiB\").",
            });
        }
    }

    if (options.http && options.projectRef) {
        const hasAnyDeclaredStorageLimit =
            resolvedStorageLimit !== null
            || resolvedStorageBuckets.some((b) => b.fileSizeLimit !== undefined)
            || sqlBucketLimits.size > 0;
        if (hasAnyDeclaredStorageLimit) {
            const storageCfgRes = await options.http
                .get(`/v1/projects/${encodeURIComponent(options.projectRef)}/storage/config`)
                .catch(() => null);
            if (storageCfgRes?.ok && storageCfgRes.data && typeof storageCfgRes.data === "object" && !Array.isArray(storageCfgRes.data)) {
                const cfgData = storageCfgRes.data as Record<string, unknown>;
                const platformMax = typeof cfgData["platformMaxUploadBytes"] === "number" && cfgData["platformMaxUploadBytes"] > 0
                    ? cfgData["platformMaxUploadBytes"]
                    : (cfgData["customFileSizeLimit"] == null && typeof cfgData["fileSizeLimit"] === "number" && cfgData["fileSizeLimit"] > 0
                        ? cfgData["fileSizeLimit"]
                        : null);
                if (platformMax !== null) {
                    if (resolvedStorageLimit !== null && resolvedStorageLimit > platformMax) {
                        findings.push({
                            severity: "blocker",
                            code: "storage_limit_exceeds_platform_ceiling",
                            message: `Declared project Storage file_size_limit (${resolvedStorageLimit} bytes) exceeds cluster platform ceiling (${platformMax} bytes).`,
                            hint: "Ask the platform operator to raise STORAGE_MAX_SIZE_MB / storage_upload_max_bytes or lower the project file_size_limit.",
                        });
                    }
                    for (const bucket of resolvedStorageBuckets) {
                        if (bucket.fileSizeLimit !== undefined && bucket.fileSizeLimit > platformMax) {
                            findings.push({
                                severity: "blocker",
                                code: "storage_limit_exceeds_platform_ceiling",
                                message: `Declared bucket '${bucket.id}' file_size_limit (${bucket.fileSizeLimit} bytes) exceeds cluster platform ceiling (${platformMax} bytes).`,
                                hint: "Raise the cluster platform Storage ceiling or lower the bucket file_size_limit.",
                            });
                        }
                    }
                    for (const [bucketId, sqlEntry] of sqlBucketLimits.entries()) {
                        if (sqlEntry.fileSizeLimit > platformMax) {
                            findings.push({
                                severity: "blocker",
                                code: "storage_limit_exceeds_platform_ceiling",
                                file: sqlEntry.file,
                                message: `SQL migration bucket '${bucketId}' file_size_limit (${sqlEntry.fileSizeLimit} bytes) exceeds cluster platform ceiling (${platformMax} bytes).`,
                                hint: "Raise the cluster platform Storage ceiling or lower the bucket file_size_limit.",
                            });
                        }
                    }
                }
            }
        }
    }

    // 3. Frontend & env service_role leak scan + public build env completeness check
    const frontendScanTargets: string[] = [];
    for (const dirName of ["src", "app", "pages", "public", "web"]) {
        frontendScanTargets.push(...(await collectSourceFiles(join(projectDir, dirName), 5)));
    }
    const envCandidateFiles = [
        ".env",
        ".env.local",
        ".env.production",
        ".dev.vars",
        "web/.env",
        "web/.env.local",
        "web/.env.production",
        "web/.dev.vars",
    ];
    for (const topFile of [
        "index.html",
        "web/index.html",
        "supacloud.json",
        "supacloud.jsonc",
        ...envCandidateFiles,
    ]) {
        const candidate = join(projectDir, topFile);
        const info = await lstat(candidate).catch(() => null);
        if (info?.isFile() && !info.isSymbolicLink()) {
            frontendScanTargets.push(candidate);
        }
    }

    const referencedPublicEnvByVar = new Map<string, string>();
    for (const filePath of [...new Set(frontendScanTargets)]) {
        if (!/\.(?:ts|tsx|js|jsx|svelte|vue|astro|html|json|jsonc|env(?:\.[a-z]+)?)$/i.test(filePath)
            && !basename(filePath).startsWith(".env")
            && basename(filePath) !== ".dev.vars") {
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
        if (/\.(?:ts|tsx|js|jsx|svelte|vue|astro)$/i.test(filePath)) {
            if (hasLegacyGoTruePasswordAuthCall(content)) {
                findings.push({
                    severity: "warning",
                    code: "legacy_gotrue_password_auth",
                    file: rel,
                    message: `Legacy GoTrue JSON password/signup API detected in "${rel}" (returns HTTP 410 UPGRADE_TO_OIDC_PKCE on hosted Zero-Fork FerrisKey realms).`,
                    hint: "Migrate browser login to SupaCloudFerrisKeyOidcClient (@supacloud/js) using standard OIDC 2.1 Authorization Code + PKCE (/auth/v1/authorize + /auth/v1/token).",
                });
            }
            for (const envName of extractFrontendPublicEnvRefs(content)) {
                if (!referencedPublicEnvByVar.has(envName)) {
                    referencedPublicEnvByVar.set(envName, rel);
                }
            }
        }
    }

    if (referencedPublicEnvByVar.size > 0) {
        const availablePublicEnv = new Set<string>(Object.keys(backend.configuredPublicVars));
        const envSource = options.env ?? process.env;
        for (const [k, v] of Object.entries(envSource)) {
            if (typeof v === "string" && v.trim()) availablePublicEnv.add(k);
        }
        for (const envRel of envCandidateFiles) {
            const rawEnv = await safeReadText(join(projectDir, envRel));
            if (!rawEnv) continue;
            for (const rawLine of rawEnv.split(/\r?\n/)) {
                const trimmedLine = rawLine.trim();
                if (!trimmedLine || trimmedLine.startsWith("#")) continue;
                const normalizedLine = trimmedLine.startsWith("export ") ? trimmedLine.slice(7).trim() : trimmedLine;
                const envMatch = normalizedLine.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
                if (!envMatch || !envMatch[1] || envMatch[2] === undefined) continue;
                const rawVal = envMatch[2].trim().replace(/^(['"])(.*)\1$/, "$2").trim();
                if (rawVal) availablePublicEnv.add(envMatch[1]);
            }
        }
        const referencedVars = [...referencedPublicEnvByVar.keys()].sort();
        if (backend.frontendBuildEnv !== null) {
            const allowlist = new Set(backend.frontendBuildEnv);
            const excluded = referencedVars.filter((name) => !allowlist.has(name));
            if (excluded.length > 0) {
                findings.push({
                    severity: "warning",
                    code: "frontend_public_env_excluded_by_build_env",
                    file: "supacloud.json",
                    message: `Frontend code references public variable(s) excluded by explicit frontend.buildEnv: ${excluded.join(", ")}. They will be stripped during build.`,
                    hint: "Add these variable names to frontend.buildEnv in supacloud.json or omit frontend.buildEnv so all public VITE_*/PUBLIC_* variables pass through.",
                });
            }
        }
        const unsetPublicVars = referencedVars.filter((name) => !availablePublicEnv.has(name));
        if (unsetPublicVars.length > 0) {
            const firstUnset = unsetPublicVars[0];
            const unsetFile = firstUnset ? referencedPublicEnvByVar.get(firstUnset) : undefined;
            findings.push({
                severity: "warning",
                code: "frontend_public_env_unset",
                ...(unsetFile !== undefined ? { file: unsetFile } : {}),
                message: `Frontend code references public build variable(s) not set in .env*, process.env, or supacloud.json vars: ${unsetPublicVars.join(", ")}.`,
                hint: "Set required frontend feature flags in supacloud.json (vars / context.environments.<env>.public), .env.production, or CI build environment before shipping.",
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
            if (status === "unsafe") {
                findings.push({
                    severity: "blocker",
                    code: "backend_function_invalid",
                    file: entry.entrypoint,
                    message: `Configured backend function '${entry.slug}' entrypoint must not contain symlinks or resolve outside the project: ${entry.entrypoint}`,
                    hint: "Fix backend.functions[].entrypoint in supacloud.json.",
                });
                continue;
            }
            if (status === "missing") {
                const prebuiltRel = backend.backendBundlesDir
                    ? `${backend.backendBundlesDir}/${entry.slug}.js`.replace(/^\.\//, "")
                    : null;
                const prebuiltStatus = prebuiltRel
                    ? await inspectBackendPath(projectDir, prebuiltRel, "file")
                    : "missing";
                if (prebuiltStatus === "ok" && prebuiltRel) {
                    fnList.push({ slug: entry.slug, files: [join(projectDir, prebuiltRel)] });
                    continue;
                }
                if (backend.backendBundlesDir && backend.backendBuildCommand) {
                    fnList.push({ slug: entry.slug, files: [] });
                    continue;
                }
                findings.push({
                    severity: "blocker",
                    code: "backend_function_missing",
                    file: entry.entrypoint,
                    message: `Configured backend function '${entry.slug}' entrypoint is not a real file: ${entry.entrypoint}`,
                    hint: "Fix backend.functions[].entrypoint in supacloud.json (or build backend.bundlesDir first).",
                });
                continue;
            }
            fnList.push({ slug: entry.slug, files: [join(projectDir, entry.entrypoint)] });
        }
    } else {
        fnList.push(...(await listFunctionSlugs(projectDir, backend.roots.functions)));
    }

    const declaredSecretSet = new Set<string>(backend.declaredEnvSecrets);
    for (const entry of functionEntries) {
        for (const name of entry.capabilities?.secrets ?? []) {
            if (!BUILTIN_FUNCTION_ENV_VARS.has(name) && !name.startsWith("SUPACLOUD_")) {
                declaredSecretSet.add(name);
            }
        }
    }
    const scannedSecretSet = new Set<string>();
    for (const fn of fnList) {
        for (const file of fn.files) {
            const content = await safeReadText(file);
            if (!content) continue;
            for (const name of extractEnvSecretRefs(content)) {
                scannedSecretSet.add(name);
            }
        }
    }
    const declaredSecrets = [...declaredSecretSet].sort();
    const requiredSecrets = [...new Set([...declaredSecretSet, ...scannedSecretSet])].sort();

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
            const missingAll = requiredSecrets.filter((s) => !present.has(s));
            const strictMissing = backend.requireSecrets
                ? missingAll
                : missingAll.filter((s) => declaredSecretSet.has(s));
            const heuristicMissing = backend.requireSecrets
                ? []
                : missingAll.filter((s) => !declaredSecretSet.has(s));

            if (strictMissing.length > 0) {
                findings.push({
                    severity: "blocker",
                    code: "missing_required_secrets",
                    message: `Declared required secret(s) are missing on project ${options.projectRef}: ${strictMissing.join(", ")}.`,
                    hint: `Run: supacloud secrets upsert --ref ${options.projectRef} --from-env ${strictMissing.join(",")}`,
                });
            }
            if (heuristicMissing.length > 0) {
                findings.push({
                    severity: "warning",
                    code: "missing_hosted_secrets",
                    message: `Edge functions reference secret(s) not yet set on project ${options.projectRef}: ${heuristicMissing.join(", ")}.`,
                    hint: `Run: supacloud secrets upsert --ref ${options.projectRef} --from-env ${heuristicMissing.join(",")}`,
                });
            }
        }
    }

    // 4b. CI Bun runtime drift + OAuth/SupAuth client_id placeholder & remote registration verification
    const ciDrift = await detectCiBunVersionDrift(projectDir);
    findings.push(...ciDrift.findings);

    const discoveredOAuthClients = new Map<string, { source: string }>();
    for (const cid of backend.oauthClientIds) {
        discoveredOAuthClients.set(cid, { source: "supacloud.json" });
    }
    for (const [k, v] of Object.entries(backend.configuredPublicVars)) {
        if (OAUTH_CLIENT_ID_ENV_KEY_PATTERN.test(k) && v.trim()) {
            discoveredOAuthClients.set(v.trim(), { source: `supacloud.json (${k})` });
        }
    }
    if (options.env) {
        for (const [k, v] of Object.entries(options.env)) {
            if (OAUTH_CLIENT_ID_ENV_KEY_PATTERN.test(k) && typeof v === "string" && v.trim()) {
                discoveredOAuthClients.set(v.trim(), { source: `env (${k})` });
            }
        }
    }
    for (const envRel of [".env.production", "web/.env.production", ".env", "web/.env"]) {
        const rawEnv = await safeReadText(join(projectDir, envRel));
        if (!rawEnv) continue;
        for (const rawLine of rawEnv.split(/\r?\n/)) {
            const trimmed = rawLine.trim();
            if (!trimmed || trimmed.startsWith("#")) continue;
            const normalized = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
            const m = normalized.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
            if (!m || !m[1] || m[2] === undefined || !OAUTH_CLIENT_ID_ENV_KEY_PATTERN.test(m[1])) continue;
            const val = m[2].trim().replace(/^(['"])(.*)\1$/, "$2").trim();
            if (val && !discoveredOAuthClients.has(val)) {
                discoveredOAuthClients.set(val, { source: envRel });
            }
        }
    }

    const allOAuthClientIds = [...discoveredOAuthClients.keys()].sort();
    const nonPlaceholderOAuthClientIds: string[] = [];
    for (const cid of allOAuthClientIds) {
        const meta = discoveredOAuthClients.get(cid);
        if (PLACEHOLDER_CLIENT_ID_PATTERN.test(cid)) {
            findings.push({
                severity: options.projectRef ? "blocker" : "warning",
                code: "placeholder_oauth_client_id",
                ...(meta && !meta.source.startsWith("env ") && !meta.source.includes("(") ? { file: meta.source } : {}),
                message: `OAuth/SupAuth client_id uses non-production placeholder "${cid}" (from ${meta?.source ?? "configuration"}).`,
                hint: options.projectRef
                    ? `Configure the registered OAuth client_id for project ${options.projectRef} in supacloud.json context.environments.<env>.public (and enable frontend.runtimeConfig: true so CI builds need no baked placeholder).`
                    : "Enable frontend.runtimeConfig: true in supacloud.json to inject environment-bound OAuth client_id values via /_supacloud/runtime-config.json at deploy time instead of baking CI placeholders.",
            });
        } else {
            nonPlaceholderOAuthClientIds.push(cid);
        }
    }

    if (
        options.http
        && options.projectRef
        && (backend.oauthRedirectUris.length > 0 || nonPlaceholderOAuthClientIds.length > 0)
    ) {
        const oauthRes = await options.http
            .get(`/v1/projects/${encodeURIComponent(options.projectRef)}/auth/oauth-clients`)
            .catch(() => null);
        if (oauthRes?.ok && oauthRes.data && typeof oauthRes.data === "object" && !Array.isArray(oauthRes.data)) {
            const clientsRaw = (oauthRes.data as Record<string, unknown>)["clients"];
            if (Array.isArray(clientsRaw)) {
                const registeredUris = new Set<string>();
                const registeredClientIds = new Set<string>();
                for (const client of clientsRaw) {
                    if (!client || typeof client !== "object" || Array.isArray(client)) continue;
                    const rawCid = (client as Record<string, unknown>)["client_id"];
                    if (typeof rawCid === "string" && rawCid.trim()) {
                        registeredClientIds.add(rawCid.trim());
                    }
                    const uris = (client as Record<string, unknown>)["redirect_uris"];
                    if (!Array.isArray(uris)) continue;
                    for (const uri of uris) {
                        if (typeof uri === "string" && uri.trim()) {
                            try {
                                registeredUris.add(new URL(uri.trim()).toString());
                            } catch {
                                registeredUris.add(uri.trim());
                            }
                        }
                    }
                }
                const missingUris = backend.oauthRedirectUris.filter((uri) => !registeredUris.has(uri));
                if (missingUris.length > 0) {
                    findings.push({
                        severity: "blocker",
                        code: "missing_oauth_redirect_uri",
                        message: `Required OAuth redirect URI(s) are not registered on project ${options.projectRef}: ${missingUris.join(", ")}.`,
                        hint: `Run: supacloud auth oauth-clients list --ref ${options.projectRef} (and create/update client redirect_uris).`,
                    });
                }
                const missingClients = nonPlaceholderOAuthClientIds.filter((cid) => !registeredClientIds.has(cid));
                if (missingClients.length > 0) {
                    findings.push({
                        severity: "blocker",
                        code: "unregistered_oauth_client_id",
                        message: `Configured OAuth/SupAuth client_id(s) are not registered on project ${options.projectRef}: ${missingClients.join(", ")}.`,
                        hint: `Run: supacloud oauth_clients --action list --ref ${options.projectRef} (or register the client before promoting).`,
                    });
                }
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

    const pendingFileNames = migrationReconciliation
        ? new Set(migrationReconciliation.pending.map((entry) => entry.file))
        : null;
    const migrationsForRollbackCheck = pendingFileNames
        ? migrations.filter((m) => pendingFileNames.has(m.name))
        : migrations;
    const destructiveDdlFindings: Array<{ file: string; ruleCode: string; summary: string }> = [];
    for (const mig of migrationsForRollbackCheck) {
        const safety = classifyMigrationRollbackSafety([mig.sql]);
        for (const df of safety.destructiveFindings) {
            destructiveDdlFindings.push({
                file: mig.relPath,
                ruleCode: df.ruleCode,
                summary: df.summary,
            });
        }
    }
    const autoRollbackEligible = destructiveDdlFindings.length === 0;

    const frontendInfo = await detectFrontend(projectDir, backend.environmentFrontendId);
    const blockers = findings.filter((f) => f.severity === "blocker");
    const warnings = findings.filter((f) => f.severity === "warning");

    return {
        ok: blockers.length === 0,
        projectDir,
        blockers,
        warnings,
        discovered: {
            migrations: migrations.map((m) => m.name),
            ...(migrationReconciliation ? { migrationReconciliation } : {}),
            autoRollbackEligible,
            destructiveDdlFindings,
            functions: fnList.map((f) => f.slug),
            functionEntries,
            functionsManaged: backend.functionEntries !== null,
            backendBuildCommand: backend.backendBuildCommand,
            backendBundlesDir: backend.backendBundlesDir,
            schedules: backend.schedules,
            schedulesManaged: backend.schedulesManaged,
            storageFileSizeLimit: resolvedStorageLimit,
            storageFileSizeLimitManaged: resolvedStorageLimitManaged,
            storageBuckets: resolvedStorageBuckets,
            storageBucketsManaged: resolvedStorageBucketsManaged,
            backendRoots: backend.roots,
            hasFrontend: frontendInfo.hasFrontend,
            frontendRoot: frontendInfo.frontendRoot,
            requiredSecrets,
            declaredSecrets,
            requireSecrets: backend.requireSecrets,
            oauthRedirectUris: backend.oauthRedirectUris,
            oauthClientIds: allOAuthClientIds,
            packageManager: ciDrift.packageManager,
        },
    };
}
