#![forbid(unsafe_code)]

pub mod app_bundle;
pub mod bg_tasks;
pub mod cli;
pub mod dev_auth;
pub mod embedded_runtime;
pub mod gotrue_host;
pub mod image_transform;
pub mod pg_engine;
pub mod project_state;
pub mod rest_plane;
pub mod router;
pub mod storage_local;
pub mod storage_tus_sign;
pub mod worker_host;

pub use cli::{run_standalone_cli, STANDALONE_VERSION};
