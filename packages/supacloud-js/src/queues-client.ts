import type { SupabaseClient, SupabaseRpcResult, SupabaseScopedRpcClient } from "./supabase-types.js";
import type { RealtimeTransport } from "./realtime.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";
import type { ShapeWebSocketFactory } from "./sync.js";
import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import {
  SupaCloudQueueError,
  queueJsonSnapshot,
  queueMessage,
  queueMessageId,
  queueReadCount,
  queueRpcBoolean,
  queueRpcId,
  queueRpcIds,
  queueRpcMessages,
  queueSeconds,
  type SupaCloudQueueIdempotentSendResult,
  type SupaCloudQueueJson,
  type SupaCloudQueueMessage,
  type SupaCloudQueueMutationResult,
  type SupaCloudQueueSendResult,
} from "./queue-rpc.js";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type ResponseDecoder<T> = (value: unknown) => T;

export type SupaCloudClientOptions<TClient extends SupabaseClient = SupabaseClient> = {
  supabase: TClient;
  managementApiUrl: string;
  projectRef: string;
  storageBaseUrl?: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  pollingIntervalMs?: number;
  realtimeTransport?: RealtimeTransport | null;
  /** Custom HTTP transport (for example `createMiniProgramFetch()` in WeChat / Mpx / UniApp / Taro). */
  fetch?: FetchTransport;
  /** Alias of `fetch` forwarded across management, sync, media, and OIDC sub-clients. */
  transport?: FetchTransport;
  /** Public FerrisKey OIDC client ID (defaults to `${projectRef}-web`). */
  oidcClientId?: string;
  /** FerrisKey OIDC endpoint routing mode (`"realm"` or `"gateway"`). */
  oidcRouteStyle?: "realm" | "gateway";
  /** Custom WebSocket factory for `/realtime/v1/shapes/*` streams in non-DOM runtimes. */
  webSocketFactory?: ShapeWebSocketFactory;
};

export type NormalizedSupaCloudClientOptions<TClient extends SupabaseClient = SupabaseClient> = {
  supabase: TClient;
  managementApiUrl: string;
  projectRef: string;
  storageBaseUrl: string;
  getAccessToken: () => Promise<string | null> | string | null;
  pollingIntervalMs: number;
  realtimeTransport: RealtimeTransport | null;
  fetch?: FetchTransport;
  transport?: FetchTransport;
  oidcClientId?: string;
  oidcRouteStyle?: "realm" | "gateway";
  webSocketFactory?: ShapeWebSocketFactory;
};

export type SupaCloudQueueSendOptions = {
  /** Official Supabase Queues visibility delay, in seconds. */
  sleepSeconds?: number;
  /** Official Supabase Queues visibility delay, in seconds. */
  sleep_seconds?: number;
};

export type SupaCloudQueueReceiveOptions = {
  /** Official Supabase Queues visibility timeout, in seconds. */
  sleepSeconds?: number;
  /** Official Supabase Queues visibility timeout, in seconds. */
  sleep_seconds?: number;
  /** Number of messages to read when using read(). receive() always reads one. */
  n?: number;
};

export type SupaCloudQueueReleaseOptions = {
  sleepSeconds?: number;
  sleep_seconds?: number;
  error?: string;
};

export type SupaCloudQueueListFilters = {
  status?: string | string[];
  archived?: boolean;
  dlq?: boolean;
  limit?: number;
};

export type SupaCloudQueueStats = {
  queue_name: string;
  queue_length: number;
  newest_msg_age_sec: number | null;
  oldest_msg_age_sec: number | null;
  total_messages: number;
  scrape_time: string;
  [key: string]: unknown;
};

export type SupaCloudQueueInfo = {
  queue_name: string;
  created_at?: string | null;
  is_partitioned?: boolean;
  is_unlogged?: boolean;
  type?: string;
};

export type SupaCloudQueueCreateOptions = {
  unlogged?: boolean;
};

export type SupaCloudQueueSettings = {
  max_in_flight: number;
  default_visibility_timeout_sec: number;
  max_attempts: number;
  rate_limit_per_minute: number;
};

export type SupaCloudQueueSettingsUpdate = Partial<SupaCloudQueueSettings>;

function toArray(value?: string | string[]): string[] | undefined {
  if (!value) return undefined;
  return Array.isArray(value) ? value : [value];
}

function createQueueQueryString(filters: SupaCloudQueueListFilters = {}): string {
  const params = new URLSearchParams();
  const statuses = toArray(filters.status);

  if (statuses?.length) params.set("status", statuses.join(","));
  if (filters.archived) params.set("archived", "true");
  if (filters.dlq) params.set("dlq", "true");
  if (filters.limit !== undefined) params.set("limit", String(filters.limit));

  const query = params.toString();
  return query.length > 0 ? `?${query}` : "";
}

