#!/usr/bin/env bun
/**
 * Vendor-isolated TrueNAS 25.10 / 27+ WebSocket JSON-RPC 2.0 ZFS pre-cutover snapshot hook.
 *
 * Designed to be installed at `/etc/supacloud/hooks/pre-cutover` (mode `0755`, owned by `root:root`)
 * with credentials stored in `/etc/supacloud/truenas-snapshot.env` (mode `0600`, owned by `root:root`).
 *
 * Contract:
 *   stdin  -> `supacloud.pre-cutover-hook-request.v1`
 *   stdout -> `supacloud.pre-cutover-hook-result.v1`
 */

import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REQUEST_SCHEMA = "supacloud.pre-cutover-hook-request.v1";
export const RESULT_SCHEMA = "supacloud.pre-cutover-hook-result.v1";
export const DEFAULT_CONFIG_PATH = "/etc/supacloud/truenas-snapshot.env";

const DATASET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,190}$/;
const PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const PROJECT_REF_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SNAPSHOT_TIMESTAMP_REGEX = /-(\d{8}T\d{6}Z)-[0-9a-f]{4}$/;

function parseBooleanFlag(raw, defaultValue = false) {
  if (raw === undefined || raw === "") return defaultValue;
  const normalized = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`Invalid boolean configuration value: ${raw}`);
}

export function parseEnvFileContent(content) {
  /** @type {Record<string, string>} */
  const entries = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trim()
      : trimmed;
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error("Malformed line in TrueNAS snapshot config file");
    }
    const key = withoutExport.slice(0, eqIdx).trim();
    let value = withoutExport.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    entries[key] = value;
  }
  return entries;
}

export function normalizeTrueNasWsUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw new Error("TRUENAS_WS_URL is required");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("TRUENAS_WS_URL is not a valid URL");
  }
  if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    throw new Error("TRUENAS_WS_URL must use wss: (or ws: on loopback for testing)");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "localhost";
  if (parsed.protocol === "ws:" && !isLoopback) {
    throw new Error(
      "Refusing unencrypted ws: connection to non-loopback TrueNAS host (TrueNAS revokes cleartext API keys)",
    );
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    parsed.pathname = "/api/current";
  }
  return parsed.toString();
}

