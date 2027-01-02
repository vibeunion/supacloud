import { access, lstat, mkdir, mkdtemp, opendir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createFrontendTarZstd } from "@supacloud/delivery/frontend-archive";
import { ApplicationIdSchema } from "@supacloud/delivery";
import { findProjectConfigFile, parseJsonc } from "../jsonc";
import { readPublicLocalVars } from "../local-vars";
import { optional, stringEnum } from "../schema";
import type { HttpTransport } from "../transports/http";
import { registerTool, type ToolServer } from "../tool-server";
import { publishFrontendRelease } from "./frontend-release-control";
import { collectFrontendManifest } from "./frontend-release-blobs";
import { DEPLOYMENT_UPGRADE } from "../deployment-upgrade";
import {
    ensureApplicationRuntimeReady,
    readProjectDeploymentStatus,
    requireProjectDeploymentProtocol,
} from "./project-deployment";
import { initToolSchema, initializeProject } from "./developer-experience-tools";
import { deployFunctionManifest } from "./project-function-release";

const MAX_SOURCE_BYTES = 256 * 1024 * 1024;

interface DeployConfig {
    defaultTarget?: string;
    hasBackend?: boolean;
    environmentFrontendId?: string | null;
    application?: {
        id: string;
        environmentId?: string;
        configurationPath?: string;
        configurationId?: string;
        manifestPath?: string;
    };
    publicVars?: Record<string, string>;
    targets?: Record<string, DeployTargetConfig>;
    frontend?: {
        id?: string;
        name?: string;
        root?: string;
        buildCommand?: string;
        outputDirectory?: string;
        buildEnv?: string[];
        runtimeConfig?: boolean;
    };
}

interface DeployTargetConfig {
    type: "frontend" | "edge_function";
    root?: string;
    id?: string;
    name?: string;
    slug?: string;
    buildCommand?: string;
    outputDirectory?: string;
    buildEnv?: string[];
    runtimeConfig?: boolean;
    bundleDirectory?: string;
    entrypoint?: string;
    verifyJwt?: boolean;
    minify?: boolean;
    framework?: "fetch" | "hono" | "sveltekit-function";
}

interface FrontendDeployment {
    id: string;
    name: string;
    framework: string;
    buildCommand: string;
    outputDirectory: string;
    deploymentUrl: string | null;
}

export interface ZeroDowntimeDeploySagaInput {
    projectRef: string;
    configRoot: string;
    environment: string | null;
    planOnly: boolean;
    backendOnly: boolean;
    skipBuild: boolean;
    allowDestructive: boolean;
    allowRemove: boolean;
    smokePath?: string;
    apiSmokePath?: string;
    skipSmoke: boolean;
    json: boolean;
}

interface DeployToolOptions {
    projectRef?: string;
    environment?: string | null;
    cwd?: string;
    environmentVariables?: Readonly<Record<string, string>>;
    application?: {
        id: string;
        environmentId: string;
        configurationPath?: string;
        configurationId?: string;
        manifestPath?: string;
    };
    applicationRelease?: (args: Record<string, unknown>) => Promise<ToolResponse>;
    zeroDowntimeSaga?: (input: ZeroDowntimeDeploySagaInput) => Promise<ToolResponse>;
}

interface ToolResponse {
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
}

const PUBLIC_BUILD_ENV_PREFIXES = ["PUBLIC_", "VITE_", "NEXT_PUBLIC_", "NUXT_PUBLIC_", "ASTRO_PUBLIC_"];
const SENSITIVE_BUILD_ENV = /(?:^|_)(?:PASSWORD|PASS|SECRET|TOKEN|KEY|CREDENTIAL|AUTHORIZATION|COOKIE|SESSION)(?:_|$)|(?:DATABASE_URL|DATABASE_URI|CONNECTION_STRING|DSN|PRIVATE_KEY)/i;
const PLACEHOLDER_PUBLIC_ENV_VALUE = /^(?:ci-placeholder(?:[-_].*)?|placeholder(?:[-_].*)?|todo(?:[-_].*)?|changeme(?:[-_].*)?|00000000-0000-0000-0000-000000000000)$/i;

