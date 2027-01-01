import { comparePgLsn } from "@supacloud/query";
import { createSupaCloudOAuthFetch, type SupaCloudOAuthFetchOptions } from "../auth-fetch.js";
import type { FetchTransport } from "../bounded-rpc-fetch.js";
import {
  createAbortError,
  decodeUtf8Bytes,
  encodeUtf8String,
  throwIfAborted,
} from "../runtime-compat.js";
import {
  resolveMiniProgramHost,
  type MiniProgramHostLike,
  type MiniProgramRequestSuccess,
} from "./types.js";

const VALID_LSN_RE = /^[0-9a-fA-F]{1,8}\/[0-9a-fA-F]{1,8}$/;
const LSN_RESPONSE_HEADERS = [
  "x-supacloud-lsn",
  "x-supacloud-wal-lsn",
  "x-pg-lsn",
  "x-supacloud-min-lsn",
] as const;

export interface CausalLsnTracker {
  currentLsn(): string | null;
  observe(candidate: string | null | undefined): string | null;
  observeHeaders(getHeader: (name: string) => string | null): string | null;
  reset(): void;
}

/**
 * Monotonic PostgreSQL WAL LSN tracker enforcing read-your-writes causal
 * consistency across SupaCloud's multi-node primary/replica `data-gateway`.
 */
export function createCausalLsnTracker(initialLsn?: string | null): CausalLsnTracker {
  let latest: string | null =
    initialLsn && VALID_LSN_RE.test(initialLsn.trim()) ? initialLsn.trim() : null;

  const observe = (candidate: string | null | undefined): string | null => {
    if (!candidate) return latest;
    const trimmed = candidate.trim();
    if (!VALID_LSN_RE.test(trimmed)) return latest;
    if (latest === null || comparePgLsn(trimmed, latest) > 0) {
      latest = trimmed;
    }
    return latest;
  };

  return {
    currentLsn: () => latest,
    observe,
    observeHeaders(getHeader) {
      for (const name of LSN_RESPONSE_HEADERS) {
        const val = getHeader(name);
        if (val) observe(val);
      }
      return latest;
    },
    reset() {
      latest = null;
    },
  };
}

export class MiniProgramHeaders {
  private readonly map = new Map<string, string>();
  private readonly casing = new Map<string, string>();

  constructor(init?: HeadersInit | MiniProgramHeaders | Record<string, string>) {
    if (!init) return;
    if (
      init instanceof MiniProgramHeaders ||
      (typeof Headers === "function" && init instanceof Headers)
    ) {
      init.forEach((value, key) => this.set(key, value));
      return;
    }
    if (Array.isArray(init)) {
      for (const [k, v] of init) {
        this.set(k, v);
      }
      return;
    }
    if (typeof (init as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function") {
      for (const entry of init as Iterable<[string, string]>) {
        if (Array.isArray(entry) && entry.length >= 2) {
          this.set(String(entry[0]), String(entry[1]));
        }
      }
      return;
    }
    for (const [k, v] of Object.entries(init)) {
      if (v !== undefined && v !== null) {
        this.set(k, String(v));
      }
    }
  }

  get(name: string): string | null {
    return this.map.get(name.toLowerCase()) ?? null;
  }

  has(name: string): boolean {
    return this.map.has(name.toLowerCase());
  }

  set(name: string, value: string): void {
    const lower = name.toLowerCase();
    this.map.set(lower, String(value));
    if (!this.casing.has(lower)) {
      this.casing.set(lower, lower);
    }
  }

  append(name: string, value: string): void {
    const lower = name.toLowerCase();
    const existing = this.map.get(lower);
    this.set(name, existing ? `${existing}, ${value}` : value);
  }

  delete(name: string): void {
    const lower = name.toLowerCase();
    this.map.delete(lower);
    this.casing.delete(lower);
  }

  forEach(callback: (value: string, key: string, parent: Headers) => void): void {
    for (const [k, v] of this.map.entries()) {
      callback(v, k, this as unknown as Headers);
    }
  }

  entries(): IterableIterator<[string, string]> {
    return this.map.entries();
  }

  keys(): IterableIterator<string> {
    return this.map.keys();
  }

  values(): IterableIterator<string> {
    return this.map.values();
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.map.entries();
  }

  toRecord(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.map.entries()) {
      out[k] = v;
    }
    return out;
  }
}

