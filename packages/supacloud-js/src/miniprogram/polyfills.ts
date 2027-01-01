import {
  decodeBase64,
  decodeUtf8PureJs,
  encodeBase64,
  encodeUtf8PureJs,
} from "../runtime-compat.js";
import { MiniProgramHeaders } from "./fetch.js";
import { createMiniProgramAbortController } from "./types.js";

export class MiniProgramAbortController {
  readonly signal: AbortSignal;
  private readonly inner = createMiniProgramAbortController();

  constructor() {
    this.signal = this.inner.signal;
  }

  abort(reason?: unknown): void {
    this.inner.abort(reason);
  }
}

export class MiniProgramTextEncoder {
  readonly encoding = "utf-8";

  encode(input = ""): Uint8Array {
    return encodeUtf8PureJs(String(input));
  }

  encodeInto(source: string, destination: Uint8Array): { read: number; written: number } {
    let read = 0;
    let written = 0;
    for (let i = 0; i < source.length; i += 1) {
      let codeUnitCount = 1;
      const hi = source.charCodeAt(i);
      if (hi >= 0xd800 && hi <= 0xdbff && i + 1 < source.length) {
        const lo = source.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          codeUnitCount = 2;
        }
      }
      const chunk = encodeUtf8PureJs(source.slice(i, i + codeUnitCount));
      if (written + chunk.byteLength > destination.byteLength) {
        break;
      }
      destination.set(chunk, written);
      written += chunk.byteLength;
      read += codeUnitCount;
      if (codeUnitCount === 2) {
        i += 1;
      }
    }
    return { read, written };
  }
}

export class MiniProgramTextDecoder {
  readonly encoding = "utf-8";
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;

  constructor(label = "utf-8", options?: { fatal?: boolean; ignoreBOM?: boolean }) {
    const normalized = String(label).trim().toLowerCase();
    if (normalized !== "utf-8" && normalized !== "utf8") {
      throw new RangeError(`MiniProgramTextDecoder only supports utf-8 (got "${label}")`);
    }
    this.fatal = options?.fatal === true;
    this.ignoreBOM = options?.ignoreBOM === true;
  }

  decode(input?: ArrayBuffer | ArrayBufferView): string {
    if (!input) return "";
    const bytes =
      input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    const decoded = decodeUtf8PureJs(bytes, this.fatal);
    if (!this.ignoreBOM && decoded.charCodeAt(0) === 0xfeff) {
      return decoded.slice(1);
    }
    return decoded;
  }
}

export function miniProgramBtoa(input: string): string {
  const str = String(input);
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code > 0xff) {
      const err = new Error(
        "The string to be encoded contains characters outside of the Latin1 range.",
      );
      err.name = "InvalidCharacterError";
      throw err;
    }
    bytes[i] = code;
  }
  return encodeBase64(bytes);
}

export function miniProgramAtob(input: string): string {
  const bytes = decodeBase64(String(input));
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 4096) {
    const slice = bytes.subarray(offset, Math.min(offset + 4096, bytes.length));
    let piece = "";
    for (let i = 0; i < slice.length; i += 1) {
      piece += String.fromCharCode(slice[i]!);
    }
    chunks.push(piece);
  }
  return chunks.join("");
}

export interface InstalledMiniProgramPolyfills {
  readonly Headers: boolean;
  readonly AbortController: boolean;
  readonly TextEncoder: boolean;
  readonly TextDecoder: boolean;
  readonly atob: boolean;
  readonly btoa: boolean;
}

/**
 * Non-destructively installs missing Web standard primitives (`Headers`,
 * `AbortController`, `TextEncoder`, `TextDecoder`, `atob`, `btoa`) required by
 * `@supabase/supabase-js` (`@supabase/postgrest-js`, `@supabase/auth-js`,
 * `@supabase/storage-js`, `@supabase/realtime-js`) in Mini-Program JSCore runtimes.
 *
 * Existing runtime globals are never overwritten.
 */
export function installMiniProgramPolyfills(
  target: Record<string, unknown> = globalThis as Record<string, unknown>,
): InstalledMiniProgramPolyfills {
  const installed = {
    Headers: false,
    AbortController: false,
    TextEncoder: false,
    TextDecoder: false,
    atob: false,
    btoa: false,
  };

  if (typeof target["Headers"] === "undefined") {
    target["Headers"] = MiniProgramHeaders;
    installed.Headers = true;
  }
  if (typeof target["AbortController"] === "undefined") {
    target["AbortController"] = MiniProgramAbortController;
    installed.AbortController = true;
  }
  if (typeof target["TextEncoder"] === "undefined") {
    target["TextEncoder"] = MiniProgramTextEncoder;
    installed.TextEncoder = true;
  }
  if (typeof target["TextDecoder"] === "undefined") {
    target["TextDecoder"] = MiniProgramTextDecoder;
    installed.TextDecoder = true;
  }
  if (typeof target["atob"] === "undefined") {
    target["atob"] = miniProgramAtob;
    installed.atob = true;
  }
  if (typeof target["btoa"] === "undefined") {
    target["btoa"] = miniProgramBtoa;
    installed.btoa = true;
  }

  return installed;
}
