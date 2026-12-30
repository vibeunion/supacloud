import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Type } from "typebox";
import { optional, stringEnum } from "../schema";
import { registerTool, type ToolInvocation, type ToolResult, type ToolServer } from "../tool-server";
import type { HttpTransport } from "../transports/http";
import {
    buildAndPublishFrontendDirectory,
    createBuildEnvironment,
    readDeployConfig,
    resolvePublicProjectBuildVars,
    runShellBuildCommand,
} from "./deploy-tools";
import { collectFrontendManifest } from "./frontend-release-blobs";
import { rollbackFrontendRelease } from "./frontend-release-control";
import { deployFunctionManifest } from "./project-function-release";
import {
    runHostedCompatPreflight,
    type HostedCompatBackendSchedule,
    type HostedCompatPreflightReport,
    type HostedCompatStorageBucket,
} from "./hosted-compat-preflight";
import { runShipStatus } from "./ship-status";
import { registerStorageTools } from "./storage-tools";

function record(value: unknown): Record<string, unknown> | null {
    return isRecord(value) ? value : null;
}

/**
 * Read-only description of what a deploy would change. Nothing here writes:
 * migrations, storage buckets, function releases, and schedules are read back,
 * the static tree is hashed locally, and any failure degrades to an `unreadable`
 * state instead of an error.
 */
export interface DeployPlan {
    project_ref: string;
    migrations: {
        pending: string[];
        already_applied: string[];
        local_version_collisions: string[];
        checksum_drift: string[];
        remote_only: string[];
        state: "present" | "unreadable";
    };
    storage_config?: {
        managed: boolean;
        desired_file_size_limit: number | null;
        remote_file_size_limit: number | null;
        remote_custom_file_size_limit: number | null;
        platform_max_upload_bytes: number | null;
        action: "update" | "unchanged" | "unmanaged" | "unreadable";
    };
    storage_buckets: {
        managed: boolean;
        create: string[];
        update: string[];
        unchanged: string[];
        unmanaged_remote: string[];
        state: "present" | "unmanaged" | "unreadable";
    };
    functions: {
        active: string[];
        added: string[];
        removed: string[];
        state: "present" | "absent" | "unreadable";
    };
    schedules: {
        managed: boolean;
        create: string[];
        update: string[];
        delete: string[];
        state: "present" | "unmanaged" | "unreadable";
    };
    static: {
        reason?: string;
        deployment_id: string | null;
        output_directory: string | null;
        present: boolean;
        local_tree_sha256: string | null;
        local_file_count: number | null;
        active_release_id: string | null;
        active_tree_sha256: string | null;
        upload: "none" | "archive" | "unknown";
        state: "present" | "not_configured" | "unreadable";
    };
    auto_rollback_eligible?: boolean;
    plan_sha256?: string;
}

function canonicalizePlanJson(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalizePlanJson);
    if (!value || typeof value !== "object") return value;
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([key, item]) => key !== "plan_sha256" && item !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return Object.fromEntries(entries.map(([key, item]) => [key, canonicalizePlanJson(item)]));
}

export function computeDeployPlanSha256(plan: DeployPlan): string {
    return createHash("sha256")
        .update(JSON.stringify(canonicalizePlanJson(plan)), "utf8")
        .digest("hex");
}

