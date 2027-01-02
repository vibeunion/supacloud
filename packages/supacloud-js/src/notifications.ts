import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export type NotificationMode = "live" | "dev_inbox";
export type NotificationChannel = "email" | "sms" | "push";
export type PushPlatform = "web_push" | "apns" | "fcm";
export type NotificationEmailProvider = "dev_inbox" | "resend" | "smtp" | "webhook";
export type NotificationSmsProvider = "dev_inbox" | "tencent_cloud" | "aliyun" | "webhook";
export type NotificationPushProvider = "dev_inbox" | "web_push" | "apns" | "fcm" | "webhook";

export interface SupaCloudNotificationConfigStatus {
  project_ref: string;
  config: {
    mode: NotificationMode;
    dev_inbox_enabled: boolean;
    per_minute_limit: number;
    recipient_per_hour_limit: number;
    email: {
      provider: NotificationEmailProvider;
      from: string;
      reply_to?: string;
      webhook_url?: string;
      smtp_host?: string;
      smtp_port?: number;
      smtp_secure?: boolean;
      smtp_user?: string;
    };
    sms: {
      provider: NotificationSmsProvider;
      region: string;
      sign_name: string;
      template_id: string;
      international_template_id?: string;
      international_sign_name?: string;
      international_sender_id?: string;
      sms_sdk_app_id: string;
      webhook_url?: string;
    };
    push?: {
      provider: NotificationPushProvider;
      vapid_subject?: string;
      vapid_public_key?: string;
      apns_key_id?: string;
      apns_team_id?: string;
      apns_bundle_id?: string;
      apns_sandbox?: boolean;
      fcm_project_id?: string;
      webhook_url?: string;
    };
  };
  is_preview: boolean;
  effective_mode: NotificationMode;
  secrets: Record<string, boolean>;
}

export interface SupaCloudNotificationConfigPatch {
  mode?: NotificationMode;
  dev_inbox_enabled?: boolean;
  per_minute_limit?: number;
  recipient_per_hour_limit?: number;
  email?: {
    provider?: NotificationEmailProvider;
    from?: string;
    reply_to?: string;
    webhook_url?: string;
    smtp_host?: string;
    smtp_port?: number;
    smtp_secure?: boolean;
    smtp_user?: string;
    api_key?: string;
    smtp_password?: string;
    webhook_secret?: string;
  };
  sms?: {
    provider?: NotificationSmsProvider;
    region?: string;
    sign_name?: string;
    template_id?: string;
    international_template_id?: string;
    international_sign_name?: string;
    international_sender_id?: string;
    sms_sdk_app_id?: string;
    webhook_url?: string;
    tencent_secret_id?: string;
    tencent_secret_key?: string;
    aliyun_access_key_id?: string;
    aliyun_access_key_secret?: string;
    webhook_secret?: string;
  };
  push?: {
    provider?: NotificationPushProvider;
    vapid_subject?: string;
    vapid_public_key?: string;
    vapid_private_key?: string;
    apns_key_id?: string;
    apns_team_id?: string;
    apns_bundle_id?: string;
    apns_sandbox?: boolean;
    apns_private_key?: string;
    fcm_project_id?: string;
    fcm_access_token?: string;
    webhook_url?: string;
    webhook_secret?: string;
  };
}

export interface SupaCloudSendEmailInput {
  to: string | string[];
  subject: string;
  text?: string;
  html?: string;
  from?: string;
  reply_to?: string;
  headers?: Record<string, string>;
  idempotency_key?: string;
  metadata?: Record<string, unknown>;
}

export interface SupaCloudSendSmsInput {
  to: string;
  template_id?: string;
  template_params?: Record<string, string> | string[];
  message?: string;
  code?: string;
  sign_name?: string;
  international_template_id?: string;
  international_sign_name?: string;
  international_sender_id?: string;
  idempotency_key?: string;
  metadata?: Record<string, unknown>;
}

