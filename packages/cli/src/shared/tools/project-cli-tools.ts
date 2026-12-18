import { Type } from "typebox";
import { optional, stringEnum, withDescription } from "../schema";
import type { ToolSchema } from "../schema";
import type { HttpResult, HttpTransport } from "../transports/http";
import { registerTool, type ToolServer } from "../tool-server";
import {
    PROJECT_READ_RESPONSE_MAX_BYTES,
    projectGetRead,
    projectListRead,
    type ProjectReadResult,
} from "./project-read-projection";
import {
    PROJECT_ENDPOINT_LIST_RESPONSE_MAX_BYTES,
    PROJECT_ENDPOINT_RESPONSE_MAX_BYTES,
    projectEndpointListRead,
    projectEndpointRead,
} from "./project-endpoint-read";
import { parseProjectRuntimeSnapshot } from "./project-runtime-snapshot";

const USER_PROJECT_SERVICE_NAMES = ["postrust", "gotrue", "dataplane"] as const;
const ADMIN_PROJECT_SERVICE_NAMES = [
    "postrust", "gotrue", "dataplane", "storage", "postgresql", "realtime", "gateway",
] as const;
const PROJECT_SERVICE_CONTROL_ACTIONS = [
    "start", "stop", "restart", "pause", "resume", "status",
] as const;
const BASE_STUDIO_PROJECT_SERVICE_NAMES = [
    "db", "rest", "auth", "realtime", "storage",
] as const;
const STUDIO_PROJECT_SERVICE_NAMES = [
    ...BASE_STUDIO_PROJECT_SERVICE_NAMES,
    "dataplane",
] as const;
const STUDIO_PROJECT_SERVICE_STATUSES = [
    "ACTIVE_HEALTHY", "COMING_UP", "UNHEALTHY",
] as const;
const AUTH_RUNTIME_MANAGED_BY_OWNER = "AUTH_RUNTIME_MANAGED_BY_OWNER";
const AUTH_SERVICE_HOST_SUFFIX = "-auth";
const SAFE_PROJECT_REF = /^[a-z0-9-]{1,20}$/;
const SAFE_AUTHORITY_PROJECT_REF = /^[A-Za-z0-9_-]{1,20}$/;
const MAX_SERVICE_CONTROL_MESSAGE_LENGTH = 256;
const MAX_RUNTIME_SNAPSHOT_BYTES = 64 * 1024;
const SERVICE_RUNTIME_DESIRED_STATES = ["running", "stopped"] as const;
const SERVICE_RUNTIME_ACTUAL_STATES = ["running", "stopped", "starting", "error"] as const;
const SERVICE_RUNTIME_HEALTH_STATES = ["healthy", "unhealthy", "unknown"] as const;
const GOTRUE_RUNTIME_MODES = ["local", "owner", "shared"] as const;
const ACTIVE_DATA_PLANES = ["postrust", "dataplane"] as const;

type AdminProjectServiceName = typeof ADMIN_PROJECT_SERVICE_NAMES[number];
type UserProjectServiceName = typeof USER_PROJECT_SERVICE_NAMES[number];
type ProjectServiceControlAction = typeof PROJECT_SERVICE_CONTROL_ACTIONS[number];
type StudioProjectServiceName = typeof STUDIO_PROJECT_SERVICE_NAMES[number];
type StudioProjectServiceStatus = typeof STUDIO_PROJECT_SERVICE_STATUSES[number] | "INACTIVE";

interface ProjectServiceStatus {
    id: StudioProjectServiceName;
    name: StudioProjectServiceName;
    status: StudioProjectServiceStatus;
    healthy: boolean;
    service_host_ids: [string];
}

interface SafeServiceRuntimeProjection {
    component: UserProjectServiceName;
    desired: typeof SERVICE_RUNTIME_DESIRED_STATES[number];
    actual: typeof SERVICE_RUNTIME_ACTUAL_STATES[number];
    health: typeof SERVICE_RUNTIME_HEALTH_STATES[number];
    port: number | null;
    unit: string;
    runtime_mode?: typeof GOTRUE_RUNTIME_MODES[number];
    managed_by_ref?: string | null;
    active_data_plane?: typeof ACTIVE_DATA_PLANES[number];
}

type ProjectToolResponse = {
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
};

const SUPPORTED_PROJECT_SERVICE_ACTIONS: Record<
    AdminProjectServiceName,
    readonly ProjectServiceControlAction[]
> = {
    postrust: ["start", "stop", "restart", "pause", "resume", "status"],
    gotrue: ["start", "stop", "restart", "status"],
    dataplane: ["start", "stop", "restart", "pause", "status"],
    storage: ["start", "stop", "restart"],
    postgresql: ["start", "stop", "restart"],
    realtime: ["start", "stop", "restart"],
    gateway: ["start", "stop", "restart"],
};

function projectToolResponse(text: string): ProjectToolResponse {
    return { content: [{ type: "text", text }] };
}

function failedProjectServiceResponse(message: string): ProjectToolResponse {
    return {
        content: [{ type: "text", text: `❌ ${message}` }],
        isError: true,
    };
}

function isRecordPayload(payload: unknown): payload is Record<string, unknown> {
    return typeof payload === "object" && payload !== null && !Array.isArray(payload);
}

function failedProjectServiceHttpResponse(response: HttpResult<unknown>): ProjectToolResponse {
    if (
        response.status === 409
        && isRecordPayload(response.data)
        && response.data.code === AUTH_RUNTIME_MANAGED_BY_OWNER
        && typeof response.data.authority_project_ref === "string"
        && SAFE_AUTHORITY_PROJECT_REF.test(response.data.authority_project_ref)
    ) {
        const ownerBoundary = {
            status: response.status,
            code: AUTH_RUNTIME_MANAGED_BY_OWNER,
            authority_project_ref: response.data.authority_project_ref,
        };
        return failedProjectServiceResponse(JSON.stringify(ownerBoundary));
    }
    return failedProjectServiceResponse(`Failed (${response.status})`);
}

