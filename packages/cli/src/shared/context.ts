import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { findStoredCredential, resolveAuthConfigDir, type StoredCredentialProfile } from "./auth-store";
import { normalizeEnvironmentName } from "./global-options";
import { findProjectConfigFile, parseJsonc } from "./jsonc";
import { isProxyConfigKey, resolveContextProxyConfig } from "./transports/proxy";

export type ContextSourceKind =
    | "process_env"
    | "named_env_file"
    | "explicit_env_file"
    | "project_config"
    | "auth_store"
    | "none";
export type ContextCredentialScope = "management" | "project_application" | "incomplete";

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
    apiUrl: string;
    apiToken: string;
    projectRef: string;
    readOnly: boolean;
    environment: string;
    production: boolean;
    inferredSupabaseUrl: string;
    inferredServiceRoleKey: string;
    credentialScope: ContextCredentialScope;
    source: ContextSourceKind;
    sourcePath: string | null;
    environmentVariables: Readonly<Record<string, string>>;
    applicationId: string;
    applicationEnvironmentId: string;
    applicationConfigurationPath: string;
    applicationConfigurationId: string;
    applicationManifestPath: string;
    insecureTls: boolean;
    proxyUrl?: string;
    httpsProxyUrl?: string;
    httpProxyUrl?: string;
    noProxy?: string;
}

interface ContextSource {
    values: Record<string, string>;
    kind: ContextSourceKind;
    path: string | null;
    environment: string;
}

interface ParsedProjectConfig {
    path: string;
    defaultEnvironment: string;
    topLevel: Record<string, string>;
    environments: Record<string, Record<string, string>>;
    declaredEnvironments: string[];
}

const CORE_CONTEXT_KEYS = [
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPACLOUD_API_URL",
    "SUPACLOUD_API_TOKEN",
    "SUPACLOUD_PROJECT_REF",
    "SUPACLOUD_HOST",
    "SUPACLOUD_APPLICATION_ID",
    "SUPACLOUD_APPLICATION_ENVIRONMENT_ID",
    "SUPACLOUD_APPLICATION_CONFIGURATION_PATH",
    "SUPACLOUD_APPLICATION_CONFIGURATION_ID",
    "SUPACLOUD_APPLICATION_MANIFEST_PATH",
] as const;

const PUBLIC_CONFIG_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const SECRET_CONFIG_KEY = /(?:PASSWORD|PASS|SECRET|TOKEN|PRIVATE|CREDENTIAL|AUTHORIZATION|COOKIE|SESSION|DATABASE_URL|CONNECTION_STRING|DSN)/i;
const PLATFORM_CONFIG_KEY = /^(?:SUPACLOUD|SUPABASE)_(?:API|PROJECT|ENV|HOST|SSH|APPLICATION|SERVICE_ROLE|ACCESS|URL|READ_ONLY|TLS|ANON|PUBLISHABLE|PROXY|NO_PROXY)/;

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseEnvFile(contents: string): Record<string, string> {
    const parsed = parseEnv(contents);
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string") {
            values[key] = value;
        }
    }
    return values;
}

function safeNormalizeEnvironment(candidate: unknown): string {
    if (typeof candidate !== "string" || !candidate.trim()) return "";
    try {
        return normalizeEnvironmentName(candidate.trim());
    } catch {
        return "";
    }
}

function collectSafePublicVars(candidate: unknown): Record<string, string> {
    if (!isRecord(candidate)) return {};
    const vars: Record<string, string> = {};
    for (const [key, value] of Object.entries(candidate)) {
        if (typeof value !== "string") continue;
        if (!PUBLIC_CONFIG_KEY_PATTERN.test(key)) continue;
        if (SECRET_CONFIG_KEY.test(key) || PLATFORM_CONFIG_KEY.test(key) || isProxyConfigKey(key)) continue;
        vars[key] = value;
    }
    return vars;
}

