import { resolveSingleAttemptFetch, throwIfSignalAborted } from "./abort_signal.js";

export type SingleAttemptFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class CommandAuthenticationError extends Error {
  readonly code = "COMMAND_AUTHENTICATION_REQUIRED";
  constructor() {
    super("A current authenticated session is required before sending");
    this.name = "CommandAuthenticationError";
  }
}

function normalizeHeaderRecord(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (typeof Headers === "function" && headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

/** The provider may refresh before sending; this transport never handles a 401 by resending. */
export function createAuthenticatedFetch(options: {
  getAccessToken(): Promise<string | null>;
  fetch?: SingleAttemptFetch;
}): SingleAttemptFetch {
  const send = resolveSingleAttemptFetch(options.fetch);
  return async (input, init) => {
    if (typeof Request !== "function") {
      const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : String(input);
      const url = new URL(rawUrl);
      if (url.protocol !== "https:" || url.username || url.password) {
        throw new TypeError("Authenticated command transport requires HTTPS without URL credentials");
      }
      throwIfSignalAborted(init?.signal);
      const token = await options.getAccessToken();
      if (typeof token !== "string" || !token.trim() || /[\x00-\x20\x7f]/.test(token)) {
        throw new CommandAuthenticationError();
      }
      throwIfSignalAborted(init?.signal);
      const mergedHeaders = normalizeHeaderRecord(init?.headers);
      for (const existing of Object.keys(mergedHeaders)) {
        if (existing.toLowerCase() === "authorization") {
          delete mergedHeaders[existing];
        }
      }
      mergedHeaders["authorization"] = `Bearer ${token}`;
      return send(url.toString(), { ...init, headers: mergedHeaders, redirect: "error" });
    }
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new TypeError("Authenticated command transport requires HTTPS without URL credentials");
    }
    throwIfSignalAborted(request.signal);
    const token = await options.getAccessToken();
    if (typeof token !== "string" || !token.trim() || /[\x00-\x20\x7f]/.test(token)) {
      throw new CommandAuthenticationError();
    }
    throwIfSignalAborted(request.signal);
    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${token}`);
    return send(new Request(request, { headers, redirect: "error" }));
  };
}
