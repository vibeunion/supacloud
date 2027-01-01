# supacloud-pingap-edge (`crates/pingap-edge`)

Managed Pingap HTTP/TLS ingress gateway library compiling project route tables, per-category rate limits, On-Demand TLS, and SupaCloud Pages `file_server` plugins.

## Responsibilities & Invariants

- Reconciles authoritative project origins, custom domains, `zstd`/`gzip` precompression, `.avif`/`.webp` content-negotiated sidecars (`static_release_plugin.rs`), and per-project GCRA rate limits (`admin_plugin.rs`, `compiler/`).
- Resolves headerless custom domains and distributed CAS-synced ACME/TLS assets, routing REST/GraphQL to tenant Postrust (`:310x`), Auth (`/auth/v1/*` & `/realms/{ref}/*`) to shared multi-realm FerrisKey (`:3333`) & `auth-broker`, Realtime to pure-Rust `pgoutput` `supacloud-realtime-gateway` (`:4000`), and Functions/Storage to `supacloud-data-gateway` (`:9112`).

## Crate Metadata

- **Cargo Package**: `supacloud-pingap-edge`
- **Targets**: Library (`supacloud_pingap_edge`)
- **Internal Workspace Dependencies**: `supacloud-contracts`, `supacloud-dataplane-core`, `supacloud-fs-authority`
- **Source Modules**: `src/admin_plugin.rs`, `src/compat_plugin.rs`, `src/compiler`, `src/control_plane.rs`, `src/invariants.rs`, `src/lib.rs`, `src/providers.rs`, `src/state_store.rs`, `src/static_release_plugin.rs`, `src/truth_source.rs`, `src/world.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-pingap-edge --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-pingap-edge --locked
```

## Related Specifications

[Frontend Static Hosting](../../docs/frontend-hosting.md) · [Multi-Tenant Architecture](../../docs/architecture-multi-tenant.md) · [Rust Workspace Inventory](../README.md)
