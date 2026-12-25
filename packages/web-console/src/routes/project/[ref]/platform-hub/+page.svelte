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
    ShieldAlert,
    Terminal,
    Webhook,
  } from "lucide-svelte";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";

  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import PlatformHubCoreTabs from "./PlatformHubCoreTabs.svelte";
  import PlatformHubRuntimeTabs from "./PlatformHubRuntimeTabs.svelte";
  import type {
    AiConfigStatus,
    AuditSinkItem,
    CapabilityRuleEdit,
    DailyUsageRow,
    FailedJobEntry,
    FeatureFlagItem,
    GovernanceOverview,
    HubTab,
    InboxMessage,
    PushDevice,
  } from "./platform-hub-types";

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

<div class="mx-auto max-w-7xl space-y-6 p-6">
  <div class="flex flex-wrap items-start justify-between gap-4">
    <div>
      <h1 class="flex items-center gap-2 text-2xl font-bold">
        <Layers class="h-6 w-6 text-primary" />
        {$t("PlatformHub.title")}
      </h1>
      <p class="mt-1 text-sm text-muted-foreground">{$t("PlatformHub.subtitle")}</p>
    </div>

    <div class="flex items-center gap-3">
      {#if overview}
        <span class="rounded-full border bg-muted px-2.5 py-1 text-xs font-medium">
          {$t("PlatformHub.process_role")}: {overview.process_role}
        </span>
      {/if}
      <Button variant="outline" size="sm" type="button" onclick={() => loadAll(true)} disabled={refreshing || loading}>
        <RefreshCw class="h-4 w-4 {refreshing ? 'animate-spin' : ''}" />
        {$t("PlatformHub.refresh")}
      </Button>
    </div>
  </div>

  <div class="flex flex-wrap gap-2 border-b pb-2">
    <Button variant={activeTab === "governance" ? "default" : "ghost"} size="sm" type="button" onclick={() => (activeTab = "governance")}>
      <Activity class="h-4 w-4" />
      {$t("PlatformHub.tab_governance")}
    </Button>
    <Button variant={activeTab === "messaging" ? "default" : "ghost"} size="sm" type="button" onclick={() => (activeTab = "messaging")}>
      <Bell class="h-4 w-4" />
      {$t("PlatformHub.tab_messaging")} ({inboxMessages.length})
    </Button>
    <Button variant={activeTab === "flags" ? "default" : "ghost"} size="sm" type="button" onclick={() => (activeTab = "flags")}>
      <Flag class="h-4 w-4" />
      {$t("PlatformHub.tab_flags")} ({flags.length})
    </Button>
    <Button variant={activeTab === "sinks_ai" ? "default" : "ghost"} size="sm" type="button" onclick={() => (activeTab = "sinks_ai")}>
      <Webhook class="h-4 w-4" />
      {$t("PlatformHub.tab_sinks_ai")}
    </Button>
    <Button variant={activeTab === "failed_jobs" ? "default" : "ghost"} size="sm" type="button" onclick={() => (activeTab = "failed_jobs")}>
      <ShieldAlert class="h-4 w-4" />
      {$t("PlatformHub.tab_failed_jobs")} ({failedJobs.length})
    </Button>
    <Button variant={activeTab === "runtime_ai" ? "default" : "ghost"} size="sm" type="button" onclick={() => (activeTab = "runtime_ai")}>
      <Terminal class="h-4 w-4" />
      {$t("PlatformHub.tab_runtime_ai")}
    </Button>
    <Button variant={activeTab === "sync_collab" ? "default" : "ghost"} size="sm" type="button" onclick={() => (activeTab = "sync_collab")}>
      <Radio class="h-4 w-4" />
      {$t("PlatformHub.tab_sync_collab")}
    </Button>
    <Button variant={activeTab === "inbound_safety" ? "default" : "ghost"} size="sm" type="button" onclick={() => (activeTab = "inbound_safety")}>
      <Mail class="h-4 w-4" />
      {$t("PlatformHub.tab_inbound_safety")}
    </Button>
  </div>

  {#if loading}
    <div class="flex items-center justify-center gap-2 py-12 text-muted-foreground">
      <Loader2 class="h-5 w-5 animate-spin" />
      <span>{$t("PlatformHub.loading")}</span>
    </div>
  {:else if loadError && !overview}
    <FeedbackNotice tone="danger" message={loadError} />
  {:else}
    <PlatformHubCoreTabs
      {activeTab}
      {overview}
      bind:policyPaused
      bind:policyPauseReason
      bind:ruleEdits
      {savingPolicy}
      {inboxMessages}
      bind:inboxChannel
      {pushDevices}
      {flags}
      bind:newFlagKey
      bind:newFlagValueJson
      bind:newFlagDescription
      {savingFlag}
      {auditSinks}
      bind:newSinkName
      bind:newSinkKind
      bind:newSinkDestination
      {savingSink}
      bind:aiEnabled
      bind:aiDefaultProvider
      bind:aiDefaultModel
      bind:aiRpmLimit
      bind:aiRedactPii
      bind:aiMeteringKey
      bind:aiEnforceEntitlement
      {savingAi}
      {usageFor}
      onSavePolicy={saveGovernancePolicy}
      onToggleCircuit={toggleCircuit}
      onReloadAll={() => void loadAll(true)}
      onClearInbox={clearInbox}
      onRevokeDevice={revokeDevice}
      onUpsertFlag={upsertFlag}
      onRollbackFlag={rollbackFlag}
      onDeleteFlag={deleteFlag}
      onFlushSinks={flushAuditSinks}
      onUpsertSink={upsertAuditSink}
      onDeleteSink={deleteAuditSink}
      onSaveAi={saveAiBridgeConfig}
      onPurgeCache={purgeAllCache}
      onLifecycleSweep={runLifecycleDrySweep}
    />
    <PlatformHubRuntimeTabs
      {activeTab}
      {failedJobs}
      {sandboxStatus}
      bind:sandboxLanguage
      bind:sandboxCode
      {sandboxOutput}
      {runningSandbox}
      {mcpTools}
      {aiPrompts}
      {connectionProviders}
      {rtcConfig}
      {syncShapes}
      {crdtRooms}
      {inboundEmailRoutes}
      {inboundEmails}
      {moderationPolicy}
      {moderationQueue}
      onReplayFailedJob={replayFailedJob}
      onRunSandboxTest={runSandboxTest}
      onClearAiSemanticCache={clearAiSemanticCache}
      onCompactCrdtRoom={compactCrdtRoom}
      onReplayInboundEmail={replayInboundEmail}
      onResolveModerationItem={resolveModerationItem}
    />
  {/if}
</div>