function stringList(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function equalDeclaredMimeTypes(remoteCandidate: unknown, expected: readonly string[]): boolean {
    if (expected.length === 0 && (remoteCandidate === null || (Array.isArray(remoteCandidate) && remoteCandidate.length === 0))) {
        return true;
    }
    return Array.isArray(remoteCandidate)
        && remoteCandidate.length === expected.length
        && remoteCandidate.every((item, idx) => item === expected[idx]);
}

function storageBucketNeedsUpdate(remote: Record<string, unknown>, desired: HostedCompatStorageBucket): boolean {
    if (remote["public"] !== desired.public) return true;
    if (desired.fileSizeLimit !== undefined && remote["file_size_limit"] !== desired.fileSizeLimit) return true;
    if (desired.allowedMimeTypes !== undefined
        && !equalDeclaredMimeTypes(remote["allowed_mime_types"], desired.allowedMimeTypes)) {
        return true;
    }
    return false;
}

async function describeDeployPlan(input: {
    http: { get<T = unknown>(path: string, options?: { maxJsonBytes?: number }): Promise<{ ok: boolean; status: number; data: T }> };
    projectDir: string;
    projectRef: string;
    environment?: string | null;
    discovered: HostedCompatPreflightReport["discovered"];
}): Promise<DeployPlan> {
    const { http, projectDir, projectRef, environment, discovered } = input;
    const migRecon = discovered.migrationReconciliation;
    const plan: DeployPlan = {
        project_ref: projectRef,
        migrations: migRecon && migRecon.remote_total !== null
            ? {
                pending: migRecon.pending.map((entry) => entry.file),
                already_applied: migRecon.already_applied.map((entry) => entry.file),
                local_version_collisions: migRecon.local_version_collisions.map(
                    (collision) => `${collision.version} (${collision.files.join(", ")})`,
                ),
                checksum_drift: migRecon.checksum_drift.map(
                    (drift) => `${drift.file} (${drift.reason})`,
                ),
                remote_only: migRecon.remote_only.map((entry) => entry.version),
                state: "present",
            }
            : {
                pending: [],
                already_applied: [],
                local_version_collisions: migRecon
                    ? migRecon.local_version_collisions.map((c) => `${c.version} (${c.files.join(", ")})`)
                    : [],
                checksum_drift: [],
                remote_only: [],
                state: "unreadable",
            },
        storage_config: {
            managed: discovered.storageFileSizeLimitManaged,
            desired_file_size_limit: discovered.storageFileSizeLimit,
            remote_file_size_limit: null,
            remote_custom_file_size_limit: null,
            platform_max_upload_bytes: null,
            action: discovered.storageFileSizeLimitManaged ? "unreadable" : "unmanaged",
        },
        storage_buckets: {
            managed: discovered.storageBucketsManaged,
            create: [],
            update: [],
            unchanged: [],
            unmanaged_remote: [],
            state: discovered.storageBucketsManaged ? "unreadable" : "unmanaged",
        },
        functions: { active: [], added: [], removed: [], state: "unreadable" },
        schedules: { managed: discovered.schedulesManaged, create: [], update: [], delete: [], state: discovered.schedulesManaged ? "unreadable" : "unmanaged" },
        static: {
            deployment_id: null, output_directory: null, present: false, local_tree_sha256: null,
            local_file_count: null, active_release_id: null, active_tree_sha256: null,
            upload: "unknown", state: "not_configured",
        },
    };

    if (discovered.storageFileSizeLimitManaged && discovered.storageFileSizeLimit !== null) {
        const storageCfgRes = await http.get<unknown>(
            `/v1/projects/${encodeURIComponent(projectRef)}/storage/config`,
            { maxJsonBytes: 128 * 1024 },
        ).catch(() => null);
        const cfgObj = storageCfgRes?.ok ? record(storageCfgRes.data) : null;
        if (cfgObj && typeof cfgObj["fileSizeLimit"] === "number") {
            const remoteEffective = cfgObj["fileSizeLimit"];
            const remoteCustom = typeof cfgObj["customFileSizeLimit"] === "number" ? cfgObj["customFileSizeLimit"] : null;
            const platformMax = typeof cfgObj["platformMaxUploadBytes"] === "number" ? cfgObj["platformMaxUploadBytes"] : null;
            const needsUpdate = remoteCustom !== discovered.storageFileSizeLimit && remoteEffective !== discovered.storageFileSizeLimit;
            plan.storage_config = {
                managed: true,
                desired_file_size_limit: discovered.storageFileSizeLimit,
                remote_file_size_limit: remoteEffective,
                remote_custom_file_size_limit: remoteCustom,
                platform_max_upload_bytes: platformMax,
                action: needsUpdate ? "update" : "unchanged",
            };
        }
    }

    if (discovered.storageBucketsManaged) {
        const bucketsRes = await http.get<unknown>(
            `/v1/projects/${encodeURIComponent(projectRef)}/storage/buckets`,
            { maxJsonBytes: 512 * 1024 },
        ).catch(() => null);
        if (bucketsRes?.ok && Array.isArray(bucketsRes.data)) {
            const remoteById = new Map<string, Record<string, unknown>>();
            for (const raw of bucketsRes.data) {
                const b = record(raw);
                if (b && typeof b["id"] === "string") {
                    remoteById.set(b["id"], b);
                }
            }
            const desiredIds = new Set(discovered.storageBuckets.map((b) => b.id));
            const create: string[] = [];
            const update: string[] = [];
            const unchanged: string[] = [];
            for (const desired of discovered.storageBuckets) {
                const current = remoteById.get(desired.id);
                if (!current) {
                    create.push(desired.id);
                } else if (storageBucketNeedsUpdate(current, desired)) {
                    update.push(desired.id);
                } else {
                    unchanged.push(desired.id);
                }
            }
            const unmanagedRemote = [...remoteById.keys()].filter((id) => !desiredIds.has(id)).sort();
            plan.storage_buckets = {
                managed: true,
                create,
                update,
                unchanged,
                unmanaged_remote: unmanagedRemote,
                state: "present",
            };
        }
    }

    const release = await http.get<Record<string, unknown>>(`/v1/projects/${encodeURIComponent(projectRef)}/function-releases`, { maxJsonBytes: 512 * 1024 }).catch(() => null);
    if (release?.ok) {
        const value = record(release.data);
        const active = Array.isArray(value?.["functions"])
            ? (value!["functions"] as unknown[]).map((entry) => (isRecord(entry) ? entry["slug"] : undefined)).filter((slug): slug is string => typeof slug === "string")
            : [];
        const desired = discovered.functions;
        plan.functions = {
            active: [...active].sort(),
            added: desired.filter((slug) => !active.includes(slug)).sort(),
            removed: active.filter((slug) => !desired.includes(slug)).sort(),
            state: "present",
        };
    }

    const schedules = await http.get<Record<string, unknown>>(`/v1/projects/${encodeURIComponent(projectRef)}/scheduled-functions`, { maxJsonBytes: 512 * 1024 }).catch(() => null);
    if (schedules?.ok && plan.schedules.managed) {
        const value = record(schedules.data);
        const observed = Array.isArray(value?.["schedules"])
            ? (value!["schedules"] as unknown[]).map((entry) => record(entry)).filter((entry): entry is Record<string, unknown> => entry !== null)
            : [];
        const bySlug = new Map<string, Record<string, unknown>>();
        for (const entry of observed) {
            if (typeof entry["slug"] === "string") bySlug.set(entry["slug"], entry);
        }
        const desired = new Map(discovered.schedules.map((schedule) => [schedule.slug, schedule] as const));
        const create = [...desired.keys()].filter((slug) => !bySlug.has(slug));
        const remove = [...bySlug.keys()].filter((slug) => !desired.has(slug));
        const update = [...desired.entries()].filter(([slug, schedule]) => {
            const current = bySlug.get(slug);
            if (!current) return false;
            const policy = declaredSchedulePolicy(schedule);
            const policyDrift = Object.entries(policy).some(([field, declared]) => (
                current[field] !== undefined && current[field] !== declared
            ));
            return current["name"] !== schedule.name || current["cron"] !== schedule.cron
                || current["method"] !== schedule.method || current["enabled"] !== true
                || current["body_empty"] !== true || stringList(current["header_names"]).length > 0
                || policyDrift;
        }).map(([slug]) => slug);
        plan.schedules = { managed: true, create, update, delete: remove, state: "present" };
    }

    const config = await readSupacloudFrontendConfig(projectDir, environment);
    if (config?.id) {
        plan.static.deployment_id = config.id;
        const outputDirectory = config.outputDirectory ? resolve(config.frontendRoot, config.outputDirectory) : null;
        plan.static.output_directory = outputDirectory;
        if (outputDirectory && existsSync(outputDirectory)) {
            try {
                const collected = await collectFrontendManifest(outputDirectory);
                plan.static.present = true;
                plan.static.local_tree_sha256 = collected.treeSha256;
                plan.static.local_file_count = collected.fileCount;
            } catch {
                plan.static.state = "unreadable";
            }
        }
        const snapshot = await http.get<Record<string, unknown>>(
            `/v1/projects/${encodeURIComponent(projectRef)}/frontend/deployments/${encodeURIComponent(config.id)}/active-release`,
            { maxJsonBytes: 512 * 1024 },
        ).catch(() => null);
        if (!snapshot || !snapshot.ok) {
            plan.static.state = "unreadable";
            plan.static.reason = snapshot
                ? `frontend deployment ${config.id} is not readable in project ${projectRef} (HTTP ${snapshot.status}); `
                    + "bind it per environment with context.environments.<env>.frontend_id or select the matching environment"
                : `frontend deployment ${config.id} could not be read`;
        } else {
            const value = record(snapshot.data);
            const activeId = value?.["active_release_id"];
            plan.static.active_release_id = typeof activeId === "string" ? activeId : null;
            plan.static.state = "present";
            if (typeof activeId === "string") {
                const detail = await http.get<Record<string, unknown>>(
                    `/v1/projects/${encodeURIComponent(projectRef)}/frontend/deployments/${encodeURIComponent(config.id)}/releases/${activeId}`,
                    { maxJsonBytes: 512 * 1024 },
                ).catch(() => null);
                const releaseValue = detail?.ok ? record(record(detail.data)?.["release"]) : null;
                const tree = releaseValue?.["tree_sha256"];
                plan.static.active_tree_sha256 = typeof tree === "string" ? tree : null;
            }
        }
        if (plan.static.state === "present") {
            plan.static.upload = plan.static.local_tree_sha256 !== null && plan.static.active_tree_sha256 !== null
                ? (plan.static.local_tree_sha256 === plan.static.active_tree_sha256 ? "none" : "archive")
                : "unknown";
        }
    }
    plan.auto_rollback_eligible = discovered.autoRollbackEligible ?? true;
    plan.plan_sha256 = computeDeployPlanSha256(plan);
    return plan;
}

/**
 * Resolve the frontend deployment for the selected environment using the same
 * JSONC + `context.environments.<env>.frontend_id` precedence as write-path deploy.
 */
async function readSupacloudFrontendConfig(
    projectDir: string,
    environment?: string | null,
): Promise<{ id: string; frontendRoot: string; outputDirectory: string | null } | null> {
    try {
        const deployConfig = await readDeployConfig(projectDir, environment ?? undefined);
        if (deployConfig.environmentFrontendId === null) return null;
        const frontend = deployConfig.frontend;
        const id = frontend?.id?.trim();
        if (!id) return null;
        const frontendRoot = frontend?.root ? resolve(projectDir, frontend.root) : projectDir;
        return {
            id,
            frontendRoot,
            outputDirectory: frontend?.outputDirectory ?? null,
        };
    } catch {
        return null;
    }
}

export interface GraduationToolOptions {
    http?: HttpTransport;
    projectRef?: string;
    environment?: string | null;
    cwd: string;
    environmentVariables?: Readonly<Record<string, string>>;
    pushMigrations?: ToolInvocation;
    deployFunction?: ToolInvocation;
    applySchedule?: ToolInvocation;
    applyStorage?: ToolInvocation;
    fetchFn?: typeof fetch;
}

interface BranchCreateRecord {
    branchRef: string;
    name: string;
}

export interface SmokeCheckResult {
    skipped: boolean;
    frontendUrl: string | null;
    frontendStatus: number | null;
    apiUrl: string | null;
    apiStatus: number | null;
    ok: boolean;
    error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireProjectRef(rawRef: unknown, fallback?: string): string {
    const ref = typeof rawRef === "string" && rawRef.trim() ? rawRef.trim() : fallback || "";
    if (!ref) {
        throw new Error("'ref' is required (pass --ref or run `supacloud link`)");
    }
    return ref;
}

function defaultPreviewBranchName(projectDir: string): string {
    const base = basename(projectDir).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "app";
    const suffix = Date.now().toString(36).slice(-5);
    return `preview-${base.slice(0, 24)}-${suffix}`;
}

function parseBranchCreateResponse(data: unknown, fallbackName: string): BranchCreateRecord {
    if (!isRecord(data)) {
        throw new Error("Invalid branch creation response from Management API");
    }
    const candidate = isRecord(data.branch) ? data.branch : data;
    const branchRef = typeof candidate.branch_ref === "string" && candidate.branch_ref.trim()
        ? candidate.branch_ref.trim()
        : typeof candidate.ref === "string" && candidate.ref.trim()
            ? candidate.ref.trim()
            : typeof candidate.id === "string" && candidate.id.trim()
                ? candidate.id.trim()
                : "";
    if (!branchRef) {
        throw new Error("Branch creation response is missing branch_ref / ref");
    }
    const name = typeof candidate.name === "string" && candidate.name.trim()
        ? candidate.name.trim()
        : fallbackName;
    return { branchRef, name };
}

export function formatDeployPlan(plan: DeployPlan): string {
    const lines: string[] = ["", "Deploy plan (read-only):"];
    if (plan.migrations.state === "present") {
        lines.push(
            `  Migrations: ${plan.migrations.pending.length} pending, ${plan.migrations.already_applied.length} applied`
            + (plan.migrations.checksum_drift.length > 0 ? `, drift ${plan.migrations.checksum_drift.join(", ")}` : "")
            + (plan.migrations.remote_only.length > 0 ? `, remote-only ${plan.migrations.remote_only.length}` : ""),
        );
    }
    if (plan.storage_config?.managed) {
        lines.push(plan.storage_config.action === "unreadable"
            ? "  Storage limit: skipped (project storage config unreadable)"
            : `  Storage limit: ${plan.storage_config.action} (${String(plan.storage_config.desired_file_size_limit)} bytes)`);
    }
    if (plan.storage_buckets.managed) {
        lines.push(plan.storage_buckets.state === "present"
            ? `  Storage buckets: create ${plan.storage_buckets.create.join(", ") || "(none)"},`
                + ` update ${plan.storage_buckets.update.join(", ") || "(none)"},`
                + ` unchanged ${plan.storage_buckets.unchanged.join(", ") || "(none)"}`
                + (plan.storage_buckets.unmanaged_remote.length > 0
                    ? `, preserve unmanaged ${plan.storage_buckets.unmanaged_remote.join(", ")}`
                    : "")
            : "  Storage buckets: skipped (bucket state unreadable)");
    }
    lines.push(plan.functions.state === "present"
        ? `  Functions: ${plan.functions.active.length} active, add ${plan.functions.added.join(", ") || "(none)"},`
            + ` remove ${plan.functions.removed.join(", ") || "(none)"}`
        : "  Functions: skipped (release state unreadable)");
    lines.push(plan.schedules.state === "present"
        ? `  Schedules: create ${plan.schedules.create.join(", ") || "(none)"},`
            + ` update ${plan.schedules.update.join(", ") || "(none)"},`
            + ` delete ${plan.schedules.delete.join(", ") || "(none)"}`
        : `  Schedules: ${plan.schedules.state === "unmanaged" ? "not managed by this backend" : "skipped (schedule state unreadable)"}`);
    if (plan.static.state === "not_configured") {
        lines.push("  Frontend: no frontend deployment configured");
    } else if (plan.static.state === "unreadable") {
        lines.push(`  Frontend: skipped (${plan.static.reason ?? "output directory or release state unreadable"})`);
    } else {
        lines.push(`  Frontend: active ${plan.static.active_release_id ?? "(none)"},`
            + ` would ${plan.static.upload === "none" ? "reuse the active release"
                : plan.static.upload === "archive" ? "upload a new archive" : "upload (comparison unavailable)"}`);
    }
    return lines.join("\n");
}

function formatPreflightReport(report: HostedCompatPreflightReport): string {
    const lines: string[] = [
        report.ok
            ? "✅ Hosted compatibility preflight passed"
            : `❌ Hosted compatibility preflight failed (${report.blockers.length} blocker(s))`,
        `Project directory: ${report.projectDir}`,
        `Discovered: ${report.discovered.migrations.length} migration(s), ${report.discovered.functions.length} edge function(s), frontend=${report.discovered.hasFrontend ? "yes" : "no"}`,
        `Backend roots: migrations=${report.discovered.backendRoots.migrations}, functions=${report.discovered.backendRoots.functions}`,
        ...(report.discovered.backendBuildCommand ? [`Backend build: ${report.discovered.backendBuildCommand}`] : []),
        ...(report.discovered.backendBundlesDir ? [`Backend bundlesDir: ${report.discovered.backendBundlesDir}`] : []),
        ...(report.discovered.functionsManaged
            ? [`Backend functions: ${report.discovered.functionEntries.map((entry) => entry.slug).join(", ") || "(none)"}`]
            : []),
        ...(report.discovered.schedulesManaged
            ? [`Backend schedules: ${report.discovered.schedules.map((schedule) => `${schedule.slug}@${schedule.cron}`).join(", ") || "(none)"}`]
            : []),
        ...(report.discovered.storageBucketsManaged
            ? [`Storage buckets: ${report.discovered.storageBuckets.map((bucket) => `${bucket.id}(${bucket.public ? "public" : "private"})`).join(", ") || "(none)"}`]
            : []),
    ];
    if (report.blockers.length > 0) {
        lines.push("", "Blockers:");
        for (const b of report.blockers) {
            lines.push(`  - [${b.code}] ${b.message}${b.file ? ` (${b.file})` : ""}`);
            if (b.hint) lines.push(`    Hint: ${b.hint}`);
        }
    }
    if (report.warnings.length > 0) {
        lines.push("", "Warnings:");
        for (const w of report.warnings) {
            lines.push(`  - [${w.code}] ${w.message}${w.file ? ` (${w.file})` : ""}`);
            if (w.hint) lines.push(`    Hint: ${w.hint}`);
        }
    }
    return lines.join("\n");
}

function extractDeploymentUrlFromReleaseResult(releaseResult: ToolResult): {
    deploymentUrl: string | null;
    releaseId: string | null;
    activationId: string | null;
} {
    const rawText = releaseResult.content[0]?.text ?? "";
    try {
        const parsed = JSON.parse(rawText) as Record<string, unknown>;
        const nestedRelease = isRecord(parsed.release) ? parsed.release : null;
        const releaseId =
            typeof parsed.active_release_id === "string" ? parsed.active_release_id
                : typeof parsed.target_release_id === "string" ? parsed.target_release_id
                    : typeof parsed.release_id === "string" ? parsed.release_id
                        : nestedRelease && typeof nestedRelease.release_id === "string" ? nestedRelease.release_id
                            : null;
        return {
            deploymentUrl: typeof parsed.deployment_url === "string" ? parsed.deployment_url : null,
            releaseId,
            activationId: typeof parsed.activation_id === "string" ? parsed.activation_id : null,
        };
    } catch {
        return { deploymentUrl: null, releaseId: null, activationId: null };
    }
}

async function resolveFunctionDeployExpectation(
    http: HttpTransport,
    targetRef: string,
    slug: string,
): Promise<{ expectedActiveVersion: string; expectedActivationId: string }> {
    const configRes = await http
        .get(`/v1/projects/${encodeURIComponent(targetRef)}/functions/${encodeURIComponent(slug)}/config`)
        .catch(() => null);
    if (configRes?.ok && isRecord(configRes.data)) {
        const activeVersion = configRes.data.active_version;
        const activationId = configRes.data.activation_id;
        return {
            expectedActiveVersion: typeof activeVersion === "number" || typeof activeVersion === "string"
                ? String(activeVersion)
                : "absent",
            expectedActivationId: typeof activationId === "string" && activationId.trim()
                ? activationId.trim()
                : "legacy",
        };
    }
    return {
        expectedActiveVersion: "absent",
        expectedActivationId: "legacy",
    };
}

/**
 * Statuses that prove the project API is up even though the bare REST root is
 * not readable with the published anon key. `/rest/v1/` has no table to read,
 * so 401/403 means "reachable, credentials rejected" — not an outage.
 */
const REACHABLE_API_SMOKE_STATUSES = new Set([401, 403]);

export async function runHttpSmokeCheck(input: {
    fetchFn: typeof fetch;
    frontendUrl: string | null;
    smokePath: string;
    apiUrl: string | null;
    anonKey: string | null;
    apiSmokePath?: string;
    skip: boolean;
}): Promise<SmokeCheckResult> {
    if (input.skip) {
        return {
            skipped: true,
            frontendUrl: input.frontendUrl,
            frontendStatus: null,
            apiUrl: input.apiUrl,
            apiStatus: null,
            ok: true,
        };
    }

    const normalizedPath = input.smokePath.startsWith("/") ? input.smokePath : `/${input.smokePath}`;
    const rawApiPath = input.apiSmokePath?.trim() || "/rest/v1/";
    const normalizedApiPath = rawApiPath.startsWith("/") ? rawApiPath : `/${rawApiPath}`;
    const isDefaultRestRoot = normalizedApiPath === "/rest/v1/" || normalizedApiPath === "/rest/v1";
    let frontendStatus: number | null = null;
    let apiStatus: number | null = null;
    const errors: string[] = [];

    if (input.frontendUrl) {
        const target = new URL(normalizedPath, input.frontendUrl).toString();
        try {
            const res = await input.fetchFn(target, { method: "GET" });
            frontendStatus = res.status;
            if (!res.ok) errors.push(`Frontend smoke GET ${target} returned HTTP ${res.status}`);
        } catch (err) {
            errors.push(`Frontend smoke GET ${target} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    if (input.apiUrl && (input.anonKey || !isDefaultRestRoot)) {
        const apiTarget = `${input.apiUrl.replace(/\/+$/, "")}${normalizedApiPath}`;
        try {
            const res = await input.fetchFn(apiTarget, {
                method: "GET",
                ...(input.anonKey ? { headers: { apikey: input.anonKey } } : {}),
            });
            apiStatus = res.status;
            if (!res.ok && !(isDefaultRestRoot && REACHABLE_API_SMOKE_STATUSES.has(res.status))) {
                errors.push(`API smoke GET ${apiTarget} returned HTTP ${res.status}`);
            }
        } catch (err) {
            errors.push(`API smoke GET ${apiTarget} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    return {
        skipped: false,
        frontendUrl: input.frontendUrl,
        frontendStatus,
        apiUrl: input.apiUrl,
        apiStatus,
        ok: errors.length === 0,
        ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
    };
}

interface StorageBucketConvergenceReceipt {
    ok: boolean;
    created: string[];
    updated: string[];
    unchanged: string[];
    unmanaged_preserved: string[];
}

function createDirectStorageInvocation(http: HttpTransport, projectRef: string): ToolInvocation {
    let invocation: ToolInvocation | null = null;
    const server: ToolServer = {
        tool(name, _description, _schema, callback) {
            if (name === "storage") {
                invocation = (args) => callback(args);
            }
        },
    };
    registerStorageTools(server, http, { projectRef });
    if (!invocation) {
        throw new Error("Storage tool handler could not be initialized");
    }
    return invocation;
}

function parseStorageToolEnvelope(result: ToolResult, action: string): Record<string, unknown> {
    const text = result.content.map((item) => item.text).join("\n");
    if (result.isError) {
        throw new Error(`Storage ${action} failed: ${text}`);
    }
    try {
        const parsed = JSON.parse(text) as unknown;
        if (!isRecord(parsed) || parsed.ok !== true) {
            throw new Error("response is not a success envelope");
        }
        return parsed;
    } catch {
        throw new Error(`Storage ${action} returned an invalid response`);
    }
}

async function convergeStorageBuckets(input: {
    http: HttpTransport;
    targetRef: string;
    desired: readonly HostedCompatStorageBucket[];
    applyStorage?: ToolInvocation;
}): Promise<StorageBucketConvergenceReceipt> {
    const invokeStorage = input.applyStorage ?? createDirectStorageInvocation(input.http, input.targetRef);
    const listResult = await invokeStorage({ action: "list_buckets", ref: input.targetRef });
    const listPayload = parseStorageToolEnvelope(listResult, "list_buckets");
    if (!Array.isArray(listPayload.buckets)) {
        throw new Error("Storage list_buckets response is missing buckets");
    }
    const remoteById = new Map<string, Record<string, unknown>>();
    for (const candidate of listPayload.buckets) {
        if (!isRecord(candidate) || typeof candidate.id !== "string") {
            throw new Error("Storage list_buckets response contains an invalid bucket");
        }
        remoteById.set(candidate.id, candidate);
    }

    const desiredIds = new Set(input.desired.map((b) => b.id));
    const created: string[] = [];
    const updated: string[] = [];
    const unchanged: string[] = [];

    for (const bucket of input.desired) {
        const current = remoteById.get(bucket.id);
        if (!current) {
            const createRes = await invokeStorage({
                action: "create_bucket",
                ref: input.targetRef,
                bucket: bucket.id,
                public: bucket.public,
                ...(bucket.fileSizeLimit !== undefined ? { file_size_limit: bucket.fileSizeLimit } : {}),
                ...(bucket.allowedMimeTypes !== undefined ? { allowed_mime_types: bucket.allowedMimeTypes } : {}),
            });
            parseStorageToolEnvelope(createRes, `create_bucket ${bucket.id}`);
            created.push(bucket.id);
            continue;
        }

        if (!storageBucketNeedsUpdate(current, bucket)) {
            unchanged.push(bucket.id);
            continue;
        }

        const expectedRevision = typeof current.revision === "string" && current.revision.trim()
            ? current.revision.trim()
            : null;
        if (!expectedRevision) {
            throw new Error(`Storage bucket '${bucket.id}' is missing revision metadata required for CAS update`);
        }
        const updateRes = await invokeStorage({
            action: "update_bucket",
            ref: input.targetRef,
            bucket: bucket.id,
            expected_revision: expectedRevision,
            public: bucket.public,
            ...(bucket.fileSizeLimit !== undefined ? { file_size_limit: bucket.fileSizeLimit } : {}),
            ...(bucket.allowedMimeTypes !== undefined ? { allowed_mime_types: bucket.allowedMimeTypes } : {}),
        });
        parseStorageToolEnvelope(updateRes, `update_bucket ${bucket.id}`);
        updated.push(bucket.id);
    }

    const unmanagedPreserved = [...remoteById.keys()].filter((id) => !desiredIds.has(id)).sort();
    return {
        ok: true,
        created,
        updated,
        unchanged,
        unmanaged_preserved: unmanagedPreserved,
    };
}

interface ObservedSchedule {
    id: string;
    name: string;
    slug: string;
    cron: string;
    method: "GET" | "POST";
    enabled: boolean;
    body_empty: boolean;
    header_names: string[];
    overlap_policy?: "skip" | "buffer_one" | "allow";
    max_attempts?: number;
    timeout_seconds?: number;
    updated_at: string;
}

function parseScheduleResponse(result: ToolResult, action: string): Record<string, unknown> {
    const text = result.content.map((item) => item.text).join("\n");
    if (result.isError) throw new Error(`Schedule ${action} failed: ${text}`);
    try {
        const parsed = JSON.parse(text) as unknown;
        if (!isRecord(parsed) || parsed.ok !== true) throw new Error("response is not a success envelope");
        return parsed;
    } catch {
        throw new Error(`Schedule ${action} returned an invalid response`);
    }
}

function observedSchedule(candidate: unknown): ObservedSchedule | null {
    if (!isRecord(candidate)) return null;
    if (typeof candidate.id !== "string" || typeof candidate.name !== "string"
        || typeof candidate.slug !== "string" || typeof candidate.cron !== "string"
        || (candidate.method !== "GET" && candidate.method !== "POST")
        || typeof candidate.enabled !== "boolean" || typeof candidate.body_empty !== "boolean"
        || !Array.isArray(candidate.header_names)
        || candidate.header_names.some((name) => typeof name !== "string")
        || typeof candidate.updated_at !== "string") return null;
    return {
        id: candidate.id,
        name: candidate.name,
        slug: candidate.slug,
        cron: candidate.cron,
        method: candidate.method,
        enabled: candidate.enabled,
        body_empty: candidate.body_empty,
        header_names: candidate.header_names as string[],
        ...(candidate.overlap_policy === undefined
            ? {}
            : { overlap_policy: candidate.overlap_policy as ObservedSchedule["overlap_policy"] }),
        ...(candidate.max_attempts === undefined ? {} : { max_attempts: candidate.max_attempts as number }),
        ...(candidate.timeout_seconds === undefined
            ? {}
            : { timeout_seconds: candidate.timeout_seconds as number }),
        updated_at: candidate.updated_at,
    };
}

interface ScheduleConvergenceReceipt {
    ok: boolean;
    created: string[];
    updated: string[];
    deleted: string[];
    phase: "list" | "create" | "update" | "delete";
    slug?: string;
    error?: string;
}

/** Only the declared policy fields are sent, so an undeclared field keeps the server default. */
function declaredSchedulePolicy(schedule: HostedCompatBackendSchedule): Record<string, unknown> {
    return Object.fromEntries([
        ["overlap_policy", schedule.overlapPolicy],
        ["max_attempts", schedule.maxAttempts],
        ["timeout_seconds", schedule.timeoutSeconds],
    ].filter((entry) => entry[1] !== undefined));
}

function policyDiffers(current: ObservedSchedule, desired: HostedCompatBackendSchedule): boolean {
    const pairs: Array<[unknown, unknown]> = [
        [current.overlap_policy, desired.overlapPolicy],
        [current.max_attempts, desired.maxAttempts],
        [current.timeout_seconds, desired.timeoutSeconds],
    ];
    return pairs.some(([observed, declared]) => declared !== undefined
        && observed !== undefined && observed !== declared);
}

async function convergeBackendSchedules(input: {
    targetRef: string;
    desired: HostedCompatPreflightReport["discovered"]["schedules"];
    applySchedule: ToolInvocation;
}): Promise<ScheduleConvergenceReceipt> {
    const created: string[] = [];
    const updated: string[] = [];
    const deleted: string[] = [];
    let phase: ScheduleConvergenceReceipt["phase"] = "list";
    let slug: string | undefined;
    try {
        const listed = await input.applySchedule({ action: "list", ref: input.targetRef });
        const payload = parseScheduleResponse(listed, "list");
        if (!Array.isArray(payload.schedules)) throw new Error("Schedule list response is missing schedules");
        const observed = payload.schedules.map(observedSchedule);
        if (observed.some((schedule) => schedule === null)) throw new Error("Schedule list response contains an invalid schedule");
        const actual = new Map((observed as ObservedSchedule[]).map((schedule) => [schedule.slug, schedule]));
        const desired = new Map(input.desired.map((schedule) => [schedule.slug, schedule]));
        const directory = await mkdtemp(join(tmpdir(), "supacloud-ship-schedules-"));
        const emptyBody = join(directory, "empty.json");
        await writeFile(emptyBody, "{}", { flag: "wx", mode: 0o600 });
        try {
            for (const [actualSlug, current] of actual) {
                if (desired.has(actualSlug)) continue;
                phase = "delete";
                slug = actualSlug;
                parseScheduleResponse(await input.applySchedule({
                    action: "delete",
                    ref: input.targetRef,
                    schedule_id: current.id,
                    expected_updated_at: current.updated_at,
                }), `delete ${actualSlug}`);
                deleted.push(actualSlug);
            }
            for (const [desiredSlug, schedule] of desired) {
                slug = desiredSlug;
                const current = actual.get(desiredSlug);
                if (!current) {
                    phase = "create";
                    parseScheduleResponse(await input.applySchedule({
                        action: "create",
                        ref: input.targetRef,
                        name: schedule.name,
                        slug: schedule.slug,
                        cron: schedule.cron,
                        method: schedule.method,
                        ...declaredSchedulePolicy(schedule),
                    }), `create ${desiredSlug}`);
                    created.push(desiredSlug);
                    continue;
                }
                const policyDrift = declaredSchedulePolicy(schedule) !== undefined
                    && policyDiffers(current, schedule);
                const drift = current.name !== schedule.name || current.cron !== schedule.cron
                    || current.method !== schedule.method || !current.enabled
                    || !current.body_empty || current.header_names.length > 0
                    || policyDrift;
                if (!drift) continue;
                phase = "update";
                parseScheduleResponse(await input.applySchedule({
                    action: "update",
                    ref: input.targetRef,
                    schedule_id: current.id,
                    expected_updated_at: current.updated_at,
                    name: schedule.name,
                    cron: schedule.cron,
                    method: schedule.method,
                    enabled: true,
                    ...declaredSchedulePolicy(schedule),
                    ...(!current.body_empty ? { body_file: emptyBody } : {}),
                    ...(current.header_names.length > 0 ? { header_env: "{}" } : {}),
                }), `update ${desiredSlug}`);
                updated.push(desiredSlug);
            }
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
        return { ok: true, created, updated, deleted, phase };
    } catch (error) {
        return {
            ok: false,
            created,
            updated,
            deleted,
            phase,
            ...(slug ? { slug } : {}),
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

interface PreDeployFunctionReleaseSnapshot {
    activeReleaseId: string | null;
    functions: Array<{ slug: string; version: string }>;
}

async function readPreDeployFunctionReleaseSnapshot(
    http: HttpTransport,
    projectRef: string,
): Promise<PreDeployFunctionReleaseSnapshot | null> {
    const res = await http
        .get(`/v1/projects/${encodeURIComponent(projectRef)}/function-releases`, { maxJsonBytes: 256 * 1024 })
        .catch(() => null);
    const data = res?.ok ? record(res.data) : null;
    if (!data || !Array.isArray(data.functions)) return null;
    const functions: Array<{ slug: string; version: string }> = [];
    for (const candidate of data.functions) {
        const entry = record(candidate);
        if (entry && typeof entry.slug === "string" && typeof entry.version === "string" && entry.slug && entry.version) {
            functions.push({ slug: entry.slug, version: entry.version });
        }
    }
    const activeReleaseId = typeof data.active_release_id === "string" ? data.active_release_id : null;
    return { activeReleaseId, functions };
}

async function readPreDeployFrontendReleaseId(
    http: HttpTransport,
    projectRef: string,
    deploymentId: string | undefined,
): Promise<string | null> {
    if (!deploymentId) return null;
    const res = await http
        .get(`/v1/projects/${encodeURIComponent(projectRef)}/frontend/deployments/${encodeURIComponent(deploymentId)}/active-release`, { maxJsonBytes: 256 * 1024 })
        .catch(() => null);
    const data = res?.ok ? record(res.data) : null;
    const activeId = data?.["active_release_id"];
    return typeof activeId === "string" && /^[0-9a-f]{64}$/.test(activeId) ? activeId : null;
}

interface SagaPointerRollbackReceipt {
    triggered: boolean;
    eligible: boolean;
    frontend_rolled_back: boolean;
    functions_rolled_back: boolean;
    target_frontend_release_id: string | null;
    target_function_release_id: string | null;
    errors: string[];
}

async function attemptAutomaticPointerRollback(params: {
    http: HttpTransport;
    projectRef: string;
    eligible: boolean;
    beforeFunctions: PreDeployFunctionReleaseSnapshot | null;
    functionsMutated: boolean;
    frontendDeploymentId?: string;
    beforeFrontendReleaseId: string | null;
    afterFrontendReleaseId: string | null;
}): Promise<SagaPointerRollbackReceipt> {
    const receipt: SagaPointerRollbackReceipt = {
        triggered: true,
        eligible: params.eligible,
        frontend_rolled_back: false,
        functions_rolled_back: false,
        target_frontend_release_id: params.beforeFrontendReleaseId,
        target_function_release_id: params.beforeFunctions?.activeReleaseId ?? null,
        errors: [],
    };
    if (!params.eligible) return receipt;

    if (
        params.frontendDeploymentId
        && params.beforeFrontendReleaseId
        && params.afterFrontendReleaseId
        && params.beforeFrontendReleaseId !== params.afterFrontendReleaseId
    ) {
        try {
            const rbRes = await rollbackFrontendRelease(
                params.http,
                params.projectRef,
                params.frontendDeploymentId,
                params.beforeFrontendReleaseId,
            );
            if (!rbRes.isError) {
                receipt.frontend_rolled_back = true;
            } else {
                receipt.errors.push(rbRes.content.map((c) => c.text).join(" "));
            }
        } catch (err) {
            receipt.errors.push(err instanceof Error ? err.message : String(err));
        }
    }

    if (params.functionsMutated && params.beforeFunctions && params.beforeFunctions.functions.length > 0) {
        try {
            const currentStatus = await readPreDeployFunctionReleaseSnapshot(params.http, params.projectRef);
            const expectedReleaseId = currentStatus?.activeReleaseId ?? null;
            if (expectedReleaseId !== params.beforeFunctions.activeReleaseId) {
                const rbFn = await params.http.postReleaseMutation(
                    `/v1/projects/${encodeURIComponent(params.projectRef)}/function-releases`,
                    {
                        mutation_id: crypto.randomUUID(),
                        expected_release_id: expectedReleaseId,
                        allow_removed_functions: true,
                        functions: params.beforeFunctions.functions
                            .slice()
                            .sort((a, b) => a.slug.localeCompare(b.slug)),
                    },
                    { timeoutMs: 2 * 60_000 },
                );
                if (rbFn.ok) {
                    receipt.functions_rolled_back = true;
                } else {
                    receipt.errors.push(`function-releases rollback HTTP ${rbFn.status}`);
                }
            }
        } catch (err) {
            receipt.errors.push(err instanceof Error ? err.message : String(err));
        }
    }

    return receipt;
}

async function runGraduationPipeline(input: {
    mode: "preview" | "ship" | "deploy";
    http: HttpTransport;
    targetRef: string;
    parentRef?: string;
    branchName?: string;
    projectDir: string;
    environment?: string | null;
    preflight: HostedCompatPreflightReport;
    skipBuild: boolean;
    skipFrontend: boolean;
    allowRemove: boolean;
    allowDestructive?: boolean;
    enforceExpandOnly?: boolean;
    smokePath: string;
    apiSmokePath?: string;
    skipSmoke: boolean;
    json: boolean;
    environmentVariables?: Readonly<Record<string, string>>;
    pushMigrations?: ToolInvocation;
    deployFunction?: ToolInvocation;
    applySchedule?: ToolInvocation;
    applyStorage?: ToolInvocation;
    fetchFn: typeof fetch;
}): Promise<Record<string, unknown>> {
    const autoRollbackEligible =
        input.allowDestructive === true ? false : (input.preflight.discovered.autoRollbackEligible ?? true);
    if (
        input.enforceExpandOnly === true
        && input.allowDestructive !== true
        && input.preflight.discovered.autoRollbackEligible === false
    ) {
        const rules = (input.preflight.discovered.destructiveDdlFindings ?? [])
            .map((f) => `${f.file} [${f.ruleCode}]`)
            .join(", ");
        throw new Error(
            `Zero-downtime deploy blocked destructive SQL migration(s): ${rules}. `
            + "Split into Expand/Contract waves or pass --allow-destructive to disable automatic rollback.",
        );
    }

    const publicVars = await resolvePublicProjectBuildVars(
        input.http,
        input.targetRef,
        ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY", "VITE_SUPABASE_PUBLISHABLE_KEY"],
    );
    const apiUrl = publicVars.VITE_SUPABASE_URL ?? null;
    const anonKey = publicVars.VITE_SUPABASE_PUBLISHABLE_KEY ?? publicVars.VITE_SUPABASE_ANON_KEY ?? null;
    const beforeFunctionsSnapshot =
        (input.preflight.discovered.functionsManaged && input.preflight.discovered.functionEntries.length > 0)
            ? await readPreDeployFunctionReleaseSnapshot(input.http, input.targetRef)
            : null;

    // 1. Push migrations if discovered
    let migrationsStatus: { pushed: boolean; count: number; output?: string } = {
        pushed: false,
        count: input.preflight.discovered.migrations.length,
    };
    if (input.preflight.discovered.migrations.length > 0) {
        if (!input.pushMigrations) {
            throw new Error("Migration push handler is unavailable in this CLI context");
        }
        const migRes = await input.pushMigrations({
            action: "push_migrations",
            ref: input.targetRef,
            dir: join(input.projectDir, input.preflight.discovered.backendRoots.migrations),
        });
        const migText = migRes.content.map((c) => c.text).join("\n");
        if (migRes.isError) {
            throw new Error(`Migration push failed: ${migText}`);
        }
        migrationsStatus = {
            pushed: true,
            count: input.preflight.discovered.migrations.length,
            output: migText,
        };
    }

    // 1a. Converge project-level Storage fileSizeLimit from supacloud.json / supabase/config.toml
    let storageConfigStatus: { converged: boolean; file_size_limit: number } | null = null;
    if (input.preflight.discovered.storageFileSizeLimitManaged && input.preflight.discovered.storageFileSizeLimit !== null) {
        const patchRes = await input.http.patch(
            `/v1/projects/${encodeURIComponent(input.targetRef)}/storage/config`,
            { fileSizeLimit: input.preflight.discovered.storageFileSizeLimit },
        );
        if (!patchRes.ok) {
            const detail = isRecord(patchRes.data) && typeof patchRes.data.message === "string"
                ? patchRes.data.message
                : `HTTP ${patchRes.status}`;
            throw new Error(`Project Storage fileSizeLimit convergence failed: ${detail}`);
        }
        storageConfigStatus = {
            converged: true,
            file_size_limit: input.preflight.discovered.storageFileSizeLimit,
        };
    }

    // 1b. Converge declarative storage.buckets (idempotent create/update only; never deletes buckets)
    let storageBucketsStatus: StorageBucketConvergenceReceipt | null = null;
    if (input.preflight.discovered.storageBucketsManaged) {
        storageBucketsStatus = await convergeStorageBuckets({
            http: input.http,
            targetRef: input.targetRef,
            desired: input.preflight.discovered.storageBuckets,
            applyStorage: input.applyStorage,
        });
    }

    // 2. Optional backend custom build hook + Edge Function release
    if (!input.skipBuild && input.preflight.discovered.backendBuildCommand) {
        const backendBuildEnv = createBuildEnvironment(undefined, input.environmentVariables);
        await runShellBuildCommand(
            input.preflight.discovered.backendBuildCommand,
            input.projectDir,
            backendBuildEnv.env,
            input.json,
        );
    }

    const deployedFunctions: Array<{ slug: string; ok: boolean; output: string }> = [];
    if (input.preflight.discovered.functionsManaged) {
        const entries = input.preflight.discovered.functionEntries;
        if (!input.deployFunction) {
            throw new Error("Edge Function deploy handler is unavailable in this CLI context");
        }
        const directory = await mkdtemp(join(tmpdir(), "supacloud-ship-functions-"));
        try {
            const manifestPath = join(directory, "functions.json");
            await writeFile(manifestPath, JSON.stringify({
                functions: entries.map((entry) => ({
                    slug: entry.slug,
                    entrypoint: entry.entrypoint,
                    ...(entry.verifyJwt === undefined ? {} : { verify_jwt: entry.verifyJwt }),
                    ...(entry.backgroundRoutes === undefined
                        ? {}
                        : { background_routes: entry.backgroundRoutes }),
                    ...(entry.framework === undefined ? {} : { framework: entry.framework }),
                    ...(entry.bytecode === undefined ? {} : { bytecode: entry.bytecode }),
                    ...(entry.capabilities === undefined ? {} : { capabilities: entry.capabilities }),
                    ...(entry.limits === undefined ? {} : { limits: entry.limits }),
                })),
            }), { flag: "wx", mode: 0o600 });
            const resolvedBundlesDir = input.preflight.discovered.backendBundlesDir
                ? resolve(input.projectDir, input.preflight.discovered.backendBundlesDir)
                : undefined;
            const fnRes = await input.deployFunction({
                action: "deploy_manifest",
                ref: input.targetRef,
                manifest: manifestPath,
                atomic: true,
                cwd: input.projectDir,
                ...(resolvedBundlesDir ? { "bundles-dir": resolvedBundlesDir } : {}),
                ...(input.allowRemove ? { "allow-remove": true } : {}),
            });
            const fnText = fnRes.content.map((c) => c.text).join("\n");
            if (fnRes.isError) {
                throw new Error(`Edge Function release failed: ${fnText}`);
            }
            for (const entry of entries) {
                deployedFunctions.push({ slug: entry.slug, ok: true, output: fnText });
            }
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    } else {
        for (const slug of input.preflight.discovered.functions) {
            if (!input.deployFunction) {
                throw new Error("Edge Function deploy handler is unavailable in this CLI context");
            }
            const expectation = await resolveFunctionDeployExpectation(input.http, input.targetRef, slug);
            const fnRes = await input.deployFunction({
                action: "deploy",
                ref: input.targetRef,
                slug,
                path: join(input.projectDir, input.preflight.discovered.backendRoots.functions, slug),
                expected_active_version: expectation.expectedActiveVersion,
                expected_activation_id: expectation.expectedActivationId,
            });
            const fnText = fnRes.content.map((c) => c.text).join("\n");
            if (fnRes.isError) {
                throw new Error(`Edge Function '${slug}' deploy failed: ${fnText}`);
            }
            deployedFunctions.push({ slug, ok: true, output: fnText });
        }
    }

    // 3. Converge declared schedules after the Function release is active.
    let scheduleStatus: ScheduleConvergenceReceipt | null = null;
    if (input.preflight.discovered.schedulesManaged) {
        if (!input.applySchedule) {
            throw new Error("Scheduled Function handler is unavailable in this CLI context");
        }
        scheduleStatus = await convergeBackendSchedules({
            targetRef: input.targetRef,
            desired: input.preflight.discovered.schedules,
            applySchedule: input.applySchedule,
        });
        if (!scheduleStatus.ok) {
            const rollback = await attemptAutomaticPointerRollback({
                http: input.http,
                projectRef: input.targetRef,
                eligible: autoRollbackEligible,
                beforeFunctions: beforeFunctionsSnapshot,
                functionsMutated: deployedFunctions.length > 0,
                beforeFrontendReleaseId: null,
                afterFrontendReleaseId: null,
            });
            return {
                ok: false,
                phase: rollback.functions_rolled_back ? "rolled_back" : "schedules",
                rolled_back: rollback.functions_rolled_back,
                auto_rollback_eligible: autoRollbackEligible,
                rollback,
                mode: input.mode,
                ...(input.parentRef ? { parent_ref: input.parentRef } : {}),
                target_ref: input.targetRef,
                ...(input.branchName ? { branch_name: input.branchName } : {}),
                preview_url: null,
                api_url: apiUrl,
                migrations: migrationsStatus,
                ...(storageBucketsStatus ? { storage_buckets: storageBucketsStatus } : {}),
                functions: deployedFunctions,
                schedules: scheduleStatus,
                frontend: {
                    published: false,
                    ...(input.skipFrontend ? { skipped: true } : {}),
                    deploymentUrl: null,
                    releaseId: null,
                    activationId: null,
                    injectedPublicEnv: [],
                },
                smoke_check: {
                    ok: false,
                    skipped: true,
                    frontendStatus: null,
                    apiStatus: null,
                    error: scheduleStatus.error,
                },
                warnings: input.preflight.warnings,
            };
        }
    }

    // 4. Build & publish frontend if discovered and not skipped
    let beforeFrontendReleaseId: string | null = null;
    let frontendReceipt: {
        published: boolean;
        skipped?: boolean;
        deploymentId?: string;
        deploymentUrl: string | null;
        releaseId: string | null;
        activationId: string | null;
        injectedPublicEnv: string[];
    } = {
        published: false,
        ...(input.skipFrontend ? { skipped: true } : {}),
        deploymentUrl: null,
        releaseId: null,
        activationId: null,
        injectedPublicEnv: [],
    };

    if (!input.skipFrontend && input.preflight.discovered.hasFrontend) {
        const deployConfig = await readDeployConfig(input.projectDir, input.environment ?? undefined);
        if (deployConfig.environmentFrontendId !== null) {
            const frontendCfg = deployConfig.frontend;
            beforeFrontendReleaseId = await readPreDeployFrontendReleaseId(
                input.http,
                input.targetRef,
                frontendCfg?.id,
            );
            const frontendRoot = frontendCfg?.root
                ? resolve(input.projectDir, frontendCfg.root)
                : input.preflight.discovered.frontendRoot
                    ? resolve(input.projectDir, input.preflight.discovered.frontendRoot)
                    : input.projectDir;
            const published = await buildAndPublishFrontendDirectory(input.http, {
                projectRef: input.targetRef,
                projectDirectory: frontendRoot,
                configRoot: input.projectDir,
                deploymentId: frontendCfg?.id,
                deploymentName: frontendCfg?.name,
                buildCommand: frontendCfg?.buildCommand,
                outputDirectory: frontendCfg?.outputDirectory,
                buildEnv: frontendCfg?.buildEnv,
                defaultBuildEnv: ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY"],
                environmentName: input.environment ?? undefined,
                skipBuild: input.skipBuild,
                json: input.json,
                environmentVariables: input.environmentVariables,
            });
            if (published.releaseResponse.isError) {
                const errText = published.releaseResponse.content.map((c) => c.text).join("\n");
                throw new Error(`Frontend publish failed: ${errText}`);
            }
            const extracted = extractDeploymentUrlFromReleaseResult(published.releaseResponse);
            frontendReceipt = {
                published: true,
                deploymentId: published.deployment.id,
                deploymentUrl: extracted.deploymentUrl ?? published.deployment.deploymentUrl,
                releaseId: extracted.releaseId,
                activationId: extracted.activationId,
                injectedPublicEnv: published.injectedPublicEnv,
            };
        }
    }

    // 5. Smoke test + automatic pointer rollback when canary fails
    const smoke = await runHttpSmokeCheck({
        fetchFn: input.fetchFn,
        frontendUrl: frontendReceipt.deploymentUrl,
        smokePath: input.smokePath,
        apiUrl,
        anonKey,
        ...(input.apiSmokePath ? { apiSmokePath: input.apiSmokePath } : {}),
        skip: input.skipSmoke,
    });

    let rollbackReceipt: SagaPointerRollbackReceipt | undefined;
    if (!smoke.ok) {
        rollbackReceipt = await attemptAutomaticPointerRollback({
            http: input.http,
            projectRef: input.targetRef,
            eligible: autoRollbackEligible,
            beforeFunctions: beforeFunctionsSnapshot,
            functionsMutated: deployedFunctions.length > 0,
            frontendDeploymentId: frontendReceipt.deploymentId,
            beforeFrontendReleaseId,
            afterFrontendReleaseId: frontendReceipt.releaseId,
        });
    }
    const rolledBack = Boolean(
        rollbackReceipt && (rollbackReceipt.frontend_rolled_back || rollbackReceipt.functions_rolled_back),
    );

    return {
        ok: smoke.ok,
        phase: smoke.ok ? "reconciled" : (rolledBack ? "rolled_back" : "rollback_required"),
        rolled_back: rolledBack,
        auto_rollback_eligible: autoRollbackEligible,
        ...(rollbackReceipt ? { rollback: rollbackReceipt } : {}),
        mode: input.mode,
        ...(input.parentRef ? { parent_ref: input.parentRef } : {}),
        target_ref: input.targetRef,
        ...(input.branchName ? { branch_name: input.branchName } : {}),
        preview_url: frontendReceipt.deploymentUrl,
        api_url: apiUrl,
        migrations: migrationsStatus,
        ...(storageConfigStatus ? { storage_config: storageConfigStatus } : {}),
        ...(storageBucketsStatus ? { storage_buckets: storageBucketsStatus } : {}),
        functions: deployedFunctions,
        ...(scheduleStatus ? { schedules: scheduleStatus } : {}),
        frontend: frontendReceipt,
        smoke_check: smoke,
        warnings: input.preflight.warnings,
    };
}

function formatGraduationReceiptText(receipt: Record<string, unknown>): string {
    const mode = receipt.mode === "preview" ? "Preview" : "Ship";
    const ok = receipt.ok === true;
    const lines = [
        ok
            ? `✅ ${mode} deployment ready`
            : receipt.phase === "schedules"
                ? `❌ ${mode} schedule convergence failed`
                : `❌ ${mode} smoke verification failed`,
        `Target ref: ${String(receipt.target_ref)}`,
        ...(receipt.parent_ref ? [`Parent ref: ${String(receipt.parent_ref)}`] : []),
        ...(receipt.branch_name ? [`Branch name: ${String(receipt.branch_name)}`] : []),
        ...(receipt.preview_url ? [`Preview URL: ${String(receipt.preview_url)}`] : []),
        ...(receipt.api_url ? [`API URL: ${String(receipt.api_url)}`] : []),
    ];
    const migrations = isRecord(receipt.migrations) ? receipt.migrations : null;
    if (migrations) {
        lines.push(`Migrations: ${String(migrations.count ?? 0)} (${migrations.pushed ? "pushed" : "none"})`);
    }
    const storageCfg = isRecord(receipt.storage_config) ? receipt.storage_config : null;
    if (storageCfg && typeof storageCfg.file_size_limit === "number") {
        lines.push(`Storage fileSizeLimit: ${storageCfg.file_size_limit} bytes`);
    }
    const storageBuckets = isRecord(receipt.storage_buckets) ? receipt.storage_buckets : null;
    if (storageBuckets) {
        const createdCount = Array.isArray(storageBuckets.created) ? storageBuckets.created.length : 0;
        const updatedCount = Array.isArray(storageBuckets.updated) ? storageBuckets.updated.length : 0;
        const unchangedCount = Array.isArray(storageBuckets.unchanged) ? storageBuckets.unchanged.length : 0;
        lines.push(`Storage buckets: created ${createdCount}, updated ${updatedCount}, unchanged ${unchangedCount}`);
    }
    const functions = Array.isArray(receipt.functions) ? receipt.functions : [];
    lines.push(`Edge Functions: ${functions.length} deployed`);
    const schedules = isRecord(receipt.schedules) ? receipt.schedules : null;
    if (schedules) {
        const counts = [schedules.created, schedules.updated, schedules.deleted]
            .map((entry) => Array.isArray(entry) ? entry.length : 0);
        lines.push(`Schedules: created ${counts[0]}, updated ${counts[1]}, deleted ${counts[2]}`);
        if (typeof schedules.error === "string" && schedules.error) {
            lines.push(
                `Schedule error (${String(schedules.phase ?? "unknown")}`
                + `${typeof schedules.slug === "string" ? ` ${schedules.slug}` : ""}): ${schedules.error}`,
            );
        }
    }
    const frontend = isRecord(receipt.frontend) ? receipt.frontend : null;
    if (frontend?.published) {
        lines.push(`Frontend release: ${String(frontend.releaseId ?? "published")}`);
    } else if (frontend?.skipped === true) {
        lines.push("Frontend release: skipped (--skip-frontend)");
    }
    const smoke = isRecord(receipt.smoke_check) ? receipt.smoke_check : null;
    if (smoke) {
        if (smoke.skipped) {
            lines.push("Smoke check: skipped");
        } else {
            lines.push(
                `Smoke check: ${smoke.ok ? "passed" : "failed"}`
                + (smoke.frontendStatus !== null ? ` (frontend HTTP ${String(smoke.frontendStatus)})` : "")
                + (smoke.apiStatus !== null ? ` (api HTTP ${String(smoke.apiStatus)})` : ""),
            );
            if (typeof smoke.error === "string" && smoke.error) {
                lines.push(`Smoke error: ${smoke.error}`);
            }
        }
    }
    const warnings = Array.isArray(receipt.warnings) ? receipt.warnings : [];
    if (warnings.length > 0) {
        lines.push("", "Warnings:");
        for (const w of warnings) {
            if (isRecord(w) && typeof w.message === "string") {
                lines.push(`  - [${String(w.code ?? "warn")}] ${w.message}`);
            }
        }
    }
    return lines.join("\n");
}

function noManagementContextResult(action: string): ToolResult {
    return {
        isError: true,
        content: [{
            type: "text",
            text: `⚠️ '${action}' requires Management API context. Run \`supacloud login\` and \`supacloud link\` (or pass --ref and SUPACLOUD_API_TOKEN).`,
        }],
    };
}

export function registerGraduationTools(
    server: ToolServer,
    options: GraduationToolOptions,
): void {
    const fetchFn = options.fetchFn ?? fetch;

    registerTool(
        server,
        "preview",
        "One-command cloud preview graduation: Lite->Hosted preflight, isolated PG branch, migrations, functions, frontend publish, and smoke check.",
        {
            action: optional(stringEnum(["up", "preflight", "list", "down"]), "Action (default: up)"),
            ref: optional(Type.String(), "[*] Parent project ref (defaults to linked project)"),
            name: optional(Type.String(), "[up] Preview branch name"),
            branch_ref: optional(Type.String(), "[down] Preview branch ref to delete"),
            data_mode: optional(stringEnum(["schema_only", "full_clone"]), "[up] Branch data mode (default: schema_only)"),
            cwd: optional(Type.String(), "[*] Project directory (default: current directory)"),
            lite_url: optional(Type.String(), "[up/preflight] Optional running Lite URL for live RLS check"),
            skip_build: optional(Type.Boolean(), "[up] Reuse existing build artifacts without running build commands"),
            skip_frontend: optional(Type.Boolean(), "[up] Skip frontend build and static asset publication"),
            smoke_path: optional(Type.String(), "[up] Smoke check path on deployed frontend (default: /)"),
            skip_smoke: optional(Type.Boolean(), "[up] Skip post-deploy HTTP smoke checks"),
            format: optional(stringEnum(["text", "json"]), "[*] Output format (default: text)"),
        },
        async (args) => {
            const action = typeof args.action === "string" && args.action ? args.action : "up";
            const projectDir = typeof args.cwd === "string" && args.cwd.trim()
                ? resolve(options.cwd, args.cwd.trim())
                : resolve(options.cwd);
            const json = args.format === "json";

            if (action === "preflight") {
                const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : options.projectRef;
                const report = await runHostedCompatPreflight({
                    projectDir,
                    environment: options.environment,
                    liteUrl: typeof args.lite_url === "string" ? args.lite_url : undefined,
                    http: options.http,
                    projectRef: ref,
                    fetchFn,
                });
                const plan = ref && options.http
                    ? await describeDeployPlan({
                        http: options.http,
                        projectDir,
                        projectRef: ref,
                        environment: options.environment,
                        discovered: report.discovered,
                    })
                    : null;
                return {
                    isError: !report.ok,
                    content: [{
                        type: "text",
                        text: json
                            ? JSON.stringify(plan ? { ...report, plan } : report, null, 2)
                            : formatPreflightReport(report) + (plan ? formatDeployPlan(plan) : ""),
                    }],
                };
            }

            if (!options.http) {
                return noManagementContextResult(`preview ${action}`);
            }

            const parentRef = requireProjectRef(args.ref, options.projectRef);

            if (action === "list") {
                const res = await options.http.get(`/v1/projects/${encodeURIComponent(parentRef)}/branches`);
                if (!res.ok) {
                    return { isError: true, content: [{ type: "text", text: `❌ Failed to list preview branches (HTTP ${res.status})` }] };
                }
                return { content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }] };
            }

            if (action === "down") {
                const branchRef = typeof args.branch_ref === "string" ? args.branch_ref.trim() : "";
                if (!branchRef) throw new Error("'branch_ref' is required for preview down");
                const res = await options.http.delete(
                    `/v1/projects/${encodeURIComponent(parentRef)}/branches/${encodeURIComponent(branchRef)}`,
                );
                if (!res.ok) {
                    return { isError: true, content: [{ type: "text", text: `❌ Failed to delete preview branch ${branchRef} (HTTP ${res.status})` }] };
                }
                return {
                    content: [{
                        type: "text",
                        text: json
                            ? JSON.stringify({ deleted: true, parent_ref: parentRef, branch_ref: branchRef }, null, 2)
                            : `✅ Deleted preview branch ${branchRef}`,
                    }],
                };
            }

            // action === "up"
            const preflight = await runHostedCompatPreflight({
                projectDir,
                environment: options.environment,
                liteUrl: typeof args.lite_url === "string" ? args.lite_url : undefined,
                http: options.http,
                projectRef: parentRef,
                fetchFn,
            });
            if (!preflight.ok) {
                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: json ? JSON.stringify({ ok: false, preflight }, null, 2) : formatPreflightReport(preflight),
                    }],
                };
            }

            const branchName = typeof args.name === "string" && args.name.trim()
                ? args.name.trim()
                : defaultPreviewBranchName(projectDir);
            const dataMode = args.data_mode === "full_clone" ? "full_clone" : "schema_only";
            const branchRes = await options.http.post(`/v1/projects/${encodeURIComponent(parentRef)}/branches`, {
                name: branchName,
                data_mode: dataMode,
            });
            if (!branchRes.ok) {
                return {
                    isError: true,
                    content: [{ type: "text", text: `❌ Failed to create preview branch (HTTP ${branchRes.status})` }],
                };
            }
            const createdBranch = parseBranchCreateResponse(branchRes.data, branchName);

            const receipt = await runGraduationPipeline({
                mode: "preview",
                http: options.http,
                targetRef: createdBranch.branchRef,
                parentRef,
                branchName: createdBranch.name,
                projectDir,
                environment: options.environment,
                preflight,
                skipBuild: args.skip_build === true,
                skipFrontend: args.skip_frontend === true,
                allowRemove: false,
                smokePath: typeof args.smoke_path === "string" && args.smoke_path.trim() ? args.smoke_path.trim() : "/",
                skipSmoke: args.skip_smoke === true,
                json,
                environmentVariables: options.environmentVariables,
                pushMigrations: options.pushMigrations,
                deployFunction: options.deployFunction,
                applySchedule: options.applySchedule,
                applyStorage: options.applyStorage,
                fetchFn,
            });

            return {
                isError: receipt.ok !== true,
                content: [{
                    type: "text",
                    text: json ? JSON.stringify(receipt, null, 2) : formatGraduationReceiptText(receipt),
                }],
            };
        },
    );

    registerTool(
        server,
        "ship",
        "Ship local project (migrations, storage buckets, edge functions, schedules, frontend) to target hosted SupaCloud project after compatibility preflight, or inspect live ship topology status.",
        {
            action: optional(stringEnum(["deploy", "preflight", "status"]), "Action (default: deploy)"),
            ref: optional(Type.String(), "[*] Target project ref (defaults to linked project)"),
            cwd: optional(Type.String(), "[*] Project directory (default: current directory)"),
            lite_url: optional(Type.String(), "[*] Optional running Lite URL for live RLS check"),
            dry_run: optional(Type.Boolean(), "[deploy] Build and validate the plan without remote writes"),
            skip_build: optional(Type.Boolean(), "[deploy] Reuse existing build outputs without running backend/frontend build commands"),
            skip_frontend: optional(Type.Boolean(), "[deploy] Publish backend migrations, storage buckets, functions, and schedules without building or publishing frontend assets"),
            allow_remove: optional(Type.Boolean(), "[deploy] Allow removing active Edge Functions omitted from backend.functions"),
            smoke_path: optional(Type.String(), "[deploy] Smoke check path on deployed frontend (default: /)"),
            api_smoke_path: optional(Type.String(), "[deploy] Optional API health probe path on project API origin (default: /rest/v1/)"),
            skip_smoke: optional(Type.Boolean(), "[deploy] Skip post-deploy HTTP smoke checks"),
            format: optional(stringEnum(["text", "json"]), "[*] Output format (default: text)"),
        },
        async (args) => {
            const action = typeof args.action === "string" && args.action ? args.action : "deploy";
            const projectDir = typeof args.cwd === "string" && args.cwd.trim()
                ? resolve(options.cwd, args.cwd.trim())
                : resolve(options.cwd);
            const json = args.format === "json";

            if (action === "preflight" || args.dry_run === true) {
                const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : options.projectRef;
                const report = await runHostedCompatPreflight({
                    projectDir,
                    environment: options.environment,
                    liteUrl: typeof args.lite_url === "string" ? args.lite_url : undefined,
                    http: options.http,
                    projectRef: ref,
                    fetchFn,
                });
                const shipPlan = ref && options.http
                    ? await describeDeployPlan({
                        http: options.http,
                        projectDir,
                        projectRef: ref,
                        environment: options.environment,
                        discovered: report.discovered,
                    })
                    : null;
                return {
                    isError: !report.ok,
                    content: [{
                        type: "text",
                        text: json
                            ? JSON.stringify(shipPlan ? { ...report, plan: shipPlan } : report, null, 2)
                            : formatPreflightReport(report) + (shipPlan ? formatDeployPlan(shipPlan) : ""),
                    }],
                };
            }

            if (!options.http) {
                return noManagementContextResult(`ship ${action}`);
            }

            const targetRef = requireProjectRef(args.ref, options.projectRef);
            if (action === "status") {
                return runShipStatus({
                    http: options.http,
                    projectRef: targetRef,
                    projectDir,
                    environment: options.environment,
                    json,
                });
            }
            const preflight = await runHostedCompatPreflight({
                projectDir,
                environment: options.environment,
                liteUrl: typeof args.lite_url === "string" ? args.lite_url : undefined,
                http: options.http,
                projectRef: targetRef,
                fetchFn,
            });
            if (!preflight.ok) {
                return {
                    isError: true,
                    content: [{
                        type: "text",
                        text: json ? JSON.stringify({ ok: false, preflight }, null, 2) : formatPreflightReport(preflight),
                    }],
                };
            }

            const receipt = await runGraduationPipeline({
                mode: "ship",
                http: options.http,
                targetRef,
                projectDir,
                environment: options.environment,
                preflight,
                skipBuild: args.skip_build === true,
                skipFrontend: args.skip_frontend === true,
                allowRemove: args.allow_remove === true,
                smokePath: typeof args.smoke_path === "string" && args.smoke_path.trim() ? args.smoke_path.trim() : "/",
                ...(typeof args.api_smoke_path === "string" && args.api_smoke_path.trim()
                    ? { apiSmokePath: args.api_smoke_path.trim() }
                    : {}),
                skipSmoke: args.skip_smoke === true,
                json,
                environmentVariables: options.environmentVariables,
                pushMigrations: options.pushMigrations,
                deployFunction: options.deployFunction,
                applySchedule: options.applySchedule,
                applyStorage: options.applyStorage,
                fetchFn,
            });

            return {
                isError: receipt.ok !== true,
                content: [{
                    type: "text",
                    text: json ? JSON.stringify(receipt, null, 2) : formatGraduationReceiptText(receipt),
                }],
            };
        },
    );
}

export async function executeProjectZeroDowntimeSaga(options: {
    http: HttpTransport;
    projectRef: string;
    projectDir: string;
    environment?: string | null;
    planOnly: boolean;
    backendOnly: boolean;
    skipBuild: boolean;
    allowDestructive: boolean;
    allowRemove: boolean;
    smokePath?: string;
    apiSmokePath?: string;
    skipSmoke: boolean;
    json: boolean;
    environmentVariables?: Readonly<Record<string, string>>;
    pushMigrations?: ToolInvocation;
    deployFunction?: ToolInvocation;
    applySchedule?: ToolInvocation;
    applyStorage?: ToolInvocation;
    fetchFn?: typeof fetch;
}): Promise<ToolResult> {
    const fetchImpl = options.fetchFn ?? fetch;
    const preflight = await runHostedCompatPreflight({
        projectDir: options.projectDir,
        environment: options.environment,
        http: options.http,
        projectRef: options.projectRef,
        fetchFn: fetchImpl,
    });
    if (options.planOnly) {
        const plan = await describeDeployPlan({
            http: options.http,
            projectDir: options.projectDir,
            projectRef: options.projectRef,
            environment: options.environment,
            discovered: preflight.discovered,
        });
        return {
            isError: !preflight.ok,
            content: [{
                type: "text",
                text: options.json
                    ? JSON.stringify({ ...preflight, plan, plan_sha256: plan.plan_sha256 }, null, 2)
                    : formatPreflightReport(preflight) + formatDeployPlan(plan),
            }],
        };
    }
    if (!preflight.ok) {
        return {
            isError: true,
            content: [{
                type: "text",
                text: options.json
                    ? JSON.stringify({ ok: false, preflight }, null, 2)
                    : formatPreflightReport(preflight),
            }],
        };
    }

    const defaultDeployFunction: ToolInvocation = (fnArgs) => {
        const rec = isRecord(fnArgs) ? fnArgs : {};
        if (rec.action === "deploy_manifest") {
            return deployFunctionManifest(options.http, rec);
        }
        throw new Error("Edge Function deploy handler is unavailable in this CLI context");
    };

    const receipt = await runGraduationPipeline({
        mode: "deploy",
        http: options.http,
        targetRef: options.projectRef,
        projectDir: options.projectDir,
        environment: options.environment,
        preflight,
        skipBuild: options.skipBuild,
        skipFrontend: options.backendOnly,
        allowRemove: options.allowRemove,
        allowDestructive: options.allowDestructive,
        enforceExpandOnly: true,
        smokePath: options.smokePath && options.smokePath.trim() ? options.smokePath.trim() : "/",
        ...(options.apiSmokePath && options.apiSmokePath.trim() ? { apiSmokePath: options.apiSmokePath.trim() } : {}),
        skipSmoke: options.skipSmoke,
        json: options.json,
        environmentVariables: options.environmentVariables,
        pushMigrations: options.pushMigrations,
        deployFunction: options.deployFunction ?? defaultDeployFunction,
        applySchedule: options.applySchedule,
        applyStorage: options.applyStorage,
        fetchFn: fetchImpl,
    });

    return {
        isError: receipt.ok !== true,
        content: [{
            type: "text",
            text: options.json ? JSON.stringify(receipt, null, 2) : formatGraduationReceiptText(receipt),
        }],
    };
}
