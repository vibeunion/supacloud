#![forbid(unsafe_code)]

pub mod governance;
pub mod lsp;
pub mod scanner;

pub use governance::{
    check_module_boundaries, diff_openapi_documents, BoundaryPreset, OpenApiBreakingChange,
};
pub use lsp::run_compiler_lsp_stdio;
pub use scanner::{run_app_compiler_cli, scan_project_graph, ApplicationGraph};
