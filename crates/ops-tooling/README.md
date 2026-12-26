# supacloud-ops-tooling (`crates/ops-tooling`)

Host operations library powering Ed25519/Sigstore release bundle verification, air-gapped `.run`/`.tar.xz` packaging, Pigsty `samerole` HBA enforcement, `pgBackRest` backup drills, PG major upgrades, and transient-systemd host upgrades.

## Responsibilities & Invariants

- Implements `ensure_pigsty_tenant_hba_rule`, `backup_acceptance.rs`, `host_install_upgrade.rs`, `sigstore_bundle.rs`, `release_manifest.rs`, `branch_clone.rs`, and fault-injection acceptance drills (`fault_drill.rs`).
- Executes offline digest re-verification and transient-systemd unit handoff during SSH-free and break-glass platform upgrades.

## Crate Metadata

- **Cargo Package**: `supacloud-ops-tooling`
- **Targets**: Library (`supacloud_ops_tooling`)
- **Internal Workspace Dependencies**: `supacloud-contracts`, `supacloud-fs-authority`, `supacloud-opsd`
- **Source Modules**: `src/backup_acceptance.rs`, `src/branch_clone.rs`, `src/control_plane_safety.rs`, `src/doctor_health.rs`, `src/fault_drill.rs`, `src/host_install_upgrade.rs`, `src/host_maintenance_cli.rs`, `src/host_upgrade_env.rs`, `src/host_upgrade_exec.rs`, `src/host_upgrade_release.rs`, `src/host_upgrade_web_console.rs`, `src/infra_cli.rs`, `src/lib.rs`, `src/linux_acceptance.rs`, `src/offline_bundle.rs`, `src/offline_bundle_verify.rs`, `src/pg_major_upgrade.rs`, `src/pigsty_hba.rs`, `src/realtime_slot_isolation.rs`, `src/release_manifest.rs`, `src/self_host_env.rs`, `src/sigstore_bundle.rs`, `src/single_node_acceptance.rs`, `src/supacloudctl.rs`, `src/upgrade_lock.rs`, `src/worker_acceptance.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-ops-tooling --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-ops-tooling --locked
```

## Related Specifications

[Platform Installation & Operations](../../docs/platform-operations.md) · [Offline Air-Gap Delivery](../../docs/offline-airgap-delivery.md) · [Rust Workspace Inventory](../README.md)
