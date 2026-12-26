import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export type SupaCloudVideoImageFormat = "webp" | "png" | "jpeg" | "jpg" | "avif";
export type SupaCloudVideoResizeMode = "cover" | "contain" | "fill" | "embed";

export interface SupaCloudVideoFrameOptions {
  second?: number;
  format?: SupaCloudVideoImageFormat;
  width?: number;
  height?: number;
  maxWidth?: number;
  resize?: SupaCloudVideoResizeMode;
  quality?: number;
}

export interface SupaCloudVideoMetaResult {
  width: number;
  height: number;
  duration: number;
  codec?: string;
  format?: string;
}

export interface SupaCloudVideoFrameResult {
  bytes: Uint8Array;
  contentType: string;
  duration: number | null;
  width: number | null;
  height: number | null;
  etag: string | null;
  cacheStatus: string | null;
  engine: string | null;
  status: number;
  notModified: boolean;
}

export interface SupaCloudVideoBatchFrame {
  second: number;
  contentType: string;
  byteLength: number;
  dataBase64: string;
  bytes: Uint8Array;
}

export interface SupaCloudVideoBatchResult {
  duration: number | null;
  width: number | null;
  height: number | null;
  contentType: string;
  frames: SupaCloudVideoBatchFrame[];
}

export interface SupaCloudVideoClientOptions {
  managementApiUrl: string;
  projectRef: string;
  storageBaseUrl?: string;
  apikey?: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudVideoRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export interface SupaCloudVideoObjectMetaOptions extends SupaCloudVideoRequestOptions {
  access?: "authenticated" | "public";
  ifNoneMatch?: string;
}

export interface SupaCloudVideoObjectFrameOptions
  extends SupaCloudVideoFrameOptions,
    SupaCloudVideoRequestOptions {
  access?: "authenticated" | "public";
  ifNoneMatch?: string;
}

export interface SupaCloudVideoBytesOptions extends SupaCloudVideoRequestOptions {
  contentType?: string;
}

export interface SupaCloudVideoBytesFrameOptions
  extends SupaCloudVideoFrameOptions,
    SupaCloudVideoBytesOptions {}

function encodeObjectPath(path: string): string {
  return path
    .replace(/^\/+/, "")
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function decodeBase64(base64: string): Uint8Array {
  if (typeof globalThis.atob === "function") {
    const binary = globalThis.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  const maybeBuffer = (
    globalThis as { Buffer?: { from(input: string, encoding: string): Uint8Array } }
  ).Buffer;
  if (maybeBuffer) {
    return new Uint8Array(maybeBuffer.from(base64, "base64"));
  }
  throw new Error("Base64 decoding is unavailable in this runtime");
}

function parsePositiveHeaderInt(raw: string | null): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
}

function parseNonNegativeHeaderNumber(raw: string | null): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function toBodyBytes(videoBytes: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (videoBytes instanceof Uint8Array) {
    const copy = new Uint8Array(videoBytes.byteLength);
    copy.set(videoBytes);
    return copy;
  }
  return new Uint8Array(videoBytes.slice(0));
}

export function buildVideoFrameQuery(options: SupaCloudVideoFrameOptions = {}): URLSearchParams {
  const params = new URLSearchParams();
  if (options.second !== undefined) params.set("second", String(options.second));
  if (options.format !== undefined) params.set("format", options.format);
  if (options.width !== undefined) params.set("width", String(options.width));
  if (options.height !== undefined) params.set("height", String(options.height));
  if (options.maxWidth !== undefined) params.set("maxWidth", String(options.maxWidth));
  if (options.resize !== undefined) params.set("resize", options.resize);
  if (options.quality !== undefined) params.set("quality", String(options.quality));
  return params;
}

export class SupaCloudVideoClient {
  private readonly managementBaseUrl: string;
  private readonly storageBaseUrl: string;

  constructor(private readonly options: SupaCloudVideoClientOptions) {
    this.managementBaseUrl = options.managementApiUrl.replace(/\/+$/, "");
    this.storageBaseUrl = (options.storageBaseUrl ?? options.managementApiUrl).replace(/\/+$/, "");
  }

  private async resolveAuthHeaders(requireAuth: boolean): Promise<Record<string, string>> {
    const headers: Record<string, string> = {};
    if (this.options.apikey) {
      headers["apikey"] = this.options.apikey;
    }
    if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
      return headers;
    }
    if (requireAuth && this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (token) {
        headers["authorization"] = `Bearer ${token}`;
        return headers;
      }
    }
    if (requireAuth) {
      throw new Error("No SupaCloud access token available for video request.");
    }
    return headers;
  }

  private async throwResponseError(response: Response, fallbackPrefix: string): Promise<never> {
    const text = await response.text().catch(() => "");
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // Leave plain text
    }
    const record =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    const message =
      typeof record.message === "string"
        ? record.message
        : `${fallbackPrefix} (${response.status})`;
    throw new SupaCloudApiError(message, response.status, parsed);
  }