function isStudioProjectServiceName(name: unknown): name is StudioProjectServiceName {
    return typeof name === "string"
        && STUDIO_PROJECT_SERVICE_NAMES.some((allowedName) => allowedName === allowedName && allowedName === name);
}

function hasValidStudioServiceHealth(
    serviceId: StudioProjectServiceName,
    status: unknown,
    healthy: unknown,
): status is StudioProjectServiceStatus {
    if (status === "INACTIVE") {
        return (serviceId === "auth" || serviceId === "dataplane") && healthy === false;
    }
    const knownStatus = STUDIO_PROJECT_SERVICE_STATUSES.some((allowedStatus) => status === allowedStatus);
    return knownStatus && healthy === (status === "ACTIVE_HEALTHY");
}

function hasValidStudioServiceHost(
    serviceId: StudioProjectServiceName,
    projectRef: string,
    hostIds: unknown,
): hostIds is [string] {
    if (!Array.isArray(hostIds) || hostIds.length !== 1 || typeof hostIds[0] !== "string") return false;
    if (serviceId === "auth") {
        if (!hostIds[0].endsWith(AUTH_SERVICE_HOST_SUFFIX)) return false;
        return SAFE_AUTHORITY_PROJECT_REF.test(hostIds[0].slice(0, -AUTH_SERVICE_HOST_SUFFIX.length));
    }
    return hostIds[0] === `${projectRef}-${serviceId}`;
}

function isProjectServiceStatus(payload: unknown, projectRef: string): payload is ProjectServiceStatus {
    if (!isRecordPayload(payload)) return false;
    if (!isStudioProjectServiceName(payload.id) || payload.name !== payload.id) return false;
    return hasValidStudioServiceHealth(payload.id, payload.status, payload.healthy)
        && hasValidStudioServiceHost(payload.id, projectRef, payload.service_host_ids);
}

function projectServiceStatusOutput(status: ProjectServiceStatus): ProjectServiceStatus {
    return {
        id: status.id,
        name: status.name,
        status: status.status,
        healthy: status.healthy,
        service_host_ids: [status.service_host_ids[0]],
    };
}

function projectServicesResponse(
    projectRef: string,
    response: HttpResult<unknown>,
): ProjectToolResponse {
    if (!response.ok) return failedProjectServiceHttpResponse(response);
    if (
        !SAFE_PROJECT_REF.test(projectRef)
        || !Array.isArray(response.data)
        || (response.data.length !== BASE_STUDIO_PROJECT_SERVICE_NAMES.length
            && response.data.length !== STUDIO_PROJECT_SERVICE_NAMES.length)
    ) {
        return failedProjectServiceResponse("Project service inventory response is invalid");
    }
    if (!response.data.every((service) => isProjectServiceStatus(service, projectRef))) {
        return failedProjectServiceResponse("Project service inventory response is invalid");
    }
    const serviceIds = new Set(response.data.map((service) => service.id));
    if (
        serviceIds.size !== response.data.length
        || !BASE_STUDIO_PROJECT_SERVICE_NAMES.every((baseId) => serviceIds.has(baseId))
    ) {
        return failedProjectServiceResponse("Project service inventory response is invalid");
    }
    const services = response.data.map(projectServiceStatusOutput);
    return projectToolResponse(JSON.stringify({ project_ref: projectRef, services }, null, 2));
}

function projectRuntimeSnapshotResponse(
    projectRef: string,
    response: HttpResult<unknown>,
): ProjectToolResponse {
    if (response.responseReadError) {
        return failedProjectServiceResponse("Project runtime snapshot response is invalid");
    }
    if (!response.ok) return failedProjectServiceHttpResponse(response);
    const snapshot = parseProjectRuntimeSnapshot(response.data, projectRef);
    return snapshot
        ? projectToolResponse(JSON.stringify(snapshot, null, 2))
        : failedProjectServiceResponse("Project runtime snapshot response is invalid");
}

function supportsProjectServiceAction(
    service: AdminProjectServiceName,
    action: ProjectServiceControlAction,
): boolean {
    return SUPPORTED_PROJECT_SERVICE_ACTIONS[service].includes(action);
}

function hasValidServiceUnit(
    service: UserProjectServiceName,
    projectRef: string,
    unit: unknown,
): unit is string {
    if (typeof unit !== "string") return false;
    if (service === "postrust") {
        return unit === `supacloud-postrust@${projectRef}`
            || unit === `supacloud-postrust@${projectRef}.service`;
    }
    if (service === "dataplane") {
        return unit === `supacloud-dataplane@${projectRef}`
            || unit === `supacloud-dataplane@${projectRef}.service`;
    }
    const match = /^supacloud-gotrue@([A-Za-z0-9_-]{1,20})(?:\.service)?$/.exec(unit);
    return Boolean(match && SAFE_AUTHORITY_PROJECT_REF.test(match[1]!));
}

