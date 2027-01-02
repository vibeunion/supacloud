#![forbid(unsafe_code)]

pub mod app_bundle;
pub mod auth_broker_host;
pub mod bg_tasks;
pub mod cli;
pub mod data_gateway_host;
pub mod embedded_runtime;
pub mod gotrue_host;
pub mod image_transform;
pub mod mqtt_host;
pub mod pg_engine;
pub mod project_state;
pub mod rest_plane;
pub mod router;
pub mod sidecar_hydration;
pub mod sql_modules_parity;
pub mod storage_local;
pub mod worker_host;

pub use cli::{run_standalone_cli, STANDALONE_VERSION};
