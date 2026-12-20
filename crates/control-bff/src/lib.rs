#![forbid(unsafe_code)]

pub mod auth;
pub mod config;
pub mod observability;
pub mod process_role;
pub mod server;

pub use config::{
    is_known_region, parse_dotenv_file, ControlBffConfig, RegionCatalogEntry, AVAILABLE_REGIONS,
    DEFAULT_CONTROL_BFF_PORT, DEFAULT_SUPACLOUD_VERSION, SUPABASE_COMPAT_API_VERSION,
};
pub use process_role::{
    get_process_role_capabilities, is_server_startup_invocation, resolve_management_process_role,
    start_worker_health_server, ManagementProcessRole, ProcessRoleCapabilities,
    WorkerHealthServerHandle,
};
pub use server::{build_control_bff_router, run_control_bff_cli, ControlBffState};
