# supacloud-standalone (`crates/standalone`)

Self-contained single-file pure-Rust single-project SupaCloud runtime (`supacloud-standalone`) bundling Unix-socket PostgreSQL 18/19, Postrust/GraphQL, loopback OAuth 2.1 / OIDC `dev_auth`, Storage/TUS/Image transforms, Rust Realtime, `/_studio`, and embedded `SCR1` BunJS Edge Worker.

## Responsibilities & Invariants

- Runs PostgreSQL over a private `0700` Unix Domain Socket (`listen_addresses=''`, `pg_engine.rs`) with project state stored under `.supacloud/`, requiring zero Docker, Pigsty, or system `bun` installation on the host.
- Powers per-worktree Vibecoding developer/agent loops (`start`, `stop`, `status`, `keys`, `migrate`) and bounded single-project deployments (`dev_auth.rs`, `worker_host.rs`, `storage_local.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-standalone`
- **Targets**: Library (`supacloud_standalone`) + Binary (`supacloud-standalone`)
- **Internal Workspace Dependencies**: `supacloud-contracts`, `supacloud-dataplane-core`, `supacloud-db-governance`, `supacloud-fs-authority`, `supacloud-realtime-gateway`, `supacloud-runtime-core`
- **Source Modules**: `src/bg_tasks.rs`, `src/cli.rs`, `src/dev_auth.rs`, `src/embedded_runtime.rs`, `src/gotrue_host.rs`, `src/image_transform.rs`, `src/lib.rs`, `src/main.rs`, `src/pg_engine.rs`, `src/project_state.rs`, `src/rest_plane.rs`, `src/router.rs`, `src/storage_local.rs`, `src/storage_tus_sign.rs`, `src/worker_host.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-standalone --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-standalone --locked
```

## Related Specifications

[README Standalone Quickstart](../../README.md#supacloud-lite) · [Vibecoding Golden Paths](../../docs/vibecoding-golden-paths.md) · [Rust Workspace Inventory](../README.md)
