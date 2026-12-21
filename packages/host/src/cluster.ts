import { availableParallelism } from "node:os";

export interface BunNativeClusterOptions {
  /** Absolute path or `file://` URL to the worker module that boots `createApplication(...).start(...)`. */
  readonly workerEntrypoint: string | URL;
  /** Number of worker threads (`"auto"` resolves to `availableParallelism()`, clamped to `1..maxWorkers`). */
  readonly workers?: number | "auto";
  /** Upper bound when `workers === "auto"` (default: `32`). */
  readonly maxWorkers?: number;
  /** Hostname forwarded to each worker via `postMessage` startup config (default: `"0.0.0.0"`). */
  readonly hostname?: string;
  /** Port forwarded to each worker via `postMessage` startup config. */
  readonly port: number;
  /**
   * Enable kernel `SO_REUSEPORT` multi-worker socket sharing.
   * Defaults to `true` on Linux (`process.platform === "linux"`), where the kernel distributes
   * incoming TCP connections evenly across workers sharing `(hostname, port)`.
   * On macOS/Windows where `SO_REUSEPORT` does not load-balance across multiple sockets,
   * defaults to `false` and automatically clamps `workers` to `1` unless `forceMultiWorker` is set.
   */
  readonly reusePort?: boolean;
  /** Allow `workers > 1` even when `reusePort` is disabled (for example when workers bind `port: 0` in tests). */
  readonly forceMultiWorker?: boolean;
  /** Maximum milliseconds to wait for all workers to post `{ type: "ready" }` (default: `10_000`). */
  readonly startupTimeoutMs?: number;
  /** Maximum milliseconds to wait for workers to drain and exit on `stop()` (default: `5_000`). */
  readonly shutdownTimeoutMs?: number;
  /** Optional structured observer for worker errors. */
  readonly onWorkerError?: (workerIndex: number, error: Error) => void;
}

export interface BunNativeClusterWorkerStartupMessage {
  readonly type: "supacloud:cluster:start";
  readonly workerIndex: number;
  readonly workerCount: number;
  readonly hostname: string;
  readonly port: number;
  readonly reusePort: boolean;
}

export interface BunNativeClusterWorkerReadyMessage {
  readonly type: "supacloud:cluster:ready";
  readonly workerIndex: number;
  readonly port: number;
  readonly url?: string;
}

export interface BunNativeClusterHandle {
  readonly workerCount: number;
  readonly reusePort: boolean;
  readonly ports: readonly number[];
  stop(): Promise<void>;
}

export function isReusePortSupportedPlatform(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "linux";
}

export function resolveClusterWorkerCount(
  requested: number | "auto" | undefined,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly reusePort?: boolean;
    readonly forceMultiWorker?: boolean;
    readonly maxWorkers?: number;
    readonly detectedParallelism?: number;
  } = {},
): { readonly workerCount: number; readonly reusePort: boolean } {
  const platform = options.platform ?? process.platform;
  const maxWorkers = options.maxWorkers ?? 32;
  if (!Number.isSafeInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 256) {
    throw new TypeError("Invalid cluster maxWorkers: expected integer between 1 and 256");
  }
  const reusePort = options.reusePort ?? isReusePortSupportedPlatform(platform);
  if (reusePort && !isReusePortSupportedPlatform(platform) && options.forceMultiWorker !== true) {
    throw new Error(
      `Kernel SO_REUSEPORT load balancing is only supported on Linux (current platform: ${platform})`,
    );
  }

  let count: number;
  if (requested === undefined || requested === "auto") {
    const hw = options.detectedParallelism ?? availableParallelism();
    count = Math.min(Math.max(1, hw), maxWorkers);
  } else {
    if (!Number.isSafeInteger(requested) || requested < 1 || requested > maxWorkers) {
      throw new TypeError(`Invalid cluster workers count: expected integer between 1 and ${String(maxWorkers)}`);
    }
    count = requested;
  }

  if (!reusePort && options.forceMultiWorker !== true) {
    count = 1;
  }

  return { workerCount: count, reusePort };
}

