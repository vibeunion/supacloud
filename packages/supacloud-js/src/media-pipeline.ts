import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export type MediaPipelineOperationType =
  | "scan"
  | "strip_exif"
  | "pdf_preview"
  | "video_poster"
  | "video_transcode"
  | "media_probe"
  | "audio_transcode"
  | "video_hls"
  | "audio_transcribe";

export interface SupaCloudMediaPipelineOperation {
  type: MediaPipelineOperationType;
  target_bucket?: string;
  target_path?: string;
  page?: number;
  dpi?: number;
  width?: number;
  height?: number;
  timestamp_sec?: number;
  format?: "mp4" | "webm" | "webp" | "png" | "jpg";
  audio_format?: "mp3" | "aac" | "opus" | "wav";
  bitrate_kbps?: number;
  sample_rate?: number;
  channels?: number;
  hls_segment_seconds?: number;
  language?: string;
  model?: string;
  search_collection?: string;
}

export interface SupaCloudSubmitMediaJobInput {
  bucket: string;
  path: string;
  declared_content_type?: string;
  operations?: SupaCloudMediaPipelineOperation[];
  idempotency_key?: string;
  process_immediately?: boolean;
}

export interface SupaCloudMediaScanInput {
  bucket?: string;
  path?: string;
  content_base64?: string;
  declared_content_type?: string;
  filename?: string;
}

export interface SupaCloudMediaPipelineClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudMediaPipelineRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudMediaPipelineClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudMediaPipelineClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST",
    body?: unknown,
    requestOptions?: SupaCloudMediaPipelineRequestOptions,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    throwIfAborted(signal);
    const transport = resolveFetchTransport(requestOptions?.transport ?? this.options.transport);

    const headers: Record<string, string> = {};
    if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (!token) throw new Error("No SupaCloud management API access token available.");
      headers["authorization"] = `Bearer ${token}`;
    } else {
      throw new Error("SupaCloudMediaPipelineClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/media-pipeline${subpath}`;
    const response = await transport(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });

    const text = await response.text().catch(() => "");
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // Leave text
    }

    if (!response.ok) {
      const record = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
      const message = typeof record.message === "string"
        ? record.message
        : `SupaCloud media pipeline request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }

    return parsed as T;
  }

  scan(
    input: SupaCloudMediaScanInput,
    options?: SupaCloudMediaPipelineRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/scan", "POST", input, options);
  }

  submitJob(
    input: SupaCloudSubmitMediaJobInput,
    options?: SupaCloudMediaPipelineRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/jobs", "POST", input, options);
  }

  listJobs(
    query?: { limit?: number },
    options?: SupaCloudMediaPipelineRequestOptions,
  ): Promise<{ project_ref: string; jobs: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.request(`/jobs${qs}`, "GET", undefined, options);
  }

  getJob(
    jobId: string,
    options?: SupaCloudMediaPipelineRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/jobs/${encodeURIComponent(jobId)}`, "GET", undefined, options);
  }

  runJob(
    jobId: string,
    options?: SupaCloudMediaPipelineRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/jobs/${encodeURIComponent(jobId)}/run`, "POST", {}, options);
  }
}
