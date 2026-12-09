import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { findStoredAdminCredential, type StoredAdminProfile } from "./auth-store";
import { findStoredAdminHost } from "./host-store";
import { normalizeEnvironmentName } from "./global-options";

export type ContextSourceKind =
    | "process_env"
    | "named_env_file"
    | "explicit_env_file"
    | "auth_store"
    | "legacy_dotenv"
    | "none";

export interface ContextSelection {
    environmentName?: string;
    envFile?: string;
    allowMissingEnvironment?: boolean;
}

export interface ResolvedContext {
    host: string;
    sshUser: string;
    sshPort: number;
    sshKey: string;
    sshPass: string;
    sshHostFingerprint: string;
    apiUrl: string;
    apiToken: string;
    projectRef: string;
    readOnly: boolean;
    environment: string;
    production: boolean;
    inferredSupabaseUrl: string;
    inferredServiceRoleKey: string;
    source: ContextSourceKind;
    sourcePath: string | null;
}

interface ContextSource {
    environment: Record<string, string>;
    kind: ContextSourceKind;
    path: string | null;
    environmentName: string;
}

const ADMIN_CONTEXT_KEYS = [
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPACLOUD_API_URL",
    "SUPACLOUD_MANAGEMENT_API_URL",
    "MANAGEMENT_API_URL",
    "SUPACLOUD_API_TOKEN",
    "SUPACLOUD_PROJECT_REF",
    "X_PROJECT_REF",
    "SUPACLOUD_HOST",
    "SUPACLOUD_SSH_USER",
    "SUPACLOUD_SSH_PORT",
    "SUPACLOUD_SSH_KEY",
    "SUPACLOUD_SSH_PASS",
    "SUPACLOUD_SSH_HOST_FINGERPRINT",
    "SUPACLOUD_READ_ONLY",
] as const;
const SOURCE_ENVIRONMENT_KEYS = [...ADMIN_CONTEXT_KEYS, "SUPACLOUD_ENV"] as const;

function unquotedEnvValue(rawValue: string): string {
    const trimmedValue = rawValue.trim();
    const quote = trimmedValue[0];
    return quote && (quote === '"' || quote === "'") && trimmedValue.endsWith(quote)
        ? trimmedValue.slice(1, -1)
        : trimmedValue;
}

function parseEnvFile(contents: string): Record<string, string> {
    const environment: Record<string, string> = {};
    for (const rawLine of contents.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
        if (match) environment[match[1]] = unquotedEnvValue(match[2]);
    }
    return environment;
}

