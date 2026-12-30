import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { analyzeHostedCompatMigrationSql, type HostedCompatMigrationSqlAnalysis } from "@supacloud/db";
import { classifyMigrationRollbackSafety, classifySqlRuntimeCompat } from "@supacloud/delivery";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { findProjectConfigFile, parseJsonc } from "../jsonc";
import { parseStorageByteSize } from "../storage-byte-size";
import { validScheduledFunctionCron } from "./schedule-cron";
import {
    reconcileMigrationDirectoryWithRemote,
    type MigrationLedgerReconciliation,
} from "./database-tools";
import type { HttpTransport } from "../transports/http";

export type PreflightSeverity = "blocker" | "warning";

export interface PreflightFinding {
    severity: PreflightSeverity;
    code: string;
    message: string;
    file?: string;
    hint?: string;
}

export type HostedCompatFunctionFramework = "fetch" | "hono" | "sveltekit-function";
export type HostedCompatFunctionBytecode = "off" | "auto" | "required";

export interface HostedCompatBackendFunctionCapabilities {
    secrets?: string[];
    outbound_hosts?: string[];
    bindings?: string[];
    background?: boolean;
}

export interface HostedCompatBackendFunctionLimits {
    timeout_ms?: number;
    max_request_body_bytes?: number;
    max_response_body_bytes?: number;
    wait_until_timeout_ms?: number;
    max_heap_bytes?: number;
}

