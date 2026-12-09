# Optional PDF Helper

## Scope

SupaCloud can optionally run structured PDF post-processing, text extraction, and
page thumbnail rendering via an isolated pure-Rust CLI helper
(`supacloud-pdf-helper`, [`crates/pdf-helper`](../crates/pdf-helper/Cargo.toml)):

| Subcommand | Capabilities | Engine |
| --- | --- | --- |
| `info` | Inspect page count, PDF version, encryption flag, XMP presence, and `/Info` keys | `lopdf` |
| `merge` | Bind two or more unencrypted PDFs into a single archive PDF while materializing inherited page attributes | `lopdf` |
| `split` | Extract/reorder 1-based page ranges (`1-3,5,7-9`) and prune unused objects | `lopdf` |
| `watermark` | Stamp centered or tiled rotated text watermarks with `ExtGState` opacity (`--text`, optional `--font PATH` for CJK/Unicode via `ab_glyph`) | `lopdf` (+ `ab_glyph`) |
| `scrub` | Strip `/Info` metadata, Catalog `/Metadata` XMP streams, and optional `/Annots` annotations | `lopdf` |
| `extract` | Fast bounded text extraction per page (`--pages`, `--max-chars`) | `pdf_oxide` |
| `thumbnail` | Rasterize a PDF page to PNG (`--page`, `--dpi`, `--max-width`) | `hayro` (default pure Rust) or `pdfium` (optional `--features pdfium`) |

The public Node 24+ / Bun SDK adapter lives at [`@supacloud/js/office`](../packages/supacloud-js/src/office.ts)
(`createPdfHelper`, `createPdfHelperFromEnvironment`), and the private worker
mirror lives at `@supacloud/worker/pdf-helper`. Both are default-off, bound to
one project and render profile, and execute short-lived child processes without
starting a daemon.

This helper complements—and does not replace—ONLYOFFICE / Collabora high-fidelity
OOXML-to-PDF rendering ([`optional-document-conversion.md`](./optional-document-conversion.md)),
legacy Office conversion ([`optional-office-conversion.md`](./optional-office-conversion.md)),
and OpenXML template processing ([`optional-openxml-template.md`](./optional-openxml-template.md)).
For pure system-generated deterministic forms that never require Word editing,
`typst` can be integrated as an additional generator lane without changing this
worker boundary.

## Build And Install

Prebuilt binaries for `linux-x64`, `linux-arm64`, and `osx-arm64` are built in
CI ([`.github/workflows/pdf-helper-release.yml`](../.github/workflows/pdf-helper-release.yml)).
Install explicitly (never run by `setup.sh` or `install.sh`):

```sh
PREBUILT_BIN=/path/to/supacloud-pdf-helper-linux-x64 \
EXPECTED_SHA256=<sha256-from-ci-artifact> \
sudo scripts/install_supacloud_pdf.sh
```

Or download a pinned GitHub Release asset with mandatory SHA-256 verification:

```sh
RELEASE_TAG=<release-tag> \
EXPECTED_SHA256=<sha256-from-release> \
sudo scripts/install_supacloud_pdf.sh
```

Or build locally from source with Cargo:

```sh
scripts/build_supacloud_pdf.sh
sudo scripts/install_supacloud_pdf.sh
```

If complex Chinese scanned/CID PDFs fail to rasterize cleanly under `hayro` during
acceptance, you can build with the optional `pdfium` feature and provide the
pinned PDFium shared library path:

```sh
CARGO_FEATURES=pdfium scripts/build_supacloud_pdf.sh
```

## Worker Configuration

Only the literal value `true` enables the adapter:

```sh
SUPACLOUD_PDF_HELPER_ENABLED=false
SUPACLOUD_PDF_HELPER_ENGINE=pdf-helper
SUPACLOUD_PROJECT_REF=project-a
SUPACLOUD_PDF_HELPER_RENDER_PROFILE=pdf-helper-v1
SUPACLOUD_PDF_HELPER_BIN=/usr/local/bin/supacloud-pdf-helper
SUPACLOUD_PDF_HELPER_MAX_INPUT_BYTES=524288000
SUPACLOUD_PDF_HELPER_MAX_OUTPUT_BYTES=524288000
SUPACLOUD_PDF_HELPER_TIMEOUT_MS=120000
SUPACLOUD_PDF_HELPER_MAX_CONCURRENT=1
```

Trusted Worker code constructs the adapter explicitly:

```ts
import { createPdfHelperFromEnvironment } from "@supacloud/js/office";

const pdfHelper = createPdfHelperFromEnvironment(process.env);
```

## Security And Acceptance

Before enabling a project:

1. Restrict the helper executable path and run the Worker as an unprivileged user.
2. Keep input and output files in the adapter's private temporary directory (`0600`, cleaned up on every attempt).
3. Non-ASCII watermarks (such as Chinese text) must supply an explicit TTF/OTF `--font` path; the adapter rejects non-ASCII watermark text without `--font` instead of emitting mojibake.
4. Test real customer Chinese PDFs (including embedded CJK fonts, multi-page forms, scanned PDFs, annotations, and XMP metadata) for `extract`, `scrub`, `merge`, and `thumbnail` (`hayro`) before rollout.