function extractMappedFields(
    source: Record<string, unknown>,
    mappings: Record<string, string>,
): Record<string, string> {
    const output: Record<string, string> = {};
    for (const [sourceKey, targetKey] of Object.entries(mappings)) {
        const raw = source[sourceKey];
        if (typeof raw === "string" && raw.trim()) {
            output[targetKey] = raw.trim();
        }
    }
    return output;
}

function readSupaCloudProjectConfig(cwd: string): ParsedProjectConfig | null {
    const path = findProjectConfigFile(cwd);
    if (!path) return null;
    try {
        const parsed = parseJsonc(readFileSync(path, "utf8"));
        if (!isRecord(parsed)) return null;

        const context = isRecord(parsed.context) ? parsed.context : {};
        const application = isRecord(parsed.application) ? parsed.application : {};
        const defaultEnvironment = safeNormalizeEnvironment(
            parsed.default_environment ?? context.default_environment,
        );

        const topLevel: Record<string, string> = {
            ...collectSafePublicVars(parsed.vars),
            ...extractMappedFields(parsed, {
                api_url: "SUPACLOUD_API_URL",
                project_ref: "SUPACLOUD_PROJECT_REF",
            }),
            ...extractMappedFields(context, {
                api_url: "SUPACLOUD_API_URL",
                project_ref: "SUPACLOUD_PROJECT_REF",
            }),
            ...extractMappedFields(application, {
                id: "SUPACLOUD_APPLICATION_ID",
                environmentId: "SUPACLOUD_APPLICATION_ENVIRONMENT_ID",
                configurationPath: "SUPACLOUD_APPLICATION_CONFIGURATION_PATH",
                configurationId: "SUPACLOUD_APPLICATION_CONFIGURATION_ID",
                manifestPath: "SUPACLOUD_APPLICATION_MANIFEST_PATH",
            }),
        };

        const environments: Record<string, Record<string, string>> = {};
        const declaredEnvironments: string[] = [];
        const rawEnvironments = isRecord(context.environments) ? context.environments : {};
        for (const [rawEnvName, rawEnvValue] of Object.entries(rawEnvironments)) {
            const envName = safeNormalizeEnvironment(rawEnvName);
            if (!envName || !isRecord(rawEnvValue)) continue;
            declaredEnvironments.push(envName);
            environments[envName] = {
                ...collectSafePublicVars(rawEnvValue.public),
                ...extractMappedFields(rawEnvValue, {
                    api_url: "SUPACLOUD_API_URL",
                    project_ref: "SUPACLOUD_PROJECT_REF",
                    application_id: "SUPACLOUD_APPLICATION_ID",
                    environment_id: "SUPACLOUD_APPLICATION_ENVIRONMENT_ID",
                }),
            };
        }

        return {
            path,
            defaultEnvironment,
            topLevel,
            environments,
            declaredEnvironments,
        };
    } catch {
        return null;
    }
}

function projectConfigValuesForEnvironment(
    config: ParsedProjectConfig | null,
    environment: string,
): Record<string, string> {
    if (!config) return {};
    const envValues = environment ? (config.environments[environment] ?? {}) : {};
    return { ...config.topLevel, ...envValues };
}

function inferDefaultEnvironment(config: ParsedProjectConfig | null): string {
    if (!config) return "";
    if (config.defaultEnvironment) return config.defaultEnvironment;
    if (config.declaredEnvironments.length === 1 && config.declaredEnvironments[0] !== "production") {
        return config.declaredEnvironments[0];
    }
    return "";
}

