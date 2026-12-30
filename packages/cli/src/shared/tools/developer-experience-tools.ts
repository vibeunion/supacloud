import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { ApplicationIdSchema } from "@supacloud/delivery";
import { resolveAuthConfigDir, saveAuthProfile } from "../auth-store";
import {
    canonicalApiOrigin,
    projectProfileSlug,
    resolveSupaCloudContext,
    type ContextCredentialScope,
    type ContextSourceKind,
    type ResolvedContext,
} from "../context";
import { isProxyConfigKey } from "../transports/proxy";
import { normalizeEnvironmentName } from "../global-options";
import { findProjectConfigFile, parseJsonc, updateTopLevelJsoncStringField, upsertTopLevelJsoncObjectField } from "../jsonc";
import { parseDotEnv } from "../local-vars";
import { optional, stringEnum } from "../schema";
import type { ToolSchema } from "../schema";
import { registerTool, type ToolResult, type ToolServer } from "../tool-server";
import type { HttpTransport } from "../transports/http";
import { environmentSyncSchema, syncEnvironmentProfile } from "./configuration-tools";

export interface InitRequest {
    root?: string;
    format?: "text" | "json";
}

interface EnvironmentRequest {
    action: "list" | "check" | "sync" | "pull" | "use" | "migrate";
    root?: string;
    environment?: string;
    write?: boolean;
    ref?: string;
    output?: string;
    dev_vars?: boolean;
    prefix?: string;
    include_dotenv?: boolean;
    format?: "text" | "json";
}

export interface DeveloperExperienceOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    activeContext?: ResolvedContext;
    http?: HttpTransport;
    getHttp?: () => HttpTransport | undefined;
}

interface PackageManifest {
    scripts?: Record<string, unknown>;
    dependencies?: Record<string, unknown>;
    devDependencies?: Record<string, unknown>;
}

interface EnvironmentProfile {
    name: string;
    path: string;
    source: "named_env_file" | "project_config";
    topLevel?: boolean;
}

interface EnvironmentReport {
    name: string;
    path: string;
    environment: string | null;
    production: boolean;
    source: ContextSourceKind | "invalid";
    credentialScope: ContextCredentialScope;
    projectRef: string | null;
    statusReady: boolean;
    statusMissing: string[];
    deployReady: boolean;
    deployMissing: string[];
    hasApiToken: boolean;
    hasServiceRoleKey: boolean;
    error: string | null;
}

