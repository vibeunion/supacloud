# supacloud-pdf-helper (`crates/pdf-helper`)

Isolated Rust PDF inspection, text extraction, page manipulation, watermarking, and pure-Rust `hayro` thumbnail rendering CLI & library (`supacloud-pdf-helper`).

## Responsibilities & Invariants

- Executes bounded page-count, metadata, text extraction, watermarking (`watermark.rs`), and rasterization (`render.rs`) operations out-of-process with strict memory and page-dimension limits.

## Crate Metadata

- **Cargo Package**: `supacloud-pdf-helper`
- **Targets**: Library (`supacloud_pdf_helper`) + Binary (`supacloud-pdf-helper`)
- **Internal Workspace Dependencies**: None (leaf foundation crate)
- **Source Modules**: `src/lib.rs`, `src/main.rs`, `src/ops.rs`, `src/pages.rs`, `src/render.rs`, `src/watermark.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-pdf-helper --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-pdf-helper --locked
```

## Related Specifications

[Storage & Media Service Guide](../../docs/image-service-imgproxy-compatibility.zh-CN.md) · [Rust Workspace Inventory](../README.md)
