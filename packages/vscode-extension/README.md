# SupaCloud VS Code Extension & Generic LSP Setup

Integrates `@supacloud/compiler`'s zero-dependency LSP 3.17 server (`supacloud-compiler lsp`) with VS Code, Neovim, Zed, and other LSP-compatible editors.

## Capabilities

- Real-time compiler diagnostics (`textDocument/publishDiagnostics`) for DI scopes, static AOP contracts, Effect governance, and RLS missing-index hints (`SC4101`)
- CodeLens above `@Module`, `@Controller`, `@Command`, and `@Job` showing the exact compiled execution pipeline stages and DI summary
- Hover documentation with module / provider / command metadata (`explainGraph`)
- Verified semantic Quick Fixes (`supacloud.applyDiagnosticFix`) guarded by source hash checks

## Generic Editor Configuration

### Neovim (`nvim-lspconfig` / custom)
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