function isPublicBuildEnv(name: string): boolean {
    return PUBLIC_BUILD_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function isProtectedBuildEnv(name: string): boolean {
    return name.startsWith("SUPACLOUD_")
        || name === "SUPABASE_SERVICE_ROLE_KEY"
        || name === "SUPABASE_ACCESS_TOKEN"
        || name === "MANAGEMENT_API_TOKEN";
}

function isServiceRoleJwtCandidate(value: string): boolean {
    const parts = value.trim().split(".");
    if (parts.length !== 3 || !parts[1]) return false;
    try {
        const claims = JSON.parse(
            Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
        ) as { role?: unknown };
        return claims.role === "service_role";
    } catch {
        return false;
    }
}

export function synthesizeFrontendRuntimeConfig(
    candidateVars: Readonly<Record<string, string | undefined>>,
    allowlist?: readonly string[],
): { json: string; keys: string[]; values: Record<string, string> } {
    const allowSet = allowlist ? new Set(allowlist) : null;
    const values: Record<string, string> = {};
    for (const key of Object.keys(candidateVars).sort((a, b) => a.localeCompare(b))) {
        const raw = candidateVars[key];
        if (typeof raw !== "string" || !raw.trim()) continue;
        if (!isPublicBuildEnv(key) || isProtectedBuildEnv(key)) continue;
        if (allowSet && !allowSet.has(key)) continue;
        if (/\bSERVICE_ROLE\b/i.test(key) || isServiceRoleJwtCandidate(raw)) {
            throw new Error(`Refusing to expose privileged service_role value in /_supacloud/runtime-config.json (${key})`);
        }
        if (PLACEHOLDER_PUBLIC_ENV_VALUE.test(raw.trim())) {
            throw new Error(
                `Refusing to publish placeholder value "${raw.trim()}" for ${key} in /_supacloud/runtime-config.json; configure the real environment value in supacloud.json context.environments.<env>.public`,
            );
        }
        values[key] = raw;
    }
    return {
        json: `${JSON.stringify(values, null, 2)}\n`,
        keys: Object.keys(values),
        values,
    };
}

async function writeRuntimeConfigIntoOutputDir(
    outputDirectory: string,
    candidateVars: Readonly<Record<string, string | undefined>>,
    allowlist?: readonly string[],
): Promise<string[]> {
    const synthesized = synthesizeFrontendRuntimeConfig(candidateVars, allowlist);
    const runtimeDir = join(outputDirectory, "_supacloud");
    const existingDirStat = await lstat(runtimeDir).catch(() => null);
    if (existingDirStat?.isSymbolicLink()) {
        throw new Error(`Frontend output _supacloud directory must not be a symbolic link: ${runtimeDir}`);
    }
    await mkdir(runtimeDir, { recursive: true });
    const targetFile = join(runtimeDir, "runtime-config.json");
    const existingFileStat = await lstat(targetFile).catch(() => null);
    if (existingFileStat?.isSymbolicLink()) {
        throw new Error(`Frontend output runtime-config.json must not be a symbolic link: ${targetFile}`);
    }
    await writeFile(targetFile, synthesized.json, "utf8");
    return synthesized.keys;
}

export const deployToolSchema = {
    action: optional(stringEnum(["init"]), "[init] Create local deployment configuration and environment examples"),
    ...initToolSchema,
    root: optional(Type.String(), "[init] Project directory to initialize (default: current directory)"),
    ref: optional(Type.String(), "Project ref (defaults to the linked project)"),
    cwd: optional(Type.String(), "Project directory (default: current directory)"),
    skip_build: optional(Type.Boolean(), "Use an existing output directory without building"),
    assets_only: optional(Type.Boolean(), "Publish only configured static assets; leave backend Functions, schedules and migrations unchanged"),
    backend: optional(Type.Boolean(), "Publish the application backend independently; do not build or activate frontend assets"),
    plan_only: optional(Type.Boolean(), "Compute read-only zero-downtime deployment plan and plan_sha256 without mutating remote state"),
    allow_destructive: optional(Type.Boolean(), "Allow destructive/contract SQL migrations during zero-downtime release (disables automatic rollback)"),
    allow_remove: optional(Type.Boolean(), "Allow removing active Edge Functions omitted from backend.functions"),
    smoke_path: optional(Type.String(), "Post-deploy frontend canary probe path (default: /)"),
    api_smoke_path: optional(Type.String(), "Post-deploy API canary probe path"),
    skip_smoke: optional(Type.Boolean(), "Skip post-deploy HTTP canary smoke checks"),
    create_site: optional(Type.Boolean(), "Automatically create a frontend deployment if none exists for the project"),
    status: optional(Type.String({ format: "uuid" }), "Read a backend deployment status without publishing"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

function record(candidate: unknown): Record<string, unknown> | null {
    return candidate && typeof candidate === "object" && !Array.isArray(candidate)
        ? candidate as Record<string, unknown>
        : null;
}

function requiredString(candidate: unknown, field: string): string {
    if (typeof candidate !== "string" || !candidate.trim()) {
        throw new Error(`Invalid frontend deployment response: missing ${field}`);
    }
    return candidate.trim();
}

function frontendDeployment(candidate: unknown): FrontendDeployment {
    const value = record(candidate);
    if (!value) throw new Error("Invalid frontend deployment response");
    return {
        id: requiredString(value.id, "id"),
        name: typeof value.name === "string" && value.name.trim() ? value.name.trim() : requiredString(value.id, "id"),
        framework: typeof value.framework === "string" ? value.framework.trim() : "static",
        buildCommand: typeof value.build_command === "string" ? value.build_command.trim() : "",
        outputDirectory: typeof value.output_dir === "string" ? value.output_dir.trim() : "",
        deploymentUrl: typeof value.deployment_url === "string" && value.deployment_url.trim()
            ? value.deployment_url.trim()
            : null,
    };
}

async function readJson(path: string): Promise<unknown> {
    try {
        return JSON.parse(await readFile(path, "utf8")) as unknown;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw new Error(`Invalid JSON file ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

async function readJsonc(path: string): Promise<unknown | null> {
    if (!await pathExists(path)) return null;
    try {
        return parseJsonc(await readFile(path, "utf8"));
    } catch (error) {
        throw new Error(`Invalid JSON file ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

export async function findDeployConfigRoot(startDirectory: string, environmentName?: string): Promise<string> {
    let directory = resolve(startDirectory);
    while (true) {
        const environmentFile = environmentName ? `.env.supacloud.${environmentName}` : null;
        if (findProjectConfigFile(directory) !== null
            || await pathExists(join(directory, "supacloud.config.ts"))
            || (environmentFile !== null && await pathExists(join(directory, environmentFile)))) {
            return directory;
        }
        const parent = dirname(directory);
        if (parent === directory) return resolve(startDirectory);
        directory = parent;
    }
}

function optionalText(value: unknown, field: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !value.trim()) {
        throw new Error(`supacloud.json ${field} must be a non-empty string`);
    }
    return value.trim();
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") throw new Error(`supacloud.json ${field} must be a boolean`);
    return value;
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
        throw new Error(`supacloud.json ${field} must be an array of non-empty strings`);
    }
    return value.map((item) => item.trim()).map((name) => {
        if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) {
            throw new Error(`supacloud.json ${field} must contain uppercase environment variable names`);
        }
        const isPublic = isPublicBuildEnv(name);
        if (SENSITIVE_BUILD_ENV.test(name) && !isPublic) {
            throw new Error(`supacloud.json ${field} cannot include sensitive variable '${name}'; use runtime secrets instead`);
        }
        if (isProtectedBuildEnv(name)) {
            throw new Error(`supacloud.json ${field} cannot include platform credential '${name}'`);
        }
        return name;
    });
}

function extractSafeConfigPublicVars(candidate: unknown): Record<string, string> {
    const raw = record(candidate);
    if (!raw) return {};
    const out: Record<string, string> = {};
    for (const [key, val] of Object.entries(raw)) {
        if (typeof val !== "string") continue;
        const name = key.trim();
        if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) continue;
        if (isProtectedBuildEnv(name)) continue;
        if (SENSITIVE_BUILD_ENV.test(name) && !isPublicBuildEnv(name)) continue;
        out[name] = val;
    }
    return out;
}

function deployTargetConfig(candidate: unknown, name: string): DeployTargetConfig {
    const value = record(candidate);
    if (!value || (value.type !== "frontend" && value.type !== "edge_function")) {
        throw new Error(`supacloud.json targets.${name}.type must be 'frontend' or 'edge_function'`);
    }
    const framework = optionalText(value.framework, `targets.${name}.framework`);
    if (framework && !["fetch", "hono", "sveltekit-function"].includes(framework)) {
        throw new Error(`supacloud.json targets.${name}.framework is invalid`);
    }
    return {
        type: value.type,
        root: optionalText(value.root, `targets.${name}.root`),
        id: optionalText(value.id, `targets.${name}.id`),
        name: optionalText(value.name, `targets.${name}.name`),
        slug: optionalText(value.slug, `targets.${name}.slug`),
        buildCommand: optionalText(value.buildCommand, `targets.${name}.buildCommand`),
        outputDirectory: optionalText(value.outputDirectory, `targets.${name}.outputDirectory`),
        buildEnv: optionalStringArray(value.buildEnv, `targets.${name}.buildEnv`),
        runtimeConfig: optionalBoolean(value.runtimeConfig, `targets.${name}.runtimeConfig`),
        bundleDirectory: optionalText(value.bundleDirectory, `targets.${name}.bundleDirectory`),
        entrypoint: optionalText(value.entrypoint, `targets.${name}.entrypoint`),
        verifyJwt: optionalBoolean(value.verifyJwt, `targets.${name}.verifyJwt`),
        minify: optionalBoolean(value.minify, `targets.${name}.minify`),
        framework: framework as DeployTargetConfig["framework"],
    };
}

export async function readDeployConfig(configRoot: string, environmentName?: string): Promise<DeployConfig> {
    const configPath = findProjectConfigFile(configRoot) ?? join(configRoot, "supacloud.json");
    const candidate = await readJsonc(configPath);
    if (candidate === null) return {};
    const config = record(candidate);
    const frontend = record(config?.frontend);
    const backend = record(config?.backend);
    const application = record(config?.application);
    const targetValues = record(config?.targets);
    const context = record(config?.context);
    if (!config || (config.frontend !== undefined && !frontend)
        || (config.backend !== undefined && !backend)
        || (config.application !== undefined && !application)
        || (config.targets !== undefined && !targetValues)
        || (config.context !== undefined && !context)) {
        throw new Error("supacloud.json must contain object-valued 'application', 'backend', 'frontend' or 'targets' configuration. Run `supacloud deploy init` to configure frontend defaults.");
    }
    const explicitEnvironment = typeof environmentName === "string" && environmentName.trim()
        ? environmentName.trim()
        : undefined;
    const defaultEnvironment = typeof context?.default_environment === "string" && context.default_environment.trim()
        ? context.default_environment.trim()
        : undefined;
    const resolvedEnvironmentName = explicitEnvironment || process.env.SUPACLOUD_ENV?.trim() || defaultEnvironment;
    const environments = record(context?.environments);
    const selectedEnvironment = resolvedEnvironmentName && environments
        ? record(environments[resolvedEnvironmentName])
        : null;
    let environmentFrontendId: string | null | undefined;
    let environmentFrontendName: string | undefined;
    let environmentApplicationId: string | undefined;
    let environmentApplicationEnvId: string | undefined;
    if (selectedEnvironment && Object.hasOwn(selectedEnvironment, "frontend_id")) {
        const rawFrontendId = selectedEnvironment.frontend_id;
        if (rawFrontendId === null) {
            environmentFrontendId = null;
        } else if (typeof rawFrontendId === "string" && rawFrontendId.trim()) {
            environmentFrontendId = rawFrontendId.trim();
        } else if (rawFrontendId !== undefined) {
            throw new Error(
                `supacloud.json context.environments.${resolvedEnvironmentName}.frontend_id must be a non-empty string or null`,
            );
        }
    }
    if (selectedEnvironment && Object.hasOwn(selectedEnvironment, "frontend_name") && selectedEnvironment.frontend_name !== null) {
        environmentFrontendName = optionalText(
            selectedEnvironment.frontend_name,
            `context.environments.${resolvedEnvironmentName}.frontend_name`,
        );
    }
    if (selectedEnvironment && Object.hasOwn(selectedEnvironment, "application_id") && selectedEnvironment.application_id !== null) {
        environmentApplicationId = optionalText(
            selectedEnvironment.application_id,
            `context.environments.${resolvedEnvironmentName}.application_id`,
        );
    }
    if (selectedEnvironment && Object.hasOwn(selectedEnvironment, "environment_id") && selectedEnvironment.environment_id !== null) {
        environmentApplicationEnvId = optionalText(
            selectedEnvironment.environment_id,
            `context.environments.${resolvedEnvironmentName}.environment_id`,
        );
    }
    let parsedApplication: DeployConfig["application"];
    if (application || environmentApplicationId) {
        const id = environmentApplicationId ?? optionalText(application?.id, "application.id");
        const environmentId = environmentApplicationEnvId ?? optionalText(application?.environmentId, "application.environmentId");
        if (!id || !Value.Check(ApplicationIdSchema, id)
            || (environmentId !== undefined && !Value.Check(ApplicationIdSchema, environmentId))) {
            throw new Error("supacloud.json requires a valid application.id and optional application.environmentId");
        }
        const configurationPath = optionalText(application?.configurationPath, "application.configurationPath");
        const configurationId = optionalText(application?.configurationId, "application.configurationId");
        if (configurationPath && configurationId) {
            throw new Error("supacloud.json application must set only one of application.configurationPath or application.configurationId");
        }
        const manifestPath = optionalText(application?.manifestPath, "application.manifestPath");
        parsedApplication = {
            id,
            ...(environmentId ? { environmentId } : {}),
            ...(configurationPath ? { configurationPath } : {}),
            ...(configurationId ? { configurationId } : {}),
            ...(manifestPath ? { manifestPath } : {}),
        };
    }
    const topFrontendId = frontend ? optionalText(frontend.id, "frontend.id") : undefined;
    const topFrontendName = frontend ? optionalText(frontend.name, "frontend.name") : undefined;
    const resolvedFrontendId = environmentFrontendId === null
        ? undefined
        : (environmentFrontendId ?? topFrontendId);
    const resolvedFrontendName = environmentFrontendName ?? topFrontendName;
    const mergedPublicVars = {
        ...extractSafeConfigPublicVars(config.vars),
        ...extractSafeConfigPublicVars(selectedEnvironment?.public),
    };
    return {
        defaultTarget: optionalText(config.defaultTarget, "defaultTarget"),
        ...(Object.keys(mergedPublicVars).length > 0 ? { publicVars: mergedPublicVars } : {}),
        ...(environmentFrontendId !== undefined ? { environmentFrontendId } : {}),
        ...(backend ? { hasBackend: true } : {}),
        ...(parsedApplication === undefined ? {} : { application: parsedApplication }),
        targets: targetValues
            ? Object.fromEntries(Object.entries(targetValues).map(([name, value]) => (
                [name, deployTargetConfig(value, name)]
            )))
            : undefined,
        frontend: frontend ? {
            id: resolvedFrontendId,
            name: resolvedFrontendName,
            root: optionalText(frontend.root, "frontend.root"),
            buildCommand: optionalText(frontend.buildCommand, "frontend.buildCommand"),
            outputDirectory: optionalText(frontend.outputDirectory, "frontend.outputDirectory"),
            buildEnv: optionalStringArray(frontend.buildEnv, "frontend.buildEnv"),
            runtimeConfig: optionalBoolean(frontend.runtimeConfig, "frontend.runtimeConfig"),
        } : (!targetValues && typeof environmentFrontendId === "string" ? {
            id: environmentFrontendId,
            ...(resolvedFrontendName ? { name: resolvedFrontendName } : {}),
        } : undefined),
    };
}

async function packageName(projectDirectory: string): Promise<string | null> {
    const candidate = record(await readJson(join(projectDirectory, "package.json")));
    return typeof candidate?.name === "string" && candidate.name.trim() ? candidate.name.trim() : null;
}

async function pathExists(path: string): Promise<boolean> {
    return access(path).then(() => true, () => false);
}

async function hasProjectReleaseManifest(root: string): Promise<boolean> {
    if (await pathExists(join(root, "deploy-manifest.json"))) return true;
    const directory = await opendir(join(root, "supacloud")).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    });
    if (!directory) return false;
    let entries = 0;
    for await (const entry of directory) {
        if (++entries > 128) throw new Error("Too many SupaCloud project roots to resolve a deployment");
        if ((entry.isDirectory() || entry.isSymbolicLink())
            && await pathExists(join(root, "supacloud", entry.name, "deploy-manifest.json"))) return true;
    }
    return false;
}

