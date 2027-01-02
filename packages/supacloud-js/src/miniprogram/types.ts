import { createAbortError } from "../runtime-compat.js";

export type MiniProgramPlatformKind =
  | "wechat"
  | "uni"
  | "taro"
  | "qq"
  | "douyin"
  | "alipay"
  | "baidu"
  | "jd"
  | "custom";

export interface MiniProgramGeneralCallbackResult {
  errMsg?: string;
}

export interface MiniProgramRequestSuccess {
  data: string | ArrayBuffer | Record<string, unknown>;
  statusCode: number;
  header?: Record<string, string>;
  headers?: Record<string, string>;
  cookies?: string[];
  errMsg?: string;
}

export interface MiniProgramRequestFail {
  errMsg?: string;
  errno?: number;
}

export interface MiniProgramRequestTask {
  abort(): void;
  onChunkReceived?(listener: (res: { data: ArrayBuffer }) => void): void;
  offChunkReceived?(listener: (res: { data: ArrayBuffer }) => void): void;
  onHeadersReceived?(listener: (res: { header: Record<string, string>; statusCode?: number }) => void): void;
}

export interface MiniProgramRequestOptions {
  url: string;
  method?: "OPTIONS" | "GET" | "HEAD" | "POST" | "PUT" | "DELETE" | "TRACE" | "CONNECT" | "PATCH" | string;
  data?: string | ArrayBuffer | Record<string, unknown>;
  header?: Record<string, string>;
  headers?: Record<string, string>;
  timeout?: number;
  dataType?: "json" | "其他" | "text" | string;
  responseType?: "text" | "arraybuffer";
  enableChunked?: boolean;
  enableHttp2?: boolean;
  success?: (res: MiniProgramRequestSuccess) => void;
  fail?: (err: MiniProgramRequestFail) => void;
  complete?: () => void;
}

export interface MiniProgramUploadProgressEvent {
  progress: number;
  totalBytesSent: number;
  totalBytesExpectedToSend: number;
}

export interface MiniProgramDownloadProgressEvent {
  progress: number;
  totalBytesWritten: number;
  totalBytesExpectedToWrite: number;
}

export interface MiniProgramUploadSuccess {
  data: string;
  statusCode: number;
  header?: Record<string, string>;
  errMsg?: string;
}

export interface MiniProgramUploadTask {
  abort(): void;
  onProgressUpdate?(listener: (event: MiniProgramUploadProgressEvent) => void): void;
  offProgressUpdate?(listener: (event: MiniProgramUploadProgressEvent) => void): void;
}

export interface MiniProgramUploadOptions {
  url: string;
  filePath: string;
  name: string;
  header?: Record<string, string>;
  formData?: Record<string, string>;
  timeout?: number;
  success?: (res: MiniProgramUploadSuccess) => void;
  fail?: (err: MiniProgramRequestFail) => void;
}

export interface MiniProgramDownloadSuccess {
  tempFilePath: string;
  filePath?: string;
  statusCode: number;
  header?: Record<string, string>;
  errMsg?: string;
}

export interface MiniProgramDownloadTask {
  abort(): void;
  onProgressUpdate?(listener: (event: MiniProgramDownloadProgressEvent) => void): void;
  offProgressUpdate?(listener: (event: MiniProgramDownloadProgressEvent) => void): void;
}

export interface MiniProgramDownloadOptions {
  url: string;
  header?: Record<string, string>;
  filePath?: string;
  timeout?: number;
  success?: (res: MiniProgramDownloadSuccess) => void;
  fail?: (err: MiniProgramRequestFail) => void;
}

export interface MiniProgramSocketTask {
  send(options: {
    data: string | ArrayBuffer;
    success?: () => void;
    fail?: (err: MiniProgramRequestFail) => void;
  }): void;
  close(options?: {
    code?: number;
    reason?: string;
    success?: () => void;
    fail?: (err: MiniProgramRequestFail) => void;
  }): void;
  onOpen(listener: (res: { header?: Record<string, string> }) => void): void;
  onClose(listener: (res: { code?: number; reason?: string }) => void): void;
  onError(listener: (err: { errMsg?: string }) => void): void;
  onMessage(listener: (res: { data: string | ArrayBuffer }) => void): void;
}

export interface MiniProgramConnectSocketOptions {
  url: string;
  header?: Record<string, string>;
  protocols?: string[];
  timeout?: number;
  multiple?: boolean;
  success?: () => void;
  fail?: (err: MiniProgramRequestFail) => void;
}

export interface MiniProgramLoginSuccess {
  code: string;
  errMsg?: string;
}

export interface MiniProgramNetworkStatusResult {
  isConnected: boolean;
  networkType: string;
}

export interface MiniProgramPhoneEventDetail {
  code?: string;
  encryptedData?: string;
  iv?: string;
  errMsg?: string;
  errno?: number;
}

/**
 * Structural host interface matching WeChat (`wx`), Mpx, UniApp (`uni`), Taro (`Taro`),
 * QQ (`qq`), Douyin (`tt`), Alipay (`my`), Baidu (`swan`), and JD (`jd`) Mini-Programs.
 */
