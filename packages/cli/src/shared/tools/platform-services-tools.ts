/**
 * Platform Services — Compound CLI/MCP tool for SupaCloud cross-capability
 * governance, circuits, failed job replay, Dev Inbox, push devices, flags,
 * audit sinks, AI Gateway, browser pool, cache purges, and compliance lifecycle.
 */
import { Type } from "typebox";
import { optional, stringEnum, withDescription } from "../schema";
import { registerTool, type ToolServer } from "../tool-server";
import type { HttpResult, HttpTransport } from "../transports/http";

export interface PlatformServicesToolsConfig {
    projectRef?: string;
}

const READ_ACTIONS = [
    "overview",
    "governance_policy",
    "failed_jobs",
    "inbox",
    "push_devices",
    "flags_list",
    "audit_sinks",
    "ai_config",
    "browser_status",
    "cache_purges",
    "metering_plans",
    "sandbox_status",
    "connections_list",
    "crdt_rooms",
    "ai_prompts",
    "mcp_tools",
    "sync_shapes",
    "rtc_config",
    "inbound_emails",
    "moderation_policy",
    "moderation_queue",
] as const;

const WRITE_ACTIONS = [
    "update_governance_policy",
    "circuit_trip",
    "circuit_reset",
    "replay_failed_job",
    "clear_inbox",
    "flag_upsert",
    "flag_rollback",
    "audit_sink_flush",
    "ai_update_config",
    "cache_purge",
    "lifecycle_sweep",
    "sandbox_exec",
    "crdt_snapshot",
    "ai_cache_clear",
    "escalations_process",
    "moderation_check",
    "moderation_resolve",
    "inbound_email_replay",
] as const;

const ALL_ACTIONS = [...READ_ACTIONS, ...WRITE_ACTIONS] as const;

function resolveRef(refFromArgs: string | undefined, defaultRef?: string): string {
    const ref = refFromArgs || defaultRef;
    if (!ref) {
        throw new Error("'ref' is required for this action. Run `supacloud link` or pass --ref <project-ref>.");
    }
    return ref;
}

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== "") {
            search.set(key, String(value));
        }
    }
    const qs = search.toString();
    return qs ? `?${qs}` : "";
}

function formatResult(action: string, res: HttpResult<unknown>): { ok: boolean; text: string } {
    if (!res.ok) {
        return {
            ok: false,
            text: `❌ Action '${action}' failed (${res.status}): ${JSON.stringify(res.data, null, 2)}`,
        };
    }
    return {
        ok: true,
        text: JSON.stringify(res.data, null, 2),
    };
}

