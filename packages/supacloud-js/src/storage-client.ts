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

export interface StorageListOptions {
  limit?: number;
  offset?: number;
  sortBy?: { column?: string; order?: string };
  search?: string;
}

export type StorageResult<T> =
  | { data: T; error: null }
  | { data: null; error: StorageError };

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
    private readonly baseUrl: string,
    private readonly bucketId: string,
    private readonly fetchImpl: FetchTransport,
    private readonly buildHeaders: (extra?: Record<string, string>) => Promise<Record<string, string>>,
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

  private async uploadOrUpdate(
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
    options?: { download?: string | boolean },
  ): Promise<StorageResult<{ signedUrl: string }>> {
    try {
      const headers = await this.buildHeaders({ "content-type": "application/json" });
      const res = await this.fetchImpl(
        `${this.baseUrl}/object/sign/${encodeURIComponent(this.bucketId)}/${encodeStoragePath(path)}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ expiresIn }),
        },
      );
      if (!res.ok) return { data: null, error: await parseStorageError(res) };
      const body = (await res.json()) as { signedURL?: string; signedUrl?: string };
      const rawSigned = body.signedURL ?? body.signedUrl ?? "";
      const urlObj = new URL(rawSigned.startsWith("http") ? rawSigned : `${this.baseUrl}${rawSigned.startsWith("/") ? "" : "/"}${rawSigned}`);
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
    options?: { download?: string | boolean },
  ): { data: { publicUrl: string } } {
    const urlObj = new URL(
      `${this.baseUrl}/object/public/${encodeURIComponent(this.bucketId)}/${encodeStoragePath(path)}`,
    );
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
  private readonly baseUrl: string;
  private readonly baseHeaders: Record<string, string>;
  private readonly fetchImpl: FetchTransport;
  private readonly getAuthHeaders:
    | (() => Promise<Record<string, string>> | Record<string, string>)
    | undefined;

  constructor(options: SupaCloudStorageClientOptions) {
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.baseHeaders = { ...(options.headers ?? {}) };
    this.fetchImpl = resolveFetchTransport(options.fetch);
    this.getAuthHeaders = options.getAuthHeaders;
  }

  private async buildHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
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
