# supacloud-admin-cli (`crates/admin-cli`)

Zero-Node, zero-`libssh2` static Rust platform administration CLI (`supacloud-admin`) and local operator MCP stdio server for SupaCloud. Used by default by `@supacloud/admin` and `supacloudctl admin` whenever the native binary is present (`SUPACLOUD_FORCE_LEGACY=true` restores the legacy TypeScript CLI path).

## Responsibilities & Invariants

- Executes `status`, multi-tenant `project` lifecycle/bootstrap/network-restrictions, dynamic encrypted `platform` settings/GC/backups/upgrades/maintenance, `gateway` routes/TLS, `frontend` deployments/rollbacks, `secrets`, and shell `completion` (`control_plane.rs`) over HTTPS Admin API without host SSH.
- Enforces `SUPACLOUD_READ_ONLY`, production `--yes` / `--confirm-target` guards (`stores.rs`), and credential redaction across HTTP and SSH transport paths (`ssh_transport.rs`: `ping`, `versions`, `doctor`, `diagnose-plan`, `exec`).
- Implements workstation-verified upgrade staging (`upgrade_bundle.rs`), embeds into `supacloud-platformd` under the `role-clis` personality (and `supacloudctl admin`), and compiles standalone as `supacloud-admin`.

## Crate Metadata

- **Cargo Package**: `supacloud-admin-cli`
- **Targets**: Library (`supacloud_admin_cli`) + Binary (`supacloud-admin`)
- **Internal Workspace Dependencies**: `supacloud-contracts`
- **Source Modules**: `src/cli.rs`, `src/control_plane.rs`, `src/lib.rs`, `src/main.rs`, `src/ops_workflows.rs`, `src/ssh_transport.rs`, `src/stores.rs`, `src/upgrade_bundle.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-admin-cli --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-admin-cli --locked
```

## Related Specifications

[Unified CLI & MCP Reference](../../docs/cli-guide.md) · [Platform Installation & Operations](../../docs/platform-operations.md) · [Rust Workspace Inventory](../README.md)
