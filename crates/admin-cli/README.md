# supacloud-admin-cli (`crates/admin-cli`)

Zero-Node, zero-`libssh2` static Rust platform administration CLI (`supacloud-admin`) and local operator MCP stdio server for SupaCloud.

## Responsibilities & Invariants

- Executes multi-tenant project bootstrap, Pingap gateway route/rate-limit updates, dynamic encrypted platform settings, service control, backup triggers, and disk-watermark GC over HTTPS Admin API without host SSH.
- Implements the break-glass `ssh` transport (`ssh_transport.rs`) and workstation-verified upgrade staging (`upgrade_bundle.rs`), verifying `SUPACLOUD-RELEASE.json`, SHA-256 digests, and SLSA/Ed25519 provenance before atomic SFTP upload.
- Embeds into `supacloud-platformd` under the `role-clis` personality and compiles standalone as `supacloud-admin`.

## Crate Metadata

- **Cargo Package**: `supacloud-admin-cli`
- **Targets**: Library (`supacloud_admin_cli`) + Binary (`supacloud-admin`)
- **Internal Workspace Dependencies**: `supacloud-contracts`
- **Source Modules**: `src/cli.rs`, `src/lib.rs`, `src/main.rs`, `src/ops_workflows.rs`, `src/ssh_transport.rs`, `src/stores.rs`, `src/upgrade_bundle.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-admin-cli --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-admin-cli --locked
```

## Related Specifications

[Unified CLI & MCP Reference](../../docs/cli-guide.md) · [Platform Installation & Operations](../../docs/platform-operations.md) · [Rust Workspace Inventory](../README.md)