  getObjectMetaUrl(
    bucket: string,
    path: string,
    options: Pick<SupaCloudVideoObjectMetaOptions, "access"> = {},
  ): string {
    const access = options.access ?? "authenticated";
    return `${this.storageBaseUrl}/storage/v1/render/video/meta/${access}/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`;
  }

  getObjectFrameUrl(
    bucket: string,
    path: string,
    options: Omit<SupaCloudVideoObjectFrameOptions, "signal" | "transport" | "ifNoneMatch"> = {},
  ): string {
    const access = options.access ?? "authenticated";
    const base = `${this.storageBaseUrl}/storage/v1/render/video/frame/${access}/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`;
    const qs = buildVideoFrameQuery(options).toString();
    return qs ? `${base}?${qs}` : base;
  }

  getSignedFrameUrl(
    bucket: string,
    path: string,
    token: string,
    expiresAt?: number,
    options: SupaCloudVideoFrameOptions = {},
  ): string {
    const params = buildVideoFrameQuery(options);
    params.set("token", token);
    if (expiresAt !== undefined) params.set("expiresAt", String(expiresAt));
    return `${this.storageBaseUrl}/storage/v1/render/video/frame/sign/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}?${params.toString()}`;
  }

  async getObjectMeta(
    bucket: string,
    path: string,
    options: SupaCloudVideoObjectMetaOptions = {},
  ): Promise<SupaCloudVideoMetaResult> {
    options.signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const access = options.access ?? "authenticated";
    const url = this.getObjectMetaUrl(bucket, path, { access });
    const headers = await this.resolveAuthHeaders(access === "authenticated");
    if (options.ifNoneMatch) headers["if-none-match"] = options.ifNoneMatch;

    const response = await transport(url, {
      method: "GET",
      headers,
      signal: options.signal,
    });
    if (!response.ok) {
      await this.throwResponseError(response, "Video metadata request failed");
    }
    return (await response.json()) as SupaCloudVideoMetaResult;
  }

  async renderObjectFrame(
    bucket: string,
    path: string,
    options: SupaCloudVideoObjectFrameOptions = {},
  ): Promise<SupaCloudVideoFrameResult> {
    options.signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const access = options.access ?? "authenticated";
    const url = this.getObjectFrameUrl(bucket, path, options);
    const headers = await this.resolveAuthHeaders(access === "authenticated");
    if (options.ifNoneMatch) headers["if-none-match"] = options.ifNoneMatch;

    const response = await transport(url, {
      method: "GET",
      headers,
      signal: options.signal,
    });
    if (response.status !== 304 && !response.ok) {
      await this.throwResponseError(response, "Video frame render failed");
    }
    const bytes = response.status === 304
      ? new Uint8Array(0)
      : new Uint8Array(await response.arrayBuffer());
    return {
      bytes,
      contentType: response.headers.get("content-type") ?? "image/webp",
      duration: parseNonNegativeHeaderNumber(response.headers.get("x-video-duration")),
      width: parsePositiveHeaderInt(response.headers.get("x-video-width")),
      height: parsePositiveHeaderInt(response.headers.get("x-video-height")),
      etag: response.headers.get("etag"),
      cacheStatus: response.headers.get("x-cache"),
      engine: response.headers.get("x-image-engine"),
      status: response.status,
      notModified: response.status === 304,
    };
  }

  async inspectBytes(
    videoBytes: Uint8Array | ArrayBuffer,
    options: SupaCloudVideoBytesOptions = {},
  ): Promise<SupaCloudVideoMetaResult> {
    options.signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = options.contentType ?? "video/mp4";

    const response = await transport(
      `${this.managementBaseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/storage/transform/video/meta`,
      {
        method: "POST",
        headers,
        body: toBodyBytes(videoBytes),
        signal: options.signal,
      },
    );
    if (!response.ok) {
      await this.throwResponseError(response, "Video metadata transform failed");
    }
    return (await response.json()) as SupaCloudVideoMetaResult;
  }

