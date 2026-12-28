# supacloud-office-converter (`crates/office-converter`)

Sandboxed Rust legacy Office-to-OOXML document converter and OpenXML template renderer library & CLI (`supacloud-office-converter`).

## Responsibilities & Invariants

- Provides bounded, zero-shell document format normalization and typed OpenXML report/template rendering (`template.rs`) for optional platform document processing workflows.

## Crate Metadata

- **Cargo Package**: `supacloud-office-converter`
- **Targets**: Library (`supacloud_office_converter`) + Binary (`supacloud-office-converter`)
- **Internal Workspace Dependencies**: None (leaf foundation crate)
- **Source Modules**: `src/lib.rs`, `src/main.rs`, `src/template.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-office-converter --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-office-converter --locked
```

## Related Specifications

[Storage & Media Service Guide](../../docs/image-service-imgproxy-compatibility.zh-CN.md) · [Rust Workspace Inventory](../README.md)
