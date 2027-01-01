import type { SingleAttemptFetch } from "./authenticated_fetch.js";

export function createAbortError(message = "Aborted"): Error {
  if (typeof DOMException === "function") {
    return new DOMException(message, "AbortError");
  }
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function throwIfSignalAborted(signal?: AbortSignal | null): void {
  if (!signal) return;
  if (typeof signal.throwIfAborted === "function") {
    signal.throwIfAborted();
    return;
  }
  if (signal.aborted) {
    throw signal.reason ?? createAbortError();
  }
}

export function createCompatAbortController(): AbortController {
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

export function resolveSingleAttemptFetch(custom?: SingleAttemptFetch): SingleAttemptFetch {
  if (custom) return custom;
  if (typeof globalThis.fetch === "function") {
    return globalThis.fetch.bind(globalThis);
  }
  return async () => {
    throw new TypeError(
      "No global fetch implementation available; pass options.fetch (for example createMiniProgramFetch() from '@supacloud/js/miniprogram').",
    );
  };
}
