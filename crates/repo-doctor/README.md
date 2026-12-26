# supacloud-repo-doctor (`crates/repo-doctor`)

Native Rust monorepo governance verifier (`supacloud-doctor`), topological npm release DAG planner, and high-concurrency async HTTP benchmark load generator.

## Responsibilities & Invariants

- Audits workspace package/crate dependency boundaries, Rust source file line caps, ESM export contracts (`workspace_checks.rs`, `extended_gates.rs`), and release publish plans (`release_and_loadgen.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-repo-doctor`
- **Targets**: Library (`supacloud_repo_doctor`) + Binary (`supacloud-doctor`)
- **Internal Workspace Dependencies**: None (leaf foundation crate)
- **Source Modules**: `src/extended_gates.rs`, `src/lib.rs`, `src/main.rs`, `src/release_and_loadgen.rs`, `src/workspace_checks.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-repo-doctor --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-repo-doctor --locked
```

## Related Specifications

[Rust Workspace Overview](../README.md) · [Framework Performance Benchmark](../../docs/framework-performance-benchmark.zh-CN.md) · [Rust Workspace Inventory](../README.md)