async function defaultBuildCommand(projectDirectory: string, configRoot: string): Promise<string> {
    const packageJson = record(await readJson(join(projectDirectory, "package.json")));
    const scripts = record(packageJson?.scripts);
    if (typeof scripts?.build !== "string" || !scripts.build.trim()) {
        throw new Error("No build command was configured and package.json has no build script");
    }
    let directory = projectDirectory;
    while (true) {
        if (await pathExists(join(directory, "bun.lock"))
            || await pathExists(join(directory, "bun.lockb"))) return "bun run build";
        if (await pathExists(join(directory, "pnpm-lock.yaml"))) return "pnpm run build";
        if (await pathExists(join(directory, "yarn.lock"))) return "yarn build";
        if (directory === configRoot) break;
        const parent = dirname(directory);
        if (parent === directory || !directory.startsWith(`${configRoot}${sep}`)) break;
        directory = parent;
    }
    return "npm run build";
}

function deploymentList(candidate: unknown): FrontendDeployment[] {
    const values = Array.isArray(candidate)
        ? candidate
        : Array.isArray(record(candidate)?.deployments) ? record(candidate)?.deployments as unknown[] : null;
    if (!values) throw new Error("Invalid frontend deployment list response");
    return values.map(frontendDeployment);
}

function selectDeployment(
    deployments: FrontendDeployment[],
    requestedId: string | undefined,
    projectName: string | null,
    requestedName?: string,
): FrontendDeployment {
    if (requestedId) {
        const selected = deployments.find((deployment) => deployment.id === requestedId);
        if (!selected) throw new Error(`Frontend deployment '${requestedId}' was not found`);
        if (requestedName && selected.name !== requestedName) {
            throw new Error(`Frontend deployment '${requestedId}' does not match name '${requestedName}'`);
        }
        return selected;
    }
    if (requestedName) {
        const matches = deployments.filter(deployment => deployment.name === requestedName);
        if (matches.length !== 1) throw new Error(`Expected exactly one frontend deployment named '${requestedName}'`);
        return matches[0]!;
    }
    if (deployments.length === 1) return deployments[0];
    if (projectName) {
        const matches = deployments.filter((deployment) => (
            deployment.id === projectName || deployment.name === projectName
        ));
        if (matches.length === 1) return matches[0];
    }
    const ids = deployments.map((deployment) => deployment.id).sort().join(", ");
    throw new Error(deployments.length === 0
        ? "No frontend deployments exist for this project. Re-run with --create-site (or create one in Studio)."
        : `Multiple frontend deployments found (${ids}). Set frontend.id in supacloud.json or pass --id`);
}