export function loadTrueNasSnapshotConfig(configPath = DEFAULT_CONFIG_PATH) {
  let st;
  try {
    st = lstatSync(configPath);
  } catch {
    throw new Error(`Unable to stat TrueNAS snapshot config at ${configPath}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`TrueNAS snapshot config at ${configPath} must be a regular non-symlink file`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(
      `TrueNAS snapshot config at ${configPath} has insecure permissions (expected 0600 or 0400)`,
    );
  }

  const rawMap = parseEnvFileContent(readFileSync(configPath, "utf8"));
  const wsUrl = normalizeTrueNasWsUrl(rawMap.TRUENAS_WS_URL ?? "");
  const apiKey = (rawMap.TRUENAS_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error("TRUENAS_API_KEY must be non-empty");
  }
  const apiUsername = (rawMap.TRUENAS_API_USERNAME ?? "").trim() || undefined;

  const datasets = (rawMap.TRUENAS_ZFS_DATASETS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (datasets.length === 0 || datasets.length > 32) {
    throw new Error("TRUENAS_ZFS_DATASETS must specify between 1 and 32 ZFS datasets/zvols");
  }
  const seenDatasets = new Set();
  for (const ds of datasets) {
    if (!DATASET_PATTERN.test(ds) || ds.includes("..") || ds.includes("//") || ds.endsWith("/")) {
      throw new Error(`Invalid ZFS dataset identifier: ${ds}`);
    }
    seenDatasets.add(ds);
  }

  const snapshotPrefix = (rawMap.TRUENAS_SNAPSHOT_PREFIX ?? "supacloud-pre").trim();
  if (!PREFIX_PATTERN.test(snapshotPrefix)) {
    throw new Error(`Invalid TRUENAS_SNAPSHOT_PREFIX: ${snapshotPrefix}`);
  }

  const recursive = parseBooleanFlag(rawMap.TRUENAS_SNAPSHOT_RECURSIVE, false);
  const strictRetention = parseBooleanFlag(rawMap.TRUENAS_STRICT_RETENTION, false);
  const rejectUnauthorized = parseBooleanFlag(rawMap.TRUENAS_TLS_REJECT_UNAUTHORIZED, true);
  const tlsCaFile = (rawMap.TRUENAS_TLS_CA_FILE ?? "").trim() || undefined;

  const keepCountRaw = (rawMap.TRUENAS_SNAPSHOT_KEEP_COUNT ?? "32").trim();
  const keepCount = Number.parseInt(keepCountRaw, 10);
  if (!Number.isFinite(keepCount) || keepCount < 0 || keepCount > 10_000) {
    throw new Error(`Invalid TRUENAS_SNAPSHOT_KEEP_COUNT: ${keepCountRaw}`);
  }

  const timeoutRaw = (rawMap.TRUENAS_RPC_TIMEOUT_MS ?? "20000").trim();
  const timeoutParsed = Number.parseInt(timeoutRaw, 10);
  if (!Number.isFinite(timeoutParsed)) {
    throw new Error(`Invalid TRUENAS_RPC_TIMEOUT_MS: ${timeoutRaw}`);
  }
  const rpcTimeoutMs = Math.min(Math.max(timeoutParsed, 500), 110_000);

  return {
    wsUrl,
    apiKey,
    apiUsername,
    datasets: Array.from(seenDatasets),
    snapshotPrefix,
    recursive,
    keepCount,
    strictRetention,
    rejectUnauthorized,
    tlsCaFile,
    rpcTimeoutMs,
  };
}

export function validateHookRequestEnvelope(envelope) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new Error("Hook request envelope must be a JSON object");
  }
  if (envelope.schema !== REQUEST_SCHEMA) {
    throw new Error(`Unsupported hook request schema: ${String(envelope.schema)}`);
  }
  if (typeof envelope.nonce !== "string" || envelope.nonce.length < 8) {
    throw new Error("Hook request nonce is missing or invalid");
  }
  if (
    typeof envelope.input_sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(envelope.input_sha256)
  ) {
    throw new Error("Hook request input_sha256 must be a 64-char lowercase hex digest");
  }
  const input = envelope.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Hook request input must be an object");
  }
  if (input.phase !== "pre_activation" && input.phase !== "pre_migration") {
    throw new Error(`Unsupported pre-cutover phase: ${String(input.phase)}`);
  }
  if (typeof input.project_ref !== "string" || !PROJECT_REF_PATTERN.test(input.project_ref)) {
    throw new Error("Invalid input.project_ref");
  }
  return envelope;
}

function formatCompactUtcTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

export function buildSnapshotShortName(prefix, envelope, now = new Date()) {
  const input = envelope.input;
  const phaseTag = input.phase === "pre_migration" ? "mig" : "act";
  const rawToken =
    (typeof input.migration_version === "string" && input.migration_version.trim()) ||
    (typeof input.release_id === "string" && input.release_id.trim()) ||
    envelope.input_sha256;
  const cleanToken = rawToken.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 14) || "cutover";
  const nonceSuffix = envelope.nonce.replace(/[^0-9a-fA-F]/g, "").toLowerCase().slice(0, 4) || "0000";
  const ts = formatCompactUtcTimestamp(now);
  return `${prefix}-${phaseTag}-${input.project_ref}-${cleanToken}-${ts}-${nonceSuffix}`;
}

class TrueNasJsonRpcSession {
  /**
   * @param {WebSocket} ws
   * @param {number} rpcTimeoutMs
   */
  constructor(ws, rpcTimeoutMs) {
    this.ws = ws;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.nextId = 1;
    /** @type {Map<number, { resolve: (v: unknown) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
    this.pending = new Map();

    this.ws.addEventListener("message", (event) => {
      let msg;
      try {
        const text =
          typeof event.data === "string"
            ? event.data
            : Buffer.from(event.data).toString("utf8");
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || typeof msg.id !== "number") return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const code = msg.error.code ?? "RPC_ERR";
        const errMsg =
          typeof msg.error.message === "string" ? msg.error.message : "TrueNAS JSON-RPC error";
        const err = new Error(`TrueNAS RPC error (${code}): ${errMsg}`);
        // Attach numeric JSON-RPC code for method-not-found detection
        Object.assign(err, { rpcCode: msg.error.code });
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    });

    const failAll = (reason) => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      this.pending.clear();
    };
    this.ws.addEventListener("close", () => failAll("TrueNAS WebSocket closed unexpectedly"));
    this.ws.addEventListener("error", () => failAll("TrueNAS WebSocket transport error"));
  }

  /**
   * @param {{ wsUrl: string, rpcTimeoutMs: number, rejectUnauthorized: boolean, tlsCaFile?: string }} opts
   */
  static async connect(opts) {
    /** @type {Record<string, unknown>} */
    const wsOptions = {};
    if (!opts.rejectUnauthorized || opts.tlsCaFile) {
      /** @type {Record<string, unknown>} */
      const tls = { rejectUnauthorized: opts.rejectUnauthorized };
      if (opts.tlsCaFile) {
        tls.ca = readFileSync(opts.tlsCaFile, "utf8");
      }
      wsOptions.tls = tls;
    }

    const ws =
      Object.keys(wsOptions).length > 0
        ? new WebSocket(opts.wsUrl, wsOptions)
        : new WebSocket(opts.wsUrl);

    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        rejectOpen(new Error(`Timed out connecting to TrueNAS WebSocket (${opts.rpcTimeoutMs} ms)`));
      }, opts.rpcTimeoutMs);

      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolveOpen(undefined);
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          rejectOpen(new Error("Failed opening TrueNAS WebSocket connection"));
        },
        { once: true },
      );
    });

    return new TrueNasJsonRpcSession(ws, opts.rpcTimeoutMs);
  }

  /**
   * @param {string} method
   * @param {unknown[]} params
   */
  call(method, params) {
    if (this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`WebSocket is not open for ${method}`));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    });
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`TrueNAS RPC ${method} timed out after ${this.rpcTimeoutMs} ms`));
      }, this.rpcTimeoutMs);
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      this.ws.send(payload);
    });
  }

  close() {
    try {
      this.ws.close(1000, "done");
    } catch {
      // ignore close errors
    }
  }
}

async function authenticateSession(session, config) {
  if (config.apiUsername) {
    try {
      const loginEx = await session.call("auth.login_ex", [
        {
          mechanism: "API_KEY_PLAIN",
          username: config.apiUsername,
          api_key: config.apiKey,
        },
      ]);
      if (
        loginEx === true ||
        (loginEx && typeof loginEx === "object" && loginEx.response_type === "SUCCESS")
      ) {
        return;
      }
      throw new Error("TrueNAS auth.login_ex rejected credentials");
    } catch (err) {
      const rpcCode = err && typeof err === "object" && "rpcCode" in err ? err.rpcCode : undefined;
      if (rpcCode !== -32601) {
        throw err;
      }
      // Fallback to auth.login_with_api_key if appliance does not expose auth.login_ex
    }
  }

  const ok = await session.call("auth.login_with_api_key", [config.apiKey]);
  if (ok !== true) {
    throw new Error("TrueNAS auth.login_with_api_key rejected credentials");
  }
}

function extractSnapshotId(row, dataset) {
  if (row && typeof row === "object") {
    if (typeof row.id === "string" && row.id.includes("@")) return row.id;
    if (typeof row.name === "string" && row.name.includes("@")) return row.name;
    if (typeof row.snapshot_name === "string" && row.snapshot_name.length > 0) {
      return `${dataset}@${row.snapshot_name}`;
    }
  }
  return undefined;
}

function snapshotSortKey(snapshotId) {
  const atIdx = snapshotId.indexOf("@");
  const shortName = atIdx >= 0 ? snapshotId.slice(atIdx + 1) : snapshotId;
  const tsMatch = SNAPSHOT_TIMESTAMP_REGEX.exec(shortName);
  return tsMatch ? `${tsMatch[1]}:${shortName}` : shortName;
}

async function pruneDatasetSnapshots(session, dataset, prefix, keepCount, protectedSnapId) {
  if (keepCount <= 0) return [];
  const rows = await session.call("pool.snapshot.query", [
    [["dataset", "=", dataset]],
    { select: ["id", "name", "snapshot_name"] },
  ]);
  if (!Array.isArray(rows)) return [];

  const managedPrefix = `${dataset}@${prefix}-`;
  const matching = [];
  for (const row of rows) {
    const snapId = extractSnapshotId(row, dataset);
    if (snapId && snapId.startsWith(managedPrefix)) {
      matching.push(snapId);
    }
  }
  matching.sort((a, b) => snapshotSortKey(a).localeCompare(snapshotSortKey(b)));
  if (matching.length <= keepCount) return [];

  const deleteCount = matching.length - keepCount;
  const deleted = [];
  for (const candidate of matching) {
    if (deleted.length >= deleteCount) break;
    if (candidate === protectedSnapId) continue;
    await session.call("pool.snapshot.delete", [
      candidate,
      { defer: false, recursive: false },
    ]);
    deleted.push(candidate);
  }
  return deleted;
}

export async function executeTrueNasPreCutoverHook(envelope, config, now = new Date()) {
  validateHookRequestEnvelope(envelope);
  const snapShortName = buildSnapshotShortName(config.snapshotPrefix, envelope, now);
  const session = await TrueNasJsonRpcSession.connect({
    wsUrl: config.wsUrl,
    rpcTimeoutMs: config.rpcTimeoutMs,
    rejectUnauthorized: config.rejectUnauthorized,
    tlsCaFile: config.tlsCaFile,
  });

  /** @type {string[]} */
  const createdSnapshots = [];
  try {
    await authenticateSession(session, config);

    for (const dataset of config.datasets) {
      try {
        const created = await session.call("pool.snapshot.create", [
          {
            dataset,
            name: snapShortName,
            recursive: config.recursive,
          },
        ]);
        const snapId = extractSnapshotId(created, dataset) ?? `${dataset}@${snapShortName}`;
        createdSnapshots.push(snapId);
      } catch (createErr) {
        // Best-effort rollback of partial multi-zvol snapshots from this invocation
        for (const partialId of createdSnapshots) {
          try {
            await session.call("pool.snapshot.delete", [
              partialId,
              { defer: false, recursive: false },
            ]);
          } catch {
            // ignore rollback error
          }
        }
        throw createErr;
      }
    }

    if (config.keepCount > 0) {
      for (let i = 0; i < config.datasets.length; i++) {
        const dataset = config.datasets[i];
        const protectedSnapId = createdSnapshots[i];
        try {
          await pruneDatasetSnapshots(
            session,
            dataset,
            config.snapshotPrefix,
            config.keepCount,
            protectedSnapId,
          );
        } catch (pruneErr) {
          if (config.strictRetention) {
            throw pruneErr;
          }
          const msg = pruneErr instanceof Error ? pruneErr.message : "unknown retention error";
          process.stderr.write(
            `[truenas-zfs-pre-cutover] warning: retention prune skipped on ${dataset}: ${msg}\n`,
          );
        }
      }
    }

    return {
      schema: RESULT_SCHEMA,
      ok: true,
      nonce: envelope.nonce,
      input_sha256: envelope.input_sha256,
      snapshot_id: createdSnapshots[0],
      snapshots: createdSnapshots,
    };
  } finally {
    session.close();
  }
}

function resolveCliConfigPath(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config" && typeof argv[i + 1] === "string") {
      return argv[i + 1];
    }
    if (typeof arg === "string" && arg.startsWith("--config=")) {
      return arg.slice("--config=".length);
    }
  }
  return process.env.TRUENAS_SNAPSHOT_CONFIG || DEFAULT_CONFIG_PATH;
}

function sanitizeFatalMessage(err, apiKey) {
  let msg = err instanceof Error ? err.message : String(err);
  if (apiKey && msg.includes(apiKey)) {
    msg = msg.split(apiKey).join("[REDACTED]");
  }
  return msg;
}

async function main() {
  let config;
  try {
    const configPath = resolveCliConfigPath(process.argv.slice(2));
    config = loadTrueNasSnapshotConfig(configPath);
    const stdinText = await new Response(Bun.stdin.stream()).text();
    const envelope = JSON.parse(stdinText);
    const result = await executeTrueNasPreCutoverHook(envelope, config);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (err) {
    const safeMsg = sanitizeFatalMessage(err, config?.apiKey);
    process.stderr.write(`[truenas-zfs-pre-cutover] ${safeMsg}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
