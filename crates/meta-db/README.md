# supacloud-meta-db (`crates/meta-db`)

Control-plane PostgreSQL 18/19 metadata schema bootstrap (`init-db`), AES-256-GCM secret encryption, Studio/CLI session store, collaborator RBAC, and tamper-evident audit chain.

## Responsibilities & Invariants

- Owns embedded control-plane SQL schemas (`embedded_schemas.rs`), including the platform bootstrap command ledger `supacloud_commands.receipts` (kept strictly separate from tenant application `execution_receipts`).
- Provides envelope/AES-256-GCM encryption (`crypto.rs`) for project secrets, dynamic platform settings, CSRF-guarded Web Console sessions (`studio_session.rs`), and hash-chained audit records (`audit.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-meta-db`
- **Targets**: Library (`supacloud_meta_db`)
- **Internal Workspace Dependencies**: `supacloud-contracts`, `supacloud-runtime-core`
- **Source Modules**: `src/audit.rs`, `src/auth.rs`, `src/crypto.rs`, `src/embedded_schemas.rs`, `src/init_db.rs`, `src/lib.rs`, `src/projects.rs`, `src/rbac.rs`, `src/schema_sql.rs`, `src/studio_session.rs`, `src/vertical_configs.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-meta-db --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-meta-db --locked
```

## Related Specifications

[PostgreSQL Database Contract & Two-Ledger Boundary](../../docs/architecture/database-contract.md) · [Rust Workspace Inventory](../README.md)
