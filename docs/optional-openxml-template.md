# Optional OpenXML Template Processing

## Scope

SupaCloud can optionally perform high-fidelity OOXML template filling,
structured editing, outbound sanitization, content extraction, streaming `.xlsx`
export, and schema validation on modern Office files using the official .NET
Open XML SDK (`DocumentFormat.OpenXml` 3.5.1) and `SpreadCheetah` 1.29.0:

| Format / Command | Capabilities |
| --- | --- |
| `.docx` (`fill`, `validate`) | Cross-run placeholder replacement (body, headers, footers, footnotes, endnotes), table template row cloning while preserving run/cell styling, indexed `docxCells` replace/append with multiline `<w:br/>` line breaks, PNG/JPEG embedding (`docx-anchor` & `docx-cell`), `OpenXmlValidator` schema check (`validate`) |
| `.xlsx` (`fill`, `validate`) | Shared-string & inline-string placeholder replacement, table row expansion with row/cell reference shifting, `MergeCells`, relative `CellFormula` & `_xlnm.Print_Area` updates, typed cell updates (`string`, `number`, `boolean`) preserving `StyleIndex`, PNG/JPEG embedding (`xlsx-cell`), `OpenXmlValidator` schema check (`validate`) |
| `.pptx` (`fill`, `validate`) | Cross-run placeholder replacement across slides & notes slides, table template row cloning, `OpenXmlValidator` schema check (`validate`) |
| `sanitize` (`.docx`/`.docm`, `.xlsx`/`.xlsm`, `.pptx`/`.pptm`) | Outbound compliance scrubbing: remove comments & threaded comments, accept tracked revisions & clear revision metadata, remove hidden/very-hidden sheets (and optionally hidden rows/columns), scrub `PackageProperties` / `ExtendedProperties` / `CustomFileProperties` / thumbnails, detect & strip VBA macros (converting `.docm`/`.xlsm`/`.pptm` to `.docx`/`.xlsx`/`.pptx`), inspect/strip external links |
| `extract` (`.docx`/`.docm`, `.xlsx`/`.xlsm`, `.pptx`/`.pptm`) | Structured full-text, table, worksheet, slide/notes, macro, and external-link extraction bounded by `--max-chars` |
| `export-xlsx` (`.xlsx`) | Low-memory Native AOT streaming `.xlsx` export powered by `SpreadCheetah` with bold header rows, frozen header row, column widths, and typed (`string`, `number`, `boolean`, `null`) cells |

The public Node 24+ / Bun SDK adapter lives at `@supacloud/js/office`, and the
private worker mirror lives at `@supacloud/worker/openxml-template`. Both are
default-off, bound to one project and render profile, and never start a process
at import time. They invoke a short-lived Native AOT child process
(`supacloud-openxml-helper`), not a daemon or native FFI/Node binding, so the
existing Worker service remains the lifecycle and systemd boundary.

This feature is complementary to—and does not replace—the legacy Office to
OOXML path ([`optional-office-conversion.md`](./optional-office-conversion.md))
or the DOCX/XLSX to PDF path ([`optional-document-conversion.md`](./optional-document-conversion.md)).
In Worker workflows that start from `.doc`/`.xls`/`.ppt` or end with `.pdf`,
explicitly chain the steps in your application handler (`office-conversion` ->
`openxml-template` -> `document-conversion`).

## Optional Installation (Zero .NET Runtime Required)

`supacloud-openxml-helper` is compiled ahead-of-time with .NET 10 Native AOT
(`DocumentFormat.OpenXml` 3.5.1) in CI
([`.github/workflows/openxml-helper-release.yml`](../.github/workflows/openxml-helper-release.yml)).
Production hosts and local Bun/Rust development machines do **not** need `.NET`
installed.

Install a prebuilt CI binary explicitly (not run by `setup.sh` or `install.sh`):

```sh
PREBUILT_BIN=/path/to/supacloud-openxml-helper-linux-x64 \
EXPECTED_SHA256=<sha256-from-ci-artifact> \
sudo scripts/install_supacloud_openxml.sh
```

Or download a pinned GitHub Release asset with mandatory SHA-256 verification:

```sh
RELEASE_TAG=<release-tag> \
EXPECTED_SHA256=<sha256-from-release> \
sudo scripts/install_supacloud_openxml.sh
```

Or install to a custom non-root path:

```sh
PREBUILT_BIN=/path/to/supacloud-openxml-helper-osx-arm64 \
SUPACLOUD_OPENXML_TEMPLATE_BIN="$PWD/dist/bin/supacloud-openxml-helper" \
scripts/install_supacloud_openxml.sh
```

If you do have `.NET 10 SDK` installed locally and want to build from
[`SupaCloud.OpenXmlHelper.csproj`](../tools/openxml-helper/SupaCloud.OpenXmlHelper.csproj):

```sh
scripts/build_supacloud_openxml.sh
sudo scripts/install_supacloud_openxml.sh
```

Pin the released binary, its SHA-256, and `DocumentFormat.OpenXml` version in
your deployment artifact. Never install or enable this helper in the default
SupaCloud profile.

## Worker Configuration

Only the literal value `true` enables the feature. Missing or `false` keeps
the adapter disabled without spawning a process. Enabled workers require every
identity below:

