#![forbid(unsafe_code)]

pub mod extended_gates;
pub mod production_readiness;
pub mod release_and_loadgen;
pub mod soak_runner;
pub mod workspace_checks;

pub use extended_gates::{
    check_diagnostic_docs_codes, check_public_api_entrypoints, check_type_safety_non_test_ts,
    prepare_command_package_manifest, DiagnosticDocsReport, PreparedPackageResult,
    TypeSafetyAuditReport,
};
pub use production_readiness::{check_production_readiness, ProductionReadinessReport};
pub use release_and_loadgen::{
    compute_release_publish_plan, run_http_loadgen, run_repo_doctor_cli, HttpLoadgenConfig,
    HttpLoadgenReport, ReleasePublishPlan, SUPACLOUD_REPO_DOCTOR_VERSION,
};
pub use soak_runner::{
    parse_key_prometheus_gauges, run_soak, SoakConfig, SoakReport, SoakWindowReport,
};
pub use workspace_checks::{
    check_esm_package_policies, check_rust_file_line_caps, check_structural_guardrails,
    check_workspace_boundaries, RustLineCapReport, WorkspaceBoundaryReport,
    MAX_RUST_SOURCE_FILE_LINES,
};