export interface HostedCompatBackendFunction {
    slug: string;
    entrypoint: string;
    verifyJwt?: boolean;
    backgroundRoutes?: string[];
    framework?: HostedCompatFunctionFramework;
    bytecode?: HostedCompatFunctionBytecode;
    capabilities?: HostedCompatBackendFunctionCapabilities;
    limits?: HostedCompatBackendFunctionLimits;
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

export interface HostedCompatStorageBucket {
    id: string;
    public: boolean;
    fileSizeLimit?: number;
    allowedMimeTypes?: string[];
}

export interface HostedCompatPreflightReport {
    ok: boolean;
    projectDir: string;
    blockers: PreflightFinding[];
    warnings: PreflightFinding[];
    discovered: {
        migrations: string[];
        migrationReconciliation?: MigrationLedgerReconciliation;
        autoRollbackEligible?: boolean;
        destructiveDdlFindings?: Array<{ file: string; ruleCode: string; summary: string }>;
        functions: string[];
        functionEntries: HostedCompatBackendFunction[];
        functionsManaged: boolean;
        backendBuildCommand: string | null;
        backendBundlesDir: string | null;
        schedules: HostedCompatBackendSchedule[];
        schedulesManaged: boolean;
        storageFileSizeLimit: number | null;
        storageFileSizeLimitManaged: boolean;
        storageBuckets: HostedCompatStorageBucket[];
        storageBucketsManaged: boolean;
        backendRoots: {
            migrations: string;
            functions: string;
        };
        hasFrontend: boolean;
        frontendRoot: string | null;
        requiredSecrets: string[];
        declaredSecrets: string[];
        requireSecrets: boolean;
        oauthRedirectUris: string[];
        oauthClientIds: string[];
        packageManager: string | null;
    };
}

const PLACEHOLDER_CLIENT_ID_PATTERN =
    /^(?:ci-placeholder(?:[-_].*)?|placeholder(?:[-_].*)?|todo(?:[-_].*)?|changeme(?:[-_].*)?|00000000-0000-0000-0000-000000000000)$/i;
const OAUTH_CLIENT_ID_ENV_KEY_PATTERN = /(?:^|_)(?:SUPAUTH_CLIENT_ID|OAUTH_CLIENT_ID)$/i;

function parseOAuthClientIdList(value: unknown, field: string): string[] {
    if (!Array.isArray(value) || value.length > 64) {
        throw new Error(`${field} must be an array of 0-64 OAuth client_id strings`);
    }
    return value.map((item) => {
        if (typeof item !== "string" || !item.trim()) {
            throw new Error(`${field} entries must be non-empty strings`);
        }
        return item.trim();
    });
}

function parseYamlDocument(raw: string): unknown {
    if (typeof Bun !== "undefined" && Bun.YAML) {
        return Bun.YAML.parse(raw);
    }
    return parseYaml(raw);
}

function collectYamlCiBunVersions(node: unknown, parentKey: string | null, out: Set<string>): void {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
        for (const item of node) {
            collectYamlCiBunVersions(item, parentKey, out);
        }
        return;
    }
    if (typeof node === "object") {
        for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
            collectYamlCiBunVersions(value, key, out);
        }
        return;
    }
    if (typeof node !== "string" && typeof node !== "number") return;
    const rawValue = String(node).trim();
    if (!rawValue) return;

    if (parentKey === "bun-version" || parentKey === "BUN_VERSION") {
        const direct = /^v?(\d+\.\d+\.\d+)$/.exec(rawValue);
        if (direct?.[1]) out.add(direct[1]);
    }

    if (typeof node !== "string") return;
    const activeLines = parentKey === "run"
        ? node
            .split(/\r?\n/)
            .filter((line) => !line.trimStart().startsWith("#"))
            .join("\n")
        : node;

    for (const match of activeLines.matchAll(/\boven\/bun:(\d+\.\d+\.\d+)(?:-[A-Za-z0-9._-]+)?\b/g)) {
        if (match[1]) out.add(match[1]);
    }
    for (const match of activeLines.matchAll(/\bbun@(\d+\.\d+\.\d+)\b/g)) {
        if (match[1]) out.add(match[1]);
    }
    for (const match of activeLines.matchAll(/\bBUN_VERSION\s*=\s*["']?v?(\d+\.\d+\.\d+)["']?/g)) {
        if (match[1]) out.add(match[1]);
    }
}

async function detectCiBunVersionDrift(projectDir: string): Promise<{
    packageManager: string | null;
    findings: PreflightFinding[];
}> {
    const findings: PreflightFinding[] = [];
    const pkgRaw = await safeReadText(join(projectDir, "package.json"));
    if (!pkgRaw) return { packageManager: null, findings };
    let packageManager: string | null = null;
    try {
        const pkg = JSON.parse(pkgRaw) as Record<string, unknown>;
        if (typeof pkg["packageManager"] === "string" && pkg["packageManager"].trim()) {
            packageManager = pkg["packageManager"].trim();
        }
    } catch {
        return { packageManager: null, findings };
    }
    if (!packageManager) return { packageManager: null, findings };
    const pmMatch = /^bun@(\d+\.\d+\.\d+)(?:\+.*)?$/.exec(packageManager);
    if (!pmMatch || !pmMatch[1]) return { packageManager, findings };
    const expectedBunVersion = pmMatch[1];

    const ciCandidates: string[] = [".cnb.yml", ".cnb.yaml"];
    const workflowsDir = join(projectDir, ".github", "workflows");
    const wfEntries = await readdir(workflowsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of wfEntries) {
        if (entry.isFile() && /\.(?:yml|yaml)$/i.test(entry.name)) {
            ciCandidates.push(`.github/workflows/${entry.name}`);
        }
    }

    for (const relFile of ciCandidates.sort()) {
        const text = await safeReadText(join(projectDir, relFile));
        if (!text) continue;
        let parsedDoc: unknown;
        try {
            parsedDoc = parseYamlDocument(text);
        } catch {
            continue;
        }
        const pinnedVersions = new Set<string>();
        collectYamlCiBunVersions(parsedDoc, null, pinnedVersions);
        const mismatched = [...pinnedVersions].filter((pinned) => pinned !== expectedBunVersion).sort();
        if (mismatched.length > 0) {
            findings.push({
                severity: "warning",
                code: "ci_runtime_version_drift",
                file: relFile,
                message: `CI configuration "${relFile}" pins Bun ${mismatched.join(", ")}, which drifts from package.json packageManager ("${packageManager}").`,
                hint: `Update "${relFile}" to Bun ${expectedBunVersion} so CI and local standalone verification run the exact same Bun runtime.`,
            });
        }
    }

    return { packageManager, findings };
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

const FUNCTION_FRAMEWORKS: readonly HostedCompatFunctionFramework[] = [
    "fetch",
    "hono",
    "sveltekit-function",
];
const FUNCTION_BYTECODES: readonly HostedCompatFunctionBytecode[] = [
    "off",
    "auto",
    "required",
];
const SAFE_BUCKET_ID = /^(?!\.+$)[A-Za-z0-9._-]{1,100}$/;
const SAFE_MIME_TYPE = /^(?=\S)(?=.*\S$)[^\u0000-\u001f\u007f]{1,255}$/;
const SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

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

/**
 * Inspect existing prefix segments of a build-output directory (`backend.bundlesDir`)
 * so symlink escapes are rejected even before `backend.buildCommand` creates the leaf directory.
 */
async function inspectBuildableBackendDirectory(projectDir: string, path: string): Promise<"ok" | "unsafe"> {
    const segments = path === "." ? [] : path.split("/").filter((part) => part !== "" && part !== ".");
    let current = projectDir;
    let deepestExisting = projectDir;
    for (const segment of segments) {
        current = join(current, segment);
        const info = await lstat(current).catch(() => null);
        if (!info) break;
        if (info.isSymbolicLink()) return "unsafe";
        if (!info.isDirectory()) return "unsafe";
        deepestExisting = current;
    }
    try {
        const [projectRealPath, existingRealPath] = await Promise.all([
            realpath(projectDir),
            realpath(deepestExisting),
        ]);
        const relativeRealPath = relative(projectRealPath, existingRealPath);
        if (relativeRealPath === ".." || relativeRealPath.startsWith(`..${sep}`) || isAbsolute(relativeRealPath)) {
            return "unsafe";
        }
    } catch {
        return "unsafe";
    }
    return "ok";
}

function parseNonEmptyStringArray(value: unknown, field: string, maxItems = 128): string[] {
    if (!Array.isArray(value) || value.length > maxItems) {
        throw new Error(`${field} must be an array of 0-${maxItems} strings`);
    }
    return value.map((item) => {
        if (typeof item !== "string" || !item.trim()) {
            throw new Error(`${field} entries must be non-empty strings`);
        }
        return item.trim();
    });
}

function resolveAliasedField<T>(
    record: Record<string, unknown>,
    camelKey: string,
    snakeKey: string,
    contextLabel: string,
): T | undefined {
    const camel = record[camelKey];
    const snake = record[snakeKey];
    if (camel !== undefined && snake !== undefined && JSON.stringify(camel) !== JSON.stringify(snake)) {
        throw new Error(`${contextLabel} cannot specify conflicting '${camelKey}' and '${snakeKey}' values`);
    }
    return (camel !== undefined ? camel : snake) as T | undefined;
}

function parseFunctionCapabilities(
    value: unknown,
    index: number,
): HostedCompatBackendFunctionCapabilities | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`backend.functions[${index}].capabilities must be an object`);
    }
    const raw = value as Record<string, unknown>;
    const allowedKeys = new Set(["secrets", "outboundHosts", "outbound_hosts", "bindings", "background"]);
    for (const key of Object.keys(raw)) {
        if (!allowedKeys.has(key)) {
            throw new Error(`backend.functions[${index}].capabilities.${key} is not supported`);
        }
    }
    const result: HostedCompatBackendFunctionCapabilities = {};
    if (raw["secrets"] !== undefined) {
        result.secrets = parseNonEmptyStringArray(raw["secrets"], `backend.functions[${index}].capabilities.secrets`);
    }
    const outboundHosts = resolveAliasedField<unknown>(
        raw,
        "outboundHosts",
        "outbound_hosts",
        `backend.functions[${index}].capabilities`,
    );
    if (outboundHosts !== undefined) {
        result.outbound_hosts = parseNonEmptyStringArray(
            outboundHosts,
            `backend.functions[${index}].capabilities.outbound_hosts`,
        );
    }
    if (raw["bindings"] !== undefined) {
        result.bindings = parseNonEmptyStringArray(raw["bindings"], `backend.functions[${index}].capabilities.bindings`);
    }
    if (raw["background"] !== undefined) {
        if (typeof raw["background"] !== "boolean") {
            throw new Error(`backend.functions[${index}].capabilities.background must be boolean`);
        }
        result.background = raw["background"];
    }
    return result;
}

