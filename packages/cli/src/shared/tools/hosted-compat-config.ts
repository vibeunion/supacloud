import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { findProjectConfigFile, parseJsonc } from "../jsonc";
import { parseStorageByteSize } from "../storage-byte-size";
import { validScheduledFunctionCron } from "./schedule-cron";
import {
    reconcileMigrationDirectoryWithRemote,
    type MigrationLedgerReconciliation,
} from "./database-tools";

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

export const PLACEHOLDER_CLIENT_ID_PATTERN =
    /^(?:ci-placeholder(?:[-_].*)?|placeholder(?:[-_].*)?|todo(?:[-_].*)?|changeme(?:[-_].*)?|00000000-0000-0000-0000-000000000000)$/i;
export const OAUTH_CLIENT_ID_ENV_KEY_PATTERN = /(?:^|_)(?:SUPAUTH_CLIENT_ID|OAUTH_CLIENT_ID)$/i;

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

export async function detectCiBunVersionDrift(projectDir: string): Promise<{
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

export const HOSTED_SUPPORTED_EXTENSIONS = new Set([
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

export const BUILTIN_FUNCTION_ENV_VARS = new Set([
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
export const SAFE_BUCKET_ID = /^(?!\.+$)[A-Za-z0-9._-]{1,100}$/;
export const SAFE_MIME_TYPE = /^(?=\S)(?=.*\S$)[^\u0000-\u001f\u007f]{1,255}$/;
const SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

function stripIdentifierQuotes(raw: string): string {
    return raw.trim().replace(/^"|"$/g, "");
}

export function normalizeTableRef(raw: string): string {
    const parts = raw.split(".").map(stripIdentifierQuotes).filter(Boolean);
    if (parts.length === 1) return `public.${parts[0]!.toLowerCase()}`;
    return `${parts[0]!.toLowerCase()}.${parts[1]!.toLowerCase()}`;
}

export async function safeReadText(path: string): Promise<string | null> {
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

export async function inspectBackendPath(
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

export async function resolveBackendConfig(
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