export interface MiniProgramHostLike {
  request(options: MiniProgramRequestOptions): MiniProgramRequestTask | void;
  uploadFile?(options: MiniProgramUploadOptions): MiniProgramUploadTask | void;
  downloadFile?(options: MiniProgramDownloadOptions): MiniProgramDownloadTask | void;
  connectSocket?(options: MiniProgramConnectSocketOptions): MiniProgramSocketTask;
  login?(options: {
    timeout?: number;
    success?: (res: MiniProgramLoginSuccess) => void;
    fail?: (err: MiniProgramRequestFail) => void;
  }): void;
  checkSession?(options: {
    success?: () => void;
    fail?: (err: MiniProgramRequestFail) => void;
  }): void;
  getStorageSync?(key: string): unknown;
  setStorageSync?(key: string, data: unknown): void;
  removeStorageSync?(key: string): void;
  getStorageInfoSync?(): { keys: string[]; currentSize?: number; limitSize?: number };
  getStorage?(options: {
    key: string;
    success?: (res: { data: unknown }) => void;
    fail?: (err: MiniProgramRequestFail) => void;
  }): void;
  setStorage?(options: {
    key: string;
    data: unknown;
    success?: () => void;
    fail?: (err: MiniProgramRequestFail) => void;
  }): void;
  removeStorage?(options: {
    key: string;
    success?: () => void;
    fail?: (err: MiniProgramRequestFail) => void;
  }): void;
  onNetworkStatusChange?(listener: (res: MiniProgramNetworkStatusResult) => void): void;
  offNetworkStatusChange?(listener: (res: MiniProgramNetworkStatusResult) => void): void;
  onAppShow?(listener: (res: unknown) => void): void;
  offAppShow?(listener: (res: unknown) => void): void;
  onAppHide?(listener: () => void): void;
  offAppHide?(listener: () => void): void;
  requestSubscribeMessage?(options: {
    tmplIds: string[];
    success?: (res: Record<string, string>) => void;
    fail?: (err: MiniProgramRequestFail) => void;
  }): void;
}

const HOST_CANDIDATES: ReadonlyArray<readonly [string, MiniProgramPlatformKind]> = [
  ["wx", "wechat"],
  ["uni", "uni"],
  ["Taro", "taro"],
  ["qq", "qq"],
  ["tt", "douyin"],
  ["my", "alipay"],
  ["swan", "baidu"],
  ["jd", "jd"],
];

function isHostCandidate(value: unknown): value is MiniProgramHostLike {
  return (
    Boolean(value) &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { request?: unknown }).request === "function"
  );
}

export function detectMiniProgramHost(
  explicitHost?: MiniProgramHostLike,
): { host: MiniProgramHostLike; platform: MiniProgramPlatformKind } | null {
  if (explicitHost) {
    if (!isHostCandidate(explicitHost)) {
      throw new TypeError("Invalid Mini-Program host object: missing request(options) method");
    }
    return { host: explicitHost, platform: "custom" };
  }
  const globals = globalThis as Record<string, unknown>;
  for (const [globalKey, platform] of HOST_CANDIDATES) {
    const candidate = globals[globalKey];
    if (isHostCandidate(candidate)) {
      return { host: candidate, platform };
    }
  }
  return null;
}

export function resolveMiniProgramHost(explicitHost?: MiniProgramHostLike): MiniProgramHostLike {
  const detected = detectMiniProgramHost(explicitHost);
  if (!detected) {
    throw new Error(
      "Unable to detect Mini-Program global host (wx / uni / Taro / qq / tt / my / swan / jd); pass options.host explicitly.",
    );
  }
  return detected.host;
}

export interface MiniProgramAbortControllerLike {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
}

/**
 * Returns a standards-compatible `AbortController` even on older Mini-Program
 * base libraries where `globalThis.AbortController` or `signal.throwIfAborted` is absent.
 */
export function createMiniProgramAbortController(): MiniProgramAbortControllerLike {
  if (typeof AbortController === "function") {
    const native = new AbortController();
    if (typeof native.signal.throwIfAborted === "function") {
      return native;
    }
  }
  let aborted = false;
  let abortReason: unknown = undefined;
  const listeners = new Set<() => void>();

  const signal = {
    get aborted() {
      return aborted;
    },
    get reason() {
      return abortReason;
    },
    onabort: null as ((this: AbortSignal, ev: Event) => unknown) | null,
    throwIfAborted() {
      if (aborted) {
        throw abortReason ?? createAbortError();
      }
    },
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type !== "abort") return;
      const fn = () => {
        if (typeof listener === "function") {
          listener({ type: "abort" } as Event);
        } else if (listener && typeof listener.handleEvent === "function") {
          listener.handleEvent({ type: "abort" } as Event);
        }
      };
      if (aborted) {
        fn();
        return;
      }
      listeners.add(fn);
    },
    removeEventListener() {
      // Lightweight single-shot cleanup handled on abort
    },
    dispatchEvent() {
      return true;
    },
  } as unknown as AbortSignal;

  return {
    signal,
    abort(reason?: unknown) {
      if (aborted) return;
      aborted = true;
      abortReason = reason ?? createAbortError();
      for (const fn of [...listeners]) {
        listeners.delete(fn);
        try {
          fn();
        } catch {
          // preserve remaining abort listeners
        }
      }
    },
  };
}
