#![forbid(unsafe_code)]

pub mod api_key_legacy_policy;
pub mod auth_and_dataplane_compat;
pub mod auth_and_functions;
pub mod auth_gateway_broker;
pub use api_key_legacy_policy::{record_legacy_api_key_use, render_legacy_api_key_uses_prometheus};
pub use supacloud_contracts::render_compat_telemetry_prometheus;
pub mod auth_surfaces;
mod auth_template_store;
pub mod compat_routes;
pub mod database_sql;
pub(crate) mod ferriskey_lifecycle;
pub mod ferriskey_routes;
pub mod legacy_api_governance;
pub mod orgs_and_projects;
pub mod platform_cluster;
pub mod platform_cutover;
pub mod platform_ops;
pub mod project_ai_gateway;
mod project_api_key_helpers;
pub mod project_applications;
pub mod project_database_checks;
pub mod project_database_compat;
pub mod project_frontend;
pub mod project_functions;
pub mod project_gateway;
pub mod project_jit_credentials;
pub mod project_lifecycle_compat;
pub mod project_migrations;
pub mod project_mqtt_auth;
pub mod project_pgmq_queues;
pub mod project_rbac;
pub mod project_rmqtt_bridge;
pub mod project_schedules;
pub mod project_tasks_queues;
pub mod runtime_material;
pub mod sql_studio;
pub mod state;
pub mod supabase_auth_migration;
pub mod system_and_platform;
pub mod system_upgrade;
pub use supacloud_auth_broker::{ferriskey, tencent_sms, wechat};
pub mod vertical_domains;
pub mod wechat_auth;

use axum::extract::DefaultBodyLimit;
use axum::routing::{any, delete, get, patch, post, put};
use axum::Router;
use std::sync::Arc;

pub use platform_ops::{
    BranchCloneOutcome, BuildOfflineBundleRequest, NoopPlatformOps, PlatformOps,
};
pub use sql_studio::{classify_postgres_sql, SqlClassification, SqlSafetyReport};
pub use state::{ControlBffState, UserDeletionFenceRecord, UserDeletionFenceStatus};

#[derive(Debug, Clone, Copy)]
pub struct DocumentedBffRoute {
    pub method: &'static str,
    pub openapi_path: &'static str,
    pub tag: &'static str,
    pub summary: &'static str,
}

