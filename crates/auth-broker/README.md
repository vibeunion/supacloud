# supacloud-auth-broker (`crates/auth-broker`)

Authentication broker, Abyss OIDC federation bridge, native WeChat Mini-Program adapter, and external OTP/SMS provider abstractions for SupaCloud control-plane and Zero-Fork multi-realm FerrisKey `v0.10.x` OIDC.

## Responsibilities & Invariants

- Implements the zero-fork Abyss OIDC federation bridge (`/auth/v1/bridge/oidc/{provider}/*` for WeChat Web/MP, Alipay, DingTalk, WeCom, and Feishu), native WeChat Mini-Program login (`POST /auth/v1/wechat/miniprogram`), and Tencent Cloud SMS OTP dispatch (`tencent_sms`) via RFC 8693 Token Exchange.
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