function parseServiceRuntimeProjection(
    candidate: unknown,
    service: AdminProjectServiceName,
    projectRef: string,
): SafeServiceRuntimeProjection | null {
    if (service !== "postrust" && service !== "gotrue" && service !== "dataplane") return null;
    if (!isRecordPayload(candidate) || candidate.component !== service) return null;
    const desired = candidate.desired;
    const actual = candidate.actual;
    const health = candidate.health;
    const port = candidate.port;
    if (
        typeof desired !== "string"
        || !SERVICE_RUNTIME_DESIRED_STATES.some((state) => state === desired)
        || typeof actual !== "string"
        || !SERVICE_RUNTIME_ACTUAL_STATES.some((state) => state === actual)
        || typeof health !== "string"
        || !SERVICE_RUNTIME_HEALTH_STATES.some((state) => state === health)
        || !(port === null || (typeof port === "number" && Number.isSafeInteger(port) && port >= 1 && port <= 65_535))
        || !hasValidServiceUnit(service, projectRef, candidate.unit)
    ) {
        return null;
    }
    const projection: SafeServiceRuntimeProjection = {
        component: service,
        desired: desired as SafeServiceRuntimeProjection["desired"],
        actual: actual as SafeServiceRuntimeProjection["actual"],
        health: health as SafeServiceRuntimeProjection["health"],
        port,
        unit: candidate.unit,
    };
    if (service === "gotrue") {
        if (candidate.runtime_mode !== undefined) {
            if (
                typeof candidate.runtime_mode !== "string"
                || !GOTRUE_RUNTIME_MODES.some((mode) => mode === candidate.runtime_mode)
            ) {
                return null;
            }
            projection.runtime_mode = candidate.runtime_mode as SafeServiceRuntimeProjection["runtime_mode"];
        }
        if (candidate.managed_by_ref !== undefined) {
            if (
                candidate.managed_by_ref !== null
                && (typeof candidate.managed_by_ref !== "string"
                    || !SAFE_AUTHORITY_PROJECT_REF.test(candidate.managed_by_ref))
            ) {
                return null;
            }
            projection.managed_by_ref = candidate.managed_by_ref;
        }
    }
    if (service === "dataplane" && candidate.active_data_plane !== undefined) {
        if (
            typeof candidate.active_data_plane !== "string"
            || !ACTIVE_DATA_PLANES.some((plane) => plane === candidate.active_data_plane)
        ) {
            return null;
        }
        projection.active_data_plane = candidate.active_data_plane as SafeServiceRuntimeProjection["active_data_plane"];
    }
    return projection;
}

function projectServiceReceiptError(
    receipt: unknown,
    requestedService: AdminProjectServiceName,
    requestedAction: ProjectServiceControlAction,
): string | null {
    if (!isRecordPayload(receipt)) return "Project service control response is invalid";
    if (receipt.service !== requestedService || receipt.action !== requestedAction) {
        return "Project service control response does not match the request";
    }
    if (receipt.success === false) return "Project service control failed";
    if (
        receipt.success !== true
        || typeof receipt.message !== "string"
        || receipt.message.length > MAX_SERVICE_CONTROL_MESSAGE_LENGTH
    ) {
        return "Project service control response is invalid";
    }
    return null;
}

function projectServiceControlResponse(
    projectRef: string,
    requestedService: AdminProjectServiceName,
    requestedAction: ProjectServiceControlAction,
    response: HttpResult<unknown>,
): ProjectToolResponse {
    if (!response.ok) return failedProjectServiceHttpResponse(response);
    const receiptError = projectServiceReceiptError(response.data, requestedService, requestedAction);
    if (receiptError) return failedProjectServiceResponse(receiptError);
    let runtimeProjection: SafeServiceRuntimeProjection | undefined;
    if (
        requestedAction === "status"
        && isRecordPayload(response.data)
        && response.data.runtime !== undefined
    ) {
        const parsedRuntime = parseServiceRuntimeProjection(
            response.data.runtime,
            requestedService,
            projectRef,
        );
        if (!parsedRuntime) {
            return failedProjectServiceResponse("Project service control response is invalid");
        }
        runtimeProjection = parsedRuntime;
    }
    return projectToolResponse(JSON.stringify({
        project_ref: projectRef,
        service: requestedService,
        action: requestedAction,
        success: true,
        ...(runtimeProjection ? { runtime: runtimeProjection } : {}),
    }, null, 2));
}

function projectReadResponse(readResult: ProjectReadResult) {
    return {
        content: [{ type: "text" as const, text: readResult.text }],
        ...(readResult.isError ? { isError: true } : {}),
    };
}

const formatTasks = (data: unknown): string => {
    if (!Array.isArray(data)) return JSON.stringify(data, null, 2);
    if (data.length === 0) return "No tasks found.";
    const emoji: Record<string, string> = {
        pending: "⏳", leased: "🔓", running: "🔄", retry_scheduled: "🔁",
        succeeded: "✅", failed: "❌", dead_lettered: "💀", cancelled: "🚫",
        queued: "📥", processing: "🔄", completed: "✅",
    };
    let out = `📋 Tasks (${data.length}):\n\n`;
    const tasks: readonly unknown[] = data;
    for (const task of tasks) {
        if (task === null || typeof task !== "object" || Array.isArray(task)) throw new Error("Invalid task response");
        const fields: Record<string, unknown> = Object.fromEntries(Object.entries(task));
        const st = typeof fields["status"] === "string" ? fields["status"] : "?";
        out += `  ${emoji[st] || "❓"} ${String(fields["task_type"] || fields["type"] || "")} — ${st}\n     ID: ${String(fields["id"] ?? "?")}\n`;
        const retries = fields["retries"] || fields["retry_count"];
        if (typeof retries === "number" && retries > 0) out += `     Retries: ${retries}\n`;
        if (fields["error"] || fields["error_message"]) out += `     Error: ${String(fields["error"] || fields["error_message"])}\n`;
        if (fields["created_at"]) out += `     Created: ${String(fields["created_at"])}\n`;
        out += "\n";
    }
    return out;
};

