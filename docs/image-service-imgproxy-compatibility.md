# Object Storage, Project-Scoped S3 & Pure-Rust Media Service Reference

[English](image-service-imgproxy-compatibility.md) | [简体中文](image-service-imgproxy-compatibility.zh-CN.md)

SupaCloud implements object storage, TUS 1.0.0 resumable uploads, vector buckets, imgproxy-compatible image transformations, PDF/video frame rasterization, and Office document conversion entirely inside the pure-Rust data plane (`crates/data-gateway`, `crates/dataplane-core`, `crates/image-gateway`, `crates/image-core`, `crates/pdf-helper`, and `crates/office-converter`).

## 1. Storage Data Plane & Protocol Endpoints

All `/storage/v1/*` traffic routes directly from Pingap to `supacloud-data-gateway` (`127.0.0.1:9112`), bypassing the control-plane HTTP listener:

| Endpoint Path | Responsibility & Security Contract |
| --- | --- |
| `POST/GET/PUT/DELETE /storage/v1/bucket/*` | Logical bucket lifecycle strictly bound to the tenant's `storage.buckets` table and PostgreSQL RLS |
| `POST/PUT/GET/DELETE /storage/v1/object/{bucket}/{*path}` | Standard object upload, download, move, copy, and batch delete; registers compensating physical object cleanup automatically if metadata commit fails |
| `POST /storage/v1/object/upload/sign/{bucket}/{*path}` | Issues single-use atomic signed upload tokens consumed atomically before streaming request bytes to prevent concurrent replay |
| `POST/PATCH/HEAD /storage/v1/upload/resumable/*` | TUS 1.0.0 resumable upload protocol with chunk checksum verification, offset resumption, and per-tenant quota guards (default `1 GiB` ceiling, configurable per project) |
| `POST /storage/v1/vector/*` | Structured Vector Buckets ingestion (`PutVectors`) and nearest-neighbor retrieval endpoints |
| `GET /storage/v1/render/image/{public\|authenticated\|sign}/{bucket}/{*path}` | Delegates to `supacloud-image-gateway` for bounded resizing, cropping, transcoding, watermarking, and ICC/HDR color processing |
| `GET /storage/v1/render/pdf/{public\|authenticated\|sign}/{bucket}/{*path}` | Single-page PDF rasterization (`?page=1&dpi=150&format=webp&maxWidth=1024`) |
| `GET /storage/v1/render/pdf/pages/{public\|authenticated\|sign}/{bucket}/{*path}` | Bounded multi-page PDF range rendering (`?pages=1-4&dpi=150&format=webp`) |
| `GET /storage/v1/render/pdf/meta/{public\|authenticated\|sign}/{bucket}/{*path}` | Extracts structured PDF page counts and page dimensions |
| `POST /internal/v1/storage/security/{validate-key,sigv4/verify,multipart/etag,media/inspect}` | Internal object-key path-traversal guard, AWS SigV4 verification, multipart ETag checking, and magic-byte media sniffing |

## 2. Project-Scoped External S3 Bindings (Zero-Fallback Isolation Contract)

Every project resolves to a single deterministic physical storage backend keyed by verified `projectRef`:

1. **Unbound projects**: Use the platform default storage driver (PostgreSQL-backed JuiceFS or host-local tenant directories protected by `cap-std` `O_NOFOLLOW`), preserving standard logical bucket and object-key layout.
2. **External S3-bound projects**: Operators configure a project-dedicated `endpoint`, region, AES-256-GCM encrypted credentials, physical bucket, and root prefix via `supacloud-admin` or Web Console. Every logical bucket in that project routes through an immutable per-operation client bound to that backend.
3. **Fail-closed error handling**: When a bound S3 backend is unreachable, fails authentication, or is disabled, `data-gateway` returns an explicit failure and **never falls back to shared platform storage**. Migrating an existing project onto external S3 requires a quiesced window with object inventory, SHA-256 verification, and atomic metadata cutover.

### Compile-Time Storage Governance (`SC4046` & `SC4047`)

Declaring `storageBuckets` in `supacloud.config.ts` causes `@supacloud/compiler` to emit `generated/storage-buckets.ts` (`buildBucketObjectPath`, `assertBucketUploadAllowed`, and `STORAGE_BUCKET_RLS_SQL`):

```ts
export default defineSupacloudConfig({
  storageBuckets: {
    invoices: {
      public: false,
      fileSizeLimit: 10 * 1024 * 1024,
      allowedMimeTypes: ["application/pdf", "image/webp", "image/png"],
      rls: { read: "authenticated", write: "authenticated" },
    },
  },
});
```

- **`SC4046` (`transactional-command-external-storage-write`)**: Rejects direct external object-storage writes inside a database-transactional `@Command` (stage temporary uploads first or dispatch via post-commit Outbox workers) so rolled-back transactions never leak orphan objects.
- **`SC4047` (`unprotected-storage-bucket`)**: Rejects buckets missing explicit RLS declarations or module `@InfraResource({ kind: "bucket" })` ownership, while `SC4230` governance ratchets block accidental `public: true` relaxations or size-limit increases.

## 3. `supacloud-image-gateway` & imgproxy Operator Matrix

`crates/image-gateway` links `crates/image-core` (pure-Rust raster pipeline with `icc`, `pdf`, and `c2pa` enabled by default), supporting `jpeg`, `png`, `webp`, `avif`, `gif`, `bmp`, `tiff`, and `ico` inputs and outputs.

### Supported imgproxy URL Operators

