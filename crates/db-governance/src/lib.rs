#![forbid(unsafe_code)]

pub mod codegen_reconcile;
pub mod rls_rebac;
pub mod sql_impact;

pub use codegen_reconcile::{
    convert_pg_sql_to_zmodel, emit_data_plane_ts_contracts, emit_rebac_v12_graph_bundle,
    parse_pg_tables_from_sql, reconcile_table_catalogs, CatalogColumnSpec, CatalogDriftItem,
    CatalogReconcileReport, CatalogTableSpec, RebacCodegenBundle, RebacNamespaceSpec,
    RebacPermissionRule,
};
pub use rls_rebac::{emit_declarative_rls_and_rebac_sql, run_supacloud_db_cli};
pub use sql_impact::{analyze_sql, plan_sql_impact, run_sql_impact_cli};
