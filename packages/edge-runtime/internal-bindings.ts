import { AsyncLocalStorage } from "node:async_hooks";

export interface PgredisRuntimeEndpointConfig {
  baseUrl: string;
  signingSecret: string;
  timeoutMs: number;
  capabilityTtlMs: number;
}

export interface PgredisRuntimeBindingConfig {
  baseUrl: string;
  capabilityToken: string;
  timeoutMs: number;
  captchaEndpoint?: string;
  captchaToken?: string;
  signal?: AbortSignal;
}

export interface PlatformRuntimeBindingConfig {
  managementApiUrl: string;
  locksApiUrl?: string;
  projectRef: string;
  capabilityToken: string;
  aiEnabled?: boolean;
  notificationsEnabled?: boolean;
  documentsEnabled?: boolean;
  mediaEnabled?: boolean;
  searchEnabled?: boolean;
  locksEnabled?: boolean;
  flagsEnabled?: boolean;
  contentEnabled?: boolean;
  meteringEnabled?: boolean;
  complianceEnabled?: boolean;
  browserEnabled?: boolean;
  auditEnabled?: boolean;
  sandboxEnabled?: boolean;
  connectionsEnabled?: boolean;
  crdtEnabled?: boolean;
  syncEnabled?: boolean;
  rtcEnabled?: boolean;
  inboundEmailEnabled?: boolean;
  moderationEnabled?: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface PgredisCacheBinding {
  get<T = unknown>(key: string): Promise<T | null>;
  mget<T = unknown>(keys: readonly string[]): Promise<Array<T | null>>;
  set<T = unknown>(key: string, value: T, ttlMs?: number | null): Promise<boolean>;
  mset<T = unknown>(
    entries: ReadonlyArray<{ key: string; value: T }>,
    ttlMs?: number | null,
  ): Promise<number>;
  delete(key: string): Promise<boolean>;
  ttl(key: string): Promise<number | null>;
  getset<T = unknown>(key: string, value: T): Promise<T | null>;
  getdel<T = unknown>(key: string): Promise<T | null>;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  limit: number;
  count: number;
  remaining: number;
  resetAt: string;
  retryAfterMs: number;
}

export interface TokenBucketConsumeResult {
  allowed: boolean;
  capacity: number;
  tokens: number;
  remaining: number;
  retryAfterMs: number;
}

export interface PgredisRateLimitBinding {
  fixedWindow(
    key: string,
    options: { limit: number; windowMs: number; cost?: number },
  ): Promise<RateLimitCheckResult>;
  slidingWindow(
    key: string,
    options: { limit: number; windowMs: number; cost?: number },
  ): Promise<RateLimitCheckResult>;
  tokenBucket(
    key: string,
    options: { capacity: number; refillTokens: number; refillIntervalMs: number; cost?: number },
  ): Promise<TokenBucketConsumeResult>;
  block(
    key: string,
    options: { limit: number; windowMs: number; blockMs: number; count?: number },
  ): Promise<RateLimitCheckResult>;
  reward(
    key: string,
    options: { limit: number; windowMs: number; cost?: number },
  ): Promise<RateLimitCheckResult | null>;
  counter: {
    get(key: string): Promise<number | null>;
    set(key: string, value: number, ttlMs?: number | null): Promise<number>;
    incr(key: string, amount?: number, ttlMs?: number | null): Promise<number>;
    decr(key: string, amount?: number, ttlMs?: number | null): Promise<number>;
    delete(key: string): Promise<boolean>;
  };
}

export interface SupaCloudCaptchaBinding {
  verify(input: {
    provider?: "turnstile" | "hcaptcha" | "recaptcha" | "geetest" | "local";
    token: string;
    remote_ip?: string;
    expected_action?: string;
  }): Promise<{
    verified: boolean;
    provider: string;
    score?: number;
    action?: string;
    error_codes?: string[];
  }>;
}

export interface AiBindingFacade {
  chat<T = unknown>(input: Record<string, unknown>): Promise<T | Response>;
  embeddings<T = unknown>(input: Record<string, unknown>): Promise<T>;
  renderPrompt<T = unknown>(name: string, input?: Record<string, unknown>): Promise<T>;
}

export interface NotificationsBindingFacade {
  sendEmail<T = unknown>(input: Record<string, unknown>): Promise<T>;
  sendSms<T = unknown>(input: Record<string, unknown>): Promise<T>;
  sendPush<T = unknown>(input: Record<string, unknown>): Promise<T>;
  trigger<T = unknown>(input: Record<string, unknown>): Promise<T>;
  listInApp<T = unknown>(query: {
    user_id: string;
    unread_only?: boolean;
    include_archived?: boolean;
    topic?: string;
    limit?: number;
  }): Promise<T>;
  getUnreadCount<T = unknown>(userId: string): Promise<T>;
  markInAppRead<T = unknown>(input: {
    user_id: string;
    notification_ids?: string[];
    mark_all?: boolean;
  }): Promise<T>;
}

export interface DocumentsBindingFacade {
  render(input: Record<string, unknown>): Promise<Response | Record<string, unknown>>;
  parse<T = unknown>(input: Record<string, unknown>): Promise<T>;
  ingest<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface MediaBindingFacade {
  scan<T = unknown>(input: Record<string, unknown>): Promise<T>;
  submitJob<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface SearchBindingFacade {
  query<T = unknown>(collection: string, input: Record<string, unknown>): Promise<T>;
  index<T = unknown>(collection: string, documents: unknown[]): Promise<T>;
}

export interface LocksBindingFacade {
  acquire<T = unknown>(input: Record<string, unknown>): Promise<T>;
  renew<T = unknown>(input: Record<string, unknown>): Promise<T>;
  release<T = unknown>(input: Record<string, unknown>): Promise<T>;
  idempotencyBegin<T = unknown>(input: Record<string, unknown>): Promise<T>;
  idempotencyComplete<T = unknown>(input: Record<string, unknown>): Promise<T>;
  idempotencyFail<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface FlagsBindingFacade {
  evaluate<T = unknown>(input: Record<string, unknown>): Promise<T>;
  evaluateBatch<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface ContentBindingFacade {
  extract<T = unknown>(input: Record<string, unknown>): Promise<T>;
  ogCard(input: Record<string, unknown>): Promise<Response | Record<string, unknown>>;
}

export interface MeteringBindingFacade {
  record<T = unknown>(input: Record<string, unknown>): Promise<T>;
  check<T = unknown>(input: Record<string, unknown>): Promise<T>;
  consume<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface ComplianceBindingFacade {
  redactPii<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface BrowserBindingFacade {
  screenshot(input: Record<string, unknown>): Promise<Response | Record<string, unknown>>;
  pdf(input: Record<string, unknown>): Promise<Response | Record<string, unknown>>;
  scrape<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface AuditBindingFacade {
  record<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface SandboxBindingFacade {
  exec<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface ConnectionsBindingFacade {
  authorize<T = unknown>(input: Record<string, unknown>): Promise<T>;
  callback<T = unknown>(input: Record<string, unknown>): Promise<T>;
  getAccessToken<T = unknown>(input: Record<string, unknown>): Promise<T>;
  proxy<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface CrdtBindingFacade {
  getRoom<T = unknown>(roomId: string, sinceSeq?: number): Promise<T>;
  applyUpdate<T = unknown>(roomId: string, input: Record<string, unknown>): Promise<T>;
  snapshot<T = unknown>(roomId: string, input?: Record<string, unknown>): Promise<T>;
}

export interface SyncBindingFacade {
  pull<T = unknown>(shapeKey: string, input?: Record<string, unknown>): Promise<T>;
  ackCheckpoint<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface RtcBindingFacade {
  issueTurnCredentials<T = unknown>(input: Record<string, unknown>): Promise<T>;
  issueRoomToken<T = unknown>(input: Record<string, unknown>): Promise<T>;
  ingestRecording<T = unknown>(input: Record<string, unknown>): Promise<T>;
}

export interface InboundEmailBindingFacade {
  listRoutes<T = unknown>(): Promise<T>;
  upsertRoute<T = unknown>(input: Record<string, unknown>): Promise<T>;
  ingest<T = unknown>(input: Record<string, unknown>): Promise<T>;
  listMessages<T = unknown>(query?: { status?: string; limit?: number }): Promise<T>;
  replay<T = unknown>(emailId: string): Promise<T>;
}

export interface ModerationBindingFacade {
  getPolicy<T = unknown>(): Promise<T>;
  updatePolicy<T = unknown>(input: Record<string, unknown>): Promise<T>;
  check<T = unknown>(input: Record<string, unknown>): Promise<T>;
  listEvents<T = unknown>(query?: { decision?: string; limit?: number }): Promise<T>;
  listReviewQueue<T = unknown>(query?: { status?: string; limit?: number }): Promise<T>;
  resolveReviewItem<T = unknown>(itemId: string, input: Record<string, unknown>): Promise<T>;
}

export class PgredisBindingError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "PgredisBindingError";
  }
}

export class PlatformBindingError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "PlatformBindingError";
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface ActiveContext extends PgredisRuntimeBindingConfig {
  active: boolean;
}

interface ActivePlatformContext extends PlatformRuntimeBindingConfig {
  active: boolean;
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

export class PgredisBindingController {
  readonly facade: PgredisCacheBinding;
  readonly ratelimitFacade: PgredisRateLimitBinding;
  readonly captchaFacade: SupaCloudCaptchaBinding;
  private readonly contexts = new AsyncLocalStorage<ActiveContext>();

  constructor(private readonly fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    this.facade = Object.freeze({
      get: <T = unknown>(key: string) =>
        this.call<{ value: T | null }>("/internal/v1/cache", { op: "get", key }).then((result) => result.value),
      mget: <T = unknown>(keys: readonly string[]) =>
        this.call<{ values: Array<T | null> }>("/internal/v1/cache", { op: "mget", keys }).then((result) => result.values),
      set: <T = unknown>(key: string, value: T, ttlMs?: number | null) =>
        this.call<{ written: boolean }>("/internal/v1/cache", { op: "set", key, value, ttlMs }).then((result) => result.written),
      mset: <T = unknown>(
        entries: ReadonlyArray<{ key: string; value: T }>,
        ttlMs?: number | null,
      ) =>
        this.call<{ written: number }>("/internal/v1/cache", { op: "mset", entries, ttlMs }).then((result) => result.written),
      delete: (key: string) => this.call<{ deleted: boolean }>("/internal/v1/cache", { op: "delete", key }).then((result) => result.deleted),
      ttl: (key: string) => this.call<{ ttlMs: number | null }>("/internal/v1/cache", { op: "ttl", key }).then((result) => result.ttlMs),
      getset: <T = unknown>(key: string, value: T) =>
        this.call<{ value: T | null }>("/internal/v1/cache", { op: "getset", key, value }).then((result) => result.value),
      getdel: <T = unknown>(key: string) =>
        this.call<{ value: T | null }>("/internal/v1/cache", { op: "getdel", key }).then((result) => result.value),
    });

    this.ratelimitFacade = Object.freeze({
      fixedWindow: (key: string, options: { limit: number; windowMs: number; cost?: number }) =>
        this.call<RateLimitCheckResult>("/internal/v1/ratelimit", {
          op: "fixed_window_hit",
          key,
          ...options,
        }),
      slidingWindow: (key: string, options: { limit: number; windowMs: number; cost?: number }) =>
        this.call<RateLimitCheckResult>("/internal/v1/ratelimit", {
          op: "sliding_window_hit",
          key,
          ...options,
        }),
      tokenBucket: (
        key: string,
        options: { capacity: number; refillTokens: number; refillIntervalMs: number; cost?: number },
      ) =>
        this.call<TokenBucketConsumeResult>("/internal/v1/ratelimit", {
          op: "token_bucket_consume",
          key,
          ...options,
        }),
      block: (
        key: string,
        options: { limit: number; windowMs: number; blockMs: number; count?: number },
      ) =>
        this.call<RateLimitCheckResult>("/internal/v1/ratelimit", {
          op: "fixed_window_block",
          key,
          ...options,
        }),
      reward: (
        key: string,
        options: { limit: number; windowMs: number; cost?: number },
      ) =>
        this.call<{ result: RateLimitCheckResult | null }>("/internal/v1/ratelimit", {
          op: "fixed_window_reward",
          key,
          ...options,
        }).then((r) => r.result),
      counter: Object.freeze({
        get: (key: string) =>
          this.call<{ value: number | null }>("/internal/v1/ratelimit", { op: "counter_get", key }).then((r) => r.value),
        set: (key: string, value: number, ttlMs?: number | null) =>
          this.call<{ value: number }>("/internal/v1/ratelimit", { op: "counter_set", key, value, ttlMs }).then((r) => r.value),
        incr: (key: string, amount = 1, ttlMs?: number | null) =>
          this.call<{ value: number }>("/internal/v1/ratelimit", { op: "counter_incr", key, amount, ttlMs }).then((r) => r.value),
        decr: (key: string, amount = 1, ttlMs?: number | null) =>
          this.call<{ value: number }>("/internal/v1/ratelimit", { op: "counter_decr", key, amount, ttlMs }).then((r) => r.value),
        delete: (key: string) =>
          this.call<{ deleted: boolean }>("/internal/v1/ratelimit", { op: "counter_delete", key }).then((r) => r.deleted),
      }),
    });

    this.captchaFacade = Object.freeze({
      verify: async (input: Parameters<SupaCloudCaptchaBinding["verify"]>[0]) => {
        const context = this.contexts.getStore();
        if (!context?.active || !context.captchaEndpoint) {
          throw new PgredisBindingError("captcha binding is unavailable outside a request or not configured");
        }
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (context.captchaToken) {
          headers.Authorization = `Bearer ${context.captchaToken}`;
        }
        const response = await this.fetchImpl(context.captchaEndpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(input),
          signal: context.signal
            ? AbortSignal.any([context.signal, AbortSignal.timeout(context.timeoutMs)])
            : AbortSignal.timeout(context.timeoutMs),
        });
        if (!response.ok) {
          throw new PgredisBindingError("captcha verification request failed", response.status);
        }
        return await response.json() as {
          verified: boolean;
          provider: string;
          score?: number;
          action?: string;
          error_codes?: string[];
        };
      },
    });
  }

  async run<T>(config: PgredisRuntimeBindingConfig | undefined, operation: () => Promise<T>): Promise<T> {
    if (!config) return operation();
    const context: ActiveContext = {
      ...config,
      baseUrl: normalizeBaseUrl(config.baseUrl),
      active: true,
    };
    return this.contexts.run(context, async () => {
      try {
        return await operation();
      } finally {
        context.active = false;
      }
    });
  }

  private async call<T>(path: string, payload: Record<string, unknown>): Promise<T> {
    const context = this.contexts.getStore();
    if (!context?.active) {
      throw new PgredisBindingError("pgredis binding is unavailable outside a request");
    }
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${context.baseUrl}${path}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${context.capabilityToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: context.signal
            ? AbortSignal.any([context.signal, AbortSignal.timeout(context.timeoutMs)])
            : AbortSignal.timeout(context.timeoutMs),
        },
      );
    } catch {
      throw new PgredisBindingError("pgredis runtime request failed");
    }
    if (!response.ok) {
      throw new PgredisBindingError("pgredis runtime request failed", response.status);
    }
    try {
      return await response.json() as T;
    } catch {
      throw new PgredisBindingError("pgredis runtime returned an invalid response");
    }
  }
}

export class AiBindingController {
  readonly facade: AiBindingFacade;
  private readonly contexts = new AsyncLocalStorage<ActivePlatformContext>();

  constructor(private readonly fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    this.facade = Object.freeze({
      chat: async <T = unknown>(input: Record<string, unknown>): Promise<T | Response> => {
        const response = await this.call("/ai/chat/completions", input);
        if (input.stream === true || response.headers.get("content-type")?.includes("text/event-stream")) {
          return response;
        }
        return await response.json() as T;
      },
      embeddings: async <T = unknown>(input: Record<string, unknown>): Promise<T> => {
        const response = await this.call("/ai/embeddings", input);
        return await response.json() as T;
      },
      renderPrompt: async <T = unknown>(name: string, input: Record<string, unknown> = {}): Promise<T> => {
        const response = await this.call(`/ai/prompts/${encodeURIComponent(name)}/render`, input);
        return await response.json() as T;
      },
    });
  }

  async run<T>(config: PlatformRuntimeBindingConfig | undefined, operation: () => Promise<T>): Promise<T> {
    if (!config) return operation();
    const context: ActivePlatformContext = {
      ...config,
      managementApiUrl: normalizeBaseUrl(config.managementApiUrl),
      active: true,
    };
    return this.contexts.run(context, async () => {
      try {
        return await operation();
      } finally {
        context.active = false;
      }
    });
  }

  private async call(subpath: string, payload: Record<string, unknown>): Promise<Response> {
    const context = this.contexts.getStore();
    if (!context?.active || context.aiEnabled === false) {
      throw new PlatformBindingError("ai binding is unavailable outside a request or disabled");
    }
    const response = await this.fetchImpl(
      `${context.managementApiUrl}/v1/projects/${context.projectRef}${subpath}`,
      {
        method: "POST",
        headers: {
          "x-supacloud-capability": context.capabilityToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: context.signal
          ? AbortSignal.any([context.signal, AbortSignal.timeout(context.timeoutMs)])
          : AbortSignal.timeout(context.timeoutMs),
      },
    );
    if (!response.ok) {
      throw new PlatformBindingError("ai platform request failed", response.status);
    }
    return response;
  }
}

export class NotificationsBindingController {
  readonly facade: NotificationsBindingFacade;
  private readonly contexts = new AsyncLocalStorage<ActivePlatformContext>();

  constructor(private readonly fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    this.facade = Object.freeze({
      sendEmail: async <T = unknown>(input: Record<string, unknown>): Promise<T> => {
        const response = await this.call("/notifications/email", input);
        return await response.json() as T;
      },
      sendSms: async <T = unknown>(input: Record<string, unknown>): Promise<T> => {
        const response = await this.call("/notifications/sms", input);
        return await response.json() as T;
      },
      sendPush: async <T = unknown>(input: Record<string, unknown>): Promise<T> => {
        const response = await this.call("/notifications/push", input);
        return await response.json() as T;
      },
      trigger: async <T = unknown>(input: Record<string, unknown>): Promise<T> => {
        const response = await this.call("/notifications/trigger", input);
        return await response.json() as T;
      },
      listInApp: async <T = unknown>(query: {
        user_id: string;
        unread_only?: boolean;
        include_archived?: boolean;
        topic?: string;
        limit?: number;
      }): Promise<T> => {
        const params = new URLSearchParams({ user_id: query.user_id });
        if (query.unread_only !== undefined) params.set("unread_only", String(query.unread_only));
        if (query.include_archived !== undefined) params.set("include_archived", String(query.include_archived));
        if (query.topic) params.set("topic", query.topic);
        if (query.limit !== undefined) params.set("limit", String(query.limit));
        const response = await this.callGet(`/notifications/in-app?${params.toString()}`);
        return await response.json() as T;
      },
      getUnreadCount: async <T = unknown>(userId: string): Promise<T> => {
        const response = await this.callGet(`/notifications/in-app/unread-count?user_id=${encodeURIComponent(userId)}`);
        return await response.json() as T;
      },
      markInAppRead: async <T = unknown>(input: {
        user_id: string;
        notification_ids?: string[];
        mark_all?: boolean;
      }): Promise<T> => {
        const response = await this.call("/notifications/in-app/read", input as Record<string, unknown>);
        return await response.json() as T;
      },
    });
  }

  async run<T>(config: PlatformRuntimeBindingConfig | undefined, operation: () => Promise<T>): Promise<T> {
    if (!config) return operation();
    const context: ActivePlatformContext = {
      ...config,
      managementApiUrl: normalizeBaseUrl(config.managementApiUrl),
      active: true,
    };
    return this.contexts.run(context, async () => {
      try {
        return await operation();
      } finally {
        context.active = false;
      }
    });
  }

  private async call(subpath: string, payload: Record<string, unknown>): Promise<Response> {
    const context = this.contexts.getStore();
    if (!context?.active || context.notificationsEnabled === false) {
      throw new PlatformBindingError("notifications binding is unavailable outside a request or disabled");
    }
    const response = await this.fetchImpl(
      `${context.managementApiUrl}/v1/projects/${context.projectRef}${subpath}`,
      {
        method: "POST",
        headers: {
          "x-supacloud-capability": context.capabilityToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: context.signal
          ? AbortSignal.any([context.signal, AbortSignal.timeout(context.timeoutMs)])
          : AbortSignal.timeout(context.timeoutMs),
      },
    );
    if (!response.ok) {
      throw new PlatformBindingError("notifications platform request failed", response.status);
    }
    return response;
  }

  private async callGet(subpath: string): Promise<Response> {
    const context = this.contexts.getStore();
    if (!context?.active || context.notificationsEnabled === false) {
      throw new PlatformBindingError("notifications binding is unavailable outside a request or disabled");
    }
    const response = await this.fetchImpl(
      `${context.managementApiUrl}/v1/projects/${context.projectRef}${subpath}`,
      {
        method: "GET",
        headers: {
          "x-supacloud-capability": context.capabilityToken,
        },
        signal: context.signal
          ? AbortSignal.any([context.signal, AbortSignal.timeout(context.timeoutMs)])
          : AbortSignal.timeout(context.timeoutMs),
      },
    );
    if (!response.ok) {
      throw new PlatformBindingError("notifications platform request failed", response.status);
    }
    return response;
  }
}

type PlatformEnabledFlag = keyof Pick<
  PlatformRuntimeBindingConfig,
  | "documentsEnabled"
  | "mediaEnabled"
  | "searchEnabled"
  | "locksEnabled"
  | "flagsEnabled"
  | "contentEnabled"
  | "meteringEnabled"
  | "complianceEnabled"
  | "browserEnabled"
  | "auditEnabled"
  | "sandboxEnabled"
  | "connectionsEnabled"
  | "crdtEnabled"
  | "syncEnabled"
  | "rtcEnabled"
  | "inboundEmailEnabled"
  | "moderationEnabled"
>;

abstract class BaseProjectPlatformController {
  private readonly contexts = new AsyncLocalStorage<ActivePlatformContext>();

  constructor(protected readonly fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {}

  protected resolveProjectBaseUrl(context: ActivePlatformContext): string {
    return context.managementApiUrl;
  }

  async run<T>(config: PlatformRuntimeBindingConfig | undefined, operation: () => Promise<T>): Promise<T> {
    if (!config) return operation();
    const context: ActivePlatformContext = {
      ...config,
      managementApiUrl: normalizeBaseUrl(config.managementApiUrl),
      ...(config.locksApiUrl ? { locksApiUrl: normalizeBaseUrl(config.locksApiUrl) } : {}),
      active: true,
    };
    return this.contexts.run(context, async () => {
      try {
        return await operation();
      } finally {
        context.active = false;
      }
    });
  }

  protected async callRaw(
    scope: string,
    enabledFlag: PlatformEnabledFlag,
    subpath: string,
    payload: unknown,
    method: "POST" | "PUT" = "POST",
  ): Promise<Response> {
    const context = this.contexts.getStore();
    if (!context?.active || context[enabledFlag] === false) {
      throw new PlatformBindingError(`${scope} binding is unavailable outside a request or disabled`);
    }
    const response = await this.fetchImpl(
      `${this.resolveProjectBaseUrl(context)}/v1/projects/${context.projectRef}${subpath}`,
      {
        method,
        headers: {
          "x-supacloud-capability": context.capabilityToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: context.signal
          ? AbortSignal.any([context.signal, AbortSignal.timeout(context.timeoutMs)])
          : AbortSignal.timeout(context.timeoutMs),
      },
    );
    if (!response.ok) {
      throw new PlatformBindingError(`${scope} platform request failed`, response.status);
    }
    return response;
  }

  protected async callJson<T>(
    scope: string,
    enabledFlag: PlatformEnabledFlag,
    subpath: string,
    payload: unknown,
    method: "POST" | "PUT" = "POST",
  ): Promise<T> {
    const response = await this.callRaw(scope, enabledFlag, subpath, payload, method);
    return await response.json() as T;
  }

  protected async callGet<T>(
    scope: string,
    enabledFlag: PlatformEnabledFlag,
    subpath: string,
  ): Promise<T> {
    const context = this.contexts.getStore();
    if (!context?.active || context[enabledFlag] === false) {
      throw new PlatformBindingError(`${scope} binding is unavailable outside a request or disabled`);
    }
    const response = await this.fetchImpl(
      `${this.resolveProjectBaseUrl(context)}/v1/projects/${context.projectRef}${subpath}`,
      {
        method: "GET",
        headers: {
          "x-supacloud-capability": context.capabilityToken,
        },
        signal: context.signal
          ? AbortSignal.any([context.signal, AbortSignal.timeout(context.timeoutMs)])
          : AbortSignal.timeout(context.timeoutMs),
      },
    );
    if (!response.ok) {
      throw new PlatformBindingError(`${scope} platform request failed`, response.status);
    }
    return await response.json() as T;
  }
}

export class DocumentsBindingController extends BaseProjectPlatformController {
  readonly facade: DocumentsBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      render: async (input: Record<string, unknown>) => {
        const response = await this.callRaw("documents", "documentsEnabled", "/documents/render", input);
        if (response.headers.get("content-type")?.includes("application/json")) {
          return await response.json() as Record<string, unknown>;
        }
        return response;
      },
      parse: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("documents", "documentsEnabled", "/documents/parse", input),
      ingest: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("documents", "documentsEnabled", "/documents/ingest", input),
    });
  }
}

export class MediaBindingController extends BaseProjectPlatformController {
  readonly facade: MediaBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      scan: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("media", "mediaEnabled", "/media-pipeline/scan", input),
      submitJob: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("media", "mediaEnabled", "/media-pipeline/jobs", input),
    });
  }
}

export class SearchBindingController extends BaseProjectPlatformController {
  readonly facade: SearchBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      query: <T = unknown>(collection: string, input: Record<string, unknown>) =>
        this.callJson<T>(
          "search",
          "searchEnabled",
          `/search/collections/${encodeURIComponent(collection)}/query`,
          input,
        ),
      index: <T = unknown>(collection: string, documents: unknown[]) =>
        this.callJson<T>(
          "search",
          "searchEnabled",
          `/search/collections/${encodeURIComponent(collection)}/index`,
          { documents },
        ),
    });
  }
}

export class LocksBindingController extends BaseProjectPlatformController {
  readonly facade: LocksBindingFacade;

  protected override resolveProjectBaseUrl(context: ActivePlatformContext): string {
    return context.locksApiUrl || context.managementApiUrl;
  }

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      acquire: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("locks", "locksEnabled", "/locks/acquire", input),
      renew: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("locks", "locksEnabled", "/locks/renew", input),
      release: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("locks", "locksEnabled", "/locks/release", input),
      idempotencyBegin: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("locks", "locksEnabled", "/idempotency/begin", input),
      idempotencyComplete: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("locks", "locksEnabled", "/idempotency/complete", input),
      idempotencyFail: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("locks", "locksEnabled", "/idempotency/fail", input),
    });
  }
}