| Category | URL Operator Names (Full / Short) | Behavior & Parameters |
| --- | --- | --- |
| Resize & Dimensions | `resize` (`rs`), `size` (`s`), `resizing_type` (`rt`: `fit`\|`fill`\|`force`\|`auto`), `width` (`w`), `height` (`h`), `min-width` (`mw`), `min-height` (`mh`) | Scales to target dimensions and fit mode; supports `resizing_algorithm` (`ra`: `nearest`\|`linear`\|`cubic`\|`lanczos2`\|`lanczos3`) |
| DPR & Canvas Extension | `dpr`, `zoom` (`z`), `enlarge` (`el`), `extend` (`ex`), `extend_aspect_ratio` (`exar`), `padding` (`pd`), `background` (`bg`), `background_alpha` (`bga`) | Retina DPR scaling, small-image enlargement guard, aspect-ratio canvas padding, and solid/alpha background fill |
| Cropping & Geometry | `crop` (`c`), `crop_aspect_ratio` (`car`), `gravity` (`g`), `objects_position` (`op`), `trim` (`t`), `auto_rotate` (`ar`), `rotate` (`rot`), `flip` (`fl`) | Focal/gravity cropping, border whitespace trimming, EXIF auto-orientation, 90-degree rotations, and horizontal/vertical flips |
| Color, HDR & ICC | `adjust` (`a`), `brightness` (`br`), `contrast` (`co`), `saturation` (`sa`), `hue`, `modulate`, `monochrome` (`mc`), `duotone` (`dt`), `colorize` (`col`), `gradient` (`gr`), `bitdepth`, `preserve_hdr` (`ph`), `strip_color_profile` (`scp`), `color_profile` (`cp`/`icc`) | Pure-Rust ICC profile conversion via `moxcms` plus Apple HDR tone-mapping and preservation controls |
| Filters & Redaction | `blur` (`bl`), `sharpen` (`sh`), `unsharp_masking` (`ush`), `pixelate` (`pix`), `blur_areas` (`ba`), `progressive_blur` (`pbl`) | Gaussian blur, sharpening, pixelation mosaics, and rectangular region privacy redaction |
| Watermarks & C2PA Provenance | `watermark` (`wm`), `watermark_url` (`wmu`), `watermark_text` (`wmt`), `watermark_size` (`wms`), `watermark_rotate` (`wmr`), `watermark_shadow` (`wmsh`), `strip_metadata` (`sm`), `keep_copyright` (`kcr`) | Image/text watermark compositing, EXIF stripping, and C2PA JUMBF (PNG `caBX`, JPEG `APP11`, WebP) provenance inspection |
| Quality & Format Controls | `quality` (`q`), `format_quality` (`fq`), `autoquality` (`aq`), `dpi`, `enforce_thumbnail` (`eth`) | Per-format quality floors/ceilings and automatic perceptual quality convergence |
| Candle Vision Operators (Opt-In) | `crop_objects` (`c_obj`), `blur_detections` (`bd`), `draw_detections` (`dd`) | Object-aware smart crop, automatic privacy blurring, and bounding-box rendering when built with `--features candle` and operator-mounted `.safetensors` weights |

### Pure-Rust `candle` Vision Feature (Zero ONNX Runtime / Zero glibc Coupling)

Default Linux release binaries bundle no third-party neural weights and ship as pure static musl CPU executables. Building with `bash scripts/build_supacloud_image.sh --candle` and mounting operator-supplied `.safetensors` weights enables native vision inference (with optional `cuda` or `metal` acceleration):

- **Object Detection**: `YOLOv8` (`yolov8n/s/m/l/x`, compatible with `lmz/candle-yolo-v8` `.safetensors` layouts);
- **Image Classification**: `ResNet` (`resnet18/34/50/101/152`) and `ConvNeXt` (`convnext-atto` through `convnext-huge`, including v1 and v2 GRN).

### Compile-Time Image Preset Governance (`SC4050` & `SC4244`)

Configuring `imagePresets` in `supacloud.config.ts` generates `generated/image-presets.ts` (`buildPresetImageQuery`, `buildPresetImageRenderUrl`), validates dimensions, formats, and watermark settings statically (`SC4050`), ratchets mandatory watermark policies (`SC4230`), and blocks synchronous Edge Functions from bundling native `sharp`/`ffmpeg` binaries or returning unbounded Base64 image payloads (`SC4244`).

## 4. PDF Rasterization, Video Keyframes & Office Document Conversion

When project rate limits are active, Pingap automatically attaches a dedicated `media_heavy` rate-limit tier (`20/s`, `300/m`, `5000/h`) to `/storage/v1/render/pdf/*` and `/storage/v1/render/video/*`:

- **Dual PDF Rendering Engines**: `image-core` embeds the pure-Rust `hayro` PDF rasterizer by default (zero external shared-library dependencies); deployments requiring complex CJK font or digital-seal fidelity can optionally enable the dynamic `pdfium` adapter or dedicated `supacloud-pdf-helper` (`crates/pdf-helper`). Clients construct document-scoped (`scope=pdf`) or page-scoped signed URLs via `@supacloud/js` `supacloud.storage.pdf`.
- **Video Metadata & Frame Extraction**: `image-gateway` exposes bounded internal `/media/video/{meta,frame,frames}` endpoints guarded by execution timeouts and memory ceilings.
- **Office & OpenXML Conversion**: Optional `supacloud-office-converter` (`crates/office-converter`) executes DOCX / XLSX / PPTX to PDF preview rendering and OpenXML template merging inside an isolated scratch directory with page/byte caps (paired with `@supacloud/js/office` contracts that automatically strip ZModel `@pii.*` columns).
