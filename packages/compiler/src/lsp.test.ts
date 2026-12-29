import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { StreamMessageReader, StreamMessageWriter, type Message } from "vscode-jsonrpc/node";
import { SupaCloudLanguageServer, connectStdioJsonRpcSession, encodeLspFrame, type JsonRpcNotification } from "./lsp";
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
    expect(lenses).toHaveLength(3);
    expect(lenses[0]?.command.title).toContain("Command Pipeline:");
    expect(lenses[0]?.command.title).toContain("commandExecutor");
    expect(lenses[1]?.command.command).toBe("supacloud.previewExpandedPipeline");
    expect(lenses[2]?.command.command).toBe("supacloud.previewAspectDiff");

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

test("SupaCloudLanguageServer provides .zmodel live SC4101 diagnostics, @@meta/@ui/@pii completions, and compiled RLS SQL hover preview", async () => {
  const root = await mkdtemp(join(tmpdir(), "supacloud-zmodel-lsp-"));
  try {
    const zmodelPath = join(root, "schema.zmodel");
    const brokenZmodel = [
      "type Principal {",
      "  id String",
      "  tenantId String",
      "  @@auth()",
      "}",
      "model SecretNote {",
      "  id String @id",
      "  tenantId String @map(\"tenant_id\")",
      "  title String",
      "  deletedAt DateTime? @map(\"deleted_at\")",
      "  @@map(\"secret_notes\")",
      "  @@allow(\"read,update\", auth() != null && tenantId == auth().tenantId)",
      "}",
    ].join("\n");
    await writeFile(zmodelPath, brokenZmodel, "utf8");

    const notifications: JsonRpcNotification[] = [];
    const emptyGraph: ApplicationGraph = { modules: [], externalTokens: [], diagnostics: [] };
    const server = new SupaCloudLanguageServer({
      rootDir: root,
      onNotification: (n) => notifications.push(n),
      analyze: async () => ({ graph: emptyGraph, diagnostics: [] }),
    });

    const uri = pathToFileURL(zmodelPath).toString();
    await server.handleMessage({
      method: "textDocument/didOpen",
      params: { textDocument: { uri, languageId: "zmodel", version: 1, text: brokenZmodel } },
    });

    expect(notifications).toHaveLength(1);
    const diagPayload = notifications[0]?.params as { diagnostics: Array<{ code: string; message: string }> };
    expect(diagPayload.diagnostics.some((d) => d.code === "SC4101")).toBe(true);

    const validZmodel = [
      "type Principal {",
      "  id String",
      "  tenantId String",
      "  @@auth()",
      "}",
      "model SecretNote {",
      "  id String @id",
      "  tenantId String @map(\"tenant_id\")",
      "  /// @pii.mask(\"email\")",
      "  authorEmail String @map(\"author_email\")",
      "  deletedAt DateTime? @map(\"deleted_at\")",
      "  @@index([tenantId])",
      "  @@map(\"secret_notes\")",
      "  @@meta(\"supacloud:outbox\", \"queue=note_events;events=insert,update\")",
      "  @@meta(\"supacloud:softDelete\", \"deletedAt\")",
      "  @@allow(\"read,update\", auth() != null && tenantId == auth().tenantId)",
      "}",
    ].join("\n");

    await server.handleMessage({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 2 },
        contentChanges: [{ text: validZmodel }],
      },
    });

    const latestDiag = notifications[notifications.length - 1]?.params as { diagnostics: Array<{ code: string }> };
    expect(latestDiag.diagnostics).toEqual([]);

    const compRes = await server.handleMessage({
      id: 40,
      method: "textDocument/completion",
      params: { textDocument: { uri }, position: { line: 11, character: 2 } },
    });
    const compItems = (compRes?.result as { items: Array<{ label: string }> }).items;
    expect(compItems.some((item) => item.label.includes("supacloud:outbox"))).toBe(true);
    expect(compItems.some((item) => item.label.includes("supacloud:softDelete"))).toBe(true);
    expect(compItems.some((item) => item.label.includes("@pii.mask"))).toBe(true);

    const hoverRes = await server.handleMessage({
      id: 41,
      method: "textDocument/hover",
      params: { textDocument: { uri }, position: { line: 5, character: 8 } },
    });
    const hoverMarkdown = (hoverRes?.result as { contents?: { value?: string } })?.contents?.value ?? "";
    expect(hoverMarkdown).toContain("ZModel `SecretNote`");
    expect(hoverMarkdown).toContain("CREATE POLICY");
    expect(hoverMarkdown).toContain("AS RESTRICTIVE FOR SELECT");
    expect(hoverMarkdown).toContain("Transactional Outbox");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("SupaCloudLanguageServer analyzes unsaved TypeScript buffers directly in memory via TS 7.1 Snapshot layers without disk shadow copies", async () => {
  const root = await mkdtemp(join(tmpdir(), "supacloud-lsp-inmem-"));
  const notifications: JsonRpcNotification[] = [];
  const server = new SupaCloudLanguageServer({
    rootDir: join(root, "src"),
    onNotification: (n) => notifications.push(n),
  });
  try {
    const srcDir = join(root, "src");
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "lsp-inmem-fixture", private: true, type: "module" }),
      "utf8",
    );
    await (await import("node:fs/promises")).mkdir(srcDir, { recursive: true });
    const moduleFile = join(srcDir, "orders.module.ts");
    const diskSource = [
      "function Command(_opts: unknown) { return (_target: unknown) => {}; }",
      "function Module(_opts: unknown) { return (_target: unknown) => {}; }",
      "",
      '@Command({ name: "orders.create", permission: "orders:create", transaction: "required", idempotency: "required" })',
      "export class CreateOrderCommand {",
      "  execute() { return { ok: true }; }",
      "}",
      "",
      '@Module({ name: "orders", commands: [CreateOrderCommand] })',
      "export class OrdersModule {}",
      "",
    ].join("\n");
    await writeFile(moduleFile, diskSource, "utf8");

    const uri = pathToFileURL(moduleFile).toString();
    await server.handleMessage({
      method: "textDocument/didOpen",
      params: { textDocument: { uri, languageId: "typescript", version: 1, text: diskSource } },
    });
    const openDiags = (notifications.at(-1)?.params as { diagnostics: Array<{ code: string }> }).diagnostics;
    expect(openDiags).toEqual([]);

    const unsavedBroken = diskSource.replace('transaction: "required"', 'transaction: "invalid_mode"');
    await server.handleMessage({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 2 },
        contentChanges: [{ text: unsavedBroken }],
      },
    });
    const brokenDiags = (notifications.at(-1)?.params as {
      diagnostics: Array<{ code: string; data?: { diagnostic?: { code?: string } } }>;
    }).diagnostics;
    expect(
      brokenDiags.some((d) => d.code === "SC4012" && d.data?.diagnostic?.code === "invalid-command-mode"),
    ).toBe(true);
    expect(await readFile(moduleFile, "utf8")).toBe(diskSource);

    await server.handleMessage({
      method: "textDocument/didClose",
      params: { textDocument: { uri } },
    });
    await server.handleMessage({
      method: "textDocument/didSave",
      params: { textDocument: { uri } },
    });
    const revertedDiags = (notifications.at(-1)?.params as { diagnostics: Array<{ code: string }> }).diagnostics;
    expect(revertedDiags).toEqual([]);
  } finally {
    await server.handleMessage({ id: 99, method: "shutdown" });
    await rm(root, { recursive: true, force: true });
  }
});

