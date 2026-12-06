import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { analyzeProject } from "./analyze";
import { createEditorCodeActions, toEditorDiagnostics } from "./diagnostics";
import { applyDiagnosticFix } from "./fixes";
import { createExecutionPlans, explainGraph } from "./inspect";
import type { ApplicationGraph, Diagnostic } from "./types";
import { validateGraph } from "./validate";

export interface JsonRpcRequest {
  readonly jsonrpc?: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: unknown;
}

export interface LspAnalysisResult {
  readonly graph: ApplicationGraph;
  readonly diagnostics: Diagnostic[];
}

export interface SupaCloudLanguageServerOptions {
  readonly rootDir?: string;
  readonly onNotification?: (notification: JsonRpcNotification) => void;
  readonly analyze?: (rootDir: string, unsavedBuffers?: ReadonlyMap<string, string>) => Promise<LspAnalysisResult>;
}

function uriToPath(uri: string): string {
  if (uri.startsWith("file://")) {
    return fileURLToPath(uri);
  }
  return resolve(uri);
}

function pathToUri(filePath: string): string {
  return pathToFileURL(resolve(filePath)).toString();
}

function inferProjectRoot(filePath: string, fallbackRoot: string): string {
  let cursor = dirname(resolve(filePath));
  while (cursor.length > 1) {
    if (
      existsSync(resolve(cursor, "supacloud.config.ts"))
      || existsSync(resolve(cursor, "supacloud.config.json"))
      || existsSync(resolve(cursor, "package.json"))
    ) {
      const srcDir = resolve(cursor, "src");
      return existsSync(srcDir) ? srcDir : cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return fallbackRoot;
}

function extractWordAt(text: string, line: number, character: number): string | null {
  const lines = text.split(/\r?\n/);
  const row = lines[line];
  if (!row) return null;
  let start = character;
  let end = character;
  while (start > 0 && /[A-Za-z0-9_$]/.test(row[start - 1]!)) start -= 1;
  while (end < row.length && /[A-Za-z0-9_$]/.test(row[end]!)) end += 1;
  const word = row.slice(start, end).trim();
  return word || null;
}

function findDeclarationLines(text: string): Array<{ line: number; decorator: string; symbol: string }> {
  const results: Array<{ line: number; decorator: string; symbol: string }> = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    const decMatch = trimmed.match(/^@(Module|Controller|Command|Job)\b/);
    if (!decMatch) continue;
    for (let look = i; look < Math.min(lines.length, i + 12); look += 1) {
      const clsMatch = lines[look]!.match(/\bclass\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (clsMatch) {
        results.push({ line: i, decorator: decMatch[1]!, symbol: clsMatch[1]! });
        break;
      }
    }
  }
  return results;
}

export class SupaCloudLanguageServer {
  private rootDir: string;
  private readonly openDocuments = new Map<string, string>();
  private cachedAnalysis: LspAnalysisResult | null = null;
  private shutdownRequested = false;

  constructor(private readonly options: SupaCloudLanguageServerOptions = {}) {
    this.rootDir = resolve(options.rootDir ?? process.cwd());
  }

  private emit(method: string, params: unknown): void {
    this.options.onNotification?.({ jsonrpc: "2.0", method, params });
  }

  private remapGraphPaths(graph: ApplicationGraph, fromRoot: string, toRoot: string): ApplicationGraph {
    const remapPath = (file: string): string => {
      const rel = relative(fromRoot, file);
      return rel.startsWith("..") ? file : resolve(toRoot, rel);
    };
    return {
      ...graph,
      modules: graph.modules.map((mod) => ({
        ...mod,
        file: remapPath(mod.file),
        providers: mod.providers.map((p) => ({ ...p, file: remapPath(p.file) })),
        controllers: mod.controllers.map((c) => ({ ...c, file: remapPath(c.file) })),
        aspects: mod.aspects?.map((a) => (a.file ? { ...a, file: remapPath(a.file) } : a)),
      })),
      resources: graph.resources?.map((r) => ({ ...r, file: remapPath(r.file) })),
      diagnostics: (graph.diagnostics ?? []).map((d) => ({
        ...d,
        ...(d.file ? { file: remapPath(d.file) } : {}),
        ...(d.fix && "targetFile" in d.fix ? { fix: { ...d.fix, targetFile: remapPath(d.fix.targetFile) } } : {}),
      })),
    };
  }

  private async runAnalysis(targetFilePath?: string): Promise<LspAnalysisResult> {
    const analyzeRoot = targetFilePath ? inferProjectRoot(targetFilePath, this.rootDir) : this.rootDir;
    const buffers = new Map<string, string>();
    for (const [uri, text] of this.openDocuments.entries()) {
      buffers.set(uriToPath(uri), text);
    }
    if (this.options.analyze) {
      this.cachedAnalysis = await this.options.analyze(analyzeRoot, buffers);
      return this.cachedAnalysis;
    }

    const overlaidDocs = [...buffers.entries()].filter(([file]) => {
      const rel = relative(analyzeRoot, file);
      return rel !== "" && !rel.startsWith("..");
    });

    if (overlaidDocs.length > 0 && existsSync(analyzeRoot)) {
      const shadowRoot = await mkdtemp(join(tmpdir(), "supacloud-lsp-shadow-"));
      try {
        await cp(analyzeRoot, shadowRoot, {
          recursive: true,
          filter: (src) => !src.includes("node_modules") && !src.includes(".git"),
        });
        for (const [file, content] of overlaidDocs) {
          const dest = resolve(shadowRoot, relative(analyzeRoot, file));
          await mkdir(dirname(dest), { recursive: true });
          await writeFile(dest, content, "utf8");
        }
        const shadowGraph = await analyzeProject(shadowRoot);
        const remappedGraph = this.remapGraphPaths(shadowGraph, shadowRoot, analyzeRoot);
        const validationDiagnostics = validateGraph(remappedGraph, { strict: true });
        const combined = [...(remappedGraph.diagnostics ?? []), ...validationDiagnostics];
        this.cachedAnalysis = { graph: remappedGraph, diagnostics: combined };
        return this.cachedAnalysis;
      } finally {
        await rm(shadowRoot, { recursive: true, force: true });
      }
    }

    const graph = await analyzeProject(analyzeRoot);
    const validationDiagnostics = validateGraph(graph, { strict: true });
    const combined = [...(graph.diagnostics ?? []), ...validationDiagnostics];
    this.cachedAnalysis = { graph, diagnostics: combined };
    return this.cachedAnalysis;
  }

  private async publishDiagnosticsForUri(uri: string): Promise<void> {
    const filePath = uriToPath(uri);
    const analysis = await this.runAnalysis(filePath);
    const matching = analysis.diagnostics.filter((diag) => !diag.file || resolve(diag.file) === resolve(filePath));
    this.emit("textDocument/publishDiagnostics", {
      uri,
      diagnostics: toEditorDiagnostics(matching),
    });
  }

  private async getDocumentText(uri: string): Promise<string> {
    const cached = this.openDocuments.get(uri);
    if (cached !== undefined) return cached;
    try {
      return await readFile(uriToPath(uri), "utf8");
    } catch {
      return "";
    }
  }

  async handleMessage(message: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const hasId = message.id !== undefined && message.id !== null;
    try {
      const result = await this.dispatch(message.method, message.params);
      if (!hasId) return null;
      return { jsonrpc: "2.0", id: message.id!, result };
    } catch (error) {
      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id: message.id!,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;

    switch (method) {
      case "initialize": {
        const rootUri = typeof p.rootUri === "string" ? p.rootUri : undefined;
        const rootPath = typeof p.rootPath === "string" ? p.rootPath : undefined;
        if (rootUri) this.rootDir = uriToPath(rootUri);
        else if (rootPath) this.rootDir = resolve(rootPath);
        return {
          capabilities: {
            textDocumentSync: 1,
            hoverProvider: true,
            definitionProvider: true,
            codeLensProvider: { resolveProvider: false },
            codeActionProvider: { codeActionKinds: ["quickfix"] },
            executeCommandProvider: {
              commands: ["supacloud.applyDiagnosticFix", "supacloud.explainNode"],
            },
          },
          serverInfo: {
            name: "supacloud-lsp",
            version: "0.1.0",
          },
        };
      }

      case "initialized":
        return null;

      case "shutdown":
        this.shutdownRequested = true;
        return null;

      case "exit":
        return { exited: this.shutdownRequested };

      case "textDocument/didOpen": {
        const td = (p.textDocument ?? {}) as { uri?: string; text?: string };
        if (td.uri && typeof td.text === "string") {
          this.openDocuments.set(td.uri, td.text);
          await this.publishDiagnosticsForUri(td.uri);
        }
        return null;
      }

      case "textDocument/didChange": {
        const td = (p.textDocument ?? {}) as { uri?: string };
        const changes = Array.isArray(p.contentChanges) ? (p.contentChanges as Array<{ text?: string }>) : [];
        const nextText = changes.at(-1)?.text;
        if (td.uri && typeof nextText === "string") {
          this.openDocuments.set(td.uri, nextText);
          await this.publishDiagnosticsForUri(td.uri);
        }
        return null;
      }

      case "textDocument/didSave": {
        const td = (p.textDocument ?? {}) as { uri?: string };
        if (td.uri) {
          await this.publishDiagnosticsForUri(td.uri);
        }
        return null;
      }

      case "textDocument/didClose": {
        const td = (p.textDocument ?? {}) as { uri?: string };
        if (td.uri) this.openDocuments.delete(td.uri);
        return null;
      }

      case "textDocument/codeLens": {
        const td = (p.textDocument ?? {}) as { uri?: string };
        if (!td.uri) return [];
        const filePath = uriToPath(td.uri);
        const text = await this.getDocumentText(td.uri);
        const analysis = this.cachedAnalysis ?? (await this.runAnalysis(filePath));
        const plans = createExecutionPlans(analysis.graph);
        const decls = findDeclarationLines(text);
        const lenses: Array<{
          range: { start: { line: number; character: number }; end: { line: number; character: number } };
          command: { title: string; command: string; arguments: unknown[] };
        }> = [];

        for (const decl of decls) {
          let title = `SupaCloud ${decl.decorator}: ${decl.symbol}`;
          let explainTarget = decl.symbol;
          if (decl.decorator === "Module") {
            const mod = analysis.graph.modules.find((m) => m.className === decl.symbol || m.name === decl.symbol);
            if (mod) {
              title = `DI Module: ${mod.providers.length} providers · ${mod.commands.length} commands · ${mod.controllers.length} controllers`;
              explainTarget = mod.name;
            }
          } else if (decl.decorator === "Command") {
            const cmdPlan = plans.find((plan) =>
              plan.kind === "command"
              && (plan.name === decl.symbol || analysis.graph.modules.some((m) =>
                m.commands.some((c) => c.className === decl.symbol && c.name === plan.name))));
            if (cmdPlan) {
              title = `Command Pipeline: ${cmdPlan.stages.join(" → ")}`;
              explainTarget = cmdPlan.module;
            }
          } else if (decl.decorator === "Job") {
            const jobPlan = plans.find((plan) =>
              plan.kind === "job"
              && (plan.name === decl.symbol || analysis.graph.modules.some((m) =>
                (m.jobs ?? []).some((j) => j.className === decl.symbol && j.name === plan.name))));
            if (jobPlan) {
              title = `Job Pipeline: ${jobPlan.stages.join(" → ")}`;
              explainTarget = jobPlan.module;
            }
          } else if (decl.decorator === "Controller") {
            const routePlans = plans.filter((plan) =>
              plan.kind === "route"
              && analysis.graph.modules.some((m) =>
                m.controllers.some((c) => c.className === decl.symbol && m.name === plan.module)));
            title = `Controller: ${routePlans.length} compiled routes`;
          }

          lenses.push({
            range: {
              start: { line: decl.line, character: 0 },
              end: { line: decl.line, character: decl.symbol.length + 1 },
            },
            command: {
              title,
              command: "supacloud.explainNode",
              arguments: [{ subject: explainTarget, uri: td.uri }],
            },
          });
        }
        return lenses;
      }

      case "textDocument/hover": {
        const td = (p.textDocument ?? {}) as { uri?: string };
        const pos = (p.position ?? {}) as { line?: number; character?: number };
        if (!td.uri || typeof pos.line !== "number" || typeof pos.character !== "number") return null;
        const text = await this.getDocumentText(td.uri);
        const word = extractWordAt(text, pos.line, pos.character);
        if (!word) return null;

        const analysis = this.cachedAnalysis ?? (await this.runAnalysis(uriToPath(td.uri)));
        try {
          const explanation = explainGraph(analysis.graph, word);
          return {
            contents: {
              kind: "markdown",
              value: `\`\`\`text\n${explanation}\n\`\`\``,
            },
          };
        } catch {
          // Check command / job class name match
          const plans = createExecutionPlans(analysis.graph);
          for (const mod of analysis.graph.modules) {
            const cmd = mod.commands.find((c) => c.className === word || c.name === word);
            if (cmd) {
              const plan = plans.find((pl) => pl.kind === "command" && pl.name === cmd.name);
              return {
                contents: {
                  kind: "markdown",
                  value: [
                    `### Durable Command \`${cmd.name}\``,
                    `- Module: \`${mod.name}\``,
                    `- Transaction: \`${cmd.transaction}\` | Idempotency: \`${cmd.idempotency}\``,
                    ...(cmd.permission ? [`- Permission: \`${cmd.permission}\``] : []),
                    ...(plan ? [`- Static Pipeline: \`${plan.stages.join(" → ")}\``] : []),
                  ].join("\n"),
                },
              };
            }
          }
          return null;
        }
      }

      case "textDocument/definition": {
        const td = (p.textDocument ?? {}) as { uri?: string };
        const pos = (p.position ?? {}) as { line?: number; character?: number };
        if (!td.uri || typeof pos.line !== "number" || typeof pos.character !== "number") return null;
        const text = await this.getDocumentText(td.uri);
        const word = extractWordAt(text, pos.line, pos.character);
        if (!word) return null;

        const analysis = this.cachedAnalysis ?? (await this.runAnalysis(uriToPath(td.uri)));
        const makeLoc = (file: string, line = 1) => ({
          uri: pathToUri(file),
          range: {
            start: { line: Math.max(0, line - 1), character: 0 },
            end: { line: Math.max(0, line - 1), character: 1 },
          },
        });

        for (const mod of analysis.graph.modules) {
          if (mod.name === word || mod.className === word) return makeLoc(mod.file, mod.line);
          const provider = mod.providers.find((pr) => pr.token === word || pr.useClass === word);
          if (provider) return makeLoc(provider.file, provider.line);
          const ctrl = mod.controllers.find((ct) => ct.className === word);
          if (ctrl) return makeLoc(ctrl.file, 1);
          const aspect = (mod.aspects ?? []).find((asp) => asp.name === word);
          if (aspect?.file) return makeLoc(aspect.file, 1);
        }
        const resource = (analysis.graph.resources ?? []).find((res) => res.name === word || res.className === word);
        if (resource) return makeLoc(resource.file, resource.line);
        return null;
      }

      case "textDocument/codeAction": {
        const td = (p.textDocument ?? {}) as { uri?: string };
        if (!td.uri) return [];
        const filePath = uriToPath(td.uri);
        const analysis = this.cachedAnalysis ?? (await this.runAnalysis(filePath));
        const matching = analysis.diagnostics.filter((diag) => !diag.file || resolve(diag.file) === resolve(filePath));
        return await createEditorCodeActions(matching, { rootDir: inferProjectRoot(filePath, this.rootDir) });
      }

      case "workspace/executeCommand": {
        const cmd = typeof p.command === "string" ? p.command : "";
        const args = Array.isArray(p.arguments) ? p.arguments : [];
        if (cmd === "supacloud.applyDiagnosticFix") {
          const arg = (args[0] ?? {}) as { fix?: NonNullable<Diagnostic["fix"]>; expectedSourceHash?: string };
          if (!arg.fix) throw new Error("Missing diagnostic fix payload");
          const applied = await applyDiagnosticFix(arg.fix, {
            rootDir: this.rootDir,
            dryRun: false,
            expectedSourceHash: arg.expectedSourceHash,
          });
          this.emit("supacloud/fixApplied", {
            uri: pathToUri(applied.file),
            changed: applied.changed,
          });
          return applied;
        }
        if (cmd === "supacloud.explainNode") {
          const arg = (args[0] ?? {}) as { subject?: string; uri?: string };
          const targetPath = arg.uri ? uriToPath(arg.uri) : undefined;
          const analysis = this.cachedAnalysis ?? (await this.runAnalysis(targetPath));
          if (!arg.subject) return { explanation: "No subject provided" };
          try {
            return { explanation: explainGraph(analysis.graph, arg.subject) };
          } catch (error) {
            return { explanation: error instanceof Error ? error.message : String(error) };
          }
        }
        throw new Error(`Unsupported SupaCloud LSP command: ${cmd}`);
      }

      default:
        return null;
    }
  }
}

export function encodeLspFrame(payload: unknown): Buffer {
  const json = JSON.stringify(payload);
  const body = Buffer.from(json, "utf8");
  const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

/**
 * Starts the zero-dependency JSON-RPC 2.0 stdio LSP loop (`Content-Length` framing).
 */
export function startStdioLanguageServer(options: SupaCloudLanguageServerOptions = {}): void {
  const server = new SupaCloudLanguageServer({
    ...options,
    onNotification: (notification) => {
      process.stdout.write(encodeLspFrame(notification));
    },
  });

  let buffer = Buffer.alloc(0);

  const processBuffer = async () => {
    while (true) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const headerText = buffer.subarray(0, headerEnd).toString("ascii");
      const lengthMatch = headerText.match(/Content-Length:\s*(\d+)/i);
      if (!lengthMatch) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }
      const contentLength = Number(lengthMatch[1]);
      const frameEnd = headerEnd + 4 + contentLength;
      if (buffer.byteLength < frameEnd) break;

      const bodyJson = buffer.subarray(headerEnd + 4, frameEnd).toString("utf8");
      buffer = buffer.subarray(frameEnd);

      try {
        const message = JSON.parse(bodyJson) as JsonRpcRequest;
        const response = await server.handleMessage(message);
        if (response) {
          process.stdout.write(encodeLspFrame(response));
        }
        if (message.method === "exit") {
          process.exit(0);
        }
      } catch (error) {
        if (error instanceof SyntaxError) continue;
      }
    }
  };

  process.stdin.on("data", (chunk: Buffer | string) => {
    const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    buffer = Buffer.concat([buffer, incoming]);
    void processBuffer();
  });
}
