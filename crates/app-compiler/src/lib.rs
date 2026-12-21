#![forbid(unsafe_code)]

pub mod aot_codegen;
pub mod governance;
pub mod lsp;
pub mod scanner;

pub use aot_codegen::{
    analyze_semantic_ir, emit_aot_bundle, write_aot_bundle_to_dir, AotGeneratedBundle,
    CompiledApplicationIr, CompiledModelIr, CompiledRouteIr,
};
pub use governance::{
    check_module_boundaries, diff_openapi_documents, BoundaryPreset, OpenApiBreakingChange,
};
pub use lsp::run_compiler_lsp_stdio;
pub use scanner::{run_app_compiler_cli, scan_project_graph, ApplicationGraph};
