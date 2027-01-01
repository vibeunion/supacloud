import { SupaCloudApiError } from "../api-error.js";
import { createAbortError, throwIfAborted } from "../runtime-compat.js";
import {
  resolveMiniProgramHost,
  type MiniProgramDownloadProgressEvent,
  type MiniProgramHostLike,
  type MiniProgramUploadProgressEvent,
} from "./types.js";

function encodeStoragePath(path: string): string {
  return path
    .replace(/^\/+/, "")
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export interface MiniProgramStorageTransferContext {
  /** Base project/storage origin (`https://api.example.com`). */
  projectUrl: string;
  /** Project publishable key (`sb_publishable_*`) or anon key. */
  apikey?: string;
  /** SupaCloud `projectRef` sent as `x-supacloud-project-ref`. */
  projectRef?: string;
  /** Resolves the current user's RLS Bearer JWT. */
  getAccessToken?: () => Promise<string | null> | string | null;
  /** Mini-Program host (`wx` / `uni` / `Taro`). */
  host?: MiniProgramHostLike;
}

export interface UploadMiniProgramFileOptions extends MiniProgramStorageTransferContext {
  bucket: string;
  path: string;
  /** Local temporary file path from `wx.chooseMedia` / `wx.chooseMessageFile` (`wxfile://...`). */
  filePath: string;
  /** Overwrite an existing object when `true` (`x-upsert: true`). Defaults to `false`. */
  upsert?: boolean;
  /** Optional `Cache-Control` max-age seconds. Defaults to `"3600"`. */
  cacheControl?: string;
  /** Optional explicit MIME content-type hint forwarded in form metadata. */
  contentType?: string;
  /** Multipart field name expected by Storage endpoint. Defaults to `"file"`. */
  fieldName?: string;
  /** Additional form fields or custom object metadata. */
  formData?: Record<string, string>;
  /** Extra HTTP headers merged onto `wx.uploadFile`. */
  headers?: Record<string, string>;
  /** Upload timeout in milliseconds. Defaults to `60000`. */
  timeoutMs?: number;
  /** Live upload progress callback (`0..100`). */
  onProgress?: (event: MiniProgramUploadProgressEvent) => void;
  /** Cancellation signal wired directly to `UploadTask.abort()`. */
  signal?: AbortSignal;
}

export interface UploadMiniProgramFileResult {
  bucket: string;
  path: string;
  key: string;
  id?: string;
  status: number;
  raw: Record<string, unknown>;
}

export interface DownloadMiniProgramFileOptions extends MiniProgramStorageTransferContext {
  /** Direct full URL (e.g. signed PDF/image render URL) OR omitted when `bucket` + `path` are set. */
  url?: string;
  bucket?: string;
  path?: string;
  /** Storage visibility mode when `bucket` + `path` are used. Defaults to `"authenticated"`. */
  access?: "authenticated" | "public";
  /** Optional destination local path (`wx.env.USER_DATA_PATH + '/...'`). */
  filePath?: string;
  /** Extra HTTP headers merged onto `wx.downloadFile`. */
  headers?: Record<string, string>;
  /** Download timeout in milliseconds. Defaults to `60000`. */
  timeoutMs?: number;
  /** Live download progress callback (`0..100`). */
  onProgress?: (event: MiniProgramDownloadProgressEvent) => void;
  /** Cancellation signal wired directly to `DownloadTask.abort()`. */
  signal?: AbortSignal;
}

export interface DownloadMiniProgramFileResult {
  tempFilePath: string;
  filePath?: string;
  status: number;
  headers: Record<string, string>;
}

async function buildStorageAuthHeaders(
  ctx: MiniProgramStorageTransferContext,
  extra?: Record<string, string>,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (ctx.projectRef?.trim() && !headers["x-supacloud-project-ref"]) {
    headers["x-supacloud-project-ref"] = ctx.projectRef.trim();
  }
  if (ctx.apikey?.trim() && !headers["apikey"]) {
    headers["apikey"] = ctx.apikey.trim();
  }
  if (!headers["authorization"] && !headers["Authorization"]) {
    const token = ctx.getAccessToken ? await ctx.getAccessToken() : null;
    if (token) {
      headers["authorization"] = `Bearer ${token}`;
    } else if (ctx.apikey?.trim()) {
      headers["authorization"] = `Bearer ${ctx.apikey.trim()}`;
    }
  }
  return headers;
}

/**
 * Streams a Mini-Program local file (`wxfile://...`) directly to SupaCloud Storage
 * `/storage/v1/object/{bucket}/{path}` via `wx.uploadFile` without buffering into JS memory.
 */
export async function uploadMiniProgramFile(
  options: UploadMiniProgramFileOptions,
): Promise<UploadMiniProgramFileResult> {
  const host = resolveMiniProgramHost(options.host);
  if (typeof host.uploadFile !== "function") {
    throw new Error("Mini-Program host does not implement uploadFile(options)");
  }
  throwIfAborted(options.signal);

  const cleanBase = options.projectUrl.trim().replace(/\/+$/, "");
  const cleanPath = encodeStoragePath(options.path);
  if (!options.bucket.trim() || !cleanPath || !options.filePath.trim()) {
    throw new TypeError("uploadMiniProgramFile requires non-empty bucket, path, and filePath");
  }

  const headers = await buildStorageAuthHeaders(options, options.headers);
  if (options.upsert) {
    headers["x-upsert"] = "true";
  }
  if (options.cacheControl) {
    headers["cache-control"] = `max-age=${options.cacheControl}`;
  }
  throwIfAborted(options.signal);

  const formData: Record<string, string> = {
    cacheControl: options.cacheControl ?? "3600",
    ...(options.contentType ? { contentType: options.contentType } : {}),
    ...(options.formData ?? {}),
  };
  const targetUrl = `${cleanBase}/storage/v1/object/${encodeURIComponent(options.bucket)}/${cleanPath}`;

  return await new Promise<UploadMiniProgramFileResult>((resolve, reject) => {
    let settled = false;
    let task: ReturnType<NonNullable<MiniProgramHostLike["uploadFile"]>> = undefined;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      try {
        task?.abort();
      } catch {
        // ignore abort race
      }
      reject(options.signal?.reason ?? createAbortError("Upload aborted"));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => options.signal?.removeEventListener("abort", onAbort);

    task = host.uploadFile!({
      url: targetUrl,
      filePath: options.filePath,
      name: options.fieldName ?? "file",
      header: headers,
      formData,
      timeout: options.timeoutMs ?? 60_000,
      success: (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        let parsed: unknown = {};
        if (typeof res.data === "string" && res.data.trim()) {
          try {
            parsed = JSON.parse(res.data);
          } catch {
            parsed = { message: res.data };
          }
        }
        const record =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const msg =
            (typeof record["message"] === "string" && record["message"]) ||
            (typeof record["error"] === "string" && record["error"]) ||
            `Mini-Program file upload failed (${res.statusCode})`;
          reject(new SupaCloudApiError(msg, res.statusCode, parsed));
          return;
        }
        const key =
          typeof record["Key"] === "string"
            ? record["Key"]
            : typeof record["key"] === "string"
              ? record["key"]
              : `${options.bucket}/${options.path.replace(/^\/+/, "")}`;
        resolve({
          bucket: options.bucket,
          path: options.path.replace(/^\/+/, ""),
          key,
          ...(typeof record["Id"] === "string"
            ? { id: record["Id"] }
            : typeof record["id"] === "string"
              ? { id: record["id"] }
              : {}),
          status: res.statusCode,
          raw: record,
        });
      },
      fail: (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const errMsg = err?.errMsg ?? "Mini-Program uploadFile failed";
        if (options.signal?.aborted || errMsg.toLowerCase().includes("abort")) {
          reject(options.signal?.reason ?? createAbortError(errMsg));
          return;
        }
        reject(new Error(`Mini-Program uploadFile failed: ${errMsg}`));
      },
    });

    if (options.onProgress && task && typeof task.onProgressUpdate === "function") {
      task.onProgressUpdate(options.onProgress);
    }
    if (options.signal?.aborted) {
      onAbort();
    }
  });
}

