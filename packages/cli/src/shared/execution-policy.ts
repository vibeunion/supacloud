import { schemaEnumValues, schemaProperties } from "./schema";
import type { ToolSchema } from "./schema";
import type { ResolvedContext } from "./context";

export type ExecutionMode = "read" | "write" | "local";

interface ModulePolicy {
    read?: readonly string[];
    write?: readonly string[];
    local?: readonly string[];
}

const ACTION_POLICY: Record<string, ModulePolicy> = {
    config: {
        read: ["doctor", "explain"],
    },
    pipeline: {
        local: ["connect"],
    },
    deploy: { local: ["init"], write: ["deploy"] },
    applications: { read: ["list_releases", "get_release", "get_runtime", "get_deployment_evidence", "get_configuration", "get_release_transfer_plan", "get_promotion_plan", "get_promotion_status", "get_rollback_snapshot", "get_history", "get_deploy_plan", "logs", "get_preview_plan", "list_previews", "get_preview"],
        write: ["upload_release", "put_configuration", "deploy_application", "prune_releases", "transfer_release", "promote_application", "reconcile_promotion", "create_preview", "reconcile_preview", "cleanup_preview", "preview_pull_request", "activate_release", "deploy_release", "rollback_release", "reconcile_activation", "retire_activation"] },
    project: {
        read: [
            "get", "endpoints", "health", "logs", "api_keys", "settings",
            "services", "runtime_snapshot",
            "tasks", "task_detail", "task_stats", "dlq", "background_settings",
        ],
        write: ["pause", "restore", "service_control", "task_cancel", "task_retry", "update_background_settings"],
        local: ["list"],
    },
    logs: { read: ["logs"] },
    database: {
        read: ["list_tables", "describe_columns", "export_svadmin_schema", "list_indexes", "list_constraints", "list_extensions", "extension_catalog", "rls_status", "rls_policies", "list_auth_users", "get_auth_user", "connections", "stats", "slow_queries", "list_migrations", "migration_inventory", "migration_diff", "migration_import", "delivery_migration_plan", "project_url", "generate_types", "database_lint", "db_lint", "rpc_catalog", "list_rpcs", "governance_check", "role_check"],
        local: ["lint_migrations", "lint", "rebase_migrations"],
        write: ["query", "execute", "apply_migration", "push_migrations", "baseline_migrations", "repair_migration", "create_table_rls", "enable_extension", "disable_extension"],
    },
    supabase: {
        read: ["config_pull"],
        local: [
            "version", "init", "migration_new", "db_diff", "db_reset", "db_pull",
            "db_schema_declarative_sync", "db_schema_declarative_generate",
            "db_dump", "stack_start", "stack_prepare",
            "stack_status", "stack_stop", "stack_destroy", "migration_list", "gen_types",
        ],
        write: ["push"],
    },
    lite: {
        local: [
            "version", "start", "dev", "handoff", "complete", "migrate", "status", "keys", "gen_types",
            "auth_create_user", "auth_dev_tokens",
            "db_reset", "db_diff", "db_pull",
            "db_check", "snapshot_create", "snapshot_restore", "upgrade", "inspect", "doctor",
        ],
    },
    auth: {
        read: ["list_users", "get_user", "list_providers", "get_provider", "supported_providers", "wechat_status", "get_settings", "get_config", "get_oauth_server", "ferriskey_status", "oauth_clients_list", "oauth_clients_get"],
        write: ["generate_link", "configure_provider", "update_provider", "disable_provider", "wechat_mini", "wechat_mp", "wechat_open", "import_supabase", "update_settings", "update_config", "migrate_oauth_server", "ferriskey_provision", "migrate_ferriskey", "oauth_clients_create", "oauth_clients_update", "oauth_clients_delete"],
    },
    oauth_clients: {
        read: ["list", "get"],
        write: ["create", "delete"],
    },
    storage: {
        read: ["status", "list_buckets", "get_bucket", "list_files", "limits_get", "config_get", "config_probe", "config_adoption_plan"],
        write: ["create_bucket", "update_bucket", "delete_bucket", "limits_set", "upload_base64", "delete_file", "upload", "upload_file", "config_set", "config_adopt"],
    },
    edge_functions: {
        read: ["list", "get_config", "source"],
        local: ["check", "scaffold"],
        write: ["deploy", "deploy_bundle", "deploy_manifest", "config", "activate", "delete"],
    },
    scheduled_functions: { read: ["list", "get"], write: ["create", "update", "delete"] },
    mutations: { read: ["status"] },
    release: {
        read: ["logical_backup_list", "logical_backup_status", "postrust_status", "saga_status"],
        local: ["scope_inspect", "scope_rebind", "scope_create", "contract_plan"],
        write: ["logical_backup_create", "logical_backup_restore", "postrust_restart", "release_canary_fixture_stage_replay", "release_canary_fixture_disable_replay", "contract_apply", "gc"],
    },
    secrets: { read: ["list"], write: ["upsert", "put", "bulk", "delete"] },
    frontend: {
        read: ["list", "get", "build_logs", "list_frameworks", "list_records", "list_releases", "get_active_release", "get_release", "verify_release"],
        write: ["create", "update", "delete", "deploy_git", "deploy_upload", "redeploy", "add_domain", "remove_domain", "set_env", "upload_release", "activate_release", "rollback", "prune_releases"],
    },
    task_events: { read: ["inspect_webhook"], write: ["register_webhook", "unregister_webhook"] },
    diagnostics: { read: ["list_checks", "get_run"], write: ["run_checks", "repair"] },
    gateway: {
        read: ["routes", "get_certificate", "custom_hostname"],
        write: ["upsert_route", "update_route", "delete_route", "config", "update_certificate", "issue_certificate", "deploy_certificate", "rebuild", "set_custom_hostname", "delete_custom_hostname", "verify_custom_hostname"],
    },
    branch: { read: ["list", "promotion_plan"], write: ["create", "delete", "promote"] },
    preview: { local: ["preflight"], read: ["list"], write: ["up", "down"] },
    ship: { local: ["preflight"], read: ["status"], write: ["deploy"] },
    queue: {
        read: ["list", "stats", "list_messages", "dlq", "get_message", "get_settings"],
        write: ["send", "receive", "ack", "release", "fail", "retry", "delete_message", "update_settings"],
    },
    services: {
        read: [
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
        ],
        write: [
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
        ],
    },
    ai: { local: ["show_skill", "install_skill"] },
    mcp: { local: ["config", "serve"] },
    completion: { local: ["bash", "zsh", "fish"] },
    init: { local: ["init"] },
    env: { local: ["list", "check", "sync", "use", "migrate"], read: ["pull"] },
    app: {
        local: ["init", "generate", "infer", "dev", "watch", "verify-plan", "verify", "compile", "check", "graph", "explain", "aspects", "export-tools", "context", "lens", "doctor", "fix", "heal", "smoke", "upgrade", "split", "client-sdk", "contract-diff", "sql-prepare", "schema-diff", "adopt-sql", "sync-manifest", "graduate", "plan", "build"],
        read: ["status", "evidence", "logs", "transfer-plan", "promote-plan", "rollback-plan", "history", "deploy-plan", "diff", "promote-status", "preview-plan", "previews", "preview-list", "preview-status"],
        write: ["release", "upload", "configure", "transfer", "promote", "promote-reconcile", "deploy", "rollback", "reconcile", "retire", "preview", "preview-create", "preview-reconcile", "preview-cleanup", "preview-pr"],
    },
    db: {
        local: ["context", "lint", "explain", "operation-ownership", "diff", "role_sql"],
        read: ["check", "module_check", "reverse", "plan", "role_check"],
        write: ["apply"],
    },
    dev: { local: ["dev", "start"] },
    "remote-dev": { read: ["status"], write: ["sync", "watch", "migrate", "session_start", "session_heartbeat", "session_stop"] },
    permissions: {
        local: ["check"],
        write: ["sync"],
    },
    workspace: {
        local: ["plan"],
        read: ["status"],
        write: ["publish", "execute", "retry", "promote", "rollback", "reconcile"],
    },
};