export function findProjectRoot(startDirectory: string, environmentName?: string): string {
    const initial = resolve(startDirectory);
    let directory = initial;
    while (true) {
        const environmentFile = environmentName ? `.env.supacloud.${environmentName}` : null;
        if (
            findProjectConfigFile(directory) !== null
            || existsSync(join(directory, "supacloud.config.ts"))
            || (environmentFile !== null && existsSync(join(directory, environmentFile)))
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

export function expandEnvFilePath(
    cwd: string,
    envFile: string,
    env: NodeJS.ProcessEnv = process.env,
): string {
    const trimmed = envFile.trim();
    if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
        const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
        const suffix = trimmed.slice(1).replace(/^[/\\]+/, "");
        return suffix ? resolve(home, suffix) : resolve(home);
    }
    return resolve(cwd, trimmed);
}

function unexpandedEnvFileHint(rawInput: string | undefined): string {
    const trimmed = (rawInput ?? "").trim();
    if (!trimmed) return "";
    if (/^f["']?\{/i.test(trimmed)
        || /\{HOME\}/i.test(trimmed)
        || /\$\{?HOME\b/i.test(trimmed)
        || /%USERPROFILE%/i.test(trimmed)) {
        return ` (detected unexpanded path template '${trimmed}'; use "$HOME/..." in shell or place named profiles under ~/.config/supacloud/profiles/<project>/<env>.env and pass --env <env>)`;
    }
    return "";
}

export function projectProfileSlug(cwd: string): string | null {
    const slug = basename(resolve(cwd));
    return /^[A-Za-z0-9._-]+$/.test(slug) && slug !== "." && slug !== ".." ? slug : null;
}

export function findExternalEnvironmentProfile(
    env: NodeJS.ProcessEnv,
    cwd: string,
    selector: string,
): string | null {
    const configDir = resolveAuthConfigDir(env);
    if (!configDir) return null;
    const environment = normalizeEnvironmentName(selector);
    const slug = projectProfileSlug(cwd);
    const candidates: string[] = [];
    if (slug) {
        const projectProfilesDir = join(configDir, "profiles", slug);
        candidates.push(
            join(projectProfilesDir, `${selector}.env`),
            join(projectProfilesDir, `${environment}.env`),
            join(projectProfilesDir, `.env.supacloud.${selector}`),
            join(projectProfilesDir, `.env.supacloud.${environment}`),
        );
    }
    const sharedProfilesDir = join(configDir, "profiles");
    candidates.push(
        join(sharedProfilesDir, `${selector}.env`),
        join(sharedProfilesDir, `${environment}.env`),
    );
    const seen = new Set<string>();
    for (const candidate of candidates) {
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        if (existsSync(candidate)) return candidate;
    }
    return null;
}

function readEnvFile(path: string, required: boolean, rawInput?: string): Record<string, string> {
    if (!existsSync(path)) {
        if (required) {
            throw new Error(`SupaCloud environment file not found: ${path}${unexpandedEnvFileHint(rawInput)}`);
        }
        return {};
    }
    try {
        return parseEnvFile(readFileSync(path, "utf8"));
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to read SupaCloud environment file ${path}: ${message}`);
    }
}

export function canonicalApiOrigin(value: string): string {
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
    } catch (error: unknown) {
        if (error instanceof TypeError) return "";
        throw error;
    }
}

function hostFromUrl(value: string): string {
    return value ? new URL(value).hostname : "";
}

function inferProjectRefFromSupabaseUrl(value: string): string {
    if (!value) return "";
    return new URL(value).hostname.match(/^([a-z0-9-]+)\.api\./i)?.[1] ?? "";
}

function inferManagementApiUrlFromSupabaseUrl(value: string, projectRef = ""): string {
    if (!value) return "";
    const url = new URL(value);
    const host = url.hostname;
    if (host.startsWith("api.")) {
        url.hostname = `studio.${host.slice("api.".length)}`;
        return url.origin;
    }

    const ref = projectRef.trim();
    if (ref && host.startsWith(`${ref}.api.`)) {
        url.hostname = `studio-${ref}.${host.slice(`${ref}.api.`.length)}`;
        return url.origin;
    }

    const managedHost = host.match(/^([a-z0-9-]+)\.api\.(.+)$/i);
    if (!managedHost) return "";
    url.hostname = `studio-${managedHost[1]}.${managedHost[2]}`;
    return url.origin;
}

function sourceCredentialScope(
    values: Record<string, string>,
    explicitApiUrl: string,
    supabaseUrl: string,
): ContextCredentialScope {
    const hasManagementContext = Boolean(
        explicitApiUrl.trim() || values.SUPACLOUD_API_TOKEN?.trim() || values.SUPACLOUD_HOST?.trim(),
    );
    if (hasManagementContext) return "management";
    return supabaseUrl || values.SUPABASE_SERVICE_ROLE_KEY?.trim()
        ? "project_application"
        : "incomplete";
}

function sourceProjectCore(values: Record<string, string>) {
    const supabaseUrl = canonicalApiOrigin(values.SUPABASE_URL || "");
    const projectRef = (values.SUPACLOUD_PROJECT_REF || "").trim()
        || inferProjectRefFromSupabaseUrl(supabaseUrl);
    const explicitApiUrl = values.SUPACLOUD_API_URL || "";
    const credentialScope = sourceCredentialScope(values, explicitApiUrl, supabaseUrl);
    const managementUrl = explicitApiUrl
        || (credentialScope === "management" ? inferManagementApiUrlFromSupabaseUrl(supabaseUrl, projectRef) : "")
        || (values.SUPACLOUD_HOST ? `http://${values.SUPACLOUD_HOST}:9090` : "");
    const apiUrl = credentialScope === "management" ? canonicalApiOrigin(managementUrl) : "";
    const apiToken = credentialScope === "management" ? values.SUPACLOUD_API_TOKEN || "" : "";
    return { apiUrl, apiToken, projectRef, supabaseUrl, credentialScope };
}

function processValues(env: NodeJS.ProcessEnv): Record<string, string> {
    return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

function hasProcessContext(env: NodeJS.ProcessEnv): boolean {
    return CORE_CONTEXT_KEYS.some((key) => Object.hasOwn(env, key));
}

function completeProjectContext(values: Record<string, string>): boolean {
    const core = sourceProjectCore(values);
    if (core.credentialScope === "project_application") {
        return Boolean(
            core.supabaseUrl
            && values.SUPABASE_SERVICE_ROLE_KEY?.trim()
            && core.projectRef,
        );
    }
    return Boolean(core.apiUrl && core.apiToken && core.projectRef);
}

function parseInsecureTls(values: Record<string, string>): boolean {
    const value = values.SUPACLOUD_TLS_VERIFY?.trim().toLowerCase();
    if (value === undefined) return true;
    if (["1", "true", "yes", "on"].includes(value)) return false;
    if (["0", "false", "no", "off"].includes(value)) return true;
    throw new Error("SUPACLOUD_TLS_VERIFY must be a boolean (true or false)");
}

function storedToEnv(profile: StoredCredentialProfile): Record<string, string> {
    return {
        SUPACLOUD_API_URL: profile.apiUrl,
        SUPACLOUD_API_TOKEN: profile.apiToken,
        ...(profile.projectRef ? { SUPACLOUD_PROJECT_REF: profile.projectRef } : {}),
    };
}

function namedEnvironmentSourceFromPath(path: string, selector: string): ContextSource {
    const environment = normalizeEnvironmentName(selector);
    const values = readEnvFile(path, true);
    if (values.SUPACLOUD_ENV && normalizeEnvironmentName(values.SUPACLOUD_ENV) !== environment) {
        throw new Error(`SUPACLOUD_ENV in ${path} does not match selector ${selector}`);
    }
    return { values, kind: "named_env_file", path, environment };
}

function namedEnvironmentSource(cwd: string, selector: string): ContextSource {
    return namedEnvironmentSourceFromPath(resolve(cwd, `.env.supacloud.${selector}`), selector);
}

function explicitEnvironmentSource(
    cwd: string,
    envFile: string,
    env: NodeJS.ProcessEnv = process.env,
): ContextSource {
    const path = expandEnvFilePath(cwd, envFile, env);
    const values = readEnvFile(path, true, envFile);
    if (!values.SUPACLOUD_ENV) throw new Error(`SUPACLOUD_ENV is required in ${path}`);
    return {
        values,
        kind: "explicit_env_file",
        path,
        environment: normalizeEnvironmentName(values.SUPACLOUD_ENV),
    };
}

function mergeNamedSourceWithStoredCredentials(
    source: ContextSource,
    configValues: Record<string, string>,
    environment: string,
    env: NodeJS.ProcessEnv,
): ContextSource {
    const merged = { ...configValues, ...source.values };
    if (!merged.SUPACLOUD_API_TOKEN?.trim()) {
        const stored = findStoredCredential(env, {
            environment,
            apiUrl: merged.SUPACLOUD_API_URL,
            projectRef: merged.SUPACLOUD_PROJECT_REF,
        });
        if (stored) {
            return {
                ...source,
                values: { ...storedToEnv(stored.profile), ...merged, SUPACLOUD_API_TOKEN: stored.profile.apiToken },
            };
        }
    }
    return { ...source, values: merged };
}

function resolveSelectedEnvironment(
    env: NodeJS.ProcessEnv,
    cwd: string,
    projectConfig: ParsedProjectConfig | null,
    selector: string,
    allowMissingEnvironment = false,
): ContextSource {
    const environment = normalizeEnvironmentName(selector);
    const filePath = resolve(cwd, `.env.supacloud.${selector}`);
    const configValues = projectConfigValuesForEnvironment(projectConfig, environment);
    const hasConfigEnvironment = Boolean(projectConfig && Object.hasOwn(projectConfig.environments, environment));

    if (existsSync(filePath)) {
        return mergeNamedSourceWithStoredCredentials(
            namedEnvironmentSource(cwd, selector),
            configValues,
            environment,
            env,
        );
    }

    const externalPath = findExternalEnvironmentProfile(env, cwd, selector);
    if (externalPath) {
        return mergeNamedSourceWithStoredCredentials(
            namedEnvironmentSourceFromPath(externalPath, selector),
            configValues,
            environment,
            env,
        );
    }

    if (hasConfigEnvironment && projectConfig) {
        const stored = findStoredCredential(env, {
            environment,
            apiUrl: configValues.SUPACLOUD_API_URL,
            projectRef: configValues.SUPACLOUD_PROJECT_REF,
        });
        const values = stored
            ? { ...storedToEnv(stored.profile), ...configValues, SUPACLOUD_API_TOKEN: stored.profile.apiToken }
            : configValues;
        return { values, kind: "project_config", path: projectConfig.path, environment };
    }

    const stored = findStoredCredential(env, { environment, allowDefaultFallback: false });
    if (stored) {
        return {
            values: { ...configValues, ...storedToEnv(stored.profile) },
            kind: "auth_store",
            path: stored.path,
            environment,
        };
    }

    if (allowMissingEnvironment) {
        return {
            values: configValues,
            kind: Object.keys(configValues).length ? "project_config" : "none",
            path: Object.keys(configValues).length && projectConfig ? projectConfig.path : null,
            environment,
        };
    }

    return namedEnvironmentSource(cwd, selector);
}

function contextSource(env: NodeJS.ProcessEnv, cwd: string, selection: ContextSelection): ContextSource {
    if (selection.environmentName && selection.envFile) throw new Error("Environment selectors are mutually exclusive");
    const projectConfig = readSupaCloudProjectConfig(cwd);

    if (selection.environmentName) {
        return resolveSelectedEnvironment(
            env,
            cwd,
            projectConfig,
            selection.environmentName,
            selection.allowMissingEnvironment === true,
        );
    }

    if (selection.envFile) {
        const source = explicitEnvironmentSource(cwd, selection.envFile, env);
        return {
            ...source,
            values: { ...projectConfigValuesForEnvironment(projectConfig, source.environment), ...source.values },
        };
    }

    if (env.SUPACLOUD_ENV) {
        const environment = normalizeEnvironmentName(env.SUPACLOUD_ENV);
        const configValues = projectConfigValuesForEnvironment(projectConfig, environment);
        const values = { ...configValues, ...processValues(env) };
        if (completeProjectContext(values)) {
            return { values, kind: "process_env", path: null, environment };
        }
        return resolveSelectedEnvironment(
            env,
            cwd,
            projectConfig,
            env.SUPACLOUD_ENV,
            selection.allowMissingEnvironment === true,
        );
    }

    if (hasProcessContext(env)) {
        const rawProcess = processValues(env);
        const defaultEnv = projectConfig ? inferDefaultEnvironment(projectConfig) : "";
        const configValues = projectConfig ? projectConfigValuesForEnvironment(projectConfig, defaultEnv) : {};
        const processOrigin = canonicalApiOrigin(rawProcess.SUPACLOUD_API_URL || "");
        const configOrigin = canonicalApiOrigin(configValues.SUPACLOUD_API_URL || "");
        const safeConfigValues = processOrigin && configOrigin && processOrigin !== configOrigin
            ? {}
            : configValues;
        const merged = projectConfig ? { ...safeConfigValues, ...rawProcess } : rawProcess;
        if (!merged.SUPACLOUD_API_TOKEN?.trim() && !rawProcess.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
            const requestedApiUrl = merged.SUPACLOUD_API_URL?.trim() || "";
            const safeApiUrl = canonicalApiOrigin(requestedApiUrl);
            if (!requestedApiUrl || safeApiUrl) {
                const stored = findStoredCredential(env, {
                    environment: defaultEnv || undefined,
                    apiUrl: safeApiUrl || undefined,
                    projectRef: (merged.SUPACLOUD_PROJECT_REF || "").trim() || undefined,
                    allowDefaultFallback: true,
                });
                if (stored) {
                    return {
                        values: {
                            ...storedToEnv(stored.profile),
                            ...merged,
                            SUPACLOUD_API_TOKEN: stored.profile.apiToken,
                            SUPACLOUD_API_URL: safeApiUrl || stored.profile.apiUrl,
                        },
                        kind: "auth_store",
                        path: stored.path,
                        environment: defaultEnv,
                    };
                }
            }
        }
        if (!projectConfig) {
            return { values: rawProcess, kind: "process_env", path: null, environment: "" };
        }
        return {
            values: merged,
            kind: "process_env",
            path: null,
            environment: defaultEnv,
        };
    }

    if (projectConfig) {
        const defaultEnv = inferDefaultEnvironment(projectConfig);
        const configValues = projectConfigValuesForEnvironment(projectConfig, defaultEnv);
        const worktreeNamedPath = defaultEnv ? resolve(cwd, `.env.supacloud.${defaultEnv}`) : "";
        const namedPath = worktreeNamedPath && existsSync(worktreeNamedPath)
            ? worktreeNamedPath
            : (defaultEnv ? (findExternalEnvironmentProfile(env, cwd, defaultEnv) ?? "") : "");
        const hasNamedFile = Boolean(namedPath && existsSync(namedPath));
        const fileValues = hasNamedFile ? readEnvFile(namedPath, false) : {};
        const targetApiUrl = fileValues.SUPACLOUD_API_URL || configValues.SUPACLOUD_API_URL;
        const targetProjectRef = fileValues.SUPACLOUD_PROJECT_REF || configValues.SUPACLOUD_PROJECT_REF;
        const stored = !fileValues.SUPACLOUD_API_TOKEN?.trim()
            ? findStoredCredential(env, {
                environment: defaultEnv || undefined,
                apiUrl: targetApiUrl,
                projectRef: targetProjectRef,
                allowDefaultFallback: true,
            })
            : null;
        const hasProjectConnection = hasNamedFile
            || Boolean(stored)
            || Boolean(configValues.SUPACLOUD_API_URL)
            || Boolean(configValues.SUPACLOUD_PROJECT_REF);
        if (hasProjectConnection) {
            const merged = {
                ...(stored ? storedToEnv(stored.profile) : {}),
                ...configValues,
                ...fileValues,
                ...(stored && !fileValues.SUPACLOUD_API_TOKEN?.trim()
                    ? { SUPACLOUD_API_TOKEN: stored.profile.apiToken }
                    : {}),
            };
            const kind: ContextSourceKind = hasNamedFile
                ? "named_env_file"
                : (Object.keys(configValues).length === 0 && stored ? "auth_store" : "project_config");
            const path = hasNamedFile
                ? namedPath
                : (kind === "auth_store" && stored ? stored.path : projectConfig.path);
            return {
                values: merged,
                kind,
                path,
                environment: defaultEnv,
            };
        }
    }

    const fallbackProjectEnv = inferDefaultEnvironment(projectConfig);
    const projectDefaults = projectConfigValuesForEnvironment(projectConfig, fallbackProjectEnv);
    const stored = findStoredCredential(env, {
        environment: fallbackProjectEnv || undefined,
        allowDefaultFallback: true,
    });
    if (stored) {
        return {
            values: {
                ...projectDefaults,
                ...storedToEnv(stored.profile),
            },
            kind: "auth_store",
            path: stored.path,
            environment: fallbackProjectEnv,
        };
    }
    return {
        values: projectDefaults,
        kind: "none",
        path: null,
        environment: fallbackProjectEnv,
    };
}

export function resolveSupaCloudContext(
    env: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd(),
    selection: ContextSelection = {},
): ResolvedContext {
    const source = contextSource(env, cwd, selection);
    const core = sourceProjectCore(source.values);
    const host = source.values.SUPACLOUD_HOST || hostFromUrl(core.apiUrl || core.supabaseUrl);
    const readOnly = env.SUPACLOUD_READ_ONLY === "true" || source.values.SUPACLOUD_READ_ONLY === "true";
    const insecureTls = parseInsecureTls(source.values);
    const proxy = resolveContextProxyConfig(source.values, env);

    return {
        host,
        sshUser: env.SUPACLOUD_SSH_USER ?? "root",
        sshPort: parseInt(env.SUPACLOUD_SSH_PORT ?? "22", 10),
        sshKey: env.SUPACLOUD_SSH_KEY ?? resolve(homedir(), ".ssh", "id_rsa"),
        sshPass: env.SUPACLOUD_SSH_PASS ?? "",
        apiUrl: core.apiUrl,
        apiToken: core.apiToken,
        projectRef: core.projectRef,
        readOnly,
        environment: source.environment,
        production: source.environment === "prod" || source.environment === "production",
        inferredSupabaseUrl: core.supabaseUrl,
        inferredServiceRoleKey: source.values.SUPABASE_SERVICE_ROLE_KEY || "",
        credentialScope: core.credentialScope,
        source: source.kind,
        sourcePath: source.path,
        environmentVariables: source.values,
        applicationId: source.values.SUPACLOUD_APPLICATION_ID?.trim() || "",
        applicationEnvironmentId: source.values.SUPACLOUD_APPLICATION_ENVIRONMENT_ID?.trim() || source.environment,
        applicationConfigurationPath: source.values.SUPACLOUD_APPLICATION_CONFIGURATION_PATH?.trim() || "",
        applicationConfigurationId: source.values.SUPACLOUD_APPLICATION_CONFIGURATION_ID?.trim() || "",
        applicationManifestPath: source.values.SUPACLOUD_APPLICATION_MANIFEST_PATH?.trim() || "",
        insecureTls,
        proxyUrl: proxy.proxyUrl,
        httpsProxyUrl: proxy.httpsProxyUrl,
        httpProxyUrl: proxy.httpProxyUrl,
        noProxy: proxy.noProxy,
    };
}
