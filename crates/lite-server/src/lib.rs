#![forbid(unsafe_code)]

pub mod auth_compat;
pub mod snapshot_server;
pub mod storage_realtime_compat;

pub use auth_compat::{LiteAuthState, LiteUserRecord};
pub use snapshot_server::{
    build_lite_fullstack_router, create_lite_snapshot_file, mint_lite_dev_keys,
    restore_lite_snapshot_file, run_lite_server_cli, LiteDevKeys, LiteFullStackState,
    LiteSnapshotArchive, SUPACLOUD_LITE_RUST_VERSION,
};
pub use storage_realtime_compat::{LiteRealtimeState, LiteStorageState};