export interface ExecutionAuthorization {
    context: ResolvedContext;
    confirmProduction?: string;
}

interface ToolCatalogEntry {
    schema: ToolSchema;
}

function declaredMode(moduleName: string, action: string): ExecutionMode | undefined {
    const policy = ACTION_POLICY[moduleName];
    if (!policy) return undefined;
    for (const mode of ["read", "write", "local"] as const) {
        if (policy[mode]?.includes(action)) return mode;
    }
    return undefined;
}

export function executionMode(moduleName: string, action: string, args: Record<string, unknown>): ExecutionMode | undefined {
    if (moduleName === "deploy" && typeof args.status === "string") return "read";
    if (moduleName === "deploy" && (args.plan_only === true || args.dry_run === true || args.plan === true || args.diff === true)) return "read";
    if (moduleName === "ship" && args.dry_run === true) return "read";
    if (moduleName === "database"
        && ["push_migrations", "baseline_migrations", "repair_migration"].includes(action)
        && args.dry_run === true) return "read";
    if (moduleName === "supabase" && action === "push" && args.dry_run === true) return "read";
    if (moduleName === "remote-dev" && action === "migrate" && args.apply !== true) return "read";
    if (moduleName === "permissions" && action === "sync" && args.dry_run === true) return "read";
    if (moduleName === "frontend" && action === "prune_releases" && args.apply !== true) return "read";
    if (moduleName === "applications" && action === "prune_releases" && args.dry_run === true) return "read";
    if (moduleName === "project" && action === "service_control" && args.service_action === "status") return "read";
    return declaredMode(moduleName, action);
}

