#![forbid(unsafe_code)]

pub mod identity;
pub mod init_db;
pub mod pool;
pub mod schema_sql;

pub use identity::{
    assert_live_control_plane_database_guard, control_plane_database_fingerprint,
    expected_control_plane_database_guard, expected_control_plane_database_guard_from_env,
    inspect_control_plane_database_identity, parse_expected_control_plane_database_fingerprint,
    parse_expected_control_plane_database_snapshot, ControlPlaneDatabaseError,
    ControlPlaneDatabaseGuard, ControlPlaneDatabaseIdentity,
    CONTROL_PLANE_DATABASE_FINGERPRINT_ENV, CONTROL_PLANE_DATABASE_GUARD_EXIT_CODE,
    CONTROL_PLANE_DATABASE_SNAPSHOT_ENV,
};
pub use init_db::{
    generate_publishable_api_key, generate_secret_api_key, hash_secret_api_key,
    init_control_plane_database, InitDbReport,
};
pub use pool::{
    redact_database_url, MetaDbPool, MetaDbPoolOptions, DEFAULT_MANAGEMENT_DB_POOL_SIZE,
    MANAGEMENT_SQL_IDLE_TIMEOUT_SECS,
};
