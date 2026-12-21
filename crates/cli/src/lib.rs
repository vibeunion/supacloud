#![forbid(unsafe_code)]

pub mod cli_mcp;
pub mod jsonc_context;

pub use cli_mcp::{run_project_cli, SUPACLOUD_CLI_VERSION};
pub use jsonc_context::{audit_public_build_env, parse_jsonc_value};