function readEnvFile(path: string, required: boolean): Record<string, string> {
    if (!existsSync(path)) {
        if (required) throw new Error(`SupaCloud environment file not found: ${path}`);
        return {};
    }
    try {
        return parseEnvFile(readFileSync(path, "utf8"));
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to read SupaCloud environment file ${path}: ${message}`);
    }
}

export function canonicalAdminApiOrigin(value: string): string {
    const candidate = value.trim();
    if (!candidate) return "";
    try {
        const url = new URL(candidate);
        const loopback = url.hostname === "localhost"
            || url.hostname === "127.0.0.1"
            || url.hostname === "[::1]";
        const allowedProtocol = url.protocol === "https:"
            || (url.protocol === "http:" && loopback);
        const exactOrigin = candidate === url.origin || candidate === `${url.origin}/`;
        return allowedProtocol && !url.username && !url.password
            && exactOrigin && url.pathname === "/" && !url.search && !url.hash
            ? url.origin
            : "";
    } catch {
        return "";
    }
}

function normalizeUrl(urlCandidate: string): string {
    const trimmed = urlCandidate.trim();
    if (!trimmed) return "";
    try {
        const url = new URL(trimmed);
        if (!["http:", "https:"].includes(url.protocol)
            || url.username || url.password || url.search || url.hash) return "";
        return url.toString().replace(/\/+$/, "");
    } catch {
        return "";
    }
}

function managementApiUrlCandidate(environment: Record<string, string>): string {
    return environment.SUPACLOUD_API_URL
        || environment.SUPACLOUD_MANAGEMENT_API_URL
        || environment.MANAGEMENT_API_URL
        || "";
}

function assertAdminCredentialScope(environment: Record<string, string>, source: string): void {
    const hasProjectApplicationCredentials = Boolean(
        environment.SUPABASE_URL?.trim() || environment.SUPABASE_SERVICE_ROLE_KEY?.trim(),
    );
    const hasManagementApiUrl = Boolean(normalizeUrl(managementApiUrlCandidate(environment)));
    const hasManagementApiToken = Boolean(environment.SUPACLOUD_API_TOKEN?.trim());
    if (hasProjectApplicationCredentials && (!hasManagementApiUrl || !hasManagementApiToken)) {
        throw new Error(
            `Project application credentials in ${source} cannot be used as a SupaCloud Admin profile; `
            + "SUPACLOUD_API_URL and SUPACLOUD_API_TOKEN are required",
        );
    }
}

function assertAdminFileContext(environment: Record<string, string>, path: string): void {
    assertAdminCredentialScope(environment, path);
    const hasManagementApiUrl = Boolean(normalizeUrl(managementApiUrlCandidate(environment)));
    const hasManagementApiToken = Boolean(environment.SUPACLOUD_API_TOKEN?.trim());
    if (hasManagementApiUrl !== hasManagementApiToken) {
        throw new Error(
            `SupaCloud Admin API context in ${path} requires both SUPACLOUD_API_URL and SUPACLOUD_API_TOKEN`,
        );
    }
}

function processContextSource(
    environment: Record<string, string>,
    environmentName: string,
): ContextSource {
    assertAdminCredentialScope(environment, "process environment");
    return { environment, kind: "process_env", path: null, environmentName };
}

function hostFromUrl(urlCandidate: string): string {
    try {
        return new URL(urlCandidate).hostname;
    } catch {
        return "";
    }
}

function inferProjectRefFromSupabaseUrl(supabaseUrlCandidate: string): string {
    const normalized = normalizeUrl(supabaseUrlCandidate);
    if (!normalized) return "";
    return new URL(normalized).hostname.match(/^([a-z0-9-]+)\.api\./i)?.[1] ?? "";
}

function inferManagementApiUrlFromSupabaseUrl(supabaseUrlCandidate: string, projectRef = ""): string {
    const normalized = normalizeUrl(supabaseUrlCandidate);
    if (!normalized) return "";

    const url = new URL(normalized);
    const host = url.hostname;
    if (host.startsWith("api.")) {
        url.hostname = `studio.${host.slice("api.".length)}`;
        return url.toString().replace(/\/+$/, "");
    }
    const ref = projectRef.trim();
    if (ref && host.startsWith(`${ref}.api.`)) {
        url.hostname = `studio-${ref}.${host.slice(`${ref}.api.`.length)}`;
        return url.toString().replace(/\/+$/, "");
    }
    const managedHost = host.match(/^([a-z0-9-]+)\.api\.(.+)$/i);
    if (managedHost) {
        url.hostname = `studio-${managedHost[1]}.${managedHost[2]}`;
        return url.toString().replace(/\/+$/, "");
    }
    return normalized;
}

function sourceAdminCore(environment: Record<string, string>) {
    const supabaseUrl = normalizeUrl(environment.SUPABASE_URL || "");
    const projectRef = (environment.SUPACLOUD_PROJECT_REF || environment.X_PROJECT_REF || "").trim()
        || inferProjectRefFromSupabaseUrl(supabaseUrl);
    const explicitApiUrl = managementApiUrlCandidate(environment);
    const apiUrl = normalizeUrl(explicitApiUrl)
        || inferManagementApiUrlFromSupabaseUrl(supabaseUrl, projectRef)
        || normalizeUrl(environment.SUPACLOUD_HOST ? `http://${environment.SUPACLOUD_HOST}:9090` : "");
    const apiToken = environment.SUPACLOUD_API_TOKEN || environment.SUPABASE_SERVICE_ROLE_KEY || "";
    return { apiUrl, apiToken, projectRef, supabaseUrl };
}

function processEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
    return Object.fromEntries(SOURCE_ENVIRONMENT_KEYS.flatMap((key) => {
        const environmentValue = env[key];
        return environmentValue === undefined ? [] : [[key, environmentValue]];
    }));
}

function hasProcessContext(env: NodeJS.ProcessEnv): boolean {
    return ADMIN_CONTEXT_KEYS.some((key) => Object.hasOwn(env, key));
}

function completeAdminContext(environment: Record<string, string>): boolean {
    const adminCore = sourceAdminCore(environment);
    const hasApiContext = Boolean(adminCore.apiUrl && adminCore.apiToken);
    const hasSshContext = Boolean(environment.SUPACLOUD_HOST && environment.SUPACLOUD_SSH_HOST_FINGERPRINT);
    return hasApiContext || hasSshContext;
}

function storedToEnv(profile: StoredAdminProfile): Record<string, string> {
    return {
        SUPACLOUD_API_URL: profile.apiUrl,
        SUPACLOUD_API_TOKEN: profile.apiToken,
    };
}

