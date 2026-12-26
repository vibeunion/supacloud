# supacloud-auth-broker (`crates/auth-broker`)

Authentication broker and external OTP/SMS provider abstractions for SupaCloud control-plane and GoTrue hooks.

## Responsibilities & Invariants

- Implements Tencent Cloud SMS OTP dispatch (`tencent_sms`), GoTrue `send_sms_hook` HMAC signature verification, and project-scoped SMS provider routing.
- Integrates with `supacloud-meta-db` encrypted secret storage so provider credentials never appear in plaintext logs or project environment exports.

## Crate Metadata

- **Cargo Package**: `supacloud-auth-broker`
- **Targets**: Library (`supacloud_auth_broker`)
- **Internal Workspace Dependencies**: `supacloud-meta-db`
- **Source Modules**: `src/lib.rs`, `src/tencent_sms`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-auth-broker --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-auth-broker --locked
```

## Related Specifications

[Authentication, OAuth 2.1 / OIDC & ReBAC v1.2](../../docs/authorization-boundary.md) · [Rust Workspace Inventory](../README.md)
