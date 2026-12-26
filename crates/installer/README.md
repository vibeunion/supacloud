# supacloud-installer (`crates/installer`)

Safe Rust host installer, `InstallationPlan` executor, systemd/Quadlet unit renderer, PostgreSQL tuning calculator, and transactional configuration switcher (`supacloud-installer`).

## Responsibilities & Invariants

- Generates and reconciles idempotent `InstallationPlan` manifests across `pigsty`, `podman` / `solo`, and `external` database profiles (`install_plan.rs`, `switch_and_units.rs`).
- Computes host-sized PostgreSQL 18/19 memory/WAL parameters (`pg_tune_and_entrypoint.rs`) and writes `0600` root-owned secret files without silently adopting unknown local databases.

## Crate Metadata

- **Cargo Package**: `supacloud-installer`
- **Targets**: Library (`supacloud_installer`) + Binary (`supacloud-installer`)
- **Internal Workspace Dependencies**: None (leaf foundation crate)
- **Source Modules**: `src/install_plan.rs`, `src/lib.rs`, `src/main.rs`, `src/pg_tune_and_entrypoint.rs`, `src/switch_and_units.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-installer --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-installer --locked
```

## Related Specifications

[Deployment Profiles](../../docs/deployment-profiles.md) · [Platform Installation & Operations](../../docs/platform-operations.md) · [Rust Workspace Inventory](../README.md)
