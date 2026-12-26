# supacloud-fs-authority (`crates/fs-authority`)

Capability-confined (`cap-std` / `rustix` `openat2`), symlink-rejecting (`O_NOFOLLOW`), `fsync`-durable atomic CAS release authority and generation pointer store.

## Responsibilities & Invariants

- Prevents path traversal and TOCTOU symlink swaps across immutable Function bundles, Pages static archives, `<ref>_postrust.current` runtime pointers, and signed `data-plane-snapshot.json` files (`authority.rs`, `safe_fs.rs`).
- Commits every authority pointer transition via temp-inode write + file `fsync` + atomic `rename` + parent-directory `fsync`, paired with bounded generation retention GC (`function_retention.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-fs-authority`
- **Targets**: Library (`supacloud_fs_authority`)
- **Internal Workspace Dependencies**: `supacloud-contracts`
- **Source Modules**: `src/authority.rs`, `src/function_retention.rs`, `src/lib.rs`, `src/safe_fs.rs`, `src/tenant_env.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-fs-authority --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-fs-authority --locked
```

## Related Specifications

[Rust Autonomous Operations & Release Saga](../../docs/rust-ops-cutover.md) · [Rust Workspace Inventory](../README.md)
