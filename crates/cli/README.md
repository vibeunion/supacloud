# supacloud-cli (`crates/cli`)

Zero-Node static Rust project-scoped developer CLI (`supacloud-cli`) and local Model Context Protocol (MCP) JSON-RPC 2.0 server.

## Responsibilities & Invariants

- Provides high-speed native execution for project inspection, JSONC context packs (`jsonc_context.rs`), schema/model pull (`model_pull.rs`), toolchain resolution (`toolchain.rs`), and stdio MCP serving (`cli_mcp.rs`).
- Pairs with `supacloud-db-governance` for instant offline SQL AST impact analysis and RLS verification, and embeds into `supacloud-platformd` (`role-clis`).

## Crate Metadata

- **Cargo Package**: `supacloud-cli`
- **Targets**: Library (`supacloud_cli`) + Binary (`supacloud-cli`)
- **Internal Workspace Dependencies**: `supacloud-contracts`, `supacloud-db-governance`
- **Source Modules**: `src/cli_mcp.rs`, `src/jsonc_context.rs`, `src/lib.rs`, `src/main.rs`, `src/model_pull.rs`, `src/toolchain.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-cli --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-cli --locked
```

## Related Specifications

[Unified CLI & MCP Reference](../../docs/cli-guide.md) · [Vibecoding Golden Paths](../../docs/vibecoding-golden-paths.md) · [Rust Workspace Inventory](../README.md)