const formatTaskDetail = (data: unknown): string => {
    if (!data || typeof data !== "object") return JSON.stringify(data, null, 2);
    const t = data as Record<string, unknown>;
    const emoji: Record<string, string> = {
        pending: "⏳", leased: "🔓", running: "🔄", retry_scheduled: "🔁",
        succeeded: "✅", failed: "❌", dead_lettered: "💀", cancelled: "🚫",
    };
    const st = String(t.status || "?");
    const lines = [
        `${emoji[st] || "❓"} Task Detail:`,
        `  ID:           ${t.id}`,
        `  Type:         ${t.task_type || t.type || "?"}`,
        `  Status:       ${st}`,
        `  Attempt:      ${t.attempt ?? "?"}/${t.max_attempts ?? "?"}`,
        `  Function:     ${t.function_slug || "-"}`,
        `  Created:      ${t.created_at || "?"}`,
        `  Updated:      ${t.updated_at || "-"}`,
    ];
    if (t.error || t.error_message) lines.push(`  Error:        ${t.error || t.error_message}`);
    if (t.correlation_id) lines.push(`  Correlation:  ${t.correlation_id}`);
    if (t.business_task_id) lines.push(`  Business ID:  ${t.business_task_id}`);
    if (t.trace_id) lines.push(`  Trace:        ${t.trace_id}`);
    if (t.result) lines.push(`  Result:       ${JSON.stringify(t.result).slice(0, 200)}`);
    const attempts = t.attempts as unknown[];
    if (Array.isArray(attempts) && attempts.length > 0) {
        lines.push("", `  Attempts (${attempts.length}):`);
        for (const a of attempts) {
            const aa = a as Record<string, unknown>;
            lines.push(`    #${aa.attempt_no ?? "?"} ${aa.status || ""} ${aa.error ? `— ${aa.error}` : ""}`);
        }
    }
    const logs = t.latest_logs as unknown[];
    if (Array.isArray(logs) && logs.length > 0) {
        lines.push("", `  Latest Logs (${logs.length}):`);
        for (const l of logs.slice(-10)) {
            const ll = l as Record<string, unknown>;
            lines.push(`    [${ll.stream || "?"}] ${String(ll.message || "").slice(0, 200)}`);
        }
    }
    return lines.join("\n");
};

const formatTaskStats = (data: unknown): string => {
    if (!data || typeof data !== "object") return JSON.stringify(data, null, 2);
    const s = data as Record<string, unknown>;
    return [
        "📊 Task Stats:",
        `  Pending:         ${s.pending ?? "?"}`,
        `  Leased:          ${s.leased ?? "?"}`,
        `  Running:         ${s.running ?? "?"}`,
        `  Retry Scheduled: ${s.retry_scheduled ?? "?"}`,
        `  Succeeded:       ${s.succeeded ?? "?"}`,
        `  Failed:          ${s.failed ?? "?"}`,
        `  Dead Lettered:   ${s.dead_lettered ?? "?"}`,
        `  Cancelled:       ${s.cancelled ?? "?"}`,
    ].join("\n");
};

const ok = (res: HttpResult<unknown>) => res.ok ? JSON.stringify(res.data, null, 2) : `❌ Failed (${res.status}): ${JSON.stringify(res.data)}`;
const simple = (res: HttpResult<unknown>, msg: string) => res.ok ? `✅ ${msg}` : `❌ Failed (${res.status})`;

const MAX_SEEN_LOG_KEYS = 5000;

export const logsToolSchema = {
    ref: optional(Type.String(), "Optional project ref override (defaults to linked project)"),
    type: optional(stringEnum(["all", "auth", "database", "api"]), "Service filter (default: all)"),
    limit: optional(Type.Integer({ minimum: 1, maximum: 1000 }), "Max entries (default: 200, or 50 with --follow)"),
    follow: optional(Type.Boolean(), "Stream new log entries continuously (Ctrl+C to stop); alias -f"),
    interval: optional(Type.Integer({ minimum: 500, maximum: 60_000 }), "Polling interval in ms for --follow (default: 2000)"),
} satisfies ToolSchema;

export interface LogsShortcutOptions {
    projectRef?: string;
    writeLine?: (line: string) => void;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    maxPolls?: number;
    signal?: AbortSignal;
}

export function extractLogEntries(data: unknown): unknown[] {
    if (Array.isArray(data)) return data;
    if (data && typeof data === "object") {
        const record = data as Record<string, unknown>;
        for (const key of ["logs", "entries", "items", "data"]) {
            if (Array.isArray(record[key])) return record[key] as unknown[];
        }
        return [data];
    }
    return data === null || data === undefined ? [] : [data];
}

export function logEntryKey(entry: unknown): string {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const record = entry as Record<string, unknown>;
        if (typeof record.id === "string" || typeof record.id === "number") {
            return `id:${String(record.id)}`;
        }
        const ts = typeof record.timestamp === "string"
            ? record.timestamp
            : (typeof record.created_at === "string" ? record.created_at : "");
        const svc = typeof record.service === "string"
            ? record.service
            : (typeof record.level === "string" ? record.level : "");
        const msg = typeof record.message === "string"
            ? record.message
            : (typeof record.msg === "string" ? record.msg : "");
        if (ts || msg) {
            return `row:${ts}|${svc}|${msg}`;
        }
    }
    try {
        return `raw:${JSON.stringify(entry)}`;
    } catch {
        return `raw:${String(entry)}`;
    }
}

export function formatLogEntryLine(entry: unknown): string {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return String(entry);
    }
    const record = entry as Record<string, unknown>;
    const ts = typeof record.timestamp === "string"
        ? record.timestamp
        : (typeof record.created_at === "string" ? record.created_at : "");
    const svc = typeof record.service === "string"
        ? record.service
        : (typeof record.source === "string" ? record.source : "");
    const level = typeof record.level === "string" ? record.level : "";
    const msg = typeof record.message === "string"
        ? record.message
        : (typeof record.msg === "string" ? record.msg : "");
    if (!ts && !msg) {
        return JSON.stringify(entry);
    }
    const prefix = [ts ? `[${ts}]` : "", svc, level].filter(Boolean).join(" ");
    return prefix && msg ? `${prefix} ${msg}` : (msg || prefix);
}

function defaultLogSleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolvePromise) => {
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolvePromise();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            resolvePromise();
        };
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

function buildProjectLogsPath(ref: string, logType?: string, limit = 200): string {
    const cappedLimit = Number.isInteger(limit) && limit >= 1 && limit <= 1000 ? limit : 200;
    const params = new URLSearchParams({ limit: String(cappedLimit) });
    if (logType && logType !== "all") {
        params.set("service", logType);
    }
    return `/v1/projects/${ref}/logs?${params.toString()}`;
}

export function registerLogsShortcutTool(
    server: ToolServer,
    http: HttpTransport,
    options: LogsShortcutOptions = {},
): void {
    const { projectRef } = options;
    registerTool(
        server,
        "logs",
        "Fetch recent logs for the linked project (shortcut for `project logs`; supports --follow / -f).",
        logsToolSchema,
        async ({ ref, type, limit, follow, interval }) => {
            const resolvedRef = resolveRef(ref, projectRef);
            const logType = type || "all";
            if (follow !== true) {
                const path = buildProjectLogsPath(resolvedRef, logType, limit);
                return { content: [{ type: "text" as const, text: ok(await http.get(path)) }] };
            }

            const pollPath = buildProjectLogsPath(resolvedRef, logType, limit ?? 50);
            const intervalMs = typeof interval === "number" ? interval : 2000;
            const writeLine = options.writeLine ?? ((line: string) => { process.stdout.write(`${line}\n`); });
            const sleepFn = options.sleep ?? defaultLogSleep;
            const controller = new AbortController();
            const onSignal = () => controller.abort();
            const onExternalAbort = () => controller.abort();
            process.on("SIGINT", onSignal);
            process.on("SIGTERM", onSignal);
            if (options.signal) {
                if (options.signal.aborted) controller.abort();
                else options.signal.addEventListener("abort", onExternalAbort, { once: true });
            }

            const seen = new Set<string>();
            let pollCount = 0;
            try {
                while (!controller.signal.aborted) {
                    pollCount += 1;
                    const res = await http.get(pollPath);
                    if (!res.ok) {
                        return { isError: true, content: [{ type: "text" as const, text: ok(res) }] };
                    }
                    const entries = extractLogEntries(res.data);
                    for (const entry of entries) {
                        const key = logEntryKey(entry);
                        if (seen.has(key)) continue;
                        if (seen.size >= MAX_SEEN_LOG_KEYS) {
                            const oldest = seen.values().next().value;
                            if (oldest !== undefined) seen.delete(oldest);
                        }
                        seen.add(key);
                        writeLine(formatLogEntryLine(entry));
                    }
                    if (options.maxPolls !== undefined && pollCount >= options.maxPolls) {
                        break;
                    }
                    if (controller.signal.aborted) break;
                    await sleepFn(intervalMs, controller.signal);
                }
            } finally {
                process.off("SIGINT", onSignal);
                process.off("SIGTERM", onSignal);
                options.signal?.removeEventListener("abort", onExternalAbort);
            }
            return { content: [] };
        },
    );
}

function resolveRef(refFromArgs: string | undefined, defaultRef?: string): string {
    const ref = refFromArgs || defaultRef;
    if (!ref) throw new Error("'ref' is required for this action. Run `supacloud link` or pass --ref <project-ref>.");
    return ref;
}

function projectEndpointProjectionPath(ref: string): string {
    return `/v1/projects/${encodeURIComponent(ref)}/endpoint/projection`;
}

// --- User-facing project tool ---

