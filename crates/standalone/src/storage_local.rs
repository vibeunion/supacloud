//! Thin Configuration Holder for `supacloud-standalone` Storage Data-Plane.
//!
//! All `/storage/v1/*` (Buckets, Objects, PostgreSQL RLS, `Range`/`ETag`, TUS 1.0.0
//! resumable uploads, stateless HMAC signed download/upload URLs, `/storage/v1/render/*`)
//! and `/v1/projects/{project_ref}/storage/vector/{operation}` (`pgvector` ANN Vector Buckets)
//! execute directly inside mainline `supacloud_data_gateway::storage_engine` and
//! `supacloud_data_gateway::storage_compat` via [`crate::data_gateway_host`].

use crate::project_state::ProjectSecrets;
use deadpool_postgres::Pool;
use std::path::PathBuf;

pub const DEFAULT_MAX_OBJECT_BYTES: u64 = 1024 * 1024 * 1024;

pub struct LocalStorageState {
    pub pool: Pool,
    pub secrets: ProjectSecrets,
    pub storage_root: PathBuf,
    pub max_object_bytes: u64,
    pub tus_spool_dir: PathBuf,
}

impl LocalStorageState {
    pub fn new(pool: Pool, secrets: ProjectSecrets, storage_root: PathBuf) -> Self {
        let upgraded = secrets.with_derived_opaque_keys();
        let max_object_bytes = std::env::var("SUPACLOUD_STORAGE_MAX_BYTES")
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(DEFAULT_MAX_OBJECT_BYTES);
        let tus_spool_dir = storage_root.join(".tus-spool");
        Self {
            pool,
            secrets: upgraded,
            storage_root,
            max_object_bytes,
            tus_spool_dir,
        }
    }
}
