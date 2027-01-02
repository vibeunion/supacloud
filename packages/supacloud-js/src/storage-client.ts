import type { FetchTransport } from "./bounded-rpc-fetch.js";
import { MiniProgramHeaders } from "./miniprogram/fetch.js";
import { resolveFetchTransport } from "./runtime-compat.js";

export class StorageError extends Error {
  readonly status: number | undefined;
  readonly statusCode: string | undefined;

  constructor(message: string, status?: number, statusCode?: string) {
    super(message);
    this.name = "StorageError";
    this.status = status;
    this.statusCode = statusCode;
  }
}

export interface StorageBucket {
  id: string;
  name: string;
  owner: string;
  public: boolean;
  created_at: string;
  updated_at: string;
  file_size_limit?: number | null;
  allowed_mime_types?: string[] | null;
}

export interface StorageFileObject {
  name: string;
  id: string | null;
  updated_at: string | null;
  created_at: string | null;
  last_accessed_at: string | null;
  metadata: Record<string, unknown> | null;
}

export interface StorageFileUploadOptions {
  cacheControl?: string;
  contentType?: string;
  upsert?: boolean;
  duplex?: string;
  metadata?: Record<string, unknown>;
  headers?: Record<string, string>;
}

export interface StorageTransformOptions {
  width?: number;
  height?: number;
  resize?: "cover" | "contain" | "fill";
  quality?: number;
  format?: "origin";
}

export interface StorageResumableUploadOptions extends StorageFileUploadOptions {
  chunkSize?: number;
  onProgress?: (bytesUploaded: number, bytesTotal: number) => void;
  retryDelays?: number[];
  signal?: AbortSignal;
}

export interface StorageListOptions {
  limit?: number;
  offset?: number;
  sortBy?: { column?: string; order?: string };
  search?: string;
}

export type StorageResult<T> =
  | { data: T; error: null }
  | { data: null; error: StorageError };

function applyTransformOptions(urlObj: URL, transform?: StorageTransformOptions): void {
  if (!transform) return;
  if (transform.width !== undefined) urlObj.searchParams.set("width", String(transform.width));
  if (transform.height !== undefined) urlObj.searchParams.set("height", String(transform.height));
  if (transform.resize !== undefined) urlObj.searchParams.set("resize", transform.resize);
  if (transform.quality !== undefined) urlObj.searchParams.set("quality", String(transform.quality));
  if (transform.format !== undefined) urlObj.searchParams.set("format", transform.format);
}

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  if (typeof btoa === "function") return btoa(binary);
  return Buffer.from(bytes).toString("base64");
}

function toUint8Array(fileBody: Blob | ArrayBuffer | ArrayBufferView): Promise<Uint8Array> {
  if (fileBody instanceof Uint8Array) return Promise.resolve(fileBody);
  if (ArrayBuffer.isView(fileBody)) {
    return Promise.resolve(
      new Uint8Array(fileBody.buffer.slice(fileBody.byteOffset, fileBody.byteOffset + fileBody.byteLength)),
    );
  }
  if (fileBody instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(fileBody));
  return fileBody.arrayBuffer().then((buf) => new Uint8Array(buf));
}

