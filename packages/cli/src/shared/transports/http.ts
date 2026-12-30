/**
 * SupaCloud CLI HTTP transport layer.
 *
 * After SupaCloud is installed, manage projects via Management API (HTTP).
 * Includes request timeout, retry with exponential backoff, and proper error handling.
 */

import { FRONTEND_ARCHIVE_CONTENT_TYPE, FRONTEND_BLOB_CONTENT_TYPE } from "@supacloud/delivery/frontend-archive";
import { type ProxyTransportConfig, resolveProxyForUrl } from "./proxy";

export interface HttpConfig extends ProxyTransportConfig {
    baseUrl: string;
    token: string;
    apiKey?: string;
    insecureTls?: boolean;
}

export interface HttpResult<T = unknown> {
    ok: boolean;
    status: number;
    data: T;
    transportError?: boolean;
    responseReadError?: true;
}

export interface HttpGetOptions {
    timeoutMs?: number;
    retry?: boolean;
    /** Complete header/body budget for a bounded JSON GET with retries disabled. */
    totalTimeoutMs?: number;
    maxResponseBytes?: number;
    maxJsonBytes?: number;
    responseTimeoutMs?: number;
}

export interface HttpPostOptions {
    timeoutMs?: number;
    maxJsonBytes?: number;
    responseTimeoutMs?: number;
}

export interface HttpReleaseMutationOptions {
    timeoutMs?: number;
    /** Retry rate-limited requests only when the mutation is idempotent by contract. */
    retryOnRateLimit?: boolean;
}

export interface HttpBinaryPostOptions {
    contentType: string;
    contentLength: number;
    contentSha256: string;
    maxJsonBytes: number;
    timeoutMs?: number;
    responseTimeoutMs?: number;
}

export interface HttpBinaryBody {
    stream: ReadableStream<Uint8Array>;
    byteLength: number;
}

const DEFAULT_TIMEOUT = 30_000;
const MAX_POST_TIMEOUT_MS = 36 * 60_000;
const RELEASE_MUTATION_RESPONSE_TIMEOUT = 5_000;

const RELEASE_MUTATION_RESPONSE_MAX_BYTES = 64 * 1024;
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY = 500;
const MAX_RETRY_AFTER_MS = 5 * 60_000;

function validatedGetResponseLimit(options: HttpGetOptions): number | undefined {
    const maxBytes = options.maxResponseBytes;
    if (maxBytes === undefined) return undefined;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        throw new RangeError("HTTP response limit must be a positive safe integer");
    }
    return maxBytes;
}

function validatedJsonResponseLimit(maxBytes: number | undefined): number | undefined {
    if (maxBytes === undefined) return undefined;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        throw new RangeError("HTTP JSON response limit must be a positive safe integer");
    }
    return maxBytes;
}

function validatedPostTimeout(options?: HttpPostOptions): number {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_POST_TIMEOUT_MS) {
        throw new RangeError(`HTTP request timeout must be between 1 and ${MAX_POST_TIMEOUT_MS} ms`);
    }
    return timeoutMs;
}

function validatedResponseTimeout(timeoutMs: number | undefined): number | undefined {
    if (timeoutMs === undefined) return undefined;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_POST_TIMEOUT_MS) {
        throw new RangeError(`HTTP response timeout must be between 1 and ${MAX_POST_TIMEOUT_MS} ms`);
    }
    return timeoutMs;
}

type ResponseBytesRead =
    | { ok: true; bytes: Uint8Array }
    | { ok: false };

type ResponseJsonRead<T = unknown> =
    | { ok: true; parsedJson: T }
    | { ok: false };

function isRetryableMethod(method?: string): boolean {
    const normalizedMethod = (method ?? "GET").toUpperCase();
    return normalizedMethod === "GET" || normalizedMethod === "HEAD";
}

function isRetryableError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const networkError = error as Error & { code?: string };
    return networkError.name === "AbortError"
        || networkError.code === "ECONNREFUSED"
        || networkError.code === "ECONNRESET";
}