export function registerUserProjectCliTools(
    server: ToolServer,
    http: HttpTransport,
    options: { projectRef?: string } = {},
): void {
    const { projectRef } = options;

    registerTool(server,
        "project",
        `Project-scoped inspection and developer operations.
Actions: list (Admin guidance), get, endpoints, pause, restore, health, logs, api_keys, settings, services, runtime_snapshot, service_control, tasks, task_detail, task_cancel, task_retry, task_stats, dlq, background_settings, update_background_settings`,
        {
            action: withDescription(stringEnum([
                "list", "get", "endpoints", "pause", "restore", "health", "logs", "api_keys", "settings",
                "services", "runtime_snapshot", "service_control",
                "tasks", "task_detail", "task_cancel", "task_retry", "task_stats", "dlq",
                "background_settings", "update_background_settings",
            ]), "Action to perform"),
            ref: optional(Type.String(), projectRef ? "Optional override when not auto-linked" : "Project ref"),
            log_type: optional(stringEnum(["all", "auth", "database", "api"]), "[logs] Filter by service"),
            service: optional(
                stringEnum(USER_PROJECT_SERVICE_NAMES),
                "[service_control] Project-owned service name (postrust, gotrue, dataplane)",
            ),
            service_action: optional(
                stringEnum(PROJECT_SERVICE_CONTROL_ACTIONS),
                "[service_control] Action to run on the selected project service",
            ),
            task_id: optional(Type.String(), "[task_detail/task_cancel/task_retry] Task ID"),
            limit: optional(Type.Number(), "[tasks/dlq] Max items to return"),
            concurrency: optional(Type.Number(), "[update_background_settings] Max concurrent background tasks"),
            max_attempts: optional(Type.Number(), "[update_background_settings] Max attempts for background tasks"),
        },
        async ({ action, ref, log_type, service, service_action, task_id, limit, concurrency, max_attempts }) => {
            if (action === "list") {
                return {
                    isError: true,
                    content: [{
                        type: "text" as const,
                        text: [
                            "⚠️ Project enumeration is a platform administration operation.",
                            "Use `supacloud-admin project list` with an admin Management API context.",
                        ].join("\n"),
                    }],
                };
            }

            const resolvedRef = resolveRef(ref, projectRef);
            let text: string;

            switch (action) {
                case "get":
                    return projectReadResponse(projectGetRead(
                        await http.get(`/v1/projects/${resolvedRef}`, {
                            maxResponseBytes: PROJECT_READ_RESPONSE_MAX_BYTES,
                        }),
                        resolvedRef,
                    ));
                case "endpoints":
                    return projectReadResponse(projectEndpointRead(
                        await http.get(projectEndpointProjectionPath(resolvedRef), {
                            maxResponseBytes: PROJECT_ENDPOINT_RESPONSE_MAX_BYTES,
                        }),
                        resolvedRef,
                    ));
                case "pause":
                    text = simple(await http.post(`/v1/projects/${resolvedRef}/pause`), `Project ${resolvedRef} paused`);
                    break;
                case "restore":
                    text = simple(await http.post(`/v1/projects/${resolvedRef}/restore`), `Project ${resolvedRef} restored`);
                    break;
                case "health":
                    text = ok(await http.get(`/v1/projects/${resolvedRef}/health`));
                    break;
                case "logs": {
                    const type = log_type || "all";
                    text = ok(await http.get(buildProjectLogsPath(resolvedRef, type)));
                    break;
                }
                case "api_keys":
                    text = ok(await http.get(`/v1/projects/${resolvedRef}/api-keys`));
                    break;
                case "settings":
                    text = ok(await http.get(`/v1/projects/${resolvedRef}/settings`));
                    break;
                case "services":
                    return projectServicesResponse(
                        resolvedRef,
                        await http.get(`/v1/projects/${encodeURIComponent(resolvedRef)}/services`),
                    );
                case "runtime_snapshot":
                    return projectRuntimeSnapshotResponse(
                        resolvedRef,
                        await http.get(
                            `/v1/projects/${encodeURIComponent(resolvedRef)}/runtime-snapshot`,
                            { maxJsonBytes: MAX_RUNTIME_SNAPSHOT_BYTES },
                        ),
                    );
                case "service_control": {
                    if (!service) throw new Error("'service' is required for service_control");
                    if (!service_action) throw new Error("'service_action' is required for service_control");
                    if (!supportsProjectServiceAction(service, service_action)) {
                        throw new Error(`'${service_action}' is not supported for service '${service}'`);
                    }
                    const encodedRef = encodeURIComponent(resolvedRef);
                    const encodedService = encodeURIComponent(service);
                    const encodedAction = encodeURIComponent(service_action);
                    return projectServiceControlResponse(
                        resolvedRef,
                        service,
                        service_action,
                        await http.post(
                            `/v1/projects/${encodedRef}/services/${encodedService}/${encodedAction}`,
                        ),
                    );
                }
                case "tasks": {
                    const params: Record<string, string> = {};
                    if (limit) params.limit = String(limit);
                    const qs = Object.keys(params).length ? `?${new URLSearchParams(params)}` : "";
                    const res = await http.get(`/v1/projects/${resolvedRef}/tasks${qs}`);
                    text = res.ok ? formatTasks(res.data) : `❌ Failed (${res.status})`;
                    break;
                }
                case "task_detail": {
                    if (!task_id) throw new Error("'task_id' is required for task_detail");
                    const res = await http.get(`/v1/projects/${resolvedRef}/tasks/${task_id}`);
                    text = res.ok ? formatTaskDetail(res.data) : `❌ Failed (${res.status})`;
                    break;
                }
                case "task_cancel": {
                    if (!task_id) throw new Error("'task_id' is required for task_cancel");
                    const res = await http.post(`/v1/projects/${resolvedRef}/tasks/${task_id}/cancel`);
                    text = res.ok ? `✅ Task ${task_id} cancelled` : `❌ Failed (${res.status})`;
                    break;
                }
                case "task_retry": {
                    if (!task_id) throw new Error("'task_id' is required for task_retry");
                    const res = await http.post(`/v1/projects/${resolvedRef}/tasks/${task_id}/retry`);
                    text = res.ok
                        ? `✅ Task ${task_id} queued for retry\n${JSON.stringify(res.data, null, 2)}`
                        : `❌ Failed (${res.status})`;
                    break;
                }
                case "task_stats": {
                    const res = await http.get(`/v1/projects/${resolvedRef}/tasks/stats`);
                    text = res.ok ? formatTaskStats(res.data) : `❌ Failed (${res.status})`;
                    break;
                }
                case "dlq": {
                    const params: Record<string, string> = {};
                    if (limit) params.limit = String(limit);
                    const qs = Object.keys(params).length ? `?${new URLSearchParams(params)}` : "";
                    const res = await http.get(`/v1/projects/${resolvedRef}/tasks/dlq${qs}`);
                    text = res.ok ? formatTasks(res.data) : `❌ Failed (${res.status})`;
                    break;
                }
                case "background_settings": {
                    const res = await http.get(`/v1/projects/${resolvedRef}/tasks/settings/background`);
                    text = res.ok ? JSON.stringify(res.data, null, 2) : `❌ Failed (${res.status})`;
                    break;
                }
                case "update_background_settings": {
                    const body: Record<string, unknown> = {};
                    if (concurrency) body.concurrency = concurrency;
                    if (max_attempts) body.max_attempts = max_attempts;
                    if (Object.keys(body).length === 0) throw new Error("At least one setting (concurrency or max_attempts) is required");
                    const res = await http.patch(`/v1/projects/${resolvedRef}/tasks/settings/background`, body);
                    text = res.ok
                        ? `✅ Background settings updated\n${JSON.stringify(res.data, null, 2)}`
                        : `❌ Failed (${res.status})`;
                    break;
                }
                default:
                    text = `❌ Unknown action: ${action}`;
            }

            return { content: [{ type: "text" as const, text }] };
        },
    );
}