export const initToolSchema: ToolSchema = {
    root: optional(Type.String(), "Project directory to initialize (default: current directory)"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

export const environmentToolSchema: ToolSchema = {
    ...environmentSyncSchema,
    root: optional(Type.String(), "Project directory containing supacloud.json or .env.supacloud.* files"),
    ref: optional(Type.String(), "[pull] Project ref override (defaults to linked project)"),
    output: optional(Type.String(), "[pull] Target env file path (default: .env.local or .dev.vars)"),
    dev_vars: optional(Type.Boolean(), "[pull] Write pulled public variables into .dev.vars instead of .env.local"),
    prefix: optional(Type.String(), "[pull] Additional public variable prefix (e.g. VITE_, NEXT_PUBLIC_, PUBLIC_)"),
    include_dotenv: optional(Type.Boolean(), "[migrate] Also inspect legacy .env in the project directory"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

const SECRET_KEY = /(?:PASSWORD|PASS|SECRET|TOKEN|PRIVATE|CREDENTIAL|AUTHORIZATION|COOKIE|SESSION|DATABASE_URL|CONNECTION_STRING|DSN)/i;
const PLATFORM_KEY = /^(?:SUPACLOUD|SUPABASE)_(?:API|PROJECT|ENV|HOST|SSH|APPLICATION|SERVICE_ROLE|ACCESS|URL|READ_ONLY|TLS|ANON|PUBLISHABLE)/;
const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const TEST_PROFILE = [
    "SUPACLOUD_ENV=test",
    "SUPACLOUD_API_URL=https://management.test.example.com",
    "SUPACLOUD_API_TOKEN=<test-management-api-token>",
    "SUPACLOUD_PROJECT_REF=<test-project-ref>",
    "# Optional for executable application delivery: SUPACLOUD_APPLICATION_ID=<application-id>",
    "",
].join("\n");

const PRODUCTION_PROFILE = [
    "SUPACLOUD_ENV=production",
    "SUPACLOUD_API_URL=https://management.example.com",
    "SUPACLOUD_API_TOKEN=<production-management-api-token>",
    "SUPACLOUD_PROJECT_REF=<production-project-ref>",
    "# Optional for executable application delivery: SUPACLOUD_APPLICATION_ID=<application-id>",
    "",
].join("\n");

function textResult(text: string, isError = false): ToolResult {
    return { isError, content: [{ type: "text", text }] };
}

function jsonResult(value: unknown, isError = false): ToolResult {
    return textResult(JSON.stringify(value, null, 2), isError);
}

function record(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function packageDependencies(manifest: PackageManifest): Set<string> {
    return new Set([
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.devDependencies ?? {}),
    ]);
}

function outputDirectoryFor(manifest: PackageManifest): string {
    const dependencies = packageDependencies(manifest);
    if (dependencies.has("next")) return "out";
    if (dependencies.has("@sveltejs/kit") || dependencies.has("svelte")) return "build";
    return "dist";
}

function detectPublicEnvPrefix(manifest: PackageManifest): string | null {
    const dependencies = packageDependencies(manifest);
    if (dependencies.has("next")) return "NEXT_PUBLIC_";
    if (dependencies.has("@sveltejs/kit") || dependencies.has("svelte")) return "PUBLIC_";
    if (dependencies.has("vite")) return "VITE_";
    return null;
}

async function readPackageManifest(root: string): Promise<PackageManifest> {
    const path = join(root, "package.json");
    if (!existsSync(path)) return {};
    try {
        const parsed = JSON.parse(await readFile(path, "utf8"));
        const value = record(parsed);
        if (!value) throw new Error("package.json must contain an object");
        const scripts = record(value.scripts);
        const dependencies = record(value.dependencies);
        const devDependencies = record(value.devDependencies);
        return {
            scripts: scripts ?? undefined,
            dependencies: dependencies ?? undefined,
            devDependencies: devDependencies ?? undefined,
        };
    } catch (error) {
        throw new Error(`Invalid package.json: ${error instanceof Error ? error.message : String(error)}`);
    }
}

async function readProjectConfigRecord(root: string): Promise<{ path: string | null; config: Record<string, unknown> }> {
    const path = findProjectConfigFile(root);
    if (!path) return { path: null, config: {} };
    try {
        const parsed = parseJsonc(await readFile(path, "utf8"));
        const value = record(parsed);
        return { path, config: value ?? {} };
    } catch {
        return { path, config: {} };
    }
}

async function writeNewFile(path: string, content: string): Promise<boolean> {
    try {
        await writeFile(path, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
        throw error;
    }
}

async function ensureGitignore(root: string, extraEntries: string[] = []): Promise<boolean> {
    const path = join(root, ".gitignore");
    const existing = existsSync(path) ? await readFile(path, "utf8") : "";
    const required = [".env.supacloud.*", "!.env.supacloud.*.example", ".dev.vars", ".env.local", ...extraEntries];
    const lines = existing.split(/\r?\n/);
    const missing = [...new Set(required)].filter((entry) => !lines.includes(entry));
    if (missing.length === 0) return false;
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? `${existing}\n` : existing;
    await writeFile(path, `${prefix}${missing.join("\n")}\n`, "utf8");
    return true;
}

export async function initializeProject(request: InitRequest, options: DeveloperExperienceOptions = {}): Promise<ToolResult> {
    const root = resolve(request.root || options.cwd || process.cwd());
    await mkdir(root, { recursive: true });

    const manifest = await readPackageManifest(root);
    const hasBuildScript = typeof manifest.scripts?.build === "string" && Boolean(manifest.scripts.build.trim());
    const outputDirectory = outputDirectoryFor(manifest);
    const frontendDefaults = {
        root: ".",
        outputDirectory,
    };
    const created: string[] = [];

    const existingConfig = findProjectConfigFile(root);
    if (existingConfig) {
        let parsedExisting: Record<string, unknown> | null = null;
        try {
            parsedExisting = record(parseJsonc(await readFile(existingConfig, "utf8")));
        } catch {
            parsedExisting = null;
        }
        const canAddFrontendToLinkedContext = Boolean(
            parsedExisting
            && record(parsedExisting.context)
            && parsedExisting.frontend === undefined
            && parsedExisting.application === undefined
            && parsedExisting.targets === undefined,
        );
        if (!canAddFrontendToLinkedContext || !parsedExisting) {
            throw new Error(`${existingConfig} already exists in ${root}; init never overwrites project configuration`);
        }
        if (existingConfig.endsWith(".jsonc")) {
            const currentContent = await readFile(existingConfig, "utf8");
            const nextContent = upsertTopLevelJsoncObjectField(currentContent, "frontend", frontendDefaults);
            await writeFile(existingConfig, nextContent, { encoding: "utf8", mode: 0o644 });
        } else {
            await writeFile(
                existingConfig,
                `${JSON.stringify({ ...parsedExisting, frontend: frontendDefaults }, null, 2)}\n`,
                { encoding: "utf8", mode: 0o644 },
            );
        }
        created.push(basename(existingConfig));
    } else {
        const configPath = join(root, "supacloud.json");
        try {
            await writeFile(configPath, `${JSON.stringify({ frontend: frontendDefaults }, null, 2)}\n`, {
                encoding: "utf8",
                flag: "wx",
                mode: 0o644,
            });
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "EEXIST") {
                throw new Error(`supacloud.json already exists in ${root}; init never overwrites project configuration`);
            }
            throw error;
        }
        created.push("supacloud.json");
    }

    if (await writeNewFile(join(root, ".env.supacloud.test.example"), TEST_PROFILE)) {
        created.push(".env.supacloud.test.example");
    }
    if (await writeNewFile(join(root, ".env.supacloud.production.example"), PRODUCTION_PROFILE)) {
        created.push(".env.supacloud.production.example");
    }
    if (await ensureGitignore(root)) created.push(".gitignore");

    const result = {
        schema: "supacloud.developer-experience.init.v1",
        ok: true,
        root,
        created,
        detected: {
            package_json: existsSync(join(root, "package.json")),
            build_script: hasBuildScript,
            output_directory: outputDirectory,
        },
        next: [
            "supacloud login && supacloud link",
            "Configure frontend assets; set SUPACLOUD_APPLICATION_ID only for executable application delivery.",
            "supacloud env check",
            "supacloud deploy",
            "(Optional CI/override) cp .env.supacloud.test.example .env.supacloud.test",
        ],
    };
    if (request.format === "json") return jsonResult(result);
    return textResult([
        `Initialized SupaCloud deployment in ${root}.`,
        `Created: ${created.join(", ")}.`,
        hasBuildScript
            ? `Detected package.json build script; deploy output defaults to ${outputDirectory}.`
            : "No package.json build script detected; add one before deploying.",
        "",
        ...result.next,
    ].join("\n"));
}

function profileNameFromFile(name: string): string | null {
    const match = name.match(/^\.env\.supacloud\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/);
    return match?.[1] ?? null;
}

function externalProfileNameFromFile(name: string): string | null {
    const dotMatch = profileNameFromFile(name);
    if (dotMatch) return dotMatch;
    const envMatch = name.match(/^([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.env$/);
    return envMatch?.[1] ?? null;
}

async function environmentProfiles(root: string, env: NodeJS.ProcessEnv = {}): Promise<EnvironmentProfile[]> {
    const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    });
    const byName = new Map<string, EnvironmentProfile>();

    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = profileNameFromFile(entry.name);
        if (!name) continue;
        byName.set(name.toLowerCase(), {
            name,
            path: join(root, entry.name),
            source: "named_env_file",
        });
    }

    const configDir = resolveAuthConfigDir(env);
    const slug = projectProfileSlug(root);
    if (configDir && slug) {
        const externalDir = join(configDir, "profiles", slug);
        const externalEntries = await readdir(externalDir, { withFileTypes: true }).catch((error: unknown) => {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
            throw error;
        });
        for (const entry of externalEntries) {
            if (!entry.isFile()) continue;
            const name = externalProfileNameFromFile(entry.name);
            if (!name || byName.has(name.toLowerCase())) continue;
            byName.set(name.toLowerCase(), {
                name,
                path: join(externalDir, entry.name),
                source: "named_env_file",
            });
        }
    }

    const { path: configPath, config } = await readProjectConfigRecord(root);
    const context = record(config.context);
    const environments = context ? record(context.environments) : null;
    if (configPath && environments) {
        for (const rawName of Object.keys(environments)) {
            let normalized: string;
            try {
                normalized = normalizeEnvironmentName(rawName);
            } catch {
                continue;
            }
            if (!byName.has(normalized.toLowerCase())) {
                byName.set(normalized.toLowerCase(), {
                    name: normalized,
                    path: configPath,
                    source: "project_config",
                });
            }
        }
    }
    if (configPath && byName.size === 0 && (typeof config.api_url === "string" || typeof config.project_ref === "string")) {
        const fallbackEnv = typeof config.default_environment === "string" && config.default_environment.trim()
            ? normalizeEnvironmentName(config.default_environment)
            : (typeof context?.default_environment === "string" && context.default_environment.trim()
                ? normalizeEnvironmentName(context.default_environment)
                : "test");
        byName.set(fallbackEnv.toLowerCase(), {
            name: fallbackEnv,
            path: configPath,
            source: "project_config",
            topLevel: true,
        });
    }

    return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function statusMissing(context: ResolvedContext): string[] {
    if (context.credentialScope === "management") {
        return [
            !context.apiUrl ? "SUPACLOUD_API_URL" : null,
            !context.apiToken ? "SUPACLOUD_API_TOKEN" : null,
            !context.projectRef ? "SUPACLOUD_PROJECT_REF" : null,
        ].filter((value): value is string => value !== null);
    }
    if (context.credentialScope === "project_application") {
        return [
            !context.inferredSupabaseUrl ? "SUPABASE_URL" : null,
            !context.inferredServiceRoleKey ? "SUPABASE_SERVICE_ROLE_KEY" : null,
            !context.projectRef ? "SUPACLOUD_PROJECT_REF" : null,
        ].filter((value): value is string => value !== null);
    }
    return [
        !context.apiUrl ? "SUPACLOUD_API_URL" : null,
        !context.apiToken ? "SUPACLOUD_API_TOKEN" : null,
        !context.projectRef ? "SUPACLOUD_PROJECT_REF" : null,
    ].filter((value): value is string => value !== null);
}

function deployMissing(context: ResolvedContext, application?: Record<string, unknown> | null, hasFrontend = false): string[] {
    const missing = statusMissing(context);
    if (context.credentialScope !== "management") {
        return [...missing, "Management API context"];
    }
    if (!(hasFrontend && !context.applicationId && !application)
        && !Value.Check(ApplicationIdSchema, context.applicationId || application?.id)) {
        missing.push("valid SUPACLOUD_APPLICATION_ID or supacloud.json application.id");
    }
    if (!(hasFrontend && !context.applicationId && !application)
        && !Value.Check(ApplicationIdSchema, context.applicationEnvironmentId || application?.environmentId)) {
        missing.push("valid SUPACLOUD_APPLICATION_ENVIRONMENT_ID or SUPACLOUD_ENV");
    }
    return missing;
}

async function inspectProfile(profile: EnvironmentProfile, root: string, env: NodeJS.ProcessEnv): Promise<EnvironmentReport> {
    try {
        const context = profile.topLevel
            ? resolveSupaCloudContext(env, root)
            : resolveSupaCloudContext(env, root, { environmentName: profile.name });
        const status = statusMissing(context);
        const { config } = await readProjectConfigRecord(root);
        const hasFrontend = record(config.frontend) !== null
            || Object.values(record(config.targets) ?? {}).some(target => record(target)?.type === "frontend");
        const deploy = deployMissing(context, record(config.application), hasFrontend);
        return {
            name: profile.name,
            path: context.sourcePath ?? profile.path,
            environment: context.environment || null,
            production: context.production,
            source: context.source,
            credentialScope: context.credentialScope,
            projectRef: context.projectRef || null,
            statusReady: status.length === 0,
            statusMissing: status,
            deployReady: deploy.length === 0,
            deployMissing: deploy,
            hasApiToken: Boolean(context.apiToken),
            hasServiceRoleKey: Boolean(context.inferredServiceRoleKey),
            error: null,
        };
    } catch (error) {
        return {
            name: profile.name,
            path: profile.path,
            environment: null,
            production: false,
            source: "invalid",
            credentialScope: "incomplete",
            projectRef: null,
            statusReady: false,
            statusMissing: [],
            deployReady: false,
            deployMissing: [],
            hasApiToken: false,
            hasServiceRoleKey: false,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

async function inspectEnvironment(request: EnvironmentRequest, options: DeveloperExperienceOptions): Promise<ToolResult> {
    const root = resolve(request.root || options.cwd || process.cwd());
    const inspectionEnv = options.env ?? {};
    const profiles = await environmentProfiles(root, inspectionEnv);

    if (request.action === "list") {
        const active = options.activeContext?.environment || null;
        const listed = profiles.length > 0
            ? profiles.map((profile) => ({
                name: profile.name,
                path: profile.path,
                source: profile.source,
                active: profile.name.toLowerCase() === active?.toLowerCase(),
            }))
            : (options.activeContext?.credentialScope === "management"
                && options.activeContext.apiUrl
                && options.activeContext.apiToken
                ? [{
                    name: active || "default",
                    path: options.activeContext.sourcePath || "auth_store",
                    source: options.activeContext.source,
                    active: true,
                }]
                : []);
        const result = {
            schema: "supacloud.developer-experience.environments.v1",
            ok: true,
            root,
            active,
            environments: listed,
        };
        if (request.format === "json") return jsonResult(result);
        if (listed.length === 0) {
            return textResult(
                `No SupaCloud environments or .env.supacloud.<name> profiles found in ${root}.\n`
                + "Run `supacloud link` to bind a project in supacloud.json, or `supacloud deploy init` to create examples.",
            );
        }
        return textResult([
            `Environment profiles in ${root}:`,
            ...result.environments.map((profile) => `${profile.active ? "*" : " "} ${profile.name}  ${profile.path}`),
        ].join("\n"));
    }

    const reports = profiles.length > 0
        ? await Promise.all(profiles.map((profile) => inspectProfile(profile, root, inspectionEnv)))
        : (options.activeContext?.credentialScope === "management"
            && options.activeContext.apiUrl
            && options.activeContext.apiToken
            ? [(() => {
                const ctx = options.activeContext!;
                const status = statusMissing(ctx);
                return {
                    name: ctx.environment || "default",
                    path: ctx.sourcePath || "auth_store",
                    environment: ctx.environment || null,
                    production: ctx.production,
                    source: ctx.source,
                    credentialScope: ctx.credentialScope,
                    projectRef: ctx.projectRef || null,
                    statusReady: status.length === 0,
                    statusMissing: status,
                    deployReady: status.length === 0,
                    deployMissing: status,
                    hasApiToken: Boolean(ctx.apiToken),
                    hasServiceRoleKey: Boolean(ctx.inferredServiceRoleKey),
                    error: null,
                } satisfies EnvironmentReport;
            })()]
            : []);
    const result = {
        schema: "supacloud.developer-experience.environment-check.v1",
        ok: reports.length > 0 && reports.every((report) => report.statusReady),
        root,
        active: options.activeContext?.environment || null,
        environments: reports,
    };
    if (request.format === "json") return jsonResult(result, !result.ok);
    if (reports.length === 0) {
        return textResult(
            `No environment profiles found in ${root}.\n`
            + "Run `supacloud login && supacloud link`, or run `supacloud deploy init` and copy an example profile.",
            true,
        );
    }
    const lines = reports.map((report) => {
        if (report.error) return `FAIL ${report.name}: ${report.error}`;
        const status = report.statusReady ? "OK" : `FAIL missing ${report.statusMissing.join(", ")}`;
        const deploy = report.deployReady ? "deploy=ready" : `deploy=blocked(${report.deployMissing.join(", ")})`;
        const ref = report.projectRef ? `project=${report.projectRef}` : "project=unknown";
        return `${status}  ${report.name}  ${deploy}  ${ref}`;
    });
    return textResult(lines.join("\n"), !result.ok);
}

function mergeEnvLines(existing: string, updates: Record<string, string>): string {
    const lines = existing ? existing.split(/\r?\n/) : [];
    const remaining = new Map<string, string>(Object.entries(updates));
    const nextLines = lines.map((line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) return line;
        const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/);
        const key = match?.[1];
        if (!key || !remaining.has(key)) return line;
        const val = remaining.get(key)!;
        remaining.delete(key);
        return `${key}=${val}`;
    });
    while (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") {
        nextLines.pop();
    }
    for (const [key, val] of remaining.entries()) {
        nextLines.push(`${key}=${val}`);
    }
    return `${nextLines.join("\n")}\n`;
}

export interface PullEnvironmentVariablesResult {
    projectRef: string;
    file: string;
    variables: string[];
    gitignoreUpdated: boolean;
}

export async function pullEnvironmentVariables(input: {
    root: string;
    http: HttpTransport;
    projectRef: string;
    devVars?: boolean;
    output?: string;
    prefix?: string;
}): Promise<PullEnvironmentVariablesResult> {
    const root = resolve(input.root);
    const ref = input.projectRef.trim();
    if (!ref) {
        throw new Error("env pull requires a project ref. Run `supacloud link` or pass --ref <project-ref>.");
    }
    if (!PROJECT_REF_PATTERN.test(ref)) {
        throw new Error(`Invalid project ref '${ref}'`);
    }

    const endpointRes = await input.http.get(`/v1/projects/${encodeURIComponent(ref)}/endpoint/projection`);
    if (!endpointRes.ok) {
        throw new Error(`Failed to fetch project endpoint for '${ref}' (HTTP ${endpointRes.status})`);
    }
    const endpointData = record(endpointRes.data);
    const endpoints = endpointData ? record(endpointData.endpoints) : null;
    const apiEndpoint = endpoints ? record(endpoints.api) : null;
    const apiOrigin = typeof apiEndpoint?.origin === "string" ? apiEndpoint.origin.trim() : "";
    if (!apiOrigin) {
        throw new Error(`Project '${ref}' endpoint projection did not include an API origin`);
    }

    const keysRes = await input.http.get(`/v1/projects/${encodeURIComponent(ref)}/api-keys`);
    if (!keysRes.ok) {
        throw new Error(`Failed to fetch public API keys for '${ref}' (HTTP ${keysRes.status})`);
    }
    let anonKey = "";
    let publishableKey = "";
    if (Array.isArray(keysRes.data)) {
        for (const entry of keysRes.data) {
            const item = record(entry);
            if (!item || typeof item.name !== "string" || typeof item.api_key !== "string") continue;
            const value = item.api_key.trim();
            if (!value || /^\*+$/.test(value)) continue;
            // Never emit service_role or secret keys into client-facing env files.
            if (item.name === "anon") anonKey = value;
            if (item.name === "publishable") publishableKey = value;
        }
    }

    const manifest = await readPackageManifest(root);
    const extraPrefix = input.prefix?.trim() || detectPublicEnvPrefix(manifest);
    const vars: Record<string, string> = {
        SUPABASE_URL: apiOrigin,
        ...(anonKey ? { SUPABASE_ANON_KEY: anonKey } : {}),
        ...(publishableKey ? { SUPABASE_PUBLISHABLE_KEY: publishableKey } : {}),
    };
    if (extraPrefix) {
        if (!/^[A-Z][A-Z0-9_]*_$/.test(extraPrefix)) {
            throw new Error(`Invalid env prefix '${extraPrefix}'; expected uppercase prefix ending with '_', e.g. VITE_`);
        }
        vars[`${extraPrefix}SUPABASE_URL`] = apiOrigin;
        if (anonKey) vars[`${extraPrefix}SUPABASE_ANON_KEY`] = anonKey;
        if (publishableKey) vars[`${extraPrefix}SUPABASE_PUBLISHABLE_KEY`] = publishableKey;
    }

    const targetFilename = input.output?.trim()
        ? input.output.trim()
        : (input.devVars === true ? ".dev.vars" : ".env.local");
    const targetPath = resolve(root, targetFilename);
    const existing = existsSync(targetPath) ? await readFile(targetPath, "utf8") : "";
    await writeFile(targetPath, mergeEnvLines(existing, vars), { encoding: "utf8", mode: 0o600 });
    const gitignoreUpdated = await ensureGitignore(root);

    return {
        projectRef: ref,
        file: targetPath,
        variables: Object.keys(vars),
        gitignoreUpdated,
    };
}

async function pullEnvironment(request: EnvironmentRequest, options: DeveloperExperienceOptions): Promise<ToolResult> {
    const root = resolve(request.root || options.cwd || process.cwd());
    const http = options.http ?? options.getHttp?.();
    if (!http) {
        throw new Error("env pull requires Management API credentials. Run `supacloud login` first.");
    }
    const ref = request.ref?.trim() || options.activeContext?.projectRef || "";
    const pulled = await pullEnvironmentVariables({
        root,
        http,
        projectRef: ref,
        devVars: request.dev_vars === true,
        output: request.output,
        prefix: request.prefix,
    });
    const result = {
        schema: "supacloud.developer-experience.env-pull.v1",
        ok: true,
        projectRef: pulled.projectRef,
        file: pulled.file,
        variables: pulled.variables,
        gitignoreUpdated: pulled.gitignoreUpdated,
    };
    if (request.format === "json") return jsonResult(result);
    return textResult([
        `✅ Pulled public environment variables for '${pulled.projectRef}' into ${pulled.file}`,
        `   Variables written: ${pulled.variables.join(", ")}`,
        ...(pulled.gitignoreUpdated ? ["   Updated .gitignore to ignore .dev.vars and .env.local"] : []),
    ].join("\n"));
}

async function useEnvironment(request: EnvironmentRequest, options: DeveloperExperienceOptions): Promise<ToolResult> {
    const root = resolve(request.root || options.cwd || process.cwd());
    const rawEnvironment = request.environment?.trim();
    if (!rawEnvironment) {
        throw new Error("env use requires --environment <name>");
    }
    const environment = normalizeEnvironmentName(rawEnvironment);
    const existingConfig = findProjectConfigFile(root);

    if (existingConfig && existingConfig.endsWith(".jsonc")) {
        const currentContent = await readFile(existingConfig, "utf8");
        const nextContent = updateTopLevelJsoncStringField(currentContent, "default_environment", environment);
        await writeFile(existingConfig, nextContent, { encoding: "utf8", mode: 0o644 });
        const payload = {
            schema: "supacloud.developer-experience.env-use.v1",
            ok: true,
            environment,
            config: existingConfig,
        };
        return request.format === "json"
            ? jsonResult(payload)
            : textResult(`✅ Default environment set to '${environment}' in ${existingConfig}`);
    }

    const configPath = existingConfig ?? join(root, "supacloud.json");
    const parsed = existsSync(configPath) ? record(parseJsonc(await readFile(configPath, "utf8"))) ?? {} : {};
    const context = record(parsed.context);
    parsed.default_environment = environment;
    if (context) {
        parsed.context = { ...context, default_environment: environment };
    }
    await writeFile(configPath, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
    const payload = {
        schema: "supacloud.developer-experience.env-use.v1",
        ok: true,
        environment,
        config: configPath,
    };
    return request.format === "json"
        ? jsonResult(payload)
        : textResult(`✅ Default environment set to '${environment}' in ${configPath}`);
}

interface MigrationCandidate {
    environment: string;
    file: string;
    apiUrl: string | null;
    projectRef: string | null;
    applicationId: string | null;
    environmentId: string | null;
    publicVars: Record<string, string>;
    secretNames: string[];
    hasApiToken: boolean;
    importableCredential: boolean;
    apiTokenValue: string;
}

async function migrateEnvironments(request: EnvironmentRequest, options: DeveloperExperienceOptions): Promise<ToolResult> {
    const root = resolve(request.root || options.cwd || process.cwd());
    const env = options.env ?? process.env;
    const filterEnv = request.environment?.trim() ? normalizeEnvironmentName(request.environment.trim()) : null;

    const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    });

    const candidates: MigrationCandidate[] = [];
    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = profileNameFromFile(entry.name);
        if (!name) continue;
        const normalized = normalizeEnvironmentName(name);
        if (filterEnv && normalized !== filterEnv) continue;
        const filePath = join(root, entry.name);
        const values = parseDotEnv(await readFile(filePath, "utf8"));
        const apiOrigin = canonicalApiOrigin(values.SUPACLOUD_API_URL || "") || null;
        const token = values.SUPACLOUD_API_TOKEN?.trim() || "";
        const publicVars = Object.fromEntries(
            Object.entries(values).filter(([key]) => !SECRET_KEY.test(key) && !PLATFORM_KEY.test(key) && !isProxyConfigKey(key)),
        );
        const secretNames = Object.keys(values).filter((key) => SECRET_KEY.test(key)).sort();
        candidates.push({
            environment: normalized,
            file: filePath,
            apiUrl: apiOrigin,
            projectRef: values.SUPACLOUD_PROJECT_REF?.trim() || null,
            applicationId: values.SUPACLOUD_APPLICATION_ID?.trim() || null,
            environmentId: values.SUPACLOUD_APPLICATION_ENVIRONMENT_ID?.trim() || normalized,
            publicVars,
            secretNames,
            hasApiToken: Boolean(token),
            importableCredential: Boolean(apiOrigin && token && !/^<[^>]+>$/.test(token)),
            apiTokenValue: token,
        });
    }

    const dotenvPath = join(root, ".env");
    if (
        existsSync(dotenvPath)
        && (request.include_dotenv === true || candidates.length === 0)
    ) {
        const values = parseDotEnv(await readFile(dotenvPath, "utf8"));
        const hasSupacloudKeys = Object.keys(values).some((key) => key.startsWith("SUPACLOUD_") || key.startsWith("SUPABASE_"));
        if (hasSupacloudKeys) {
            const envName = values.SUPACLOUD_ENV?.trim()
                ? normalizeEnvironmentName(values.SUPACLOUD_ENV.trim())
                : (filterEnv || "test");
            if (!filterEnv || envName === filterEnv) {
                const apiOrigin = canonicalApiOrigin(values.SUPACLOUD_API_URL || "") || null;
                const token = values.SUPACLOUD_API_TOKEN?.trim() || "";
                candidates.push({
                    environment: envName,
                    file: dotenvPath,
                    apiUrl: apiOrigin,
                    projectRef: values.SUPACLOUD_PROJECT_REF?.trim() || null,
                    applicationId: values.SUPACLOUD_APPLICATION_ID?.trim() || null,
                    environmentId: values.SUPACLOUD_APPLICATION_ENVIRONMENT_ID?.trim() || envName,
                    publicVars: Object.fromEntries(
                        Object.entries(values).filter(([key]) => !SECRET_KEY.test(key) && !PLATFORM_KEY.test(key) && !isProxyConfigKey(key)),
                    ),
                    secretNames: Object.keys(values).filter((key) => SECRET_KEY.test(key)).sort(),
                    hasApiToken: Boolean(token),
                    importableCredential: Boolean(apiOrigin && token && !/^<[^>]+>$/.test(token)),
                    apiTokenValue: token,
                });
            }
        }
    }

    candidates.sort((a, b) => a.environment.localeCompare(b.environment));
    const configPath = findProjectConfigFile(root) ?? join(root, "supacloud.json");
    const write = request.write === true;

    let credentialsFile: string | null = null;
    if (write && candidates.length > 0) {
        const existingConfig = existsSync(configPath) ? record(parseJsonc(await readFile(configPath, "utf8"))) ?? {} : {};
        const existingContext = record(existingConfig.context) ?? {};
        const existingEnvironments = record(existingContext.environments) ?? {};
        const nextEnvironments: Record<string, unknown> = { ...existingEnvironments };

        for (const candidate of candidates) {
            const existingEnvEntry = record(nextEnvironments[candidate.environment]) ?? {};
            nextEnvironments[candidate.environment] = {
                ...existingEnvEntry,
                ...(candidate.apiUrl ? { api_url: candidate.apiUrl } : {}),
                ...(candidate.projectRef ? { project_ref: candidate.projectRef } : {}),
                ...(candidate.applicationId ? { application_id: candidate.applicationId } : {}),
                environment_id: candidate.environmentId,
                public: {
                    ...(record(existingEnvEntry.public) ?? {}),
                    ...candidate.publicVars,
                },
                secret_names: candidate.secretNames,
            };

            if (candidate.importableCredential && candidate.apiUrl) {
                const saved = saveAuthProfile(candidate.environment, {
                    apiUrl: candidate.apiUrl,
                    apiToken: candidate.apiTokenValue,
                    scope: candidate.projectRef ? "project" : "admin",
                    authKind: "token",
                    ...(candidate.projectRef ? { projectRef: candidate.projectRef } : {}),
                    updatedAt: new Date().toISOString(),
                }, env);
                credentialsFile = saved.path;
            }
        }

        const defaultEnv = typeof existingConfig.default_environment === "string" && existingConfig.default_environment.trim()
            ? existingConfig.default_environment.trim()
            : (typeof existingContext.default_environment === "string" && existingContext.default_environment.trim()
                ? existingContext.default_environment.trim()
                : (candidates.find((c) => c.environment !== "production")?.environment ?? candidates[0]!.environment));

        existingConfig.default_environment = defaultEnv;
        existingConfig.context = {
            ...existingContext,
            default_environment: defaultEnv,
            environments: nextEnvironments,
        };
        await writeFile(configPath, `${JSON.stringify(existingConfig, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
        await ensureGitignore(root);
    }

    const summary = candidates.map((candidate) => ({
        environment: candidate.environment,
        sourceFile: candidate.file,
        apiUrl: candidate.apiUrl,
        projectRef: candidate.projectRef,
        publicVarCount: Object.keys(candidate.publicVars).length,
        secretNames: candidate.secretNames,
        credentialImported: write ? candidate.importableCredential : false,
        credentialImportable: candidate.importableCredential,
    }));

    const payload = {
        schema: "supacloud.developer-experience.env-migrate.v1",
        ok: candidates.length > 0,
        written: write,
        config: configPath,
        credentialsFile,
        secretValuesCopiedToProjectConfig: false,
        environments: summary,
        next: candidates.length === 0
            ? ["No .env.supacloud.<name> or SupaCloud .env files found to migrate."]
            : (write
                ? [
                    "Credentials stored in ~/.config/supacloud/credentials.json; non-secret metadata saved in supacloud.json.",
                    "Runtime secrets stay outside supacloud.json; upload Edge Function secrets with `supacloud secrets bulk --file .dev.vars`.",
                    "After verifying `supacloud env check`, you may archive or delete plaintext SUPACLOUD_API_TOKEN lines from local .env files.",
                ]
                : ["Preview only. Re-run with `--write` to update supacloud.json and import API tokens to ~/.config/supacloud/credentials.json."]),
    };

    if (request.format === "json") return jsonResult(payload, !payload.ok);
    if (candidates.length === 0) {
        return textResult(`No .env.supacloud.<name> files found in ${root}. Pass --include_dotenv to inspect .env.`, true);
    }
    return textResult([
        write ? `✅ Migrated ${candidates.length} environment profile(s):` : `Migration preview (${candidates.length} environment profile(s)):`,
        ...summary.map((item) =>
            `  - ${item.environment} (${item.sourceFile}): apiUrl=${item.apiUrl ?? "none"}, ref=${item.projectRef ?? "none"}, publicVars=${item.publicVarCount}, token=${write ? (item.credentialImported ? "imported" : "skipped") : (item.credentialImportable ? "ready" : "none")}`,
        ),
        "",
        ...payload.next,
    ].join("\n"));
}

export function registerDeveloperExperienceTools(
    server: ToolServer,
    options: DeveloperExperienceOptions = {},
): void {
    registerTool(
        server,
        "env",
        "Manage SupaCloud environments: list, check, sync, pull public .env.local/.dev.vars, switch active environment, or migrate legacy .env files.",
        environmentToolSchema,
        (request) => {
            const input = request as unknown as EnvironmentRequest;
            if (input.action === "sync") return syncEnvironmentProfile(input as unknown as Record<string, unknown>, options);
            if (input.action === "pull") return pullEnvironment(input, options);
            if (input.action === "use") return useEnvironment(input, options);
            if (input.action === "migrate") return migrateEnvironments(input, options);
            return inspectEnvironment(input, options);
        },
    );
}

export const __internal = {
    outputDirectoryFor,
    profileNameFromFile,
    statusMissing,
    deployMissing,
    mergeEnvLines,
};
