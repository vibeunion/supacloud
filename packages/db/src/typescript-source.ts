/** Lightweight TS 7 AST entrypoints for modules that must bundle without the full tooling surface. */
import { API } from "typescript/async";
import { type Node, type ScriptKind, type SourceFile } from "typescript/ast";

const SYNTAX_API_IDLE_MS = 250;

interface SharedSyntaxApiEntry {
  readonly api: API;
  active: number;
  broken: boolean;
  closing: boolean;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

let sharedEntry: SharedSyntaxApiEntry | undefined;

export function isClosedSyntaxApiError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return (
    message.includes("Connection is closed")
    || message.includes("Connection is disposed")
    || message.includes("Client is closed")
    || message.includes("Client is closing")
    || message.includes("API session is closed")
    || message.includes("write EPIPE")
    || message.includes("ERR_STREAM_DESTROYED")
  );
}

function clearIdleTimer(entry: SharedSyntaxApiEntry): void {
  if (entry.idleTimer !== undefined) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
}

function closeEntry(entry: SharedSyntaxApiEntry): void {
  if (entry.closing) return;
  entry.closing = true;
  clearIdleTimer(entry);
  if (sharedEntry === entry) {
    sharedEntry = undefined;
  }
  try {
    entry.api.clearSourceFileCache();
  } catch {
    // Ignore cache cleanup errors when the underlying RPC transport already closed.
  }
  void entry.api.close().catch(() => {});
}

function scheduleIdleClose(entry: SharedSyntaxApiEntry): void {
  clearIdleTimer(entry);
  if (entry.broken || entry.closing) {
    if (entry.active === 0) closeEntry(entry);
    return;
  }
  const timer = setTimeout(() => {
    entry.idleTimer = undefined;
    if (entry.active === 0) {
      closeEntry(entry);
    }
  }, SYNTAX_API_IDLE_MS);
  timer.unref?.();
  entry.idleTimer = timer;
}

function acquireSharedSyntaxApi(): SharedSyntaxApiEntry {
  if (sharedEntry && !sharedEntry.broken && !sharedEntry.closing) {
    clearIdleTimer(sharedEntry);
    sharedEntry.active += 1;
    return sharedEntry;
  }
  const entry: SharedSyntaxApiEntry = {
    api: new API(),
    active: 1,
    broken: false,
    closing: false,
    idleTimer: undefined,
  };
  sharedEntry = entry;
  return entry;
}

function markBroken(entry: SharedSyntaxApiEntry): void {
  entry.broken = true;
  if (sharedEntry === entry) {
    sharedEntry = undefined;
  }
}

function releaseSharedSyntaxApi(entry: SharedSyntaxApiEntry): void {
  entry.active = Math.max(0, entry.active - 1);
  if (entry.active === 0) {
    scheduleIdleClose(entry);
  }
}

/**
 * Runs an idempotent syntax/printer/transpile request against a pooled `tsgo` API
 * session, automatically recreating the session once if the underlying RPC pipe
 * was closed externally and auto-disposing after a short unreffed idle window.
 */
export async function withSharedSyntaxApi<T>(run: (api: API) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const entry = acquireSharedSyntaxApi();
    try {
      return await run(entry.api);
    } catch (error) {
      if (isClosedSyntaxApiError(error)) {
        markBroken(entry);
        if (attempt === 0) {
          continue;
        }
      }
      throw error;
    } finally {
      releaseSharedSyntaxApi(entry);
    }
  }
  throw new Error("Unreachable shared TypeScript syntax API retry state");
}

/** Exposes the currently pooled `API` instance for unit-test lifecycle assertions only. */
export function peekSharedSyntaxApiForTesting(): API | undefined {
  return sharedEntry?.api;
}

/** Keep the parser and remote lease alive for the whole AST visit. */
export async function withSourceFile<T>(
  fileName: string,
  text: string,
  visit: (source: SourceFile) => T | Promise<T>,
  scriptKind?: ScriptKind,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const entry = acquireSharedSyntaxApi();
    let lease: Awaited<ReturnType<API["createSourceFile"]>>;
    try {
      lease = await entry.api.createSourceFile(fileName, text, { scriptKind });
    } catch (error) {
      const retry = isClosedSyntaxApiError(error) && attempt === 0;
      if (isClosedSyntaxApiError(error)) {
        markBroken(entry);
      }
      releaseSharedSyntaxApi(entry);
      if (retry) continue;
      throw error;
    }
    try {
      await using retained = lease;
      return await visit(retained.sourceFile);
    } catch (error) {
      if (isClosedSyntaxApiError(error)) {
        markBroken(entry);
      }
      throw error;
    } finally {
      releaseSharedSyntaxApi(entry);
    }
  }
  throw new Error("Unreachable withSourceFile retry state");
}

/** Parse local syntax only; callers must finish AST work before the returned file is released remotely. */
export async function createSourceFile(
  fileName: string,
  text: string,
  _target?: number,
  _parents = true,
  scriptKind?: ScriptKind,
): Promise<SourceFile> {
  return await withSourceFile(fileName, text, (source) => source, scriptKind);
}

export function forEachChild<T>(node: Node, visit: (child: Node) => T): T | undefined {
  return node.forEachChild(visit);
}
