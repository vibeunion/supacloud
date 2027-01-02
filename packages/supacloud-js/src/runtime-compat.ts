export type FetchTransportLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128);
  table.fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  table["-".charCodeAt(0)] = 62;
  table["_".charCodeAt(0)] = 63;
  return table;
})();

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function createAbortError(message = "Aborted"): Error {
  if (typeof DOMException === "function") {
    return new DOMException(message, "AbortError");
  }
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function throwIfAborted(signal?: AbortSignal | null): void {
  if (!signal) return;
  if (typeof signal.throwIfAborted === "function") {
    signal.throwIfAborted();
    return;
  }
  if (signal.aborted) {
    throw signal.reason ?? createAbortError();
  }
}

export function createRuntimeAbortController(): AbortController {
  if (typeof AbortController === "function") {
    return new AbortController();
  }
  let aborted = false;
  let reason: unknown = undefined;
  const listeners = new Set<EventListenerOrEventListenerObject>();

  const invoke = (listener: EventListenerOrEventListenerObject) => {
    const evt = { type: "abort" } as Event;
    if (typeof listener === "function") {
      listener(evt);
    } else if (listener && typeof listener.handleEvent === "function") {
      listener.handleEvent(evt);
    }
  };

  const signal = {
    get aborted() {
      return aborted;
    },
    get reason() {
      return reason;
    },
    onabort: null,
    throwIfAborted() {
      if (aborted) throw reason ?? createAbortError();
    },
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type !== "abort" || !listener) return;
      if (aborted) {
        invoke(listener);
        return;
      }
      listeners.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type === "abort") listeners.delete(listener);
    },
    dispatchEvent() {
      return true;
    },
  } as unknown as AbortSignal;

  return {
    signal,
    abort(abortReason?: unknown) {
      if (aborted) return;
      aborted = true;
      reason = abortReason ?? createAbortError();
      for (const listener of [...listeners]) {
        listeners.delete(listener);
        try {
          invoke(listener);
        } catch {
          // preserve remaining abort listeners
        }
      }
    },
  };
}

export function decodeJwtPayloadClaims(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const bytes = decodeBase64(b64 + pad);
    const parsed = JSON.parse(decodeUtf8PureJs(bytes, false)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function resolveFetchTransport(custom?: FetchTransportLike): FetchTransportLike {
  if (custom) return custom;
  if (typeof globalThis.fetch === "function") {
    return globalThis.fetch.bind(globalThis);
  }
  return async () => {
    throw new TypeError(
      "No global fetch implementation available in this runtime; pass options.fetch / options.transport or use createMiniProgramFetch() from '@supacloud/js/miniprogram'.",
    );
  };
}

export function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  let i = 0;
  while (i + 2 < len) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out +=
      BASE64_ALPHABET[(n >>> 18) & 63]! +
      BASE64_ALPHABET[(n >>> 12) & 63]! +
      BASE64_ALPHABET[(n >>> 6) & 63]! +
      BASE64_ALPHABET[n & 63]!;
    i += 3;
  }
  const rem = len - i;
  if (rem === 1) {
    const n = (bytes[i] ?? 0) << 16;
    out += BASE64_ALPHABET[(n >>> 18) & 63]! + BASE64_ALPHABET[(n >>> 12) & 63]! + "==";
  } else if (rem === 2) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8);
    out +=
      BASE64_ALPHABET[(n >>> 18) & 63]! +
      BASE64_ALPHABET[(n >>> 12) & 63]! +
      BASE64_ALPHABET[(n >>> 6) & 63]! +
      "=";
  }
  return out;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeBase64(input: string): Uint8Array {
  const cleaned = input.replace(/[\r\n\s]/g, "");
  if (cleaned.length === 0) return new Uint8Array(0);
  let pad = 0;
  let body = cleaned;
  if (body.endsWith("==")) {
    pad = 2;
    body = body.slice(0, -2);
  } else if (body.endsWith("=")) {
    pad = 1;
    body = body.slice(0, -1);
  }
  const mod = body.length % 4;
  if (mod === 1 || (pad > 0 && (body.length + pad) % 4 !== 0)) {
    throw new Error("Invalid base64 string");
  }
  const outLen = Math.floor((body.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < body.length; i += 1) {
    const code = body.charCodeAt(i);
    const val = code < 128 ? (BASE64_LOOKUP[code] ?? -1) : -1;
    if (val < 0) throw new Error("Invalid base64 character");
    acc = (acc << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (outIdx < outLen) {
        out[outIdx] = (acc >>> bits) & 0xff;
        outIdx += 1;
      }
    }
  }
  return out;
}

export function encodeUtf8PureJs(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let cp = input.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

export function encodeUtf8String(input: string): Uint8Array {
  if (typeof TextEncoder === "function") {
    return new TextEncoder().encode(input);
  }
  return encodeUtf8PureJs(input);
}

export function decodeUtf8PureJs(bytes: Uint8Array, fatal: boolean): string {
  const chunks: string[] = [];
  let current = "";
  let i = 0;
  const emitCodePoint = (cp: number) => {
    if (cp <= 0xffff) {
      current += String.fromCharCode(cp);
    } else {
      const adj = cp - 0x10000;
      current += String.fromCharCode(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff));
    }
    if (current.length >= 4096) {
      chunks.push(current);
      current = "";
    }
  };
  const failOrReplace = () => {
    if (fatal) throw new TypeError("Invalid UTF-8 byte sequence");
    emitCodePoint(0xfffd);
  };

  while (i < bytes.length) {
    const b0 = bytes[i]!;
    if (b0 < 0x80) {
      emitCodePoint(b0);
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= bytes.length) {
        failOrReplace();
        break;
      }
      const b1 = bytes[i + 1]!;
      if ((b1 & 0xc0) !== 0x80) {
        failOrReplace();
        i += 1;
      } else {
        emitCodePoint(((b0 & 0x1f) << 6) | (b1 & 0x3f));
        i += 2;
      }
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= bytes.length) {
        failOrReplace();
        break;
      }
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const validSecond =
        (b0 === 0xe0 ? b1 >= 0xa0 && b1 <= 0xbf : b0 === 0xed ? b1 >= 0x80 && b1 <= 0x9f : (b1 & 0xc0) === 0x80);
      if (!validSecond || (b2 & 0xc0) !== 0x80) {
        failOrReplace();
        i += 1;
      } else {
        emitCodePoint(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
        i += 3;
      }
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= bytes.length) {
        failOrReplace();
        break;
      }
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const b3 = bytes[i + 3]!;
      const validSecond =
        (b0 === 0xf0 ? b1 >= 0x90 && b1 <= 0xbf : b0 === 0xf4 ? b1 >= 0x80 && b1 <= 0x8f : (b1 & 0xc0) === 0x80);
      if (!validSecond || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        failOrReplace();
        i += 1;
      } else {
        emitCodePoint(
          ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f),
        );
        i += 4;
      }
    } else {
      failOrReplace();
      i += 1;
    }
  }
  if (current) chunks.push(current);
  return chunks.join("");
}

