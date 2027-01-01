# supacloud-opsd (`crates/opsd`)

Autonomous Rust control-plane Release Saga v2 orchestrator (`127.0.0.1:9110`), 3-Tier Postrust Schema Reload Gate, Stage-2 AOT binary derivation daemon, and scheduled backup/GC reconciler.

## Responsibilities & Invariants

- Executes fenced `supacloud.release-control.v2` Sagas (`project_mutations` monotonic leases), 3-Tier Postrust Schema Reload verification, Canary 5xx SLO checks, and reverse-topological Auto-CAS Rollback (`Schedules -> Frontend -> Functions`).
- Owns Stage-2 node-local application binary derivation (`stage2_derivation.rs`, `application_release.rs`, `application_runtime.rs`) for `js-bundle` and shared-runtime `native-aot` (`bundle/index.aot.ts` via `--no-compile-runtime` + `--aot-program-file`), cross-verifying `bundle/aot.json` on release import and caching verified artifacts in `/var/supacloud/application-derived-cache`.

## Crate Metadata

- **Cargo Package**: `supacloud-opsd`
- **Targets**: Library (`supacloud_opsd`) + Binary (`supacloud-opsd`)
- **Internal Workspace Dependencies**: `supacloud-contracts`, `supacloud-fs-authority`, `supacloud-runtime-core`
- **Source Modules**: `src/application_lifecycle.rs`, `src/application_release.rs`, `src/application_runtime.rs`, `src/auto_ops.rs`, `src/control_reconcilers.rs`, `src/dataplane_runtime.rs`, `src/entry.rs`, `src/frontend_activation.rs`, `src/frontend_archive_cutover.rs`, `src/frontend_release.rs`, `src/lib.rs`, `src/main.rs`, `src/mutation_store.rs`, `src/platform_backup.rs`, `src/platform_maintenance.rs`, `src/postrust_attestation.rs`, `src/postrust_gate.rs`, `src/postrust_watchdog.rs`, `src/privileged_helpers.rs`, `src/process_identity.rs`, `src/process_supervisor.rs`, `src/release_routes.rs`, `src/runtime_routes.rs`, `src/saga_engine.rs`, `src/server.rs`, `src/stage2_derivation.rs`, `src/sveltekit_runtime.rs`, `src/systemd_broker.rs`, `src/systemd_templates.rs`, `src/tar_zst.rs`, `src/tenant_runtime.rs`, `src/tenant_runtime_env.rs`, `src/tenant_runtime_sql.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-opsd --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-opsd --locked
```

## Related Specifications

[Rust Autonomous Operations & Release Saga](../../docs/rust-ops-cutover.md) · [Two-Mode PublishAot Governance](../../docs/architecture/tiered-aot-governance.md) · [Rust Workspace Inventory](../README.md)