export class FlagsBindingController extends BaseProjectPlatformController {
  readonly facade: FlagsBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      evaluate: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("flags", "flagsEnabled", "/flags/evaluate", input),
      evaluateBatch: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("flags", "flagsEnabled", "/flags/evaluate", input),
    });
  }
}

export class ContentBindingController extends BaseProjectPlatformController {
  readonly facade: ContentBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      extract: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("content", "contentEnabled", "/content/extract", input),
      ogCard: async (input: Record<string, unknown>) => {
        const response = await this.callRaw("content", "contentEnabled", "/content/og-card", input);
        if (response.headers.get("content-type")?.includes("application/json")) {
          return await response.json() as Record<string, unknown>;
        }
        return response;
      },
    });
  }
}

export class MeteringBindingController extends BaseProjectPlatformController {
  readonly facade: MeteringBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      record: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("metering", "meteringEnabled", "/metering/events", input),
      check: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("metering", "meteringEnabled", "/metering/check", input),
      consume: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("metering", "meteringEnabled", "/metering/consume", input),
    });
  }
}

export class ComplianceBindingController extends BaseProjectPlatformController {
  readonly facade: ComplianceBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      redactPii: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("compliance", "complianceEnabled", "/compliance/pii/redact", input),
    });
  }
}

export class BrowserBindingController extends BaseProjectPlatformController {
  readonly facade: BrowserBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      screenshot: async (input: Record<string, unknown>) => {
        const response = await this.callRaw("browser", "browserEnabled", "/browser/screenshot", input);
        if (response.headers.get("content-type")?.includes("application/json")) {
          return await response.json() as Record<string, unknown>;
        }
        return response;
      },
      pdf: async (input: Record<string, unknown>) => {
        const response = await this.callRaw("browser", "browserEnabled", "/browser/pdf", input);
        if (response.headers.get("content-type")?.includes("application/json")) {
          return await response.json() as Record<string, unknown>;
        }
        return response;
      },
      scrape: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("browser", "browserEnabled", "/browser/scrape", input),
    });
  }
}