interface SelectedTarget {
    name: string;
    config: DeployTargetConfig;
    root: string;
}

function selectFrontendTarget(configRoot: string, config: DeployConfig): SelectedTarget | null {
    if (config.targets === undefined && config.frontend === undefined) return null;
    const targets: Array<[string, DeployTargetConfig]> = config.targets
        ? Object.entries(config.targets).filter(([, target]) => target.type === "frontend")
        : [["frontend", {
            type: "frontend" as const,
            root: config.frontend?.root,
            id: config.frontend?.id,
            name: config.frontend?.name,
            buildCommand: config.frontend?.buildCommand,
            outputDirectory: config.frontend?.outputDirectory,
            buildEnv: config.frontend?.buildEnv,
            runtimeConfig: config.frontend?.runtimeConfig,
        }]];
    if (targets.length === 0) return null;
    const applyEnvironmentFrontendId = (target: DeployTargetConfig): DeployTargetConfig => (
        config.environmentFrontendId === undefined
            ? target
            : { ...target, id: config.environmentFrontendId ?? undefined }
    );
    if (config.defaultTarget) {
        const selected = targets.find(([name]) => name === config.defaultTarget);
        if (selected) {
            const targetCfg = applyEnvironmentFrontendId(selected[1]);
            return { name: selected[0], config: targetCfg, root: targetRoot(configRoot, targetCfg, selected[0]) };
        }
    }
    const namedWeb = targets.find(([name]) => name === "web");
    if (namedWeb) {
        const targetCfg = applyEnvironmentFrontendId(namedWeb[1]);
        return { name: namedWeb[0], config: targetCfg, root: targetRoot(configRoot, targetCfg, namedWeb[0]) };
    }
    if (targets.length === 1) {
        const selected = targets[0]!;
        const targetCfg = applyEnvironmentFrontendId(selected[1]);
        return { name: selected[0], config: targetCfg, root: targetRoot(configRoot, targetCfg, selected[0]) };
    }
    throw new Error(`Multiple frontend deploy targets found (${targets.map(([name]) => name).sort().join(", ")}). Set defaultTarget to the Web target`);
}

function targetRoot(configRoot: string, target: DeployTargetConfig, name: string): string {
    const root = resolve(configRoot, target.root || (name === "frontend" ? "." : name));
    const prefix = `${resolve(configRoot)}${sep}`;
    if (root !== resolve(configRoot) && !root.startsWith(prefix)) {
        throw new Error(`Deploy target '${name}' root must stay inside the repository root`);
    }
    return root;
}

function defaultOutputDirectory(framework: string): string {
    switch (framework) {
        case "sveltekit-static": return "build";
        case "nextjs": return "out";
        case "static": return "dist";
        default: return "dist";
    }
}

function resolveInsideProject(projectDirectory: string, candidate: string, allowRoot = false): string {
    const resolved = resolve(projectDirectory, candidate);
    const projectRoot = resolve(projectDirectory);
    const projectPrefix = `${projectRoot}${sep}`;
    if ((!allowRoot && resolved === projectRoot)
        || (resolved !== projectRoot && !resolved.startsWith(projectPrefix))) {
        throw new Error("Frontend output directory must stay inside the project directory");
    }
    return resolved;
}

export function createBuildEnvironment(
    names: string[] | undefined,
    environmentVariables: Readonly<Record<string, string>> | undefined,
    defaultNames?: readonly string[],
): { env: NodeJS.ProcessEnv; names: string[]; missing: string[] } {
    const values = environmentVariables ?? process.env;
    const discoveredPublicNames = names === undefined
        ? [
            ...Object.keys(values).filter(isPublicBuildEnv),
            ...(environmentVariables ? Object.keys(process.env).filter(isPublicBuildEnv) : []),
            ...(defaultNames ?? []),
        ]
        : names;
    const selectedNames = [...new Set(discoveredPublicNames)].sort();
    const selectedNameSet = new Set(selectedNames);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => (
        !isProtectedBuildEnv(name)
        && (!isPublicBuildEnv(name) || selectedNameSet.has(name))
        && (!SENSITIVE_BUILD_ENV.test(name) || isPublicBuildEnv(name))
    ))) as NodeJS.ProcessEnv;
    for (const name of selectedNames) {
        const value = values[name] !== undefined ? values[name] : process.env[name];
        if (value !== undefined) env[name] = value;
    }
    const requiredNames = names ? [...new Set(names)].sort() : (defaultNames ? [...new Set(defaultNames)].sort() : selectedNames);
    const missing = requiredNames.filter((name) => !env[name]?.trim());
    return { env, names: selectedNames, missing };
}

