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
Actions: list (Admin guidance), get, endpoints, pause, restore, health, logs, api_keys, settings, tasks, task_detail, task_cancel, task_retry, task_stats, dlq, background_settings, update_background_settings`,
        {
            action: withDescription(stringEnum([
                "list", "get", "endpoints", "pause", "restore", "health", "logs", "api_keys", "settings",
                "tasks", "task_detail", "task_cancel", "task_retry", "task_stats", "dlq",
                "background_settings", "update_background_settings",
            ]), "Action to perform"),
            ref: optional(Type.String(), projectRef ? "Optional override when not auto-linked" : "Project ref"),
            log_type: optional(stringEnum(["all", "auth", "database", "api"]), "[logs] Filter by service"),
            task_id: optional(Type.String(), "[task_detail/task_cancel/task_retry] Task ID"),
            limit: optional(Type.Number(), "[tasks/dlq] Max items to return"),
            concurrency: optional(Type.Number(), "[update_background_settings] Max concurrent background tasks"),
            max_attempts: optional(Type.Number(), "[update_background_settings] Max attempts for background tasks"),
        },
        async ({ action, ref, log_type, task_id, limit, concurrency, max_attempts }) => {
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
Actions: list, list_endpoints, create, get, endpoints, delete, pause, restore, restart, settings, update_settings, api_keys, health, logs, tasks, task_detail, task_cancel, task_retry, task_stats, dlq, background_settings, update_background_settings`,
        {
            action: withDescription(stringEnum([
                "list", "list_endpoints", "create", "get", "endpoints", "delete", "pause", "restore",
                "restart", "settings", "update_settings", "api_keys",
                "health", "logs",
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
