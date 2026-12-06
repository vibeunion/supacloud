import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SupaCloudLanguageServer, type JsonRpcNotification } from "./lsp";
import type { ApplicationGraph } from "./types";

test("SupaCloudLanguageServer publishes diagnostics, CodeLens, hover, codeAction, and executes guarded fixes", async () => {
  const root = await mkdtemp(join(tmpdir(), "supacloud-lsp-"));
  try {
    const commandFile = join(root, "orders.command.ts");
    const sourceText = [
      "import { Command } from '@supacloud/app';",
      "@Command({ transaction: false })",
      "export class CreateOrderCommand {}",
    ].join("\n");
    await writeFile(commandFile, sourceText, "utf8");

    const graph: ApplicationGraph = {
      modules: [
        {
          name: "OrdersModule",
          className: "OrdersModule",
          file: commandFile,
          line: 1,
          imports: [],
          exports: [],
          providers: [],
          controllers: [],
          commands: [
            {
              className: "CreateOrderCommand",
              name: "orders.create",
              permission: "orders:create",
              transaction: "required",
              idempotency: "required",
            },
          ],
          jobs: [],
          queries: [],
        },
      ],
      externalTokens: [],
      diagnostics: [
        {
          severity: "error",
          code: "invalid-command-mode",
          file: commandFile,
          line: 2,
          message: "Durable Command requires explicit transaction mode.",
          fix: {
            type: "set_command_mode",
            targetFile: commandFile,
            command: "CreateOrderCommand",
            property: "transaction",
            expectedExpression: "false",
            value: "required",
          },
        },
      ],
    };

    const notifications: JsonRpcNotification[] = [];
    const server = new SupaCloudLanguageServer({
      rootDir: root,
      onNotification: (n) => notifications.push(n),
      analyze: async () => ({ graph, diagnostics: graph.diagnostics ?? [] }),
    });

    const init = await server.handleMessage({ id: 1, method: "initialize", params: { rootUri: pathToFileURL(root).toString() } });
    const caps = (init?.result as {
      capabilities: {
        hoverProvider: boolean;
        definitionProvider: boolean;
        referencesProvider: boolean;
        inlayHintProvider: boolean;
        completionProvider?: { triggerCharacters: string[] };
      };
    }).capabilities;
    expect(caps.hoverProvider).toBe(true);
    expect(caps.definitionProvider).toBe(true);
    expect(caps.referencesProvider).toBe(true);
    expect(caps.inlayHintProvider).toBe(true);
    expect(caps.completionProvider?.triggerCharacters.length).toBeGreaterThan(0);

    const uri = pathToFileURL(commandFile).toString();
    await server.handleMessage({
      method: "textDocument/didOpen",
      params: { textDocument: { uri, languageId: "typescript", version: 1, text: sourceText } },
    });

    const defRes = await server.handleMessage({
      id: 21,
      method: "textDocument/definition",
      params: { textDocument: { uri }, position: { line: 2, character: 16 } },
    });
    expect(defRes?.result).toBeDefined();

    const compRes = await server.handleMessage({
      id: 23,
      method: "textDocument/completion",
      params: { textDocument: { uri }, position: { line: 1, character: 10 } },
    });
    const compItems = (compRes?.result as { items: Array<{ label: string }> }).items;
    expect(compItems.some((item) => item.label === "orders:create")).toBe(true);
    expect(compItems.some((item) => item.label === "createOtelAspect")).toBe(true);

    const refsRes = await server.handleMessage({
      id: 24,
      method: "textDocument/references",
      params: { textDocument: { uri }, position: { line: 2, character: 16 } },
    });
    expect((refsRes?.result as Array<{ uri: string }>).length).toBeGreaterThanOrEqual(1);

    const hintRes = await server.handleMessage({
      id: 25,
      method: "textDocument/inlayHint",
      params: { textDocument: { uri } },
    });
    const hints = hintRes?.result as Array<{ label: string }>;
    expect(hints.length).toBeGreaterThanOrEqual(1);
    expect(hints[0]?.label).toContain("⟐");

    await server.handleMessage({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 2 },
        contentChanges: [{ text: `${sourceText}\n// unsaved comment OrdersModule` }],
      },
    });
    const modDefRes = await server.handleMessage({
      id: 22,
      method: "textDocument/definition",
      params: { textDocument: { uri }, position: { line: 3, character: 20 } },
    });
    expect((modDefRes?.result as { uri?: string })?.uri).toBe(uri);

    expect(notifications).toHaveLength(2);
    expect(notifications[0]?.method).toBe("textDocument/publishDiagnostics");
    const diagPayload = notifications[0]?.params as { diagnostics: Array<{ code: string }> };
    expect(diagPayload.diagnostics[0]?.code).toBe("invalid-command-mode");

    const lensesRes = await server.handleMessage({
      id: 2,
      method: "textDocument/codeLens",
      params: { textDocument: { uri } },
    });
    const lenses = lensesRes?.result as Array<{ command: { title: string; command: string; arguments: unknown[] } }>;
    expect(lenses).toHaveLength(2);
    expect(lenses[0]?.command.title).toContain("Command Pipeline:");
    expect(lenses[0]?.command.title).toContain("commandExecutor");
    expect(lenses[1]?.command.command).toBe("supacloud.previewExpandedPipeline");

    const previewRes = await server.handleMessage({
      id: 26,
      method: "workspace/executeCommand",
      params: lenses[1]!.command,
    });
    const previewPayload = previewRes?.result as { subject: string; code: string };
    expect(previewPayload.code).toContain("Static AOP & DI Expansion Preview");
    expect(previewPayload.code).toContain("dispatch_CreateOrderCommand");

    const hoverRes = await server.handleMessage({
      id: 3,
      method: "textDocument/hover",
      params: { textDocument: { uri }, position: { line: 2, character: 16 } },
    });
    const hover = hoverRes?.result as { contents: { value: string } };
    expect(hover.contents.value).toContain("Durable Command `orders.create`");

    const actionsRes = await server.handleMessage({
      id: 4,
      method: "textDocument/codeAction",
      params: { textDocument: { uri } },
    });
    const actions = actionsRes?.result as Array<{ command: { command: string; arguments: unknown[] } }>;
    expect(actions).toHaveLength(1);
    expect(actions[0]?.command.command).toBe("supacloud.applyDiagnosticFix");

    const execRes = await server.handleMessage({
      id: 5,
      method: "workspace/executeCommand",
      params: actions[0]!.command,
    });
    expect((execRes?.result as { changed: boolean }).changed).toBe(true);
    expect(await readFile(commandFile, "utf8")).toContain('transaction: "required"');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