function assertBuildEnvironment(
    build: ReturnType<typeof createBuildEnvironment>,
    skipBuild: boolean,
): void {
    if (!skipBuild && build.missing.length > 0) {
        throw new Error(`Missing build environment variables: ${build.missing.join(", ")}`);
    }
}

export async function runShellBuildCommand(
    command: string,
    cwd: string,
    environment: NodeJS.ProcessEnv,
    json: boolean,
): Promise<void> {
    return runBuild(command, cwd, environment, json);
}

async function runBuild(
    command: string,
    cwd: string,
    environment: NodeJS.ProcessEnv,
    json: boolean,
): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const child = spawn("sh", ["-c", command], {
            cwd,
            env: environment,
            stdio: ["inherit", json ? 2 : "inherit", "inherit"],
        });
        child.once("error", reject);
        child.once("close", (exitCode) => {
            if (exitCode === 0) {
                resolve();
            } else {
                reject(new Error(`Build command failed (exit ${exitCode ?? "unknown"}): ${command}`));
            }
        });
    });
}

export async function collectArchiveFiles(root: string): Promise<{ files: Map<string, Uint8Array>; bytes: number; count: number; treeSha256: string }> {
    const rootStat = await lstat(root).catch(() => null);
    if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
        throw new Error(`Frontend output directory does not exist or is not a regular directory: ${root}`);
    }
    const paths: string[] = [];
    const visit = async (directory: string): Promise<void> => {
        const entries = [];
        for await (const entry of await opendir(directory)) entries.push(entry);
        entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
        for (const entry of entries) {
            const path = join(directory, entry.name);
            const stats = await lstat(path);
            if (stats.isSymbolicLink()) throw new Error(`Frontend output cannot contain symbolic links: ${path}`);
            if (stats.isDirectory()) await visit(path);
            else if (stats.isFile()) paths.push(path);
            else throw new Error(`Frontend output contains an unsupported file type: ${path}`);
        }
    };
    await visit(root);
    if (paths.length === 0) throw new Error(`Frontend output directory is empty: ${root}`);

    let bytes: number = 0;
    const files = new Map<string, Uint8Array>();
    const digests: Array<{ path: string; size: number; sha256: string }> = [];
    for (const path of paths) {
        const data = new Uint8Array(await readFile(path));
        bytes += data.byteLength;
        if (bytes > MAX_SOURCE_BYTES) throw new Error(`Frontend output exceeds ${MAX_SOURCE_BYTES} bytes`);
        const archivePath = relative(root, path).split(sep).join("/");
        files.set(archivePath, data);
        digests.push({ path: archivePath, size: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") });
    }
    const tree = createHash("sha256");
    for (const file of digests.sort((left, right) => left.path.localeCompare(right.path))) {
        const pathBytes = Buffer.from(file.path, "utf8");
        const frame = Buffer.alloc(12);
        frame.writeUInt32BE(pathBytes.byteLength, 0);
        frame.writeBigUInt64BE(BigInt(file.size), 4);
        tree.update(frame).update(pathBytes).update(Buffer.from(file.sha256, "hex"));
    }
    return { files, bytes, count: paths.length, treeSha256: tree.digest("hex") };
}

export async function createFrontendArchive(outputDirectory: string): Promise<{
    archivePath: string;
    sha256: string;
    treeSha256: string;
    archiveBytes: number;
    sourceBytes: number;
    fileCount: number;
    cleanup(): Promise<void>;
}> {
    const collected = await collectArchiveFiles(outputDirectory);
    return createCollectedFrontendArchive(outputDirectory, collected);
}

async function createCollectedFrontendArchive(
    outputDirectory: string,
    collected: Awaited<ReturnType<typeof collectArchiveFiles>>,
) {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "supacloud-deploy-"));
    const archivePath = join(temporaryDirectory, `${basename(outputDirectory)}.tar.zst`);
    try {
        const archiveBytes = await createFrontendTarZstd(collected.files);
        await writeFile(archivePath, archiveBytes);
        const sha256 = createHash("sha256").update(archiveBytes).digest("hex");
        return {
            archivePath,
            sha256,
            treeSha256: collected.treeSha256,
            archiveBytes: archiveBytes.byteLength,
            sourceBytes: collected.bytes,
            fileCount: collected.count,
            cleanup: () => rm(temporaryDirectory, { recursive: true, force: true }),
        };
    } catch (error) {
        await rm(temporaryDirectory, { recursive: true, force: true });
        throw error;
    }
}

const PUBLIC_URL_ENV_PATTERN = /^(?:VITE_|NEXT_PUBLIC_|NUXT_PUBLIC_|ASTRO_PUBLIC_|PUBLIC_)?SUPABASE_URL$/;
const PUBLIC_ANON_ENV_PATTERN = /^(?:VITE_|NEXT_PUBLIC_|NUXT_PUBLIC_|ASTRO_PUBLIC_|PUBLIC_)?SUPABASE_ANON_KEY$/;
const PUBLIC_PUBLISHABLE_ENV_PATTERN = /^(?:VITE_|NEXT_PUBLIC_|NUXT_PUBLIC_|ASTRO_PUBLIC_|PUBLIC_)?SUPABASE_PUBLISHABLE_KEY$/;

function needsPublicProjectBuildEnv(names: readonly string[]): boolean {
    return names.some((name) =>
        PUBLIC_URL_ENV_PATTERN.test(name)
        || PUBLIC_ANON_ENV_PATTERN.test(name)
        || PUBLIC_PUBLISHABLE_ENV_PATTERN.test(name),
    );
}

