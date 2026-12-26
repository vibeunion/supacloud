# supacloud-runtime-core (`crates/runtime-core`)

Shared pure-Rust daemon foundation providing bounded `deadpool-postgres` pools, `moka` tenant/JWK caches, WebCrypto/ring JWT & AEAD security, `governor` GCRA rate limiting, SSRF CIDR guards, UDS/TCP listeners, Prometheus metrics, and structured shutdown.

## Responsibilities & Invariants

- Centralizes SSRF private-IP/CIDR blocking (`ssrf.rs`), constant-time HMAC/AEAD/JWT verification (`jwt.rs`, `security.rs`), Unix Domain Socket transport (`uds.rs`), and `CancellationToken` + `TaskTracker` graceful drain (`lifecycle.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-runtime-core`
- **Targets**: Library (`supacloud_runtime_core`)
- **Internal Workspace Dependencies**: None (leaf foundation crate)
- **Source Modules**: `src/edge_guard.rs`, `src/jwt.rs`, `src/lib.rs`, `src/lifecycle.rs`, `src/observability.rs`, `src/pg_pool.rs`, `src/process.rs`, `src/proxy_stream.rs`, `src/rate_limit.rs`, `src/security.rs`, `src/ssrf.rs`, `src/uds.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-runtime-core --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-runtime-core --locked
```

## Related Specifications

[Rust Workspace Overview](../README.md) · [Rust Workspace Inventory](../README.md)