// --- Admin project tool ---

export function registerAdminProjectCliTools(server: ToolServer, http: HttpTransport): void {
    registerTool(server,
        "project",
        `Platform-level project lifecycle management.
Actions: list, list_endpoints, create, get, endpoints, delete, pause, restore, restart, settings, update_settings, api_keys, health, logs, services, runtime_snapshot, service_control, tasks, task_detail, task_cancel, task_retry, task_stats, dlq, background_settings, update_background_settings`,
        {
            action: withDescription(stringEnum([
                "list", "list_endpoints", "create", "get", "endpoints", "delete", "pause", "restore",
                "restart", "settings", "update_settings", "api_keys",
                "health", "logs", "services", "runtime_snapshot", "service_control",
                "tasks", "task_detail", "task_cancel", "task_retry", "task_stats", "dlq",
                "background_settings", "update_background_settings",
            ]), "Action to perform"),
            ref: optional(Type.String(), "Project ref (required for most actions except 'list', 'list_endpoints', and 'create')"),
            name: optional(Type.String(), "[create] Project name"),
            region: optional(Type.String(), "[create] Region (default: local)"),
            organization_id: optional(Type.String(), "[create] Organization ID"),
            domain: optional(Type.String(), "[create] Base custom domain"),
            api_domain: optional(Type.String(), "[create] Explicit API domain"),
            auth_domain: optional(Type.String(), "[create] Explicit Auth/OIDC domain"),
            studio_domain: optional(Type.String(), "[create] Explicit Studio domain"),
            settings: optional(Type.Record(Type.String(), Type.Unknown()), "[update_settings] Config fields to update"),
            log_type: optional(stringEnum(["all", "auth", "database", "api"]), "[logs] Filter by service"),
            service: optional(stringEnum(ADMIN_PROJECT_SERVICE_NAMES), "[service_control] Canonical service name"),
            service_action: optional(
                stringEnum(PROJECT_SERVICE_CONTROL_ACTIONS),
                "[service_control] Supported action for the selected service",
            ),
            task_id: optional(Type.String(), "[task_detail/task_cancel/task_retry] Task ID"),
            limit: optional(Type.Number(), "[tasks/dlq] Max items to return"),
            concurrency: optional(Type.Number(), "[update_background_settings] Max concurrent background tasks"),
            max_attempts: optional(Type.Number(), "[update_background_settings] Max attempts for background tasks"),
        },
        async ({
            action,
            ref,
            name,
            region,
            organization_id,
            domain,
            api_domain,
            auth_domain,
            studio_domain,
            settings,
            log_type,
            service,
            service_action,
            task_id,
            limit,
            concurrency,
            max_attempts,
        }) => {
            let text: string;

            switch (action) {
                case "list":
                    return projectReadResponse(projectListRead(await http.get("/v1/projects", {
                        maxResponseBytes: PROJECT_READ_RESPONSE_MAX_BYTES,
                    })));
                case "list_endpoints":
                    return projectReadResponse(projectEndpointListRead(await http.get("/v1/projects/endpoints", {
                        maxResponseBytes: PROJECT_ENDPOINT_LIST_RESPONSE_MAX_BYTES,
                    })));
                case "create": {
                    if (!name) throw new Error("'name' is required for create");
                    const createRequest: Record<string, string | undefined> = {
                        name,
                        region: region || "local",
                        organization_id,
                    };
                    if (domain) createRequest.domain = domain;
                    if (api_domain) createRequest.api_domain = api_domain;
                    if (auth_domain) createRequest.auth_domain = auth_domain;
                    if (studio_domain) createRequest.studio_domain = studio_domain;
                    text = ok(await http.post("/v1/projects", createRequest));
                    break;
                }
                case "get": {
                    const resolvedRef = resolveRef(ref);
                    return projectReadResponse(projectGetRead(
                        await http.get(`/v1/projects/${resolvedRef}`, {
                            maxResponseBytes: PROJECT_READ_RESPONSE_MAX_BYTES,
                        }),
                        resolvedRef,
                    ));
                }
                case "endpoints": {
                    const resolvedRef = resolveRef(ref);
                    return projectReadResponse(projectEndpointRead(
                        await http.get(projectEndpointProjectionPath(resolvedRef), {
                            maxResponseBytes: PROJECT_ENDPOINT_RESPONSE_MAX_BYTES,
                        }),
                        resolvedRef,
                    ));
                }
                case "delete": {
                    const resolvedRef = resolveRef(ref);
                    text = simple(await http.delete(`/v1/projects/${resolvedRef}`), `Project ${resolvedRef} deleted`);
                    break;
                }
                case "pause": {
                    const resolvedRef = resolveRef(ref);
                    text = simple(await http.post(`/v1/projects/${resolvedRef}/pause`), `Project ${resolvedRef} paused`);
                    break;
                }
                case "restore": {
                    const resolvedRef = resolveRef(ref);
                    text = simple(await http.post(`/v1/projects/${resolvedRef}/restore`), `Project ${resolvedRef} restored`);
                    break;
                }
                case "restart": {
                    const resolvedRef = resolveRef(ref);
                    text = simple(await http.post(`/v1/projects/${resolvedRef}/restart`), "Restart completed");
                    break;
                }
                case "settings":
                    text = ok(await http.get(`/v1/projects/${resolveRef(ref)}/settings`));
                    break;
                case "update_settings": {
                    const resolvedRef = resolveRef(ref);
                    if (!settings) throw new Error("'settings' is required for update_settings");
                    text = ok(await http.put(`/v1/projects/${resolvedRef}/settings`, settings));
                    break;
                }
                case "api_keys":
                    text = ok(await http.get(`/v1/projects/${resolveRef(ref)}/api-keys`));
                    break;
                case "health":
                    text = ok(await http.get(`/v1/projects/${resolveRef(ref)}/health`));
                    break;
                case "logs": {
                    const resolvedRef = resolveRef(ref);
                    const type = log_type || "all";
                    text = ok(await http.get(buildProjectLogsPath(resolvedRef, type)));
                    break;
                }
                case "services": {
                    const resolvedRef = resolveRef(ref);
                    return projectServicesResponse(
                        resolvedRef,
                        await http.get(`/v1/projects/${encodeURIComponent(resolvedRef)}/services`),
                    );
                }
                case "runtime_snapshot": {
                    const resolvedRef = resolveRef(ref);
                    return projectRuntimeSnapshotResponse(
                        resolvedRef,
                        await http.get(
                            `/v1/projects/${encodeURIComponent(resolvedRef)}/runtime-snapshot`,
                            { maxJsonBytes: MAX_RUNTIME_SNAPSHOT_BYTES },
                        ),
                    );
                }
                case "service_control": {
                    const resolvedRef = resolveRef(ref);
                    if (!service) throw new Error("'service' is required for service_control");
                    if (!service_action) throw new Error("'service_action' is required for service_control");
                    if (!supportsProjectServiceAction(service, service_action)) {
                        throw new Error(`'${service_action}' is not supported for service '${service}'`);
                    }
                    const encodedRef = encodeURIComponent(resolvedRef);
                    const encodedService = encodeURIComponent(service);
                    const encodedAction = encodeURIComponent(service_action);
                    return projectServiceControlResponse(
                        resolvedRef,
                        service,
                        service_action,
                        await http.post(
                            `/v1/projects/${encodedRef}/services/${encodedService}/${encodedAction}`,
                        ),
                    );
                }
                case "tasks": {
                    const resolvedRef = resolveRef(ref);
                    const params: Record<string, string> = {};
                    if (limit) params.limit = String(limit);
                    const qs = Object.keys(params).length ? `?${new URLSearchParams(params)}` : "";
                    const res = await http.get(`/v1/projects/${resolvedRef}/tasks${qs}`);
                    text = res.ok ? formatTasks(res.data) : `❌ Failed (${res.status})`;
                    break;
                }
                case "task_detail": {
                    const resolvedRef = resolveRef(ref);
                    if (!task_id) throw new Error("'task_id' is required for task_detail");
                    const res = await http.get(`/v1/projects/${resolvedRef}/tasks/${task_id}`);
                    text = res.ok ? formatTaskDetail(res.data) : `❌ Failed (${res.status})`;
                    break;
                }
                case "task_cancel": {
                    const resolvedRef = resolveRef(ref);
                    if (!task_id) throw new Error("'task_id' is required for task_cancel");
                    const res = await http.post(`/v1/projects/${resolvedRef}/tasks/${task_id}/cancel`);
                    text = res.ok ? `✅ Task ${task_id} cancelled` : `❌ Failed (${res.status})`;
                    break;
                }
                case "task_retry": {
                    const resolvedRef = resolveRef(ref);
                    if (!task_id) throw new Error("'task_id' is required for task_retry");
                    const res = await http.post(`/v1/projects/${resolvedRef}/tasks/${task_id}/retry`);
                    text = res.ok
                        ? `✅ Task ${task_id} queued for retry\n${JSON.stringify(res.data, null, 2)}`
                        : `❌ Failed (${res.status})`;
                    break;
                }
                case "task_stats": {
                    const resolvedRef = resolveRef(ref);
                    const res = await http.get(`/v1/projects/${resolvedRef}/tasks/stats`);
                    text = res.ok ? formatTaskStats(res.data) : `❌ Failed (${res.status})`;
                    break;
                }
                case "dlq": {
                    const resolvedRef = resolveRef(ref);
                    const params: Record<string, string> = {};
                    if (limit) params.limit = String(limit);
                    const qs = Object.keys(params).length ? `?${new URLSearchParams(params)}` : "";
                    const res = await http.get(`/v1/projects/${resolvedRef}/tasks/dlq${qs}`);
                    text = res.ok ? formatTasks(res.data) : `❌ Failed (${res.status})`;
                    break;
                }
                case "background_settings": {
                    const resolvedRef = resolveRef(ref);
                    const res = await http.get(`/v1/projects/${resolvedRef}/tasks/settings/background`);
                    text = res.ok ? JSON.stringify(res.data, null, 2) : `❌ Failed (${res.status})`;
                    break;
                }
                case "update_background_settings": {
                    const resolvedRef = resolveRef(ref);
                    const body: Record<string, unknown> = {};
                    if (concurrency) body.concurrency = concurrency;
                    if (max_attempts) body.max_attempts = max_attempts;
                    if (Object.keys(body).length === 0) throw new Error("At least one setting (concurrency or max_attempts) is required");
                    const res = await http.patch(`/v1/projects/${resolvedRef}/tasks/settings/background`, body);
                    text = res.ok
                        ? `✅ Background settings updated\n${JSON.stringify(res.data, null, 2)}`
                        : `❌ Failed (${res.status})`;
                    break;
                }
                default:
                    text = `❌ Unknown action: ${action}`;
            }

            return { content: [{ type: "text" as const, text }] };
        },
    );
}
