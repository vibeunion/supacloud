import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export type SupaCloudImageFormat =
  | "origin"
  | "webp"
  | "avif"
  | "jpeg"
  | "jpg"
  | "png"
  | "gif";

export type SupaCloudImageResizeMode = "cover" | "contain" | "fill" | "embed";

export interface SupaCloudImageTransformOptions {
  width?: number;
  height?: number;
  maxWidth?: number;
  resize?: SupaCloudImageResizeMode;
  quality?: number;
  format?: SupaCloudImageFormat;
  gravity?: string;
  blur?: number;
  sharpen?: number;
  grayscale?: boolean;
  rotate?: 0 | 90 | 180 | 270;
  flip?: boolean;
  flipH?: boolean;
  flipV?: boolean;
  noUpscale?: boolean;
  dpr?: number;
  watermarkText?: string;
  watermarkPosition?: string;
  watermarkOpacity?: number;
}

export interface SupaCloudImageRenderResult {
  bytes: Uint8Array;
  contentType: string;
  etag: string | null;
  cacheStatus: string | null;
  engine: string | null;
  status: number;
  notModified: boolean;
}

export interface SupaCloudImageInfoResult {
  width: number;
  height: number;
  format: string;
  has_alpha?: boolean;
  animated?: boolean;
  orientation?: number;
  bytes?: number;
}

export interface SupaCloudImagesClientOptions {
  managementApiUrl: string;
  projectRef: string;
  storageBaseUrl?: string;
  apikey?: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudImageRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export interface SupaCloudImageObjectRenderOptions
  extends SupaCloudImageTransformOptions,
    SupaCloudImageRequestOptions {
  access?: "authenticated" | "public";
  ifNoneMatch?: string;
}

export interface SupaCloudImageObjectInfoOptions extends SupaCloudImageRequestOptions {
  access?: "authenticated" | "public";
  ifNoneMatch?: string;
}

export interface SupaCloudImageBytesTransformOptions
  extends SupaCloudImageTransformOptions,
    SupaCloudImageRequestOptions {
  contentType?: string;
}

function encodeObjectPath(path: string): string {
  return path
    .replace(/^\/+/, "")
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function toBodyBytes(bytes: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (bytes instanceof Uint8Array) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy;
  }
  return new Uint8Array(bytes.slice(0));
}

export function buildImageTransformQuery(options: SupaCloudImageTransformOptions = {}): URLSearchParams {
  const params = new URLSearchParams();
  if (options.width !== undefined) params.set("width", String(options.width));
  if (options.height !== undefined) params.set("height", String(options.height));
  if (options.maxWidth !== undefined) params.set("maxWidth", String(options.maxWidth));
  if (options.resize !== undefined) params.set("resize", options.resize);
  if (options.quality !== undefined) params.set("quality", String(options.quality));
  if (options.format !== undefined) params.set("format", options.format);
  if (options.gravity !== undefined) params.set("gravity", options.gravity);
  if (options.blur !== undefined) params.set("blur", String(options.blur));
  if (options.sharpen !== undefined) params.set("sharpen", String(options.sharpen));
  if (options.grayscale !== undefined) params.set("grayscale", options.grayscale ? "true" : "false");
  if (options.rotate !== undefined) params.set("rotate", String(options.rotate));
  if (options.flip !== undefined) params.set("flip", options.flip ? "true" : "false");
  if (options.flipH !== undefined) params.set("flip_h", options.flipH ? "true" : "false");
  if (options.flipV !== undefined) params.set("flip_v", options.flipV ? "true" : "false");
  if (options.noUpscale !== undefined) params.set("no_upscale", options.noUpscale ? "true" : "false");
  if (options.dpr !== undefined) params.set("dpr", String(options.dpr));
  if (options.watermarkText !== undefined) params.set("wm_text", options.watermarkText);
  if (options.watermarkPosition !== undefined) params.set("wm_gravity", options.watermarkPosition);
  if (options.watermarkOpacity !== undefined) params.set("wm_opacity", String(options.watermarkOpacity));
  return params;
}

export class SupaCloudImagesClient {
  private readonly managementBaseUrl: string;
  private readonly storageBaseUrl: string;

