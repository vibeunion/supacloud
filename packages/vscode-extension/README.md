# SupaCloud VS Code Extension & Generic LSP Setup

Integrates `@supacloud/compiler`'s zero-dependency LSP 3.17 server (`SupaCloudLanguageServer`, `supacloud-compiler lsp`) with VS Code, Neovim, Zed, and other LSP-compatible editors.

## Capabilities

- **Live Compiler & Fabric Diagnostics (`textDocument/publishDiagnostics`)**: Real-time feedback across DI scopes (`SC1xxx`–`SC2xxx`), route & Effect contracts (`SC3xxx`), Metalama Fabrics & ReBAC/cache/storage/queue/media governance (`SC4xxx`), feature state machines (`SC61xx`), schema-grounded contracts (`SC6014`/`SC6015`), and `SC9xxx` deprecations.
- **AOP Transparency (CodeLens, Inlay Hints & Hover)**:
  - `"Diff Woven AOP"` CodeLens and route-level `@Get` / `@Post` inlay hints displaying effective woven aspects across the 7-tier Fabric cascade and monomorphic execution mode.
  - Rich hover cards on `@Module`, `@Controller`, `@Command`, `@Job` (including PGMQ queue bindings and go-to-definition via `JobNode.file`), route handlers, and `.zmodel` RLS SQL previews.
- **SHA-256 Guarded Semantic QuickFixes (`supacloud.applyDiagnosticFix`)**: Preview-first AST repairs including `reorder_explicit_aspects`, `remove_explicit_aspect`, `remove_module_import`, `remove_aspect_policy`, `remove_fabric_weave_rule`, and `allow_experimental_dependency`.

## Generic Editor Configuration

### Neovim (`nvim-lspconfig` / built-in LSP)

```lua
vim.lsp.start({
  name = "supacloud",
  cmd = { "supacloud-compiler", "lsp", "--root", vim.fn.getcwd() .. "/src" },
  root_dir = vim.fn.getcwd(),
})
```

### Zed (`settings.json`)

```json
{
  "lsp": {
    "supacloud": {
      "binary": {
        "path": "supacloud-compiler",
        "arguments": ["lsp"]
      }
    }
  }
}
```
