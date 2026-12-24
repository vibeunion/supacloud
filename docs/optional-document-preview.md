# Optional High-Fidelity Document Preview

## Scope

The Storage console preview uses EmbedPDF (PDFium WebAssembly) for PDF files.
DOCX files first try an authenticated server-side conversion to PDF, which keeps
Word pagination and layout. When the converter is not configured, the console
falls back to a client-side `docx-preview` render and marks it as a fast preview.

The server path is opt-in. It does not install a converter, start a service, or
change the default Storage deployment.

## Install

Install the converter explicitly on the data-gateway host:

```sh
cargo install docxide-pdf --version 0.23.0 --locked
```

`docxide-pdf` does not bundle fonts. Install the document's fonts on the host,
or pass one or more absolute font directories. CJK documents need a CJK font
such as Noto Sans CJK SC.

## Configuration

```sh
SUPACLOUD_DOCUMENT_PREVIEW_BIN=/usr/local/bin/docxide-pdf
SUPACLOUD_DOCUMENT_PREVIEW_FONT_DIRS=/usr/share/fonts:/usr/local/share/fonts
```

Set them in the data-gateway environment (for example
`/etc/supabase/data-gateway.env`). Both values are read on the first preview
request. The binary path and every font directory must be absolute. No engine is auto-detected, no shell is
invoked, and there is no silent `soffice` fallback.

The preview endpoint is:

```text
POST /v1/storage/:ref/buckets/:bucket/files/preview?path=folder/document.docx
```

It requires the same project or admin authorization as reading the object. The
source is limited to 64 MiB, conversion is limited to 30 seconds, and the output
must be a valid PDF. When the converter is absent the endpoint returns
`501 DOCUMENT_PREVIEW_UNAVAILABLE`, and the console uses the client-side
fallback.

`docxide-pdf` is work in progress. Validate representative Chinese and
Western documents before enabling it for a customer deployment, and keep the
binary version pinned with the deployment artifact.