/**
 * Spawn and supervise a multi-worker `Bun.Worker` HTTP cluster sharing bytecode in-process
 * and load-balancing via Linux `SO_REUSEPORT` (`Bun.serve({ reusePort: true })`).
 */
export async function startBunNativeCluster(
  options: BunNativeClusterOptions,
): Promise<BunNativeClusterHandle> {
  if (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65_535) {
    throw new TypeError("Invalid cluster port");
  }
  const hostname = options.hostname ?? "0.0.0.0";
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;
  const resolved = resolveClusterWorkerCount(options.workers, {
    ...(options.reusePort !== undefined ? { reusePort: options.reusePort } : {}),
    ...(options.forceMultiWorker !== undefined ? { forceMultiWorker: options.forceMultiWorker } : {}),
    ...(options.maxWorkers !== undefined ? { maxWorkers: options.maxWorkers } : {}),
  });

  const entryUrl = typeof options.workerEntrypoint === "string"
    ? options.workerEntrypoint
    : options.workerEntrypoint.href;

  const workers: Worker[] = [];
  const ports: number[] = new Array<number>(resolved.workerCount).fill(options.port);
  let stopping: Promise<void> | undefined;

  const terminateAll = async (): Promise<void> => {
    await Promise.all(
      workers.map(
        (worker) =>
          new Promise<void>((resolveDone) => {
            const timer = setTimeout(() => {
              worker.terminate();
              resolveDone();
            }, shutdownTimeoutMs);
            worker.addEventListener(
              "close",
              () => {
                clearTimeout(timer);
                resolveDone();
              },
              { once: true },
            );
            try {
              worker.postMessage({ type: "supacloud:cluster:stop" });
            } catch {
              clearTimeout(timer);
              worker.terminate();
              resolveDone();
            }
          }),
      ),
    );
  };

  try {
    await Promise.all(
      Array.from({ length: resolved.workerCount }, (_, index) => {
        return new Promise<void>((resolveReady, rejectReady) => {
          const worker = new Worker(entryUrl, { type: "module" });
          workers.push(worker);

          const timer = setTimeout(() => {
            rejectReady(
              new Error(`Cluster worker ${String(index)} timed out after ${String(startupTimeoutMs)}ms`),
            );
          }, startupTimeoutMs);

          const onMessage = (event: MessageEvent<unknown>) => {
            const payload = event.data;
            if (
              typeof payload === "object"
              && payload !== null
              && (payload as { type?: unknown }).type === "supacloud:cluster:ready"
            ) {
              clearTimeout(timer);
              worker.removeEventListener("message", onMessage);
              const reportedPort = (payload as { port?: unknown }).port;
              if (typeof reportedPort === "number" && Number.isSafeInteger(reportedPort)) {
                ports[index] = reportedPort;
              }
              resolveReady();
            }
          };

          worker.addEventListener("message", onMessage);
          worker.addEventListener("error", (errEvent) => {
            clearTimeout(timer);
            const err = errEvent instanceof ErrorEvent && errEvent.error instanceof Error
              ? errEvent.error
              : new Error(errEvent instanceof ErrorEvent ? errEvent.message : `Cluster worker ${String(index)} failed`);
            options.onWorkerError?.(index, err);
            rejectReady(err);
          });

          const startMsg: BunNativeClusterWorkerStartupMessage = {
            type: "supacloud:cluster:start",
            workerIndex: index,
            workerCount: resolved.workerCount,
            hostname,
            port: options.port,
            reusePort: resolved.reusePort,
          };
          worker.postMessage(startMsg);
        });
      }),
    );
  } catch (startupErr) {
    for (const w of workers) w.terminate();
    throw startupErr;
  }

  return Object.freeze({
    workerCount: resolved.workerCount,
    reusePort: resolved.reusePort,
    ports: Object.freeze([...ports]),
    stop(): Promise<void> {
      stopping ??= terminateAll();
      return stopping;
    },
  });
}
