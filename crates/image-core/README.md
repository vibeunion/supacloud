# SupaCloud Image Core

This crate provides the core in-process media, pixel, ICC, C2PA, PDFium, and optional Candle vision building blocks consumed by the standalone Rust `supacloud-image-gateway` (`crates/image-gateway`) HTTP service.

The default build contains the bounded raster pipeline and pixel operators (`pixels.rs`). Heavy media runtimes are explicit Cargo features enabled by `crates/image-gateway` (`icc`, `pdf`, `c2pa`, and opt-in `candle`):

The raster contract accepts and emits `jpeg`, `png`, `webp`, `avif`, `gif`, `bmp`, `tiff`, and `ico`. BMP and TIFF are decoded, resized, and transcoded through the same pipeline as the other raster formats.

```text
pdf    -> hayro pure-Rust adapter (default)
pdfium -> optional pdfium dynamic FFI adapter (libpdfium loaded at runtime)
candle -> candle pure-Rust safetensors adapter (YOLOv8 + ResNet/ConvNeXt; optional cuda/metal)
c2pa   -> c2pa JUMBF container adapter (PNG caBX, JPEG APP11, WebP C2PA)
icc    -> moxcms adapter (ICC extraction & color-space transform)
napi   -> optional legacy Node/Bun N-API exports
```

## Building `supacloud-image`

`crates/image-gateway` links `supacloud-image-core` directly in-process with `icc`, `pdf`, and `c2pa` enabled:

```sh
bash scripts/build_supacloud_image.sh
```

## Optional Candle vision adapter (`--features candle`)

Object detection and classification are intentionally excluded from the default build. To include pure-Rust Candle `.safetensors` inference in `supacloud-image`, build with:

```sh
bash scripts/build_supacloud_image.sh --candle
```

Built-in architectures (only `.safetensors` weights are supported):
- Detection: `YOLOv8` (`yolov8n/s/m/l/x`, weight-compatible with HuggingFace `lmz/candle-yolo-v8` `.safetensors`).
- Classification: `ResNet` (`resnet18/34/50/101/152`) and `ConvNeXt` (`convnext-{atto..huge}`, v1 and v2 GRN).

Optional accelerator features `cuda` and `metal` are available for GPU builds; default Linux releases stay zero-glibc static musl CPU. No model or label file is bundled by SupaCloud.