export async function resolvePublicProjectBuildVars(
    http: HttpTransport,
    projectRef: string,
    missingNames: readonly string[],
): Promise<Record<string, string>> {
    if (!needsPublicProjectBuildEnv(missingNames)) return {};
    const resolved: Record<string, string> = {};
    const needUrl = missingNames.some((n) => PUBLIC_URL_ENV_PATTERN.test(n));
    const needAnon = missingNames.some((n) => PUBLIC_ANON_ENV_PATTERN.test(n));
    const needPublishable = missingNames.some((n) => PUBLIC_PUBLISHABLE_ENV_PATTERN.test(n));

    let apiOrigin = "";
    if (needUrl) {
        const endpointRes = await http.get(`/v1/projects/${encodeURIComponent(projectRef)}/endpoint/projection`).catch(() => null);
        const endpointData = endpointRes?.ok ? record(endpointRes.data) : null;
        const endpoints = endpointData ? record(endpointData.endpoints) : null;
        const api = endpoints ? record(endpoints.api) : null;
        if (typeof api?.origin === "string" && api.origin.trim()) {
            apiOrigin = api.origin.trim();
        }
    }

    let anonKey = "";
    let publishableKey = "";
    if (needAnon || needPublishable) {
        const keysRes = await http.get(`/v1/projects/${encodeURIComponent(projectRef)}/api-keys`).catch(() => null);
        if (keysRes?.ok && Array.isArray(keysRes.data)) {
            for (const entry of keysRes.data) {
                const item = record(entry);
                if (!item || typeof item.name !== "string" || typeof item.api_key !== "string") continue;
                const val = item.api_key.trim();
                if (!val || /^\*+$/.test(val)) continue;
                if (item.name === "anon") anonKey = val;
                if (item.name === "publishable") publishableKey = val;
            }
        }
    }

    for (const name of missingNames) {
        if (apiOrigin && PUBLIC_URL_ENV_PATTERN.test(name)) resolved[name] = apiOrigin;
        if (anonKey && PUBLIC_ANON_ENV_PATTERN.test(name)) resolved[name] = anonKey;
        if (publishableKey && PUBLIC_PUBLISHABLE_ENV_PATTERN.test(name)) resolved[name] = publishableKey;
    }
    return resolved;
}

async function publishConfiguredFrontend(
    http: HttpTransport,
    projectRef: string,
    configRoot: string,
    target: SelectedTarget,
    skipBuild: boolean,
    json: boolean,
    environmentVariables?: Readonly<Record<string, string>>,
    createSite = false,
): Promise<ToolResponse> {
    const projectDirectory = target.root;
    const targetState = await lstat(projectDirectory).catch(() => null);
    if (!targetState?.isDirectory() || targetState.isSymbolicLink()) {
        throw new Error(`Deploy target '${target.name}' root is not a regular directory: ${projectDirectory}`);
    }
    const requestedId = target.config.id;
    const listResponse = await http.get(`/v1/projects/${encodeURIComponent(projectRef)}/frontend/deployments`);
    if (!listResponse.ok) throw new Error(`Failed to list frontend deployments (HTTP ${listResponse.status})`);
    const deployments = deploymentList(listResponse.data);
    const pkgName = await packageName(projectDirectory);
    let selected: FrontendDeployment;
    if (deployments.length === 0 && createSite && !requestedId) {
        const created = await http.post(`/v1/projects/${encodeURIComponent(projectRef)}/frontend/deployments`, {
            name: target.config.name || pkgName || basename(projectDirectory) || "web",
            framework: target.config.framework || "static",
            ...(target.config.buildCommand ? { build_command: target.config.buildCommand } : {}),
            ...(target.config.outputDirectory ? { output_dir: target.config.outputDirectory } : {}),
            ...(target.config.runtimeConfig
                ? { cache_rules: [{ path: "/_supacloud/runtime-config.json", cache_control: "no-store" }] }
                : {}),
        });
        if (!created.ok) {
            throw new Error(`Failed to create frontend deployment (HTTP ${created.status})`);
        }
        selected = frontendDeployment(created.data);
    } else {
        selected = selectDeployment(deployments, requestedId, pkgName, target.config.name);
    }
    const configuredBuildCommand = String(target.config.buildCommand || selected.buildCommand || "").trim();
    const buildCommand = configuredBuildCommand || (skipBuild ? "" : await defaultBuildCommand(projectDirectory, configRoot));
    const configuredOutput = String(target.config.outputDirectory || "").trim();
    const remoteOutput = selected.outputDirectory && selected.outputDirectory !== "." ? selected.outputDirectory : "";
    const outputDirectory = resolveInsideProject(
        projectDirectory,
        configuredOutput || remoteOutput || defaultOutputDirectory(selected.framework),
    );
    const parsedDeployCfg = await readDeployConfig(configRoot).catch(() => ({} as DeployConfig));
    const localPublicVars: Record<string, string> = {
        ...(parsedDeployCfg.publicVars ?? {}),
        ...readPublicLocalVars(configRoot),
        ...(projectDirectory !== configRoot ? readPublicLocalVars(projectDirectory) : {}),
    };
    const mergedBuildValues = environmentVariables
        ? { ...localPublicVars, ...environmentVariables }
        : (Object.keys(localPublicVars).length > 0 ? { ...localPublicVars, ...process.env } as Readonly<Record<string, string>> : undefined);
    let build = createBuildEnvironment(target.config.buildEnv, mergedBuildValues);
    if ((!skipBuild || target.config.runtimeConfig === true) && build.missing.length > 0) {
        const remotePublicVars = await resolvePublicProjectBuildVars(http, projectRef, build.missing);
        if (Object.keys(remotePublicVars).length > 0) {
            build = createBuildEnvironment(
                target.config.buildEnv,
                { ...remotePublicVars, ...(mergedBuildValues ?? process.env as Readonly<Record<string, string>>) },
            );
        }
    }
    assertBuildEnvironment(build, skipBuild);
    if (!skipBuild) {
        await runBuild(buildCommand, projectDirectory, build.env, json);
    }

    const actualOutput = await realpath(outputDirectory).catch(() => null);
    if (actualOutput !== null) resolveInsideProject(await realpath(projectDirectory), actualOutput);
    if (target.config.runtimeConfig === true) {
        await writeRuntimeConfigIntoOutputDir(outputDirectory, build.env, target.config.buildEnv);
    }
    const manifest = await collectFrontendManifest(outputDirectory);
    return publishFrontendRelease(
        http, projectRef, selected.id,
        { manifest, createArchive: () => createFrontendArchive(outputDirectory) },
        manifest.treeSha256,
    );
}

export interface BuiltAndPublishedFrontendResult {
    deployment: FrontendDeployment;
    releaseResponse: ToolResponse;
    injectedPublicEnv: string[];
}