export interface SupaCloudRegisterPushDeviceInput {
  user_id?: string | null;
  platform: PushPlatform;
  token: string;
  endpoint?: string | null;
  p256dh?: string | null;
  auth_secret?: string | null;
  metadata?: Record<string, unknown>;
}

export interface SupaCloudSendPushInput {
  to_user_id?: string;
  device_ids?: string[];
  tokens?: string[];
  platform?: PushPlatform;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  badge?: number;
  sound?: string;
  url?: string;
  ttl_seconds?: number;
  urgency?: "very-low" | "low" | "normal" | "high";
  idempotency_key?: string;
  metadata?: Record<string, unknown>;
}

export interface SupaCloudNotificationDeliveryReceipt {
  notification_id: string;
  project_ref: string;
  channel: NotificationChannel;
  provider: string;
  recipient: string;
  mode: NotificationMode;
  status: "succeeded" | "failed" | "intercepted" | "queued" | "cancelled";
  intercepted_to_dev_inbox: boolean;
  idempotent_replay: boolean;
  provider_message_id: string | null;
  inbox_id: string | null;
  created_at: string;
}

export interface SupaCloudNotificationInboxMessage {
  id: string;
  project_ref: string;
  channel: "email" | "sms";
  recipient: string;
  sender: string | null;
  subject: string | null;
  text_body: string | null;
  html_body: string | null;
  template_id: string | null;
  template_params: unknown;
  headers: Record<string, unknown>;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface SupaCloudNotificationsClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudNotificationRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudNotificationsClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudNotificationsClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudNotificationRequestOptions,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    throwIfAborted(signal);
    const transport = resolveFetchTransport(requestOptions?.transport ?? this.options.transport);

