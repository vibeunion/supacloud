import { spawn } from "node:child_process";

const MAX_CAPTURE_BYTES = 256 * 1024;

export interface SpawnBinaryResult {
  readonly exitCode: number;
  readonly stdout: string;
}

export interface SpawnBinaryOptions {
  readonly captureStdout?: boolean;
  readonly maxStdoutBytes?: number;
  readonly signal: AbortSignal;
  readonly createAbortError: () => Error;
  readonly createUnavailableError: () => Error;
}

interface BunSubprocessLike {
  readonly stdout: ReadableStream<Uint8Array> | number | null;
  readonly exited: Promise<number>;
  kill(): void;
}

interface BunRuntimeLike {
  spawn(options: {
    cmd: string[];
    stdin: "ignore";
    stdout: "ignore" | "pipe";
    stderr: "ignore";
  }): BunSubprocessLike;
}

function getBunRuntime(): BunRuntimeLike | undefined {
  const candidate = (globalThis as { Bun?: unknown }).Bun;
  if (candidate && typeof candidate === "object" && "spawn" in candidate) {
    const spawnFn = (candidate as { spawn?: unknown }).spawn;
    if (typeof spawnFn === "function") {
      return candidate as BunRuntimeLike;
    }
  }
  return undefined;
}

async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
  createAbortError: () => Error,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) throw createAbortError();
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        throw new Error("STDOUT_LIMIT_EXCEEDED");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

/**
 * Spawns a short-lived native helper binary using Bun.spawn when available,
 * falling back to node:child_process under Node.js 24+.
 */
export async function spawnBinary(
  executable: string,
  args: readonly string[],
  options: SpawnBinaryOptions,
): Promise<SpawnBinaryResult> {
  const {
    captureStdout = false,
    maxStdoutBytes = MAX_CAPTURE_BYTES,
    signal,
    createAbortError,
    createUnavailableError,
  } = options;

  if (signal.aborted) throw createAbortError();

  const bunRuntime = getBunRuntime();
  if (bunRuntime) {
    let child: BunSubprocessLike;
    try {
      child = bunRuntime.spawn({
        cmd: [executable, ...args],
        stdin: "ignore",
        stdout: captureStdout ? "pipe" : "ignore",
        stderr: "ignore",
      });
    } catch {
      throw createUnavailableError();
    }
    const abort = () => {
      try { child.kill(); } catch { /* ignore */ }
    };
    if (signal.aborted) {
      abort();
      throw createAbortError();
    }
    signal.addEventListener("abort", abort, { once: true });
    try {
      const stdoutPromise = captureStdout && child.stdout && typeof child.stdout !== "number"
        ? readBoundedStream(child.stdout, maxStdoutBytes, signal, createAbortError)
        : Promise.resolve("");
      const [exitCode, stdout] = await Promise.all([child.exited, stdoutPromise]);
      if (signal.aborted) throw createAbortError();
      return { exitCode, stdout };
    } catch (error) {
      if (signal.aborted) throw createAbortError();
      if (error instanceof Error && error.message === "STDOUT_LIMIT_EXCEEDED") {
        throw error;
      }
      throw createUnavailableError();
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  return await new Promise<SpawnBinaryResult>((resolve, reject) => {
    let settled = false;
    const child = spawn(executable, [...args], {
      stdio: ["ignore", captureStdout ? "pipe" : "ignore", "ignore"],
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(err);
    };

    const onAbort = () => {
      try { child.kill(); } catch { /* ignore */ }
      finishError(createAbortError());
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    if (captureStdout && child.stdout) {
      child.stdout.on("data", (chunk: Buffer) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxStdoutBytes) {
          try { child.kill(); } catch { /* ignore */ }
          finishError(new Error("STDOUT_LIMIT_EXCEEDED"));
          return;
        }
        chunks.push(chunk);
      });
    }

    child.once("error", () => {
      if (signal.aborted) finishError(createAbortError());
      else finishError(createUnavailableError());
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) {
        reject(createAbortError());
        return;
      }
      const stdout = captureStdout ? Buffer.concat(chunks).toString("utf8") : "";
      resolve({ exitCode: code ?? 1, stdout });
    });
  });
}