function toPayloadBytes(data: MiniProgramRequestSuccess["data"]): Uint8Array {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data === "string") {
    return encodeUtf8String(data);
  }
  if (data === undefined || data === null) {
    return new Uint8Array(0);
  }
  return encodeUtf8String(JSON.stringify(data));
}

export function createMiniProgramResponse(input: {
  url: string;
  status: number;
  headers: Record<string, string>;
  bytes: Uint8Array;
  stream?: ReadableStream<Uint8Array> | null;
}): Response {
  const status = input.status || 200;
  const nullBodyStatus = status === 204 || status === 205 || status === 304;
  if (typeof Response === "function" && typeof Headers === "function") {
    const nativeHeaders = new Headers();
    for (const [k, v] of Object.entries(input.headers)) {
      if (v !== undefined && v !== null) {
        try {
          nativeHeaders.set(k, String(v));
        } catch {
          // Ignore malformed upstream header names
        }
      }
    }
    if (input.stream) {
      return new Response(input.stream, { status, headers: nativeHeaders });
    }
    const copy = new Uint8Array(input.bytes.byteLength);
    copy.set(input.bytes);
    return new Response(nullBodyStatus ? null : copy, {
      status,
      headers: nativeHeaders,
    });
  }

  const mpHeaders = new MiniProgramHeaders(input.headers);
  let consumed = false;
  const buildResponse = (bytesSnapshot: Uint8Array): Response => {
    const markUsed = () => {
      consumed = true;
    };
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: "",
      url: input.url,
      redirected: false,
      type: "basic",
      headers: mpHeaders as unknown as Headers,
      body: input.stream ?? null,
      get bodyUsed() {
        return consumed;
      },
      async arrayBuffer(): Promise<ArrayBuffer> {
        markUsed();
        const copy = new Uint8Array(bytesSnapshot.byteLength);
        copy.set(bytesSnapshot);
        return copy.buffer;
      },
      async text(): Promise<string> {
        markUsed();
        return decodeUtf8Bytes(bytesSnapshot);
      },
      async json(): Promise<unknown> {
        markUsed();
        const text = decodeUtf8Bytes(bytesSnapshot);
        return text ? (JSON.parse(text) as unknown) : null;
      },
      clone(): Response {
        const clonedBytes = new Uint8Array(bytesSnapshot.byteLength);
        clonedBytes.set(bytesSnapshot);
        return createMiniProgramResponse({
          url: input.url,
          status,
          headers: mpHeaders.toRecord(),
          bytes: clonedBytes,
        });
      },
    } as unknown as Response;
  };

  return buildResponse(nullBodyStatus ? new Uint8Array(0) : input.bytes);
}

export interface MiniProgramFetchOptions {
  /** Mini-Program host (`wx` / `uni` / `Taro`). Auto-detected from `globalThis` when omitted. */
  host?: MiniProgramHostLike;
  /** SupaCloud `projectRef` injected as canonical `x-supacloud-project-ref`. */
  projectRef?: string;
  /** Project publishable key (`sb_publishable_*`) or legacy anon key injected when missing. */
  apikey?: string;
  /** Optional preferred read region (`x-supacloud-prefer-region`). */
  preferRegion?: string;
  /** Request timeout in milliseconds passed to `wx.request`. Defaults to `30000`. */
  timeoutMs?: number;
  /** Enable `wx.request({ enableHttp2: true })` when supported. Defaults to `false`. */
  enableHttp2?: boolean;
  /** Enable `wx.request({ enableChunked: true })` streaming when `ReadableStream` exists. Defaults to `false`. */
  enableChunked?: boolean;
  /**
   * Automatically track WAL LSN headers on write responses and attach `x-supacloud-min-lsn`
   * on subsequent requests for read-your-writes causal consistency. Defaults to `true`.
   */
  trackCausalLsn?: boolean;
  /** Shared causal LSN tracker instance (created automatically when omitted). */
  lsnTracker?: CausalLsnTracker;
  /** Extra static or dynamic headers merged onto every outgoing request. */
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  /**
   * Built-in Zero-Fork FerrisKey OIDC `refresh_token` rewriter (`createSupaCloudOAuthFetch`).
   * Automatically rewrites `supabase-js` JSON `/auth/v1/token?grant_type=refresh_token`
   * calls to `/realms/{realm}/protocol/openid-connect/token` (`application/x-www-form-urlencoded`).
   */
  oauthRefresh?: Omit<SupaCloudOAuthFetchOptions, "fetch">;
}