function parsePositiveIntegerField(value: unknown, field: string): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${field} must be a positive safe integer`);
    }
    return value;
}

function parseFunctionLimits(
    value: unknown,
    index: number,
): HostedCompatBackendFunctionLimits | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`backend.functions[${index}].limits must be an object`);
    }
    const raw = value as Record<string, unknown>;
    const limitPairs = [
        ["timeoutMs", "timeout_ms"],
        ["maxRequestBodyBytes", "max_request_body_bytes"],
        ["maxResponseBodyBytes", "max_response_body_bytes"],
        ["waitUntilTimeoutMs", "wait_until_timeout_ms"],
        ["maxHeapBytes", "max_heap_bytes"],
    ] as const;
    const allowedKeys = new Set<string>(limitPairs.flatMap(([camel, snake]) => [camel, snake]));
    for (const key of Object.keys(raw)) {
        if (!allowedKeys.has(key)) {
            throw new Error(`backend.functions[${index}].limits.${key} is not supported`);
        }
    }
    const result: HostedCompatBackendFunctionLimits = {};
    for (const [camel, snake] of limitPairs) {
        const candidate = resolveAliasedField<unknown>(raw, camel, snake, `backend.functions[${index}].limits`);
        if (candidate !== undefined) {
            result[snake] = parsePositiveIntegerField(candidate, `backend.functions[${index}].limits.${snake}`);
        }
    }
    return result;
}

function parseBackendFunctions(projectDir: string, value: unknown): HostedCompatBackendFunction[] {
    if (!Array.isArray(value) || value.length > 128) {
        throw new Error("backend.functions must contain 0-128 entries");
    }
    const slugs = new Set<string>();
    const allowedKeys = new Set([
        "slug",
        "entrypoint",
        "verifyJwt",
        "verify_jwt",
        "backgroundRoutes",
        "background_routes",
        "framework",
        "bytecode",
        "capabilities",
        "limits",
    ]);
    return value.map((candidate, index) => {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
            throw new Error(`backend.functions[${index}] must be an object`);
        }
        const entry = candidate as Record<string, unknown>;
        for (const key of Object.keys(entry)) {
            if (!allowedKeys.has(key)) {
                throw new Error(`backend.functions[${index}].${key} is not supported`);
            }
        }
        if (typeof entry["slug"] !== "string" || !SAFE_FUNCTION_SLUG.test(entry["slug"]) || entry["slug"] === "_project-release") {
            throw new Error(`backend.functions[${index}].slug is invalid`);
        }
        const slug = entry["slug"];
        if (slugs.has(slug)) throw new Error(`backend.functions contains a duplicate slug: ${slug}`);
        slugs.add(slug);
        const entrypoint = normalizeBackendRoot(projectDir, entry["entrypoint"], `backend.functions[${index}].entrypoint`);
        const verifyJwt = resolveAliasedField<unknown>(entry, "verifyJwt", "verify_jwt", `backend.functions[${index}]`);
        if (verifyJwt !== undefined && typeof verifyJwt !== "boolean") {
            throw new Error(`backend.functions[${index}].verifyJwt must be boolean`);
        }
        const rawBackgroundRoutes = resolveAliasedField<unknown>(
            entry,
            "backgroundRoutes",
            "background_routes",
            `backend.functions[${index}]`,
        );
        const backgroundRoutes = parseBackgroundRoutes(rawBackgroundRoutes, index);
        const framework = entry["framework"];
        if (framework !== undefined
            && (typeof framework !== "string" || !FUNCTION_FRAMEWORKS.includes(framework as HostedCompatFunctionFramework))) {
            throw new Error(
                `backend.functions[${index}].framework must be one of ${FUNCTION_FRAMEWORKS.join(", ")}`,
            );
        }
        const bytecode = entry["bytecode"];
        if (bytecode !== undefined
            && (typeof bytecode !== "string" || !FUNCTION_BYTECODES.includes(bytecode as HostedCompatFunctionBytecode))) {
            throw new Error(
                `backend.functions[${index}].bytecode must be one of ${FUNCTION_BYTECODES.join(", ")}`,
            );
        }
        const capabilities = parseFunctionCapabilities(entry["capabilities"], index);
        const limits = parseFunctionLimits(entry["limits"], index);
        return {
            slug,
            entrypoint,
            ...(verifyJwt === undefined ? {} : { verifyJwt: verifyJwt as boolean }),
            ...(backgroundRoutes === undefined ? {} : { backgroundRoutes }),
            ...(framework === undefined ? {} : { framework: framework as HostedCompatFunctionFramework }),
            ...(bytecode === undefined ? {} : { bytecode: bytecode as HostedCompatFunctionBytecode }),
            ...(capabilities === undefined ? {} : { capabilities }),
            ...(limits === undefined ? {} : { limits }),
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

function parseStorageBuckets(value: unknown): HostedCompatStorageBucket[] {
    if (!Array.isArray(value) || value.length > 128) {
        throw new Error("storage.buckets must be an array of 0-128 bucket declarations");
    }
    const seen = new Set<string>();
    const allowedKeys = new Set([
        "id",
        "public",
        "fileSizeLimit",
        "file_size_limit",
        "allowedMimeTypes",
        "allowed_mime_types",
    ]);
    return value.map((candidate, index) => {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
            throw new Error(`storage.buckets[${index}] must be an object`);
        }
        const raw = candidate as Record<string, unknown>;
        for (const key of Object.keys(raw)) {
            if (!allowedKeys.has(key)) {
                throw new Error(`storage.buckets[${index}].${key} is not supported`);
            }
        }
        const id = typeof raw["id"] === "string" ? raw["id"].trim() : "";
        if (!SAFE_BUCKET_ID.test(id)) {
            throw new Error(`storage.buckets[${index}].id is invalid`);
        }
        if (seen.has(id)) {
            throw new Error(`storage.buckets contains duplicate bucket id: ${id}`);
        }
        seen.add(id);
        if (raw["public"] !== undefined && typeof raw["public"] !== "boolean") {
            throw new Error(`storage.buckets[${index}].public must be boolean`);
        }
        const isPublic = raw["public"] === true;
        const fileSizeLimitRaw = resolveAliasedField<unknown>(
            raw,
            "fileSizeLimit",
            "file_size_limit",
            `storage.buckets[${index}]`,
        );
        const fileSizeLimit = fileSizeLimitRaw === undefined
            ? undefined
            : parseStorageByteSizeField(fileSizeLimitRaw, `storage.buckets[${index}].fileSizeLimit`);
        const allowedMimeTypesRaw = resolveAliasedField<unknown>(
            raw,
            "allowedMimeTypes",
            "allowed_mime_types",
            `storage.buckets[${index}]`,
        );
        let allowedMimeTypes: string[] | undefined;
        if (allowedMimeTypesRaw !== undefined) {
            if (!Array.isArray(allowedMimeTypesRaw) || allowedMimeTypesRaw.length > 100) {
                throw new Error(`storage.buckets[${index}].allowedMimeTypes must be an array of 0-100 MIME types`);
            }
            allowedMimeTypes = allowedMimeTypesRaw.map((mime) => {
                if (typeof mime !== "string" || !SAFE_MIME_TYPE.test(mime.trim())) {
                    throw new Error(`storage.buckets[${index}].allowedMimeTypes contains an invalid MIME type`);
                }
                return mime.trim();
            });
        }
        return {
            id,
            public: isPublic,
            ...(fileSizeLimit === undefined ? {} : { fileSizeLimit }),
            ...(allowedMimeTypes === undefined ? {} : { allowedMimeTypes }),
        };
    });
}

function parseStorageByteSizeField(value: unknown, field: string): number {
    const parsed = parseStorageByteSize(value);
    if (parsed === null) {
        throw new Error(`${field} must be a positive safe integer in bytes or size string (e.g. "500MiB", "1GiB")`);
    }
    return parsed;
}

function parseOAuthRedirectUriList(value: unknown, field: string): string[] {
    if (!Array.isArray(value) || value.length > 64) {
        throw new Error(`${field} must be an array of 0-64 callback URLs`);
    }
    return value.map((item) => {
        if (typeof item !== "string" || !item.trim() || item.length > 2048) {
            throw new Error(`${field} entries must be non-empty URLs`);
        }
        let parsed: URL;
        try {
            parsed = new URL(item.trim());
        } catch {
            throw new Error(`${field} contains an invalid URL: ${item}`);
        }
        const loopback = parsed.hostname === "localhost"
            || parsed.hostname.endsWith(".localhost")
            || parsed.hostname === "127.0.0.1"
            || parsed.hostname === "[::1]";
        const validScheme = parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback && Boolean(parsed.port));
        if (!validScheme || parsed.username || parsed.password || parsed.hash) {
            throw new Error(
                `${field} URL '${item}' must use HTTPS (or port-bound loopback HTTP) without credentials or fragment`,
            );
        }
        return parsed.toString();
    });
}

function parseDeclaredSecretNames(value: unknown, field: string): string[] {
    if (!Array.isArray(value) || value.length > 256) {
        throw new Error(`${field} must be an array of secret names`);
    }
    return value.map((entry) => {
        if (typeof entry !== "string" || !SECRET_NAME_PATTERN.test(entry.trim())) {
            throw new Error(`${field} contains an invalid secret name`);
        }
        return entry.trim();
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

async function resolveBackendConfig(
    projectDir: string,
    selectedEnvironment?: string | null,
): Promise<{
    roots: HostedCompatBackendRoots;
    functionEntries: HostedCompatBackendFunction[] | null;
    backendBuildCommand: string | null;
    backendBundlesDir: string | null;
    schedules: HostedCompatBackendSchedule[];
    schedulesManaged: boolean;
    storageFileSizeLimit: number | null;
    storageFileSizeLimitManaged: boolean;
    storageBuckets: HostedCompatStorageBucket[];
    storageBucketsManaged: boolean;
    frontendBuildEnv: string[] | null;
    configuredPublicVars: Record<string, string>;
    requireRls: boolean;
    requireSecrets: boolean;
    declaredEnvSecrets: string[];
    oauthRedirectUris: string[];
    oauthClientIds: string[];
    environmentFrontendId?: string | null;
    findings: PreflightFinding[];
}> {
    const findings: PreflightFinding[] = [];
    const roots: HostedCompatBackendRoots = { ...DEFAULT_BACKEND_ROOTS };
    const configuredRoots: Array<{ label: "migrations" | "functions"; root: string }> = [];
    let functionEntries: HostedCompatBackendFunction[] | null = null;
    let backendBuildCommand: string | null = null;
    let backendBundlesDir: string | null = null;
    let schedules: HostedCompatBackendSchedule[] = [];
    let schedulesManaged = false;
    let storageFileSizeLimit: number | null = null;
    let storageFileSizeLimitManaged = false;
    let storageBuckets: HostedCompatStorageBucket[] = [];
    let storageBucketsManaged = false;
    let frontendBuildEnv: string[] | null = null;
    const configuredPublicVars: Record<string, string> = {};
    let requireRls = true;
    let requireSecrets = false;
    const declaredEnvSecretsSet = new Set<string>();
    const oauthRedirectUriSet = new Set<string>();
    const oauthClientIdSet = new Set<string>();
    let environmentFrontendId: string | null | undefined;

    const configFile = findProjectConfigFile(projectDir);
    if (configFile) {
        const raw = await safeReadText(configFile);
        if (raw) {
            try {
                const parsed = parseJsonc(raw) as Record<string, unknown> | null;
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    const context = parsed["context"];
                    if (context !== undefined && (context === null || typeof context !== "object" || Array.isArray(context))) {
                        throw new Error("context must be an object");
                    }
                    if (context && typeof context === "object") {
                        const contextRecord = context as Record<string, unknown>;
                        const envName = (typeof selectedEnvironment === "string" && selectedEnvironment.trim())
                            ? selectedEnvironment.trim()
                            : (process.env["SUPACLOUD_ENV"]?.trim()
                                || (typeof contextRecord["default_environment"] === "string"
                                    ? contextRecord["default_environment"].trim()
                                    : ""));
                        const environments = contextRecord["environments"];
                        if (envName && environments && typeof environments === "object" && !Array.isArray(environments)) {
                            const envRecord = (environments as Record<string, unknown>)[envName];
                            if (envRecord && typeof envRecord === "object" && !Array.isArray(envRecord)) {
                                const typedEnv = envRecord as Record<string, unknown>;
                                if (typedEnv["secret_names"] !== undefined) {
                                    for (const name of parseDeclaredSecretNames(
                                        typedEnv["secret_names"],
                                        `context.environments.${envName}.secret_names`,
                                    )) {
                                        declaredEnvSecretsSet.add(name);
                                    }
                                }
                                if (typedEnv["require_secrets"] !== undefined) {
                                    if (typeof typedEnv["require_secrets"] !== "boolean") {
                                        throw new Error(`context.environments.${envName}.require_secrets must be boolean`);
                                    }
                                    if (typedEnv["require_secrets"]) requireSecrets = true;
                                }
                                if (typedEnv["oauth_redirect_uris"] !== undefined) {
                                    for (const uri of parseOAuthRedirectUriList(
                                        typedEnv["oauth_redirect_uris"],
                                        `context.environments.${envName}.oauth_redirect_uris`,
                                    )) {
                                        oauthRedirectUriSet.add(uri);
                                    }
                                }
                                if (typedEnv["oauth_client_ids"] !== undefined) {
                                    for (const cid of parseOAuthClientIdList(
                                        typedEnv["oauth_client_ids"],
                                        `context.environments.${envName}.oauth_client_ids`,
                                    )) {
                                        oauthClientIdSet.add(cid);
                                    }
                                }
                                if (Object.hasOwn(typedEnv, "frontend_id")) {
                                    const rawFrontendId = typedEnv["frontend_id"];
                                    if (rawFrontendId === null) {
                                        environmentFrontendId = null;
                                    } else if (typeof rawFrontendId === "string" && rawFrontendId.trim()) {
                                        environmentFrontendId = rawFrontendId.trim();
                                    } else if (rawFrontendId !== undefined) {
                                        throw new Error(
                                            `context.environments.${envName}.frontend_id must be a non-empty string or null`,
                                        );
                                    }
                                }
                                const envPublic = typedEnv["public"];
                                if (envPublic && typeof envPublic === "object" && !Array.isArray(envPublic)) {
                                    for (const [k, v] of Object.entries(envPublic as Record<string, unknown>)) {
                                        if (typeof v === "string" && v.trim()) configuredPublicVars[k.trim()] = v;
                                    }
                                }
                            }
                        }
                    }

                    const topVars = parsed["vars"];
                    if (topVars && typeof topVars === "object" && !Array.isArray(topVars)) {
                        for (const [k, v] of Object.entries(topVars as Record<string, unknown>)) {
                            if (typeof v === "string" && v.trim() && !(k.trim() in configuredPublicVars)) {
                                configuredPublicVars[k.trim()] = v;
                            }
                        }
                    }

                    const frontendRaw = parsed["frontend"];
                    if (frontendRaw && typeof frontendRaw === "object" && !Array.isArray(frontendRaw)) {
                        const buildEnvCandidate = (frontendRaw as Record<string, unknown>)["buildEnv"];
                        if (Array.isArray(buildEnvCandidate)) {
                            frontendBuildEnv = buildEnvCandidate
                                .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
                                .map((item) => item.trim());
                        }
                    }

                    const storage = parsed["storage"];
                    if (storage !== undefined) {
                        if (storage === null || typeof storage !== "object" || Array.isArray(storage)) {
                            throw new Error("storage must be an object");
                        }
                        const storageRecord = storage as Record<string, unknown>;
                        for (const key of Object.keys(storageRecord)) {
                            if (key !== "buckets" && key !== "fileSizeLimit" && key !== "file_size_limit") {
                                throw new Error(`storage.${key} is not supported`);
                            }
                        }
                        const projectLimitRaw = resolveAliasedField<unknown>(
                            storageRecord,
                            "fileSizeLimit",
                            "file_size_limit",
                            "storage",
                        );
                        if (projectLimitRaw !== undefined) {
                            storageFileSizeLimit = parseStorageByteSizeField(projectLimitRaw, "storage.fileSizeLimit");
                            storageFileSizeLimitManaged = true;
                        }
                        if (storageRecord["buckets"] !== undefined) {
                            storageBucketsManaged = true;
                            storageBuckets = parseStorageBuckets(storageRecord["buckets"]);
                        }
                    }
                }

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
                    if (backendRecord["buildCommand"] !== undefined) {
                        if (typeof backendRecord["buildCommand"] !== "string" || !backendRecord["buildCommand"].trim()) {
                            throw new Error("backend.buildCommand must be a non-empty string");
                        }
                        backendBuildCommand = backendRecord["buildCommand"].trim();
                    }
                    if (backendRecord["bundlesDir"] !== undefined) {
                        backendBundlesDir = normalizeBackendRoot(projectDir, backendRecord["bundlesDir"], "backend.bundlesDir");
                    }
                    if (backendRecord["functions"] !== undefined) {
                        functionEntries = parseBackendFunctions(projectDir, backendRecord["functions"]);
                    }
                    const preflight = backendRecord["preflight"];
                    if (preflight !== undefined) {
                        if (preflight === null || typeof preflight !== "object" || Array.isArray(preflight)) {
                            throw new Error("backend.preflight must be an object");
                        }
                        const preflightRecord = preflight as Record<string, unknown>;
                        const requireRlsValue = preflightRecord["requireRls"];
                        if (requireRlsValue !== undefined && typeof requireRlsValue !== "boolean") {
                            throw new Error("backend.preflight.requireRls must be boolean");
                        }
                        if (requireRlsValue === false) requireRls = false;

                        const requireSecretsValue = preflightRecord["requireSecrets"];
                        if (requireSecretsValue !== undefined && typeof requireSecretsValue !== "boolean") {
                            throw new Error("backend.preflight.requireSecrets must be boolean");
                        }
                        if (requireSecretsValue === true) requireSecrets = true;

                        if (preflightRecord["oauthRedirectUris"] !== undefined) {
                            for (const uri of parseOAuthRedirectUriList(
                                preflightRecord["oauthRedirectUris"],
                                "backend.preflight.oauthRedirectUris",
                            )) {
                                oauthRedirectUriSet.add(uri);
                            }
                        }
                        if (preflightRecord["oauthClientIds"] !== undefined) {
                            for (const cid of parseOAuthClientIdList(
                                preflightRecord["oauthClientIds"],
                                "backend.preflight.oauthClientIds",
                            )) {
                                oauthClientIdSet.add(cid);
                            }
                        }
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
                    hint: "Use relative backend roots and declare functions/schedules/storage.buckets explicitly when overriding discovery.",
                });
            }
        }
    }
    if (backendBundlesDir !== null) {
        const bundlesStatus = await inspectBuildableBackendDirectory(projectDir, backendBundlesDir);
        if (bundlesStatus === "unsafe") {
            findings.push({
                severity: "blocker",
                code: "backend_bundles_dir_invalid",
                file: backendBundlesDir,
                message: `Configured backend.bundlesDir must be a real directory inside the project without symlinks: ${backendBundlesDir}`,
                hint: "Point backend.bundlesDir to a non-symlinked relative output directory inside the project.",
            });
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
    return {
        roots,
        functionEntries,
        backendBuildCommand,
        backendBundlesDir,
        schedules,
        schedulesManaged,
        storageFileSizeLimit,
        storageFileSizeLimitManaged,
        storageBuckets,
        storageBucketsManaged,
        frontendBuildEnv,
        configuredPublicVars,
        requireRls,
        requireSecrets,
        declaredEnvSecrets: [...declaredEnvSecretsSet].sort(),
        oauthRedirectUris: [...oauthRedirectUriSet].sort(),
        oauthClientIds: [...oauthClientIdSet].sort(),
        ...(environmentFrontendId === undefined ? {} : { environmentFrontendId }),
        findings,
    };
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
