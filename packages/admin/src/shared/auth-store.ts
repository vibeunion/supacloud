import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { normalizeEnvironmentName } from "./global-options";

export interface StoredAdminProfile {
    apiUrl: string;
    apiToken: string;
    username?: string;
    scope: "admin";
    authKind?: "browser" | "token";
    environment?: string;
    expiresAt?: string;
    updatedAt: string;
}

export interface AdminAuthStoreData {
    version: 1;
    defaultProfile?: string;
    profiles: Record<string, StoredAdminProfile>;
}

export interface StoredAdminMatch {
    profileName: string;
    profile: StoredAdminProfile;
    path: string;
}

export interface StoredAdminQuery {
    environment?: string;
    apiUrl?: string;
    allowDefaultFallback?: boolean;
}

const ADMIN_CREDENTIALS_FILENAME = "admin-credentials.json";

export function resolveAdminAuthConfigDir(env: NodeJS.ProcessEnv = process.env): string | null {
    const explicit = env.SUPACLOUD_CONFIG_DIR?.trim();
    if (explicit) return resolve(explicit);
    const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
    if (xdgConfigHome) return join(resolve(xdgConfigHome), "supacloud");
    const home = env.HOME?.trim() || env.USERPROFILE?.trim();
    if (home) return join(resolve(home), ".config", "supacloud");
    if (env === process.env) return join(homedir(), ".config", "supacloud");
    return null;
}

export function adminAuthStoreFilePath(env: NodeJS.ProcessEnv = process.env): string | null {
    const dir = resolveAdminAuthConfigDir(env);
    return dir ? join(dir, ADMIN_CREDENTIALS_FILENAME) : null;
}

function normalizeOrigin(value: string | undefined): string {
    return (value ?? "").trim().replace(/\/+$/, "");
}

function isValidAdminProfile(candidate: unknown): candidate is StoredAdminProfile {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
    const record = candidate as Record<string, unknown>;
    return typeof record.apiUrl === "string"
        && record.apiUrl.trim().length > 0
        && typeof record.apiToken === "string"
        && record.apiToken.trim().length > 0
        && record.scope === "admin";
}

function emptyStore(): AdminAuthStoreData {
    return { version: 1, profiles: {} };
}

export function readAdminAuthStore(env: NodeJS.ProcessEnv = process.env): AdminAuthStoreData {
    const path = adminAuthStoreFilePath(env);
    if (!path || !existsSync(path)) return emptyStore();
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyStore();
        const raw = parsed as Record<string, unknown>;
        const rawProfiles = raw.profiles && typeof raw.profiles === "object" && !Array.isArray(raw.profiles)
            ? raw.profiles as Record<string, unknown>
            : {};
        const profiles: Record<string, StoredAdminProfile> = {};
        for (const [name, value] of Object.entries(rawProfiles)) {
            if (!isValidAdminProfile(value)) continue;
            let environment: string | undefined;
            if (typeof value.environment === "string" && value.environment.trim()) {
                try {
                    environment = normalizeEnvironmentName(value.environment);
                } catch {
                    environment = undefined;
                }
            }
            profiles[name] = {
                apiUrl: normalizeOrigin(value.apiUrl),
                apiToken: value.apiToken.trim(),
                scope: "admin",
                ...(typeof value.username === "string" && value.username.trim() ? { username: value.username.trim() } : {}),
                ...(value.authKind === "browser" || value.authKind === "token" ? { authKind: value.authKind } : {}),
                ...(environment ? { environment } : {}),
                ...(typeof value.expiresAt === "string" && value.expiresAt.trim() ? { expiresAt: value.expiresAt.trim() } : {}),
                updatedAt: typeof value.updatedAt === "string" && value.updatedAt.trim()
                    ? value.updatedAt.trim()
                    : new Date(0).toISOString(),
            };
        }
        const defaultProfile = typeof raw.defaultProfile === "string" && raw.defaultProfile.trim()
            ? raw.defaultProfile.trim()
            : undefined;
        return {
            version: 1,
            ...(defaultProfile ? { defaultProfile } : {}),
            profiles,
        };
    } catch {
        return emptyStore();
    }
}

export function writeAdminAuthStore(data: AdminAuthStoreData, env: NodeJS.ProcessEnv = process.env): string {
    const dir = resolveAdminAuthConfigDir(env);
    const targetPath = adminAuthStoreFilePath(env);
    if (!dir || !targetPath) {
        throw new Error("Cannot determine SupaCloud config directory; set HOME or SUPACLOUD_CONFIG_DIR");
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
        chmodSync(dir, 0o700);
    } catch {
        // Best-effort POSIX permission hardening.
    }
    const tempPath = join(dir, `.${ADMIN_CREDENTIALS_FILENAME}.${process.pid}.${Date.now()}.tmp`);
    const payload = `${JSON.stringify({
        version: 1,
        ...(data.defaultProfile ? { defaultProfile: data.defaultProfile } : {}),
        profiles: data.profiles,
    }, null, 2)}\n`;
    writeFileSync(tempPath, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, targetPath);
    try {
        chmodSync(targetPath, 0o600);
    } catch {
        // Best-effort POSIX permission hardening.
    }
    return targetPath;
}