export class AuditBindingController extends BaseProjectPlatformController {
  readonly facade: AuditBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      record: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("audit", "auditEnabled", "/audit-sinks/record", input),
    });
  }
}

export class SandboxBindingController extends BaseProjectPlatformController {
  readonly facade: SandboxBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      exec: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("sandbox", "sandboxEnabled", "/sandbox/exec", input),
    });
  }
}

export class ConnectionsBindingController extends BaseProjectPlatformController {
  readonly facade: ConnectionsBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      authorize: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("connections", "connectionsEnabled", "/connections/authorize", input),
      callback: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("connections", "connectionsEnabled", "/connections/callback", input),
      getAccessToken: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("connections", "connectionsEnabled", "/connections/token", input),
      proxy: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("connections", "connectionsEnabled", "/connections/proxy", input),
    });
  }
}

export class CrdtBindingController extends BaseProjectPlatformController {
  readonly facade: CrdtBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      getRoom: <T = unknown>(roomId: string, sinceSeq?: number) => {
        const qs = sinceSeq !== undefined ? `?since_seq=${encodeURIComponent(String(sinceSeq))}` : "";
        return this.callGet<T>("crdt", "crdtEnabled", `/crdt/rooms/${encodeURIComponent(roomId)}${qs}`);
      },
      applyUpdate: <T = unknown>(roomId: string, input: Record<string, unknown>) =>
        this.callJson<T>("crdt", "crdtEnabled", `/crdt/rooms/${encodeURIComponent(roomId)}/updates`, input),
      snapshot: <T = unknown>(roomId: string, input: Record<string, unknown> = {}) =>
        this.callJson<T>("crdt", "crdtEnabled", `/crdt/rooms/${encodeURIComponent(roomId)}/snapshot`, input),
    });
  }
}

