import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resolveAdminAuthConfigDir } from "./auth-store";
import { normalizeEnvironmentName } from "./global-options";

export interface StoredAdminHostProfile {
    host: string;
    sshUser: string;
    sshPort: number;
    sshKey?: string;
    sshHostFingerprint: string;
    environment?: string;
    updatedAt: string;
}

export interface AdminHostStoreData {
    version: 1;
    defaultHost?: string;
    hosts: Record<string, StoredAdminHostProfile>;
}

export interface StoredAdminHostMatch {
    hostName: string;
    profile: StoredAdminHostProfile;
    path: string;
}

const ADMIN_HOSTS_FILENAME = "admin-hosts.json";
const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/=]{16,}$/;

export function adminHostStoreFilePath(env: NodeJS.ProcessEnv = process.env): string | null {
    const dir = resolveAdminAuthConfigDir(env);
    return dir ? join(dir, ADMIN_HOSTS_FILENAME) : null;
}

export function isValidSshHostFingerprint(value: string): boolean {
    return FINGERPRINT_PATTERN.test(value.trim());
}

function emptyHostStore(): AdminHostStoreData {
    return { version: 1, hosts: {} };
}

function isValidStoredHost(candidate: unknown): candidate is StoredAdminHostProfile {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
    const record = candidate as Record<string, unknown>;
    return typeof record.host === "string"
        && record.host.trim().length > 0
        && typeof record.sshUser === "string"
        && record.sshUser.trim().length > 0
        && typeof record.sshPort === "number"
        && Number.isInteger(record.sshPort)
        && record.sshPort >= 1
        && record.sshPort <= 65_535
        && typeof record.sshHostFingerprint === "string"
        && isValidSshHostFingerprint(record.sshHostFingerprint);
}

export function normalizeHostProfileName(name: string): string {
    const trimmed = name.trim();
    if (!trimmed || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed)) {
        throw new Error(`Invalid host profile name '${name}'`);
    }
    return trimmed;
}

export function readAdminHostStore(env: NodeJS.ProcessEnv = process.env): AdminHostStoreData {
    const path = adminHostStoreFilePath(env);
    if (!path || !existsSync(path)) return emptyHostStore();
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyHostStore();
        const raw = parsed as Record<string, unknown>;
        const rawHosts = raw.hosts && typeof raw.hosts === "object" && !Array.isArray(raw.hosts)
            ? raw.hosts as Record<string, unknown>
            : {};
        const hosts: Record<string, StoredAdminHostProfile> = {};
        for (const [name, entry] of Object.entries(rawHosts)) {
            if (!isValidStoredHost(entry)) continue;
            hosts[name] = {
                host: entry.host.trim(),
                sshUser: entry.sshUser.trim(),
                sshPort: entry.sshPort,
                ...(typeof entry.sshKey === "string" && entry.sshKey.trim() ? { sshKey: entry.sshKey.trim() } : {}),
                sshHostFingerprint: entry.sshHostFingerprint.trim(),
                ...(typeof entry.environment === "string" && entry.environment.trim()
                    ? { environment: normalizeEnvironmentName(entry.environment) }
                    : {}),
                updatedAt: typeof entry.updatedAt === "string" && entry.updatedAt.trim()
                    ? entry.updatedAt.trim()
                    : new Date(0).toISOString(),
            };
        }
        const defaultHost = typeof raw.defaultHost === "string" && raw.defaultHost.trim()
            ? raw.defaultHost.trim()
            : undefined;
        return {
            version: 1,
            ...(defaultHost && hosts[defaultHost] ? { defaultHost } : {}),
            hosts,
        };
    } catch {
        return emptyHostStore();
    }
}

function writeAdminHostStore(data: AdminHostStoreData, env: NodeJS.ProcessEnv = process.env): string {
    const path = adminHostStoreFilePath(env);
    if (!path) {
        throw new Error("Could not determine config directory for admin host store (set HOME or SUPACLOUD_CONFIG_DIR)");
    }
    const dir = resolve(path, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, path);
    try {
        chmodSync(path, 0o600);
    } catch {
        // Ignore chmod errors on non-POSIX filesystems.
    }
    return path;
}

export function saveAdminHostProfile(
    rawName: string,
    profile: StoredAdminHostProfile,
    env: NodeJS.ProcessEnv = process.env,
    setAsDefault = true,
): { hostName: string; path: string } {
    const hostName = normalizeHostProfileName(rawName);
    if (!isValidSshHostFingerprint(profile.sshHostFingerprint)) {
        throw new Error("Invalid SSH host fingerprint; expected OpenSSH 'SHA256:...' format");
    }
    const store = readAdminHostStore(env);
    store.hosts[hostName] = {
        host: profile.host.trim(),
        sshUser: profile.sshUser.trim() || "root",
        sshPort: profile.sshPort,
        ...(profile.sshKey?.trim() ? { sshKey: profile.sshKey.trim() } : {}),
        sshHostFingerprint: profile.sshHostFingerprint.trim(),
        ...(profile.environment?.trim() ? { environment: normalizeEnvironmentName(profile.environment) } : {}),
        updatedAt: profile.updatedAt || new Date().toISOString(),
    };
    if (setAsDefault || !store.defaultHost) {
        store.defaultHost = hostName;
    }
    const path = writeAdminHostStore(store, env);
    return { hostName, path };
}

export function setDefaultAdminHost(
    rawName: string,
    env: NodeJS.ProcessEnv = process.env,
): { hostName: string; path: string } {
    const hostName = normalizeHostProfileName(rawName);
    const store = readAdminHostStore(env);
    if (!store.hosts[hostName]) {
        throw new Error(`Saved SSH host '${hostName}' not found`);
    }
    store.defaultHost = hostName;
    const path = writeAdminHostStore(store, env);
    return { hostName, path };
}

export function removeAdminHostProfile(
    rawName: string,
    env: NodeJS.ProcessEnv = process.env,
): { removed: boolean; path: string | null } {
    const hostName = normalizeHostProfileName(rawName);
    const path = adminHostStoreFilePath(env);
    if (!path || !existsSync(path)) return { removed: false, path };
    const store = readAdminHostStore(env);
    const existed = Boolean(store.hosts[hostName]);
    if (!existed) return { removed: false, path };
    delete store.hosts[hostName];
    if (store.defaultHost === hostName) {
        store.defaultHost = Object.keys(store.hosts)[0];
    }
    writeAdminHostStore(store, env);
    return { removed: true, path };
}

export function findStoredAdminHost(
    env: NodeJS.ProcessEnv = process.env,
    query: { environment?: string; allowDefaultFallback?: boolean } = {},
): StoredAdminHostMatch | null {
    const path = adminHostStoreFilePath(env);
    if (!path) return null;
    const store = readAdminHostStore(env);
    const entries = Object.entries(store.hosts);
    if (entries.length === 0) return null;

    if (query.environment) {
        const normalizedEnv = normalizeEnvironmentName(query.environment);
        const byEnv = entries.find(([, p]) => p.environment === normalizedEnv)
            ?? entries.find(([name]) => name === normalizedEnv);
        if (byEnv) {
            return { hostName: byEnv[0], profile: byEnv[1], path };
        }
    }

    if (query.allowDefaultFallback === false) return null;
    if (store.defaultHost && store.hosts[store.defaultHost]) {
        return { hostName: store.defaultHost, profile: store.hosts[store.defaultHost]!, path };
    }
    const first = entries[0]!;
    return { hostName: first[0], profile: first[1], path };
}

export function defaultSshKeyPath(): string {
    return join(homedir(), ".ssh", "id_rsa");
}
