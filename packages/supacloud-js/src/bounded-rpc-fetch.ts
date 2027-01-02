import {
  createRuntimeAbortController,
  decodeUtf8Bytes,
  readBoundedResponseBytes,
  resolveFetchTransport,
  throwIfAborted,
} from "./runtime-compat.js";

export type FetchTransport = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const maxBytes = 1024 * 1024;

function isNativeRequest(input: unknown): input is Request {
  return typeof Request === "function" && input instanceof Request;
}

export function createBoundedRpcFetch(
  path: RegExp,
  failure: () => Error,
  fetchImpl?: FetchTransport,
): FetchTransport {
  const send = resolveFetchTransport(fetchImpl);
  return async (input, init) => {
    const rawUrl = isNativeRequest(input) ? input.url : input.toString();
    const url = new URL(rawUrl);
    if (!path.test(url.pathname)) return send(input, init);

    const hasRequestCtor = typeof Request === "function";
    const request = hasRequestCtor ? new Request(input, init) : undefined;
    const outerSignal = request ? request.signal : init?.signal ?? undefined;
    if (outerSignal?.aborted) throw failure();

    const controller = createRuntimeAbortController();
    const cancel = () => controller.abort();
    outerSignal?.addEventListener("abort", cancel, { once: true });

    let rejectAbort: () => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => {
        reject(failure());
      };
      controller.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    const timer = setTimeout(cancel, 15000);

    const read = async (): Promise<Response> => {
      const response = request
        ? await send(
            new Request(request, {
              signal: controller.signal,
              redirect: "error",
              cache: "no-store",
            }),
          )
        : await send(url.toString(), {
            ...init,
            signal: controller.signal,
            redirect: "error",
            cache: "no-store",
          });
      if (controller.signal.aborted) {
        void response.body?.cancel().catch(() => {});
        throw failure();
      }
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => {});
        throw failure();
      }
      const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      const length = response.headers.get("content-length");
      if (
        mediaType !== "application/json" ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes))
      ) {
        void response.body?.cancel().catch(() => {});
        throw failure();
      }

      throwIfAborted(controller.signal);
      const bytes = await readBoundedResponseBytes(response, {
        maxBytes,
        signal: controller.signal,
        validateUtf8: true,
        onTooLarge: failure,
        onInvalid: failure,
      });
      const content = decodeUtf8Bytes(bytes, { fatal: true });

      if (typeof Response === "function" && typeof Headers === "function") {
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        headers.delete("content-encoding");
        return new Response(content, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      // Synthetic Response fallback for fetch-less Mini-Program runtimes
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        statusText: response.statusText,
        redirected: false,
        headers: response.headers,
        body: null,
        bodyUsed: false,
        text: async () => content,
        json: async () => JSON.parse(content) as unknown,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      } as unknown as Response;
    };

    try {
      const reading = read();
      void reading.catch(() => {});
      return await Promise.race([reading, aborted]);
    } catch {
      throw failure();
    } finally {
      clearTimeout(timer);
      controller.abort();
      outerSignal?.removeEventListener("abort", cancel);
      controller.signal.removeEventListener("abort", rejectAbort);
    }
  };
}