function retryAfterDelayMs(value: string | null): number {
    const normalized = value?.trim() ?? "";
    if (/^\d+$/.test(normalized)) {
        const seconds = Number(normalized);
        if (Number.isSafeInteger(seconds)) return Math.min(MAX_RETRY_AFTER_MS, seconds * 1_000);
    }
    const retryAt = Date.parse(normalized);
    if (!Number.isNaN(retryAt)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, retryAt - Date.now()));
    return RETRY_BASE_DELAY;
}

function waitForRetry(delayMs: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, delayMs));
}

function transportFailure<T>(error: unknown): HttpResult<T> {
    const networkError = error instanceof Error ? error as Error & { code?: string } : null;
    const code = networkError?.name === "AbortError"
        ? "TIMEOUT"
        : networkError?.code === "ECONNRESET" ? "CONNECTION_RESET" : "NETWORK_ERROR";
    return {
        ok: false,
        status: 500,
        data: { error: "Network Error", code } as T,
        transportError: true,
    };
}

function responseReadFailure<T>(status: number): HttpResult<T> {
    return {
        ok: false,
        status,
        data: { error: "Response body unavailable", code: "RESPONSE_READ_ERROR" } as T,
        responseReadError: true,
    };
}

async function fetchWithTimeout(
    url: string,
    options: RequestInit,
    timeoutMs = DEFAULT_TIMEOUT,
    insecureTls = false,
    proxyConfig?: ProxyTransportConfig,
): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const proxy = resolveProxyForUrl(url, proxyConfig);
    try {
        return await fetch(url, {
            ...options,
            ...(new URL(url).protocol === "https:" ? { tls: { rejectUnauthorized: !insecureTls } } : {}),
            ...(proxy ? { proxy } : {}),
            signal: controller.signal,
            redirect: "error",
        } as RequestInit);
    } finally {
        clearTimeout(timeout);
    }
}

async function fetchWithRetry(
    url: string,
    options: RequestInit,
    timeoutMs = DEFAULT_TIMEOUT,
    insecureTls = false,
    retryOptions: { retryOnRateLimit?: boolean; proxyConfig?: ProxyTransportConfig } = {},
): Promise<Response> {
    const retryOnRateLimit = retryOptions.retryOnRateLimit === true;
    const retryableMethod = isRetryableMethod(options.method);
    const retries = retryableMethod || retryOnRateLimit ? MAX_RETRIES : 0;
    for (let attempt: number = 0; attempt <= retries; attempt++) {
        try {
            const res = await fetchWithTimeout(url, options, timeoutMs, insecureTls, retryOptions.proxyConfig);

            if (res.status === 429 && retryOnRateLimit && attempt < retries) {
                const delay = retryAfterDelayMs(res.headers.get("retry-after"));
                void res.body?.cancel().catch(() => undefined);
                await waitForRetry(delay);
                continue;
            }
            if (retryableMethod && res.status >= 500 && res.status < 600 && attempt < retries) {
                const delay = RETRY_BASE_DELAY * Math.pow(2, attempt);
                await waitForRetry(delay);
                continue;
            }
            return res;
        } catch (error: unknown) {
            if (retryableMethod && attempt < retries && isRetryableError(error)) {
                const delay = RETRY_BASE_DELAY * Math.pow(2, attempt);
                await waitForRetry(delay);
                continue;
            }
            throw error;
        }
    }
    throw new Error("Unreachable");
}

function declaredResponseTooLarge(response: Response, maxBytes: number): boolean {
    const contentLength = response.headers.get("content-length");
    if (contentLength === null || !/^\d+$/.test(contentLength)) return false;
    return Number(contentLength) > maxBytes;
}

function joinedResponseBytes(chunks: Uint8Array[], totalBytes: number): Uint8Array {
    const responseBytes = new Uint8Array(totalBytes);
    let offset: number = 0;
    for (const chunk of chunks) {
        responseBytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return responseBytes;
}

function cancelResponseReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
    void reader.cancel().catch(() => undefined);
}

