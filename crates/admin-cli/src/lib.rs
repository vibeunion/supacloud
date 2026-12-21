#![forbid(unsafe_code)]

pub mod cli;
pub mod ssh_transport;
pub mod stores;

pub use cli::{run_admin_cli, SUPACLOUD_ADMIN_VERSION};
