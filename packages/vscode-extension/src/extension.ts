import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

interface VsCodeOutputChannel {
  appendLine(line: string): void;
  show(preserveFocus?: boolean): void;
  dispose(): void;
}

interface VsCodeDisposable {
  dispose(): void;
}

interface VsCodeExtensionContext {
  subscriptions: VsCodeDisposable[];
}

interface VsCodeWorkspace {
  workspaceFolders?: ReadonlyArray<{ uri: { fsPath: string } }>;
  getConfiguration(section: string): { get<T>(key: string, defaultValue: T): T };
  onDidOpenTextDocument(listener: (doc: { uri: { toString(): string }; languageId: string; getText(): string }) => void): VsCodeDisposable;
  onDidChangeTextDocument(listener: (event: { document: { uri: { toString(): string }; languageId: string; getText(): string } }) => void): VsCodeDisposable;
  onDidSaveTextDocument(listener: (doc: { uri: { toString(): string }; languageId: string }) => void): VsCodeDisposable;
}

interface VsCodeApi {
  window: {
    createOutputChannel(name: string): VsCodeOutputChannel;
    showInformationMessage(message: string): void;
    showErrorMessage(message: string): void;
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

class StdioLspBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();

  constructor(
    private readonly compilerCommand: string,
    private readonly rootDir: string,
    private readonly output: VsCodeOutputChannel,
    private readonly onDiagnostics: (uri: string, diagnostics: unknown[]) => void,
  ) {}

  start(): void {
    if (this.child) return;
    this.output.appendLine(`[supacloud-lsp] starting: ${this.compilerCommand} lsp --root ${this.rootDir}`);
    const child = spawn(this.compilerCommand, ["lsp", "--root", this.rootDir], {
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
    }).then(() => this.notify("initialized", {}));
  }

  private drain(): void {
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
      const match = headerText.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const len = Number(match[1]);
      const frameEnd = headerEnd + 4 + len;
      if (this.buffer.byteLength < frameEnd) break;
      const body = this.buffer.subarray(headerEnd + 4, frameEnd).toString("utf8");
      this.buffer = this.buffer.subarray(frameEnd);
      try {
        const msg = JSON.parse(body) as {
          id?: number;
          method?: string;
          params?: { uri?: string; diagnostics?: unknown[] };
          result?: unknown;
          error?: { message?: string };
        };
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const waiter = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) waiter.reject(new Error(msg.error.message ?? "LSP request failed"));
          else waiter.resolve(msg.result);
        } else if (msg.method === "textDocument/publishDiagnostics" && msg.params?.uri) {
          this.onDiagnostics(msg.params.uri, msg.params.diagnostics ?? []);
        }
      } catch {
        // Ignore malformed frame from child stderr leakage.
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

function resolveCompilerBinary(workspaceRoot: string, configuredPath: string): string {
  if (configuredPath.trim()) return resolve(workspaceRoot, configuredPath.trim());
  const localBin = join(workspaceRoot, "node_modules", ".bin", "supacloud-compiler");
  if (existsSync(localBin)) return localBin;
  return "supacloud-compiler";
}

export function activate(context: VsCodeExtensionContext): void {
  // Dynamically require vscode only when hosted inside VS Code.
  const req = createRequire(import.meta.url);
  const vscode = req("vscode") as VsCodeApi;
  const output = vscode.window.createOutputChannel("SupaCloud Compiler");
  context.subscriptions.push(output);

  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
  const cfg = vscode.workspace.getConfiguration("supacloud");
  const rootSubdir = cfg.get<string>("rootDir", "src");
  const resolvedRoot = resolve(folder, rootSubdir);
  const compilerBin = resolveCompilerBinary(folder, cfg.get<string>("compilerPath", ""));

  const bridge = new StdioLspBridge(
    compilerBin,
    existsSync(resolvedRoot) ? resolvedRoot : folder,
    output,
    (uri, diagnostics) => {
      output.appendLine(`[diagnostics] ${uri}: ${diagnostics.length} item(s)`);
    },
  );
  bridge.start();

  context.subscriptions.push(
    { dispose: () => bridge.stop() },
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (doc.languageId !== "typescript") return;
      bridge.notify("textDocument/didOpen", {
        textDocument: { uri: doc.uri.toString(), languageId: "typescript", version: 1, text: doc.getText() },
      });
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.languageId !== "typescript") return;
      bridge.notify("textDocument/didChange", {
        textDocument: { uri: event.document.uri.toString(), version: Date.now() },
        contentChanges: [{ text: event.document.getText() }],
      });
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.languageId !== "typescript") return;
      bridge.notify("textDocument/didSave", { textDocument: { uri: doc.uri.toString() } });
    }),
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
      bridge.stop();
      bridge.start();
    }),
  );
}

export function deactivate(): void {}
