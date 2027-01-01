import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudMeteringClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudMeteringRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudMeteringClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudMeteringClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT",
    body?: unknown,
    requestOptions?: SupaCloudMeteringRequestOptions,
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
      throw new Error("SupaCloudMeteringClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/metering${subpath}`;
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
        : `SupaCloud metering request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }
    return parsed as T;
  }

  listPlans(options?: SupaCloudMeteringRequestOptions): Promise<{ project_ref: string; plans: unknown[] }> {
    return this.request("/plans", "GET", undefined, options);
  }

  upsertPlan(
    planKey: string,
    input: { name: string; entitlements: Record<string, Record<string, unknown>> },
    options?: SupaCloudMeteringRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/plans/${encodeURIComponent(planKey)}`, "PUT", input, options);
  }

  assignSubjectPlan(
    subjectId: string,
    input: { plan_key: string; overrides?: Record<string, Record<string, unknown>> },
    options?: SupaCloudMeteringRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/subjects/${encodeURIComponent(subjectId)}/plan`, "PUT", input, options);
  }

  getSubjectUsage(
    subjectId: string,
    options?: SupaCloudMeteringRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/subjects/${encodeURIComponent(subjectId)}/usage`, "GET", undefined, options);
  }

  recordEvent(
    input: {
      subject_id: string;
      feature_key: string;
      quantity: number;
      idempotency_key?: string;
      metadata?: Record<string, unknown>;
    },
    options?: SupaCloudMeteringRequestOptions,
  ): Promise<{ id: string; idempotent_replay: boolean; quantity: number }> {
    return this.request("/events", "POST", input, options);
  }

  checkEntitlement(
    input: { subject_id: string; feature_key: string; quantity?: number },
    options?: SupaCloudMeteringRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/check", "POST", input, options);
  }

  consumeEntitlement(
    input: {
      subject_id: string;
      feature_key: string;
      quantity?: number;
      idempotency_key?: string;
      metadata?: Record<string, unknown>;
    },
    options?: SupaCloudMeteringRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/consume", "POST", input, options);
  }
}