export type MiniProgramFetchTransport = FetchTransport & {
  readonly lsnTracker: CausalLsnTracker;
  preconnect?: (url: string | URL) => void;
};

function isNativeRequest(input: unknown): input is Request {
  return typeof Request === "function" && input instanceof Request;
}

async function normalizeOutgoingBody(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<string | ArrayBuffer | undefined> {
  const rawBody = init?.body;
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof rawBody === "string") return rawBody;
    if (rawBody instanceof URLSearchParams) return rawBody.toString();
    if (rawBody instanceof ArrayBuffer) return rawBody;
    if (ArrayBuffer.isView(rawBody)) {
      const copy = new Uint8Array(rawBody.byteLength);
      copy.set(new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength));
      return copy.buffer;
    }
    if (typeof Blob === "function" && rawBody instanceof Blob) {
      return await rawBody.arrayBuffer();
    }
    return String(rawBody);
  }
  if (isNativeRequest(input) && input.body !== null) {
    return await input.clone().arrayBuffer();
  }
  return undefined;
}

/**
 * Creates a Fetch-compliant HTTP transport over `wx.request` / `uni.request` / `Taro.request`
 * with built-in `x-supacloud-project-ref`, causal `x-supacloud-min-lsn` fencing,
 * `AbortSignal` -> `RequestTask.abort()`, and Zero-Fork FerrisKey OIDC token refresh rewriting.
 */
