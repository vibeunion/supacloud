import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const PUBLIC_LOCAL_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const SECRET_LOCAL_KEY = /(?:PASSWORD|PASS|SECRET|TOKEN|PRIVATE|CREDENTIAL|AUTHORIZATION|COOKIE|SESSION|DATABASE_URL|CONNECTION_STRING|DSN|SERVICE_ROLE)/i;
const PROTECTED_PLATFORM_KEY = /^(?:SUPACLOUD_(?:API|PROJECT|ENV|HOST|SSH|APPLICATION|READ_ONLY|TLS)|SUPABASE_SERVICE_ROLE_KEY|SUPABASE_ACCESS_TOKEN|MANAGEMENT_API_TOKEN)/;

function unquoteDotEnv(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    const first = trimmed[0];
    if ((first === "\"" || first === "'") && trimmed.length >= 2) {
        const closing = trimmed.indexOf(first, 1);
        if (closing !== -1) {
            return trimmed.slice(1, closing);
        }
    }
    const commentIndex = trimmed.search(/\s+#/);
    return (commentIndex === -1 ? trimmed : trimmed.slice(0, commentIndex)).trim();
}

export function parseDotEnv(contents: string): Record<string, string> {
    const values: Record<string, string> = {};
    for (const rawLine of contents.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const normalized = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
        const match = normalized.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
        if (!match) continue;
        values[match[1]!] = unquoteDotEnv(match[2]!);
    }
    return values;
}

/**
 * Read local Wrangler-compatible development variable files:
 * `.env.local` followed by `.dev.vars` (so `.dev.vars` takes precedence).
 */
export function readLocalVarsFiles(root: string): { vars: Record<string, string>; files: string[] } {
    const merged: Record<string, string> = {};
    const files: string[] = [];
    for (const filename of [".env.local", ".dev.vars"]) {
        const filePath = join(root, filename);
        if (!existsSync(filePath)) continue;
        try {
            Object.assign(merged, parseDotEnv(readFileSync(filePath, "utf8")));
            files.push(filePath);
        } catch {
            // Unreadable local var file should not crash unrelated commands.
        }
    }
    return { vars: merged, files };
}

/**
 * Extract only non-secret public variables from `.env.local` / `.dev.vars`
 * suitable for frontend build environments.
 */
export function readPublicLocalVars(root: string): Record<string, string> {
    const { vars } = readLocalVarsFiles(root);
    const filtered: Record<string, string> = {};
    for (const [key, value] of Object.entries(vars)) {
        if (!PUBLIC_LOCAL_KEY_PATTERN.test(key)) continue;
        if (PROTECTED_PLATFORM_KEY.test(key) || SECRET_LOCAL_KEY.test(key)) continue;
        filtered[key] = value;
    }
    return filtered;
}

function isLoopbackPostgresUrl(candidate: string): string | undefined {
    const trimmed = candidate.trim();
    if (!trimmed) return undefined;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
            return undefined;
        }
        const host = parsed.hostname.toLowerCase();
        if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
            return undefined;
        }
        return trimmed;
    } catch {
        return undefined;
    }
}

function extractLiteStateDatabaseUrl(raw: unknown): string | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const record = raw as Record<string, unknown>;
    const nestedDb = record.database && typeof record.database === "object" && !Array.isArray(record.database)
        ? record.database as Record<string, unknown>
        : null;
    const nestedPg = record.postgres && typeof record.postgres === "object" && !Array.isArray(record.postgres)
        ? record.postgres as Record<string, unknown>
        : null;
    const candidates = [
        record.database_url,
        record.databaseUrl,
        record.postgres_url,
        record.DATABASE_URL,
        nestedDb?.url,
        nestedDb?.database_url,
        nestedPg?.url,
        nestedPg?.database_url,
    ];
    for (const candidate of candidates) {
        if (typeof candidate !== "string") continue;
        const safe = isLoopbackPostgresUrl(candidate);
        if (safe) return safe;
    }
    return undefined;
}

/**
 * Discover a loopback Postgres connection string from a running local
 * `.supacloud` or `.supacloud-lite` stack (`runtime.json`, `state.json`, or `.env`),
 * walking up to `.git` (max 5 levels). Non-loopback URLs are ignored for safety.
 */
export function resolveRunningLiteDatabaseUrl(root: string): string | undefined {
    let current = resolve(root);
    for (let depth = 0; depth < 5; depth++) {
        for (const dirName of [".supacloud", ".supacloud-lite"]) {
            const stateDir = join(current, dirName);
            if (!existsSync(stateDir)) continue;
            for (const jsonName of ["runtime.json", "state.json"]) {
                const filePath = join(stateDir, jsonName);
                if (!existsSync(filePath)) continue;
                try {
                    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
                    const found = extractLiteStateDatabaseUrl(parsed);
                    if (found) return found;
                } catch {
                    // Ignore malformed or half-written state files.
                }
            }
            const stateEnvPath = join(stateDir, ".env");
            if (existsSync(stateEnvPath)) {
                try {
                    const parsed = parseDotEnv(readFileSync(stateEnvPath, "utf8"));
                    for (const key of ["DATABASE_URL", "SUPACLOUD_DEV_DATABASE_URL", "POSTGRES_URL"]) {
                        const candidate = parsed[key];
                        if (!candidate) continue;
                        const safe = isLoopbackPostgresUrl(candidate);
                        if (safe) return safe;
                    }
                } catch {
                    // Ignore unreadable local state env file.
                }
            }
        }
        if (existsSync(join(current, ".git"))) break;
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
    }
    return undefined;
}

/**
 * Look up a local database connection URL from `.dev.vars`, `.env.local`,
 * or a running local `.supacloud-lite` instance.
 */
export function resolveLocalDatabaseUrl(
    root: string,
    keys: readonly string[] = ["SUPACLOUD_DEV_DATABASE_URL", "DATABASE_URL"],
): string | undefined {
    const { vars } = readLocalVarsFiles(root);
    for (const key of keys) {
        const candidate = vars[key]?.trim();
        if (candidate) return candidate;
    }
    return resolveRunningLiteDatabaseUrl(root);
}
