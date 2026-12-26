import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export type SupaCloudPdfImageFormat = "png" | "webp" | "jpeg" | "jpg" | "avif";
export type SupaCloudPdfResizeMode = "cover" | "contain" | "fill" | "embed";

export interface SupaCloudPdfRenderOptions {
  page?: number;
  dpi?: number;
  format?: SupaCloudPdfImageFormat;
  width?: number;
  height?: number;
  maxWidth?: number;
  resize?: SupaCloudPdfResizeMode;
  quality?: number;
}

export interface SupaCloudPdfMetaResult {
  pages: number;
  format?: string;
  mime_type?: string;
}

export interface SupaCloudPdfPageRenderResult {
  bytes: Uint8Array;
  contentType: string;
  pageCount: number | null;
  etag: string | null;
  cacheStatus: string | null;
  engine: string | null;
  status: number;
  notModified: boolean;
}

export interface SupaCloudPdfBatchPage {
  page: number;
  contentType: string;
  byteLength: number;
  dataBase64: string;
  bytes: Uint8Array;
}

export interface SupaCloudPdfBatchResult {
  totalPages: number;
  dpi: number;
  contentType: string;
  pages: SupaCloudPdfBatchPage[];
}

export interface SupaCloudPdfClientOptions {
  managementApiUrl: string;
  projectRef: string;
  storageBaseUrl?: string;
  apikey?: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudPdfRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export interface SupaCloudPdfObjectRenderOptions
  extends SupaCloudPdfRenderOptions,
    SupaCloudPdfRequestOptions {
  access?: "authenticated" | "public";
  ifNoneMatch?: string;
}

export interface SupaCloudPdfObjectMetaOptions extends SupaCloudPdfRequestOptions {
  access?: "authenticated" | "public";
  ifNoneMatch?: string;
}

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

export function buildPdfRenderQuery(options: SupaCloudPdfRenderOptions = {}): URLSearchParams {
  const params = new URLSearchParams();
  if (options.page !== undefined) params.set("page", String(options.page));
  if (options.dpi !== undefined) params.set("dpi", String(options.dpi));
  if (options.format !== undefined) params.set("format", options.format);
  if (options.width !== undefined) params.set("width", String(options.width));
  if (options.height !== undefined) params.set("height", String(options.height));
  if (options.maxWidth !== undefined) params.set("maxWidth", String(options.maxWidth));
  if (options.resize !== undefined) params.set("resize", options.resize);
  if (options.quality !== undefined) params.set("quality", String(options.quality));
  return params;
}

function toBodyBytes(pdfBytes: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (pdfBytes instanceof Uint8Array) {
    const copy = new Uint8Array(pdfBytes.byteLength);
    copy.set(pdfBytes);
    return copy;
  }
  return new Uint8Array(pdfBytes.slice(0));
}

export class SupaCloudPdfClient {
  private readonly managementBaseUrl: string;
  private readonly storageBaseUrl: string;

