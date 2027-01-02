import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamMessageReader, StreamMessageWriter, type Message } from "vscode-jsonrpc/node";
import { findPlatformMigrationFixes, rangesOverlap } from "./migration-quickfixes";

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
  onDidCloseTextDocument?(listener: (doc: VsCodeTextDocument) => void): VsCodeDisposable;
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
  WorkspaceEdit?: new () => {
    replace(uri: unknown, range: VsCodeRange, newText: string): void;
  };
  CodeAction: new (title: string, kind: unknown) => {
    command?: { title: string; command: string; arguments?: unknown[] };
    edit?: unknown;
    isPreferred?: boolean;
    diagnostics?: VsCodeDiagnosticItem[];
  };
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
      provider: { provideCodeActions(doc: VsCodeTextDocument, range?: VsCodeRange): Promise<unknown[]> },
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

const LSP_REQUEST_CANCELLED_CODE = -32800;

class LspRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = "LspRpcError";
  }
}

function isCancelledLspError(err: unknown): boolean {
  return err instanceof LspRpcError && err.code === LSP_REQUEST_CANCELLED_CODE;
}

interface PendingRpc {
  readonly uri?: string;
  resolve(value: unknown): void;
  reject(err: Error): void;
}

interface LspDiagnosticPayload {
  readonly range: { start: { line: number; character: number }; end: { line: number; character: number } };
  readonly message: string;
  readonly severity: number;
  readonly code?: string;
}

export interface StdioLspBridgeOptions {
  readonly debounceMs?: number;
  readonly baseRestartDelayMs?: number;
  readonly maxRestartAttempts?: number;
}

