import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface VsCodePosition {
  readonly line: number;
  readonly character: number;
}

interface VsCodeRange {
  readonly start: VsCodePosition;
  readonly end: VsCodePosition;
}

interface VsCodeDiagnosticItem {
  range: VsCodeRange;
  message: string;
  severity: number;
  source?: string;
  code?: string;
}

interface VsCodeDiagnosticCollection {
  set(uri: unknown, diagnostics: readonly VsCodeDiagnosticItem[]): void;
  clear(): void;
  dispose(): void;
}

interface VsCodeOutputChannel {
  appendLine(line: string): void;
  show(preserveFocus?: boolean): void;
  dispose(): void;
}

interface VsCodeDisposable {
  dispose(): void;
}

interface VsCodeExtensionContext {
  extensionPath?: string;
  subscriptions: VsCodeDisposable[];
}

interface VsCodeTextDocument {
  readonly uri: { toString(): string };
  readonly languageId: string;
  getText(): string;
}

interface VsCodeWorkspace {
  workspaceFolders?: ReadonlyArray<{ uri: { fsPath: string } }>;
  textDocuments?: readonly VsCodeTextDocument[];
  getConfiguration(section: string): { get<T>(key: string, defaultValue: T): T };
  onDidOpenTextDocument(listener: (doc: VsCodeTextDocument) => void): VsCodeDisposable;
  onDidChangeTextDocument(listener: (event: { document: VsCodeTextDocument }) => void): VsCodeDisposable;
  onDidSaveTextDocument(listener: (doc: VsCodeTextDocument) => void): VsCodeDisposable;
  openTextDocument?(options: { content: string; language?: string }): Promise<VsCodeTextDocument>;
}

interface VsCodeApi {
  Uri: { parse(value: string): unknown };
  Position: new (line: number, character: number) => VsCodePosition;
  Range: new (start: VsCodePosition, end: VsCodePosition) => VsCodeRange;
  Location: new (uri: unknown, range: VsCodeRange) => unknown;
  Diagnostic: new (range: VsCodeRange, message: string, severity: number) => VsCodeDiagnosticItem;
  DiagnosticSeverity: { Error: number; Warning: number };
  MarkdownString: new (value: string) => unknown;
  CodeLens: new (range: VsCodeRange, command?: { title: string; command: string; arguments?: unknown[] }) => unknown;
  CodeAction: new (title: string, kind: unknown) => { command?: { title: string; command: string; arguments?: unknown[] } };
  CodeActionKind: { QuickFix: unknown };
  CompletionItem: new (label: string, kind?: number) => { detail?: string; insertText?: string };
  InlayHint: new (position: VsCodePosition, label: string, kind?: number) => { paddingLeft?: boolean };
  languages: {
    createDiagnosticCollection(name: string): VsCodeDiagnosticCollection;
    registerCodeLensProvider(
      selector: { language: string } | ReadonlyArray<{ language?: string; pattern?: string }>,
      provider: { provideCodeLenses(doc: VsCodeTextDocument): Promise<unknown[]> },
    ): VsCodeDisposable;
    registerHoverProvider(
      selector: { language: string } | ReadonlyArray<{ language?: string; pattern?: string }>,
      provider: { provideHover(doc: VsCodeTextDocument, pos: VsCodePosition): Promise<unknown | null> },
    ): VsCodeDisposable;
    registerDefinitionProvider(
      selector: { language: string } | ReadonlyArray<{ language?: string; pattern?: string }>,
      provider: { provideDefinition(doc: VsCodeTextDocument, pos: VsCodePosition): Promise<unknown | null> },
    ): VsCodeDisposable;
    registerReferenceProvider(
      selector: { language: string } | ReadonlyArray<{ language?: string; pattern?: string }>,
      provider: { provideReferences(doc: VsCodeTextDocument, pos: VsCodePosition): Promise<unknown[]> },
    ): VsCodeDisposable;
    registerCompletionItemProvider(
      selector: { language: string } | ReadonlyArray<{ language?: string; pattern?: string }>,
      provider: { provideCompletionItems(doc: VsCodeTextDocument, pos: VsCodePosition): Promise<unknown[]> },
      ...triggerCharacters: string[]
    ): VsCodeDisposable;
    registerInlayHintsProvider(
      selector: { language: string } | ReadonlyArray<{ language?: string; pattern?: string }>,
      provider: { provideInlayHints(doc: VsCodeTextDocument, range: VsCodeRange): Promise<unknown[]> },
    ): VsCodeDisposable;
    registerCodeActionsProvider(
      selector: { language: string } | ReadonlyArray<{ language?: string; pattern?: string }>,
      provider: { provideCodeActions(doc: VsCodeTextDocument): Promise<unknown[]> },
    ): VsCodeDisposable;
  };
  window: {
    createOutputChannel(name: string): VsCodeOutputChannel;
    showInformationMessage(message: string): void;
    showErrorMessage(message: string): void;
    showTextDocument?(doc: VsCodeTextDocument, options?: { preview?: boolean }): Promise<unknown>;
  };
  commands: {
    registerCommand(name: string, handler: (...args: unknown[]) => unknown): VsCodeDisposable;
  };
  workspace: VsCodeWorkspace;
}