function normalizeSecondsFromOptions(
  options: { sleepSeconds?: number; sleep_seconds?: number } = {},
): number {
  return queueSeconds(options);
}

export function valueRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) record[key] = item;
  return record;
}

export function responseRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid ${label} response`);
  }
  return valueRecord(value);
}

export function responseString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid ${label} response: ${key} is required`);
  }
  return value;
}

export function responseNumber(
  record: Record<string, unknown>,
  key: string,
  label: string,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid ${label} response: ${key} is required`);
  }
  return value;
}

function decodeVoid(value: unknown): void {
  if (value !== undefined) throw new Error("Expected an empty response");
}

function decodeQueueMessages(value: unknown, queueName: string): SupaCloudQueueMessage[] {
  if (!Array.isArray(value) || value.length > 10000) throw new SupaCloudQueueError();
  const messages = value.map((row: unknown) => queueMessage(row, { queueName }));
  if (new Set(messages.map(row => row.id)).size !== messages.length) throw new SupaCloudQueueError();
  return messages;
}

function decodeQueueStats(value: unknown): SupaCloudQueueStats {
  const record = responseRecord(value, "queue stats");
  return {
    ...record,
    queue_name: responseString(record, "queue_name", "queue stats"),
    queue_length: responseNumber(record, "queue_length", "queue stats"),
    newest_msg_age_sec: record.newest_msg_age_sec === null
      ? null
      : responseNumber(record, "newest_msg_age_sec", "queue stats"),
    oldest_msg_age_sec: record.oldest_msg_age_sec === null
      ? null
      : responseNumber(record, "oldest_msg_age_sec", "queue stats"),
    total_messages: responseNumber(record, "total_messages", "queue stats"),
    scrape_time: responseString(record, "scrape_time", "queue stats"),
  };
}

function decodeQueueSettings(value: unknown): SupaCloudQueueSettings {
  const record = responseRecord(value, "queue settings");
  return {
    max_in_flight: responseNumber(record, "max_in_flight", "queue settings"),
    default_visibility_timeout_sec: responseNumber(
      record,
      "default_visibility_timeout_sec",
      "queue settings",
    ),
    max_attempts: responseNumber(record, "max_attempts", "queue settings"),
    rate_limit_per_minute: responseNumber(record, "rate_limit_per_minute", "queue settings"),
  };
}

function decodeQueueInfo(value: unknown): SupaCloudQueueInfo {
  const record = responseRecord(value, "queue info");
  return {
    ...record,
    queue_name: responseString(record, "queue_name", "queue info"),
  };
}

function decodeQueueInfos(value: unknown): SupaCloudQueueInfo[] {
  if (!Array.isArray(value)) throw new Error("Invalid queue info list response");
  return value.map(decodeQueueInfo);
}

function decodePurgeResult(value: unknown): { queue_name: string; purged: number } {
  const record = responseRecord(value, "queue purge");
  return {
    queue_name: responseString(record, "queue_name", "queue purge"),
    purged: responseNumber(record, "purged", "queue purge"),
  };
}

async function readResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return text;
  }
}

export class SupaCloudManagementClient<TClient extends SupabaseClient = SupabaseClient> {
  constructor(protected readonly options: NormalizedSupaCloudClientOptions<TClient>) {}

  protected async resolveAccessToken(_signal?: AbortSignal): Promise<string> {
    const token = await this.options.getAccessToken();
    if (!token) {
      throw new Error(
        "No SupaCloud management API access token available. Pass getAccessToken() or ensure supabase.auth has an active session.",
      );
    }
    return token;
  }

  protected async request<T>(
    path: string,
    method: HttpMethod,
    body: unknown,
    decode: ResponseDecoder<T>,
    transport?: FetchTransport,
    signal?: AbortSignal,
  ): Promise<T> {
    const send = resolveFetchTransport(transport ?? this.options.transport ?? this.options.fetch);
    throwIfAborted(signal);
    const accessToken = await this.resolveAccessToken(signal);
    throwIfAborted(signal);
    const response = await send(`${this.options.managementApiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal === undefined ? {} : { signal }),
    });

    if (response.status === 204) return decode(undefined);

    const responseBody = await readResponseBody(response);
    if (!response.ok) {
      const record = valueRecord(responseBody);
      const message =
        typeof record.message === "string"
          ? record.message
          : `SupaCloud request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, responseBody);
    }

    return decode(responseBody);
  }
}

export class SupaCloudQueueClient<TClient extends SupabaseClient = SupabaseClient> extends SupaCloudManagementClient<TClient> {
  constructor(
    options: NormalizedSupaCloudClientOptions<TClient>,
    private readonly name: string,
  ) {
    super(options);
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(name)
      || name.startsWith("supacloud_internal_")) throw new SupaCloudQueueError();
  }

  private get encodedName(): string {
    return encodeURIComponent(this.name);
  }

  private async rpc<T>(
    fn: string,
    params: Record<string, unknown>,
    decode: ResponseDecoder<T>,
  ): Promise<T> {
    const supabase: SupabaseScopedRpcClient = this.options.supabase;
    const scopedClient = supabase.schema("pgmq_public");
    try {
      const rpcResult: SupabaseRpcResult = await scopedClient.rpc(fn, params).retry(false);
      const { data, error } = rpcResult;
      if (error) throw new SupaCloudQueueError(true, "QUEUE_RPC_FAILED");
      return decode(data);
    } catch (error) {
      // Read changes visibility and pop deletes a message, so every RPC here can mutate.
      throw new SupaCloudQueueError(true, error instanceof SupaCloudQueueError
        ? error.code ?? "QUEUE_CONTRACT_INVALID" : "QUEUE_RPC_FAILED");
    }
  }

  async send(
    payload: SupaCloudQueueJson = {},
    options: SupaCloudQueueSendOptions = {},
  ): Promise<SupaCloudQueueSendResult> {
    const captured = queueJsonSnapshot(payload);
    const msgId = await this.rpc("send", {
      queue_name: this.name,
      message: captured,
      sleep_seconds: normalizeSecondsFromOptions(options),
    }, queueRpcId);
    return {
      id: String(msgId),
      msg_id: msgId,
      queue_name: this.name,
      status: "pending",
      payload: captured,
    };
  }

  /**
   * Additive SupaCloud extension backed by a tenant-local unique job key.
   * The official pgmq_public.send contract remains unchanged.
   */
  async sendIdempotent(
    payload: SupaCloudQueueJson = {},
    jobKey: string,
    options: SupaCloudQueueSendOptions = {},
  ): Promise<SupaCloudQueueIdempotentSendResult> {
    const captured = queueJsonSnapshot(payload);
    if (typeof jobKey !== "string" || jobKey.trim() !== jobKey || !/^[A-Za-z0-9_.:@/-]{1,200}$/.test(jobKey)) {
      throw new SupaCloudQueueError(false, "QUEUE_JOB_KEY_INVALID");
    }
    const result = await this.rpc("send_idempotent", {
      queue_name: this.name,
      message: captured,
      p_job_key: jobKey,
      sleep_seconds: normalizeSecondsFromOptions(options),
    }, value => {
      if (!Array.isArray(value) || value.length !== 1 || !value[0] || Array.isArray(value[0]) || typeof value[0] !== "object") {
        throw new SupaCloudQueueError();
      }
      const row = value[0] as Record<string, unknown>;
      if (typeof row.created !== "boolean") throw new SupaCloudQueueError();
      return { msgId: queueMessageId(row.msg_id), created: row.created === true };
    });
    return {
      id: result.msgId,
      msg_id: result.msgId,
      queue_name: this.name,
      status: result.created ? "pending" : "deduplicated",
      payload: captured,
      deduplicated: !result.created,
    };
  }

  async sendBatch(
    messages: SupaCloudQueueJson[],
    options: SupaCloudQueueSendOptions = {},
  ): Promise<SupaCloudQueueSendResult[]> {
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > 10000) throw new SupaCloudQueueError();
    const captured = queueJsonSnapshot(messages);
    if (!Array.isArray(captured)) throw new SupaCloudQueueError();
    const ids = await this.rpc("send_batch", {
      queue_name: this.name,
      messages: captured,
      sleep_seconds: normalizeSecondsFromOptions(options),
    }, value => queueRpcIds(value, captured.length));
    return ids.map((msgId, index): SupaCloudQueueSendResult => {
      const payload = captured[index];
      if (payload === undefined) throw new SupaCloudQueueError(true);
      return {
        id: msgId,
        msg_id: msgId,
        queue_name: this.name,
        status: "pending",
        payload,
      };
    });
  }

  async read(
    options: SupaCloudQueueReceiveOptions = {},
  ): Promise<SupaCloudQueueMessage[]> {
    const count = queueReadCount(options);
    return this.rpc("read", {
      queue_name: this.name,
      sleep_seconds: normalizeSecondsFromOptions(options),
      n: count,
    }, (value) => queueRpcMessages(this.name, value, count, "leased"));
  }

  async receive(
    options: SupaCloudQueueReceiveOptions = {},
  ): Promise<SupaCloudQueueMessage | null> {
    queueReadCount(options, true);
    const messages = await this.read({ ...options, n: 1 });
    return messages[0] ?? null;
  }

  async pop(): Promise<SupaCloudQueueMessage | null> {
    return this.rpc("pop", { queue_name: this.name }, (value) =>
      queueRpcMessages(this.name, value, 1, "deleted")[0] ?? null);
  }

  async list(filters: SupaCloudQueueListFilters = {}): Promise<SupaCloudQueueMessage[]> {
    return this.request<SupaCloudQueueMessage[]>(
      `/v1/projects/${this.options.projectRef}/tasks/queues/${this.encodedName}/messages${createQueueQueryString(filters)}`,
      "GET",
      undefined,
      value => decodeQueueMessages(value, this.name),
    );
  }

  async listFailed(limit = 100): Promise<SupaCloudQueueMessage[]> {
    return this.list({ archived: true, dlq: true, limit });
  }

  async listArchived(limit = 100): Promise<SupaCloudQueueMessage[]> {
    return this.list({ archived: true, limit });
  }

  async stats(): Promise<SupaCloudQueueStats> {
    return this.request<SupaCloudQueueStats>(
      `/v1/projects/${this.options.projectRef}/tasks/queues/${this.encodedName}/stats`,
      "GET",
      undefined,
      decodeQueueStats,
    );
  }

  async getSettings(): Promise<SupaCloudQueueSettings> {
    return this.request<SupaCloudQueueSettings>(
      `/v1/projects/${this.options.projectRef}/tasks/queues/${this.encodedName}/settings`,
      "GET",
      undefined,
      decodeQueueSettings,
    );
  }

  async updateSettings(settings: SupaCloudQueueSettingsUpdate): Promise<SupaCloudQueueSettings> {
    return this.request<SupaCloudQueueSettings>(
      `/v1/projects/${this.options.projectRef}/tasks/queues/${this.encodedName}/settings`,
      "PATCH",
      settings,
      decodeQueueSettings,
    );
  }

  async archive(messageId: string | number): Promise<SupaCloudQueueMutationResult> {
    const msgId = queueMessageId(messageId);
    const success = await this.rpc("archive", {
      queue_name: this.name,
      message_id: msgId,
    }, queueRpcBoolean);
    return { id: String(msgId), msg_id: msgId, queue_name: this.name, status: "archived", success };
  }

  async ack(messageId: string | number): Promise<SupaCloudQueueMutationResult> {
    return this.archive(messageId);
  }

  async delete(messageId: string | number): Promise<SupaCloudQueueMutationResult> {
    const msgId = queueMessageId(messageId);
    const success = await this.rpc("delete", {
      queue_name: this.name,
      message_id: msgId,
    }, queueRpcBoolean);
    return { id: String(msgId), msg_id: msgId, queue_name: this.name, status: "deleted", success };
  }

  async release(
    messageId: string | number,
    options: SupaCloudQueueReleaseOptions = {},
  ): Promise<SupaCloudQueueMessage> {
    const msgId = queueMessageId(messageId);
    const body = {
      sleep_seconds: normalizeSecondsFromOptions(options),
      ...(options.error ? { error: options.error } : {}),
    };
    try {
      return await this.request<SupaCloudQueueMessage>(
        `/v1/projects/${this.options.projectRef}/tasks/queues/${this.encodedName}/messages/${msgId}/release`,
        "POST", body, value => queueMessage(value, { queueName: this.name, messageId: msgId }),
      );
    } catch {
      throw new SupaCloudQueueError(true, "QUEUE_MANAGEMENT_FAILED");
    }
  }

  async purge(): Promise<{ queue_name: string; purged: number }> {
    return this.request<{ queue_name: string; purged: number }>(
      `/v1/projects/${this.options.projectRef}/tasks/queues/${this.encodedName}/purge`,
      "POST",
      undefined,
      decodePurgeResult,
    );
  }
}

export class SupaCloudQueuesClient<TClient extends SupabaseClient = SupabaseClient> extends SupaCloudManagementClient<TClient> {
  async list(): Promise<SupaCloudQueueInfo[]> {
    return this.request<SupaCloudQueueInfo[]>(
      `/v1/projects/${this.options.projectRef}/tasks/queues`,
      "GET",
      undefined,
      decodeQueueInfos,
    );
  }

  async create(queueName: string, options: SupaCloudQueueCreateOptions = {}): Promise<SupaCloudQueueInfo> {
    return this.request<SupaCloudQueueInfo>(
      `/v1/projects/${this.options.projectRef}/tasks/queues`,
      "POST",
      { queue_name: queueName, unlogged: options.unlogged },
      decodeQueueInfo,
    );
  }

  async drop(queueName: string): Promise<void> {
    await this.request<void>(
      `/v1/projects/${this.options.projectRef}/tasks/queues/${encodeURIComponent(queueName)}`,
      "DELETE",
      undefined,
      decodeVoid,
    );
  }
}