function serializedRequestBody(body: unknown): string | undefined {
    return body ? JSON.stringify(body) : undefined;
}

async function responseBytesFromReader(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    maxBytes: number,
    declaredBytes: number | null,
): Promise<ResponseBytesRead> {
    const chunks: Uint8Array[] = [];
    let totalBytes: number = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) {
            if (declaredBytes !== null && totalBytes !== declaredBytes) return { ok: false };
            return { ok: true, bytes: joinedResponseBytes(chunks, totalBytes) };
        }
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
            cancelResponseReader(reader);
            return { ok: false };
        }
        chunks.push(value);
    }
}

async function responseBytesWithinLimit(
    response: Response,
    maxBytes: number,
    responseTimeoutMs?: number,
): Promise<Uint8Array | null> {
    if (declaredResponseTooLarge(response, maxBytes)) {
        await response.body?.cancel();
        return null;
    }
    if (!response.body) return new Uint8Array();
    const reader = response.body.getReader();
    const bodyRead = responseTimeoutMs === undefined
        ? await responseBytesFromReader(reader, maxBytes, null)
        : await responseBytesBeforeDeadline(reader, maxBytes, null, responseTimeoutMs);
    return bodyRead.ok ? bodyRead.bytes : null;
}

function parsedUtf8Json(responseBytes: Uint8Array): ResponseJsonRead {
    try {
        const responseText = new TextDecoder("utf-8", { fatal: true }).decode(responseBytes);
        return { ok: true, parsedJson: JSON.parse(responseText) };
    } catch (error) {
        if (error instanceof SyntaxError || error instanceof TypeError) return { ok: false };
        throw error;
    }
}

async function boundedResponseJson(
    response: Response,
    maxBytes: number,
    responseTimeoutMs?: number,
): Promise<unknown> {
    const responseBytes = await responseBytesWithinLimit(response, maxBytes, responseTimeoutMs);
    if (responseBytes === null) return null;
    const parsed = parsedUtf8Json(responseBytes);
    return parsed.ok ? parsed.parsedJson : null;
}

function declaredIdentityResponseBytes(response: Response): number | null | "invalid" {
    const contentEncoding = response.headers.get("content-encoding");
    if (contentEncoding !== null && contentEncoding.toLowerCase() !== "identity") return null;
    const contentLength = response.headers.get("content-length");
    if (contentLength === null) return null;
    if (!/^\d+$/.test(contentLength)) return "invalid";
    const declaredBytes = Number(contentLength);
    return Number.isSafeInteger(declaredBytes) ? declaredBytes : "invalid";
}

async function releaseMutationResponseBytes(response: Response): Promise<ResponseBytesRead> {
    const declaredBytes = declaredIdentityResponseBytes(response);
    if (declaredBytes === "invalid"
        || (declaredBytes !== null && declaredBytes > RELEASE_MUTATION_RESPONSE_MAX_BYTES)) {
        void response.body?.cancel().catch(() => undefined);
        return { ok: false };
    }
    if (!response.body) {
        return declaredBytes === null || declaredBytes === 0
            ? { ok: true, bytes: new Uint8Array() }
            : { ok: false };
    }
    return responseBytesBeforeDeadline(
        response.body.getReader(),
        RELEASE_MUTATION_RESPONSE_MAX_BYTES,
        declaredBytes,
        RELEASE_MUTATION_RESPONSE_TIMEOUT,
    );
}

async function responseBytesBeforeDeadline(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    maxBytes: number,
    declaredBytes: number | null,
    responseTimeoutMs: number,
): Promise<ResponseBytesRead> {
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<ResponseBytesRead>((resolve) => {
        deadlineTimer = setTimeout(() => {
            cancelResponseReader(reader);
            resolve({ ok: false });
        }, responseTimeoutMs);
    });
    try {
        return await Promise.race([
            responseBytesFromReader(reader, maxBytes, declaredBytes),
            deadline,
        ]);
    } catch {
        // A body read failure cannot prove whether the server committed the mutation.
        cancelResponseReader(reader);
        return { ok: false };
    } finally {
        clearTimeout(deadlineTimer);
    }
}