function resolvedExecutionAction(moduleName: string, args: Record<string, unknown>): string {
    if (typeof args.action === "string") return args.action;
    if (moduleName === "deploy" || moduleName === "ship") return "deploy";
    if (moduleName === "preview") return "up";
    if (moduleName === "logs") return "logs";
    return "";
}

export function resolveProductionConfirmationTarget(
    moduleName: string,
    args: Record<string, unknown>,
    context: ResolvedContext,
): string | null {
    if (!context.production || context.readOnly) return null;
    const action = resolvedExecutionAction(moduleName, args);
    if (!action) return null;
    const mode = executionMode(moduleName, action, args);
    if (mode !== "write") return null;
    if (moduleName === "diagnostics" && action === "repair") return null;
    const requestedRef = args.ref ?? context.projectRef;
    if (typeof requestedRef !== "string" || !requestedRef || !context.projectRef) return null;
    if (requestedRef !== context.projectRef) return null;
    return context.projectRef;
}

export function authorizeExecution(
    moduleName: string,
    args: Record<string, unknown>,
    authorization: ExecutionAuthorization,
): void {
    const action = resolvedExecutionAction(moduleName, args);
    if (!action) return;
    const mode = executionMode(moduleName, action, args);
    const { context, confirmProduction } = authorization;

    if (!mode && (context.production || context.readOnly)) {
        throw new Error(`Execution policy has no classification for ${moduleName}.${action}`);
    }
    if (context.production
        && mode === "read"
        && typeof args.ref === "string"
        && args.ref
        && args.ref !== context.projectRef) {
        throw new Error("Production profiles cannot target a different project with --ref");
    }
    if (mode !== "write") return;
    if (context.production && moduleName === "diagnostics" && action === "repair") {
        throw new Error("diagnostics repair is forbidden in production environments");
    }
    if (context.readOnly) {
        throw new Error(`Remote write ${moduleName}.${action} is blocked in read-only mode (SUPACLOUD_READ_ONLY=true)`);
    }
    if (!context.production) return;

    const requestedRef = args.ref ?? context.projectRef;
    if (typeof requestedRef !== "string" || !requestedRef) {
        throw new Error(`Production write ${moduleName}.${action} requires a project ref`);
    }
    if (requestedRef !== context.projectRef) {
        throw new Error("Production profiles cannot target a different project with --ref");
    }
    if (confirmProduction !== context.projectRef || confirmProduction !== requestedRef) {
        throw new Error(`Production write requires --confirm-production ${context.projectRef}`);
    }
}

export function validateExecutionPolicyCoverage(tools: Record<string, ToolCatalogEntry>): void {
    for (const [moduleName, tool] of Object.entries(tools)) {
        const actionSchema = schemaProperties(tool.schema).action;
        if (!actionSchema) continue;
        const actions = schemaEnumValues(actionSchema);
        for (const action of actions) {
            if (!declaredMode(moduleName, String(action))) {
                throw new Error(`Execution policy has no classification for ${moduleName}.${String(action)}`);
            }
        }
    }
}