pub const CONTROL_BFF_DOCUMENTED_ROUTES: &[DocumentedBffRoute] = &[
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/organizations",
        tag: "organizations",
        summary: "List organizations",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/organizations",
        tag: "organizations",
        summary: "Create organization",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/organizations/{slug}",
        tag: "organizations",
        summary: "Get organization by slug",
    },
    DocumentedBffRoute {
        method: "patch",
        openapi_path: "/v1/organizations/{slug}",
        tag: "organizations",
        summary: "Update organization",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/organizations/{slug}/members",
        tag: "organizations",
        summary: "List organization members",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/organizations/{slug}/members",
        tag: "organizations",
        summary: "Add organization member",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/organizations/{slug}/teams",
        tag: "organizations",
        summary: "List organization teams",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/organizations/{slug}/teams",
        tag: "organizations",
        summary: "Create organization team",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/offline-packages",
        tag: "maintenance",
        summary: "List offline package bundles",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects",
        tag: "projects",
        summary: "List projects",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects",
        tag: "projects",
        summary: "Create project",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}",
        tag: "projects",
        summary: "Get project details",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/pause",
        tag: "projects",
        summary: "Pause project runtime",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/restore",
        tag: "projects",
        summary: "Restore paused project runtime",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/api-keys",
        tag: "security",
        summary: "List project publishable and masked secret API keys",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/api-keys/rotate",
        tag: "security",
        summary: "Rotate project publishable and secret API keys",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/api-keys/legacy-policy",
        tag: "security",
        summary: "Inspect legacy HS256 API key retirement readiness and blockers",
    },
    DocumentedBffRoute {
        method: "patch",
        openapi_path: "/v1/projects/{project_ref}/api-keys/legacy-policy",
        tag: "security",
        summary: "Enable or retire project legacy HS256 API keys behind preflight gates",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/api-keys/import-supabase",
        tag: "security",
        summary: "Import external Supabase JWT_SECRET, anon_key, and service_role_key seamlessly",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/auth/import-supabase",
        tag: "auth",
        summary: "Import external Supabase Auth JWT material and cross-ref legacy key alias",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/auth/webhooks/ferriskey",
        tag: "auth",
        summary: "Receive signed FerrisKey HMAC-SHA256 webhooks and project into read-only auth.users",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/auth/migrate-ferriskey",
        tag: "auth",
        summary: "Plan or execute zero-password-reset GoTrue bcrypt migration to FerrisKey preserving UUID sub",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/auth/ferriskey/status",
        tag: "auth",
        summary: "Inspect project FerrisKey multi-realm blueprint, read-only auth.users sync, and domestic Abyss IdP status",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/auth/ferriskey/provision",
        tag: "auth",
        summary: "Generate or apply Zero-Fork FerrisKey multi-realm OIDC, Aegis, Abyss, and webhook blueprint",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/secrets",
        tag: "security",
        summary: "List project secret names",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/secrets",
        tag: "security",
        summary: "Encrypt and upsert project secrets",
    },
    DocumentedBffRoute {
        method: "delete",
        openapi_path: "/v1/projects/{project_ref}/secrets/{secret_name}",
        tag: "security",
        summary: "Delete project secret",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/control-secrets",
        tag: "security",
        summary: "Upsert scoped control secret",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/branches",
        tag: "projects",
        summary: "List database branches",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/branches",
        tag: "projects",
        summary: "Create database branch via platformd branch-clone",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/backups",
        tag: "backups",
        summary: "List project logical and physical backups",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/database/backups",
        tag: "backups",
        summary: "List project database backup inventory array",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/database/query",
        tag: "projects",
        summary: "Execute AST-classified SQL Studio query",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/pg-meta/schemas",
        tag: "projects",
        summary: "List PostgreSQL schemas",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/pg-meta/tables",
        tag: "projects",
        summary: "List PostgreSQL tables",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/pg-meta/extensions",
        tag: "extensions",
        summary: "List PostgreSQL extensions",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/pg-meta/model-candidate",
        tag: "projects",
        summary: "Introspect PostgreSQL catalog into a review-only ZModel candidate",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/database/migrations",
        tag: "projects",
        summary: "List applied database migrations",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/ai/config",
        tag: "projects",
        summary: "Get redacted project AI Gateway configuration",
    },
    DocumentedBffRoute {
        method: "put",
        openapi_path: "/v1/projects/{project_ref}/ai/config",
        tag: "projects",
        summary: "Upsert project AI Gateway configuration with monotonic revisions",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/ai/config/rollback",
        tag: "projects",
        summary: "Roll back project AI Gateway configuration revision",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/auth/config",
        tag: "auth",
        summary: "Get GoTrue auth configuration",
    },
    DocumentedBffRoute {
        method: "patch",
        openapi_path: "/v1/projects/{project_ref}/auth/config",
        tag: "auth",
        summary: "Update GoTrue auth configuration",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/auth/providers",
        tag: "auth",
        summary: "List auth identity providers",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/auth/users",
        tag: "auth",
        summary: "List GoTrue users",
    },
    DocumentedBffRoute {
        method: "delete",
        openapi_path: "/v1/projects/{project_ref}/auth/users/{user_id}",
        tag: "auth",
        summary: "Delete GoTrue user with two-phase task activation fence",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/auth/sms",
        tag: "auth",
        summary: "Get project SMS OTP provider configuration",
    },
    DocumentedBffRoute {
        method: "put",
        openapi_path: "/v1/projects/{project_ref}/auth/sms",
        tag: "auth",
        summary: "Configure Tencent Cloud SMS OTP provider",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/auth/sms/test",
        tag: "auth",
        summary: "Send a Tencent Cloud SMS test message",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/auth/sms/tencent",
        tag: "auth",
        summary: "GoTrue send_sms_hook Tencent Cloud SMS receiver",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/functions",
        tag: "projects",
        summary: "List deployed Edge Functions",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/functions",
        tag: "projects",
        summary: "Deploy Edge Function (pure-Rust prebundled or edge-runtime bundle-function)",
    },
    DocumentedBffRoute {
        method: "delete",
        openapi_path: "/v1/projects/{project_ref}/functions/{slug}",
        tag: "projects",
        summary: "Delete Edge Function",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/applications",
        tag: "frontend",
        summary: "List full-stack applications",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/frontend/deployments",
        tag: "frontend",
        summary: "List frontend deployments",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/releases",
        tag: "frontend",
        summary: "List immutable project release sagas",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/mutations",
        tag: "maintenance",
        summary: "List fenced project mutations",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/tasks",
        tag: "tasks",
        summary: "List background tasks",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/scheduled-functions",
        tag: "tasks",
        summary: "List scheduled functions",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/webhooks",
        tag: "webhook",
        summary: "List project webhooks",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/audit",
        tag: "security",
        summary: "List project audit events",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/diagnostics",
        tag: "monitor",
        summary: "List diagnostic runs",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/notebooks",
        tag: "projects",
        summary: "List SQL Studio notebooks",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/projects/{project_ref}/notebooks",
        tag: "projects",
        summary: "Create SQL Studio notebook",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/collaborators",
        tag: "projects",
        summary: "List project collaborators",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/egress-policies",
        tag: "security",
        summary: "Get outbound egress policy",
    },
    DocumentedBffRoute {
        method: "put",
        openapi_path: "/v1/projects/{project_ref}/egress-policies",
        tag: "security",
        summary: "Update outbound egress policy",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/errors",
        tag: "monitor",
        summary: "List error tracking groups",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/usage",
        tag: "monitor",
        summary: "Get metered project usage counters",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/capacity",
        tag: "scaling",
        summary: "Get tenant capacity budget",
    },
    DocumentedBffRoute {
        method: "put",
        openapi_path: "/v1/projects/{project_ref}/capacity",
        tag: "scaling",
        summary: "Update tenant capacity budget",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/projects/{project_ref}/health",
        tag: "monitor",
        summary: "Get tenant runtime health summary",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/platform/cutover-plan",
        tag: "platform",
        summary: "Compute deterministic multi-tenant telemetry admission plan for host cutover",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/platform/cutover",
        tag: "platform",
        summary:
            "Execute CAS-verified multi-tenant platform cutover and optional compat reactivation",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/platform/api-keys/retire-legacy",
        tag: "security",
        summary:
            "Retire legacy HS256 JWT project API keys behind ES256 and zero-traffic telemetry gates",
    },
    DocumentedBffRoute {
        method: "get",
        openapi_path: "/v1/platform/cluster/topology",
        tag: "platform",
        summary:
            "Inspect zero-middleware cluster PeerMesh stats, active nodes, WAL slot leases, read-replica LSN lag, and CAS footprint",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/platform/cluster/gc",
        tag: "platform",
        summary:
            "Trigger reference-counted CAS artifact and stale cluster metadata garbage collection",
    },
    DocumentedBffRoute {
        method: "post",
        openapi_path: "/v1/platform/cluster/drain",
        tag: "platform",
        summary:
            "Gracefully release WAL replication slot leases and broadcast sub-100ms RealtimeSlotHandoff",
    },
];

