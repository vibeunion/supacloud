#![forbid(unsafe_code)]

pub mod audit;
pub mod auth;
pub mod crypto;
pub mod embedded_schemas;
pub mod init_db;
pub mod projects;
pub mod rbac;
pub mod schema_sql;
pub mod studio_session;
pub mod vertical_configs;

use deadpool_postgres::Pool;
use supacloud_runtime_core::pg_pool::{build_pg_pool, parse_postgres_dsn};

pub use audit::{AuditEventRecord, AuditSink, MemoryAuditSink, PostgresAuditSink};
pub use auth::{
    extract_project_ref_from_path, is_cross_origin_browser_request, is_same_origin_studio_request,
    read_studio_session_token, resolve_client_ip, AdminAuthSource, AuthFailure, AuthPrincipal,
    ControlPlaneAuthResolver,
};
pub use embedded_schemas::{
    embedded_sql_module, tenant_supabase_schema_sha256, EmbeddedSqlModule, EMBEDDED_SQL_MODULES,
    TASK_OUTPUT_GOVERNANCE_SQL, TASK_OUTPUT_JOURNAL_SQL, TENANT_SUPABASE_SCHEMA_SQL,
};
pub use init_db::{
    control_plane_database_fingerprint, init_control_plane_database, run_init_db_cli,
    ControlPlaneDatabaseGuard, ControlPlaneDatabaseIdentity, InitDbConfig, InitDbError,
    InitDbReport, CONTROL_PLANE_DATABASE_GUARD_EXIT_CODE,
};
pub use projects::{
    InMemoryProjectCatalogStore, PostgresProjectCatalogStore, ProjectCatalogEntry,
    ProjectCatalogStore, StudioCompatProject,
};
pub use rbac::{collaborator_has_capability, resolve_project_route_capability, CollaboratorRole};
pub use studio_session::{
    format_studio_session_cookie, is_cli_session_token, CliSessionRecord, CliSessionScope,
    InMemoryStudioSessionStore, PostgresStudioSessionStore, StudioLoginInput, StudioLoginOutcome,
    StudioSessionManager, StudioSessionRecord, StudioSessionStore, CLI_TOKEN_PREFIX,
    STUDIO_COOKIE_MAX_AGE_SECS, STUDIO_SESSION_COOKIE, STUDIO_SESSION_TTL_MS,
};
pub use vertical_configs::{
    is_standard_vertical_domain, normalize_standard_vertical_domain, VerticalResource,
    STANDARD_VERTICAL_DOMAINS,
};

#[derive(Clone)]
pub struct MetaDbPool {
    pool: Pool,
}

impl MetaDbPool {
    pub fn connect_lazy(database_url: &str, max_connections: usize) -> Result<Self, String> {
        let (dsn, _) = parse_postgres_dsn(database_url)?;
        let pool = build_pg_pool(&dsn, max_connections)?;
        Ok(Self { pool })
    }

    pub fn inner(&self) -> &Pool {
        &self.pool
    }
}
