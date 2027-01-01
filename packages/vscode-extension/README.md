# SupaCloud VS Code Extension & LSP Integration (`supacloud-vscode`)

Integrates `@supacloud/compiler`'s zero-dependency Language Server Protocol 3.17 server (`SupaCloudLanguageServer`, `supacloud-compiler lsp`) with VS Code, Cursor, Windsurf, Zed, Neovim, and any LSP-compatible editor.

See [Compile-Time Metalama Fabrics & Ceiling Governance](../../docs/architecture/metalama-alignment.md), [Two-Mode PublishAot Governance](../../docs/architecture/tiered-aot-governance.md), and [Vibecoding Golden Paths](../../docs/vibecoding-golden-paths.md).

## Capabilities

- **Live Compiler, Fabric, AOT & Type-Safety Diagnostics (`textDocument/publishDiagnostics`)**: Real-time feedback across all **260** `SC1xxx`–`SC8xxx` rules (DI scopes, module boundaries, `@Internal`/`@Closed`/`includeDerivedTypes`, route/Effect schemas, ZModel RLS & `SC4255` B-tree index lints, hard/soft `SC4108` AOT classification, `SC4253` legacy backend package gate, `SC4254` monomorphic object-shape checks, `SC4056`/`SC4057` cache profiles & tag DAGs, and `SC4230`/`SC4235` governance ratchets) with clickable `docs/errors/SCxxxx.md` links and OASIS SARIF 2.1.0 export (`supacloud-compiler diagnostics --sarif`).
- **8-Tier Aspect Provenance Hover, Inbound `.mlsym` CodeLens & Aspect Explorer (`textDocument/hover`, `textDocument/inlayHint`, `textDocument/codeLens`, `textDocument/definition`)**: Displays the exact 8-tier specificity cascade, woven aspect execution order (`aspectPipeline`), inbound aspect usage counts (`Used on N woven boundary operations`) with jump-to-woven-targets navigation, `supacloud.aspectExplorer` workspace tree, and `supacloud.previewAspectDiff` / `supacloud.previewAspectAde` / `supacloud-compiler aspects --html` visual review panels.
- **Deterministic Code Actions & Quickfixes (`textDocument/codeAction`)**:
  - Preview and apply semantic AST quickfixes (missing route status maps, permission colon normalization, conflicting `aspectPolicies` cleanup `SC4033`, `replace_legacy_aot_import` for `SC4253`, and side-effect-checked `canonicalize_object_shape` for `SC4254`).
  - **Metalama `divorce` Materialization**: Preview (`diff`) and materialize implicit Fabric-woven aspects into explicit local decorator `aspects: [...]` declarations when a single operation requires custom local ordering.

## Generic LSP Client Command & Verification

For Neovim (`nvim-lspconfig`), Helix, or Zed, launch the stdio language server directly from the workspace compiler:

```bash
bunx supacloud-compiler lsp --root .
```

Verify extension packaging locally:

```bash
cd packages/vscode-extension
bun test
```
