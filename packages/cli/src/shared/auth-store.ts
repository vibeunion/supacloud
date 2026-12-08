import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { normalizeEnvironmentName } from "./global-options";

export interface StoredCredentialProfile {
    apiUrl: string;
    apiToken: string;
    projectRef?: string;
    username?: string;
    scope?: "admin" | "project";
    authKind?: "browser" | "token";
    expiresAt?: string;
    updatedAt: string;
}

export interface AuthStoreData {
    version: 1;
    defaultProfile?: string;
    profiles: Record<string, StoredCredentialProfile>;
}

export interface StoredCredentialMatch {
    profileName: string;
    profile: StoredCredentialProfile;
    path: string;
}

export interface StoredCredentialQuery {
    environment?: string;
    apiUrl?: string;
    projectRef?: string;
    allowDefaultFallback?: boolean;
}

const CREDENTIALS_FILENAME = "credentials.json";

export function resolveAuthConfigDir(env: NodeJS.ProcessEnv = process.env): string | null {
    const explicit = env.SUPACLOUD_CONFIG_DIR?.trim();
    if (explicit) return resolve(explicit);
    const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
    if (xdgConfigHome) return join(resolve(xdgConfigHome), "supacloud");
    const home = env.HOME?.trim() || env.USERPROFILE?.trim();
    if (home) return join(resolve(home), ".config", "supacloud");
    if (env === process.env) return join(homedir(), ".config", "supacloud");
    return null;
}

export function authStoreFilePath(env: NodeJS.ProcessEnv = process.env): string | null {
    const dir = resolveAuthConfigDir(env);
    return dir ? join(dir, CREDENTIALS_FILENAME) : null;
}

function normalizeOrigin(value: string | undefined): string {
    return (value ?? "").trim().replace(/\/+$/, "");
}

function isValidStoredProfile(candidate: unknown): candidate is StoredCredentialProfile {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
    const record = candidate as Record<string, unknown>;
    return typeof record.apiUrl === "string"
        && record.apiUrl.trim().length > 0
        && typeof record.apiToken === "string"
        && record.apiToken.trim().length > 0;
}

function emptyStore(): AuthStoreData {
    return { version: 1, profiles: {} };
}

export function readAuthStore(env: NodeJS.ProcessEnv = process.env): AuthStoreData {
    const path = authStoreFilePath(env);
    if (!path || !existsSync(path)) return emptyStore();
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyStore();
        const raw = parsed as Record<string, unknown>;
        const rawProfiles = raw.profiles && typeof raw.profiles === "object" && !Array.isArray(raw.profiles)
            ? raw.profiles as Record<string, unknown>
            : {};
        const profiles: Record<string, StoredCredentialProfile> = {};
        for (const [name, value] of Object.entries(rawProfiles)) {
            if (!isValidStoredProfile(value)) continue;
            profiles[name] = {
                apiUrl: normalizeOrigin(value.apiUrl),
                apiToken: value.apiToken.trim(),
                ...(typeof value.projectRef === "string" && value.projectRef.trim() ? { projectRef: value.projectRef.trim() } : {}),
                ...(typeof value.username === "string" && value.username.trim() ? { username: value.username.trim() } : {}),
                ...(value.scope === "admin" || value.scope === "project" ? { scope: value.scope } : {}),
                ...(value.authKind === "browser" || value.authKind === "token" ? { authKind: value.authKind } : {}),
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

export function writeAuthStore(data: AuthStoreData, env: NodeJS.ProcessEnv = process.env): string {
    const dir = resolveAuthConfigDir(env);
    const targetPath = authStoreFilePath(env);
    if (!dir || !targetPath) {
        throw new Error("Cannot determine SupaCloud config directory; set HOME or SUPACLOUD_CONFIG_DIR");
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
        chmodSync(dir, 0o700);
    } catch {
        // Best-effort permission hardening on platforms that support POSIX modes.
    }
    const tempPath = join(dir, `.${CREDENTIALS_FILENAME}.${process.pid}.${Date.now()}.tmp`);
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
        // Best-effort permission hardening.
    }
    return targetPath;
}

export function normalizedAuthProfileName(name?: string): string {
    const trimmed = (name ?? "").trim();
    if (!trimmed || trimmed.toLowerCase() === "default") return "default";
    return normalizeEnvironmentName(trimmed);
}

export function saveAuthProfile(
    profileName: string | undefined,
    profile: StoredCredentialProfile,
    env: NodeJS.ProcessEnv = process.env,
): { path: string; profileName: string; store: AuthStoreData } {
    const key = normalizedAuthProfileName(profileName);
    const store = readAuthStore(env);
    store.profiles[key] = {
        ...profile,
        apiUrl: normalizeOrigin(profile.apiUrl),
        apiToken: profile.apiToken.trim(),
    };
    if (key === "default" || !store.defaultProfile || !store.profiles[store.defaultProfile]) {
        store.defaultProfile = key;
    }
    const path = writeAuthStore(store, env);
    return { path, profileName: key, store };
}

export function removeAuthProfile(
    profileName: string | undefined,
    env: NodeJS.ProcessEnv = process.env,
): { removed: boolean; profileName: string; path: string | null } {
    const path = authStoreFilePath(env);
    if (!path || !existsSync(path)) {
        return { removed: false, profileName: normalizedAuthProfileName(profileName), path };
    }
    const store = readAuthStore(env);
    const key = profileName
        ? normalizedAuthProfileName(profileName)
        : (store.defaultProfile || "default");
    if (!Object.hasOwn(store.profiles, key)) {
        return { removed: false, profileName: key, path };
    }
    delete store.profiles[key];
    if (store.defaultProfile === key) {
        const remaining = Object.keys(store.profiles);
        store.defaultProfile = remaining.includes("default") ? "default" : remaining[0];
    }
    writeAuthStore(store, env);
    return { removed: true, profileName: key, path };
}

export function clearAuthStore(env: NodeJS.ProcessEnv = process.env): { removedCount: number; path: string | null } {
    const path = authStoreFilePath(env);
    const store = readAuthStore(env);
    const removedCount = Object.keys(store.profiles).length;
    if (path && existsSync(path)) {
        rmSync(path, { force: true });
    }
    return { removedCount, path };
}

function isExpiredProfile(profile: StoredCredentialProfile): boolean {
    if (!profile.expiresAt) return false;
    const expiresAtMs = Date.parse(profile.expiresAt);
    return !Number.isNaN(expiresAtMs) && expiresAtMs <= Date.now();
}

function matchesTarget(profile: StoredCredentialProfile, query: StoredCredentialQuery): boolean {
    if (!profile.apiUrl || !profile.apiToken || isExpiredProfile(profile)) return false;
    const targetOrigin = normalizeOrigin(query.apiUrl);
    if (targetOrigin && normalizeOrigin(profile.apiUrl) !== targetOrigin) {
        return false;
    }
    const targetRef = (query.projectRef ?? "").trim();
    if (targetRef && profile.scope === "project" && profile.projectRef && profile.projectRef !== targetRef) {
        return false;
    }
    return true;
}

export function findStoredCredential(
    env: NodeJS.ProcessEnv = process.env,
    query: StoredCredentialQuery = {},
): StoredCredentialMatch | null {
    const path = authStoreFilePath(env);
    if (!path || !existsSync(path)) return null;
    const store = readAuthStore(env);
    const targetOrigin = normalizeOrigin(query.apiUrl);

    if (query.environment) {
        const envKey = normalizedAuthProfileName(query.environment);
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
