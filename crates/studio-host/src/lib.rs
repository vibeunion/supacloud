#![forbid(unsafe_code)]

pub mod grafana_subpath;
pub mod path_resolver;
pub mod try_files;

pub use grafana_subpath::{
    apply_grafana_subpath_config, capture_grafana_config_snapshots, render_grafana_subpath_config,
    restore_grafana_config, GrafanaConfigSnapshot,
};
pub use path_resolver::{
    has_web_console_index_html, resolve_confined_regular_file, resolve_web_console_dir_from_env,
    resolve_web_console_dir_with, sanitize_relative_url_path, WEB_CONSOLE_CURRENT_DIR,
    WEB_CONSOLE_LEGACY_DIR,
};
pub use try_files::{
    build_studio_host_router, handle_acme_challenge, has_file_extension, is_immutable_asset_path,
    mime_type_for_path, serve_studio_try_files, StudioHostConfig, StudioHostState,
};