/**
 * Downloads a SupaCloud Storage object or rendered PDF/image URL directly to a Mini-Program
 * local temporary file (`tempFilePath`, ready for `wx.openDocument` or `wx.previewImage`).
 */
export async function downloadMiniProgramFile(
  options: DownloadMiniProgramFileOptions,
): Promise<DownloadMiniProgramFileResult> {
  const host = resolveMiniProgramHost(options.host);
  if (typeof host.downloadFile !== "function") {
    throw new Error("Mini-Program host does not implement downloadFile(options)");
  }
  throwIfAborted(options.signal);

  const cleanBase = options.projectUrl.trim().replace(/\/+$/, "");
  let targetUrl = options.url?.trim() ?? "";
  const access = options.access ?? "authenticated";
  if (!targetUrl) {
    if (!options.bucket?.trim() || !options.path?.trim()) {
      throw new TypeError("downloadMiniProgramFile requires either url or bucket + path");
    }
    const seg = access === "public" ? "public" : "authenticated";
    targetUrl = `${cleanBase}/storage/v1/object/${seg}/${encodeURIComponent(options.bucket)}/${encodeStoragePath(options.path)}`;
  }

  const headers =
    access === "public" && !options.url
      ? {
          ...(options.projectRef ? { "x-supacloud-project-ref": options.projectRef } : {}),
          ...(options.headers ?? {}),
        }
      : await buildStorageAuthHeaders(options, options.headers);
  throwIfAborted(options.signal);

  return await new Promise<DownloadMiniProgramFileResult>((resolve, reject) => {
    let settled = false;
    let task: ReturnType<NonNullable<MiniProgramHostLike["downloadFile"]>> = undefined;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      try {
        task?.abort();
      } catch {
        // ignore abort race
      }
      reject(options.signal?.reason ?? createAbortError("Download aborted"));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => options.signal?.removeEventListener("abort", onAbort);

    task = host.downloadFile!({
      url: targetUrl,
      header: headers,
      ...(options.filePath ? { filePath: options.filePath } : {}),
      timeout: options.timeoutMs ?? 60_000,
      success: (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(
            new SupaCloudApiError(
              `Mini-Program file download failed (${res.statusCode})`,
              res.statusCode,
              { statusCode: res.statusCode },
            ),
          );
          return;
        }
        resolve({
          tempFilePath: res.tempFilePath,
          ...(res.filePath ? { filePath: res.filePath } : {}),
          status: res.statusCode,
          headers: res.header ?? {},
        });
      },
      fail: (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const errMsg = err?.errMsg ?? "Mini-Program downloadFile failed";
        if (options.signal?.aborted || errMsg.toLowerCase().includes("abort")) {
          reject(options.signal?.reason ?? createAbortError(errMsg));
          return;
        }
        reject(new Error(`Mini-Program downloadFile failed: ${errMsg}`));
      },
    });

    if (options.onProgress && task && typeof task.onProgressUpdate === "function") {
      task.onProgressUpdate(options.onProgress);
    }
    if (options.signal?.aborted) {
      onAbort();
    }
  });
}

export interface MiniProgramStorageHelper {
  upload(
    input: Omit<UploadMiniProgramFileOptions, keyof MiniProgramStorageTransferContext>,
  ): Promise<UploadMiniProgramFileResult>;
  download(
    input: Omit<DownloadMiniProgramFileOptions, keyof MiniProgramStorageTransferContext>,
  ): Promise<DownloadMiniProgramFileResult>;
}

export function createMiniProgramStorageHelper(
  context: MiniProgramStorageTransferContext,
): MiniProgramStorageHelper {
  return {
    upload(input) {
      return uploadMiniProgramFile({ ...context, ...input });
    },
    download(input) {
      return downloadMiniProgramFile({ ...context, ...input });
    },
  };
}
