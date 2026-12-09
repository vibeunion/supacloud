<script lang="ts">
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { onMount } from "svelte";
  import {
    Activity,
    Bell,
    Flag,
    Layers,
    Loader2,
    Mail,
    Radio,
    RefreshCw,
    RotateCcw,
    ShieldAlert,
    ShieldCheck,
    Terminal,
    Trash2,
    Webhook,
  } from "lucide-svelte";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";

  type HubTab =
    | "governance"
    | "messaging"
    | "flags"
    | "sinks_ai"
    | "failed_jobs"
    | "runtime_ai"
    | "sync_collab"
    | "inbound_safety";

  type CircuitSnapshot = {
    capability: string;
    state: "closed" | "open" | "half_open";
    consecutive_failures: number;
    opened_at: string | null;
    retry_after_ms: number;
    last_reason: string | null;
  };

  type DailyUsageRow = {
    capability: string;
    usage_date: string;
    request_count: number;
    units_consumed: number;
    error_count: number;
  };

  type CapabilityRuleEdit = {
    enabled: boolean;
    rpm_limit: string;
    daily_limit: string;
  };

  type GovernancePolicy = {
    project_ref: string;
    paused: boolean;
    pause_reason: string | null;
    capabilities: Record<string, { enabled?: boolean; rpm_limit?: number | null; daily_limit?: number | null }>;
    updated_at: string;
  };

  type GovernanceOverview = {
    project_ref: string;
    process_role: string;
    policy: GovernancePolicy;
    circuits: CircuitSnapshot[];
    daily_usage: DailyUsageRow[];
    snapshots: Record<string, unknown>;
  };

  type FailedJobEntry = {
    subsystem: "media" | "tabular" | "inbound_webhook" | "inbound_email";
    job_id: string;
    status: string;
    summary: string;
    error_message: string | null;
    timestamp: string;
  };

  type InboxMessage = {
    id: string;
    channel: string;
    recipient: string;
    subject: string | null;
    body_preview?: string | null;
    created_at: string;
  };

  type PushDevice = {
    id: string;
    user_id: string | null;
    platform: string;
    token: string;
    revoked_at: string | null;
    created_at: string;
  };

  type FeatureFlagItem = {
    flag_key: string;
    enabled: boolean;
    value_type: "boolean" | "string" | "number" | "json";
    default_value: unknown;
    description: string | null;
    version: number;
  };

  type AuditSinkItem = {
    id: string;
    name: string;
    kind: "webhook" | "siem_cef" | "storage_archive";
    destination: string;
    enabled: boolean;
  };

  type AiConfigStatus = {
    enabled: boolean;
    default_provider: string;
    default_model: string;
    rpm_limit: number | null;
    daily_token_budget: number | null;
    redact_pii: boolean;
    metering_feature_key: string | null;
    metering_enforce_entitlement: boolean;
  };

  const projectRef = $derived(page.params.ref ?? "");
  let activeTab = $state<HubTab>("governance");
  let loading = $state(true);
  let refreshing = $state(false);
  let loadError = $state<string | null>(null);

  let overview = $state<GovernanceOverview | null>(null);
  let policyPaused = $state(false);
  let policyPauseReason = $state("");
  let ruleEdits = $state<Record<string, CapabilityRuleEdit>>({});
  let savingPolicy = $state(false);

  let failedJobs = $state<FailedJobEntry[]>([]);
  let inboxMessages = $state<InboxMessage[]>([]);
  let inboxChannel = $state<"" | "email" | "sms" | "push">("");
  let pushDevices = $state<PushDevice[]>([]);
  let flags = $state<FeatureFlagItem[]>([]);
  let auditSinks = $state<AuditSinkItem[]>([]);
  let aiConfig = $state<AiConfigStatus | null>(null);

  // Flag editor state
  let newFlagKey = $state("");
  let newFlagValueJson = $state("true");
  let newFlagDescription = $state("");
  let savingFlag = $state(false);

  // Audit sink editor state
  let newSinkName = $state("");
  let newSinkKind = $state<"webhook" | "siem_cef" | "storage_archive">("webhook");
  let newSinkDestination = $state("");
  let savingSink = $state(false);

  // AI bridge state
  let aiEnabled = $state(false);
  let aiDefaultProvider = $state("openai");
  let aiDefaultModel = $state("gpt-4o-mini");
  let aiRpmLimit = $state("");
  let aiRedactPii = $state(false);
  let aiMeteringKey = $state("");
  let aiEnforceEntitlement = $state(false);
  let savingAi = $state(false);

  // Wave 4 & closing capabilities state
  let sandboxStatus = $state<Record<string, unknown> | null>(null);
  let sandboxLanguage = $state<"python" | "javascript" | "typescript" | "bash">("javascript");
  let sandboxCode = $state("console.log('supacloud-sandbox-ok')");
  let sandboxOutput = $state<string | null>(null);
  let runningSandbox = $state(false);
  let mcpTools = $state<Array<Record<string, unknown>>>([]);
  let aiPrompts = $state<Array<Record<string, unknown>>>([]);
  let connectionProviders = $state<Array<Record<string, unknown>>>([]);
  let syncShapes = $state<Array<Record<string, unknown>>>([]);
  let crdtRooms = $state<Array<Record<string, unknown>>>([]);
  let rtcConfig = $state<Record<string, unknown> | null>(null);
  let inboundEmailRoutes = $state<Array<Record<string, unknown>>>([]);
  let inboundEmails = $state<Array<Record<string, unknown>>>([]);
  let moderationPolicy = $state<Record<string, unknown> | null>(null);
  let moderationQueue = $state<Array<Record<string, unknown>>>([]);

  async function readJson(response: Response): Promise<Record<string, unknown>> {
    const data: unknown = await response.json().catch(() => ({}));
    return data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  }

  function extractError(payload: Record<string, unknown>, fallback: string): string {
    if (typeof payload.message === "string") return payload.message;
    if (typeof payload.error === "string") return payload.error;
    return fallback;
  }

  function syncPolicyForm(gov: GovernanceOverview) {
    policyPaused = Boolean(gov.policy.paused);
    policyPauseReason = gov.policy.pause_reason ?? "";
    const nextEdits: Record<string, CapabilityRuleEdit> = {};
    for (const circuit of gov.circuits) {
      const rule = gov.policy.capabilities?.[circuit.capability];
      nextEdits[circuit.capability] = {
        enabled: rule?.enabled ?? true,
        rpm_limit: rule?.rpm_limit !== undefined && rule.rpm_limit !== null ? String(rule.rpm_limit) : "",
        daily_limit: rule?.daily_limit !== undefined && rule.daily_limit !== null ? String(rule.daily_limit) : "",
      };
    }
    ruleEdits = nextEdits;
  }

  function syncAiForm(cfg: AiConfigStatus) {
    aiEnabled = Boolean(cfg.enabled);
    aiDefaultProvider = cfg.default_provider || "openai";
    aiDefaultModel = cfg.default_model || "gpt-4o-mini";
    aiRpmLimit = cfg.rpm_limit !== null && cfg.rpm_limit !== undefined ? String(cfg.rpm_limit) : "";
    aiRedactPii = Boolean(cfg.redact_pii);
    aiMeteringKey = cfg.metering_feature_key ?? "";
    aiEnforceEntitlement = Boolean(cfg.metering_enforce_entitlement);
  }

  async function loadAll(silent = false) {
    if (!projectRef) return;
    if (silent) refreshing = true;
    else {
      loading = true;
      loadError = null;
    }

    const base = `/v1/projects/${encodeURIComponent(projectRef)}`;
    try {
      const inboxQuery = inboxChannel ? `?channel=${encodeURIComponent(inboxChannel)}&limit=50` : "?limit=50";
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

      const ovPayload = await readJson(ovRes);
      if (!ovRes.ok) {
        throw new Error(extractError(ovPayload, $t("PlatformHub.load_failed")));
      }
      overview = ovPayload as unknown as GovernanceOverview;
      syncPolicyForm(overview);

      if (jobsRes.ok) {
        const p = await readJson(jobsRes);
        failedJobs = Array.isArray(p.jobs) ? (p.jobs as FailedJobEntry[]) : [];
      }
      if (inboxRes.ok) {
        const p = await readJson(inboxRes);
        inboxMessages = Array.isArray(p.messages) ? (p.messages as InboxMessage[]) : [];
      }
      if (devicesRes.ok) {
        const p = await readJson(devicesRes);
        pushDevices = Array.isArray(p.devices) ? (p.devices as PushDevice[]) : [];
      }
      if (flagsRes.ok) {
        const p = await readJson(flagsRes);
        flags = Array.isArray(p.flags) ? (p.flags as FeatureFlagItem[]) : [];
      }
      if (sinksRes.ok) {
        const p = await readJson(sinksRes);
        auditSinks = Array.isArray(p.sinks) ? (p.sinks as AuditSinkItem[]) : [];
      }
      if (aiRes.ok) {
        const p = await readJson(aiRes);
        aiConfig = p as unknown as AiConfigStatus;
        syncAiForm(aiConfig);
      }
      if (sandboxRes.ok) {
        sandboxStatus = await readJson(sandboxRes);
      }
      if (mcpRes.ok) {
        const p = await readJson(mcpRes);
        mcpTools = Array.isArray(p.tools) ? (p.tools as Array<Record<string, unknown>>) : [];
      }
      if (promptsRes.ok) {
        const p = await readJson(promptsRes);
        aiPrompts = Array.isArray(p.prompts) ? (p.prompts as Array<Record<string, unknown>>) : [];
      }
      if (connRes.ok) {
        const p = await readJson(connRes);
        connectionProviders = Array.isArray(p.providers) ? (p.providers as Array<Record<string, unknown>>) : [];
      }
      if (shapesRes.ok) {
        const p = await readJson(shapesRes);
        syncShapes = Array.isArray(p.shapes) ? (p.shapes as Array<Record<string, unknown>>) : [];
      }
      if (crdtRes.ok) {
        const p = await readJson(crdtRes);
        crdtRooms = Array.isArray(p.rooms) ? (p.rooms as Array<Record<string, unknown>>) : [];
      }
      if (rtcRes.ok) {
        rtcConfig = await readJson(rtcRes);
      }
      if (emailRoutesRes.ok) {
        const p = await readJson(emailRoutesRes);
        inboundEmailRoutes = Array.isArray(p.routes) ? (p.routes as Array<Record<string, unknown>>) : [];
      }
      if (emailsRes.ok) {
        const p = await readJson(emailsRes);
        inboundEmails = Array.isArray(p.messages) ? (p.messages as Array<Record<string, unknown>>) : [];
      }
      if (modPolicyRes.ok) {
        moderationPolicy = await readJson(modPolicyRes);
      }
      if (modQueueRes.ok) {
        const p = await readJson(modQueueRes);
        moderationQueue = Array.isArray(p.items) ? (p.items as Array<Record<string, unknown>>) : [];
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : $t("PlatformHub.load_failed");
      if (!silent) loadError = msg;
      toast.error(msg);
    } finally {
      loading = false;
      refreshing = false;
    }
  }

  async function saveGovernancePolicy() {
    savingPolicy = true;
    try {
      const capabilities: Record<string, { enabled: boolean; rpm_limit: number | null; daily_limit: number | null }> = {};
      for (const [cap, rule] of Object.entries(ruleEdits)) {
        const rpm = rule.rpm_limit.trim() ? Number(rule.rpm_limit) : null;
        const daily = rule.daily_limit.trim() ? Number(rule.daily_limit) : null;
        capabilities[cap] = {
          enabled: rule.enabled,
          rpm_limit: rpm !== null && Number.isFinite(rpm) && rpm > 0 ? Math.trunc(rpm) : null,
          daily_limit: daily !== null && Number.isFinite(daily) && daily > 0 ? Math.trunc(daily) : null,
        };
      }
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/platform-governance/policy`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            paused: policyPaused,
            pause_reason: policyPauseReason.trim() || null,
            capabilities,
          }),
        },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.policy_saved"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    } finally {
      savingPolicy = false;
    }
  }

  async function toggleCircuit(capability: string, action: "trip" | "reset") {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/platform-governance/circuits/${encodeURIComponent(capability)}/${action}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(action === "trip" ? { reason: "Tripped from Web Console Platform Hub" } : {}),
        },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success(action === "trip" ? $t("PlatformHub.circuit_tripped") : $t("PlatformHub.circuit_reset"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function clearInbox() {
    try {
      const qs = inboxChannel ? `?channel=${encodeURIComponent(inboxChannel)}` : "";
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/notifications/inbox${qs}`,
        { method: "DELETE" },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.inbox_cleared"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function revokeDevice(deviceId: string) {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/notifications/devices/${encodeURIComponent(deviceId)}`,
        { method: "DELETE" },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.device_revoked"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function upsertFlag() {
    if (!newFlagKey.trim()) return;
    savingFlag = true;
    try {
      const defaultValue: unknown = JSON.parse(newFlagValueJson);
      const valueType: FeatureFlagItem["value_type"] =
        typeof defaultValue === "boolean"
          ? "boolean"
          : typeof defaultValue === "number"
            ? "number"
            : typeof defaultValue === "string"
              ? "string"
              : "json";
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/flags/${encodeURIComponent(newFlagKey.trim())}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            value_type: valueType,
            default_value: defaultValue,
            description: newFlagDescription.trim() || null,
          }),
        },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.flag_saved"));
      newFlagKey = "";
      newFlagDescription = "";
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    } finally {
      savingFlag = false;
    }
  }

  async function deleteFlag(key: string) {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/flags/${encodeURIComponent(key)}`,
        { method: "DELETE" },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.flag_deleted"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function rollbackFlag(key: string, targetVersion: number) {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/flags/${encodeURIComponent(key)}/rollback`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: targetVersion }),
        },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.flag_rolled_back"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function upsertAuditSink() {
    if (!newSinkName.trim() || !newSinkDestination.trim()) return;
    savingSink = true;
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/audit-sinks`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: newSinkName.trim(),
            kind: newSinkKind,
            destination: newSinkDestination.trim(),
            enabled: true,
          }),
        },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.sink_saved"));
      newSinkName = "";
      newSinkDestination = "";
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    } finally {
      savingSink = false;
    }
  }

  async function deleteAuditSink(sinkId: string) {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/audit-sinks/${encodeURIComponent(sinkId)}`,
        { method: "DELETE" },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.sink_deleted"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function flushAuditSinks() {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/audit-sinks/flush`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ batch_size: 200 }) },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.sinks_flushed"));
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function saveAiBridgeConfig() {
    savingAi = true;
    try {
      const rpm = aiRpmLimit.trim() ? Number(aiRpmLimit) : undefined;
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/ai/config`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: aiEnabled,
            default_provider: aiDefaultProvider.trim(),
            default_model: aiDefaultModel.trim(),
            ...(rpm !== undefined && Number.isFinite(rpm) && rpm > 0 ? { rpm_limit: Math.trunc(rpm) } : {}),
            redact_pii: aiRedactPii,
            metering_feature_key: aiMeteringKey.trim() || null,
            metering_enforce_entitlement: aiEnforceEntitlement,
          }),
        },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.ai_saved"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    } finally {
      savingAi = false;
    }
  }

  async function purgeAllCache() {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/cache/purge`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ purge_all: true }) },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.cache_purged"));
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function runLifecycleDrySweep() {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/compliance/lifecycle/sweep`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dry_run: true }) },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.sweep_completed"));
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function replayFailedJob(job: FailedJobEntry) {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/platform-governance/failed-jobs/replay`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ subsystem: job.subsystem, job_id: job.job_id }),
        },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.job_replayed"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function runSandboxTest() {
    if (!sandboxCode.trim()) return;
    runningSandbox = true;
    sandboxOutput = null;
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/sandbox/exec`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ language: sandboxLanguage, code: sandboxCode }),
        },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      sandboxOutput = JSON.stringify(payload, null, 2);
      toast.success($t("PlatformHub.sandbox_executed"));
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    } finally {
      runningSandbox = false;
    }
  }

  async function clearAiSemanticCache() {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/ai/cache`,
        { method: "DELETE" },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.ai_cache_cleared"));
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function compactCrdtRoom(roomId: string) {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/crdt/rooms/${encodeURIComponent(roomId)}/snapshot`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.crdt_compacted"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function replayInboundEmail(emailId: string) {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/inbound-email/messages/${encodeURIComponent(emailId)}/replay`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.email_replayed"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  async function resolveModerationItem(itemId: string, resolution: "approve" | "reject") {
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/moderation/review-queue/${encodeURIComponent(itemId)}/resolve`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ resolution }),
        },
      );
      const payload = await readJson(res);
      if (!res.ok) throw new Error(extractError(payload, $t("PlatformHub.action_failed")));
      toast.success($t("PlatformHub.moderation_resolved"));
      await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
    }
  }

  function usageFor(cap: string): DailyUsageRow | undefined {
    return overview?.daily_usage.find((row) => row.capability === cap);
  }

  onMount(() => {
    void loadAll();
  });
</script>

<div class="space-y-6 p-6 max-w-7xl mx-auto">
  <div class="flex flex-wrap items-start justify-between gap-4">
    <div>
      <h1 class="text-2xl font-bold flex items-center gap-2">
        <Layers class="w-6 h-6 text-brand" />
        {$t("PlatformHub.title")}
      </h1>
      <p class="text-sm text-muted-foreground mt-1">{$t("PlatformHub.subtitle")}</p>
    </div>

    <div class="flex items-center gap-3">
      {#if overview}
        <span class="px-2.5 py-1 rounded-full text-xs font-medium bg-muted border">
          {$t("PlatformHub.process_role")}: {overview.process_role}
        </span>
      {/if}
      <button
        type="button"
        onclick={() => loadAll(true)}
        disabled={refreshing || loading}
        class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md border hover:bg-muted disabled:opacity-50"
      >
        <RefreshCw class="w-4 h-4 {refreshing ? 'animate-spin' : ''}" />
        {$t("PlatformHub.refresh")}
      </button>
    </div>
  </div>

  <!-- Tab Navigation -->
  <div class="flex flex-wrap gap-2 border-b pb-2">
    <button
      type="button"
      onclick={() => (activeTab = "governance")}
      class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md {activeTab === 'governance' ? 'bg-brand text-white font-medium' : 'hover:bg-muted text-muted-foreground'}"
    >
      <Activity class="w-4 h-4" />
      {$t("PlatformHub.tab_governance")}
    </button>
    <button
      type="button"
      onclick={() => (activeTab = "messaging")}
      class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md {activeTab === 'messaging' ? 'bg-brand text-white font-medium' : 'hover:bg-muted text-muted-foreground'}"
    >
      <Bell class="w-4 h-4" />
      {$t("PlatformHub.tab_messaging")} ({inboxMessages.length})
    </button>
    <button
      type="button"
      onclick={() => (activeTab = "flags")}
      class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md {activeTab === 'flags' ? 'bg-brand text-white font-medium' : 'hover:bg-muted text-muted-foreground'}"
    >
      <Flag class="w-4 h-4" />
      {$t("PlatformHub.tab_flags")} ({flags.length})
    </button>
    <button
      type="button"
      onclick={() => (activeTab = "sinks_ai")}
      class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md {activeTab === 'sinks_ai' ? 'bg-brand text-white font-medium' : 'hover:bg-muted text-muted-foreground'}"
    >
      <Webhook class="w-4 h-4" />
      {$t("PlatformHub.tab_sinks_ai")}
    </button>
    <button
      type="button"
      onclick={() => (activeTab = "failed_jobs")}
      class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md {activeTab === 'failed_jobs' ? 'bg-brand text-white font-medium' : 'hover:bg-muted text-muted-foreground'}"
    >
      <ShieldAlert class="w-4 h-4" />
      {$t("PlatformHub.tab_failed_jobs")} ({failedJobs.length})
    </button>
    <button
      type="button"
      onclick={() => (activeTab = "runtime_ai")}
      class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md {activeTab === 'runtime_ai' ? 'bg-brand text-white font-medium' : 'hover:bg-muted text-muted-foreground'}"
    >
      <Terminal class="w-4 h-4" />
      {$t("PlatformHub.tab_runtime_ai")}
    </button>
    <button
      type="button"
      onclick={() => (activeTab = "sync_collab")}
      class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md {activeTab === 'sync_collab' ? 'bg-brand text-white font-medium' : 'hover:bg-muted text-muted-foreground'}"
    >
      <Radio class="w-4 h-4" />
      {$t("PlatformHub.tab_sync_collab")}
    </button>
    <button
      type="button"
      onclick={() => (activeTab = "inbound_safety")}
      class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md {activeTab === 'inbound_safety' ? 'bg-brand text-white font-medium' : 'hover:bg-muted text-muted-foreground'}"
    >
      <Mail class="w-4 h-4" />
      {$t("PlatformHub.tab_inbound_safety")}
    </button>
  </div>

  {#if loading}
    <div class="flex items-center gap-2 py-12 justify-center text-muted-foreground">
      <Loader2 class="w-5 h-5 animate-spin" />
      <span>{$t("PlatformHub.loading")}</span>
    </div>
  {:else if loadError && !overview}
    <div class="p-4 rounded-lg border border-destructive/40 bg-destructive/10 text-destructive text-sm">
      {loadError}
    </div>
  {:else if activeTab === "governance" && overview}
    <!-- Kill Switch & Capability Quotas -->
    <div class="rounded-lg border p-4 space-y-4 bg-card">
      <div class="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 class="text-base font-semibold">{$t("PlatformHub.kill_switch")}</h2>
          <label class="inline-flex items-center gap-2 mt-2 text-sm cursor-pointer">
            <input type="checkbox" bind:checked={policyPaused} class="rounded border" />
            <span>{$t("PlatformHub.paused_label")}</span>
          </label>
        </div>
        <button
          type="button"
          onclick={saveGovernancePolicy}
          disabled={savingPolicy}
          class="px-4 py-1.5 rounded-md bg-brand text-white text-sm font-medium hover:opacity-90 disabled:opacity-50"
        >
          {savingPolicy ? "..." : $t("PlatformHub.save_policy")}
        </button>
      </div>
      {#if policyPaused}
        <input
          type="text"
          bind:value={policyPauseReason}
          placeholder={$t("PlatformHub.pause_reason")}
          class="w-full px-3 py-1.5 text-sm rounded-md border bg-background"
        />
      {/if}
    </div>

    <div class="rounded-lg border overflow-x-auto bg-card">
      <table class="w-full text-sm">
        <thead class="bg-muted/50 text-left">
          <tr>
            <th class="p-3 font-medium">{$t("PlatformHub.capability")}</th>
            <th class="p-3 font-medium">{$t("PlatformHub.enabled")}</th>
            <th class="p-3 font-medium">{$t("PlatformHub.rpm_limit")}</th>
            <th class="p-3 font-medium">{$t("PlatformHub.daily_limit")}</th>
            <th class="p-3 font-medium">{$t("PlatformHub.usage_today")}</th>
            <th class="p-3 font-medium">{$t("PlatformHub.circuit_state")}</th>
            <th class="p-3 font-medium text-right">{$t("PlatformHub.actions")}</th>
          </tr>
        </thead>
        <tbody class="divide-y">
          {#each overview.circuits as circuit}
            {@const edit = ruleEdits[circuit.capability]}
            {@const usage = usageFor(circuit.capability)}
            <tr>
              <td class="p-3 font-mono font-medium">{circuit.capability}</td>
              <td class="p-3">
                {#if edit}
                  <input type="checkbox" bind:checked={edit.enabled} />
                {/if}
              </td>
              <td class="p-3">
                {#if edit}
                  <input
                    type="number"
                    min="1"
                    bind:value={edit.rpm_limit}
                    placeholder="∞"
                    class="w-24 px-2 py-1 rounded border bg-background text-xs"
                  />
                {/if}
              </td>
              <td class="p-3">
                {#if edit}
                  <input
                    type="number"
                    min="1"
                    bind:value={edit.daily_limit}
                    placeholder="∞"
                    class="w-28 px-2 py-1 rounded border bg-background text-xs"
                  />
                {/if}
              </td>
              <td class="p-3 font-mono text-xs">
                {usage?.request_count ?? 0} / {usage?.error_count ?? 0}
              </td>
              <td class="p-3">
                <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs {circuit.state === 'open' ? 'bg-destructive/15 text-destructive' : 'bg-emerald-500/15 text-emerald-600'}">
                  {#if circuit.state === "open"}
                    <ShieldAlert class="w-3 h-3" />
                  {:else}
                    <ShieldCheck class="w-3 h-3" />
                  {/if}
                  {circuit.state}
                </span>
              </td>
              <td class="p-3 text-right space-x-2">
                <button
                  type="button"
                  onclick={() => toggleCircuit(circuit.capability, "trip")}
                  class="px-2 py-1 text-xs rounded border hover:bg-muted"
                >
                  {$t("PlatformHub.trip")}
                </button>
                <button
                  type="button"
                  onclick={() => toggleCircuit(circuit.capability, "reset")}
                  class="px-2 py-1 text-xs rounded border hover:bg-muted"
                >
                  {$t("PlatformHub.reset")}
                </button>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if activeTab === "messaging"}
    <!-- Dev Inbox & Push Devices -->
    <div class="rounded-lg border p-4 space-y-4 bg-card">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="text-base font-semibold">{$t("PlatformHub.inbox_title")}</h2>
        <div class="flex items-center gap-2">
          <select bind:value={inboxChannel} onchange={() => loadAll(true)} class="px-2 py-1 text-sm rounded border bg-background">
            <option value="">all</option>
            <option value="email">email</option>
            <option value="sms">sms</option>
            <option value="push">push</option>
          </select>
          <button type="button" onclick={clearInbox} class="inline-flex items-center gap-1 px-3 py-1 text-xs rounded border text-destructive hover:bg-destructive/10">
            <Trash2 class="w-3.5 h-3.5" />
            {$t("PlatformHub.clear_inbox")}
          </button>
        </div>
      </div>
      {#if inboxMessages.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_inbox")}</p>
      {:else}
        <div class="divide-y border rounded-md">
          {#each inboxMessages as msg}
            <div class="p-3 text-sm flex items-start justify-between gap-4">
              <div>
                <div class="font-medium">[{msg.channel}] {msg.subject ?? "(no subject)"} → {msg.recipient}</div>
                {#if msg.body_preview}
                  <div class="text-xs text-muted-foreground mt-1">{msg.body_preview}</div>
                {/if}
              </div>
              <span class="text-xs text-muted-foreground whitespace-nowrap">{msg.created_at}</span>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <h2 class="text-base font-semibold">{$t("PlatformHub.devices_title")}</h2>
      {#if pushDevices.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_devices")}</p>
      {:else}
        <div class="divide-y border rounded-md">
          {#each pushDevices as dev}
            <div class="p-3 text-sm flex items-center justify-between gap-4">
              <div>
                <span class="font-mono font-medium">{dev.platform}</span>
                <span class="text-muted-foreground ml-2">{dev.user_id ?? "anonymous"}</span>
                <div class="text-xs font-mono text-muted-foreground truncate max-w-md">{dev.token}</div>
              </div>
              <button type="button" onclick={() => revokeDevice(dev.id)} class="px-2.5 py-1 text-xs rounded border text-destructive hover:bg-destructive/10">
                {$t("PlatformHub.revoke")}
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {:else if activeTab === "flags"}
    <!-- Feature Flags -->
    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <h2 class="text-base font-semibold">{$t("PlatformHub.flags_title")}</h2>
      <div class="grid grid-cols-1 md:grid-cols-4 gap-2">
        <input type="text" bind:value={newFlagKey} placeholder={$t("PlatformHub.flag_key")} class="px-3 py-1.5 text-sm rounded border bg-background" />
        <input type="text" bind:value={newFlagValueJson} placeholder={$t("PlatformHub.default_value_json")} class="px-3 py-1.5 text-sm rounded border bg-background font-mono" />
        <input type="text" bind:value={newFlagDescription} placeholder={$t("PlatformHub.flag_description")} class="px-3 py-1.5 text-sm rounded border bg-background" />
        <button type="button" onclick={upsertFlag} disabled={savingFlag || !newFlagKey.trim()} class="px-3 py-1.5 text-sm rounded bg-brand text-white disabled:opacity-50">
          {$t("PlatformHub.upsert_flag")}
        </button>
      </div>
      {#if flags.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_flags")}</p>
      {:else}
        <div class="divide-y border rounded-md">
          {#each flags as flag}
            <div class="p-3 text-sm flex items-center justify-between gap-4">
              <div>
                <div class="font-mono font-medium">{flag.flag_key} <span class="text-xs text-muted-foreground">v{flag.version} ({flag.value_type})</span></div>
                <div class="text-xs text-muted-foreground font-mono mt-0.5">default: {JSON.stringify(flag.default_value)}</div>
              </div>
              <div class="flex items-center gap-2">
                {#if flag.version > 1}
                  <button type="button" onclick={() => rollbackFlag(flag.flag_key, flag.version - 1)} class="px-2 py-1 text-xs rounded border hover:bg-muted">
                    {$t("PlatformHub.rollback_v1")}
                  </button>
                {/if}
                <button type="button" onclick={() => deleteFlag(flag.flag_key)} class="px-2 py-1 text-xs rounded border text-destructive hover:bg-destructive/10">
                  <Trash2 class="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {:else if activeTab === "sinks_ai"}
    <!-- Audit Sinks & AI Bridge -->
    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <div class="flex items-center justify-between">
        <h2 class="text-base font-semibold">{$t("PlatformHub.sinks_title")}</h2>
        <button type="button" onclick={flushAuditSinks} class="px-3 py-1 text-xs rounded border hover:bg-muted">
          {$t("PlatformHub.flush_sinks")}
        </button>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-4 gap-2">
        <input type="text" bind:value={newSinkName} placeholder={$t("PlatformHub.sink_name")} class="px-3 py-1.5 text-sm rounded border bg-background" />
        <select bind:value={newSinkKind} class="px-3 py-1.5 text-sm rounded border bg-background">
          <option value="webhook">webhook</option>
          <option value="siem_cef">siem_cef</option>
          <option value="storage_archive">storage_archive</option>
        </select>
        <input type="text" bind:value={newSinkDestination} placeholder={$t("PlatformHub.sink_destination")} class="px-3 py-1.5 text-sm rounded border bg-background" />
        <button type="button" onclick={upsertAuditSink} disabled={savingSink || !newSinkName.trim()} class="px-3 py-1.5 text-sm rounded bg-brand text-white disabled:opacity-50">
          {$t("PlatformHub.add_sink")}
        </button>
      </div>
      {#if auditSinks.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_sinks")}</p>
      {:else}
        <div class="divide-y border rounded-md">
          {#each auditSinks as sink}
            <div class="p-3 text-sm flex items-center justify-between gap-4">
              <div>
                <span class="font-medium">{sink.name}</span>
                <span class="ml-2 text-xs font-mono text-muted-foreground">[{sink.kind}] {sink.destination}</span>
              </div>
              <button type="button" onclick={() => deleteAuditSink(sink.id)} class="px-2 py-1 text-xs rounded border text-destructive hover:bg-destructive/10">
                <Trash2 class="w-3.5 h-3.5" />
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <div class="flex items-center justify-between">
        <h2 class="text-base font-semibold">{$t("PlatformHub.ai_bridge_title")}</h2>
        <button type="button" onclick={saveAiBridgeConfig} disabled={savingAi} class="px-3 py-1.5 text-xs rounded bg-brand text-white disabled:opacity-50">
          {$t("PlatformHub.save_ai")}
        </button>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-3 gap-3 text-sm">
        <label class="flex items-center gap-2">
          <input type="checkbox" bind:checked={aiEnabled} />
          <span>{$t("PlatformHub.enabled")}</span>
        </label>
        <label class="flex items-center gap-2">
          <input type="checkbox" bind:checked={aiRedactPii} />
          <span>{$t("PlatformHub.redact_pii")}</span>
        </label>
        <label class="flex items-center gap-2">
          <input type="checkbox" bind:checked={aiEnforceEntitlement} />
          <span>{$t("PlatformHub.enforce_entitlement")}</span>
        </label>
        <input type="text" bind:value={aiDefaultProvider} placeholder={$t("PlatformHub.default_provider")} class="px-3 py-1.5 rounded border bg-background" />
        <input type="text" bind:value={aiDefaultModel} placeholder={$t("PlatformHub.default_model")} class="px-3 py-1.5 rounded border bg-background" />
        <input type="text" bind:value={aiMeteringKey} placeholder={$t("PlatformHub.metering_feature_key")} class="px-3 py-1.5 rounded border bg-background" />
        <input type="number" min="1" bind:value={aiRpmLimit} placeholder={$t("PlatformHub.rpm_limit")} class="px-3 py-1.5 rounded border bg-background" />
      </div>
    </div>

    <div class="rounded-lg border p-4 flex flex-wrap items-center justify-between gap-3 bg-card">
      <h2 class="text-base font-semibold">{$t("PlatformHub.maintenance_title")}</h2>
      <div class="flex gap-2">
        <button type="button" onclick={purgeAllCache} class="px-3 py-1.5 text-xs rounded border hover:bg-muted">
          {$t("PlatformHub.purge_all_cache")}
        </button>
        <button type="button" onclick={runLifecycleDrySweep} class="px-3 py-1.5 text-xs rounded border hover:bg-muted">
          {$t("PlatformHub.lifecycle_sweep")}
        </button>
      </div>
    </div>
  {:else if activeTab === "failed_jobs"}
    <!-- Failed Jobs & Replay -->
    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <h2 class="text-base font-semibold">{$t("PlatformHub.failed_jobs_title")}</h2>
      {#if failedJobs.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_failed_jobs")}</p>
      {:else}
        <div class="divide-y border rounded-md">
          {#each failedJobs as job}
            <div class="p-3 text-sm flex items-center justify-between gap-4">
              <div>
                <div class="font-medium">
                  <span class="font-mono text-xs px-1.5 py-0.5 rounded bg-muted mr-2">{job.subsystem}</span>
                  {job.summary}
                </div>
                {#if job.error_message}
                  <div class="text-xs text-destructive mt-1">{job.error_message}</div>
                {/if}
                <div class="text-xs text-muted-foreground mt-0.5 font-mono">{job.job_id} · {job.timestamp}</div>
              </div>
              <button type="button" onclick={() => replayFailedJob(job)} class="inline-flex items-center gap-1 px-3 py-1.5 text-xs rounded border hover:bg-muted">
                <RotateCcw class="w-3.5 h-3.5" />
                {$t("PlatformHub.replay")}
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {:else if activeTab === "runtime_ai"}
    <!-- Sandbox, MCP Gateway & AI Prompts -->
    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="text-base font-semibold">{$t("PlatformHub.sandbox_title")}</h2>
        <span class="text-xs font-mono px-2 py-0.5 rounded bg-muted">
          runtime: {String(sandboxStatus?.runtime ?? "configured")}
        </span>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <select bind:value={sandboxLanguage} class="px-2 py-1.5 text-sm rounded border bg-background">
          <option value="javascript">javascript</option>
          <option value="typescript">typescript</option>
          <option value="python">python</option>
          <option value="bash">bash</option>
        </select>
        <input type="text" bind:value={sandboxCode} class="flex-1 min-w-60 px-3 py-1.5 text-sm rounded border bg-background font-mono" />
        <button type="button" onclick={runSandboxTest} disabled={runningSandbox} class="px-3 py-1.5 text-xs rounded bg-brand text-white disabled:opacity-50">
          {runningSandbox ? "..." : $t("PlatformHub.sandbox_run")}
        </button>
      </div>
      {#if sandboxOutput}
        <pre class="p-3 text-xs rounded bg-muted overflow-x-auto">{sandboxOutput}</pre>
      {/if}
    </div>

    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <div class="flex items-center justify-between">
        <h2 class="text-base font-semibold">{$t("PlatformHub.mcp_tools_title")} ({mcpTools.length})</h2>
        <button type="button" onclick={clearAiSemanticCache} class="px-3 py-1 text-xs rounded border hover:bg-muted">
          {$t("PlatformHub.ai_clear_cache")}
        </button>
      </div>
      {#if mcpTools.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_mcp_tools")}</p>
      {:else}
        <div class="divide-y border rounded-md">
          {#each mcpTools as tool}
            <div class="p-3 text-sm flex items-center justify-between">
              <span class="font-mono font-medium">{String(tool.name ?? tool.tool_name ?? "")}</span>
              <span class="text-xs text-muted-foreground">{String(tool.description ?? "")}</span>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <h2 class="text-base font-semibold">{$t("PlatformHub.ai_prompts_title")} ({aiPrompts.length})</h2>
      {#if aiPrompts.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_ai_prompts")}</p>
      {:else}
        <div class="divide-y border rounded-md">
          {#each aiPrompts as prompt}
            <div class="p-3 text-sm flex items-center justify-between">
              <span class="font-mono">{String(prompt.prompt_key ?? "")}</span>
              <span class="text-xs text-muted-foreground">v{String(prompt.active_version ?? prompt.version ?? 1)}</span>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {:else if activeTab === "sync_collab"}
    <!-- Connections, Local-First Sync, CRDT & RTC -->
    <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
      <div class="rounded-lg border p-4 space-y-2 bg-card">
        <h2 class="text-base font-semibold">{$t("PlatformHub.connections_title")} ({connectionProviders.length})</h2>
        {#if connectionProviders.length === 0}
          <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_items")}</p>
        {:else}
          <ul class="text-sm divide-y border rounded">
            {#each connectionProviders as p}
              <li class="p-2 flex justify-between font-mono text-xs">
                <span>{String(p.provider ?? "")}</span>
                <span>{Boolean(p.enabled) ? "enabled" : "disabled"}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </div>

      <div class="rounded-lg border p-4 space-y-2 bg-card">
        <h2 class="text-base font-semibold">{$t("PlatformHub.rtc_title")}</h2>
        <div class="text-xs font-mono text-muted-foreground space-y-1">
          <div>TURN: {String(rtcConfig?.turn_urls ?? rtcConfig?.turn_configured ?? "not configured")}</div>
          <div>LiveKit: {String(rtcConfig?.livekit_url ?? rtcConfig?.livekit_configured ?? "not configured")}</div>
        </div>
      </div>
    </div>

    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <h2 class="text-base font-semibold">{$t("PlatformHub.sync_shapes_title")} ({syncShapes.length})</h2>
      {#if syncShapes.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_items")}</p>
      {:else}
        <div class="divide-y border rounded-md">
          {#each syncShapes as shape}
            <div class="p-2.5 text-sm flex justify-between font-mono text-xs">
              <span>{String(shape.shape_key ?? "")}</span>
              <span class="text-muted-foreground">{String(shape.schema_name ?? "public")}.{String(shape.table_name ?? "")}</span>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <h2 class="text-base font-semibold">{$t("PlatformHub.crdt_rooms_title")} ({crdtRooms.length})</h2>
      {#if crdtRooms.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_items")}</p>
      {:else}
        <div class="divide-y border rounded-md">
          {#each crdtRooms as room}
            <div class="p-3 text-sm flex items-center justify-between gap-4">
              <div class="font-mono text-xs">
                {String(room.room_id ?? "")} · mode={String(room.mode ?? "lww_json")} · seq={String(room.latest_seq ?? 0)}
              </div>
              <button
                type="button"
                onclick={() => compactCrdtRoom(String(room.room_id ?? ""))}
                class="px-2.5 py-1 text-xs rounded border hover:bg-muted"
              >
                {$t("PlatformHub.crdt_compact")}
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {:else if activeTab === "inbound_safety"}
    <!-- Inbound Email Gateway & Content Moderation -->
    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <h2 class="text-base font-semibold">{$t("PlatformHub.inbound_email_title")} ({inboundEmailRoutes.length} routes · {inboundEmails.length} messages)</h2>
      {#if inboundEmails.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_items")}</p>
      {:else}
        <div class="divide-y border rounded-md">
          {#each inboundEmails as msg}
            <div class="p-3 text-sm flex items-center justify-between gap-4">
              <div>
                <div class="font-medium">[{String(msg.status ?? "")}] {String(msg.subject ?? "(no subject)")}</div>
                <div class="text-xs text-muted-foreground font-mono">from {String(msg.from_address ?? "")}</div>
              </div>
              <button
                type="button"
                onclick={() => replayInboundEmail(String(msg.id ?? ""))}
                class="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border hover:bg-muted"
              >
                <RotateCcw class="w-3 h-3" />
                {$t("PlatformHub.replay")}
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="rounded-lg border p-4 space-y-3 bg-card">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="text-base font-semibold">{$t("PlatformHub.moderation_title")} ({moderationQueue.length})</h2>
        <span class="text-xs font-mono px-2 py-0.5 rounded bg-muted">
          provider: {String(moderationPolicy?.provider ?? "local")}
        </span>
      </div>
      {#if moderationQueue.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_items")}</p>
      {:else}
        <div class="divide-y border rounded-md">
          {#each moderationQueue as item}
            <div class="p-3 text-sm flex items-center justify-between gap-4">
              <div>
                <div class="font-medium">[{String(item.status ?? "")}] {String(item.content_preview ?? item.source_ref ?? item.id)}</div>
                <div class="text-xs text-muted-foreground font-mono">before={String(item.decision_before ?? "")}</div>
              </div>
              {#if item.status === "pending"}
                <div class="flex gap-2">
                  <button
                    type="button"
                    onclick={() => resolveModerationItem(String(item.id ?? ""), "approve")}
                    class="px-2.5 py-1 text-xs rounded border text-emerald-600 hover:bg-emerald-500/10"
                  >
                    {$t("PlatformHub.approve")}
                  </button>
                  <button
                    type="button"
                    onclick={() => resolveModerationItem(String(item.id ?? ""), "reject")}
                    class="px-2.5 py-1 text-xs rounded border text-destructive hover:bg-destructive/10"
                  >
                    {$t("PlatformHub.reject")}
                  </button>
                </div>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>