export function registerPlatformServicesTools(
    server: ToolServer,
    http: HttpTransport,
    options: PlatformServicesToolsConfig = {},
): void {
    const { projectRef } = options;

    registerTool(
        server,
        "services",
        `SupaCloud cross-capability services & governance console.
Read actions: ${READ_ACTIONS.join(", ")}
Write actions: ${WRITE_ACTIONS.join(", ")}`,
        {
            action: withDescription(stringEnum([...ALL_ACTIONS]), "Service operation to run"),
            ref: optional(Type.String(), "Project ref"),
            limit: optional(Type.Number(), "[failed_jobs/inbox/push_devices/cache_purges] Maximum records to return"),
            // Governance / circuits
            capability: optional(
                stringEnum([
                    "ai",
                    "notifications",
                    "documents",
                    "media",
                    "search",
                    "locks",
                    "flags",
                    "tabular",
                    "content",
                    "links",
                    "compliance",
                    "metering",
                    "browser",
                    "audit",
                    "storage",
                    "sandbox",
                    "connections",
                    "crdt",
                    "mcp",
                    "sync",
                    "rtc",
                    "inbound_email",
                    "moderation",
                ]),
                "[circuit_trip/circuit_reset] Governed capability name",
            ),
            paused: optional(Type.Boolean(), "[update_governance_policy] Global project pause switch"),
            pause_reason: optional(Type.String(), "[update_governance_policy] Reason shown when paused"),
            capabilities: optional(
                Type.Record(Type.String(), Type.Record(Type.String(), Type.Unknown())),
                "[update_governance_policy] Per-capability quota and circuit overrides",
            ),
            policy: optional(
                Type.Record(Type.String(), Type.Unknown()),
                "[update_governance_policy] Complete governance policy patch payload",
            ),
            cooldown_ms: optional(Type.Number(), "[circuit_trip] Open-circuit cooldown duration in milliseconds"),
            reason: optional(Type.String(), "[circuit_trip] Optional reason for manual circuit trip"),
            // Failed jobs replay
            subsystem: optional(
                stringEnum(["media", "tabular", "inbound_webhook", "inbound_email"]),
                "[replay_failed_job] Failed job subsystem",
            ),
            job_id: optional(Type.String(), "[replay_failed_job] Job or delivery ID to replay"),
            // Dev Inbox & Push Devices
            channel: optional(
                stringEnum(["email", "sms", "push"]),
                "[inbox/clear_inbox] Notification channel filter",
            ),
            recipient: optional(Type.String(), "[inbox] Filter Dev Inbox messages by recipient"),
            user_id: optional(Type.String(), "[push_devices] Filter push devices by user ID"),
            include_revoked: optional(Type.Boolean(), "[push_devices] Include revoked devices"),
            // Feature Flags
            flag_key: optional(Type.String(), "[flag_upsert/flag_rollback] Feature flag key"),
            enabled: optional(Type.Boolean(), "[flag_upsert/ai_update_config] Enable or disable target resource"),
            value_type: optional(
                stringEnum(["boolean", "string", "number", "json"]),
                "[flag_upsert] Feature flag value type",
            ),
            default_value: optional(Type.Unknown(), "[flag_upsert] Default value when no rule matches"),
            rules: optional(Type.Array(Type.Record(Type.String(), Type.Unknown())), "[flag_upsert] Targeting rules"),
            environment_overrides: optional(
                Type.Record(Type.String(), Type.Record(Type.String(), Type.Unknown())),
                "[flag_upsert] Per-environment flag overrides",
            ),
            description: optional(Type.String(), "[flag_upsert] Feature flag description"),
            version: optional(Type.Number(), "[flag_rollback] Target flag version number to restore"),
            // Audit sinks
            batch_size: optional(Type.Number(), "[audit_sink_flush] Max audit events per flush batch"),
            // AI Gateway config
            default_provider: optional(Type.String(), "[ai_update_config] Default LLM provider"),
            default_model: optional(Type.String(), "[ai_update_config] Default model identifier"),
            fallback_providers: optional(Type.Array(Type.String()), "[ai_update_config] Fallback provider order"),
            allowed_models: optional(Type.Array(Type.String()), "[ai_update_config] Restrict allowed model IDs"),
            rpm_limit: optional(Type.Number(), "[ai_update_config] Requests per minute limit"),
            daily_token_budget: optional(Type.Number(), "[ai_update_config] Daily token ceiling"),
            monthly_token_budget: optional(Type.Number(), "[ai_update_config] Monthly token ceiling"),
            redact_pii: optional(Type.Boolean(), "[ai_update_config] Redact PII before forwarding prompts"),
            providers: optional(
                Type.Record(Type.String(), Type.Unknown()),
                "[ai_update_config] Provider configuration patches (keys/endpoints)",
            ),
            ai_config: optional(
                Type.Record(Type.String(), Type.Unknown()),
                "[ai_update_config] Full AI Gateway configuration patch payload",
            ),
            // Edge cache purge
            urls: optional(Type.Array(Type.String()), "[cache_purge] Exact URLs to purge"),
            prefixes: optional(Type.Array(Type.String()), "[cache_purge] Path prefixes to purge"),
            tags: optional(Type.Array(Type.String()), "[cache_purge] Surrogate cache tags to purge"),
            purge_all: optional(Type.Boolean(), "[cache_purge] Purge entire project edge cache"),
            webhook_url: optional(Type.String(), "[cache_purge] Optional purge webhook override"),
            // Compliance lifecycle sweep
            dry_run: optional(Type.Boolean(), "[lifecycle_sweep] Preview expired objects without deleting"),
            // Sandbox exec
            language: optional(stringEnum(["python", "javascript", "typescript", "bash"]), "[sandbox_exec] Sandbox runtime language"),
            code: optional(Type.String(), "[sandbox_exec] Source code to run"),
            // CRDT snapshot
            room_id: optional(Type.String(), "[crdt_snapshot] Target CRDT room ID"),
            save_to_storage: optional(Type.Record(Type.String(), Type.String()), "[crdt_snapshot] Optional { bucket, path } archive target"),
            // AI cache clear
            model: optional(Type.String(), "[ai_cache_clear] Optional model filter"),
            // Inbound Email & Content Moderation
            email_id: optional(Type.String(), "[inbound_email_replay] Inbound email message ID"),
            status: optional(Type.String(), "[inbound_emails/moderation_queue] Optional status filter"),
            text: optional(Type.String(), "[moderation_check] Text content to check"),
            review_item_id: optional(Type.String(), "[moderation_resolve] Moderation review queue item ID"),
            resolution: optional(stringEnum(["approve", "reject"]), "[moderation_resolve] Review decision"),
            notes: optional(Type.String(), "[moderation_resolve] Reviewer notes"),
        },
        async (args) => {
            const ref = resolveRef(args.ref, projectRef);
            const base = `/v1/projects/${encodeURIComponent(ref)}`;

            const requireField = (fieldName: keyof typeof args): string => {
                const value = args[fieldName];
                if (typeof value !== "string" || value.trim() === "") {
                    throw new Error(`'${fieldName}' is required for '${args.action}'`);
                }
                return value.trim();
            };

            let res: HttpResult<unknown>;
            switch (args.action) {
                case "overview":
                    res = await http.get(`${base}/platform-governance/overview`);
                    break;
                case "governance_policy":
                    res = await http.get(`${base}/platform-governance/policy`);
                    break;
                case "failed_jobs":
                    res = await http.get(`${base}/platform-governance/failed-jobs${buildQuery({ limit: args.limit })}`);
                    break;
                case "inbox":
                    res = await http.get(
                        `${base}/notifications/inbox${buildQuery({
                            channel: args.channel,
                            recipient: args.recipient,
                            limit: args.limit,
                        })}`,
                    );
                    break;
                case "push_devices":
                    res = await http.get(
                        `${base}/notifications/devices${buildQuery({
                            user_id: args.user_id,
                            include_revoked: args.include_revoked,
                            limit: args.limit,
                        })}`,
                    );
                    break;
                case "flags_list":
                    res = await http.get(`${base}/flags`);
                    break;
                case "audit_sinks":
                    res = await http.get(`${base}/audit-sinks`);
                    break;
                case "ai_config":
                    res = await http.get(`${base}/ai/config`);
                    break;
                case "browser_status":
                    res = await http.get(`${base}/browser/status`);
                    break;
                case "cache_purges":
                    res = await http.get(`${base}/cache/purges${buildQuery({ limit: args.limit })}`);
                    break;
                case "metering_plans":
                    res = await http.get(`${base}/metering/plans`);
                    break;
                case "sandbox_status":
                    res = await http.get(`${base}/sandbox/status`);
                    break;
                case "connections_list":
                    res = await http.get(
                        `${base}/connections${buildQuery({ user_id: args.user_id, limit: args.limit })}`,
                    );
                    break;
                case "crdt_rooms":
                    res = await http.get(`${base}/crdt/rooms${buildQuery({ limit: args.limit })}`);
                    break;
                case "ai_prompts":
                    res = await http.get(`${base}/ai/prompts`);
                    break;
                case "mcp_tools":
                    res = await http.get(`${base}/mcp/tools`);
                    break;
                case "sync_shapes":
                    res = await http.get(`${base}/sync/shapes`);
                    break;
                case "rtc_config":
                    res = await http.get(`${base}/rtc/config`);
                    break;
                case "inbound_emails":
                    res = await http.get(
                        `${base}/inbound-email/messages${buildQuery({ status: args.status, limit: args.limit })}`,
                    );
                    break;
                case "moderation_policy":
                    res = await http.get(`${base}/moderation/policy`);
                    break;
                case "moderation_queue":
                    res = await http.get(
                        `${base}/moderation/review-queue${buildQuery({ status: args.status, limit: args.limit })}`,
                    );
                    break;
                case "update_governance_policy": {
                    const body: Record<string, unknown> = { ...(args.policy ?? {}) };
                    if (args.paused !== undefined) body.paused = args.paused;
                    if (args.pause_reason !== undefined) body.pause_reason = args.pause_reason;
                    if (args.capabilities !== undefined) body.capabilities = args.capabilities;
                    res = await http.put(`${base}/platform-governance/policy`, body);
                    break;
                }
                case "circuit_trip": {
                    const capability = requireField("capability");
                    const body: Record<string, unknown> = {};
                    if (args.cooldown_ms !== undefined) body.cooldown_ms = args.cooldown_ms;
                    if (args.reason !== undefined) body.reason = args.reason;
                    res = await http.post(
                        `${base}/platform-governance/circuits/${encodeURIComponent(capability)}/trip`,
                        body,
                    );
                    break;
                }
                case "circuit_reset": {
                    const capability = requireField("capability");
                    res = await http.post(
                        `${base}/platform-governance/circuits/${encodeURIComponent(capability)}/reset`,
                    );
                    break;
                }
                case "replay_failed_job": {
                    const subsystem = requireField("subsystem");
                    const jobId = requireField("job_id");
                    res = await http.post(`${base}/platform-governance/failed-jobs/replay`, {
                        subsystem,
                        job_id: jobId,
                    });
                    break;
                }
                case "clear_inbox":
                    res = await http.delete(
                        `${base}/notifications/inbox${buildQuery({ channel: args.channel })}`,
                    );
                    break;
                case "flag_upsert": {
                    const key = requireField("flag_key");
                    if (args.default_value === undefined) {
                        throw new Error("'default_value' is required for 'flag_upsert'");
                    }
                    const body: Record<string, unknown> = {
                        default_value: args.default_value,
                        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
                        ...(args.value_type !== undefined ? { value_type: args.value_type } : {}),
                        ...(args.rules !== undefined ? { rules: args.rules } : {}),
                        ...(args.environment_overrides !== undefined
                            ? { environment_overrides: args.environment_overrides }
                            : {}),
                        ...(args.description !== undefined ? { description: args.description } : {}),
                    };
                    res = await http.put(`${base}/flags/${encodeURIComponent(key)}`, body);
                    break;
                }
                case "flag_rollback": {
                    const key = requireField("flag_key");
                    if (args.version === undefined) {
                        throw new Error("'version' is required for 'flag_rollback'");
                    }
                    res = await http.post(`${base}/flags/${encodeURIComponent(key)}/rollback`, {
                        version: args.version,
                    });
                    break;
                }
                case "audit_sink_flush":
                    res = await http.post(
                        `${base}/audit-sinks/flush`,
                        args.batch_size !== undefined ? { batch_size: args.batch_size } : {},
                    );
                    break;
                case "ai_update_config": {
                    const body: Record<string, unknown> = { ...(args.ai_config ?? {}) };
                    if (args.enabled !== undefined) body.enabled = args.enabled;
                    if (args.default_provider !== undefined) body.default_provider = args.default_provider;
                    if (args.default_model !== undefined) body.default_model = args.default_model;
                    if (args.fallback_providers !== undefined) body.fallback_providers = args.fallback_providers;
                    if (args.allowed_models !== undefined) body.allowed_models = args.allowed_models;
                    if (args.rpm_limit !== undefined) body.rpm_limit = args.rpm_limit;
                    if (args.daily_token_budget !== undefined) body.daily_token_budget = args.daily_token_budget;
                    if (args.monthly_token_budget !== undefined) body.monthly_token_budget = args.monthly_token_budget;
                    if (args.redact_pii !== undefined) body.redact_pii = args.redact_pii;
                    if (args.providers !== undefined) body.providers = args.providers;
                    res = await http.put(`${base}/ai/config`, body);
                    break;
                }
                case "cache_purge": {
                    const body: Record<string, unknown> = {};
                    if (args.urls !== undefined) body.urls = args.urls;
                    if (args.prefixes !== undefined) body.prefixes = args.prefixes;
                    if (args.tags !== undefined) body.tags = args.tags;
                    if (args.purge_all !== undefined) body.purge_all = args.purge_all;
                    if (args.webhook_url !== undefined) body.webhook_url = args.webhook_url;
                    res = await http.post(`${base}/cache/purge`, body);
                    break;
                }
                case "lifecycle_sweep":
                    res = await http.post(
                        `${base}/compliance/lifecycle/sweep`,
                        args.dry_run !== undefined ? { dry_run: args.dry_run } : {},
                    );
                    break;
                case "sandbox_exec": {
                    const language = requireField("language");
                    const code = requireField("code");
                    res = await http.post(`${base}/sandbox/exec`, { language, code });
                    break;
                }
                case "crdt_snapshot": {
                    const roomId = requireField("room_id");
                    res = await http.post(
                        `${base}/crdt/rooms/${encodeURIComponent(roomId)}/snapshot`,
                        args.save_to_storage ? { save_to_storage: args.save_to_storage } : {},
                    );
                    break;
                }
                case "ai_cache_clear":
                    res = await http.delete(`${base}/ai/cache${buildQuery({ model: args.model })}`);
                    break;
                case "escalations_process":
                    res = await http.post(
                        `${base}/notifications/escalations/process`,
                        args.limit !== undefined ? { limit: args.limit } : {},
                    );
                    break;
                case "moderation_check": {
                    const text = requireField("text");
                    res = await http.post(`${base}/moderation/check`, { text });
                    break;
                }
                case "moderation_resolve": {
                    const itemId = requireField("review_item_id");
                    const resolution = requireField("resolution");
                    res = await http.post(`${base}/moderation/review-queue/${encodeURIComponent(itemId)}/resolve`, {
                        resolution,
                        ...(args.notes ? { notes: args.notes } : {}),
                    });
                    break;
                }
                case "inbound_email_replay": {
                    const emailId = requireField("email_id");
                    res = await http.post(`${base}/inbound-email/messages/${encodeURIComponent(emailId)}/replay`, {});
                    break;
                }
                default:
                    return {
                        content: [{ type: "text" as const, text: `❌ Unknown action: ${args.action}` }],
                        isError: true,
                    };
            }

            const formatted = formatResult(args.action, res);
            return {
                content: [{ type: "text" as const, text: formatted.text }],
                ...(formatted.ok ? {} : { isError: true }),
            };
        },
    );
}
