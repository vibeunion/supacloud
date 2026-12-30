# Auxiliary Native Helpers (`tools/`)

Isolated helper utilities compiled separately from the main Rust (`crates/*`) and TypeScript (`packages/*`) workspaces:

- **`tools/openxml-helper/` (`SupaCloud.OpenXmlHelper`)**: Sandboxed `.NET` OpenXML utility (`ExportXlsx.cs`, `Extract.cs`, `Sanitize.cs`, plus `SmokeTest/`) invoked by `crates/office-converter` and `scripts/build_supacloud_openxml.sh` for strict, macro-stripped `.docx` / `.xlsx` / `.pptx` template extraction, sanitization, and tabular export without exposing general scripting runtimes.

See [docs/image-service-imgproxy-compatibility.md](../docs/image-service-imgproxy-compatibility.md) and [crates/office-converter/README.md](../crates/office-converter/README.md).