async function releaseMutationResponseJson<T>(response: Response): Promise<ResponseJsonRead<T>> {
    const responseBytes = await releaseMutationResponseBytes(response);
    if (!responseBytes.ok) return { ok: false };
    const parsed = parsedUtf8Json(responseBytes.bytes);
    return parsed.ok ? { ok: true, parsedJson: parsed.parsedJson as T } : { ok: false };
}

async function responseJsonOrNull<T>(response: Response): Promise<ResponseJsonRead<T>> {
    return { ok: true, parsedJson: (await response.json().catch(() => null)) as T };
}

export class HttpTransport {
    private baseUrl: string;
    private token: string;
    private apiKey: string;
    private insecureTls: boolean;
    private proxyConfig: ProxyTransportConfig;

    constructor(config: HttpConfig) {
        this.baseUrl = config.baseUrl.replace(/\/$/, "");
        this.token = config.token;
        this.apiKey = config.apiKey ?? "";
        this.insecureTls = config.insecureTls ?? true;
        this.proxyConfig = {
            ...(config.proxyUrl !== undefined ? { proxyUrl: config.proxyUrl } : {}),
            ...(config.httpsProxyUrl !== undefined ? { httpsProxyUrl: config.httpsProxyUrl } : {}),
            ...(config.httpProxyUrl !== undefined ? { httpProxyUrl: config.httpProxyUrl } : {}),
            ...(config.noProxy !== undefined ? { noProxy: config.noProxy } : {}),
        };
    }

    private headers(): Record<string, string> {
        return {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": "application/json",
            ...(this.apiKey ? { apikey: this.apiKey } : {}),
        };
    }

    private async mutationWithResponseReader<T>(
        method: "POST" | "PUT" | "PATCH" | "DELETE",
        path: string,
        serializedBody: string | undefined,
        responseReader: (response: Response) => Promise<ResponseJsonRead<T>>,
        timeoutMs = DEFAULT_TIMEOUT,
        retryOnRateLimit = false,
    ): Promise<HttpResult<T>> {
        try {
            const request: RequestInit = {
                method,
                headers: this.headers(),
                ...(serializedBody === undefined ? {} : { body: serializedBody }),
            };
            const response = await fetchWithRetry(
                `${this.baseUrl}${path}`, request, timeoutMs, this.insecureTls,
                { retryOnRateLimit, proxyConfig: this.proxyConfig },
            );
            const responseBody = await responseReader(response);
            return responseBody.ok
                ? { ok: response.ok, status: response.status, data: responseBody.parsedJson }
                : responseReadFailure<T>(response.status);
        } catch (error: unknown) {
            return transportFailure<T>(error);
        }
    }

    async get<T = unknown>(path: string, options: HttpGetOptions = {}): Promise<HttpResult<T>> {
        const timeoutMs = validatedPostTimeout(options);
        const maxResponseBytes = validatedGetResponseLimit(options);
        const maxJsonBytes = validatedJsonResponseLimit(options.maxJsonBytes);
        const responseTimeoutMs = validatedResponseTimeout(options.responseTimeoutMs);
        const totalTimeoutMs = validatedResponseTimeout(options.totalTimeoutMs);
        if (maxResponseBytes !== undefined && maxJsonBytes !== undefined) {
            throw new RangeError("HTTP response limit options are mutually exclusive");
        }
        if (totalTimeoutMs !== undefined && (options.retry !== false || maxJsonBytes === undefined)) {
            throw new RangeError("HTTP total timeout requires bounded JSON and retry: false");
        }
        const deadline = totalTimeoutMs === undefined ? undefined : performance.now() + totalTimeoutMs;
        try {
            const boundedTimeout = totalTimeoutMs === undefined ? timeoutMs : Math.min(timeoutMs, totalTimeoutMs);
            const getInit: RequestInit = {
                method: "GET",
                headers: this.headers(),
            };
            const res = options.retry === false
                ? await fetchWithTimeout(`${this.baseUrl}${path}`, getInit, boundedTimeout, this.insecureTls, this.proxyConfig)
                : await fetchWithRetry(`${this.baseUrl}${path}`, getInit, boundedTimeout, this.insecureTls, { proxyConfig: this.proxyConfig });
            if (maxJsonBytes !== undefined) {
                const remaining = deadline === undefined ? undefined : Math.floor(deadline - performance.now());
                if (remaining !== undefined && remaining <= 0) {
                    void res.body?.cancel().catch(() => undefined);
                    return responseReadFailure<T>(res.status);
                }
                const bodyTimeout = remaining === undefined ? responseTimeoutMs
                    : Math.min(responseTimeoutMs ?? remaining, remaining);
                const data = await boundedResponseJson(res, maxJsonBytes, bodyTimeout);
                return data === null
                    ? responseReadFailure<T>(res.status)
                    : { ok: res.ok, status: res.status, data: data as T };
            }
            const data = (maxResponseBytes === undefined
                ? await res.json().catch(() => null)
                : await boundedResponseJson(res, maxResponseBytes)) as T;
            return { ok: res.ok, status: res.status, data };
        } catch (error: unknown) {
            return transportFailure<T>(error);
        }
    }