  constructor(private readonly options: SupaCloudPdfClientOptions) {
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
    if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (token) {
        headers["authorization"] = `Bearer ${token}`;
        return headers;
      }
    }
    if (requireAuth) {
      throw new Error("No SupaCloud access token available for PDF request.");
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

  getPublicPageUrl(
    bucket: string,
    path: string,
    options: SupaCloudPdfRenderOptions = {},
  ): string {
    const base = `${this.storageBaseUrl}/storage/v1/render/pdf/public/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`;
    const qs = buildPdfRenderQuery(options).toString();
    return qs ? `${base}?${qs}` : base;
  }

  getAuthenticatedPageUrl(
    bucket: string,
    path: string,
    options: SupaCloudPdfRenderOptions = {},
  ): string {
    const base = `${this.storageBaseUrl}/storage/v1/render/pdf/authenticated/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`;
    const qs = buildPdfRenderQuery(options).toString();
    return qs ? `${base}?${qs}` : base;
  }

  getSignedPageUrl(
    bucket: string,
    path: string,
    token: string,
    expiresAt?: number,
    options: SupaCloudPdfRenderOptions = {},
  ): string {
    const params = buildPdfRenderQuery(options);
    params.set("token", token);
    if (expiresAt !== undefined) params.set("expiresAt", String(expiresAt));
    return `${this.storageBaseUrl}/storage/v1/render/pdf/sign/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}?${params.toString()}`;
  }

  getPublicMetaUrl(bucket: string, path: string): string {
    return `${this.storageBaseUrl}/storage/v1/render/pdf/meta/public/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`;
  }

  getAuthenticatedMetaUrl(bucket: string, path: string): string {
    return `${this.storageBaseUrl}/storage/v1/render/pdf/meta/authenticated/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`;
  }

  getPublicPagesUrl(
    bucket: string,
    path: string,
    pages: string | readonly number[],
    options: Omit<SupaCloudPdfRenderOptions, "page"> = {},
  ): string {
    const params = buildPdfRenderQuery({ ...options, page: undefined });
    params.set("pages", Array.isArray(pages) ? pages.join(",") : String(pages));
    return `${this.storageBaseUrl}/storage/v1/render/pdf/pages/public/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}?${params.toString()}`;
  }

  getAuthenticatedPagesUrl(
    bucket: string,
    path: string,
    pages: string | readonly number[],
    options: Omit<SupaCloudPdfRenderOptions, "page"> = {},
  ): string {
    const params = buildPdfRenderQuery({ ...options, page: undefined });
    params.set("pages", Array.isArray(pages) ? pages.join(",") : String(pages));
    return `${this.storageBaseUrl}/storage/v1/render/pdf/pages/authenticated/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}?${params.toString()}`;
  }

  getSignedPagesUrl(
    bucket: string,
    path: string,
    pages: string | readonly number[],
    token: string,
    expiresAt?: number,
    options: Omit<SupaCloudPdfRenderOptions, "page"> = {},
  ): string {
    const params = buildPdfRenderQuery({ ...options, page: undefined });
    params.set("pages", Array.isArray(pages) ? pages.join(",") : String(pages));
    params.set("token", token);
    if (expiresAt !== undefined) params.set("expiresAt", String(expiresAt));
    return `${this.storageBaseUrl}/storage/v1/render/pdf/pages/sign/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}?${params.toString()}`;
  }

  async getObjectMeta(
    bucket: string,
    path: string,
    options: SupaCloudPdfObjectMetaOptions = {},
  ): Promise<SupaCloudPdfMetaResult> {
    const signal = options.signal;
    signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const access = options.access ?? "authenticated";
    const url = access === "public"
      ? this.getPublicMetaUrl(bucket, path)
      : this.getAuthenticatedMetaUrl(bucket, path);
    const headers = await this.resolveAuthHeaders(access === "authenticated");
    if (options.ifNoneMatch) headers["if-none-match"] = options.ifNoneMatch;

    const response = await transport(url, {
      method: "GET",
      headers,
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      await this.throwResponseError(response, "SupaCloud PDF metadata request failed");
    }
    return (await response.json()) as SupaCloudPdfMetaResult;
  }

  async renderObjectPage(
    bucket: string,
    path: string,
    options: SupaCloudPdfObjectRenderOptions = {},
  ): Promise<SupaCloudPdfPageRenderResult> {
    const signal = options.signal;
    signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const access = options.access ?? "authenticated";
    const url = access === "public"
      ? this.getPublicPageUrl(bucket, path, options)
      : this.getAuthenticatedPageUrl(bucket, path, options);
    const headers = await this.resolveAuthHeaders(access === "authenticated");
    if (options.ifNoneMatch) headers["if-none-match"] = options.ifNoneMatch;

    const response = await transport(url, {
      method: "GET",
      headers,
      ...(signal ? { signal } : {}),
    });

    if (response.status === 304) {
      return {
        bytes: new Uint8Array(0),
        contentType: response.headers.get("content-type") || "image/webp",
        pageCount: parsePositiveHeaderInt(response.headers.get("x-pdf-page-count")),
        etag: response.headers.get("etag"),
        cacheStatus: response.headers.get("x-supacloud-transform-cache"),
        engine: response.headers.get("x-image-engine"),
        status: 304,
        notModified: true,
      };
    }

    if (!response.ok) {
      await this.throwResponseError(response, "SupaCloud PDF page render failed");
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      bytes,
      contentType: response.headers.get("content-type") || "image/webp",
      pageCount: parsePositiveHeaderInt(response.headers.get("x-pdf-page-count")),
      etag: response.headers.get("etag"),
      cacheStatus: response.headers.get("x-supacloud-transform-cache"),
      engine: response.headers.get("x-image-engine"),
      status: response.status,
      notModified: false,
    };
  }

  async renderObjectPages(
    bucket: string,
    path: string,
    pages: string | readonly number[],
    options: Omit<SupaCloudPdfObjectRenderOptions, "page" | "ifNoneMatch"> = {},
  ): Promise<SupaCloudPdfBatchResult> {
    const signal = options.signal;
    signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const access = options.access ?? "authenticated";
    const url = access === "public"
      ? this.getPublicPagesUrl(bucket, path, pages, options)
      : this.getAuthenticatedPagesUrl(bucket, path, pages, options);
    const headers = await this.resolveAuthHeaders(access === "authenticated");

    const response = await transport(url, {
      method: "GET",
      headers,
      ...(signal ? { signal } : {}),
    });

    if (!response.ok) {
      await this.throwResponseError(response, "SupaCloud PDF object batch render failed");
    }

    const raw = (await response.json()) as {
      total_pages: number;
      dpi: number;
      content_type: string;
      pages: Array<{
        page: number;
        content_type: string;
        byte_length: number;
        data_base64: string;
      }>;
    };

    return {
      totalPages: raw.total_pages,
      dpi: raw.dpi,
      contentType: raw.content_type,
      pages: raw.pages.map((item) => ({
        page: item.page,
        contentType: item.content_type,
        byteLength: item.byte_length,
        dataBase64: item.data_base64,
        bytes: decodeBase64(item.data_base64),
      })),
    };
  }

  async inspectBytes(
    pdfBytes: Uint8Array | ArrayBuffer,
    options: SupaCloudPdfRequestOptions = {},
  ): Promise<SupaCloudPdfMetaResult> {
    const signal = options.signal;
    signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = "application/pdf";

    const url = `${this.managementBaseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/storage/transform/pdf/meta`;
    const response = await transport(url, {
      method: "POST",
      headers,
      body: toBodyBytes(pdfBytes),
      ...(signal ? { signal } : {}),
    });

    if (!response.ok) {
      await this.throwResponseError(response, "SupaCloud PDF byte inspection failed");
    }
    return (await response.json()) as SupaCloudPdfMetaResult;
  }

  async renderBytesPage(
    pdfBytes: Uint8Array | ArrayBuffer,
    page: number,
    options: Omit<SupaCloudPdfRenderOptions, "page"> & SupaCloudPdfRequestOptions = {},
  ): Promise<SupaCloudPdfPageRenderResult> {
    const signal = options.signal;
    signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = "application/pdf";

    const params = buildPdfRenderQuery({ ...options, page: undefined });
    const qs = params.toString();
    const base = `${this.managementBaseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/storage/transform/pdf/page/${encodeURIComponent(String(page))}`;
    const url = qs ? `${base}?${qs}` : base;

    const response = await transport(url, {
      method: "POST",
      headers,
      body: toBodyBytes(pdfBytes),
      ...(signal ? { signal } : {}),
    });

    if (!response.ok) {
      await this.throwResponseError(response, "SupaCloud PDF byte page render failed");
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      bytes,
      contentType: response.headers.get("content-type") || "image/webp",
      pageCount: parsePositiveHeaderInt(response.headers.get("x-pdf-page-count")),
      etag: response.headers.get("etag"),
      cacheStatus: response.headers.get("x-supacloud-transform-cache"),
      engine: response.headers.get("x-image-engine"),
      status: response.status,
      notModified: false,
    };
  }

  async renderBytesPages(
    pdfBytes: Uint8Array | ArrayBuffer,
    pages: string | readonly number[],
    options: Omit<SupaCloudPdfRenderOptions, "page"> & SupaCloudPdfRequestOptions = {},
  ): Promise<SupaCloudPdfBatchResult> {
    const signal = options.signal;
    signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = "application/pdf";

    const pagesSpec = Array.isArray(pages) ? pages.join(",") : String(pages);
    const params = buildPdfRenderQuery({ ...options, page: undefined });
    params.set("pages", pagesSpec);
    const url = `${this.managementBaseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/storage/transform/pdf/pages?${params.toString()}`;

    const response = await transport(url, {
      method: "POST",
      headers,
      body: toBodyBytes(pdfBytes),
      ...(signal ? { signal } : {}),
    });

    if (!response.ok) {
      await this.throwResponseError(response, "SupaCloud PDF batch render failed");
    }

    const raw = (await response.json()) as {
      total_pages: number;
      dpi: number;
      content_type: string;
      pages: Array<{
        page: number;
        content_type: string;
        byte_length: number;
        data_base64: string;
      }>;
    };

    return {
      totalPages: raw.total_pages,
      dpi: raw.dpi,
      contentType: raw.content_type,
      pages: raw.pages.map((item) => ({
        page: item.page,
        contentType: item.content_type,
        byteLength: item.byte_length,
        dataBase64: item.data_base64,
        bytes: decodeBase64(item.data_base64),
      })),
    };
  }

  async createSignedPageUrl(
    bucket: string,
    path: string,
    expiresIn: number,
    options: SupaCloudPdfRenderOptions & SupaCloudPdfRequestOptions = {},
  ): Promise<{ signedUrl: string; expiresAt: number }> {
    const signal = options.signal;
    signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = "application/json";
    const { signal: _s, transport: _t, ...renderOptions } = options;

    const response = await transport(
      `${this.storageBaseUrl}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          expiresIn,
          renderType: "pdf",
          transform: Object.fromEntries(buildPdfRenderQuery(renderOptions).entries()),
        }),
        ...(signal ? { signal } : {}),
      },
    );
    if (!response.ok) {
      await this.throwResponseError(response, "Signed PDF URL creation failed");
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

  async createSignedDocumentUrls(
    bucket: string,
    path: string,
    expiresIn: number,
    options: Omit<SupaCloudPdfRenderOptions, "page"> & SupaCloudPdfRequestOptions = {},
  ): Promise<{
    token: string;
    expiresAt: number;
    getPageUrl: (page: number) => string;
    getPagesUrl: (pages: string | readonly number[]) => string;
    getMetaUrl: () => string;
  }> {
    const signal = options.signal;
    signal?.throwIfAborted();
    const transport = options.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);
    const headers = await this.resolveAuthHeaders(true);
    headers["content-type"] = "application/json";
    const { signal: _s, transport: _t, ...renderOptions } = options;

    const response = await transport(
      `${this.storageBaseUrl}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodeObjectPath(path)}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          expiresIn,
          renderType: "pdf",
          scope: "pdf",
          transform: Object.fromEntries(buildPdfRenderQuery(renderOptions).entries()),
        }),
        ...(signal ? { signal } : {}),
      },
    );
    if (!response.ok) {
      await this.throwResponseError(response, "Scoped PDF signed URL creation failed");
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
      getPageUrl: (page: number) => {
        const params = buildPdfRenderQuery({ ...renderOptions, page });
        params.set("token", token);
        params.set("expiresAt", String(expiresAt));
        params.set("scope", "pdf");
        return `${this.storageBaseUrl}/storage/v1/render/pdf/sign/${encodedBucket}/${encodedPath}?${params.toString()}`;
      },
      getPagesUrl: (pages: string | readonly number[]) => {
        const params = buildPdfRenderQuery({ ...renderOptions, page: undefined });
        params.set("pages", Array.isArray(pages) ? pages.join(",") : String(pages));
        params.set("token", token);
        params.set("expiresAt", String(expiresAt));
        params.set("scope", "pdf");
        return `${this.storageBaseUrl}/storage/v1/render/pdf/pages/sign/${encodedBucket}/${encodedPath}?${params.toString()}`;
      },
      getMetaUrl: () => {
        const params = buildPdfRenderQuery({ ...renderOptions, page: undefined });
        params.set("token", token);
        params.set("expiresAt", String(expiresAt));
        params.set("scope", "pdf");
        return `${this.storageBaseUrl}/storage/v1/render/pdf/meta/sign/${encodedBucket}/${encodedPath}?${params.toString()}`;
      },
    };
  }
}
