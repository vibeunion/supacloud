# SupaCloud VS Code Extension & LSP Integration (`supacloud-vscode`)

Integrates `@supacloud/compiler`'s zero-dependency Language Server Protocol 3.17 server (`SupaCloudLanguageServer`, `supacloud-compiler lsp`) with VS Code, Cursor, Zed, Neovim, and any LSP-compatible editor.

See [Compile-Time Metalama Fabrics & Ceiling Governance](../../docs/architecture/metalama-alignment.md) and [Vibecoding Golden Paths](../../docs/vibecoding-golden-paths.md).

## Capabilities

- **Live Compiler, Fabric & Type-Safety Diagnostics (`textDocument/publishDiagnostics`)**: Real-time feedback across all 236 `SC1xxx`–`SC8xxx` rules (DI scopes, module boundaries, route/Effect schemas, ZModel RLS/index lints, slice hygiene, and governance ratchets) with clickable `docs/errors/SCxxxx.md` links.
- **Aspect Provenance Hover & Inlay Hints (`textDocument/hover`, `textDocument/inlayHint`)**: Displays the exact 7-tier specificity cascade, woven aspect execution order (`aspectPipeline`), implied auth/error status codes, and originating Fabric ID (`project`, `module:<name>`, `transitive-module:<name>`, `controller:<name>`) on every `@Controller`, `@Get`/`@Post`, `@Command`, and `@Job`.
- **Deterministic Code Actions & Quickfixes (`textDocument/codeAction`)**:
  - Preview and apply compiler quickfixes (missing route status maps, permission colon normalization, conflicting `aspectPolicies` cleanup `SC4033`).
  - **Metalama `divorce` Materialization**: Preview (`diff`) and materialize implicit Fabric-woven aspects into explicit local decorator `aspects: [...]` declarations when a single operation requires custom local ordering.

## Generic LSP Client Command

For Neovim (`nvim-lspconfig`), Helix, or Zed, launch the stdio language server directly from the workspace compiler:

```bash
bunx supacloud-compiler lsp --stdio
```