    async post<T = unknown>(path: string, body?: unknown, options?: HttpPostOptions): Promise<HttpResult<T>> {
        const timeoutMs = validatedPostTimeout(options);
        const maxJsonBytes = validatedJsonResponseLimit(options?.maxJsonBytes);
        const responseTimeoutMs = validatedResponseTimeout(options?.responseTimeoutMs);
        try {
            if (maxJsonBytes === undefined) {
                return await this.mutationWithResponseReader(
                    "POST",
                    path,
                    serializedRequestBody(body),
                    responseJsonOrNull<T>,
                    timeoutMs,
                );
            }
            const serializedBody = serializedRequestBody(body);
            const request: RequestInit = {
                method: "POST",
                headers: this.headers(),
                ...(serializedBody === undefined ? {} : { body: serializedBody }),
            };
            const response = await fetchWithRetry(`${this.baseUrl}${path}`, request, timeoutMs, this.insecureTls, { proxyConfig: this.proxyConfig });
            const data = await boundedResponseJson(response, maxJsonBytes, responseTimeoutMs);
            return data === null
                ? responseReadFailure<T>(response.status)
                : { ok: response.ok, status: response.status, data: data as T };
        } catch (error: unknown) {
            return transportFailure<T>(error);
        }
    }

    async postReleaseMutation<T = unknown>(
        path: string,
        body?: unknown,
        options?: HttpReleaseMutationOptions,
    ): Promise<HttpResult<T>> {
        const timeoutMs = validatedPostTimeout(options);
        return this.mutationWithResponseReader(
            "POST",
            path,
            serializedRequestBody(body),
            releaseMutationResponseJson<T>,
            timeoutMs,
            options?.retryOnRateLimit === true,
        );
    }