pub fn build_control_bff_router(state: Arc<ControlBffState>) -> Router {
    let mut router = Router::new()
        .route(
            "/v1/organizations",
            get(orgs_and_projects::list_organizations).post(orgs_and_projects::create_organization),
        )
        .route(
            "/v1/organizations/{slug}",
            get(orgs_and_projects::get_organization).patch(orgs_and_projects::patch_organization),
        )
        .route(
            "/v1/organizations/{slug}/members",
            get(orgs_and_projects::list_org_members).post(orgs_and_projects::add_org_member),
        )
        .route(
            "/v1/organizations/{slug}/teams",
            get(orgs_and_projects::list_org_teams).post(orgs_and_projects::create_org_team),
        )
        .route(
            "/v1/offline-packages",
            get(orgs_and_projects::list_offline_packages),
        )
        .route(
            "/v1/offline-packages/build",
            post(orgs_and_projects::build_offline_package),
        )
        .route(
            "/v1/projects",
            get(orgs_and_projects::list_projects).post(orgs_and_projects::create_project),
        )
        .route(
            "/v1/projects/{project_ref}",
            get(orgs_and_projects::get_project)
                .patch(project_lifecycle_compat::patch_project)
                .delete(project_lifecycle_compat::delete_project),
        )
        .route(
            "/v1/projects/{project_ref}/pause",
            post(orgs_and_projects::pause_project),
        )
        .route(
            "/v1/projects/{project_ref}/restore",
            post(orgs_and_projects::restore_project),
        )
        .route(
            "/v1/projects/{project_ref}/api-keys",
            get(orgs_and_projects::get_project_api_keys),
        )
        .route(
            "/v1/projects/{project_ref}/api-keys/rotate",
            post(orgs_and_projects::rotate_project_api_keys),
        )
        .route(
            "/v1/projects/{project_ref}/api-keys/legacy-policy",
            get(api_key_legacy_policy::get_project_legacy_api_key_policy)
                .patch(api_key_legacy_policy::patch_project_legacy_api_key_policy),
        )
        .route(
            "/v1/projects/{project_ref}/api-keys/import-supabase",
            post(supabase_auth_migration::import_supabase_auth_material),
        )
        .route(
            "/v1/projects/{project_ref}/auth/import-supabase",
            post(supabase_auth_migration::import_supabase_auth_material),
        )
        .route(
            "/v1/projects/{project_ref}/auth/webhooks/ferriskey",
            post(ferriskey_routes::receive_ferriskey_webhook),
        )
        .route(
            "/v1/projects/{project_ref}/auth/migrate-ferriskey",
            post(ferriskey_routes::migrate_project_to_ferriskey),
        )
        .route(
            "/v1/projects/{project_ref}/auth/ferriskey/status",
            get(ferriskey_routes::get_project_ferriskey_status),
        )
        .route(
            "/v1/projects/{project_ref}/auth/ferriskey/provision",
            post(ferriskey_routes::provision_project_ferriskey_realm),
        )
        .route(
            "/v1/projects/{project_ref}/internal/runtime-env",
            get(auth_gateway_broker::get_internal_runtime_env),
        )
        .route(
            "/v1/projects/{project_ref}/secrets",
            get(orgs_and_projects::list_project_secrets)
                .post(orgs_and_projects::upsert_project_secrets),
        )
        .route(
            "/v1/projects/{project_ref}/secrets/{secret_name}",
            get(auth_and_dataplane_compat::get_project_secret_item)
                .delete(orgs_and_projects::delete_project_secret),
        )
        .route(
            "/v1/projects/{project_ref}/functions/secrets",
            get(orgs_and_projects::list_project_function_secrets)
                .post(orgs_and_projects::upsert_project_function_secrets)
                .delete(orgs_and_projects::delete_project_function_secrets),
        )
        .route(
            "/v1/projects/{project_ref}/functions/{slug}/secrets",
            get(orgs_and_projects::list_function_secrets)
                .post(orgs_and_projects::upsert_function_secrets)
                .delete(orgs_and_projects::delete_function_secrets),
        )
        .route(
            "/v1/projects/{project_ref}/control-secrets",
            post(orgs_and_projects::upsert_control_secret),
        )
        .route(
            "/v1/projects/{project_ref}/branches",
            get(orgs_and_projects::list_project_branches)
                .post(orgs_and_projects::create_project_branch),
        )
        .route(
            "/v1/projects/{project_ref}/backups",
            get(orgs_and_projects::list_project_backups),
        )
        .route(
            "/v1/projects/{project_ref}/database/query",
            post(sql_studio::execute_sql_studio_query),
        )
        .route(
            "/v1/projects/{project_ref}/database/query/{query_id}/cancel",
            post(sql_studio::cancel_sql_studio_query),
        )
        .route(
            "/v1/projects/{project_ref}/database/sql",
            post(database_sql::execute_project_sql),
        )
        .route(
            "/v1/projects/{project_ref}/pg-meta/schemas",
            get(sql_studio::list_pg_meta_schemas),
        )
        .route(
            "/v1/projects/{project_ref}/pg-meta/tables",
            get(sql_studio::list_pg_meta_tables),
        )
        .route(
            "/v1/projects/{project_ref}/pg-meta/extensions",
            get(sql_studio::list_pg_meta_extensions),
        )
        .route(
            "/v1/projects/{project_ref}/pg-meta/model-candidate",
            get(sql_studio::get_pg_meta_model_candidate),
        )
        .route(
            "/v1/projects/{project_ref}/database/migrations",
            get(project_migrations::list_database_migrations)
                .post(project_migrations::apply_database_migration),
        )
        .route(
            "/v1/projects/{project_ref}/database/migrations/baseline",
            post(project_migrations::baseline_database_migrations),
        )
        .route(
            "/v1/projects/{project_ref}/database/migrations/repair",
            post(project_migrations::repair_database_migration),
        )
        .route(
            "/v1/projects/{project_ref}/ai/config",
            get(project_ai_gateway::get_ai_gateway_config)
                .put(project_ai_gateway::upsert_ai_gateway_config),
        )
        .route(
            "/v1/projects/{project_ref}/ai/config/rollback",
            post(project_ai_gateway::rollback_ai_gateway_config),
        )
        .route(
            "/v1/projects/{project_ref}/auth/config",
            get(auth_and_functions::get_auth_config).patch(auth_and_functions::patch_auth_config),
        )
        .route(
            "/v1/projects/{project_ref}/auth/providers",
            get(auth_and_functions::list_auth_providers),
        )
        .route(
            "/v1/projects/{project_ref}/auth/runtime",
            get(auth_surfaces::get_auth_runtime),
        )
        .route(
            "/v1/projects/{project_ref}/auth/providers/{provider}",
            get(auth_and_dataplane_compat::get_auth_provider_item)
                .post(auth_surfaces::patch_auth_provider)
                .put(auth_surfaces::patch_auth_provider)
                .patch(auth_surfaces::patch_auth_provider)
                .delete(auth_and_dataplane_compat::delete_auth_provider_item),
        )
        .route(
            "/v1/projects/{project_ref}/auth/templates",
            get(auth_surfaces::get_auth_templates)
                .put(auth_surfaces::put_auth_templates)
                .patch(auth_surfaces::patch_auth_templates)
                .delete(auth_surfaces::delete_auth_templates),
        )
        .route(
            "/v1/projects/{project_ref}/auth/factors",
            get(auth_surfaces::list_project_auth_factors),
        )
        .route(
            "/v1/projects/{project_ref}/auth/users",
            get(auth_and_functions::list_auth_users).post(auth_surfaces::create_auth_user),
        )
        .route(
            "/v1/projects/{project_ref}/auth/users/invite",
            post(auth_surfaces::invite_auth_user),
        )
        .route(
            "/v1/projects/{project_ref}/auth/users/generate-link",
            post(auth_surfaces::generate_auth_link),
        )
        .route(
            "/v1/projects/{project_ref}/auth/users/{user_id}",
            get(auth_surfaces::get_auth_user)
                .put(auth_surfaces::update_auth_user)
                .patch(auth_surfaces::update_auth_user)
                .delete(auth_and_functions::delete_auth_user_fenced),
        )
        .route(
            "/v1/projects/{project_ref}/auth/users/{user_id}/factors",
            get(auth_surfaces::list_auth_user_factors),
        )
        .route(
            "/v1/projects/{project_ref}/auth/users/{user_id}/factors/{factor_id}",
            delete(auth_surfaces::delete_auth_user_factor),
        )
        .route(
            "/v1/projects/{project_ref}/auth/users/{user_id}/sessions",
            get(auth_surfaces::list_auth_user_sessions)
                .delete(auth_surfaces::revoke_auth_user_sessions),
        )
        .route(
            "/v1/projects/{project_ref}/auth/users/{user_id}/audit-logs",
            get(auth_surfaces::list_auth_user_audit_logs),
        )
        .route(
            "/v1/projects/{project_ref}/auth/sso/providers",
            get(auth_surfaces::list_sso_providers).post(auth_surfaces::create_sso_provider),
        )
        .route(
            "/v1/projects/{project_ref}/auth/sso/providers/{provider_id}",
            get(auth_surfaces::get_sso_provider)
                .put(auth_surfaces::put_sso_provider)
                .delete(auth_surfaces::delete_sso_provider),
        )
        .route(
            "/v1/projects/{project_ref}/auth/scim",
            get(auth_surfaces::scim_not_implemented).post(auth_surfaces::scim_not_implemented),
        )
        .route(
            "/v1/projects/{project_ref}/auth/scim/Users",
            get(auth_surfaces::scim_not_implemented).post(auth_surfaces::scim_not_implemented),
        )
        .route(
            "/v1/projects/{project_ref}/auth/scim/Groups",
            get(auth_surfaces::scim_not_implemented).post(auth_surfaces::scim_not_implemented),
        )
        .route(
            "/v1/projects/{project_ref}/auth/mfa",
            get(auth_surfaces::get_auth_mfa).patch(auth_surfaces::patch_auth_mfa),
        )
        .route(
            "/v1/projects/{project_ref}/auth/hooks",
            get(auth_surfaces::list_auth_hooks).post(auth_surfaces::upsert_auth_hook),
        )
        .route(
            "/v1/projects/{project_ref}/auth/hooks/{hook_type}",
            patch(auth_surfaces::patch_auth_hook_by_type)
                .delete(auth_surfaces::delete_auth_hook_by_type),
        )
        .route(
            "/v1/projects/{project_ref}/auth/oauth-server",
            get(auth_surfaces::get_oauth_server_config)
                .patch(auth_surfaces::patch_oauth_server_config),
        )
        .route(
            "/v1/projects/{project_ref}/auth/oauth-server/clients",
            get(auth_surfaces::list_oauth_clients).post(auth_surfaces::create_oauth_client),
        )
        .route(
            "/v1/projects/{project_ref}/auth/oauth-server/clients/{client_id}",
            delete(auth_surfaces::delete_oauth_client),
        )
        .route(
            "/v1/projects/{project_ref}/auth/oauth-server/clients/{client_id}/rotate-secret",
            post(auth_surfaces::rotate_oauth_client_secret),
        )
        .route(
            "/v1/projects/{project_ref}/auth/custom-providers",
            get(auth_surfaces::list_custom_providers).post(auth_surfaces::upsert_custom_provider),
        )
        .route(
            "/v1/projects/{project_ref}/auth/custom-providers/{identifier}",
            get(auth_and_dataplane_compat::get_custom_provider_item)
                .put(auth_surfaces::put_custom_provider_by_id)
                .delete(auth_surfaces::delete_custom_provider_by_id),
        )
        .route(
            "/v1/projects/{project_ref}/auth/sms",
            get(auth_surfaces::get_auth_sms).put(auth_surfaces::put_auth_sms),
        )
        .route(
            "/v1/projects/{project_ref}/auth/sms/test",
            post(auth_surfaces::post_auth_sms_test),
        )
        .route(
            "/v1/projects/{project_ref}/auth/sms/tencent",
            post(auth_surfaces::post_auth_sms_tencent_hook),
        )
        .route(
            "/v1/projects/{project_ref}/auth/wechat",
            get(auth_surfaces::get_auth_wechat).post(auth_surfaces::post_auth_wechat),
        )
        .route(
            "/v1/projects/{project_ref}/auth/china",
            get(auth_surfaces::get_auth_china).post(auth_surfaces::post_auth_china),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets",
            get(auth_surfaces::list_project_storage_buckets)
                .post(auth_surfaces::create_project_storage_bucket),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/files",
            get(auth_and_functions::proxy_project_storage_management),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/files/content",
            get(auth_and_functions::proxy_project_storage_management)
                .delete(auth_and_functions::proxy_project_storage_management),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/files/public-url",
            get(auth_and_functions::proxy_project_storage_management),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/files/preview",
            post(auth_and_functions::proxy_project_storage_management),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/files/{filename}",
            delete(auth_and_functions::proxy_project_storage_management),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/upload",
            post(auth_and_functions::proxy_project_storage_management)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/bytes",
            post(auth_and_functions::proxy_project_storage_transform)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/pdf/meta",
            post(auth_and_functions::proxy_project_storage_transform)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/pdf/page/{page}",
            post(auth_and_functions::proxy_project_storage_transform)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/pdf/pages",
            post(auth_and_functions::proxy_project_storage_transform)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/video/meta",
            post(auth_and_functions::proxy_project_storage_transform)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/video/frame",
            post(auth_and_functions::proxy_project_storage_transform)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/video/frames",
            post(auth_and_functions::proxy_project_storage_transform)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/{operation}/{bucket}/{*key}",
            get(auth_and_functions::proxy_project_storage_management),
        )
        .route(
            "/v1/platform/storage/status",
            get(auth_and_functions::proxy_platform_storage_management),
        )
        .route(
            "/v1/platform/storage/default/buckets",
            get(auth_and_functions::proxy_platform_storage_management),
        )
        .route(
            "/v1/platform/storage/migrate",
            post(auth_and_functions::proxy_platform_storage_management)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/platform/storage/migrate/{job_id}",
            get(auth_and_functions::proxy_platform_storage_management),
        )
        .route(
            "/v1/platform/storage/image-transform/health",
            get(auth_and_functions::proxy_platform_image_transform_health),
        )
        .route(
            "/v1/platform/cutover-plan",
            get(platform_cutover::get_platform_cutover_plan),
        )
        .route(
            "/v1/platform/cutover",
            post(platform_cutover::apply_platform_cutover),
        )
        .route(
            "/v1/platform/api-keys/retire-legacy",
            post(platform_cutover::retire_platform_legacy_api_keys),
        )
        .route(
            "/v1/platform/cluster/topology",
            get(platform_cluster::get_platform_cluster_topology),
        )
        .route(
            "/v1/platform/cluster/gc",
            post(platform_cluster::post_platform_cluster_gc),
        )
        .route(
            "/v1/platform/cluster/drain",
            post(platform_cluster::post_platform_cluster_drain),
        )
        .route(
            "/v1/projects/{project_ref}/storage/s3/credentials",
            get(auth_surfaces::list_storage_s3_credentials)
                .post(auth_surfaces::create_storage_s3_credential),
        )
        .route(
            "/v1/projects/{project_ref}/storage/s3/credentials/{credential_id}",
            delete(auth_surfaces::delete_storage_s3_credential),
        )
        .route(
            "/v1/projects/{project_ref}/storage/postprocess",
            get(auth_surfaces::get_storage_postprocess_config)
                .put(auth_surfaces::put_storage_postprocess_config),
        )
        .route(
            "/v1/projects/{project_ref}/functions",
            get(project_functions::list_project_functions)
                .post(auth_and_functions::deploy_edge_function)
                .layer(DefaultBodyLimit::max(600 * 1024 * 1024)),
        )
        .route(
            "/v1/projects/{project_ref}/functions/{slug}",
            get(project_functions::get_project_function)
                .post(project_functions::deploy_project_function)
                .delete(project_functions::delete_project_function)
                .layer(DefaultBodyLimit::max(600 * 1024 * 1024)),
        )
        .route(
            "/v1/projects/{project_ref}/functions/{slug}/config",
            get(project_functions::get_function_config)
                .patch(project_functions::patch_function_config),
        )
        .route(
            "/v1/projects/{project_ref}/functions/{slug}/stage",
            post(project_functions::stage_function_version)
                .layer(DefaultBodyLimit::max(600 * 1024 * 1024)),
        )
        .route(
            "/v1/projects/{project_ref}/function-releases",
            get(project_functions::get_function_release)
                .post(project_functions::publish_function_release),
        )
        .route(
            "/v1/projects/{project_ref}/function-releases/{mutation_id}",
            get(project_functions::get_function_release_mutation),
        )
        .route(
            "/v1/projects/{project_ref}/applications",
            get(vertical_domains::list_project_applications)
                .post(vertical_domains::forward_opsd_applications),
        )
        .route(
            "/v1/projects/{project_ref}/applications/{*rest}",
            any(vertical_domains::forward_project_opsd)
                .layer(DefaultBodyLimit::max(520 * 1024 * 1024)),
        )
        .route(
            "/v1/projects/{project_ref}/gateway/{*rest}",
            any(project_gateway::proxy_project_gateway),
        )
        .route(
            "/v1/projects/{project_ref}/environments/{environment_id}/deployments/protocol",
            get(project_applications::deployment_protocol),
        )
        .route(
            "/v1/projects/{project_ref}/environments/{environment_id}/deployments",
            post(project_applications::create_project_deployment_handler),
        )
        .route(
            "/v1/projects/{project_ref}/environments/{environment_id}/deployments/{deployment_id}",
            get(project_applications::get_project_deployment_status_handler),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments",
            get(project_frontend::list_frontend_deployments)
                .post(project_frontend::create_frontend_deployment),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}",
            get(project_frontend::get_frontend_deployment),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}/env",
            put(project_frontend::update_frontend_env),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}/active-release",
            get(project_frontend::get_active_frontend_release),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}/rollback-release",
            get(project_frontend::get_rollback_frontend_release),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}/releases",
            get(project_frontend::list_frontend_releases)
                .post(project_frontend::create_frontend_release)
                .layer(DefaultBodyLimit::max(600 * 1024 * 1024)),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}/releases/plan",
            post(project_frontend::plan_frontend_release),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}/releases/blobs/gc",
            post(project_frontend::gc_frontend_blobs),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}/releases/prune",
            post(project_frontend::prune_frontend_releases),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}/releases/assemble",
            post(project_frontend::assemble_frontend_release),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}/releases/blobs/{blob_sha}",
            put(project_frontend::upload_frontend_blob)
                .layer(DefaultBodyLimit::max(600 * 1024 * 1024)),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}/releases/{release_id}",
            get(project_frontend::get_frontend_release),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/deployments/{deployment_id}/releases/{release_id}/activate",
            post(project_frontend::activate_frontend_release),
        )
        .route(
            "/v1/projects/{project_ref}/frontend/{*rest}",
            any(vertical_domains::forward_project_opsd),
        )
        .route(
            "/v1/projects/{project_ref}/releases",
            get(vertical_domains::list_project_releases).post(vertical_domains::forward_opsd_root),
        )
        .route(
            "/v1/projects/{project_ref}/mutations",
            get(vertical_domains::list_project_mutations),
        )
        .route(
            "/v1/projects/{project_ref}/tasks",
            get(vertical_domains::list_project_tasks),
        )
        .route(
            "/v1/projects/{project_ref}/scheduled-functions",
            get(project_schedules::list_scheduled_functions)
                .post(project_schedules::create_scheduled_function),
        )
        .route(
            "/v1/projects/{project_ref}/scheduled-functions/{schedule_id}",
            get(project_schedules::get_scheduled_function)
                .patch(project_schedules::update_scheduled_function)
                .delete(project_schedules::delete_scheduled_function),
        )
        .route(
            "/v1/projects/{project_ref}/webhooks",
            get(vertical_domains::list_project_webhooks)
                .post(project_tasks_queues::create_project_webhook),
        )
        .route(
            "/v1/projects/{project_ref}/audit",
            get(vertical_domains::list_project_audit_events),
        )
        .route(
            "/v1/projects/{project_ref}/diagnostics",
            get(vertical_domains::list_project_diagnostics),
        )
        .route(
            "/v1/projects/{project_ref}/notebooks",
            get(vertical_domains::list_project_notebooks)
                .post(vertical_domains::create_project_notebook),
        )
        .route(
            "/v1/projects/{project_ref}/collaborators",
            get(vertical_domains::list_project_collaborators),
        )
        .route(
            "/v1/projects/{project_ref}/egress-policies",
            get(vertical_domains::get_project_egress_policy)
                .put(vertical_domains::put_project_egress_policy),
        )
        .route(
            "/v1/projects/{project_ref}/errors",
            get(vertical_domains::list_project_error_groups),
        )
        .route(
            "/v1/projects/{project_ref}/usage",
            get(vertical_domains::get_project_usage),
        )
        .route(
            "/v1/projects/{project_ref}/capacity",
            get(vertical_domains::get_project_capacity).put(vertical_domains::put_project_capacity),
        )
        .route(
            "/v1/projects/{project_ref}/health",
            get(vertical_domains::get_project_health),
        )
        .route(
            "/v1/storage/image-transform/health",
            get(auth_and_functions::proxy_storage_legacy_compat),
        )
        .route(
            "/v1/storage/{project_ref}/transform/bytes",
            post(auth_and_functions::proxy_storage_legacy_compat),
        )
        .route(
            "/v1/storage/{project_ref}/transform/pdf/meta",
            post(auth_and_functions::proxy_storage_legacy_compat),
        )
        .route(
            "/v1/storage/{project_ref}/transform/pdf/page/{page}",
            post(auth_and_functions::proxy_storage_legacy_compat),
        )
        .route(
            "/v1/storage/{project_ref}/transform/pdf/pages",
            post(auth_and_functions::proxy_storage_legacy_compat),
        )
        .route(
            "/v1/storage/{project_ref}/transform/video/meta",
            post(auth_and_functions::proxy_storage_legacy_compat),
        )
        .route(
            "/v1/storage/{project_ref}/transform/video/frame",
            post(auth_and_functions::proxy_storage_legacy_compat),
        )
        .route(
            "/v1/storage/{project_ref}/transform/video/frames",
            post(auth_and_functions::proxy_storage_legacy_compat),
        )
        .route(
            "/v1/storage/status",
            get(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/default/buckets",
            get(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/{project_ref}/buckets",
            get(auth_and_functions::proxy_storage_management_compat)
                .post(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}",
            get(auth_and_functions::proxy_storage_management_compat)
                .put(auth_and_functions::proxy_storage_management_compat)
                .patch(auth_and_functions::proxy_storage_management_compat)
                .delete(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files",
            get(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/content",
            get(auth_and_functions::proxy_storage_management_compat)
                .delete(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/public-url",
            get(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/preview",
            post(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/{filename}",
            axum::routing::delete(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/upload",
            post(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/{project_ref}/render/image/public/{bucket}/{*key}",
            get(auth_and_functions::proxy_storage_legacy_public_render),
        )
        .route(
            "/v1/storage/{project_ref}/transform/{operation}/{bucket}/{*key}",
            get(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/migrate",
            post(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/migrate/{job_id}",
            get(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/v1/storage/{project_ref}/vector/{operation}",
            post(auth_and_functions::proxy_storage_management_compat),
        )
        .route(
            "/storage/v1",
            any(auth_and_functions::proxy_dataplane_compat).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/storage/v1/",
            any(auth_and_functions::proxy_dataplane_compat).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/storage/v1/{*rest}",
            any(auth_and_functions::proxy_dataplane_compat).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/rest/v1",
            any(auth_and_functions::proxy_dataplane_compat).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/rest/v1/",
            any(auth_and_functions::proxy_dataplane_compat).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/rest/v1/{*rest}",
            any(auth_and_functions::proxy_dataplane_compat).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/graphql/v1",
            any(auth_and_functions::proxy_dataplane_compat).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/graphql/v1/",
            any(auth_and_functions::proxy_dataplane_compat).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/graphql/v1/{*rest}",
            any(auth_and_functions::proxy_dataplane_compat).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/auth/v1",
            any(auth_gateway_broker::proxy_auth_v1).layer(DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/auth/v1/",
            any(auth_gateway_broker::proxy_auth_v1).layer(DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/auth/v1/{*rest}",
            any(auth_gateway_broker::proxy_auth_v1).layer(DefaultBodyLimit::max(30 * 1024 * 1024)),
        );

    router = router
        .route(
            "/v1/projects/{project_ref}/vertical/{domain}",
            get(vertical_domains::list_vertical_resources_handler)
                .post(vertical_domains::create_vertical_resource_handler),
        )
        .route(
            "/v1/projects/{project_ref}/vertical/{domain}/{id}",
            get(vertical_domains::get_vertical_resource_handler)
                .put(vertical_domains::update_vertical_resource_handler)
                .delete(vertical_domains::delete_vertical_resource_handler),
        );

    router = vertical_domains::mount_direct_vertical_domain_routes(router);
    router = compat_routes::mount_compat_routes(router);
    router.with_state(state)
}