export class SyncBindingController extends BaseProjectPlatformController {
  readonly facade: SyncBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      pull: <T = unknown>(shapeKey: string, input: Record<string, unknown> = {}) =>
        this.callJson<T>("sync", "syncEnabled", `/sync/shapes/${encodeURIComponent(shapeKey)}/pull`, input),
      ackCheckpoint: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("sync", "syncEnabled", "/sync/checkpoints", input),
    });
  }
}

export class RtcBindingController extends BaseProjectPlatformController {
  readonly facade: RtcBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      issueTurnCredentials: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("rtc", "rtcEnabled", "/rtc/turn-credentials", input),
      issueRoomToken: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("rtc", "rtcEnabled", "/rtc/tokens", input),
      ingestRecording: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("rtc", "rtcEnabled", "/rtc/recordings/ingest", input),
    });
  }
}

export class InboundEmailBindingController extends BaseProjectPlatformController {
  readonly facade: InboundEmailBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      listRoutes: <T = unknown>() =>
        this.callGet<T>("inbound_email", "inboundEmailEnabled", "/inbound-email/routes"),
      upsertRoute: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("inbound_email", "inboundEmailEnabled", "/inbound-email/routes", input, "PUT"),
      ingest: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("inbound_email", "inboundEmailEnabled", "/inbound-email/ingest", input),
      listMessages: <T = unknown>(query?: { status?: string; limit?: number }) => {
        const params = new URLSearchParams();
        if (query?.status) params.set("status", query.status);
        if (query?.limit !== undefined) params.set("limit", String(query.limit));
        const qs = params.toString();
        return this.callGet<T>(
          "inbound_email",
          "inboundEmailEnabled",
          `/inbound-email/messages${qs ? `?${qs}` : ""}`,
        );
      },
      replay: <T = unknown>(emailId: string) =>
        this.callJson<T>(
          "inbound_email",
          "inboundEmailEnabled",
          `/inbound-email/messages/${encodeURIComponent(emailId)}/replay`,
          {},
        ),
    });
  }
}

