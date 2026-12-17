# File Size Limits

The optional document-conversion and Lite image-transformation input/output
limits are **500 MiB** by default. This includes the converted PDF output.
Image dimensions and pixel-count limits remain separate protections.

Document conversion environment variables:

```text
SUPACLOUD_DOCUMENT_CONVERSION_MAX_INPUT_BYTES
SUPACLOUD_DOCUMENT_CONVERSION_MAX_OUTPUT_BYTES
```

Both accept positive integer byte counts up to 524288000. Lite image
transformation uses `supabase/config.toml`:

```toml
[storage.image_transformation]
max_input_bytes = "500MiB"
max_output_bytes = "500MiB"
```

The programmatic Lite option is
`storageImageTransformLimits: { maxInputBytes, maxOutputBytes }`.
Both image limits accept 1 through 524288000 bytes. Omitted limits retain the
500 MiB default. Invalid settings fail startup instead of silently falling back.
Limits are captured at construction; restart the worker or Lite runtime after
changing configuration. URL parameters cannot override these operator limits.

These are processing limits, not a universal Storage quota. Storage buckets
still use their configured `file_size_limit`; when omitted, the unified Lite and
Hosted Storage object upload default is **1 GiB** (`1073741824` bytes). A bucket
or upload gateway may reject a file before a conversion or image transformation
begins, or accept up to 1 GiB for raw object storage while image/document
transformation keeps its 500 MiB processing limit.

Configure the project-wide upload ceiling in one place via
`supabase/config.toml` (`[storage].file_size_limit`, for example `"1GiB"` or
`"500MiB"`), `supacloud.json` (`storage.fileSizeLimit`), or the programmatic
Lite `storageFileSizeLimit` byte count. `supacloud ship` and `supacloud preview`
inherit `[storage].file_size_limit` and `[storage.buckets.*]` from
`supabase/config.toml` automatically when omitted in `supacloud.json`, converge
the Hosted project Storage config via `PATCH /v1/projects/:ref/config/storage`,
and block deploys if `supabase/config.toml`, `supacloud.json`, and SQL migration
`storage.buckets` limits conflict or exceed the platform ceiling.

On upgrade, existing explicit project and bucket limits are preserved; no database
migration rewrites bucket limits. Buckets without an explicit limit use the
project limit (or 1 GiB when unset) after the runtime restarts.

The larger processing limit increases peak memory and temporary I/O risk.
Operators should size worker memory, concurrency and admission controls for
the selected workload. The default is expressed in MiB (`500 * 1024 * 1024`);
image rejection messages report the effective limit in bytes.

Application and frontend release uploads also use a 500 MiB default archive and
artifact ceiling. Frontend archives may contain at most 10,000 files; these
file-count and format protections remain independent of the byte limit.

## Hosted Edge Runtime Requests

The hosted Edge Runtime source defaults to a **30 MiB** request-body limit.
Set `EDGE_MAX_BODY_SIZE_MB` on the runtime service, or the installer's
`edge_max_body_size_mb` option, to override it. Units are MiB (`1024 * 1024`
bytes). Omitted or invalid runtime settings fall back to 30 MiB; the HTTP
listener has a 128 MiB minimum ceiling. The worker still enforces any smaller
function-level `max_request_body_bytes`. External proxies can impose lower limits.
Restart the runtime after changing configuration.

This is a whole-request limit, not a file-payload allowance: multipart encoding
adds bytes. Uploads are checked incrementally, before a contiguous Worker
transfer is allocated. Accepted uploads are still buffered before the handler
runs; this preserves early 413 behavior even when the handler ignores its body.
A process-wide buffer budget bounds admission across both worker pools and can
return 503 before the per-request limit is reached. Increase that budget together
with unusually large upload limits, accounting for collection and transfer copies.
See [Edge Function memory controls](edge-function-memory.md).

Management API project-scoped image transforms use a stricter 64 MiB default for
source and `max_bytes` output filtering. Set
`SUPACLOUD_IMAGE_TRANSFORM_MAX_BYTES` to a positive byte count up to
67108864 to lower that limit for the service, then restart it. This is an
operator limit; URL parameters cannot raise it.

Management API standard and TUS resumable Storage uploads advertise and enforce
a unified **1 GiB** (`1073741824` bytes) default across three tiers:

1. **Platform / cluster ceiling**: configured via `STORAGE_MAX_SIZE_MB` (default
   `1024`, installer `--storage-max-size-mb` / `ssh` `storage_max_size_mb`),
   `STORAGE_UPLOAD_MAX_BYTES`, `TUS_MAX_SIZE`, or live `platform_settings` keys
   (`storage_upload_max_bytes`, `tus_max_size`). When
   `MANAGEMENT_API_MAX_REQUEST_BODY_SIZE` is not set explicitly, the HTTP
   listener automatically adds **2 MiB** of multipart envelope headroom above
   the configured Storage ceiling so a full 1 GiB `multipart/form-data` upload
   is not truncated by boundary headers before payload extraction.
2. **Project ceiling**: configured via `supabase/config.toml`
   `[storage].file_size_limit`, `supacloud.json` `storage.fileSizeLimit`,
   `supacloud storage limits_set --file_size_limit 1GiB`, or
   `PATCH /v1/projects/:ref/config/storage` (capped by the platform ceiling).
3. **Bucket ceiling**: configured via `storage.buckets.file_size_limit`. The
   effective per-object limit on every upload protocol (`POST`/`PUT`
   `/storage/v1/object/*`, signed `PUT`, TUS resumable uploads, and Management
   upload) is `min(platform, project, bucket)`.