  async extractBytesFrame(
    videoBytes: Uint8Array | ArrayBuffer,
    options: SupaCloudVideoBytesFrameOptions = {},
  ): Promise<SupaCloudVideoFrameResult> {
    options.signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = options.contentType ?? "video/mp4";
    const qs = buildVideoFrameQuery(options).toString();
    const base = `${this.managementBaseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/storage/transform/video/frame`;
    const url = qs ? `${base}?${qs}` : base;

    const response = await transport(url, {
      method: "POST",
      headers,
      body: toBodyBytes(videoBytes),
      signal: options.signal,
    });
    if (!response.ok) {
      await this.throwResponseError(response, "Video frame transform failed");
    }
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? "image/webp",
      duration: parseNonNegativeHeaderNumber(response.headers.get("x-video-duration")),
      width: parsePositiveHeaderInt(response.headers.get("x-video-width")),
      height: parsePositiveHeaderInt(response.headers.get("x-video-height")),
      etag: response.headers.get("etag"),
      cacheStatus: response.headers.get("x-cache"),
      engine: response.headers.get("x-image-engine"),
      status: response.status,
      notModified: false,
    };
  }

  async extractBytesFrames(
    videoBytes: Uint8Array | ArrayBuffer,
    seconds: string | readonly number[],
    options: Omit<SupaCloudVideoBytesFrameOptions, "second"> = {},
  ): Promise<SupaCloudVideoBatchResult> {
    options.signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = options.contentType ?? "video/mp4";
    const params = buildVideoFrameQuery({ ...options, second: undefined });
    params.set("seconds", Array.isArray(seconds) ? seconds.join(",") : String(seconds));
    const url = `${this.managementBaseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/storage/transform/video/frames?${params.toString()}`;

    const response = await transport(url, {
      method: "POST",
      headers,
      body: toBodyBytes(videoBytes),
      signal: options.signal,
    });
    if (!response.ok) {
      await this.throwResponseError(response, "Video batch frames transform failed");
    }
    const payload = (await response.json()) as {
      duration?: number | null;
      width?: number | null;
      height?: number | null;
      content_type: string;
      frames: Array<{
        second: number;
        content_type: string;
        byte_length: number;
        data_base64: string;
      }>;
    };
    return {
      duration: payload.duration ?? parseNonNegativeHeaderNumber(response.headers.get("x-video-duration")),
      width: payload.width ?? parsePositiveHeaderInt(response.headers.get("x-video-width")),
      height: payload.height ?? parsePositiveHeaderInt(response.headers.get("x-video-height")),
      contentType: payload.content_type,
      frames: payload.frames.map((item) => ({
        second: item.second,
        contentType: item.content_type,
        byteLength: item.byte_length,
        dataBase64: item.data_base64,
        bytes: decodeBase64(item.data_base64),
      })),
    };
  }

  async createSignedFrameUrl(
    bucket: string,
    path: string,
    expiresIn: number,
    options: SupaCloudVideoFrameOptions & SupaCloudVideoRequestOptions = {},
  ): Promise<{ signedUrl: string; expiresAt: number }> {
    options.signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = "application/json";
    const { signal, transport: _t, ...frameOptions } = options;
    const response = await transport(
      `${this.storageBaseUrl}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          expiresIn,
          renderType: "video_frame",
          transform: Object.fromEntries(buildVideoFrameQuery(frameOptions).entries()),
        }),
        signal,
      },
    );
    if (!response.ok) {
      await this.throwResponseError(response, "Signed video frame URL creation failed");
    }
    const payload = (await response.json()) as { signedURL: string };
    const signedUrl = payload.signedURL.startsWith("http")
      ? payload.signedURL
      : `${this.storageBaseUrl}/storage/v1${payload.signedURL}`;
    const parsed = new URL(signedUrl);
    return {
      signedUrl,
      expiresAt: Number(parsed.searchParams.get("expiresAt") ?? Math.floor(Date.now() / 1000) + expiresIn),
    };
  }

  async createSignedVideoUrls(
    bucket: string,
    path: string,
    expiresIn: number,
    options: Omit<SupaCloudVideoFrameOptions, "second"> & SupaCloudVideoRequestOptions = {},
  ): Promise<{
    token: string;
    expiresAt: number;
    getFrameUrl: (second: number) => string;
    getMetaUrl: () => string;
  }> {
    options.signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = "application/json";
    const { signal, transport: _t, ...frameOptions } = options;
    const response = await transport(
      `${this.storageBaseUrl}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          expiresIn,
          renderType: "video_frame",
          scope: "video",
          transform: Object.fromEntries(buildVideoFrameQuery(frameOptions).entries()),
        }),
        signal,
      },
    );
    if (!response.ok) {
      await this.throwResponseError(response, "Scoped video signed URL creation failed");
    }
    const payload = (await response.json()) as { signedURL: string };
    const signedUrl = payload.signedURL.startsWith("http")
      ? payload.signedURL
      : `${this.storageBaseUrl}/storage/v1${payload.signedURL}`;
    const parsed = new URL(signedUrl);
    const token = parsed.searchParams.get("token") ?? "";
    const expiresAt = Number(parsed.searchParams.get("expiresAt") ?? Math.floor(Date.now() / 1000) + expiresIn);
    const encodedBucket = encodeURIComponent(bucket);
    const encodedPath = encodeObjectPath(path);

    return {
      token,
      expiresAt,
      getFrameUrl: (second: number) => {
        const params = buildVideoFrameQuery({ ...frameOptions, second });
        params.set("token", token);
        params.set("expiresAt", String(expiresAt));
        params.set("scope", "video");
        return `${this.storageBaseUrl}/storage/v1/render/video/frame/sign/${encodedBucket}/${encodedPath}?${params.toString()}`;
      },
      getMetaUrl: () => {
        const params = buildVideoFrameQuery({ ...frameOptions, second: undefined });
        params.set("token", token);
        params.set("expiresAt", String(expiresAt));
        params.set("scope", "video");
        return `${this.storageBaseUrl}/storage/v1/render/video/meta/sign/${encodedBucket}/${encodedPath}?${params.toString()}`;
      },
    };
  }
}