export class ModerationBindingController extends BaseProjectPlatformController {
  readonly facade: ModerationBindingFacade;

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    super(fetchImpl);
    this.facade = Object.freeze({
      getPolicy: <T = unknown>() =>
        this.callGet<T>("moderation", "moderationEnabled", "/moderation/policy"),
      updatePolicy: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("moderation", "moderationEnabled", "/moderation/policy", input, "PUT"),
      check: <T = unknown>(input: Record<string, unknown>) =>
        this.callJson<T>("moderation", "moderationEnabled", "/moderation/check", input),
      listEvents: <T = unknown>(query?: { decision?: string; limit?: number }) => {
        const params = new URLSearchParams();
        if (query?.decision) params.set("decision", query.decision);
        if (query?.limit !== undefined) params.set("limit", String(query.limit));
        const qs = params.toString();
        return this.callGet<T>(
          "moderation",
          "moderationEnabled",
          `/moderation/events${qs ? `?${qs}` : ""}`,
        );
      },
      listReviewQueue: <T = unknown>(query?: { status?: string; limit?: number }) => {
        const params = new URLSearchParams();
        if (query?.status) params.set("status", query.status);
        if (query?.limit !== undefined) params.set("limit", String(query.limit));
        const qs = params.toString();
        return this.callGet<T>(
          "moderation",
          "moderationEnabled",
          `/moderation/review-queue${qs ? `?${qs}` : ""}`,
        );
      },
      resolveReviewItem: <T = unknown>(itemId: string, input: Record<string, unknown>) =>
        this.callJson<T>(
          "moderation",
          "moderationEnabled",
          `/moderation/review-queue/${encodeURIComponent(itemId)}/resolve`,
          input,
        ),
    });
  }
}

