# supacloud-db-governance (`crates/db-governance`)

Pure-Rust PostgreSQL 18/19 SQL AST impact analyzer, migration ledger verifier, declarative `FORCE ROW LEVEL SECURITY` emitter, and ReBAC v1.2 SQL generator.

## Responsibilities & Invariants

- Parses forward SQL migrations and catalog snapshots (`sql_impact.rs`, `codegen_reconcile.rs`) to detect destructive DDL, unindexed foreign keys, RLS policy gaps, and catalog drift without requiring a live production connection.
- Compiles declarative ZModel / ReBAC v1.2 relationship policies into deterministic PostgreSQL RLS policies and helper functions (`rls_rebac.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-db-governance`
- **Targets**: Library (`supacloud_db_governance`) + Binary (`supacloud-db-governance`)
- **Internal Workspace Dependencies**: `supacloud-contracts`
- **Source Modules**: `src/codegen_reconcile.rs`, `src/lib.rs`, `src/main.rs`, `src/rls_rebac.rs`, `src/sql_impact.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-db-governance --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-db-governance --locked
```

## Related Specifications

[Database Governance](../../docs/database-governance.md) · [Authorization & ReBAC v1.2](../../docs/authorization-boundary.md) · [Rust Workspace Inventory](../README.md)