  constructor(private readonly options: SupaCloudImagesClientOptions) {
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
      throw new Error("No SupaCloud access token available for image request.");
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

  getObjectRenderUrl(
    bucket: string,
    path: string,
    options: Omit<SupaCloudImageObjectRenderOptions, "signal" | "transport" | "ifNoneMatch"> = {},
  ): string {
    const access = options.access ?? "authenticated";
    const base = `${this.storageBaseUrl}/storage/v1/render/image/${access}/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`;
    const qs = buildImageTransformQuery(options).toString();
    return qs ? `${base}?${qs}` : base;
  }

  getObjectInfoUrl(
    bucket: string,
    path: string,
    options: Pick<SupaCloudImageObjectInfoOptions, "access"> = {},
  ): string {
    const access = options.access ?? "authenticated";
    return `${this.storageBaseUrl}/storage/v1/render/image/info/${access}/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`;
  }

  getSignedRenderUrl(
    bucket: string,
    path: string,
    token: string,
    expiresAt?: number,
    options: SupaCloudImageTransformOptions = {},
  ): string {
    const params = buildImageTransformQuery(options);
    params.set("token", token);
    if (expiresAt !== undefined) params.set("expiresAt", String(expiresAt));
    return `${this.storageBaseUrl}/storage/v1/render/image/sign/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}?${params.toString()}`;
  }

  async renderObject(
    bucket: string,
    path: string,
    options: SupaCloudImageObjectRenderOptions = {},
  ): Promise<SupaCloudImageRenderResult> {
    throwIfAborted(options.signal);
    const transport = resolveFetchTransport(options.transport ?? this.options.transport);
    const access = options.access ?? "authenticated";
    const url = this.getObjectRenderUrl(bucket, path, options);
    const headers = await this.resolveAuthHeaders(access === "authenticated");
    if (options.ifNoneMatch) headers["if-none-match"] = options.ifNoneMatch;

    const response = await transport(url, {
      method: "GET",
      headers,
      signal: options.signal,
    });
    if (response.status !== 304 && !response.ok) {
      await this.throwResponseError(response, "Image render failed");
    }
    const bytes = response.status === 304
      ? new Uint8Array(0)
      : new Uint8Array(await response.arrayBuffer());
    return {
      bytes,
      contentType: response.headers.get("content-type") ?? "image/webp",
      etag: response.headers.get("etag"),
      cacheStatus: response.headers.get("x-cache"),
      engine: response.headers.get("x-image-engine"),
      status: response.status,
      notModified: response.status === 304,
    };
  }

  async getObjectInfo(
    bucket: string,
    path: string,
    options: SupaCloudImageObjectInfoOptions = {},
  ): Promise<SupaCloudImageInfoResult> {
    throwIfAborted(options.signal);
    const transport = resolveFetchTransport(options.transport ?? this.options.transport);
    const access = options.access ?? "authenticated";
    const url = this.getObjectInfoUrl(bucket, path, { access });
    const headers = await this.resolveAuthHeaders(access === "authenticated");
    if (options.ifNoneMatch) headers["if-none-match"] = options.ifNoneMatch;

    const response = await transport(url, {
      method: "GET",
      headers,
      signal: options.signal,
    });
    if (!response.ok) {
      await this.throwResponseError(response, "Image info request failed");
    }
    return (await response.json()) as SupaCloudImageInfoResult;
  }

  async transformBytes(
    imageBytes: Uint8Array | ArrayBuffer,
    contentType: string,
    options: Omit<SupaCloudImageBytesTransformOptions, "contentType"> = {},
  ): Promise<SupaCloudImageRenderResult> {
    throwIfAborted(options.signal);
    const transport = resolveFetchTransport(options.transport ?? this.options.transport);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = contentType;
    const qs = buildImageTransformQuery(options).toString();
    const base = `${this.managementBaseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/storage/transform/bytes`;
    const url = qs ? `${base}?${qs}` : base;

    const response = await transport(url, {
      method: "POST",
      headers,
      body: toBodyBytes(imageBytes),
      signal: options.signal,
    });
    if (!response.ok) {
      await this.throwResponseError(response, "Image bytes transform failed");
    }
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? contentType,
      etag: response.headers.get("etag"),
      cacheStatus: response.headers.get("x-cache"),
      engine: response.headers.get("x-image-engine"),
      status: response.status,
      notModified: false,
    };
  }

  async createSignedRenderUrl(
    bucket: string,
    path: string,
    expiresIn: number,
    options: Omit<SupaCloudImageTransformOptions, "signal"> & SupaCloudImageRequestOptions = {},
  ): Promise<{ signedUrl: string; expiresAt: number }> {
    throwIfAborted(options.signal);
    const transport = resolveFetchTransport(options.transport ?? this.options.transport);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = "application/json";
    const { signal, transport: _t, ...transformOptions } = options;
    const response = await transport(
      `${this.storageBaseUrl}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          expiresIn,
          renderType: "image",
          transform: Object.fromEntries(buildImageTransformQuery(transformOptions).entries()),
        }),
        signal,
      },
    );
    if (!response.ok) {
      await this.throwResponseError(response, "Signed image URL creation failed");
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
}