```sh
SUPACLOUD_OPENXML_TEMPLATE_ENABLED=false
SUPACLOUD_OPENXML_TEMPLATE_ENGINE=openxml-sdk
SUPACLOUD_PROJECT_REF=project-a
SUPACLOUD_OPENXML_TEMPLATE_RENDER_PROFILE=openxml-sdk-v1
SUPACLOUD_OPENXML_TEMPLATE_BIN=/usr/local/bin/supacloud-openxml-helper
SUPACLOUD_OPENXML_TEMPLATE_MAX_INPUT_BYTES=524288000
SUPACLOUD_OPENXML_TEMPLATE_MAX_OUTPUT_BYTES=524288000
SUPACLOUD_OPENXML_TEMPLATE_TIMEOUT_MS=120000
SUPACLOUD_OPENXML_TEMPLATE_MAX_CONCURRENT=1
```

The default input/output ceiling is 500 MiB, timeout is 120 seconds, spec payload
ceiling is 10 MiB (20 MiB when `images` are included, with a 16 MiB cap per
decoded PNG/JPEG), and per-instance concurrency is one (hard cap: 4). There is
no auto-detection, fallback to `soffice`, or silent engine substitution.

Trusted Worker code constructs the adapter explicitly:

```ts
import { createOpenXmlTemplateProcessorFromEnvironment } from "@supacloud/js/office";

const processor = createOpenXmlTemplateProcessorFromEnvironment(process.env);
```

Use [`examples/openxml-template-worker.ts`](../packages/worker/examples/openxml-template-worker.ts)
with `createPgflowQueueWorker`. The application owns the queue producer,
operation receipt, source/spec authorization, bounded reads and private
artifact publication.

## Spec Format & Validation

The worker writes a validated `spec.json` (`0600`) inside its per-attempt
temporary directory and invokes:

```sh
supacloud-openxml-helper fill --input source.docx --spec spec.json --output result.docx
supacloud-openxml-helper validate --input result.docx
supacloud-openxml-helper sanitize --input draft.xlsm --spec sanitize.json --output clean.xlsx
supacloud-openxml-helper extract --input report.docx --max-chars 2000000
supacloud-openxml-helper export-xlsx --spec export.json --output ledger.xlsx
```

Example `sanitize.json` (all fields optional; defaults shown):

```json
{
  "removeComments": true,
  "acceptRevisions": true,
  "removeHiddenSheets": true,
  "removeHiddenRowsAndColumns": false,
  "scrubMetadata": true,
  "removeMacros": true,
  "removeExternalLinks": false
}
```

Example `export.json` (`export-xlsx`):

```json
{
  "sheets": [
    {
      "name": "Ledger",
      "freezeHeader": true,
      "columns": [
        { "header": "Account", "width": 24 },
        { "header": "Amount", "width": 16 }
      ],
      "rows": [
        [
          { "value": "主营业务收入", "type": "string" },
          { "value": "12345.67", "type": "number" }
        ]
      ]
    }
  ]
}
```

Example `spec.json`:

```json
{
  "textReplacements": {
    "{{company}}": "SupaCloud 科技"
  },
  "tables": [
    {
      "anchor": "{{items}}",
      "rows": [
        { "{{name}}": "存储服务", "{{price}}": "100" },
        { "{{name}}": "计算服务", "{{price}}": "200" }
      ]
    }
  ],
  "cells": [
    { "sheet": "Report", "cell": "B2", "value": "42.5", "type": "number" },
    { "sheet": "Report", "cell": "C2", "value": "true", "type": "boolean" }
  ],
  "docxCells": [
    { "tableIndex": 0, "rowIndex": 1, "cellIndex": 0, "value": "补充说明\n第二行", "mode": "append" }
  ],
  "images": [
    {
      "target": "docx-cell",
      "tableIndex": 0,
      "rowIndex": 3,
      "cellIndex": 1,
      "dataBase64": "<base64-png-or-jpeg>",
      "mimeType": "image/png",
      "widthPx": 96,
      "heightPx": 24,
      "altText": "审批签名"
    }
  ]
}
```

## Security And Acceptance

Before enabling a project:

1. Restrict the helper executable path and run the Worker as an unprivileged user.
2. Keep template, spec and output files inside the adapter's private temporary
   directory (`0600` input/spec files, cleaned up after every attempt).
3. Treat ZIP magic checks as envelope checks, not full OOXML validation. Apply
   process, CPU, memory, PID and temporary disk limits around the Worker.
4. Test real Chinese DOCX/XLSX/PPTX templates (split-run placeholders across
   formatting spans, headers/footers, multi-row tables, merged/styled cells,
   images, and `OpenXmlValidator` checks via `validate` / CI `SmokeTest`).
5. Verify replay fencing, cancellation, worker restart, cross-project denial,
   private result authorization and orphan cleanup on the actual deployment.

## CI Build & Verification Boundary

Local TypeScript and Bun checks run without `.NET` via an injected test runner:

```sh
bun --no-env-file test --cwd packages/worker tests/openxml-template.test.ts
bun --no-env-file test --cwd packages/supacloud-js src/office.test.ts
```

Native AOT compilation and `OpenXmlValidator` end-to-end verification run in CI
([`.github/workflows/openxml-helper-release.yml`](../.github/workflows/openxml-helper-release.yml))
using [`scripts/build_supacloud_openxml.sh`](../scripts/build_supacloud_openxml.sh)
and `tools/openxml-helper/SmokeTest`.