test("connectStdioJsonRpcSession serializes async messages over vscode-jsonrpc streams and cancels queued requests with -32800", async () => {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const executedIds: Array<string | number> = [];

  const session = connectStdioJsonRpcSession({
    readable: clientToServer,
    writable: serverToClient,
    handleMessage: async (msg) => {
      if (msg.id !== undefined && msg.id !== null) executedIds.push(msg.id);
      if (msg.method === "slow") {
        await new Promise((r) => setTimeout(r, 35));
      }
      if (msg.id === undefined) return null;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: { method: msg.method, ok: true },
      };
    },
  });

  const clientWriter = new StreamMessageWriter(clientToServer, "utf-8");
  const clientReader = new StreamMessageReader(serverToClient, "utf-8");
  const received: Array<Record<string, unknown>> = [];
  let resolveAll!: () => void;
  const done = new Promise<void>((res) => {
    resolveAll = res;
  });

  clientReader.listen((msg: Message) => {
    received.push(msg as unknown as Record<string, unknown>);
    if (received.length === 3) resolveAll();
  });

  try {
    // Frame compatibility check with encodeLspFrame + StreamMessageWriter
    expect(encodeLspFrame({ jsonrpc: "2.0", method: "initialized" }).toString("utf8")).toContain("Content-Length:");

    await clientWriter.write({ jsonrpc: "2.0", id: 1, method: "slow" } as unknown as Message);
    await clientWriter.write({ jsonrpc: "2.0", id: 2, method: "staleHover" } as unknown as Message);
    await clientWriter.write({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 2 } } as unknown as Message);
    await clientWriter.write({ jsonrpc: "2.0", id: 3, method: "fast" } as unknown as Message);

    await done;

    // Request 2 was cancelled while Request 1 was in flight, so handleMessage never executed Request 2
    expect(executedIds).toEqual([1, 3]);
    expect(received.map((r) => r["id"])).toEqual([1, 2, 3]);
    expect(received[0]?.["result"]).toEqual({ method: "slow", ok: true });
    expect((received[1]?.["error"] as { code?: number })?.code).toBe(-32800);
    expect(received[2]?.["result"]).toEqual({ method: "fast", ok: true });
  } finally {
    clientReader.dispose();
    clientWriter.dispose();
    session.dispose();
  }
});
