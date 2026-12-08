import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

/**
 * Look up a local database connection URL from `.dev.vars` or `.env.local`.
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
    return undefined;
}
