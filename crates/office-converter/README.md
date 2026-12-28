# supacloud-office-converter (`crates/office-converter`)

Sandboxed pure-Rust (`#![forbid(unsafe_code)]`) legacy Office-to-OOXML document converter and OpenXML helper library & CLIs (`supacloud-office-converter`, `supacloud-openxml-helper`).

## Responsibilities & Invariants

- Provides bounded, zero-shell document format normalization and typed OpenXML report/template rendering (`template.rs`) plus full `.docx`/`.xlsx`/`.pptx` fill, validation, sanitization (macro stripping), extraction, and `.xlsx` export (`openxml/*`).

## Crate Metadata

- **Cargo Package**: `supacloud-office-converter`
- **Targets**: Library (`supacloud_office_converter`) + Binaries (`supacloud-office-converter`, `supacloud-openxml-helper`)
- **Internal Workspace Dependencies**: None (leaf foundation crate)
- **Source Modules**: `src/lib.rs`, `src/main.rs`, `src/bin/supacloud-openxml-helper.rs`, `src/template.rs`, `src/openxml/*`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-office-converter --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-office-converter --locked
```

## Related Specifications

[Storage & Media Service Guide](../../docs/image-service-imgproxy-compatibility.zh-CN.md) · [Rust Workspace Inventory](../README.md)