export async function buildAndPublishFrontendDirectory(
    http: HttpTransport,
    input: {
        projectRef: string;
        projectDirectory: string;
        configRoot: string;
        deploymentId?: string;
        deploymentName?: string;
        framework?: string;
        buildCommand?: string;
        outputDirectory?: string;
        buildEnv?: string[];
        runtimeConfig?: boolean;
        defaultBuildEnv?: readonly string[];
        environmentName?: string;
        skipBuild?: boolean;
        json?: boolean;
        environmentVariables?: Readonly<Record<string, string>>;
    },
): Promise<BuiltAndPublishedFrontendResult> {
    const projectDirectory = input.projectDirectory;
    const targetState = await lstat(projectDirectory).catch(() => null);
    if (!targetState?.isDirectory() || targetState.isSymbolicLink()) {
        throw new Error(`Frontend directory is not a regular directory: ${projectDirectory}`);
    }
    const listResponse = await http.get(`/v1/projects/${encodeURIComponent(input.projectRef)}/frontend/deployments`);
    if (!listResponse.ok) {
        throw new Error(`Failed to list frontend deployments (HTTP ${listResponse.status})`);
    }
    const parsedDeployCfgForCreate = await readDeployConfig(input.configRoot, input.environmentName).catch(() => ({} as DeployConfig));
    let deployments = deploymentList(listResponse.data);
    let selected: FrontendDeployment;
    const pkgName = await packageName(projectDirectory);
    if (deployments.length === 0) {
        const name = input.deploymentName || pkgName || basename(projectDirectory) || "web";
        const framework = input.framework || "react";
        const created = await http.post(`/v1/projects/${encodeURIComponent(input.projectRef)}/frontend/deployments`, {
            name,
            framework,
            ...(input.buildCommand ? { build_command: input.buildCommand } : {}),
            ...(input.outputDirectory ? { output_dir: input.outputDirectory } : {}),
            ...((input.runtimeConfig ?? parsedDeployCfgForCreate?.frontend?.runtimeConfig)
                ? { cache_rules: [{ path: "/_supacloud/runtime-config.json", cache_control: "no-store" }] }
                : {}),
        });
        if (!created.ok) {
            throw new Error(`Failed to create frontend deployment (HTTP ${created.status})`);
        }
        selected = frontendDeployment(created.data);
    } else {
        selected = selectDeployment(deployments, input.deploymentId, pkgName, input.deploymentName);
    }

    const skipBuild = input.skipBuild === true;
    const configuredBuildCommand = String(input.buildCommand || selected.buildCommand || "").trim();
    const buildCommand = configuredBuildCommand || (skipBuild ? "" : await defaultBuildCommand(projectDirectory, input.configRoot));
    const configuredOutput = String(input.outputDirectory || "").trim();
    const remoteOutput = selected.outputDirectory && selected.outputDirectory !== "." ? selected.outputDirectory : "";
    const outputDirectory = resolveInsideProject(
        projectDirectory,
        configuredOutput || remoteOutput || defaultOutputDirectory(selected.framework),
    );
    const parsedDeployCfg = parsedDeployCfgForCreate;
    const runtimeConfigEnabled = input.runtimeConfig ?? parsedDeployCfg.frontend?.runtimeConfig === true;
    const localPublicVars: Record<string, string> = {
        ...(parsedDeployCfg.publicVars ?? {}),
        ...readPublicLocalVars(input.configRoot),
        ...(projectDirectory !== input.configRoot ? readPublicLocalVars(projectDirectory) : {}),
    };
    const mergedBuildValues = input.environmentVariables
        ? { ...localPublicVars, ...input.environmentVariables }
        : (Object.keys(localPublicVars).length > 0 ? { ...localPublicVars, ...process.env } as Readonly<Record<string, string>> : undefined);
    let build = createBuildEnvironment(input.buildEnv, mergedBuildValues, input.defaultBuildEnv);
    const injectedPublicEnv: string[] = [];
    if ((!skipBuild || runtimeConfigEnabled) && build.missing.length > 0) {
        const remotePublicVars = await resolvePublicProjectBuildVars(http, input.projectRef, build.missing);
        if (Object.keys(remotePublicVars).length > 0) {
            injectedPublicEnv.push(...Object.keys(remotePublicVars));
            build = createBuildEnvironment(
                input.buildEnv,
                { ...remotePublicVars, ...(mergedBuildValues ?? process.env as Readonly<Record<string, string>>) },
                input.defaultBuildEnv,
            );
        }
    }
    assertBuildEnvironment(build, skipBuild);
    if (!skipBuild) {
        await runBuild(buildCommand, projectDirectory, build.env, input.json === true);
    }

    const actualOutput = await realpath(outputDirectory).catch(() => null);
    if (actualOutput !== null) resolveInsideProject(await realpath(projectDirectory), actualOutput);
    if (runtimeConfigEnabled) {
        await writeRuntimeConfigIntoOutputDir(outputDirectory, build.env, input.buildEnv);
    }
    const manifest = await collectFrontendManifest(outputDirectory);
    const releaseResponse = await publishFrontendRelease(
        http, input.projectRef, selected.id,
        { manifest, createArchive: () => createFrontendArchive(outputDirectory) },
        manifest.treeSha256,
    );
    return { deployment: selected, releaseResponse, injectedPublicEnv };
}

export async function publishWorkspaceFrontend(http: HttpTransport, input: {
    projectRef: string;
    environment: string;
    deploymentId: string;
    root: string;
    buildCommand: string;
    skipBuild: boolean;
    json: boolean;
    environmentVariables: Readonly<Record<string, string>>;
}): Promise<ToolResponse> {
    const { frontend, targets, application, defaultTarget } = await readDeployConfig(input.root);
    if (!frontend || targets || application || defaultTarget || (frontend.root && frontend.root !== ".")) {
        throw new Error("Workspace publish requires a site-local supacloud.json with a single frontend rooted in that directory");
    }
    if (frontend.id && frontend.id !== input.deploymentId) {
        throw new Error("Site-local frontend.id does not match the planned frontend deployment");
    }
    if (frontend.buildCommand && frontend.buildCommand !== input.buildCommand) {
        throw new Error("Site-local frontend.buildCommand does not match the workspace build");
    }
    await requireProjectDeploymentProtocol(http, input.projectRef, input.environment);
    return publishConfiguredFrontend(http, input.projectRef, input.root, {
        name: "frontend",
        root: input.root,
        config: { ...frontend, type: "frontend", id: input.deploymentId, buildCommand: input.buildCommand },
    }, input.skipBuild, input.json, input.environmentVariables);
}

