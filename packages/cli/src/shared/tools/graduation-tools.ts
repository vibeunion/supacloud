import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Type } from "typebox";
import { optional, stringEnum } from "../schema";
import { registerTool, type ToolInvocation, type ToolResult, type ToolServer } from "../tool-server";
import type { HttpTransport } from "../transports/http";
import {
    buildAndPublishFrontendDirectory,
    readDeployConfig,
    resolvePublicProjectBuildVars,
} from "./deploy-tools";
import { runHostedCompatPreflight, type HostedCompatPreflightReport } from "./hosted-compat-preflight";

export interface GraduationToolOptions {
    http?: HttpTransport;
    projectRef?: string;
    cwd: string;
    environmentVariables?: Readonly<Record<string, string>>;
    pushMigrations?: ToolInvocation;
    deployFunction?: ToolInvocation;
    applySchedule?: ToolInvocation;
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

function formatPreflightReport(report: HostedCompatPreflightReport): string {
    const lines: string[] = [
        report.ok
            ? "✅ Hosted compatibility preflight passed"
            : `❌ Hosted compatibility preflight failed (${report.blockers.length} blocker(s))`,
        `Project directory: ${report.projectDir}`,
        `Discovered: ${report.discovered.migrations.length} migration(s), ${report.discovered.functions.length} edge function(s), frontend=${report.discovered.hasFrontend ? "yes" : "no"}`,
        `Backend roots: migrations=${report.discovered.backendRoots.migrations}, functions=${report.discovered.backendRoots.functions}`,
        ...(report.discovered.functionsManaged
            ? [`Backend functions: ${report.discovered.functionEntries.map((entry) => entry.slug).join(", ") || "(none)"}`]
            : []),
        ...(report.discovered.schedulesManaged
            ? [`Backend schedules: ${report.discovered.schedules.map((schedule) => `${schedule.slug}@${schedule.cron}`).join(", ") || "(none)"}`]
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
 * so 401/403 means "reachable, credentials rejected" — not an outage. Treating
 * them as failures turned a successful `ship deploy` into a non-zero exit for
 * every project whose API gateway guards the REST root.
 */
const REACHABLE_API_SMOKE_STATUSES = new Set([401, 403]);

export async function runHttpSmokeCheck(input: {
    fetchFn: typeof fetch;
    frontendUrl: string | null;
    smokePath: string;
    apiUrl: string | null;
    anonKey: string | null;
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

    if (input.apiUrl && input.anonKey) {
        const restRoot = `${input.apiUrl.replace(/\/+$/, "")}/rest/v1/`;
        try {
            const res = await input.fetchFn(restRoot, {
                method: "GET",
                headers: { apikey: input.anonKey },
            });
            apiStatus = res.status;
            if (!res.ok && !REACHABLE_API_SMOKE_STATUSES.has(res.status)) {
                errors.push(`API smoke GET ${restRoot} returned HTTP ${res.status}`);
            }
        } catch (err) {
            errors.push(`API smoke GET ${restRoot} failed: ${err instanceof Error ? err.message : String(err)}`);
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

interface ObservedSchedule {
    id: string;
    name: string;
    slug: string;
    cron: string;
    method: "GET" | "POST";
    enabled: boolean;
    body_empty: boolean;
    header_names: string[];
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
            // Delete removed schedules first so renamed or moved schedules do not collide on unique name.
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
                    }), `create ${desiredSlug}`);
                    created.push(desiredSlug);
                    continue;
                }
                const drift = current.name !== schedule.name || current.cron !== schedule.cron
                    || current.method !== schedule.method || !current.enabled
                    || !current.body_empty || current.header_names.length > 0;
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

async function runGraduationPipeline(input: {
    mode: "preview" | "ship";
    http: HttpTransport;
    targetRef: string;
    parentRef?: string;
    branchName?: string;
    projectDir: string;
    preflight: HostedCompatPreflightReport;
    skipBuild: boolean;
    smokePath: string;
    skipSmoke: boolean;
    json: boolean;
    environmentVariables?: Readonly<Record<string, string>>;
    pushMigrations?: ToolInvocation;
    deployFunction?: ToolInvocation;
    applySchedule?: ToolInvocation;
    fetchFn: typeof fetch;
}): Promise<Record<string, unknown>> {
    const publicVars = await resolvePublicProjectBuildVars(
        input.http,
        input.targetRef,
        ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY"],
    );
    const apiUrl = publicVars.VITE_SUPABASE_URL ?? null;
    const anonKey = publicVars.VITE_SUPABASE_ANON_KEY ?? null;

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

    // 2. Deploy Edge Functions if discovered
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
                })),
            }), { flag: "wx", mode: 0o600 });
            const fnRes = await input.deployFunction({
                action: "deploy_manifest",
                ref: input.targetRef,
                manifest: manifestPath,
                atomic: true,
                cwd: input.projectDir,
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
            return {
                ok: false,
                phase: "schedules",
                mode: input.mode,
                ...(input.parentRef ? { parent_ref: input.parentRef } : {}),
                target_ref: input.targetRef,
                ...(input.branchName ? { branch_name: input.branchName } : {}),
                preview_url: null,
                api_url: apiUrl,
                migrations: migrationsStatus,
                functions: deployedFunctions,
                schedules: scheduleStatus,
                frontend: {
                    published: false,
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

    // 4. Build & publish frontend if discovered
    let frontendReceipt: {
        published: boolean;
        deploymentId?: string;
        deploymentUrl: string | null;
        releaseId: string | null;
        activationId: string | null;
        injectedPublicEnv: string[];
    } = {
        published: false,
        deploymentUrl: null,
        releaseId: null,
        activationId: null,
        injectedPublicEnv: [],
    };

    if (input.preflight.discovered.hasFrontend) {
        const deployConfig = await readDeployConfig(input.projectDir);
        const frontendCfg = deployConfig.frontend;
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
            buildEnv: frontendCfg?.buildEnv ?? ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY"],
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

    // 5. Smoke test
    const smoke = await runHttpSmokeCheck({
        fetchFn: input.fetchFn,
        frontendUrl: frontendReceipt.deploymentUrl,
        smokePath: input.smokePath,
        apiUrl,
        anonKey,
        skip: input.skipSmoke,
    });

    return {
        ok: smoke.ok,
        mode: input.mode,
        ...(input.parentRef ? { parent_ref: input.parentRef } : {}),
        target_ref: input.targetRef,
        ...(input.branchName ? { branch_name: input.branchName } : {}),
        preview_url: frontendReceipt.deploymentUrl,
        api_url: apiUrl,
        migrations: migrationsStatus,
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
            skip_build: optional(Type.Boolean(), "[up] Reuse existing frontend output directory without rebuilding"),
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
                    liteUrl: typeof args.lite_url === "string" ? args.lite_url : undefined,
                    http: options.http,
                    projectRef: ref,
                    fetchFn,
                });
                return {
                    isError: !report.ok,
                    content: [{
                        type: "text",
                        text: json ? JSON.stringify(report, null, 2) : formatPreflightReport(report),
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
                preflight,
                skipBuild: args.skip_build === true,
                smokePath: typeof args.smoke_path === "string" && args.smoke_path.trim() ? args.smoke_path.trim() : "/",
                skipSmoke: args.skip_smoke === true,
                json,
                environmentVariables: options.environmentVariables,
                pushMigrations: options.pushMigrations,
                deployFunction: options.deployFunction,
                applySchedule: options.applySchedule,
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
        "Ship local project (migrations, edge functions, frontend) to target hosted SupaCloud project after compatibility preflight.",
        {
            action: optional(stringEnum(["deploy", "preflight"]), "Action (default: deploy)"),
            ref: optional(Type.String(), "[*] Target project ref (defaults to linked project)"),
            cwd: optional(Type.String(), "[*] Project directory (default: current directory)"),
            lite_url: optional(Type.String(), "[*] Optional running Lite URL for live RLS check"),
            dry_run: optional(Type.Boolean(), "[deploy] Build and validate the plan without remote writes"),
            skip_build: optional(Type.Boolean(), "[deploy] Reuse existing frontend output directory without rebuilding"),
            smoke_path: optional(Type.String(), "[deploy] Smoke check path on deployed frontend (default: /)"),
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
                    liteUrl: typeof args.lite_url === "string" ? args.lite_url : undefined,
                    http: options.http,
                    projectRef: ref,
                    fetchFn,
                });
                return {
                    isError: !report.ok,
                    content: [{
                        type: "text",
                        text: json ? JSON.stringify(report, null, 2) : formatPreflightReport(report),
                    }],
                };
            }

            if (!options.http) {
                return noManagementContextResult(`ship ${action}`);
            }

            const targetRef = requireProjectRef(args.ref, options.projectRef);
            const preflight = await runHostedCompatPreflight({
                projectDir,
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
                preflight,
                skipBuild: args.skip_build === true,
                smokePath: typeof args.smoke_path === "string" && args.smoke_path.trim() ? args.smoke_path.trim() : "/",
                skipSmoke: args.skip_smoke === true,
                json,
                environmentVariables: options.environmentVariables,
                pushMigrations: options.pushMigrations,
                deployFunction: options.deployFunction,
                applySchedule: options.applySchedule,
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