export function normalizedAdminProfileName(name?: string): string {
    const trimmed = (name ?? "").trim();
    if (!trimmed || trimmed.toLowerCase() === "default") return "default";
    return normalizeEnvironmentName(trimmed);
}

export function saveAdminAuthProfile(
    profileName: string | undefined,
    profile: StoredAdminProfile,
    env: NodeJS.ProcessEnv = process.env,
): { path: string; profileName: string; store: AdminAuthStoreData } {
    if (profile.scope !== "admin") {
        throw new Error("Admin credential store only accepts admin-scoped credentials");
    }
    const key = normalizedAdminProfileName(profileName);
    const store = readAdminAuthStore(env);
    store.profiles[key] = {
        ...profile,
        scope: "admin",
        apiUrl: normalizeOrigin(profile.apiUrl),
        apiToken: profile.apiToken.trim(),
    };
    if (key === "default" || !store.defaultProfile || !store.profiles[store.defaultProfile]) {
        store.defaultProfile = key;
    }
    const path = writeAdminAuthStore(store, env);
    return { path, profileName: key, store };
}

export function removeAdminAuthProfile(
    profileName: string | undefined,
    env: NodeJS.ProcessEnv = process.env,
): { removed: boolean; profileName: string; path: string | null } {
    const path = adminAuthStoreFilePath(env);
    if (!path || !existsSync(path)) {
        return { removed: false, profileName: normalizedAdminProfileName(profileName), path };
    }
    const store = readAdminAuthStore(env);
    const key = profileName
        ? normalizedAdminProfileName(profileName)
        : (store.defaultProfile || "default");
    if (!Object.hasOwn(store.profiles, key)) {
        return { removed: false, profileName: key, path };
    }
    delete store.profiles[key];
    if (store.defaultProfile === key) {
        const remaining = Object.keys(store.profiles);
        store.defaultProfile = remaining.includes("default") ? "default" : remaining[0];
    }
    writeAdminAuthStore(store, env);
    return { removed: true, profileName: key, path };
}

export function clearAdminAuthStore(env: NodeJS.ProcessEnv = process.env): { removedCount: number; path: string | null } {
    const path = adminAuthStoreFilePath(env);
    const store = readAdminAuthStore(env);
    const removedCount = Object.keys(store.profiles).length;
    if (path && existsSync(path)) {
        rmSync(path, { force: true });
    }
    return { removedCount, path };
}

function isExpired(profile: StoredAdminProfile): boolean {
    if (!profile.expiresAt) return false;
    const ms = Date.parse(profile.expiresAt);
    return !Number.isNaN(ms) && ms <= Date.now();
}

function matchesTarget(profile: StoredAdminProfile, query: StoredAdminQuery): boolean {
    if (!profile.apiUrl || !profile.apiToken || profile.scope !== "admin" || isExpired(profile)) {
        return false;
    }
    const targetOrigin = normalizeOrigin(query.apiUrl);
    if (targetOrigin && normalizeOrigin(profile.apiUrl) !== targetOrigin) {
        return false;
    }
    return true;
}

export function findStoredAdminCredential(
    env: NodeJS.ProcessEnv = process.env,
    query: StoredAdminQuery = {},
): StoredAdminMatch | null {
    const path = adminAuthStoreFilePath(env);
    if (!path || !existsSync(path)) return null;
    const store = readAdminAuthStore(env);
    const targetOrigin = normalizeOrigin(query.apiUrl);

    if (query.environment) {
        const envKey = normalizedAdminProfileName(query.environment);
        const exact = store.profiles[envKey];
        if (exact && matchesTarget(exact, query)) {
            return { profileName: envKey, profile: exact, path };
        }
        if (targetOrigin) {
            const defaultName = store.defaultProfile || "default";
            const defaultProfile = store.profiles[defaultName];
            if (defaultProfile && matchesTarget(defaultProfile, query)) {
                return { profileName: defaultName, profile: defaultProfile, path };
            }
            for (const [name, candidate] of Object.entries(store.profiles)) {
                if (matchesTarget(candidate, query)) {
                    return { profileName: name, profile: candidate, path };
                }
            }
        }
        return null;
    }

    if (query.allowDefaultFallback === false) return null;

    const defaultName = store.defaultProfile || "default";
    const defaultProfile = store.profiles[defaultName];
    if (defaultProfile && matchesTarget(defaultProfile, query)) {
        return { profileName: defaultName, profile: defaultProfile, path };
    }

    if (targetOrigin) {
        for (const [name, candidate] of Object.entries(store.profiles)) {
            if (matchesTarget(candidate, query)) {
                return { profileName: name, profile: candidate, path };
            }
        }
        return null;
    }

    const entries = Object.entries(store.profiles);
    if (entries.length === 1) {
        const [name, candidate] = entries[0];
        if (matchesTarget(candidate, query)) {
            return { profileName: name, profile: candidate, path };
        }
    }
    return null;
}
