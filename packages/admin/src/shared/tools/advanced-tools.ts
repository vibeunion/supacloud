/**
 * Advanced — Split into 3 compound tools: edge_functions, secrets, platform
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Type } from "typebox";
import { optional, stringEnum, withDescription } from "../schema";
import type { HttpResult, HttpTransport } from "../transports/http";
import { registerTool, type ToolServer } from "@supacloud/cli/tool-runtime";
import { createFullPhysicalBackup, listPhysicalBackups } from "./backup-release-control";
import {
    createVerifiedLogicalBackup,
    listVerifiedLogicalBackups,
    restoreVerifiedLogicalBackup,
} from "./logical-backup-control";

const PLATFORM_RUNTIME_SERVICES = [
    "supacloud",
    "edge_runtime",
    "gateway",
    "storage",
    "realtime",
    "postgresql",
    "pgredis",
] as const;

const PLATFORM_SERVICE_CONTROL_ACTIONS = [
    "status",
    "start",
    "stop",
    "restart",
    "reload",
] as const;

const PLATFORM_LOG_SOURCES = [
    "auto",
    "victorialogs",
    "journald",
] as const;

const PLATFORM_RUNTIME_RECONCILE_COMPONENTS = [
    "postrust",
    "gotrue",
    "dataplane",
] as const;

function formatJsonResult(response: HttpResult<unknown>): {
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
} {
    if (!response.ok) {
        const detail = response.data && typeof response.data === "object"
            ? JSON.stringify(response.data)
            : `HTTP ${response.status}`;
        return {
            isError: true,
            content: [{ type: "text", text: `❌ Failed (${response.status}): ${detail}` }],
        };
    }
    return {
        content: [{ type: "text", text: JSON.stringify(response.data, null, 2) }],
    };
}

type BunBuildResult = { exitCode: number; stdout: string; stderr: string };

function runBunBuild(arguments_: string[]): Promise<BunBuildResult> {
    return new Promise((resolve, reject) => {
        const child = spawn("bun", arguments_, { stdio: ["ignore", "pipe", "pipe"] });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout?.on("data", (chunk: Buffer | string) => {
            stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
            stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        child.once("error", reject);
        child.once("close", (code) => {
            resolve({
                exitCode: code ?? 1,
                stdout: Buffer.concat(stdout).toString("utf8"),
                stderr: Buffer.concat(stderr).toString("utf8"),
            });
        });
    });
}

export function registerAdvancedTools(server: ToolServer, http: HttpTransport): void {

    // ═══ Edge Functions (5→1) ═══
    registerTool(server,
        "edge_functions",
        `Edge Function management (Bun-native serverless). Server auto-bundles dependencies.
Actions: list, deploy, deploy_bundle, source, delete, check`,
        {
            action: withDescription(stringEnum(["list", "deploy", "deploy_bundle", "source", "delete", "check"]), "Action"),
            ref: withDescription(Type.String(), "Project ref"),
            slug: optional(Type.String(), "[deploy/deploy_bundle/source/delete/check] Function name"),
            code: optional(Type.String(), "[deploy/check] Function source code (TypeScript)"),
            path: optional(Type.String(), "[deploy/check] Local file path to read code from (alternative to code)"),
            files: optional(Type.Record(Type.String(), Type.String()), "[deploy_bundle] File map: { 'index.ts': '...', '_shared/x.ts': '...' }"),
            entrypoint: optional(Type.String(), "[deploy_bundle] Entrypoint file (default: index.ts)"),
            minify: optional(Type.Boolean(), "[deploy/deploy_bundle] Minify bundle"),
        },
        async (args) => {
            const { action, ref, slug, path: pathArg, files, entrypoint, minify } = args;
            let code = args.code as string | undefined;
            function need<T>(f: string, v: T): asserts v is NonNullable<T> {
                if (!v) throw new Error(`'${f}' required for '${action}'`);
            }

            let text: string;

            // Helper for local TS syntax check
            const checkSyntax = async (sourceCode: string): Promise<{ ok: boolean; err?: string }> => {
                const tmpFile = `${tmpdir()}/supacloud_edge_${Date.now()}.ts`;
                writeFileSync(tmpFile, sourceCode, { mode: 0o600 });
                try {
                    const proc = await runBunBuild(["build", tmpFile, "--external=*"]);
                    if (proc.exitCode === 0) {
                        return { ok: true };
                    }
                    return {
                        ok: false,
                        err: proc.stdout + "\n" + (proc.stderr || `exit code ${proc.exitCode}`),
                    };
                } catch (e: unknown) {
                    return { ok: false, err: e instanceof Error ? e.message : String(e) };
                } finally {
                    try { unlinkSync(tmpFile); } catch {}
                }
            };

            // Resolve code from path if provided
            if (pathArg && !code) {
                try {
                    const stat = statSync(pathArg);
                    let resolvedEntrypoint = pathArg;
                    if (stat.isDirectory()) {
                        resolvedEntrypoint = `${pathArg}/index.ts`;
                        if (!existsSync(resolvedEntrypoint)) {
                            throw new Error(`Directory provided but no index.ts found at ${resolvedEntrypoint}`);
                        }
                    }

                    // For edge functions, local auto-bundling is highly recommended to resolve multi-file imports
                    // We bundle the function to a temp file, then read it as the deployment code.
                    const tmpOut = `${tmpdir()}/supacloud_bundled_${Date.now()}.js`;
                    try {
                        const proc = await runBunBuild([
                            "build", resolvedEntrypoint, "--target", "bun", "--outfile", tmpOut,
                        ]);
                        if (proc.exitCode !== 0 || !existsSync(tmpOut)) {
                            throw new Error(`Bundle failed: ${proc.stderr || `exit code ${proc.exitCode}`}`);
                        }
                        code = readFileSync(tmpOut, "utf8");
                    } finally {
                        try { unlinkSync(tmpOut); } catch {}
                    }
                } catch (e: unknown) {
                    throw new Error(`Failed to bundle/read path ${pathArg}: ${e instanceof Error ? e.message : String(e)}`);
                }
            }

            switch (action) {
                case "list":
                    text = JSON.stringify((await http.get(`/v1/projects/${ref}/functions`)).data, null, 2);
                    break;
                case "check": {
                    need("code (or path)", code);
                    const checkRes = await checkSyntax(code!);
                    if (checkRes.ok) {
                        text = `✅ Syntax check passed for function`;
                    } else {
                        text = `❌ Syntax check failed:\n${checkRes.err}`;
                    }
                    break;
                }
                case "deploy": {
                    need("slug", slug); need("code", code);
                    const deployCheck = await checkSyntax(code!);
                    if (!deployCheck.ok) {
                        text = `❌ Deployment aborted. Syntax check failed:\n${deployCheck.err}`;
                        break;
                    }
                    const dr = await http.post(`/v1/projects/${ref}/functions/${slug}`, { code, minify });
                    text = dr.ok ? `✅ Function ${slug} deployed` : `❌ Failed (${dr.status}): ${JSON.stringify(dr.data)}`;
                    break;
                }
                case "deploy_bundle": {
                    need("slug", slug); need("files", files);
                    const br = await http.post(`/v1/projects/${ref}/functions/${slug}/bundle`, { files, entrypoint, minify });
                    text = br.ok ? `✅ Function ${slug} bundle deployed (${Object.keys(files!).length} files)` : `❌ Failed (${br.status}): ${JSON.stringify(br.data)}`;
                    break;
                }
                case "source": {
                    need("slug", slug);
                    const sr = await http.get(`/v1/projects/${ref}/functions/${slug}/source`);
                    text = sr.ok ? JSON.stringify(sr.data, null, 2) : `❌ Not found (${sr.status})`;
                    break;
                }
                case "delete":
                    need("slug", slug);
                    text = (await http.delete(`/v1/projects/${ref}/functions/${slug}`)).ok ? `✅ Function ${slug} deleted` : `❌ Failed`;
                    break;
                default: text = `❌ Unknown action`;
            }
            return { content: [{ type: "text" as const, text }] };
        }
    );

    // ═══ Secrets (3→1) ═══
    registerTool(server,
        "secrets",
        `Project secrets (environment variables for Edge Functions).
Actions: list, upsert, delete`,
        {
            action: withDescription(stringEnum(["list", "upsert", "delete"]), "Action"),
            ref: withDescription(Type.String(), "Project ref"),
            secrets: optional(
                Type.Array(Type.Object({ name: Type.String(), value: Type.String() })),
                "[upsert] Secret list: [{name:'KEY', value:'...'}]",
            ),
            name: optional(Type.String(), "[delete] Secret name to delete"),
        },
        async (args) => {
            const { action, ref, secrets, name } = args;
            let text: string;
            switch (action) {
                case "list":
                    text = JSON.stringify((await http.get(`/v1/projects/${ref}/secrets`)).data, null, 2);
                    break;
                case "upsert":
                    if (!secrets?.length) throw new Error("'secrets' array required");
                    text = (await http.post(`/v1/projects/${ref}/secrets`, secrets)).ok
                        ? `✅ Updated ${secrets.length} secrets` : `❌ Failed`;
                    break;
                case "delete":
                    if (!name) throw new Error("'name' required");
                    text = (await http.delete(`/v1/projects/${ref}/secrets/${name}`)).ok
                        ? `✅ Secret ${name} deleted` : `❌ Failed`;
                    break;
                default: text = `❌ Unknown action`;
            }
            return { content: [{ type: "text" as const, text }] };
        }
    );

    // ═══ Platform (Admin Key HTTP control plane: settings, logs, services, GC, upgrades, HA maintenance, backups, network, orgs) ═══
    registerTool(server,
        "platform",
        `Platform administration via Admin Key HTTP API (dynamic settings, system logs, shared service control, tenant runtime reconciliation, disk GC, out-of-process upgrades, telemetry-gated cutover, legacy API key retirement, DB HA maintenance, backups, network, and organizations).
Actions: doctor, metrics, list_settings, get_setting, effective_settings, set_settings, logs, service_control, runtime_reconcile, gc_plan, gc_apply, upgrade_trigger, upgrade_inspect, cutover_plan, cutover_apply, retire_legacy_keys, db_switchover, db_reload, db_add_replica, list_backups, create_backup, list_logical_backups, create_logical_backup, restore_logical_backup, network, update_network, list_orgs, get_org`,
        {
            action: withDescription(stringEnum([
                "doctor", "metrics",
                "list_settings", "get_setting", "effective_settings", "set_settings",
                "logs", "service_control", "runtime_reconcile",
                "gc_plan", "gc_apply",
                "upgrade_trigger", "upgrade_inspect",
                "cutover_plan", "cutover_apply", "retire_legacy_keys",
                "db_switchover", "db_reload", "db_add_replica",
                "list_backups", "create_backup",
                "list_logical_backups", "create_logical_backup", "restore_logical_backup",
                "network", "update_network",
                "list_orgs", "get_org",
            ]), "Action"),
            ref: optional(Type.String(), "[*] Project ref for project-scoped platform actions"),
            setting_key: optional(Type.String(), "[get_setting/set_settings] Platform setting key"),
            setting_value: optional(Type.String(), "[set_settings] Single setting value when setting_key is used"),
            setting_description: optional(Type.String(), "[set_settings] Optional description for single setting"),
            is_secret: optional(Type.Boolean(), "[set_settings] Encrypt and mask single setting at rest"),
            settings: optional(
                Type.Array(Type.Object({
                    key: Type.String(),
                    value: Type.String(),
                    description: optional(Type.String()),
                    is_secret: optional(Type.Boolean()),
                })),
                "[set_settings] Bulk platform settings list",
            ),
            unit: optional(Type.String(), "[logs] Platform component unit filter (supacloud, edge_runtime, gateway, storage, realtime, postgresql, pgredis, all)"),
            service: optional(stringEnum(PLATFORM_RUNTIME_SERVICES), "[service_control] Canonical shared platform service"),
            service_action: optional(stringEnum(PLATFORM_SERVICE_CONTROL_ACTIONS), "[service_control] Action (status, start, stop, restart, reload)"),
            search: optional(Type.String(), "[logs] Substring filter for platform logs"),
            start: optional(Type.String(), "[logs] Start ISO timestamp"),
            end: optional(Type.String(), "[logs] End ISO timestamp"),
            limit: optional(Type.Integer({ minimum: 1, maximum: 1000 }), "[logs] Max log entries (default: 200)"),
            offset: optional(Type.Integer({ minimum: 0, maximum: 1_000_000 }), "[logs] Log pagination offset"),
            log_source: optional(stringEnum(PLATFORM_LOG_SOURCES), "[logs] Backend preference (auto, victorialogs, journald)"),
            before: optional(Type.String(), "[gc_plan/gc_apply] Clean completed snapshots finished before YYYY-MM-DD"),
            keep_latest: optional(Type.Integer({ minimum: 1, maximum: 100 }), "[gc_plan/gc_apply] Keep newest N completed snapshots"),
            max_age_days: optional(Type.Integer({ minimum: 0, maximum: 3650 }), "[gc_plan/gc_apply] Max snapshot age in days"),
            plan_sha256: optional(Type.String(), "[gc_apply] Optional expected plan_sha256 from gc_plan for CAS execution"),
            version: optional(Type.String(), "[upgrade_trigger] Exact stable target Management API version"),
            edge_runtime_version: optional(Type.String(), "[upgrade_trigger] Optional exact stable Edge Runtime version (external mode)"),
            github_proxy: optional(Type.String(), "[upgrade_trigger] Optional HTTPS GitHub proxy URL or direct/none"),
            transaction_id: optional(Type.String(), "[upgrade_inspect] UUID v4 upgrade transaction ID"),
            cluster: optional(Type.String(), "[db_switchover] Optional Patroni cluster name"),
            candidate: optional(Type.String(), "[db_switchover] Optional candidate replica node"),
            node_ip: optional(Type.String(), "[db_reload/db_add_replica] Target PostgreSQL / Patroni node IP"),
            backup_type: optional(stringEnum(["full"]), "[create_backup] Explicit physical backup type"),
            backup_id: optional(Type.String(), "[restore_logical_backup] Verified logical backup ID"),
            expected_sha256: optional(Type.String(), "[restore_logical_backup] Exact lowercase backup SHA-256"),
            confirmation: optional(Type.String(), "[restore_logical_backup] Exact RESTORE_PROJECT:<ref>:<backup_id>:<sha256> confirmation"),
            slug: optional(Type.String(), "[get_org] Organization slug"),
            allowed_cidrs: optional(Type.Array(Type.String()), "[update_network] Allowed CIDRs"),
            refs: optional(Type.Array(Type.String()), "[runtime_reconcile] Optional target project refs"),
            components: optional(
                Type.Array(stringEnum(PLATFORM_RUNTIME_RECONCILE_COMPONENTS)),
                "[runtime_reconcile] Tenant runtime components to reconcile (default: postrust, gotrue)",
            ),
            dry_run: optional(Type.Boolean(), "[runtime_reconcile/retire_legacy_keys] Scan drift or retirement readiness without mutating state"),
            force: optional(Type.Boolean(), "[runtime_reconcile/cutover_apply/retire_legacy_keys] Force override soft blockers (hard blockers still fail closed)"),
            target_version: optional(Type.String(), "[cutover_plan/cutover_apply] Target SupaCloud release version"),
            window_hours: optional(Type.Integer({ minimum: 1, maximum: 8760 }), "[cutover_plan/cutover_apply/retire_legacy_keys] Telemetry observation window in hours (default: 24)"),
            expected_plan_sha256: optional(Type.String(), "[cutover_apply] Exact lowercase 64-hex planSha256 from cutover_plan for CAS execution"),
            auto_reactivate_compat: optional(Type.Boolean(), "[cutover_apply] Automatically reactivate auto_reactivatable Edge Functions onto target compat_epoch"),
            retire_legacy_keys: optional(Type.Boolean(), "[cutover_apply] Atomically retire legacy HS256 API keys on ready tenants during cutover"),
            canary_count: optional(Type.Integer({ minimum: 0, maximum: 50 }), "[runtime_reconcile] Sequential canary batch size"),
            concurrency: optional(Type.Integer({ minimum: 1, maximum: 4 }), "[runtime_reconcile] Bounded rolling wave concurrency (1..4)"),
            soak_ms: optional(Type.Integer({ minimum: 0, maximum: 30_000 }), "[runtime_reconcile] Canary health soak window in ms"),
            max_failures: optional(Type.Integer({ minimum: 1, maximum: 50 }), "[runtime_reconcile] Circuit-breaker failure threshold"),
        },
        async (args) => {
            const {
                action, ref,
                setting_key, setting_value, setting_description, is_secret, settings,
                unit, service, service_action, search, start, end, limit, offset, log_source,
                before, keep_latest, max_age_days, plan_sha256,
                version, edge_runtime_version, github_proxy, transaction_id,
                cluster, candidate, node_ip,
                backup_type, backup_id, expected_sha256,
                confirmation, slug, allowed_cidrs,
                refs, components, dry_run, force,
                target_version, window_hours, expected_plan_sha256, auto_reactivate_compat, retire_legacy_keys,
                canary_count, concurrency, soak_ms, max_failures,
            } = args;
            function need<T>(f: string, v: T): asserts v is NonNullable<T> {
                if (v === undefined || v === null || v === "") {
                    throw new Error(`'${f}' required for '${action}'`);
                }
            }
            let text: string;
            switch (action) {
                case "doctor": {
                    const projectsResponse = await http.get("/v1/projects", { maxResponseBytes: 256 * 1024 });
                    const projects = Array.isArray(projectsResponse.data)
                        ? projectsResponse.data
                        : (projectsResponse.data && typeof projectsResponse.data === "object" && Array.isArray((projectsResponse.data as Record<string, unknown>).projects)
                            ? (projectsResponse.data as Record<string, unknown>).projects as unknown[]
                            : []);
                    const checks = await Promise.all(projects.slice(0, 100).map(async candidateItem => {
                        const project = candidateItem && typeof candidateItem === "object" ? candidateItem as Record<string, unknown> : {};
                        const projectRef = typeof project.ref === "string" ? project.ref : null;
                        if (!projectRef) return { project_ref: null, health: "invalid_project", backup: "unknown" };
                        const [health, backups] = await Promise.all([
                            http.get(`/v1/projects/${encodeURIComponent(projectRef)}/health`, { maxResponseBytes: 64 * 1024 }),
                            http.get(`/v1/projects/${encodeURIComponent(projectRef)}/database/backups`, { maxResponseBytes: 128 * 1024 }),
                        ]);
                        return {
                            project_ref: projectRef,
                            health: health.ok ? "ok" : "unhealthy",
                            backup: backups.ok ? "available" : "unavailable",
                        };
                    }));
                    const failed = checks.filter(check => check.health !== "ok" || check.backup !== "available");
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify({
                            schema: "supacloud.platform-doctor.v1",
                            ok: projectsResponse.ok && failed.length === 0,
                            project_count: checks.length,
                            failed_count: failed.length,
                            checks,
                            next: failed.length ? ["Inspect the project health and backup endpoints before upgrade"] : ["Platform is ready for the selected upgrade plan"],
                        }, null, 2) }],
                        isError: !projectsResponse.ok || failed.length > 0,
                    };
                }
                case "metrics":
                    return formatJsonResult(await http.get("/v1/monitor/system"));
                case "list_settings":
                    return formatJsonResult(await http.get("/v1/platform/settings"));
                case "get_setting":
                    need("setting_key", setting_key);
                    return formatJsonResult(
                        await http.get(`/v1/platform/settings/${encodeURIComponent(setting_key)}`),
                    );
                case "effective_settings":
                    return formatJsonResult(
                        await http.get("/v1/platform/settings/runtime/effective"),
                    );
                case "set_settings": {
                    const items = settings && settings.length > 0
                        ? settings
                        : setting_key && setting_value !== undefined
                            ? [{
                                key: setting_key,
                                value: setting_value,
                                ...(setting_description ? { description: setting_description } : {}),
                                ...(is_secret !== undefined ? { is_secret } : {}),
                            }]
                            : null;
                    if (!items || items.length === 0) {
                        throw new Error("Provide 'settings' array or 'setting_key' + 'setting_value' for 'set_settings'");
                    }
                    return formatJsonResult(await http.put("/v1/platform/settings", { items }));
                }
                case "logs": {
                    const params = new URLSearchParams();
                    if (unit) params.set("unit", unit);
                    if (search) params.set("search", search);
                    if (start) params.set("start", start);
                    if (end) params.set("end", end);
                    if (limit !== undefined) params.set("limit", String(limit));
                    if (offset !== undefined) params.set("offset", String(offset));
                    if (log_source) params.set("source", log_source);
                    const queryString = params.toString();
                    return formatJsonResult(
                        await http.get(`/v1/system/logs${queryString ? `?${queryString}` : ""}`),
                    );
                }
                case "service_control": {
                    need("service", service);
                    need("service_action", service_action);
                    const response = await http.post(
                        `/v1/system/services/${encodeURIComponent(service)}/${encodeURIComponent(service_action)}`,
                    );
                    if (!response.ok) return formatJsonResult(response);
                    const payload = response.data && typeof response.data === "object"
                        ? response.data as Record<string, unknown>
                        : null;
                    if (!payload || payload.success === false) {
                        return {
                            isError: true,
                            content: [{
                                type: "text" as const,
                                text: `❌ Platform service control failed: ${JSON.stringify(response.data)}`,
                            }],
                        };
                    }
                    return {
                        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
                    };
                }
                case "runtime_reconcile": {
                    const mergedRefs = Array.from(new Set([
                        ...(ref ? [ref] : []),
                        ...(refs ?? []),
                    ].map((candidate) => candidate.trim()).filter(Boolean)));
                    const body: Record<string, unknown> = {};
                    if (mergedRefs.length > 0) body.refs = mergedRefs;
                    if (components && components.length > 0) body.components = components;
                    if (dry_run !== undefined) body.dry_run = dry_run;
                    if (force !== undefined) body.force = force;
                    if (canary_count !== undefined) body.canary_count = canary_count;
                    if (concurrency !== undefined) body.concurrency = concurrency;
                    if (soak_ms !== undefined) body.soak_ms = soak_ms;
                    if (max_failures !== undefined) body.max_failures = max_failures;
                    const response = await http.post("/v1/system/runtimes/reconcile", body);
                    if (!response.ok) return formatJsonResult(response);
                    const payload = response.data && typeof response.data === "object" && !Array.isArray(response.data)
                        ? response.data as Record<string, unknown>
                        : null;
                    if (!payload) {
                        return {
                            isError: true,
                            content: [{
                                type: "text" as const,
                                text: "❌ Invalid runtime reconcile response",
                            }],
                        };
                    }
                    const hasFailures = payload.aborted === true
                        || (typeof payload.errors === "number" && payload.errors > 0)
                        || (typeof payload.rolled_back === "number" && payload.rolled_back > 0);
                    return {
                        ...(hasFailures ? { isError: true } : {}),
                        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
                    };
                }
                case "gc_plan": {
                    const params = new URLSearchParams();
                    if (before) params.set("before", before);
                    if (keep_latest !== undefined) params.set("keep_latest", String(keep_latest));
                    if (max_age_days !== undefined) params.set("max_age_days", String(max_age_days));
                    const queryString = params.toString();
                    return formatJsonResult(
                        await http.get(`/v1/system/gc${queryString ? `?${queryString}` : ""}`),
                    );
                }
                case "gc_apply": {
                    const body: Record<string, unknown> = {};
                    if (before) body.before = before;
                    if (keep_latest !== undefined) body.keep_latest = keep_latest;
                    if (max_age_days !== undefined) body.max_age_days = max_age_days;
                    if (plan_sha256) body.expected_plan_sha256 = plan_sha256;
                    return formatJsonResult(await http.post("/v1/system/gc", body));
                }
                case "upgrade_trigger": {
                    need("version", version);
                    const body: Record<string, unknown> = { version };
                    if (edge_runtime_version) body.edge_runtime_version = edge_runtime_version;
                    if (github_proxy) body.github_proxy = github_proxy;
                    return formatJsonResult(await http.post("/v1/system/upgrades", body));
                }
                case "upgrade_inspect": {
                    need("transaction_id", transaction_id);
                    return formatJsonResult(
                        await http.get(`/v1/system/upgrades/${encodeURIComponent(transaction_id)}`),
                    );
                }
                case "db_switchover": {
                    const body: Record<string, unknown> = {};
                    if (cluster) body.cluster = cluster;
                    if (candidate) body.candidate = candidate;
                    return formatJsonResult(await http.post("/v1/maintenance/switchover", body));
                }
                case "db_reload": {
                    need("node_ip", node_ip);
                    return formatJsonResult(await http.post("/v1/maintenance/reload", { ip: node_ip }));
                }
                case "db_add_replica": {
                    need("node_ip", node_ip);
                    return formatJsonResult(await http.post("/v1/maintenance/replicas", { ip: node_ip }));
                }
                case "list_backups":
                    need("ref", ref);
                    return listPhysicalBackups(http, ref);
                case "create_backup": {
                    need("ref", ref);
                    need("backup_type", backup_type);
                    return createFullPhysicalBackup(http, ref);
                }
                case "list_logical_backups":
                    need("ref", ref);
                    return listVerifiedLogicalBackups(http, ref);
                case "create_logical_backup":
                    need("ref", ref);
                    return createVerifiedLogicalBackup(http, ref);
                case "restore_logical_backup":
                    need("ref", ref);
                    need("backup_id", backup_id);
                    need("expected_sha256", expected_sha256);
                    need("confirmation", confirmation);
                    return restoreVerifiedLogicalBackup(http, {
                        projectRef: ref,
                        backupId: backup_id,
                        expectedSha256: expected_sha256,
                        confirmation,
                    });
                case "network":
                    need("ref", ref);
                    text = JSON.stringify((await http.get(`/v1/projects/${ref}/network-restrictions`)).data, null, 2);
                    break;
                case "update_network":
                    need("ref", ref); if (!allowed_cidrs) throw new Error("'allowed_cidrs' required");
                    text = (await http.put(`/v1/projects/${ref}/network-restrictions`, { allowedCidrs: allowed_cidrs })).ok
                        ? `✅ Network restrictions updated` : `❌ Failed`;
                    break;
                case "cutover_plan": {
                    const params = new URLSearchParams();
                    const resolvedVersion = target_version ?? version;
                    if (resolvedVersion) params.set("target_version", resolvedVersion);
                    if (window_hours !== undefined) params.set("window_hours", String(window_hours));
                    if (ref) params.set("project_ref", ref);
                    const qs = params.toString();
                    return formatJsonResult(await http.get(`/v1/platform/cutover-plan${qs ? `?${qs}` : ""}`, { maxResponseBytes: 512 * 1024 }));
                }
                case "cutover_apply": {
                    const resolvedVersion = target_version ?? version;
                    const resolvedExpectedSha = expected_plan_sha256 ?? plan_sha256;
                    need("target_version", resolvedVersion);
                    need("expected_plan_sha256", resolvedExpectedSha);
                    if (!/^[0-9a-f]{64}$/.test(resolvedExpectedSha)) {
                        throw new Error("'expected_plan_sha256' must be a 64-character lowercase SHA-256 hex digest");
                    }
                    return formatJsonResult(await http.post("/v1/platform/cutover", {
                        targetVersion: resolvedVersion,
                        expectedPlanSha256: resolvedExpectedSha,
                        ...(window_hours !== undefined ? { windowHours: window_hours } : {}),
                        ...(auto_reactivate_compat !== undefined ? { autoReactivateCompat: auto_reactivate_compat } : {}),
                        ...(retire_legacy_keys !== undefined ? { retireLegacyKeys: retire_legacy_keys } : {}),
                        ...(force !== undefined ? { force } : {}),
                    }));
                }
                case "retire_legacy_keys": {
                    return formatJsonResult(await http.post("/v1/platform/api-keys/retire-legacy", {
                        ...(ref ? { projectRef: ref } : {}),
                        ...(window_hours !== undefined ? { windowHours: window_hours } : {}),
                        ...(dry_run !== undefined ? { dryRun: dry_run } : {}),
                        ...(force !== undefined ? { force } : {}),
                    }));
                }
                case "list_orgs":
                    text = JSON.stringify((await http.get("/v1/organizations")).data, null, 2);
                    break;
                case "get_org":
                    need("slug", slug);
                    text = JSON.stringify((await http.get(`/v1/organizations/${slug}`)).data, null, 2);
                    break;
                default: text = `❌ Unknown action`;
            }
            return { content: [{ type: "text" as const, text }] };
        }
    );
}
