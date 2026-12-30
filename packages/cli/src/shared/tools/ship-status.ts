import { readFile } from "node:fs/promises";
import { findProjectConfigFile, parseJsonc } from "../jsonc";
import type { ToolResult } from "../tool-server";
import type { HttpTransport } from "../transports/http";
import { readDeployConfig } from "./deploy-tools";

export interface ShipStatusInput {
    http: HttpTransport;
    projectRef: string;
    projectDir: string;
    environment?: string | null;
    json: boolean;
}

export interface ShipStatusFunctionEntry {
    slug: string;
    version: string | null;
    verify_jwt: boolean | null;
    activation_id: string | null;
}

export interface ShipStatusReport {
    schema: "supacloud.ship.status.v1";
    ok: boolean;
    project_ref: string;
    environment: string | null;
    topology: {
        has_frontend: boolean;
        functions_managed: boolean;
        schedules_managed: boolean;
        application_id: string | null;
    };
    project_health: {
        ok: boolean;
        http_status: number | null;
        status: string | null;
    };
    frontend: {
        configured: boolean;
        state: "present" | "not_configured" | "not_found" | "ambiguous" | "unreadable";
        deployment_id: string | null;
        deployment_name: string | null;
        active_release_id: string | null;
        active_activation_id: string | null;
        url: string | null;
    };
    functions: {
        managed: boolean;
        state: "present" | "unreadable";
        declared: string[];
        active: ShipStatusFunctionEntry[];
        missing: string[];
        unmanaged: string[];
    };
    schedules: {
        managed: boolean;
        state: "present" | "unmanaged" | "unreadable";
        declared: string[];
        active: Array<{ slug: string; cron: string; enabled: boolean }>;
        missing: string[];
        disabled: string[];
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface DeclaredLocalTopology {
    frontendConfigured: boolean;
    frontendId: string | null;
    frontendName: string | null;
    functionsManaged: boolean;
    declaredFunctions: string[];
    schedulesManaged: boolean;
    declaredSchedules: string[];
    applicationId: string | null;
}

async function readDeclaredLocalTopology(
    projectDir: string,
    environment?: string | null,
): Promise<DeclaredLocalTopology> {
    let frontendConfigured = false;
    let frontendId: string | null = null;
    let frontendName: string | null = null;
    try {
        const deployCfg = await readDeployConfig(projectDir, environment ?? undefined);
        if (deployCfg.environmentFrontendId !== null && deployCfg.frontend) {
            frontendId = deployCfg.frontend.id?.trim() || null;
            frontendName = deployCfg.frontend.name?.trim() || null;
            frontendConfigured = Boolean(
                frontendId || frontendName || deployCfg.frontend.outputDirectory || deployCfg.frontend.root,
            );
        }
    } catch {
        // Fall through to raw config inspection when deploy config has partial fields.
    }

    let functionsManaged = false;
    const declaredFunctions: string[] = [];
    let schedulesManaged = false;
    const declaredSchedules: string[] = [];
    let applicationId: string | null = null;

    const configPath = findProjectConfigFile(projectDir);
    if (configPath) {
        try {
            const parsed = parseJsonc(await readFile(configPath, "utf8"));
            if (isRecord(parsed)) {
                if (isRecord(parsed.application) && typeof parsed.application.id === "string" && parsed.application.id.trim()) {
                    applicationId = parsed.application.id.trim();
                }
                if (!frontendConfigured && isRecord(parsed.frontend)) {
                    frontendId = typeof parsed.frontend.id === "string" && parsed.frontend.id.trim()
                        ? parsed.frontend.id.trim()
                        : null;
                    frontendName = typeof parsed.frontend.name === "string" && parsed.frontend.name.trim()
                        ? parsed.frontend.name.trim()
                        : null;
                    frontendConfigured = true;
                }
                const backend = isRecord(parsed.backend) ? parsed.backend : null;
                if (backend && Array.isArray(backend.functions)) {
                    functionsManaged = true;
                    for (const item of backend.functions) {
                        if (isRecord(item) && typeof item.slug === "string" && item.slug.trim()) {
                            declaredFunctions.push(item.slug.trim());
                        }
                    }
                }
                if (backend && Array.isArray(backend.schedules)) {
                    schedulesManaged = true;
                    for (const item of backend.schedules) {
                        if (isRecord(item) && typeof item.slug === "string" && item.slug.trim()) {
                            declaredSchedules.push(item.slug.trim());
                        }
                    }
                }
            }
        } catch {
            // Keep discovered defaults when JSONC cannot be parsed.
        }
    }

    return {
        frontendConfigured,
        frontendId,
        frontendName,
        functionsManaged,
        declaredFunctions: [...new Set(declaredFunctions)].sort(),
        schedulesManaged,
        declaredSchedules: [...new Set(declaredSchedules)].sort(),
        applicationId,
    };
}

function extractDeploymentList(payload: unknown): Array<Record<string, unknown>> {
    if (Array.isArray(payload)) {
        return payload.filter(isRecord);
    }
    if (isRecord(payload)) {
        for (const key of ["deployments", "items", "data"]) {
            if (Array.isArray(payload[key])) {
                return (payload[key] as unknown[]).filter(isRecord);
            }
        }
    }
    return [];
}

function extractDeploymentUrl(entry: Record<string, unknown> | null): string | null {
    if (!entry) return null;
    for (const key of ["deployment_url", "url"]) {
        if (typeof entry[key] === "string" && entry[key].trim()) {
            return entry[key].trim();
        }
    }
    for (const key of ["custom_domain", "domain"]) {
        if (typeof entry[key] === "string" && entry[key].trim()) {
            const domain = entry[key].trim();
            return domain.startsWith("http://") || domain.startsWith("https://") ? domain : `https://${domain}`;
        }
    }
    return null;
}

async function inspectFrontendStatus(
    http: HttpTransport,
    projectRef: string,
    local: DeclaredLocalTopology,
): Promise<ShipStatusReport["frontend"]> {
    if (!local.frontendConfigured) {
        return {
            configured: false,
            state: "not_configured",
            deployment_id: null,
            deployment_name: null,
            active_release_id: null,
            active_activation_id: null,
            url: null,
        };
    }

    const encodedRef = encodeURIComponent(projectRef);
    let resolvedId = local.frontendId;
    let resolvedName = local.frontendName;
    let deploymentUrl: string | null = null;

    if (!resolvedId) {
        const listRes = await http
            .get<unknown>(`/v1/projects/${encodedRef}/frontend/deployments`, { maxJsonBytes: 512 * 1024 })
            .catch(() => null);
        if (!listRes || !listRes.ok) {
            return {
                configured: true,
                state: "unreadable",
                deployment_id: null,
                deployment_name: resolvedName,
                active_release_id: null,
                active_activation_id: null,
                url: null,
            };
        }
        const deployments = extractDeploymentList(listRes.data);
        const matched = resolvedName
            ? deployments.filter((item) => item.name === resolvedName || item.id === resolvedName)
            : (deployments.length === 1 ? deployments : []);
        if (matched.length === 0) {
            return {
                configured: true,
                state: "not_found",
                deployment_id: null,
                deployment_name: resolvedName,
                active_release_id: null,
                active_activation_id: null,
                url: null,
            };
        }
        if (matched.length > 1) {
            return {
                configured: true,
                state: "ambiguous",
                deployment_id: null,
                deployment_name: resolvedName,
                active_release_id: null,
                active_activation_id: null,
                url: null,
            };
        }
        const target = matched[0]!;
        resolvedId = typeof target.id === "string" && target.id.trim() ? target.id.trim() : null;
        if (!resolvedName && typeof target.name === "string" && target.name.trim()) {
            resolvedName = target.name.trim();
        }
        deploymentUrl = extractDeploymentUrl(target);
    }

    if (!resolvedId) {
        return {
            configured: true,
            state: "unreadable",
            deployment_id: null,
            deployment_name: resolvedName,
            active_release_id: null,
            active_activation_id: null,
            url: deploymentUrl,
        };
    }

    const activeRes = await http
        .get<unknown>(
            `/v1/projects/${encodedRef}/frontend/deployments/${encodeURIComponent(resolvedId)}/active-release`,
            { maxJsonBytes: 512 * 1024 },
        )
        .catch(() => null);
    if (!activeRes || !activeRes.ok || !isRecord(activeRes.data)) {
        return {
            configured: true,
            state: activeRes?.status === 404 ? "not_found" : "unreadable",
            deployment_id: resolvedId,
            deployment_name: resolvedName,
            active_release_id: null,
            active_activation_id: null,
            url: deploymentUrl,
        };
    }
    const activeReleaseId = typeof activeRes.data.active_release_id === "string"
        ? activeRes.data.active_release_id
        : null;
    const activeActivationId = typeof activeRes.data.active_activation_id === "string"
        ? activeRes.data.active_activation_id
        : null;
    return {
        configured: true,
        state: "present",
        deployment_id: resolvedId,
        deployment_name: resolvedName,
        active_release_id: activeReleaseId,
        active_activation_id: activeActivationId,
        url: extractDeploymentUrl(activeRes.data) ?? deploymentUrl,
    };
}

function parseFunctionInventory(payload: unknown): ShipStatusFunctionEntry[] | null {
    const rawList = Array.isArray(payload)
        ? payload
        : (isRecord(payload) && Array.isArray(payload.functions) ? payload.functions : null);
    if (!rawList) return null;
    const entries: ShipStatusFunctionEntry[] = [];
    for (const item of rawList) {
        if (!isRecord(item) || typeof item.slug !== "string" || !item.slug.trim()) continue;
        const version = typeof item.version === "number" || typeof item.version === "string"
            ? String(item.version)
            : (typeof item.active_version === "number" || typeof item.active_version === "string"
                ? String(item.active_version)
                : null);
        entries.push({
            slug: item.slug.trim(),
            version,
            verify_jwt: typeof item.verify_jwt === "boolean" ? item.verify_jwt : null,
            activation_id: typeof item.activation_id === "string" ? item.activation_id : null,
        });
    }
    return entries.sort((a, b) => a.slug.localeCompare(b.slug));
}

async function inspectFunctionsStatus(
    http: HttpTransport,
    projectRef: string,
    local: DeclaredLocalTopology,
): Promise<ShipStatusReport["functions"]> {
    const encodedRef = encodeURIComponent(projectRef);
    const fnRes = await http
        .get<unknown>(`/v1/projects/${encodedRef}/functions`, { maxJsonBytes: 512 * 1024 })
        .catch(() => null);
    let parsed = fnRes?.ok ? parseFunctionInventory(fnRes.data) : null;
    if (!parsed) {
        const relRes = await http
            .get<unknown>(`/v1/projects/${encodedRef}/function-releases`, { maxJsonBytes: 512 * 1024 })
            .catch(() => null);
        parsed = relRes?.ok ? parseFunctionInventory(relRes.data) : null;
    }
    if (!parsed) {
        return {
            managed: local.functionsManaged,
            state: "unreadable",
            declared: local.declaredFunctions,
            active: [],
            missing: local.declaredFunctions,
            unmanaged: [],
        };
    }
    const activeSlugs = new Set(parsed.map((item) => item.slug));
    const declaredSet = new Set(local.declaredFunctions);
    const missing = local.declaredFunctions.filter((slug) => !activeSlugs.has(slug));
    const unmanaged = local.functionsManaged
        ? parsed.map((item) => item.slug).filter((slug) => !declaredSet.has(slug))
        : [];
    return {
        managed: local.functionsManaged,
        state: "present",
        declared: local.declaredFunctions,
        active: parsed,
        missing,
        unmanaged,
    };
}

async function inspectSchedulesStatus(
    http: HttpTransport,
    projectRef: string,
    local: DeclaredLocalTopology,
): Promise<ShipStatusReport["schedules"]> {
    if (!local.schedulesManaged) {
        return {
            managed: false,
            state: "unmanaged",
            declared: [],
            active: [],
            missing: [],
            disabled: [],
        };
    }
    const res = await http
        .get<unknown>(
            `/v1/projects/${encodeURIComponent(projectRef)}/scheduled-functions`,
            { maxJsonBytes: 512 * 1024 },
        )
        .catch(() => null);
    const rawSchedules = res?.ok && isRecord(res.data) && Array.isArray(res.data.schedules)
        ? res.data.schedules
        : (res?.ok && Array.isArray(res.data) ? res.data : null);
    if (!rawSchedules) {
        return {
            managed: true,
            state: "unreadable",
            declared: local.declaredSchedules,
            active: [],
            missing: local.declaredSchedules,
            disabled: [],
        };
    }
    const observed: Array<{ slug: string; cron: string; enabled: boolean }> = [];
    for (const item of rawSchedules) {
        if (!isRecord(item) || typeof item.slug !== "string" || !item.slug.trim()) continue;
        observed.push({
            slug: item.slug.trim(),
            cron: typeof item.cron === "string" ? item.cron : "",
            enabled: item.enabled === true,
        });
    }
    observed.sort((a, b) => a.slug.localeCompare(b.slug));
    const bySlug = new Map(observed.map((item) => [item.slug, item]));
    const missing = local.declaredSchedules.filter((slug) => !bySlug.has(slug));
    const disabled = local.declaredSchedules.filter((slug) => bySlug.get(slug)?.enabled === false);
    return {
        managed: true,
        state: "present",
        declared: local.declaredSchedules,
        active: observed,
        missing,
        disabled,
    };
}

export function formatShipStatusReport(report: ShipStatusReport): string {
    const lines: string[] = [
        report.ok
            ? `✅ Ship status healthy (${report.project_ref}${report.environment ? ` / ${report.environment}` : ""})`
            : `⚠️ Ship status degraded (${report.project_ref}${report.environment ? ` / ${report.environment}` : ""})`,
        `  Project health: ${report.project_health.ok ? "healthy" : `unhealthy (HTTP ${report.project_health.http_status ?? "unreachable"})`}`,
    ];

    if (!report.frontend.configured) {
        lines.push("  Frontend: not configured");
    } else if (report.frontend.state === "present") {
        const label = report.frontend.deployment_name ?? report.frontend.deployment_id ?? "frontend";
        lines.push(
            `  Frontend (${label}): release ${report.frontend.active_release_id ?? "(none)"}`
            + (report.frontend.url ? ` @ ${report.frontend.url}` : ""),
        );
    } else {
        lines.push(`  Frontend: ${report.frontend.state} (${report.frontend.deployment_name ?? report.frontend.deployment_id ?? "unresolved"})`);
    }

    if (report.functions.state === "unreadable") {
        lines.push("  Edge Functions: unreadable");
    } else {
        const summary = report.functions.active
            .map((fn) => `${fn.slug}${fn.version ? `@v${fn.version}` : ""}`)
            .join(", ") || "(none)";
        lines.push(`  Edge Functions (${report.functions.active.length} active): ${summary}`);
        if (report.functions.missing.length > 0) {
            lines.push(`    missing declared: ${report.functions.missing.join(", ")}`);
        }
        if (report.functions.unmanaged.length > 0) {
            lines.push(`    unmanaged remote: ${report.functions.unmanaged.join(", ")}`);
        }
    }

    if (report.schedules.managed) {
        if (report.schedules.state === "unreadable") {
            lines.push("  Schedules: unreadable");
        } else {
            const summary = report.schedules.active
                .map((s) => `${s.slug}(${s.enabled ? s.cron : "disabled"})`)
                .join(", ") || "(none)";
            lines.push(`  Schedules (${report.schedules.active.length}): ${summary}`);
            if (report.schedules.missing.length > 0) {
                lines.push(`    missing declared: ${report.schedules.missing.join(", ")}`);
            }
        }
    }

    if (report.topology.application_id) {
        lines.push(`  Managed Application: ${report.topology.application_id} (inspect runtime via \`supacloud app status --id ${report.topology.application_id}\`)`);
    }

    return lines.join("\n");
}

export async function runShipStatus(input: ShipStatusInput): Promise<ToolResult> {
    const local = await readDeclaredLocalTopology(input.projectDir, input.environment);
    const encodedRef = encodeURIComponent(input.projectRef);

    const [healthRes, frontend, functions, schedules] = await Promise.all([
        input.http.get<unknown>(`/v1/projects/${encodedRef}/health`, { maxJsonBytes: 64 * 1024 }).catch(() => null),
        inspectFrontendStatus(input.http, input.projectRef, local),
        inspectFunctionsStatus(input.http, input.projectRef, local),
        inspectSchedulesStatus(input.http, input.projectRef, local),
    ]);

    const healthRecord = healthRes?.ok && isRecord(healthRes.data) ? healthRes.data : null;
    const healthStatus = typeof healthRecord?.status === "string"
        ? healthRecord.status
        : (healthRes?.ok ? "ok" : null);
    const projectHealth = {
        ok: Boolean(healthRes?.ok),
        http_status: healthRes ? (healthRes.transportError ? null : healthRes.status) : null,
        status: healthStatus,
    };

    const frontendHealthy = !frontend.configured
        || (frontend.state === "present" && frontend.active_release_id !== null);
    const functionsHealthy = functions.state === "present" && functions.missing.length === 0;
    const schedulesHealthy = !schedules.managed
        || (schedules.state === "present" && schedules.missing.length === 0 && schedules.disabled.length === 0);

    const report: ShipStatusReport = {
        schema: "supacloud.ship.status.v1",
        ok: projectHealth.ok && frontendHealthy && functionsHealthy && schedulesHealthy,
        project_ref: input.projectRef,
        environment: input.environment ?? null,
        topology: {
            has_frontend: local.frontendConfigured,
            functions_managed: local.functionsManaged,
            schedules_managed: local.schedulesManaged,
            application_id: local.applicationId,
        },
        project_health: projectHealth,
        frontend,
        functions,
        schedules,
    };

    return {
        isError: !report.ok,
        content: [{
            type: "text",
            text: input.json ? JSON.stringify(report, null, 2) : formatShipStatusReport(report),
        }],
    };
}