export function findAdminProjectRoot(startDirectory: string, environmentName?: string): string {
    const initial = resolve(startDirectory);
    let directory = initial;
    while (true) {
        const environmentFile = environmentName ? `.env.supacloud.${environmentName}` : null;
        if (
            (environmentFile !== null && existsSync(join(directory, environmentFile)))
            || existsSync(join(directory, "supacloud.json"))
            || existsSync(join(directory, "supacloud.jsonc"))
        ) {
            return directory;
        }
        if (existsSync(join(directory, ".git"))) {
            return initial;
        }
        const parent = dirname(directory);
        if (parent === directory) return initial;
        directory = parent;
    }
}

function namedEnvironmentSource(
    env: NodeJS.ProcessEnv,
    cwd: string,
    selector: string,
    allowMissingEnvironment = false,
): ContextSource {
    const environment = normalizeEnvironmentName(selector);
    const path = resolve(cwd, `.env.supacloud.${selector}`);
    if (existsSync(path)) {
        const selectedEnvironment = readEnvFile(path, true);
        if (!selectedEnvironment.SUPACLOUD_ENV) {
            throw new Error(`SUPACLOUD_ENV is required in ${path}`);
        }
        if (normalizeEnvironmentName(selectedEnvironment.SUPACLOUD_ENV) !== environment) {
            throw new Error(`SUPACLOUD_ENV in ${path} does not match selector ${selector}`);
        }
        assertAdminFileContext(selectedEnvironment, path);
        return {
            environment: selectedEnvironment,
            kind: "named_env_file",
            path,
            environmentName: environment,
        };
    }

    const stored = findStoredAdminCredential(env, { environment, allowDefaultFallback: false });
    if (stored) {
        return {
            environment: storedToEnv(stored.profile),
            kind: "auth_store",
            path: stored.path,
            environmentName: environment,
        };
    }

    if (allowMissingEnvironment) {
        return {
            environment: {},
            kind: "none",
            path: null,
            environmentName: environment,
        };
    }

    // Preserve exact error message when no named env file or stored profile exists.
    readEnvFile(path, true);
    return {
        environment: {},
        kind: "none",
        path: null,
        environmentName: environment,
    };
}

function explicitEnvironmentSource(cwd: string, envFile: string): ContextSource {
    const path = resolve(cwd, envFile);
    const selectedEnvironment = readEnvFile(path, true);
    if (!selectedEnvironment.SUPACLOUD_ENV) throw new Error(`SUPACLOUD_ENV is required in ${path}`);
    assertAdminFileContext(selectedEnvironment, path);
    return {
        environment: selectedEnvironment,
        kind: "explicit_env_file",
        path,
        environmentName: normalizeEnvironmentName(selectedEnvironment.SUPACLOUD_ENV),
    };
}

function legacyEnvironmentSource(env: NodeJS.ProcessEnv, cwd: string): ContextSource {
    const path = resolve(cwd, ".env");
    const environment = readEnvFile(path, false);
    const environmentName = environment.SUPACLOUD_ENV
        ? normalizeEnvironmentName(environment.SUPACLOUD_ENV)
        : "";

    const rawExplicitUrl = managementApiUrlCandidate(environment);
    const safeApiUrl = normalizeUrl(rawExplicitUrl);
    const hasExplicitDotenvManagement = Boolean(
        safeApiUrl && environment.SUPACLOUD_API_TOKEN?.trim(),
    );
    if (!hasExplicitDotenvManagement && (!rawExplicitUrl || safeApiUrl)) {
        const stored = findStoredAdminCredential(env, {
            environment: environmentName || undefined,
            apiUrl: safeApiUrl || undefined,
            allowDefaultFallback: true,
        });
        if (stored) {
            const safeDotenv = Object.fromEntries(
                Object.entries(environment).filter(([key]) =>
                    !["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY", "SUPABASE_PUBLISHABLE_KEY"].includes(key),
                ),
            );
            return {
                environment: {
                    ...safeDotenv,
                    ...storedToEnv(stored.profile),
                    ...(safeApiUrl ? { SUPACLOUD_API_URL: safeApiUrl } : {}),
                },
                kind: "auth_store",
                path: stored.path,
                environmentName: environmentName || stored.profile.environment || "",
            };
        }
    }

    if (Object.keys(environment).length > 0) assertAdminFileContext(environment, path);

    return {
        environment,
        kind: Object.keys(environment).length ? "legacy_dotenv" : "none",
        path: existsSync(path) ? path : null,
        environmentName,
    };
}

