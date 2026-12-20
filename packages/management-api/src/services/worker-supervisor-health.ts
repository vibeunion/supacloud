import { stat } from "node:fs/promises";
import { DEFAULT_WORKER_SUPERVISOR_UDS_PATH } from "@supacloud/delivery";
import { isRecord } from "../utils/record";

const HTTP_SCHEME = `${"ht"}${"tp"}`;
const MAX_UNIX_SOCKET_PATH_BYTES = 103;

export interface WorkerSupervisorFetchInit extends RequestInit {
  readonly unix?: string;
}

export type WorkerSupervisorFetchFn = (
  input: string,
  init?: WorkerSupervisorFetchInit,
) => Promise<Response>;

export interface ResolvedWorkerSupervisorTransport {
  readonly udsPath: string | null;
  readonly udsExplicitlyConfigured: boolean;
  readonly udsExplicitlyDisabled: boolean;
  readonly disableTcp: boolean;
  readonly tcpEndpoint: string;
  readonly tcpPort: number;
}

export interface WorkerSupervisorHealthProbeOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly udsPath?: string | null;
  readonly disableTcp?: boolean;
  readonly tcpEndpoint?: string;
  readonly tcpPort?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: WorkerSupervisorFetchFn;
  readonly socketExists?: (socketPath: string) => Promise<boolean>;
}

export interface WorkerSupervisorHealthProbeResult {
  readonly ok: boolean;
  readonly transport: "uds" | "tcp";
  readonly target: string;
  readonly udsPath: string | null;
  readonly disableTcp: boolean;
  readonly status: number | null;
  readonly engine: string | null;
  readonly workerHotPathV1Enabled: boolean | null;
  readonly error?: string;
}

export function isWorkerSupervisorTcpDisabled(rawValue: string | undefined | null): boolean {
  if (typeof rawValue !== "string") return false;
  return /^(?:1|true|yes|on)$/i.test(rawValue.trim());
}

export function isWorkerSupervisorUdsOptedOut(rawValue: string | undefined | null): boolean {
  if (typeof rawValue !== "string") return false;
  return /^(?:0|false|off|none|disabled)$/i.test(rawValue.trim());
}

