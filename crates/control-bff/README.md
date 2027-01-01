# supacloud-control-bff (`crates/control-bff`)

Native Rust Axum control-plane BFF router managing organizations, multi-tenant project lifecycle, collaborator RBAC, SQL Studio, Auth/Functions/Applications release endpoints, and Pingap reconciliation.

## Responsibilities & Invariants

- Owns project provisioning (`supa_<ref>` database isolation with default `pgvector`), Zero-Fork FerrisKey `v0.10.x` multi-realm OIDC & HMAC-SHA256 webhook user-projection sync, `PeerMesh` + PG 19 CAS cluster coordination, `sqlparser`-guarded SQL Studio execution (`database_sql.rs`), and Edge Function / Application release orchestration (`project_functions`, `project_applications`).
- Exposes Stage-2 application `delivery_tier` (`js-bundle`, `native-aot`, `auto`) selection and delegates fenced mutations to `supacloud-opsd`.

## Crate Metadata

- **Cargo Package**: `supacloud-control-bff`
- **Targets**: Library (`supacloud_control_bff`)
- **Internal Workspace Dependencies**: `supacloud-auth-broker`, `supacloud-contracts`, `supacloud-fs-authority`, `supacloud-meta-db`, `supacloud-runtime-core`
- **Source Modules**: `src/auth_and_dataplane_compat.rs`, `src/auth_and_functions.rs`, `src/auth_gateway_broker.rs`, `src/auth_surfaces.rs`, `src/compat_routes.rs`, `src/database_sql.rs`, `src/lib.rs`, `src/orgs_and_projects.rs`, `src/platform_ops.rs`, `src/project_ai_gateway.rs`, `src/project_applications`, `src/project_database_compat.rs`, `src/project_frontend.rs`, `src/project_functions`, `src/project_gateway.rs`, `src/project_lifecycle_compat.rs`, `src/project_migrations.rs`, `src/project_schedules.rs`, `src/project_tasks_queues.rs`, `src/runtime_material.rs`, `src/sql_studio.rs`, `src/state.rs`, `src/system_and_platform.rs`, `src/system_upgrade.rs`, `src/vertical_domains.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-control-bff --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-control-bff --locked
```

## Related Specifications

[Multi-Tenant Control & Data Plane Architecture](../../docs/architecture-multi-tenant.md) · [Two-Mode PublishAot Governance](../../docs/architecture/tiered-aot-governance.md) · [Rust Workspace Inventory](../README.md)