export function decodeUtf8Bytes(bytes: Uint8Array, options?: { fatal?: boolean }): string {
  const fatal = options?.fatal === true;
  if (typeof TextDecoder === "function") {
    try {
      const decoder = fatal ? new TextDecoder("utf-8", { fatal: true }) : new TextDecoder("utf-8");
      return decoder.decode(bytes);
    } catch (err) {
      // Mini-Program JSCore TextDecoder polyfills often throw RangeError when `{ fatal: true }` is passed;
      // fall through to RFC 3629 pure-JS decoding unless native fatal decoder explicitly rejected invalid UTF-8.
      if (fatal && err instanceof TypeError) {
        throw err;
      }
    }
  }
  return decodeUtf8PureJs(bytes, fatal);
}

export function fillRandomBytes(target: Uint8Array): Uint8Array {
  const cryptoObj = (
    globalThis as { crypto?: { getRandomValues?: (buf: Uint8Array) => Uint8Array } }
  ).crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    return cryptoObj.getRandomValues(target);
  }
  // Mini-Program fallback mixing Date/high-res clock & Math.random when Web Crypto is absent
  let seed = Date.now() ^ Math.floor(Math.random() * 0x100000000);
  for (let i = 0; i < target.length; i += 1) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    target[i] = (seed ^ Math.floor(Math.random() * 256)) & 0xff;
  }
  return target;
}

