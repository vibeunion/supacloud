# supacloud-image-gateway (`crates/image-gateway`)

Standalone pure-Rust image transformation, PDF page rasterization, ICC color-managed, C2PA-preserving, and imgproxy-compatible media gateway (`supacloud-image`).

## Responsibilities & Invariants

- Implements signed imgproxy URL compatibility (`IMGPROXY_KEY` / `IMGPROXY_SALT`), source allowlists, animated WebP/GIF/AVIF transforms, HDR tone mapping (`hdr.rs`), and pure-Rust `hayro` PDF rendering built on `supacloud-image-core`.
- Supports opt-in pure-Rust `candle` `.safetensors` smart-crop object detection and classification models without C++ ONNX Runtime `glibc` coupling.

## Crate Metadata

- **Cargo Package**: `supacloud-image-gateway`
- **Targets**: Library (`supacloud_image_gateway`) + Binary (`supacloud-image`)
- **Internal Workspace Dependencies**: `supacloud-image-core`, `supacloud-runtime-core`
- **Source Modules**: `src/animation.rs`, `src/cache.rs`, `src/config.rs`, `src/detections.rs`, `src/dssim.rs`, `src/engine`, `src/error.rs`, `src/hdr.rs`, `src/imgproxy`, `src/info_meta.rs`, `src/lib.rs`, `src/main.rs`, `src/media.rs`, `src/metadata.rs`, `src/metrics.rs`, `src/parser.rs`, `src/server.rs`, `src/types.rs`, `src/watermark.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-image-gateway --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-image-gateway --locked
```

## Related Specifications

[Storage & Pure-Rust Candle Media Service](../../docs/image-service-imgproxy-compatibility.zh-CN.md) · [Rust Workspace Inventory](../README.md)