function encodeStoragePath(path: string): string {
  return path
    .replace(/^\/+/, "")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function parseStorageError(response: Response): Promise<StorageError> {
  try {
    const body = (await response.json()) as Record<string, unknown>;
    const msg =
      typeof body["message"] === "string"
        ? body["message"]
        : typeof body["error"] === "string"
          ? body["error"]
          : `Storage HTTP ${response.status}`;
    const statusCode =
      typeof body["statusCode"] === "string"
        ? body["statusCode"]
        : String(response.status);
    return new StorageError(msg, response.status, statusCode);
  } catch {
    return new StorageError(`Storage HTTP ${response.status}`, response.status, String(response.status));
  }
}

export class SupaCloudStorageBucketApi {
  constructor(
    public readonly baseUrl: string,
    public readonly bucketId: string,
    public readonly fetchImpl: FetchTransport,
    public readonly buildHeaders: (extra?: Record<string, string>) => Promise<Record<string, string>>,
  ) {}

  async upload(
    path: string,
    fileBody: BodyInit | ArrayBufferView,
    options: StorageFileUploadOptions = {},
  ): Promise<StorageResult<{ id: string; path: string; fullPath: string }>> {
    return this.uploadOrUpdate("POST", path, fileBody, options);
  }

  async update(
    path: string,
    fileBody: BodyInit | ArrayBufferView,
    options: StorageFileUploadOptions = {},
  ): Promise<StorageResult<{ id: string; path: string; fullPath: string }>> {
    return this.uploadOrUpdate("PUT", path, fileBody, options);
  }

  public async uploadOrUpdate(
    method: "POST" | "PUT",
    path: string,
    fileBody: BodyInit | ArrayBufferView,
    options: StorageFileUploadOptions,
  ): Promise<StorageResult<{ id: string; path: string; fullPath: string }>> {
    try {
      const cleanPath = path.replace(/^\/+/, "");
      const headers = await this.buildHeaders({
        "cache-control": `max-age=${options.cacheControl ?? "3600"}`,
        ...(options.contentType ? { "content-type": options.contentType } : {}),
        ...(options.upsert ? { "x-upsert": "true" } : {}),
        ...(options.headers ?? {}),
      });
      let body: BodyInit;
      if (ArrayBuffer.isView(fileBody)) {
        const copy = new Uint8Array(fileBody.byteLength);
        copy.set(new Uint8Array(fileBody.buffer, fileBody.byteOffset, fileBody.byteLength));
        body = copy.buffer;
      } else {
        body = fileBody;
      }
      const url = `${this.baseUrl}/object/${encodeURIComponent(this.bucketId)}/${encodeStoragePath(cleanPath)}`;
      const res = await this.fetchImpl(url, { method, headers, body });
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      const payload = (await res.json()) as Record<string, unknown>;
      return {
        data: {
          id: typeof payload["Id"] === "string" ? payload["Id"] : typeof payload["id"] === "string" ? payload["id"] : "",
          path: cleanPath,
          fullPath: typeof payload["Key"] === "string" ? payload["Key"] : `${this.bucketId}/${cleanPath}`,
        },
        error: null,
      };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async download(path: string): Promise<StorageResult<Blob>> {
    try {
      const headers = await this.buildHeaders();
      const url = `${this.baseUrl}/object/${encodeURIComponent(this.bucketId)}/${encodeStoragePath(path)}`;
      const res = await this.fetchImpl(url, { method: "GET", headers });
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      if (typeof res.blob === "function") {
        return { data: await res.blob(), error: null };
      }
      const buf = await res.arrayBuffer();
      return {
        data: new Blob([buf], { type: res.headers.get("content-type") ?? "application/octet-stream" }),
        error: null,
      };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async list(
    path = "",
    options: StorageListOptions = {},
  ): Promise<StorageResult<StorageFileObject[]>> {
    try {
      const headers = await this.buildHeaders({ "content-type": "application/json" });
      const res = await this.fetchImpl(
        `${this.baseUrl}/object/list/${encodeURIComponent(this.bucketId)}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            prefix: path,
            limit: options.limit ?? 100,
            offset: options.offset ?? 0,
            sortBy: options.sortBy ?? { column: "name", order: "asc" },
            ...(options.search ? { search: options.search } : {}),
          }),
        },
      );
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      return { data: (await res.json()) as StorageFileObject[], error: null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async remove(paths: string[]): Promise<StorageResult<StorageFileObject[]>> {
    try {
      const headers = await this.buildHeaders({ "content-type": "application/json" });
      const res = await this.fetchImpl(
        `${this.baseUrl}/object/${encodeURIComponent(this.bucketId)}`,
        {
          method: "DELETE",
          headers,
          body: JSON.stringify({ prefixes: paths }),
        },
      );
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      return { data: (await res.json()) as StorageFileObject[], error: null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async move(fromPath: string, toPath: string): Promise<StorageResult<{ message: string }>> {
    try {
      const headers = await this.buildHeaders({ "content-type": "application/json" });
      const res = await this.fetchImpl(`${this.baseUrl}/object/move`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          bucketId: this.bucketId,
          sourceKey: fromPath,
          destinationKey: toPath,
        }),
      });
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      return { data: (await res.json()) as { message: string }, error: null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async copy(fromPath: string, toPath: string): Promise<StorageResult<{ path: string }>> {
    try {
      const headers = await this.buildHeaders({ "content-type": "application/json" });
      const res = await this.fetchImpl(`${this.baseUrl}/object/copy`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          bucketId: this.bucketId,
          sourceKey: fromPath,
          destinationKey: toPath,
        }),
      });
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      const body = (await res.json()) as { Key?: string };
      return { data: { path: body.Key ?? `${this.bucketId}/${toPath}` }, error: null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async createSignedUrl(
    path: string,
    expiresIn: number,
    options?: { download?: string | boolean; transform?: StorageTransformOptions },
  ): Promise<StorageResult<{ signedUrl: string }>> {
    try {
      const headers = await this.buildHeaders({ "content-type": "application/json" });
      const res = await this.fetchImpl(
        `${this.baseUrl}/object/sign/${encodeURIComponent(this.bucketId)}/${encodeStoragePath(path)}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            expiresIn,
            ...(options?.transform ? { transform: options.transform } : {}),
          }),
        },
      );
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      const body = (await res.json()) as { signedURL?: string; signedUrl?: string };
      const rawSigned = body.signedURL ?? body.signedUrl ?? "";
      const normalizedSigned = rawSigned.startsWith("http")
        ? rawSigned
        : `${this.baseUrl}${rawSigned.startsWith("/") ? "" : "/"}${rawSigned}`;
      const urlObj = new URL(
        options?.transform
          ? normalizedSigned.replace("/object/sign/", "/render/image/sign/")
          : normalizedSigned,
      );
      applyTransformOptions(urlObj, options?.transform);
      if (options?.download) {
        urlObj.searchParams.set(
          "download",
          typeof options.download === "string" ? options.download : "",
        );
      }
      return { data: { signedUrl: urlObj.toString() }, error: null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async createSignedUploadUrl(
    path: string,
    options?: { upsert?: boolean },
  ): Promise<StorageResult<{ signedUrl: string; token: string; path: string }>> {
    try {
      const cleanPath = path.replace(/^\/+/, "");
      const headers = await this.buildHeaders({
        ...(options?.upsert ? { "x-upsert": "true" } : {}),
      });
      const res = await this.fetchImpl(
        `${this.baseUrl}/object/upload/sign/${encodeURIComponent(this.bucketId)}/${encodeStoragePath(cleanPath)}`,
        { method: "POST", headers },
      );
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      const body = (await res.json()) as { url?: string; signedURL?: string; signedUrl?: string; token?: string };
      const raw = body.url ?? body.signedURL ?? body.signedUrl ?? "";
      const fullUrl = raw.startsWith("http")
        ? raw
        : `${this.baseUrl}${raw.startsWith("/") ? "" : "/"}${raw}`;
      const parsed = new URL(fullUrl);
      const token = body.token ?? parsed.searchParams.get("token") ?? "";
      return {
        data: { signedUrl: parsed.toString(), token, path: cleanPath },
        error: null,
      };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async uploadToSignedUrl(
    path: string,
    token: string,
    fileBody: BodyInit | ArrayBufferView,
    options: StorageFileUploadOptions = {},
  ): Promise<StorageResult<{ path: string; fullPath: string }>> {
    try {
      const cleanPath = path.replace(/^\/+/, "");
      const headers = await this.buildHeaders({
        "cache-control": `max-age=${options.cacheControl ?? "3600"}`,
        ...(options.contentType ? { "content-type": options.contentType } : {}),
        ...(options.upsert ? { "x-upsert": "true" } : {}),
        ...(options.headers ?? {}),
      });
      let body: BodyInit;
      if (ArrayBuffer.isView(fileBody)) {
        const copy = new Uint8Array(fileBody.byteLength);
        copy.set(new Uint8Array(fileBody.buffer, fileBody.byteOffset, fileBody.byteLength));
        body = copy.buffer;
      } else {
        body = fileBody;
      }
      const target = new URL(
        `${this.baseUrl}/object/upload/sign/${encodeURIComponent(this.bucketId)}/${encodeStoragePath(cleanPath)}`,
      );
      target.searchParams.set("token", token);
      const res = await this.fetchImpl(target.toString(), { method: "PUT", headers, body });
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return {
        data: {
          path: cleanPath,
          fullPath: typeof payload["Key"] === "string" ? payload["Key"] : `${this.bucketId}/${cleanPath}`,
        },
        error: null,
      };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async uploadResumable(
    path: string,
    fileBody: Blob | ArrayBuffer | ArrayBufferView,
    options: StorageResumableUploadOptions = {},
  ): Promise<StorageResult<{ path: string; fullPath: string; uploadUrl: string }>> {
    try {
      const cleanPath = path.replace(/^\/+/, "");
      const bytes = await toUint8Array(fileBody);
      const totalBytes = bytes.byteLength;
      const chunkSize = Math.max(1024, options.chunkSize ?? 6 * 1024 * 1024);
      const contentType =
        options.contentType ??
        (typeof Blob === "function" && fileBody instanceof Blob && fileBody.type
          ? fileBody.type
          : "application/octet-stream");
      const metaEntries = [
        `bucketName ${encodeBase64Utf8(this.bucketId)}`,
        `objectName ${encodeBase64Utf8(cleanPath)}`,
        `contentType ${encodeBase64Utf8(contentType)}`,
        `cacheControl ${encodeBase64Utf8(options.cacheControl ?? "3600")}`,
      ];
      if (options.metadata) {
        for (const [k, v] of Object.entries(options.metadata)) {
          if (v !== undefined) {
            metaEntries.push(`${k} ${encodeBase64Utf8(String(v))}`);
          }
        }
      }

      const createHeaders = await this.buildHeaders({
        "tus-resumable": "1.0.0",
        "upload-length": String(totalBytes),
        "upload-metadata": metaEntries.join(","),
        ...(options.upsert ? { "x-upsert": "true" } : {}),
        ...(options.headers ?? {}),
      });
      const createRes = await this.fetchImpl(`${this.baseUrl}/upload/resumable`, {
        method: "POST",
        headers: createHeaders,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!createRes.ok) {
        return { data: null, error: await parseStorageError(createRes) };
      }
      const rawLocation = createRes.headers.get("location") ?? "";
      if (!rawLocation) {
        return {
          data: null,
          error: new StorageError("TUS resumable upload response missing Location header", createRes.status),
        };
      }
      const uploadUrl = rawLocation.startsWith("http")
        ? rawLocation
        : `${new URL(this.baseUrl).origin}${rawLocation.startsWith("/") ? "" : "/"}${rawLocation}`;

      let offset = 0;
      if (totalBytes === 0) {
        options.onProgress?.(0, 0);
      }
      while (offset < totalBytes) {
        const end = Math.min(offset + chunkSize, totalBytes);
        const chunk = bytes.slice(offset, end);
        const patchHeaders = await this.buildHeaders({
          "tus-resumable": "1.0.0",
          "upload-offset": String(offset),
          "content-type": "application/offset+octet-stream",
          ...(options.headers ?? {}),
        });
        const patchRes = await this.fetchImpl(uploadUrl, {
          method: "PATCH",
          headers: patchHeaders,
          body: chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!patchRes.ok) {
          return { data: null, error: await parseStorageError(patchRes) };
        }
        const serverOffsetRaw = patchRes.headers.get("upload-offset");
        const parsedOffset = serverOffsetRaw !== null ? Number(serverOffsetRaw) : NaN;
        offset = Number.isFinite(parsedOffset) && parsedOffset >= end ? parsedOffset : end;
        options.onProgress?.(Math.min(offset, totalBytes), totalBytes);
      }

      return {
        data: {
          path: cleanPath,
          fullPath: `${this.bucketId}/${cleanPath}`,
          uploadUrl,
        },
        error: null,
      };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async createSignedUrls(
    paths: string[],
    expiresIn: number,
  ): Promise<StorageResult<Array<{ error: string | null; path: string | null; signedUrl: string }>>> {
    try {
      const headers = await this.buildHeaders({ "content-type": "application/json" });
      const res = await this.fetchImpl(
        `${this.baseUrl}/object/sign/${encodeURIComponent(this.bucketId)}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ expiresIn, paths }),
        },
      );
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      const rows = (await res.json()) as Array<{
        error: string | null;
        path: string | null;
        signedURL?: string;
        signedUrl?: string;
      }>;
      return {
        data: rows.map((row) => {
          const raw = row.signedURL ?? row.signedUrl ?? "";
          return {
            error: row.error,
            path: row.path,
            signedUrl: raw
              ? raw.startsWith("http")
                ? raw
                : `${this.baseUrl}${raw.startsWith("/") ? "" : "/"}${raw}`
              : "",
          };
        }),
        error: null,
      };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  getPublicUrl(
    path: string,
    options?: { download?: string | boolean; transform?: StorageTransformOptions },
  ): { data: { publicUrl: string } } {
    const prefix = options?.transform ? "/render/image/public" : "/object/public";
    const urlObj = new URL(
      `${this.baseUrl}${prefix}/${encodeURIComponent(this.bucketId)}/${encodeStoragePath(path)}`,
    );
    applyTransformOptions(urlObj, options?.transform);
    if (options?.download) {
      urlObj.searchParams.set(
        "download",
        typeof options.download === "string" ? options.download : "",
      );
    }
    return { data: { publicUrl: urlObj.toString() } };
  }
}

export interface SupaCloudStorageClientOptions {
  url: string;
  headers?: Record<string, string>;
  fetch?: FetchTransport;
  getAuthHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
}

export class SupaCloudStorageClient {
  public readonly baseUrl: string;
  public readonly baseHeaders: Record<string, string>;
  public readonly fetchImpl: FetchTransport;
  public readonly getAuthHeaders:
    | (() => Promise<Record<string, string>> | Record<string, string>)
    | undefined;

  constructor(options: SupaCloudStorageClientOptions) {
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.baseHeaders = { ...(options.headers ?? {}) };
    this.fetchImpl = resolveFetchTransport(options.fetch);
    this.getAuthHeaders = options.getAuthHeaders;
  }

  public async buildHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
    const dynamicHeaders = this.getAuthHeaders ? await this.getAuthHeaders() : {};
    const bag = new MiniProgramHeaders(this.baseHeaders);
    for (const [k, v] of Object.entries(dynamicHeaders)) bag.set(k, v);
    if (extra) {
      for (const [k, v] of Object.entries(extra)) bag.set(k, v);
    }
    return bag.toRecord();
  }

  from(bucketId: string): SupaCloudStorageBucketApi {
    return new SupaCloudStorageBucketApi(
      this.baseUrl,
      bucketId,
      this.fetchImpl,
      (extra) => this.buildHeaders(extra),
    );
  }

  async listBuckets(): Promise<StorageResult<StorageBucket[]>> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/bucket`, {
        method: "GET",
        headers: await this.buildHeaders(),
      });
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      return { data: (await res.json()) as StorageBucket[], error: null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async getBucket(id: string): Promise<StorageResult<StorageBucket>> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/bucket/${encodeURIComponent(id)}`, {
        method: "GET",
        headers: await this.buildHeaders(),
      });
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      return { data: (await res.json()) as StorageBucket, error: null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async createBucket(
    id: string,
    options: { public?: boolean; fileSizeLimit?: number | string | null; allowedMimeTypes?: string[] | null } = {},
  ): Promise<StorageResult<{ name: string }>> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/bucket`, {
        method: "POST",
        headers: await this.buildHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          id,
          name: id,
          public: options.public ?? false,
          ...(options.fileSizeLimit !== undefined ? { file_size_limit: options.fileSizeLimit } : {}),
          ...(options.allowedMimeTypes !== undefined ? { allowed_mime_types: options.allowedMimeTypes } : {}),
        }),
      });
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      return { data: (await res.json()) as { name: string }, error: null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async updateBucket(
    id: string,
    options: { public: boolean; fileSizeLimit?: number | string | null; allowedMimeTypes?: string[] | null },
  ): Promise<StorageResult<{ message: string }>> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/bucket/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: await this.buildHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          id,
          name: id,
          public: options.public,
          ...(options.fileSizeLimit !== undefined ? { file_size_limit: options.fileSizeLimit } : {}),
          ...(options.allowedMimeTypes !== undefined ? { allowed_mime_types: options.allowedMimeTypes } : {}),
        }),
      });
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      return { data: (await res.json()) as { message: string }, error: null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async emptyBucket(id: string): Promise<StorageResult<{ message: string }>> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/bucket/${encodeURIComponent(id)}/empty`, {
        method: "POST",
        headers: await this.buildHeaders({ "content-type": "application/json" }),
        body: "{}",
      });
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      return { data: (await res.json()) as { message: string }, error: null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async deleteBucket(id: string): Promise<StorageResult<{ message: string }>> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/bucket/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: await this.buildHeaders(),
      });
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      return { data: (await res.json()) as { message: string }, error: null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof StorageError ? err : new StorageError(err instanceof Error ? err.message : String(err)),
      };
    }
  }
}