export class StdioLspBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private reader: StreamMessageReader | null = null;
  private writer: StreamMessageWriter | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly openDocuments = new Map<string, { languageId: string; version: number; text: string }>();
  private readonly pendingDocChanges = new Map<string, { version: number; text: string }>();
  private readonly docChangeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private restartAttempts = 0;
  private stopped = false;
  private readonly debounceMs: number;
  private readonly baseRestartDelayMs: number;
  private readonly maxRestartAttempts: number;

  constructor(
    private readonly compilerCommand: string,
    private readonly rootDir: string,
    private readonly output: VsCodeOutputChannel,
    private readonly onDiagnostics: (uri: string, diagnostics: readonly LspDiagnosticPayload[]) => void,
    options: StdioLspBridgeOptions = {},
  ) {
    this.debounceMs = options.debounceMs ?? 120;
    this.baseRestartDelayMs = options.baseRestartDelayMs ?? 500;
    this.maxRestartAttempts = options.maxRestartAttempts ?? 5;
  }

  start(): void {
    this.stopped = false;
    this.restartAttempts = 0;
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.spawnServer();
  }

  private spawnServer(): void {
    if (this.child || this.stopped) return;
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
    const reader = new StreamMessageReader(child.stdout, "utf-8");
    const writer = new StreamMessageWriter(child.stdin, "utf-8");
    this.child = child;
    this.reader = reader;
    this.writer = writer;

    reader.onError((err) => {
      this.output.appendLine(`[supacloud-lsp] transport error: ${err.message}`);
    });
    reader.listen((rawMsg: Message) => {
      this.handleIncomingMessage(rawMsg);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      this.output.appendLine(`[stderr] ${chunk.toString("utf8").trimEnd()}`);
    });
    child.on("error", (err: Error) => {
      this.output.appendLine(`[supacloud-lsp] process error: ${err.message}`);
    });
    child.on("exit", (code: number | null) => {
      if (this.child !== child) return;
      this.output.appendLine(`[supacloud-lsp] exited with code ${code ?? "null"}`);
      reader.dispose();
      writer.dispose();
      this.child = null;
      this.reader = null;
      this.writer = null;
      for (const item of this.pending.values()) {
        item.reject(new Error("SupaCloud language server exited"));
      }
      this.pending.clear();

      if (!this.stopped) {
        if (this.restartAttempts < this.maxRestartAttempts) {
          const delayMs = this.baseRestartDelayMs * (2 ** this.restartAttempts);
          this.restartAttempts += 1;
          this.output.appendLine(
            `[supacloud-lsp] scheduling crash-restart ${this.restartAttempts}/${this.maxRestartAttempts} in ${delayMs}ms`,
          );
          const timer = setTimeout(() => {
            this.restartTimer = null;
            if (!this.stopped) {
              this.spawnServer();
            }
          }, delayMs);
          timer.unref?.();
          this.restartTimer = timer;
        } else {
          this.output.appendLine(
            `[supacloud-lsp] max crash-restart attempts (${this.maxRestartAttempts}) reached; halting auto-restart`,
          );
        }
      }
    });

    void this.request("initialize", {
      processId: process.pid,
      rootPath: this.rootDir,
      rootUri: `file://${this.rootDir}`,
      capabilities: {},
    }).then(
      () => {
        if (this.child !== child || this.stopped) return;
        this.restartAttempts = 0;
        this.notify("initialized", {});
        for (const [uri, doc] of this.openDocuments.entries()) {
          this.notify("textDocument/didOpen", {
            textDocument: {
              uri,
              languageId: doc.languageId,
              version: doc.version,
              text: doc.text,
            },
          });
        }
      },
      (err: unknown) => {
        this.output.appendLine(
          `[supacloud-lsp] initialize cancelled: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );
  }

  private handleIncomingMessage(rawMsg: Message): void {
    if (!rawMsg || typeof rawMsg !== "object") return;
    const msg = rawMsg as {
      id?: number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new LspRpcError(msg.error.message ?? "LSP error", msg.error.code));
      } else {
        entry.resolve(msg.result);
      }
    } else if (msg.method === "textDocument/publishDiagnostics") {
      const p = (msg.params ?? {}) as { uri?: string; diagnostics?: LspDiagnosticPayload[] };
      if (p.uri && Array.isArray(p.diagnostics)) {
        this.onDiagnostics(p.uri, p.diagnostics);
      }
    }
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (!this.child || !this.writer) return;
    void this.writer.write(payload as unknown as Message).catch(() => {
      // Ignore write failures when child stdio closes concurrently.
    });
  }

  notify(method: string, params: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  cancelRequest(id: number): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    this.notify("$/cancelRequest", { id });
    entry.reject(new LspRpcError("Request cancelled", LSP_REQUEST_CANCELLED_CODE));
  }

  cancelRequestsForUri(uri: string): void {
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.uri === uri) {
        this.pending.delete(id);
        this.notify("$/cancelRequest", { id });
        entry.reject(new LspRpcError("Request cancelled", LSP_REQUEST_CANCELLED_CODE));
      }
    }
  }

  didOpenDocument(uri: string, languageId: string, text: string): void {
    this.clearPendingDocumentTimer(uri);
    this.pendingDocChanges.delete(uri);
    this.openDocuments.set(uri, { languageId, version: 1, text });
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text },
    });
  }

  scheduleDocumentChange(uri: string, languageId: string, text: string): void {
    this.cancelRequestsForUri(uri);
    const prev = this.openDocuments.get(uri);
    const version = (prev?.version ?? 1) + 1;
    this.openDocuments.set(uri, { languageId: prev?.languageId ?? languageId, version, text });
    this.pendingDocChanges.set(uri, { version, text });
    this.clearPendingDocumentTimer(uri);

    const timer = setTimeout(() => {
      this.docChangeTimers.delete(uri);
      this.flushDocumentChange(uri);
    }, this.debounceMs);
    timer.unref?.();
    this.docChangeTimers.set(uri, timer);
  }

  flushDocumentChange(uri: string): void {
    this.clearPendingDocumentTimer(uri);
    const pendingChange = this.pendingDocChanges.get(uri);
    if (!pendingChange) return;
    this.pendingDocChanges.delete(uri);
    this.notify("textDocument/didChange", {
      textDocument: { uri, version: pendingChange.version },
      contentChanges: [{ text: pendingChange.text }],
    });
  }

  didSaveDocument(uri: string): void {
    this.flushDocumentChange(uri);
    this.notify("textDocument/didSave", { textDocument: { uri } });
  }

  didCloseDocument(uri: string): void {
    this.clearPendingDocumentTimer(uri);
    this.pendingDocChanges.delete(uri);
    this.cancelRequestsForUri(uri);
    this.openDocuments.delete(uri);
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  private clearPendingDocumentTimer(uri: string): void {
    const existing = this.docChangeTimers.get(uri);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.docChangeTimers.delete(uri);
    }
  }

  request(method: string, params: unknown, options?: { readonly uri?: string }): Promise<unknown> {
    if (options?.uri) {
      this.flushDocumentChange(options.uri);
    }
    if (!this.child || !this.writer) {
      return Promise.reject(new Error("SupaCloud LSP is not running"));
    }
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, {
        ...(options?.uri !== undefined ? { uri: options.uri } : {}),
        resolve: resolvePromise,
        reject: rejectPromise,
      });
      this.writeMessage({ jsonrpc: "2.0", id, method, params });
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    for (const timer of this.docChangeTimers.values()) {
      clearTimeout(timer);
    }
    this.docChangeTimers.clear();
    this.pendingDocChanges.clear();

    if (!this.child) return;
    const proc = this.child;
    const currentReader = this.reader;
    const currentWriter = this.writer;
    if (currentWriter) {
      void currentWriter.write({ jsonrpc: "2.0", method: "shutdown", params: null } as unknown as Message).catch(() => {});
      void currentWriter.write({ jsonrpc: "2.0", method: "exit", params: null } as unknown as Message).catch(() => {});
    }
    this.child = null;
    this.reader = null;
    this.writer = null;
    currentReader?.dispose();
    currentWriter?.dispose();
    for (const entry of this.pending.values()) {
      entry.reject(new Error("SupaCloud language server stopped"));
    }
    this.pending.clear();
    proc.kill();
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
  const workspaceFolders = vscode.workspace.workspaceFolders?.length
    ? vscode.workspace.workspaceFolders.map((wf) => wf.uri.fsPath)
    : [process.cwd()];
  const cfg = vscode.workspace.getConfiguration("supacloud");
  const rootSubdir = cfg.get<string>("rootDir", "src");
  const configuredCompiler = cfg.get<string>("compilerPath", "");

  const toVsRange = (r: { start: { line: number; character: number }; end: { line: number; character: number } }) =>
    new vscode.Range(
      new vscode.Position(r.start.line, r.start.character),
      new vscode.Position(r.end.line, r.end.character),
    );

  const latestLspDiagnostics = new Map<string, VsCodeDiagnosticItem[]>();
  const buildMigrationDiagnostics = (doc: VsCodeTextDocument | undefined): VsCodeDiagnosticItem[] => {
    if (!doc || (doc.languageId !== "typescript" && doc.languageId !== "typescriptreact")) return [];
    return findPlatformMigrationFixes(doc.getText()).map((fix) => {
      const diag = new vscode.Diagnostic(
        toVsRange(fix.range),
        fix.message,
        vscode.DiagnosticSeverity.Warning,
      );
      diag.source = "supacloud-migration";
      diag.code = fix.code;
      return diag;
    });
  };
  const refreshCombinedDiagnostics = (uri: string, docOverride?: VsCodeTextDocument): void => {
    const doc = docOverride ?? (vscode.workspace.textDocuments ?? []).find((d) => d.uri.toString() === uri);
    const lspItems = latestLspDiagnostics.get(uri) ?? [];
    const migrationItems = buildMigrationDiagnostics(doc);
    diagnosticCollection.set(vscode.Uri.parse(uri), [...lspItems, ...migrationItems]);
  };

  const bridges = new Map<string, StdioLspBridge>();
  const createBridgeForFolder = (folder: string): StdioLspBridge => {
    const resolvedRoot = resolve(folder, rootSubdir);
    const compilerBin = resolveCompilerBinary(extensionRoot, folder, configuredCompiler);
    const instance = new StdioLspBridge(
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
        latestLspDiagnostics.set(uri, mapped);
        refreshCombinedDiagnostics(uri);
      },
    );
    instance.start();
    return instance;
  };
  for (const folder of workspaceFolders) {
    bridges.set(folder, createBridgeForFolder(folder));
  }
  const resolveFolderForUri = (uri: string): string => {
    let targetPath = "";
    if (uri.startsWith("file://")) {
      try {
        targetPath = fileURLToPath(uri);
      } catch {
        targetPath = uri.slice("file://".length);
      }
    }
    const matched = [...bridges.keys()]
      .sort((a, b) => b.length - a.length)
      .find((folder) => targetPath === folder || targetPath.startsWith(`${folder}/`) || targetPath.startsWith(`${folder}\\`));
    return matched ?? workspaceFolders[0]!;
  };
  const bridgeForUri = (uri: string): StdioLspBridge => {
    const folder = resolveFolderForUri(uri);
    const existing = bridges.get(folder);
    if (existing) return existing;
    const created = createBridgeForFolder(folder);
    bridges.set(folder, created);
    return created;
  };
  const bridge: Pick<StdioLspBridge, "request" | "start" | "stop"> = {
    request: (method, params, options) => bridgeForUri(options?.uri ?? "").request(method, params, options),
    start: () => {
      for (const b of bridges.values()) b.start();
    },
    stop: () => {
      for (const b of bridges.values()) b.stop();
    },
  };

  const classifySupportedDoc = (doc: VsCodeTextDocument): { supported: boolean; languageId: string } => {
    const uri = doc.uri.toString();
    if (doc.languageId === "typescript") return { supported: true, languageId: "typescript" };
    if (doc.languageId === "typescriptreact") return { supported: true, languageId: "typescriptreact" };
    if (doc.languageId === "svelte" || uri.endsWith(".svelte")) {
      return { supported: true, languageId: "svelte" };
    }
    if (doc.languageId === "graphql" || uri.endsWith(".graphql") || uri.endsWith(".gql")) {
      return { supported: true, languageId: "graphql" };
    }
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
    { language: "typescriptreact" },
    { language: "svelte" },
    { language: "zmodel" },
    { language: "graphql" },
    { pattern: "**/*.zmodel" },
    { pattern: "**/*.graphql" },
    { pattern: "**/*.gql" },
    { pattern: "**/*.svelte" },
    { pattern: "**/*.read.sql" },
  ] as const;

  for (const doc of vscode.workspace.textDocuments ?? []) {
    const info = classifySupportedDoc(doc);
    if (info.supported) {
      const uri = doc.uri.toString();
      bridgeForUri(uri).didOpenDocument(uri, info.languageId, doc.getText());
      refreshCombinedDiagnostics(uri, doc);
    }
  }

  const requestForDoc = async <T>(method: string, uri: string, params: Record<string, unknown>): Promise<T | null> => {
    try {
      return (await bridgeForUri(uri).request(method, params, { uri })) as T | null;
    } catch (err) {
      if (isCancelledLspError(err)) return null;
      throw err;
    }
  };

  if (vscode.workspace.onDidCloseTextDocument) {
    context.subscriptions.push(
      vscode.workspace.onDidCloseTextDocument((doc) => {
        const info = classifySupportedDoc(doc);
        if (!info.supported) return;
        const uri = doc.uri.toString();
        latestLspDiagnostics.delete(uri);
        bridgeForUri(uri).didCloseDocument(uri);
      }),
    );
  }

  context.subscriptions.push(
    { dispose: () => bridge.stop() },
    vscode.workspace.onDidOpenTextDocument((doc) => {
      const info = classifySupportedDoc(doc);
      if (!info.supported) return;
      const uri = doc.uri.toString();
      bridgeForUri(uri).didOpenDocument(uri, info.languageId, doc.getText());
      refreshCombinedDiagnostics(uri, doc);
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      const info = classifySupportedDoc(event.document);
      if (!info.supported) return;
      const uri = event.document.uri.toString();
      bridgeForUri(uri).scheduleDocumentChange(uri, info.languageId, event.document.getText());
      refreshCombinedDiagnostics(uri, event.document);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const info = classifySupportedDoc(doc);
      if (!info.supported) return;
      const uri = doc.uri.toString();
      bridgeForUri(uri).didSaveDocument(uri);
    }),
    vscode.languages.registerCodeLensProvider(
      { language: "typescript" },
      {
        async provideCodeLenses(doc) {
          const uri = doc.uri.toString();
          const raw = await requestForDoc<
            Array<{ range: LspDiagnosticPayload["range"]; command: { title: string; command: string; arguments?: unknown[] } }>
          >("textDocument/codeLens", uri, { textDocument: { uri } });
          return (raw ?? []).map((item) => new vscode.CodeLens(toVsRange(item.range), item.command));
        },
      },
    ),
    vscode.languages.registerHoverProvider(
      tsAndZmodelSelector,
      {
        async provideHover(doc, pos) {
          const uri = doc.uri.toString();
          const raw = await requestForDoc<{ contents?: { value?: string } }>("textDocument/hover", uri, {
            textDocument: { uri },
            position: { line: pos.line, character: pos.character },
          });
          if (!raw?.contents?.value) return null;
          return { contents: [new vscode.MarkdownString(raw.contents.value)] };
        },
      },
    ),
    vscode.languages.registerDefinitionProvider(
      { language: "typescript" },
      {
        async provideDefinition(doc, pos) {
          const uri = doc.uri.toString();
          const raw = await requestForDoc<{ uri?: string; range?: LspDiagnosticPayload["range"] }>(
            "textDocument/definition",
            uri,
            {
              textDocument: { uri },
              position: { line: pos.line, character: pos.character },
            },
          );
          if (!raw?.uri || !raw.range) return null;
          return new vscode.Location(vscode.Uri.parse(raw.uri), toVsRange(raw.range));
        },
      },
    ),
    vscode.languages.registerReferenceProvider(
      { language: "typescript" },
      {
        async provideReferences(doc, pos) {
          const uri = doc.uri.toString();
          const raw = await requestForDoc<Array<{ uri: string; range: LspDiagnosticPayload["range"] }>>(
            "textDocument/references",
            uri,
            {
              textDocument: { uri },
              position: { line: pos.line, character: pos.character },
            },
          );
          return (raw ?? []).map((loc) => new vscode.Location(vscode.Uri.parse(loc.uri), toVsRange(loc.range)));
        },
      },
    ),
    vscode.languages.registerCompletionItemProvider(
      tsAndZmodelSelector,
      {
        async provideCompletionItems(doc, pos) {
          const uri = doc.uri.toString();
          const raw = await requestForDoc<{
            items?: Array<{ label: string; kind?: number; detail?: string; insertText?: string }>;
          }>("textDocument/completion", uri, {
            textDocument: { uri },
            position: { line: pos.line, character: pos.character },
          });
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
          const uri = doc.uri.toString();
          const raw = await requestForDoc<
            Array<{ position: { line: number; character: number }; label: string; kind?: number; paddingLeft?: boolean }>
          >("textDocument/inlayHint", uri, { textDocument: { uri } });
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
        async provideCodeActions(doc, selectionRange) {
          const uri = doc.uri.toString();
          const raw = await requestForDoc<
            Array<{ title: string; command: { title: string; command: string; arguments?: unknown[] } }>
          >("textDocument/codeAction", uri, { textDocument: { uri } }).catch(() => null);
          const actions: unknown[] = (raw ?? []).map((entry) => {
            const action = new vscode.CodeAction(entry.title, vscode.CodeActionKind.QuickFix);
            action.command = entry.command;
            return action;
          });
          if (doc.languageId === "typescript" && vscode.WorkspaceEdit) {
            const migrationFixes = findPlatformMigrationFixes(doc.getText()).filter((fix) =>
              selectionRange ? rangesOverlap(fix.range, selectionRange) : true,
            );
            for (const fix of migrationFixes) {
              const action = new vscode.CodeAction(fix.title, vscode.CodeActionKind.QuickFix);
              const wsEdit = new vscode.WorkspaceEdit();
              wsEdit.replace(vscode.Uri.parse(uri), toVsRange(fix.range), fix.replacement);
              action.edit = wsEdit;
              action.isPreferred = true;
              actions.push(action);
            }
          }
          return actions;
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
    vscode.commands.registerCommand("supacloud.previewAspectAde", async (arg: unknown) => {
      try {
        const result = (await bridge.request("workspace/executeCommand", {
          command: "supacloud.previewAspectAde",
          arguments: [arg],
        })) as { subject?: string; markdown?: string };
        const markdown = result.markdown ?? "# ADE Aspect Review\n\nNo aspect review returned.";
        if (vscode.workspace.openTextDocument && vscode.window.showTextDocument) {
          const previewDoc = await vscode.workspace.openTextDocument({ content: markdown, language: "markdown" });
          await vscode.window.showTextDocument(previewDoc, { preview: true });
        } else {
          output.appendLine(markdown);
          output.show(true);
        }
      } catch (err) {
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }),
    vscode.commands.registerCommand("supacloud.previewAspectDivorce", async (arg: unknown) => {
      try {
        const result = (await bridge.request("workspace/executeCommand", {
          command: "supacloud.previewAspectDivorce",
          arguments: [arg],
        })) as { subject?: string; diff?: string };
        const diff = result.diff ?? "# No static aspect divorce diff returned.";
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
    vscode.commands.registerCommand("supacloud.inspectFalsification", async (arg: unknown) => {
      try {
        const result = (await bridge.request("workspace/executeCommand", {
          command: "supacloud.inspectFalsification",
          arguments: [arg],
        })) as { subject?: string; markdown?: string };
        const markdown = result.markdown ?? "# Mechanized Governance Falsification Report\n\nNo report returned.";
        if (vscode.workspace.openTextDocument && vscode.window.showTextDocument) {
          const previewDoc = await vscode.workspace.openTextDocument({ content: markdown, language: "markdown" });
          await vscode.window.showTextDocument(previewDoc, { preview: true });
        } else {
          output.appendLine(markdown);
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
      latestLspDiagnostics.clear();
      diagnosticCollection.clear();
      bridge.stop();
      bridge.start();
    }),
  );
}

export function deactivate(): void {}