export function createMiniProgramFetch(
  options: MiniProgramFetchOptions = {},
): MiniProgramFetchTransport {
  const host = resolveMiniProgramHost(options.host);
  const lsnTracker = options.lsnTracker ?? createCausalLsnTracker();
  const trackLsn = options.trackCausalLsn !== false;
  const timeoutMs = options.timeoutMs ?? 30_000;

  const coreTransport: FetchTransport = async (input, init) => {
    const url = isNativeRequest(input) ? input.url : input.toString();
    const method = (init?.method || (isNativeRequest(input) ? input.method : "GET")).toUpperCase();
    const signal = init?.signal ?? (isNativeRequest(input) ? input.signal : undefined);
    throwIfAborted(signal);

    const headerBag = new MiniProgramHeaders(
      isNativeRequest(input) ? input.headers : undefined,
    );
    if (init?.headers) {
      const override = new MiniProgramHeaders(init.headers);
      override.forEach((v, k) => headerBag.set(k, v));
    }

    if (options.headers) {
      const extra = typeof options.headers === "function" ? await options.headers() : options.headers;
      for (const [k, v] of Object.entries(extra)) {
        if (!headerBag.has(k)) headerBag.set(k, v);
      }
    }

    // Strip retired legacy project headers (aligned with data-gateway sdk_proxy.rs)
    headerBag.delete("x-project-ref");
    headerBag.delete("x-supabase-project");

    if (options.projectRef?.trim() && !headerBag.has("x-supacloud-project-ref")) {
      headerBag.set("x-supacloud-project-ref", options.projectRef.trim());
    }
    if (options.apikey?.trim() && !headerBag.has("apikey")) {
      headerBag.set("apikey", options.apikey.trim());
    }
    if (options.preferRegion?.trim() && !headerBag.has("x-supacloud-prefer-region")) {
      headerBag.set("x-supacloud-prefer-region", options.preferRegion.trim());
    }
    if (trackLsn && !headerBag.has("x-supacloud-min-lsn")) {
      const minLsn = lsnTracker.currentLsn();
      if (minLsn) {
        headerBag.set("x-supacloud-min-lsn", minLsn);
      }
    }

    const bodyData = method === "GET" || method === "HEAD"
      ? undefined
      : await normalizeOutgoingBody(input, init);
    if (
      init?.body instanceof URLSearchParams &&
      !headerBag.has("content-type")
    ) {
      headerBag.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    }
    throwIfAborted(signal);

    return await new Promise<Response>((resolve, reject) => {
      let settled = false;
      let task: ReturnType<MiniProgramHostLike["request"]> = undefined;
      const chunkedActive = Boolean(options.enableChunked && typeof ReadableStream === "function");
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      const collectedChunks: Uint8Array[] = [];

      const stream = chunkedActive
        ? new ReadableStream<Uint8Array>({
            start(ctrl) {
              streamController = ctrl;
            },
          })
        : null;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        try {
          task?.abort();
        } catch {
          // ignore abort race
        }
        const reason = signal?.reason ?? createAbortError();
        try {
          streamController?.error(reason);
        } catch {
          // ignore stream error race
        }
        reject(reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };

      const headerRecord = headerBag.toRecord();
      task = host.request({
        url,
        method,
        ...(bodyData !== undefined ? { data: bodyData } : {}),
        header: headerRecord,
        headers: headerRecord,
        timeout: timeoutMs,
        dataType: "text",
        responseType: "arraybuffer",
        ...(options.enableHttp2 ? { enableHttp2: true } : {}),
        ...(chunkedActive ? { enableChunked: true } : {}),
        success: (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          const rawHeaders = res.header ?? res.headers ?? {};
          const normalizedHeaders = new MiniProgramHeaders(rawHeaders);
          if (trackLsn) {
            lsnTracker.observeHeaders((name) => normalizedHeaders.get(name));
          }
          if (streamController) {
            if (collectedChunks.length === 0 && res.data !== undefined) {
              const fallbackBytes = toPayloadBytes(res.data);
              if (fallbackBytes.byteLength > 0) {
                streamController.enqueue(fallbackBytes);
              }
            }
            streamController.close();
            resolve(
              createMiniProgramResponse({
                url,
                status: res.statusCode,
                headers: normalizedHeaders.toRecord(),
                bytes: new Uint8Array(0),
                stream,
              }),
            );
            return;
          }
          resolve(
            createMiniProgramResponse({
              url,
              status: res.statusCode,
              headers: normalizedHeaders.toRecord(),
              bytes: toPayloadBytes(res.data),
            }),
          );
        },
        fail: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          const errMsg = err?.errMsg ?? "Mini-Program network request failed";
          const failure = signal?.aborted
            ? (signal.reason ?? createAbortError())
            : errMsg.toLowerCase().includes("abort")
              ? createAbortError(errMsg)
              : new TypeError(`Mini-Program request failed: ${errMsg}`);
          try {
            streamController?.error(failure);
          } catch {
            // ignore
          }
          reject(failure);
        },
      });

      if (chunkedActive && task && typeof task.onChunkReceived === "function") {
        task.onChunkReceived((evt) => {
          if (settled || !evt?.data) return;
          const chunk = new Uint8Array(evt.data);
          collectedChunks.push(chunk);
          streamController?.enqueue(chunk);
        });
      }

      if (signal?.aborted) {
        onAbort();
      }
    });
  };

  const transport = options.oauthRefresh?.clientId
    ? createSupaCloudOAuthFetch({
        ...options.oauthRefresh,
        fetch: coreTransport,
      })
    : coreTransport;

  return Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => transport(input, init),
    {
      lsnTracker,
      preconnect: () => {},
    },
  );
}