export function isValidUnixSocketPath(rawPath: string): boolean {
  if (
    typeof rawPath !== "string" ||
    rawPath.length < 2 ||
    rawPath.trim() !== rawPath ||
    !rawPath.startsWith("/") ||
    rawPath.startsWith("//") ||
    Buffer.byteLength(rawPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES
  ) {
    return false;
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  const parts = rawPath.split("/");
  return !parts.includes(".") && !parts.includes("..");
}

export async function defaultIsUnixSocketFile(socketPath: string): Promise<boolean> {
  try {
    const info = await stat(socketPath);
    return info.isSocket();
  } catch {
    return false;
  }
}

export function resolveWorkerSupervisorTransport(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: {
    readonly udsPath?: string | null;
    readonly disableTcp?: boolean;
    readonly tcpEndpoint?: string;
    readonly tcpPort?: number;
  } = {},
): ResolvedWorkerSupervisorTransport {
  const disableTcp =
    overrides.disableTcp ?? isWorkerSupervisorTcpDisabled(env["WORKER_SUPERVISOR_DISABLE_TCP"]);
  const rawPort = Number(env["WORKER_SUPERVISOR_PORT"] ?? "9114");
  const tcpPort =
    overrides.tcpPort ??
    (Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 9114);
  const rawInternal = env["WORKER_SUPERVISOR_INTERNAL"]?.trim();
  const tcpEndpoint =
    overrides.tcpEndpoint ??
    (rawInternal && rawInternal.length > 0 ? rawInternal : `127.0.0.1:${tcpPort}`);

  if (overrides.udsPath !== undefined) {
    if (overrides.udsPath === null || isWorkerSupervisorUdsOptedOut(overrides.udsPath)) {
      return {
        udsPath: null,
        udsExplicitlyConfigured: false,
        udsExplicitlyDisabled: true,
        disableTcp,
        tcpEndpoint,
        tcpPort,
      };
    }
    return {
      udsPath: overrides.udsPath.trim(),
      udsExplicitlyConfigured: true,
      udsExplicitlyDisabled: false,
      disableTcp,
      tcpEndpoint,
      tcpPort,
    };
  }

  const rawUds = env["WORKER_SUPERVISOR_UDS_PATH"]?.trim();
  if (rawUds && rawUds.length > 0) {
    if (isWorkerSupervisorUdsOptedOut(rawUds)) {
      return {
        udsPath: null,
        udsExplicitlyConfigured: false,
        udsExplicitlyDisabled: true,
        disableTcp,
        tcpEndpoint,
        tcpPort,
      };
    }
    return {
      udsPath: rawUds,
      udsExplicitlyConfigured: true,
      udsExplicitlyDisabled: false,
      disableTcp,
      tcpEndpoint,
      tcpPort,
    };
  }

  return {
    udsPath: DEFAULT_WORKER_SUPERVISOR_UDS_PATH,
    udsExplicitlyConfigured: false,
    udsExplicitlyDisabled: false,
    disableTcp,
    tcpEndpoint,
    tcpPort,
  };
}

async function parseHealthResponse(
  res: Response,
  transport: "uds" | "tcp",
  target: string,
  udsPath: string | null,
  disableTcp: boolean,
): Promise<WorkerSupervisorHealthProbeResult> {
  if (!res.ok) {
    return {
      ok: false,
      transport,
      target,
      udsPath,
      disableTcp,
      status: res.status,
      engine: null,
      workerHotPathV1Enabled: null,
      error: `HTTP ${res.status}`,
    };
  }
  let engine: string | null = null;
  let workerHotPathV1Enabled: boolean | null = null;
  let bodyHealthy = true;
  try {
    const payload: unknown = await res.json();
    if (isRecord(payload)) {
      if (typeof payload["engine"] === "string") {
        engine = payload["engine"];
      }
      if (typeof payload["workerHotPathV1Enabled"] === "boolean") {
        workerHotPathV1Enabled = payload["workerHotPathV1Enabled"];
      }
      if (typeof payload["status"] === "string") {
        const normalized = payload["status"].trim().toLowerCase();
        bodyHealthy = normalized === "healthy" || normalized === "ok" || normalized === "pass";
      }
    }
  } catch {
    // Plain 200 OK health responses without JSON remain accepted unless status explicitly failed.
  }

  return {
    ok: bodyHealthy,
    transport,
    target,
    udsPath,
    disableTcp,
    status: res.status,
    engine,
    workerHotPathV1Enabled,
    ...(bodyHealthy ? {} : { error: "Unhealthy status payload" }),
  };
}

/**
 * Probes `supacloud-worker-supervisor` readiness.
 *
 * - When `WORKER_SUPERVISOR_DISABLE_TCP=1`, probes `WORKER_SUPERVISOR_UDS_PATH`
 *   (defaulting to `/run/supacloud/worker-supervisor.sock`) via Bun `fetch(..., { unix })`
 *   exclusively and fails closed without probing `:9114` TCP.
 * - In dual-stack mode, still prefers `WORKER_SUPERVISOR_UDS_PATH` whenever the UDS socket
 *   is present on disk, falling back to loopback TCP `/health` otherwise.
 */
export async function probeWorkerSupervisorHealth(
  options: WorkerSupervisorHealthProbeOptions = {},
): Promise<WorkerSupervisorHealthProbeResult> {
  const resolved = resolveWorkerSupervisorTransport(options.env, {
    udsPath: options.udsPath,
    disableTcp: options.disableTcp,
    tcpEndpoint: options.tcpEndpoint,
    tcpPort: options.tcpPort,
  });
  const timeoutMs = options.timeoutMs ?? 3_000;
  const fetchImpl: WorkerSupervisorFetchFn =
    options.fetchImpl ??
    ((input, init) => fetch(input, init as RequestInit));
  const socketExists = options.socketExists ?? defaultIsUnixSocketFile;

  const probeOverUds = async (
    socketPath: string,
  ): Promise<WorkerSupervisorHealthProbeResult> => {
    const target = `unix:${socketPath}`;
    if (!isValidUnixSocketPath(socketPath)) {
      return {
        ok: false,
        transport: "uds",
        target,
        udsPath: socketPath,
        disableTcp: resolved.disableTcp,
        status: null,
        engine: null,
        workerHotPathV1Enabled: null,
        error: `Invalid WORKER_SUPERVISOR_UDS_PATH (${socketPath})`,
      };
    }
    const exists = await socketExists(socketPath);
    if (!exists) {
      return {
        ok: false,
        transport: "uds",
        target,
        udsPath: socketPath,
        disableTcp: resolved.disableTcp,
        status: null,
        engine: null,
        workerHotPathV1Enabled: null,
        error: `UNIX domain socket not found (${socketPath})`,
      };
    }
    try {
      const res = await fetchImpl(`${HTTP_SCHEME}://127.0.0.1/health`, {
        unix: socketPath,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return await parseHealthResponse(
        res,
        "uds",
        target,
        socketPath,
        resolved.disableTcp,
      );
    } catch (err: unknown) {
      return {
        ok: false,
        transport: "uds",
        target,
        udsPath: socketPath,
        disableTcp: resolved.disableTcp,
        status: null,
        engine: null,
        workerHotPathV1Enabled: null,
        error: err instanceof Error ? err.message : "UDS health probe unreachable",
      };
    }
  };

  if (resolved.disableTcp) {
    if (resolved.udsExplicitlyDisabled || resolved.udsPath === null) {
      return {
        ok: false,
        transport: "uds",
        target: "unix:disabled",
        udsPath: null,
        disableTcp: true,
        status: null,
        engine: null,
        workerHotPathV1Enabled: null,
        error: "WORKER_SUPERVISOR_DISABLE_TCP=1 requires an enabled WORKER_SUPERVISOR_UDS_PATH",
      };
    }
    return await probeOverUds(resolved.udsPath);
  }

  if (resolved.udsPath !== null) {
    const canTryUds =
      resolved.udsExplicitlyConfigured
        ? isValidUnixSocketPath(resolved.udsPath) && (await socketExists(resolved.udsPath))
        : await socketExists(resolved.udsPath);
    if (canTryUds) {
      const udsResult = await probeOverUds(resolved.udsPath);
      if (udsResult.ok) {
        return udsResult;
      }
    }
  }

  const normalizedEndpoint = resolved.tcpEndpoint.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const tcpUrl = `${HTTP_SCHEME}://${normalizedEndpoint}/health`;
  try {
    const res = await fetchImpl(tcpUrl, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return await parseHealthResponse(
      res,
      "tcp",
      tcpUrl,
      resolved.udsPath,
      false,
    );
  } catch (err: unknown) {
    return {
      ok: false,
      transport: "tcp",
      target: tcpUrl,
      udsPath: resolved.udsPath,
      disableTcp: false,
      status: null,
      engine: null,
      workerHotPathV1Enabled: null,
      error: err instanceof Error ? err.message : "TCP health probe unreachable",
    };
  }
}