export function generateUuidV4(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  const bytes = fillRandomBytes(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  let hex = "";
  for (let i = 0; i < 16; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export function sha256PureJs(message: Uint8Array): Uint8Array {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const bitLenHi = Math.floor(message.length / 0x20000000);
  const bitLenLo = (message.length << 3) >>> 0;
  const paddedLen = (((message.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(paddedLen);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const subtle = (
    globalThis as {
      crypto?: {
        subtle?: { digest?: (alg: string, buf: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer> };
      };
    }
  ).crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const digest = await subtle.digest("SHA-256", copy);
    return new Uint8Array(digest);
  }
  return sha256PureJs(data);
}

function createFatalUtf8StreamValidator(): {
  push(chunk: Uint8Array): void;
  finish(): void;
} {
  if (typeof TextDecoder === "function") {
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      return {
        push(chunk: Uint8Array) {
          decoder.decode(chunk, { stream: true });
        },
        finish() {
          decoder.decode();
        },
      };
    } catch {
      // Mini-Program JSCore TextDecoder polyfills may reject `{ fatal: true }`; fall back to pure-JS RFC 3629 stream check.
    }
  }
  let carry = new Uint8Array(0);
  return {
    push(chunk: Uint8Array) {
      if (chunk.byteLength === 0) return;
      let buf: Uint8Array;
      if (carry.byteLength === 0) {
        buf = chunk;
      } else {
        buf = new Uint8Array(carry.byteLength + chunk.byteLength);
        buf.set(carry, 0);
        buf.set(chunk, carry.byteLength);
      }
      let completeEnd = buf.byteLength;
      for (let back = 1; back <= 3 && back <= buf.byteLength; back += 1) {
        const b = buf[buf.byteLength - back]!;
        if ((b & 0xc0) === 0x80) continue;
        if (b < 0x80) {
          completeEnd = buf.byteLength;
          break;
        }
        const needed =
          b >= 0xc2 && b <= 0xdf ? 2
          : b >= 0xe0 && b <= 0xef ? 3
          : b >= 0xf0 && b <= 0xf4 ? 4
          : 0;
        if (needed === 0) {
          completeEnd = buf.byteLength;
          break;
        }
        if (back < needed) {
          if (back >= 2) {
            const b1 = buf[buf.byteLength - back + 1]!;
            const validSecond =
              b === 0xe0 ? b1 >= 0xa0 && b1 <= 0xbf
              : b === 0xed ? b1 >= 0x80 && b1 <= 0x9f
              : b === 0xf0 ? b1 >= 0x90 && b1 <= 0xbf
              : b === 0xf4 ? b1 >= 0x80 && b1 <= 0x8f
              : (b1 & 0xc0) === 0x80;
            if (!validSecond || (back === 3 && (buf[buf.byteLength - back + 2]! & 0xc0) !== 0x80)) {
              throw new TypeError("Invalid UTF-8 byte sequence");
            }
          }
          completeEnd = buf.byteLength - back;
        }
        break;
      }
      if (completeEnd > 0) {
        decodeUtf8PureJs(buf.subarray(0, completeEnd), true);
      }
      carry = completeEnd < buf.byteLength ? buf.slice(completeEnd) : new Uint8Array(0);
    },
    finish() {
      if (carry.byteLength > 0) {
        decodeUtf8PureJs(carry, true);
      }
    },
  };
}

export async function readBoundedResponseBytes(
  response: Response,
  options: {
    maxBytes: number;
    maxChunks?: number;
    signal?: AbortSignal;
    validateUtf8?: boolean;
    onTooLarge: () => Error;
    onInvalid: () => Error;
  },
): Promise<Uint8Array> {
  const { maxBytes, maxChunks = 32768, signal, validateUtf8 = false, onTooLarge, onInvalid } = options;
  const body = (response as { body?: ReadableStream<Uint8Array> | null }).body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    let streamDone = false;
    const utf8Validator = validateUtf8 ? createFatalUtf8StreamValidator() : null;
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }
    try {
      for (;;) {
        throwIfAborted(signal);
        const chunk = await reader.read();
        throwIfAborted(signal);
        if (chunk.done) {
          streamDone = true;
          if (utf8Validator) {
            try {
              utf8Validator.finish();
            } catch {
              throw onInvalid();
            }
          }
          break;
        }
        length += chunk.value.byteLength;
        if (length > maxBytes || chunks.length >= maxChunks) {
          throw onTooLarge();
        }
        if (utf8Validator) {
          try {
            utf8Validator.push(chunk.value);
          } catch {
            throw onInvalid();
          }
        }
        chunks.push(chunk.value);
      }
      const out = new Uint8Array(length);
      let offset = 0;
      for (const piece of chunks) {
        out.set(piece, offset);
        offset += piece.byteLength;
      }
      return out;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (!streamDone) {
        await reader.cancel().catch(() => {});
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore if lock was already released after cancellation
      }
    }
  }

  // Non-ReadableStream synthetic Response fallback (e.g., Mini-Program wx.request)
  if (body === null) {
    // Distinguish genuine null-body Response (such as new Response(null, { status: 200 }))
    // from non-streaming Mini-Program synthetic responses carrying `arrayBuffer` / `text`.
    const isNativeResponse = typeof Response === "function" && response instanceof Response;
    if (isNativeResponse) {
      throw onInvalid();
    }
  }
  if (typeof response.arrayBuffer === "function") {
    throwIfAborted(signal);
    const buffer = await response.arrayBuffer();
    throwIfAborted(signal);
    if (buffer.byteLength > maxBytes) {
      throw onTooLarge();
    }
    const bytes = new Uint8Array(buffer);
    if (validateUtf8) {
      try {
        decodeUtf8Bytes(bytes, { fatal: true });
      } catch {
        throw onInvalid();
      }
    }
    return bytes;
  }
  if (typeof response.text === "function") {
    throwIfAborted(signal);
    const text = await response.text();
    throwIfAborted(signal);
    const encoded = encodeUtf8String(text);
    if (encoded.byteLength > maxBytes) {
      throw onTooLarge();
    }
    return encoded;
  }
  throw onInvalid();
}
