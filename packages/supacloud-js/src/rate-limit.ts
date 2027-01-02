import type { FetchTransport } from "./bounded-rpc-fetch.js";
import { resolveFetchTransport } from "./runtime-compat.js";

export type RateLimitAlgorithm = "fixed_window" | "sliding_window" | "token_bucket";

export type SupaCloudRateLimitCheckInput = {
  algorithm?: RateLimitAlgorithm;
  key: string;
  limit?: number;
  window_ms?: number;
  cost?: number;
  capacity?: number;
  refill_tokens?: number;
  refill_interval_ms?: number;
};

export type SupaCloudRateLimitResult = {
  allowed: boolean;
  limit: number;
  remaining: number;
  reset_at: string;
  retry_after_ms: number;
  backend?: string;
};

export function buildRateLimitHeaders(result: {
  allowed: boolean;
  limit: number;
  remaining: number;
  reset_at?: string;
  retry_after_ms: number;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(result.limit),
    "X-RateLimit-Remaining": String(Math.max(0, result.remaining)),
  };
  if (result.reset_at) {
    headers["X-RateLimit-Reset"] = String(Math.ceil(Date.parse(result.reset_at) / 1000));
  }
  if (!result.allowed) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(result.retry_after_ms / 1000)));
  }
  return headers;
}

export function createRateLimitResponse(
  result: SupaCloudRateLimitResult,
  message = "Too Many Requests",
): Response {
  const headers = buildRateLimitHeaders(result);
  return new Response(
    JSON.stringify({
      error: "rate_limit_exceeded",
      message,
      retry_after_ms: result.retry_after_ms,
      reset_at: result.reset_at,
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
    },
  );
}

export type RateLimitClientOptions = {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken: () => Promise<string | null> | string | null;
  transport?: FetchTransport;
};

export class SupaCloudRateLimitClient {
  constructor(private readonly options: RateLimitClientOptions) {}

  private async postJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const transport = resolveFetchTransport(this.options.transport);
    const token = await this.options.getAccessToken();
    const response = await transport(
      `${this.options.managementApiUrl}/v1/projects/${this.options.projectRef}${path}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      throw new Error(`SupaCloud rateLimit request failed (${response.status})`);
    }
    return (await response.json()) as T;
  }

  async check(input: SupaCloudRateLimitCheckInput): Promise<SupaCloudRateLimitResult> {
    return this.postJson<SupaCloudRateLimitResult>("/ratelimit/check", input);
  }

  async fixedWindow(
    key: string,
    options: { limit: number; windowMs: number; cost?: number },
  ): Promise<SupaCloudRateLimitResult> {
    return this.check({
      algorithm: "fixed_window",
      key,
      limit: options.limit,
      window_ms: options.windowMs,
      cost: options.cost,
    });
  }

  async slidingWindow(
    key: string,
    options: { limit: number; windowMs: number; cost?: number },
  ): Promise<SupaCloudRateLimitResult> {
    return this.check({
      algorithm: "sliding_window",
      key,
      limit: options.limit,
      window_ms: options.windowMs,
      cost: options.cost,
    });
  }

  async tokenBucket(
    key: string,
    options: { capacity: number; refillTokens: number; refillIntervalMs: number; cost?: number },
  ): Promise<SupaCloudRateLimitResult> {
    return this.check({
      algorithm: "token_bucket",
      key,
      capacity: options.capacity,
      refill_tokens: options.refillTokens,
      refill_interval_ms: options.refillIntervalMs,
      cost: options.cost,
    });
  }

  async counter(input: {
    op: "get" | "set" | "incr" | "decr" | "delete";
    key: string;
    value?: number;
    amount?: number;
    ttl_ms?: number | null;
  }): Promise<{ value: number | null; deleted?: boolean }> {
    return this.postJson("/ratelimit/counter", input);
  }
}