export function registerDeployTools(
    server: ToolServer,
    http: HttpTransport,
    options: DeployToolOptions = {},
): void {
    registerTool(server,
        "deploy",
        "Build and publish the linked project with one command",
        deployToolSchema,
        async (args) => {
            const invocationDirectory = resolve(String(args.cwd || options.cwd || process.cwd()));
            if (args.action === "init") {
                return initializeProject({
                    ...(typeof args.root === "string" ? { root: args.root } : {}),
                    ...(args.format === "json" ? { format: "json" } : {}),
                }, { cwd: invocationDirectory });
            }
            const projectRef = String(args.ref || options.projectRef || "").trim();
            if (!projectRef) throw new Error("A linked project ref is required. Run `supacloud link` or pass --ref");
            if (args.assets_only === true && args.backend === true) throw new Error("Choose either frontend assets or backend deployment");
            if (typeof args.status === "string") {
                if (args.assets_only === true || args.backend === true) throw new Error("Status cannot be combined with publishing options");
                const environmentId = options.environment?.trim() || options.application?.environmentId?.trim() || "test";
                return readProjectDeploymentStatus(http, projectRef, environmentId, args.status);
            }
            const configRoot = await findDeployConfigRoot(invocationDirectory, options.environment ?? undefined);

            const config = await readDeployConfig(configRoot, options.environment ?? undefined);
            const application = options.application?.id
                ? options.application
                : config.application ? {
                    ...config.application, environmentId: options.environment || config.application.environmentId,
                } : undefined;
            const legacyManifest = await hasProjectReleaseManifest(configRoot);
            const useZeroDowntimeBackendSaga =
                args.plan_only === true
                || (config.hasBackend === true && !application?.id && args.assets_only !== true);
            if (useZeroDowntimeBackendSaga && !legacyManifest) {
                const runSaga = options.zeroDowntimeSaga ?? (async (sagaInput) => {
                    const { executeProjectZeroDowntimeSaga } = await import("./graduation-tools");
                    return executeProjectZeroDowntimeSaga({
                        http,
                        projectRef: sagaInput.projectRef,
                        projectDir: sagaInput.configRoot,
                        environment: sagaInput.environment,
                        planOnly: sagaInput.planOnly,
                        backendOnly: sagaInput.backendOnly,
                        skipBuild: sagaInput.skipBuild,
                        allowDestructive: sagaInput.allowDestructive,
                        allowRemove: sagaInput.allowRemove,
                        ...(sagaInput.smokePath ? { smokePath: sagaInput.smokePath } : {}),
                        ...(sagaInput.apiSmokePath ? { apiSmokePath: sagaInput.apiSmokePath } : {}),
                        skipSmoke: sagaInput.skipSmoke,
                        json: sagaInput.json,
                        environmentVariables: options.environmentVariables,
                    });
                });
                return runSaga({
                    projectRef,
                    configRoot,
                    environment: options.environment ?? null,
                    planOnly: args.plan_only === true,
                    backendOnly: args.backend === true,
                    skipBuild: args.skip_build === true,
                    allowDestructive: args.allow_destructive === true,
                    allowRemove: args.allow_remove === true,
                    ...(typeof args.smoke_path === "string" ? { smokePath: args.smoke_path } : {}),
                    ...(typeof args.api_smoke_path === "string" ? { apiSmokePath: args.api_smoke_path } : {}),
                    skipSmoke: args.skip_smoke === true,
                    json: args.format === "json",
                });
            }
            const target = args.backend === true ? null : selectFrontendTarget(configRoot, config);
            const assetsOnly = args.assets_only === true || target !== null;
            if (assetsOnly) {
                if (!target) {
                    throw new Error("Static asset deployment requires a frontend configuration in supacloud.json");
                }
                const environmentId = options.environment?.trim() || application?.environmentId?.trim() || "test";
                if (!Value.Check(ApplicationIdSchema, environmentId)) {
                    throw new Error("Static asset deployment requires --env <name> (or default_environment in supacloud.json)");
                }
                await requireProjectDeploymentProtocol(http, projectRef, environmentId);
                return publishConfiguredFrontend(
                    http, projectRef, configRoot, target,
                    args.skip_build === true, args.format === "json", options.environmentVariables,
                    args.create_site === true,
                );
            }
            if (legacyManifest) {
                throw new Error(`${DEPLOYMENT_UPGRADE} Replace deploy-manifest.json with the current application delivery configuration; no remote mutation was performed.`);
            }
            if (application?.id) {
                if (!options.applicationRelease) {
                    throw new Error("Application release support is unavailable in this CLI context");
                }
                const environmentId = application.environmentId?.trim();
                if (!environmentId || !Value.Check(ApplicationIdSchema, environmentId)
                    || !Value.Check(ApplicationIdSchema, application.id)) {
                    throw new Error("Application profile requires SUPACLOUD_APPLICATION_ENVIRONMENT_ID, --env <name>, or default_environment in supacloud.json");
                }
                const configurationPath = application.configurationPath?.trim();
                const configurationId = application.configurationId?.trim();
                if (configurationPath && configurationId) {
                    throw new Error("Application profile must set only one of SUPACLOUD_APPLICATION_CONFIGURATION_PATH or SUPACLOUD_APPLICATION_CONFIGURATION_ID");
                }
                const edgeTargets = Object.entries(config.targets ?? {}).filter(
                    (entry): entry is [string, DeployTargetConfig] => entry[1].type === "edge_function",
                );
                let functionReleaseResult: unknown;
                if (edgeTargets.length > 0) {
                    const manifestEntries = edgeTargets.map(([targetKey, fnTarget]) => {
                        const slug = (fnTarget.slug ?? fnTarget.name ?? targetKey).trim();
                        const relRoot = (fnTarget.root ?? ".").trim();
                        const entry = (fnTarget.entrypoint ?? "index.ts").trim();
                        const normalizedEntry = relRoot === "." ? entry : join(relRoot, entry).replaceAll("\\", "/");
                        return {
                            slug,
                            entrypoint: normalizedEntry,
                            ...(fnTarget.framework ? { framework: fnTarget.framework } : {}),
                            ...(typeof fnTarget.verifyJwt === "boolean" ? { verify_jwt: fnTarget.verifyJwt } : {}),
                        };
                    });
                    const tempDir = await mkdtemp(join(tmpdir(), "supacloud-fn-release-"));
                    const manifestPath = join(tempDir, "functions-manifest.json");
                    try {
                        await writeFile(manifestPath, JSON.stringify({ functions: manifestEntries }, null, 2), "utf8");
                        const fnDeployRes = await deployFunctionManifest(http, {
                            atomic: true,
                            ref: projectRef,
                            manifest: manifestPath,
                            cwd: configRoot,
                        });
                        if (fnDeployRes.isError) {
                            const detail = fnDeployRes.content
                                .map((item) => item.text)
                                .join(" ")
                                .trim();
                            throw new Error(
                                `Two-phase deployment aborted during Edge Function release phase: ${detail || "unknown error"}. Application release was not executed.`,
                            );
                        }
                        functionReleaseResult = fnDeployRes;
                    } finally {
                        await rm(tempDir, { recursive: true, force: true });
                    }
                }
                await requireProjectDeploymentProtocol(http, projectRef, environmentId);
                await ensureApplicationRuntimeReady(http, {
                    projectRef,
                    applicationId: application.id,
                    environmentId,
                    verifyPostActivation: true,
                });
                const result = await options.applicationRelease({
                    action: "release",
                    ref: projectRef,
                    id: application.id,
                    environment_id: environmentId,
                    root: configRoot,
                    ...(configurationPath ? { configuration_path: configurationPath } : {}),
                    ...(configurationId ? { configuration_id: configurationId } : {}),
                    ...(application.manifestPath ? { manifest_path: application.manifestPath } : {}),
                    ...(args.skip_build === true ? { skip_build: true } : {}),
                    ...(args.format === "json" ? { format: "json" } : {}),
                });
                if (functionReleaseResult && result && typeof result === "object") {
                    return { ...result, edge_function_release: functionReleaseResult };
                }
                return result;
            }

            throw new Error(DEPLOYMENT_UPGRADE);
        },
    );
}