    const headers: Record<string, string> = {};
    if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (!token) {
        throw new Error(
          "No SupaCloud management API access token available. Pass getAccessToken() or capabilityToken.",
        );
      }
      headers["authorization"] = `Bearer ${token}`;
    } else {
      throw new Error("SupaCloudNotificationsClient requires getAccessToken or capabilityToken");
    }

    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/notifications${subpath}`;
    const response = await transport(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });

    const text = await response.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!response.ok) {
      const record = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
      const message = typeof record.message === "string"
        ? record.message
        : `SupaCloud notification request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }

    return parsed as T;
  }

  getConfig(options?: SupaCloudNotificationRequestOptions): Promise<SupaCloudNotificationConfigStatus> {
    return this.request("/config", "GET", undefined, options);
  }

  updateConfig(
    patch: SupaCloudNotificationConfigPatch,
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<SupaCloudNotificationConfigStatus> {
    return this.request("/config", "PUT", patch, options);
  }

  sendEmail(
    input: SupaCloudSendEmailInput,
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<SupaCloudNotificationDeliveryReceipt> {
    return this.request("/email", "POST", input, options);
  }

  sendSms(
    input: SupaCloudSendSmsInput,
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<SupaCloudNotificationDeliveryReceipt> {
    return this.request("/sms", "POST", input, options);
  }

  sendPush(
    input: SupaCloudSendPushInput,
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<SupaCloudNotificationDeliveryReceipt> {
    return this.request("/push", "POST", input, options);
  }

  registerDevice(
    input: SupaCloudRegisterPushDeviceInput,
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/devices", "POST", input, options);
  }

  listDevices(
    query?: { user_id?: string; include_revoked?: boolean; limit?: number },
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<{ project_ref: string; devices: unknown[] }> {
    const params = new URLSearchParams();
    if (query?.user_id) params.set("user_id", query.user_id);
    if (query?.include_revoked !== undefined) params.set("include_revoked", String(query.include_revoked));
    if (query?.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request(qs ? `/devices?${qs}` : "/devices", "GET", undefined, options);
  }

  unregisterDevice(
    deviceId: string,
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<{ deleted: boolean }> {
    return this.request(`/devices/${encodeURIComponent(deviceId)}`, "DELETE", undefined, options);
  }

  listInbox(
    query?: { channel?: NotificationChannel; recipient?: string; limit?: number },
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<{ project_ref: string; messages: SupaCloudNotificationInboxMessage[] }> {
    const params = new URLSearchParams();
    if (query?.channel) params.set("channel", query.channel);
    if (query?.recipient) params.set("recipient", query.recipient);
    if (query?.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request(qs ? `/inbox?${qs}` : "/inbox", "GET", undefined, options);
  }

  clearInbox(
    query?: { channel?: NotificationChannel },
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<{ deleted: number }> {
    const params = new URLSearchParams();
    if (query?.channel) params.set("channel", query.channel);
    const qs = params.toString();
    return this.request(qs ? `/inbox?${qs}` : "/inbox", "DELETE", undefined, options);
  }

  listDeliveries(
    query?: { channel?: NotificationChannel; limit?: number },
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<{ project_ref: string; deliveries: unknown[] }> {
    const params = new URLSearchParams();
    if (query?.channel) params.set("channel", query.channel);
    if (query?.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request(qs ? `/deliveries?${qs}` : "/deliveries", "GET", undefined, options);
  }

  listEvents(
    query?: { limit?: number },
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<{ project_ref: string; events: unknown[] }> {
    const params = new URLSearchParams();
    if (query?.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request(qs ? `/events?${qs}` : "/events", "GET", undefined, options);
  }

  trigger(
    input: {
      user_id: string;
      topic?: string;
      title: string;
      body: string;
      action_url?: string;
      dedupe_key?: string;
      channels?: Array<"in_app" | "email" | "sms" | "push">;
      email?: string;
      phone?: string;
      escalate_after_sec?: number;
      escalate_channels?: Array<"email" | "sms" | "push">;
      force_bypass_quiet_hours?: boolean;
      metadata?: Record<string, unknown>;
    },
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/trigger", "POST", input, options);
  }

  listInApp(
    query: {
      user_id: string;
      unread_only?: boolean;
      include_archived?: boolean;
      topic?: string;
      limit?: number;
    },
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<{ project_ref: string; notifications: unknown[] }> {
    const params = new URLSearchParams({ user_id: query.user_id });
    if (query.unread_only !== undefined) params.set("unread_only", String(query.unread_only));
    if (query.include_archived !== undefined) params.set("include_archived", String(query.include_archived));
    if (query.topic) params.set("topic", query.topic);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    return this.request(`/in-app?${params.toString()}`, "GET", undefined, options);
  }

  getUnreadCount(
    userId: string,
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<{ project_ref: string; user_id: string; unread_count: number }> {
    return this.request(`/in-app/unread-count?user_id=${encodeURIComponent(userId)}`, "GET", undefined, options);
  }

  markInAppRead(
    input: { user_id: string; notification_ids?: string[]; mark_all?: boolean },
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<{ updated: number; unread_count: number }> {
    return this.request("/in-app/read", "POST", input, options);
  }

  archiveInApp(
    notificationId: string,
    query?: { user_id?: string },
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<{ archived: boolean; id: string }> {
    const qs = query?.user_id ? `?user_id=${encodeURIComponent(query.user_id)}` : "";
    return this.request(`/in-app/${encodeURIComponent(notificationId)}${qs}`, "DELETE", undefined, options);
  }

  getPreference(
    userId: string,
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/preferences/${encodeURIComponent(userId)}`, "GET", undefined, options);
  }

  updatePreference(
    userId: string,
    patch: {
      in_app_enabled?: boolean;
      email_enabled?: boolean;
      sms_enabled?: boolean;
      push_enabled?: boolean;
      quiet_hours_start?: string | null;
      quiet_hours_end?: string | null;
      quiet_timezone_offset_min?: number;
      muted_topics?: string[];
    },
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/preferences/${encodeURIComponent(userId)}`, "PUT", patch, options);
  }

  processDueEscalations(
    input?: { limit?: number },
    options?: SupaCloudNotificationRequestOptions,
  ): Promise<{ checked: number; triggered: number; cancelled: number }> {
    return this.request("/escalations/process", "POST", input ?? {}, options);
  }
}