export const pgredisBindingController = new PgredisBindingController();
export const aiBindingController = new AiBindingController();
export const notificationsBindingController = new NotificationsBindingController();
export const documentsBindingController = new DocumentsBindingController();
export const mediaBindingController = new MediaBindingController();
export const searchBindingController = new SearchBindingController();
export const locksBindingController = new LocksBindingController();
export const flagsBindingController = new FlagsBindingController();
export const contentBindingController = new ContentBindingController();
export const meteringBindingController = new MeteringBindingController();
export const complianceBindingController = new ComplianceBindingController();
export const browserBindingController = new BrowserBindingController();
export const auditBindingController = new AuditBindingController();
export const sandboxBindingController = new SandboxBindingController();
export const connectionsBindingController = new ConnectionsBindingController();
export const crdtBindingController = new CrdtBindingController();
export const syncBindingController = new SyncBindingController();
export const rtcBindingController = new RtcBindingController();
export const inboundEmailBindingController = new InboundEmailBindingController();
export const moderationBindingController = new ModerationBindingController();

const globalRuntime = globalThis as typeof globalThis & {
  SupaCloud?: {
    pgredis: PgredisCacheBinding;
    ratelimit: PgredisRateLimitBinding;
    captcha: SupaCloudCaptchaBinding;
    ai: AiBindingFacade;
    notifications: NotificationsBindingFacade;
    documents: DocumentsBindingFacade;
    media: MediaBindingFacade;
    search: SearchBindingFacade;
    locks: LocksBindingFacade;
    flags: FlagsBindingFacade;
    content: ContentBindingFacade;
    metering: MeteringBindingFacade;
    compliance: ComplianceBindingFacade;
    browser: BrowserBindingFacade;
    audit: AuditBindingFacade;
    sandbox: SandboxBindingFacade;
    connections: ConnectionsBindingFacade;
    crdt: CrdtBindingFacade;
    sync: SyncBindingFacade;
    rtc: RtcBindingFacade;
    inboundEmail: InboundEmailBindingFacade;
    moderation: ModerationBindingFacade;
  };
};