interface PendingRpc {
  resolve(value: unknown): void;
  reject(err: Error): void;
}

interface LspDiagnosticPayload {
  readonly range: { start: { line: number; character: number }; end: { line: number; character: number } };
  readonly message: string;
  readonly severity: number;
  readonly code?: string;
}

class StdioLspBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();

  constructor(
    private readonly compilerCommand: string,
    private readonly rootDir: string,
    private readonly output: VsCodeOutputChannel,
    private readonly onDiagnostics: (uri: string, diagnostics: readonly LspDiagnosticPayload[]) => void,
  ) {}

  start(): void {
    if (this.child) return;
    const isJsEntry = this.compilerCommand.endsWith(".mjs") || this.compilerCommand.endsWith(".js");
    const spawnCmd = isJsEntry ? (process.env["SUPACLOUD_NODE_BIN"] || "node") : this.compilerCommand;
    const spawnArgs = isJsEntry
      ? [this.compilerCommand, "lsp", "--root", this.rootDir]
      : ["lsp", "--root", this.rootDir];

    this.output.appendLine(`[supacloud-lsp] starting: ${spawnCmd} ${spawnArgs.join(" ")}`);
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: this.rootDir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stdout.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.output.appendLine(`[stderr] ${chunk.toString("utf8").trimEnd()}`);
    });
    child.on("exit", (code: number | null) => {
      this.output.appendLine(`[supacloud-lsp] exited with code ${code ?? "null"}`);
      this.child = null;
      for (const item of this.pending.values()) {
        item.reject(new Error("SupaCloud language server exited"));
      }
      this.pending.clear();
    });

    void this.request("initialize", {
      processId: process.pid,
      rootPath: this.rootDir,
      rootUri: `file://${this.rootDir}`,
      capabilities: {},
    }).then(
      () => this.notify("initialized", {}),
      (err: unknown) => {
        this.output.appendLine(
          `[supacloud-lsp] initialize cancelled: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );
  }

  private drain(): void {
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
      const lengthMatch = headerText.match(/Content-Length:\s*(\d+)/i);
      if (!lengthMatch) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const len = Number(lengthMatch[1]);
      const frameEnd = headerEnd + 4 + len;
      if (this.buffer.byteLength < frameEnd) break;
      const body = this.buffer.subarray(headerEnd + 4, frameEnd).toString("utf8");
      this.buffer = this.buffer.subarray(frameEnd);
      try {
        const msg = JSON.parse(body) as {
          id?: number;
          method?: string;
          params?: unknown;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? "LSP error"));
          else entry.resolve(msg.result);
        } else if (msg.method === "textDocument/publishDiagnostics") {
          const p = (msg.params ?? {}) as { uri?: string; diagnostics?: LspDiagnosticPayload[] };
          if (p.uri && Array.isArray(p.diagnostics)) {
            this.onDiagnostics(p.uri, p.diagnostics);
          }
        }
      } catch {
        // Ignore malformed frame.
      }
    }
  }

  private sendFrame(payload: unknown): void {
    if (!this.child) return;
    const json = Buffer.from(JSON.stringify(payload), "utf8");
    const header = Buffer.from(`Content-Length: ${json.byteLength}\r\n\r\n`, "ascii");
    this.child.stdin.write(Buffer.concat([header, json]));
  }

  notify(method: string, params: unknown): void {
    this.sendFrame({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (!this.child) return Promise.reject(new Error("SupaCloud LSP is not running"));
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      this.sendFrame({ jsonrpc: "2.0", id, method, params });
    });
  }

  stop(): void {
    if (!this.child) return;
    this.notify("shutdown", null);
    this.notify("exit", null);
    this.child.kill();
    this.child = null;
  }
}

function resolveCompilerBinary(extensionRoot: string, workspaceRoot: string, configuredPath: string): string {
  if (configuredPath.trim()) return resolve(workspaceRoot, configuredPath.trim());
  const localBin = join(workspaceRoot, "node_modules", ".bin", "supacloud-compiler");
  if (existsSync(localBin)) return localBin;
  const bundledLsp = join(extensionRoot, "dist", "lsp-server.mjs");
  if (existsSync(bundledLsp)) return bundledLsp;
  return "supacloud-compiler";
}

export function activate(context: VsCodeExtensionContext): void {
  const req = createRequire(import.meta.url);
  const vscode = req("vscode") as VsCodeApi;
  const output = vscode.window.createOutputChannel("SupaCloud Compiler");
  const diagnosticCollection = vscode.languages.createDiagnosticCollection("supacloud");
  context.subscriptions.push(output, diagnosticCollection);

  const extensionRoot = context.extensionPath ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
  const cfg = vscode.workspace.getConfiguration("supacloud");
  const rootSubdir = cfg.get<string>("rootDir", "src");
  const resolvedRoot = resolve(folder, rootSubdir);
  const compilerBin = resolveCompilerBinary(extensionRoot, folder, cfg.get<string>("compilerPath", ""));

  const toVsRange = (r: { start: { line: number; character: number }; end: { line: number; character: number } }) =>
    new vscode.Range(
      new vscode.Position(r.start.line, r.start.character),
      new vscode.Position(r.end.line, r.end.character),
    );

  const bridge = new StdioLspBridge(
    compilerBin,
    existsSync(resolvedRoot) ? resolvedRoot : folder,
    output,
    (uri, diagnostics) => {
      const mapped = diagnostics.map((d) => {
        const severity = d.severity === 1
          ? vscode.DiagnosticSeverity.Error
          : vscode.DiagnosticSeverity.Warning;
        const item = new vscode.Diagnostic(toVsRange(d.range), d.message, severity);
        item.source = "supacloud";
        if (d.code) item.code = d.code;
        return item;
      });
      diagnosticCollection.set(vscode.Uri.parse(uri), mapped);
    },
  );
  bridge.start();

  const classifySupportedDoc = (doc: VsCodeTextDocument): { supported: boolean; languageId: string } => {
    const uri = doc.uri.toString();
    if (doc.languageId === "typescript") return { supported: true, languageId: "typescript" };
    if (doc.languageId === "zmodel" || doc.languageId === "prisma" || uri.endsWith(".zmodel")) {
      return { supported: true, languageId: "zmodel" };
    }
    if (uri.endsWith(".read.sql")) {
      return { supported: true, languageId: "sql" };
    }
    return { supported: false, languageId: doc.languageId };
  };

  const tsAndZmodelSelector = [
    { language: "typescript" },
    { language: "zmodel" },
    { pattern: "**/*.zmodel" },
    { pattern: "**/*.read.sql" },
  ] as const;

  for (const doc of vscode.workspace.textDocuments ?? []) {
    const info = classifySupportedDoc(doc);
    if (info.supported) {
      bridge.notify("textDocument/didOpen", {
        textDocument: { uri: doc.uri.toString(), languageId: info.languageId, version: 1, text: doc.getText() },
      });
    }
  }

  context.subscriptions.push(
    { dispose: () => bridge.stop() },
    vscode.workspace.onDidOpenTextDocument((doc) => {
      const info = classifySupportedDoc(doc);
      if (!info.supported) return;
      bridge.notify("textDocument/didOpen", {
        textDocument: { uri: doc.uri.toString(), languageId: info.languageId, version: 1, text: doc.getText() },
      });
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      const info = classifySupportedDoc(event.document);
      if (!info.supported) return;
      bridge.notify("textDocument/didChange", {
        textDocument: { uri: event.document.uri.toString(), version: Date.now() },
        contentChanges: [{ text: event.document.getText() }],
      });
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const info = classifySupportedDoc(doc);
      if (!info.supported) return;
      bridge.notify("textDocument/didSave", { textDocument: { uri: doc.uri.toString() } });
    }),
    vscode.languages.registerCodeLensProvider(
      { language: "typescript" },
      {
        async provideCodeLenses(doc) {
          const raw = (await bridge.request("textDocument/codeLens", {
            textDocument: { uri: doc.uri.toString() },
          })) as Array<{ range: LspDiagnosticPayload["range"]; command: { title: string; command: string; arguments?: unknown[] } }> | null;
          return (raw ?? []).map((item) => new vscode.CodeLens(toVsRange(item.range), item.command));
        },
      },
    ),
    vscode.languages.registerHoverProvider(
      tsAndZmodelSelector,
      {
        async provideHover(doc, pos) {
          const raw = (await bridge.request("textDocument/hover", {
            textDocument: { uri: doc.uri.toString() },
            position: { line: pos.line, character: pos.character },
          })) as { contents?: { value?: string } } | null;
          if (!raw?.contents?.value) return null;
          return { contents: [new vscode.MarkdownString(raw.contents.value)] };
        },
      },
    ),
    vscode.languages.registerDefinitionProvider(
      { language: "typescript" },
      {
        async provideDefinition(doc, pos) {
          const raw = (await bridge.request("textDocument/definition", {
            textDocument: { uri: doc.uri.toString() },
            position: { line: pos.line, character: pos.character },
          })) as { uri?: string; range?: LspDiagnosticPayload["range"] } | null;
          if (!raw?.uri || !raw.range) return null;
          return new vscode.Location(vscode.Uri.parse(raw.uri), toVsRange(raw.range));
        },
      },
    ),
    vscode.languages.registerReferenceProvider(
      { language: "typescript" },
      {
        async provideReferences(doc, pos) {
          const raw = (await bridge.request("textDocument/references", {
            textDocument: { uri: doc.uri.toString() },
            position: { line: pos.line, character: pos.character },
          })) as Array<{ uri: string; range: LspDiagnosticPayload["range"] }> | null;
          return (raw ?? []).map((loc) => new vscode.Location(vscode.Uri.parse(loc.uri), toVsRange(loc.range)));
        },
      },
    ),
    vscode.languages.registerCompletionItemProvider(
      tsAndZmodelSelector,
      {
        async provideCompletionItems(doc, pos) {
          const raw = (await bridge.request("textDocument/completion", {
            textDocument: { uri: doc.uri.toString() },
            position: { line: pos.line, character: pos.character },
          })) as { items?: Array<{ label: string; kind?: number; detail?: string; insertText?: string }> } | null;
          return (raw?.items ?? []).map((entry) => {
            const item = new vscode.CompletionItem(entry.label, entry.kind);
            if (entry.detail) item.detail = entry.detail;
            if (entry.insertText) item.insertText = entry.insertText;
            return item;
          });
        },
      },
      "\"",
      "'",
      "[",
      ",",
      "@",
      "/",
    ),
    vscode.languages.registerInlayHintsProvider(
      { language: "typescript" },
      {
        async provideInlayHints(doc) {
          const raw = (await bridge.request("textDocument/inlayHint", {
            textDocument: { uri: doc.uri.toString() },
          })) as Array<{ position: { line: number; character: number }; label: string; kind?: number; paddingLeft?: boolean }> | null;
          return (raw ?? []).map((hint) => {
            const item = new vscode.InlayHint(
              new vscode.Position(hint.position.line, hint.position.character),
              hint.label,
              hint.kind ?? 1,
            );
            item.paddingLeft = hint.paddingLeft ?? true;
            return item;
          });
        },
      },
    ),
    vscode.languages.registerCodeActionsProvider(
      tsAndZmodelSelector,
      {
        async provideCodeActions(doc) {
          const raw = (await bridge.request("textDocument/codeAction", {
            textDocument: { uri: doc.uri.toString() },
          })) as Array<{ title: string; command: { title: string; command: string; arguments?: unknown[] } }> | null;
          return (raw ?? []).map((entry) => {
            const action = new vscode.CodeAction(entry.title, vscode.CodeActionKind.QuickFix);
            action.command = entry.command;
            return action;
          });
        },
      },
    ),
    vscode.commands.registerCommand("supacloud.explainNode", async (arg: unknown) => {
      try {
        const result = (await bridge.request("workspace/executeCommand", {
          command: "supacloud.explainNode",
          arguments: [arg],
        })) as { explanation?: string };
        output.appendLine(result.explanation ?? "No explanation returned.");
        output.show(true);
      } catch (err) {
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }),
    vscode.commands.registerCommand("supacloud.previewExpandedPipeline", async (arg: unknown) => {
      try {
        const result = (await bridge.request("workspace/executeCommand", {
          command: "supacloud.previewExpandedPipeline",
          arguments: [arg],
        })) as { subject?: string; code?: string };
        const code = result.code ?? "// No expanded pipeline returned.";
        if (vscode.workspace.openTextDocument && vscode.window.showTextDocument) {
          const previewDoc = await vscode.workspace.openTextDocument({ content: code, language: "typescript" });
          await vscode.window.showTextDocument(previewDoc, { preview: true });
        } else {
          output.appendLine(code);
          output.show(true);
        }
      } catch (err) {
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }),
    vscode.commands.registerCommand("supacloud.previewAspectDiff", async (arg: unknown) => {
      try {
        const result = (await bridge.request("workspace/executeCommand", {
          command: "supacloud.previewAspectDiff",
          arguments: [arg],
        })) as { subject?: string; diff?: string };
        const diff = result.diff ?? "# No aspect diff returned.";
        if (vscode.workspace.openTextDocument && vscode.window.showTextDocument) {
          const previewDoc = await vscode.workspace.openTextDocument({ content: diff, language: "diff" });
          await vscode.window.showTextDocument(previewDoc, { preview: true });
        } else {
          output.appendLine(diff);
          output.show(true);
        }
      } catch (err) {
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }),
    vscode.commands.registerCommand("supacloud.applyDiagnosticFix", async (arg: unknown) => {
      try {
        await bridge.request("workspace/executeCommand", {
          command: "supacloud.applyDiagnosticFix",
          arguments: [arg],
        });
        vscode.window.showInformationMessage("Applied verified SupaCloud compiler fix.");
      } catch (err) {
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }),
    vscode.commands.registerCommand("supacloud.restartLanguageServer", () => {
      diagnosticCollection.clear();
      bridge.stop();
      bridge.start();
    }),
  );
}

export function deactivate(): void {}
