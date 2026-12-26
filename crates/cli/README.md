# supacloud-cli (`crates/cli`)

Zero-Node static Rust project-scoped developer CLI (`supacloud-cli`) and local Model Context Protocol (MCP) JSON-RPC 2.0 server. Used by default by `@supacloud/cli` and `supacloudctl cli` whenever the native binary is present (`SUPACLOUD_FORCE_LEGACY=true` restores the legacy TypeScript CLI path).

## Responsibilities & Invariants

- Executes project context/auth/policy guards (`jsonc_context.rs`), Management API resources (`control_plane.rs`: `project`, `logs`/`tail`, `secrets`, `gateway`, `storage`, `scheduled_functions`, `frontend`, `auth`, `oauth_clients`, `queue`, `branch`, `task_events`, `database`, `supabase`), native `supacloud.json`-driven `supacloud deploy` static frontend build & CAS blob release activation (`frontend_deploy.rs`), Release Saga v2 / Edge Functions (`--prebundled-path`, `--auto-cas`, `--verify-jwt`) / SSH-free `remote-dev` / `workspace plan` / `lite` forwarding (`release_ops.rs`), model pull (`model_pull.rs`), toolchain scaffolds (`toolchain.rs`), and stdio MCP serving (`cli_mcp.rs`, including `supacloud://project/ai-digest` and `app_compiler_check`).
- Delegates `supacloud app *` compiler commands and `edge_functions deploy --path` bundling (`compiler_bridge.rs`) to project-local or workspace `@supacloud/compiler` (`supacloud-compiler`), with zero-Node Rust fallbacks for `app init` (`minimal`), `app generate --kind slice|job`, `app graduate`, and `app verify`.
- Pairs with `supacloud-db-governance` for instant offline SQL AST impact analysis and RLS verification, and embeds into `supacloud-platformd` (`role-clis`).

## Crate Metadata

- **Cargo Package**: `supacloud-cli`
- **Targets**: Library (`supacloud_cli`) + Binary (`supacloud-cli`)
- **Internal Workspace Dependencies**: `supacloud-contracts`, `supacloud-db-governance`
- **Source Modules**: `src/cli_mcp.rs`, `src/compiler_bridge.rs`, `src/control_plane.rs`, `src/frontend_deploy.rs`, `src/frontend_deploy_tests.rs`, `src/jsonc_context.rs`, `src/lib.rs`, `src/main.rs`, `src/model_pull.rs`, `src/release_ops.rs`, `src/toolchain.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-cli --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-cli --locked
```

## Related Specifications

[Unified CLI & MCP Reference](../../docs/cli-guide.md) · [Vibecoding Golden Paths](../../docs/vibecoding-golden-paths.md) · [Rust Workspace Inventory](../README.md)