if (!globalRuntime.SupaCloud) {
  Object.defineProperty(globalRuntime, "SupaCloud", {
    configurable: false,
    enumerable: true,
    value: Object.freeze({
      pgredis: pgredisBindingController.facade,
      ratelimit: pgredisBindingController.ratelimitFacade,
      captcha: pgredisBindingController.captchaFacade,
      ai: aiBindingController.facade,
      notifications: notificationsBindingController.facade,
      documents: documentsBindingController.facade,
      media: mediaBindingController.facade,
      search: searchBindingController.facade,
      locks: locksBindingController.facade,
      flags: flagsBindingController.facade,
      content: contentBindingController.facade,
      metering: meteringBindingController.facade,
      compliance: complianceBindingController.facade,
      browser: browserBindingController.facade,
      audit: auditBindingController.facade,
      sandbox: sandboxBindingController.facade,
      connections: connectionsBindingController.facade,
      crdt: crdtBindingController.facade,
      sync: syncBindingController.facade,
      rtc: rtcBindingController.facade,
      inboundEmail: inboundEmailBindingController.facade,
      moderation: moderationBindingController.facade,
    }),
    writable: false,
  });
}

export function runWithPgredisBinding<T>(
  config: PgredisRuntimeBindingConfig | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  return pgredisBindingController.run(config, operation);
}

