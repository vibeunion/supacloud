# SupaCloud Image Core

This crate provides the core in-process media, pixel, ICC, C2PA, PDFium, and optional ONNX building blocks consumed by the standalone Rust `supacloud-image-gateway` (`crates/image-gateway`) HTTP service.

The default build contains the bounded raster pipeline and pixel operators (`pixels.rs`). Heavy media runtimes are explicit Cargo features enabled by `crates/image-gateway` (`icc`, `pdf`, `c2pa`, and opt-in `onnx`):

The raster contract accepts and emits `jpeg`, `png`, `webp`, `avif`, `gif`, `bmp`, `tiff`, and `ico`. BMP and TIFF are decoded, resized, and transcoded through the same pipeline as the other raster formats.

```text
pdf  -> pdfium dynamic FFI adapter (libpdfium loaded at runtime)
onnx -> ort adapter (opt-in)
c2pa -> c2pa JUMBF container adapter (PNG caBX, JPEG APP11, WebP C2PA)
icc  -> moxcms adapter (ICC extraction & color-space transform)
napi -> optional legacy Node/Bun N-API exports
```

## Building `supacloud-image`

`crates/image-gateway` links `supacloud-image-core` directly in-process with `icc`, `pdf`, and `c2pa` enabled:

```sh
bash scripts/build_supacloud_image.sh
```

## Optional ONNX adapter

ONNX is intentionally excluded from the default build. To include ONNX object detection and classification in `supacloud-image`, build with:

```sh
bash scripts/build_supacloud_image.sh --onnx
```

The adapter expects image tensors in `NCHW` RGB float format, normalized to `0..1`. Detection models must return rows of `[x1, y1, x2, y2, score, class_id]`; classification models must return pairs of `[class_id, score]`. Detection coordinates are converted back to source image pixels and clipped to the image bounds. No model or label file is bundled by SupaCloud.