    async postBinary<T = unknown>(
        path: string,
        body: HttpBinaryBody,
        options: HttpBinaryPostOptions,
    ): Promise<HttpResult<T>> {
        if (options.contentType !== FRONTEND_ARCHIVE_CONTENT_TYPE) {
            throw new Error("Binary HTTP content type is invalid");
        }
        if (!Number.isSafeInteger(options.contentLength) || options.contentLength < 1
            || options.contentLength !== body.byteLength) {
            throw new RangeError("Binary HTTP body length is invalid");
        }
        if (!/^[0-9a-f]{64}$/u.test(options.contentSha256)) {
            throw new Error("Binary HTTP body SHA-256 is invalid");
        }
        const maxJsonBytes = validatedJsonResponseLimit(options.maxJsonBytes)!;
        const timeoutMs = validatedPostTimeout(options);
        const responseTimeoutMs = validatedResponseTimeout(options.responseTimeoutMs);
        try {
            const request = {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${this.token}`,
                    "Content-Type": options.contentType,
                    "Content-Length": String(options.contentLength),
                    "x-supacloud-content-sha256": options.contentSha256,
                    ...(this.apiKey ? { apikey: this.apiKey } : {}),
                },
                body: body.stream,
                duplex: "half",
            } as RequestInit & { duplex: "half" };
            const response = await fetchWithRetry(`${this.baseUrl}${path}`, request, timeoutMs, this.insecureTls, { proxyConfig: this.proxyConfig });
            const data = await boundedResponseJson(response, maxJsonBytes, responseTimeoutMs);
            return data === null
                ? responseReadFailure<T>(response.status)
                : { ok: response.ok, status: response.status, data: data as T };
        } catch (error: unknown) {
            return transportFailure<T>(error);
        }
    }

    async putBinary<T = unknown>(
        path: string,
        body: HttpBinaryBody,
        options: HttpBinaryPostOptions,
    ): Promise<HttpResult<T>> {
        if (options.contentType !== FRONTEND_BLOB_CONTENT_TYPE
            && options.contentType !== FRONTEND_ARCHIVE_CONTENT_TYPE) {
            throw new Error("Binary HTTP content type is invalid");
        }
        if (!Number.isSafeInteger(options.contentLength) || options.contentLength < 0
            || options.contentLength !== body.byteLength) {
            throw new RangeError("Binary HTTP body length is invalid");
        }
        if (!/^[0-9a-f]{64}$/u.test(options.contentSha256)) {
            throw new Error("Binary HTTP body SHA-256 is invalid");
        }
        const maxJsonBytes = validatedJsonResponseLimit(options.maxJsonBytes)!;
        const timeoutMs = validatedPostTimeout(options);
        const responseTimeoutMs = validatedResponseTimeout(options.responseTimeoutMs);
        try {
            const request: RequestInit & { duplex?: "half" } = {
                method: "PUT",
                headers: {
                    Authorization: `Bearer ${this.token}`,
                    "Content-Type": options.contentType,
                    "Content-Length": String(options.contentLength),
                    "x-supacloud-content-sha256": options.contentSha256,
                    ...(this.apiKey ? { apikey: this.apiKey } : {}),
                },
                ...(options.contentLength === 0 ? {} : { body: body.stream, duplex: "half" }),
            };
            const response = await fetchWithRetry(`${this.baseUrl}${path}`, request, timeoutMs, this.insecureTls, { proxyConfig: this.proxyConfig });
            const data = await boundedResponseJson(response, maxJsonBytes, responseTimeoutMs);
            return data === null
                ? responseReadFailure<T>(response.status)
                : { ok: response.ok, status: response.status, data: data as T };
        } catch (error: unknown) {
            return transportFailure<T>(error);
        }
    }

    async putReleaseMutation<T = unknown>(
        path: string,
        body?: unknown,
        options?: HttpReleaseMutationOptions,
    ): Promise<HttpResult<T>> {
        const timeoutMs = validatedPostTimeout(options);
        return this.mutationWithResponseReader(
            "PUT",
            path,
            serializedRequestBody(body),
            releaseMutationResponseJson<T>,
            timeoutMs,
            options?.retryOnRateLimit === true,
        );
    }

    async patchReleaseMutation<T = unknown>(path: string, body?: unknown): Promise<HttpResult<T>> {
        return this.mutationWithResponseReader(
            "PATCH",
            path,
            serializedRequestBody(body),
            releaseMutationResponseJson<T>,
        );
    }

    async deleteReleaseMutation<T = unknown>(path: string, body?: unknown): Promise<HttpResult<T>> {
        return this.mutationWithResponseReader(
            "DELETE",
            path,
            serializedRequestBody(body),
            releaseMutationResponseJson<T>,
        );
    }

    async postMultipart<T = unknown>(
        path: string,
        formData: FormData,
        options?: HttpPostOptions,
    ): Promise<HttpResult<T>> {
        const timeoutMs = validatedPostTimeout(options);
        const maxJsonBytes = validatedJsonResponseLimit(options?.maxJsonBytes);
        const responseTimeoutMs = validatedResponseTimeout(options?.responseTimeoutMs);
        try {
            const headers = { Authorization: `Bearer ${this.token}` };
            const res = await fetchWithRetry(`${this.baseUrl}${path}`, {
                method: "POST",
                headers,
                body: formData,
            }, timeoutMs, this.insecureTls, { proxyConfig: this.proxyConfig });
            if (maxJsonBytes !== undefined) {
                const data = await boundedResponseJson(res, maxJsonBytes, responseTimeoutMs);
                return data === null
                    ? responseReadFailure<T>(res.status)
                    : { ok: res.ok, status: res.status, data: data as T };
            }
            const data = (await res.json().catch(() => null)) as T;
            return { ok: res.ok, status: res.status, data };
        } catch (error: unknown) {
            return transportFailure<T>(error);
        }
    }

    async patch<T = unknown>(path: string, body?: unknown): Promise<HttpResult<T>> {
        try {
            const serializedBody = body ? JSON.stringify(body) : undefined;
            const request: RequestInit = {
                method: "PATCH",
                headers: this.headers(),
                ...(serializedBody === undefined ? {} : { body: serializedBody }),
            };
            const res = await fetchWithRetry(`${this.baseUrl}${path}`, request, DEFAULT_TIMEOUT, this.insecureTls, { proxyConfig: this.proxyConfig });
            const data = (await res.json().catch(() => null)) as T;
            return { ok: res.ok, status: res.status, data };
        } catch (error: unknown) {
            return transportFailure<T>(error);
        }
    }

    async put<T = unknown>(path: string, body?: unknown, options?: HttpPostOptions): Promise<HttpResult<T>> {
        const timeoutMs = validatedPostTimeout(options);
        const maxJsonBytes = validatedJsonResponseLimit(options?.maxJsonBytes);
        const responseTimeoutMs = validatedResponseTimeout(options?.responseTimeoutMs);
        try {
            const serializedBody = body ? JSON.stringify(body) : undefined;
            const request: RequestInit = {
                method: "PUT",
                headers: this.headers(),
                ...(serializedBody === undefined ? {} : { body: serializedBody }),
            };
            const res = await fetchWithRetry(`${this.baseUrl}${path}`, request, timeoutMs, this.insecureTls, { proxyConfig: this.proxyConfig });
            if (maxJsonBytes !== undefined) {
                const data = await boundedResponseJson(res, maxJsonBytes, responseTimeoutMs);
                return data === null
                    ? responseReadFailure<T>(res.status)
                    : { ok: res.ok, status: res.status, data: data as T };
            }
            const data = (await res.json().catch(() => null)) as T;
            return { ok: res.ok, status: res.status, data };
        } catch (error: unknown) {
            return transportFailure<T>(error);
        }
    }

    async delete<T = unknown>(path: string, body?: unknown, options?: HttpPostOptions): Promise<HttpResult<T>> {
        const timeoutMs = validatedPostTimeout(options);
        const maxJsonBytes = validatedJsonResponseLimit(options?.maxJsonBytes);
        const responseTimeoutMs = validatedResponseTimeout(options?.responseTimeoutMs);
        try {
            const serializedBody = serializedRequestBody(body);
            const request: RequestInit = {
                method: "DELETE",
                headers: this.headers(),
                ...(serializedBody === undefined ? {} : { body: serializedBody }),
            };
            const res = await fetchWithRetry(`${this.baseUrl}${path}`, request, timeoutMs, this.insecureTls, { proxyConfig: this.proxyConfig });
            if (maxJsonBytes !== undefined) {
                const data = await boundedResponseJson(res, maxJsonBytes, responseTimeoutMs);
                return data === null
                    ? responseReadFailure<T>(res.status)
                    : { ok: res.ok, status: res.status, data: data as T };
            }
            const data = (await res.json().catch(() => null)) as T;
            return { ok: res.ok, status: res.status, data };
        } catch (error: unknown) {
            return transportFailure<T>(error);
        }
    }

    async ping(): Promise<boolean> {
        const res = await this.get("/v1/projects").catch(() => null);
        return res?.ok ?? false;
    }
}