export function runWithPlatformBindings<T>(
  configs: {
    pgredis?: PgredisRuntimeBindingConfig;
    platform?: PlatformRuntimeBindingConfig;
  },
  operation: () => Promise<T>,
): Promise<T> {
  return pgredisBindingController.run(configs.pgredis, () =>
    aiBindingController.run(configs.platform, () =>
      notificationsBindingController.run(configs.platform, () =>
        documentsBindingController.run(configs.platform, () =>
          mediaBindingController.run(configs.platform, () =>
            searchBindingController.run(configs.platform, () =>
              locksBindingController.run(configs.platform, () =>
                flagsBindingController.run(configs.platform, () =>
                  contentBindingController.run(configs.platform, () =>
                    meteringBindingController.run(configs.platform, () =>
                      complianceBindingController.run(configs.platform, () =>
                        browserBindingController.run(configs.platform, () =>
                          auditBindingController.run(configs.platform, () =>
                            sandboxBindingController.run(configs.platform, () =>
                              connectionsBindingController.run(configs.platform, () =>
                                crdtBindingController.run(configs.platform, () =>
                                  syncBindingController.run(configs.platform, () =>
                                    rtcBindingController.run(configs.platform, () =>
                                      inboundEmailBindingController.run(configs.platform, () =>
                                        moderationBindingController.run(configs.platform, operation),
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}