function ambientContextSource(
    env: NodeJS.ProcessEnv,
    cwd: string,
    allowMissingEnvironment = false,
): ContextSource {
    const environment = processEnvironment(env);
    if (env.SUPACLOUD_ENV) {
        const environmentName = normalizeEnvironmentName(env.SUPACLOUD_ENV);
        if (completeAdminContext(environment)) {
            return processContextSource(environment, environmentName);
        }
        return namedEnvironmentSource(env, cwd, env.SUPACLOUD_ENV, allowMissingEnvironment);
    }
    if (hasProcessContext(env)) {
        const rawExplicitUrl = managementApiUrlCandidate(environment);
        const safeApiUrl = normalizeUrl(rawExplicitUrl);
        if (
            !environment.SUPACLOUD_API_TOKEN?.trim()
            && !environment.SUPABASE_SERVICE_ROLE_KEY?.trim()
            && (!rawExplicitUrl || safeApiUrl)
        ) {
            const stored = findStoredAdminCredential(env, {
                apiUrl: safeApiUrl || undefined,
                allowDefaultFallback: true,
            });
            if (stored) {
                return {
                    environment: {
                        ...storedToEnv(stored.profile),
                        ...environment,
                        SUPACLOUD_API_TOKEN: stored.profile.apiToken,
                        SUPACLOUD_API_URL: safeApiUrl || stored.profile.apiUrl,
                    },
                    kind: "auth_store",
                    path: stored.path,
                    environmentName: stored.profile.environment || "",
                };
            }
        }
        return processContextSource(environment, "");
    }
    return legacyEnvironmentSource(env, cwd);
}

function contextSource(
    env: NodeJS.ProcessEnv,
    cwd: string,
    selection: ContextSelection,
): ContextSource {
    if (selection.environmentName && selection.envFile) {
        throw new Error("Environment selectors are mutually exclusive");
    }
    if (selection.environmentName) {
        return namedEnvironmentSource(
            env,
            cwd,
            selection.environmentName,
            selection.allowMissingEnvironment === true,
        );
    }
    if (selection.envFile) return explicitEnvironmentSource(cwd, selection.envFile);
    return ambientContextSource(env, cwd, selection.allowMissingEnvironment === true);
}

function resolvedSshContext(environment: Record<string, string>) {
    const rawPort = environment.SUPACLOUD_SSH_PORT || "22";
    if (!/^\d+$/.test(rawPort)) {
        throw new Error("SUPACLOUD_SSH_PORT must be an integer between 1 and 65535");
    }
    const sshPort = Number(rawPort);
    if (!Number.isSafeInteger(sshPort) || sshPort < 1 || sshPort > 65_535) {
        throw new Error("SUPACLOUD_SSH_PORT must be an integer between 1 and 65535");
    }
    return {
        sshUser: environment.SUPACLOUD_SSH_USER || "root",
        sshPort,
        sshKey: environment.SUPACLOUD_SSH_KEY || resolve(homedir(), ".ssh", "id_rsa"),
        sshPass: environment.SUPACLOUD_SSH_PASS || "",
        sshHostFingerprint: environment.SUPACLOUD_SSH_HOST_FINGERPRINT || "",
    };
}

export function resolveSupaCloudContext(
    env: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd(),
    selection: ContextSelection = {},
): ResolvedContext {
    const source = contextSource(env, cwd, selection);
    const adminCore = sourceAdminCore(source.environment);
    let host = source.environment.SUPACLOUD_HOST || hostFromUrl(adminCore.apiUrl || adminCore.supabaseUrl);
    let ssh = resolvedSshContext(source.environment);
    let resolvedKind = source.kind;
    let resolvedPath = source.path;
    let resolvedEnvironment = source.environmentName;

    if (!selection.envFile && !source.environment.SUPACLOUD_HOST && !ssh.sshHostFingerprint) {
        const storedHost = findStoredAdminHost(env, {
            environment: resolvedEnvironment || selection.environmentName || undefined,
            allowDefaultFallback: true,
        });
        if (storedHost) {
            host = storedHost.profile.host;
            ssh = {
                sshUser: storedHost.profile.sshUser,
                sshPort: storedHost.profile.sshPort,
                sshKey: storedHost.profile.sshKey || ssh.sshKey,
                sshPass: ssh.sshPass,
                sshHostFingerprint: storedHost.profile.sshHostFingerprint,
            };
            if (!resolvedEnvironment && storedHost.profile.environment) {
                resolvedEnvironment = storedHost.profile.environment;
            }
            if (resolvedKind === "none") {
                resolvedKind = "auth_store";
                resolvedPath = storedHost.path;
            }
        }
    }

    return {
        host,
        ...ssh,
        apiUrl: adminCore.apiUrl,
        apiToken: adminCore.apiToken,
        projectRef: adminCore.projectRef,
        readOnly: env.SUPACLOUD_READ_ONLY === "true"
            || source.environment.SUPACLOUD_READ_ONLY === "true",
        environment: resolvedEnvironment,
        production: resolvedEnvironment === "production",
        inferredSupabaseUrl: adminCore.supabaseUrl,
        inferredServiceRoleKey: source.environment.SUPABASE_SERVICE_ROLE_KEY || "",
        source: resolvedKind,
        sourcePath: resolvedPath,
    };
}
