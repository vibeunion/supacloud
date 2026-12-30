import { apiClient } from "$lib/api";
import type {
  AiConfigStatus,
  AuditSinkItem,
  FailedJobEntry,
  FeatureFlagItem,
  GovernanceOverview,
  InboxMessage,
  PushDevice,
} from "./platform-hub-types";

export interface PlatformHubBundle {
  overview: GovernanceOverview;
  failedJobs: FailedJobEntry[];
  inboxMessages: InboxMessage[];
  pushDevices: PushDevice[];
  flags: FeatureFlagItem[];
  auditSinks: AuditSinkItem[];
  aiConfig: AiConfigStatus | null;
  sandboxStatus: Record<string, unknown> | null;
  mcpTools: Array<Record<string, unknown>>;
  aiPrompts: Array<Record<string, unknown>>;
  connectionProviders: Array<Record<string, unknown>>;
  syncShapes: Array<Record<string, unknown>>;
  crdtRooms: Array<Record<string, unknown>>;
  rtcConfig: Record<string, unknown> | null;
  inboundEmailRoutes: Array<Record<string, unknown>>;
  inboundEmails: Array<Record<string, unknown>>;
  moderationPolicy: Record<string, unknown> | null;
  moderationQueue: Array<Record<string, unknown>>;
}

export async function readHubJson(response: Response): Promise<Record<string, unknown>> {
  const data: unknown = await response.json().catch(() => ({}));
  return data && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : {};
}

export function extractHubError(payload: Record<string, unknown>, fallback: string): string {
  if (typeof payload.message === "string") return payload.message;
  if (typeof payload.error === "string") return payload.error;
  return fallback;
}

export async function requestHubMutation(
  url: string,
  method: "POST" | "PUT" | "DELETE",
  fallbackError: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await apiClient(url, {
    method,
    ...(body !== undefined
      ? {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  const payload = await readHubJson(res);
  if (!res.ok) {
    throw new Error(extractHubError(payload, fallbackError));
  }
  return payload;
}

export async function fetchPlatformHubBundle(
  projectRef: string,
  inboxChannel: "" | "email" | "sms" | "push",
  fallbackError: string,
): Promise<PlatformHubBundle> {
  const base = `/v1/projects/${encodeURIComponent(projectRef)}`;
  const inboxQuery = inboxChannel
    ? `?channel=${encodeURIComponent(inboxChannel)}&limit=50`
    : "?limit=50";

  const [
    ovRes,
    jobsRes,
    inboxRes,
    devicesRes,
    flagsRes,
    sinksRes,
    aiRes,
    sandboxRes,
    mcpRes,
    promptsRes,
    connRes,
    shapesRes,
    crdtRes,
    rtcRes,
    emailRoutesRes,
    emailsRes,
    modPolicyRes,
    modQueueRes,
  ] = await Promise.all([
    apiClient(`${base}/platform-governance/overview`),
    apiClient(`${base}/platform-governance/failed-jobs?limit=50`),
    apiClient(`${base}/notifications/inbox${inboxQuery}`),
    apiClient(`${base}/notifications/devices?limit=50`),
    apiClient(`${base}/flags`),
    apiClient(`${base}/audit-sinks`),
    apiClient(`${base}/ai/config`),
    apiClient(`${base}/sandbox/status`),
    apiClient(`${base}/mcp/tools`),
    apiClient(`${base}/ai/prompts`),
    apiClient(`${base}/connections/providers`),
    apiClient(`${base}/sync/shapes`),
    apiClient(`${base}/crdt/rooms?limit=50`),
    apiClient(`${base}/rtc/config`),
    apiClient(`${base}/inbound-email/routes`),
    apiClient(`${base}/inbound-email/messages?limit=30`),
    apiClient(`${base}/moderation/policy`),
    apiClient(`${base}/moderation/review-queue?limit=30`),
  ]);

  const ovPayload = await readHubJson(ovRes);
  if (!ovRes.ok) {
    throw new Error(extractHubError(ovPayload, fallbackError));
  }

  const readList = async <T>(res: Response, key: string): Promise<T[]> => {
    if (!res.ok) return [];
    const p = await readHubJson(res);
    return Array.isArray(p[key]) ? (p[key] as T[]) : [];
  };

  return {
    overview: ovPayload as unknown as GovernanceOverview,
    failedJobs: await readList<FailedJobEntry>(jobsRes, "jobs"),
    inboxMessages: await readList<InboxMessage>(inboxRes, "messages"),
    pushDevices: await readList<PushDevice>(devicesRes, "devices"),
    flags: await readList<FeatureFlagItem>(flagsRes, "flags"),
    auditSinks: await readList<AuditSinkItem>(sinksRes, "sinks"),
    aiConfig: aiRes.ok ? ((await readHubJson(aiRes)) as unknown as AiConfigStatus) : null,
    sandboxStatus: sandboxRes.ok ? await readHubJson(sandboxRes) : null,
    mcpTools: await readList<Record<string, unknown>>(mcpRes, "tools"),
    aiPrompts: await readList<Record<string, unknown>>(promptsRes, "prompts"),
    connectionProviders: await readList<Record<string, unknown>>(connRes, "providers"),
    syncShapes: await readList<Record<string, unknown>>(shapesRes, "shapes"),
    crdtRooms: await readList<Record<string, unknown>>(crdtRes, "rooms"),
    rtcConfig: rtcRes.ok ? await readHubJson(rtcRes) : null,
    inboundEmailRoutes: await readList<Record<string, unknown>>(emailRoutesRes, "routes"),
    inboundEmails: await readList<Record<string, unknown>>(emailsRes, "messages"),
    moderationPolicy: modPolicyRes.ok ? await readHubJson(modPolicyRes) : null,
    moderationQueue: await readList<Record<string, unknown>>(modQueueRes, "items"),
  };
}
