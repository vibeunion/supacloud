<script lang="ts">
  import { page } from "$app/state";
  import { onMount } from "svelte";
  import { Loader2 } from "lucide-svelte";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import PlatformHubCoreTabs from "./PlatformHubCoreTabs.svelte";
  import PlatformHubHeaderTabs from "./PlatformHubHeaderTabs.svelte";
  import PlatformHubRuntimeTabs from "./PlatformHubRuntimeTabs.svelte";
  import { fetchPlatformHubBundle, requestHubMutation } from "./platform-hub-api";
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

  let newFlagKey = $state("");
  let newFlagValueJson = $state("true");
  let newFlagDescription = $state("");
  let savingFlag = $state(false);

  let newSinkName = $state("");
  let newSinkKind = $state<"webhook" | "siem_cef" | "storage_archive">("webhook");
  let newSinkDestination = $state("");
  let savingSink = $state(false);

  let aiEnabled = $state(false);
  let aiDefaultProvider = $state("openai");
  let aiDefaultModel = $state("gpt-4o-mini");
  let aiRpmLimit = $state("");
  let aiRedactPii = $state(false);
  let aiMeteringKey = $state("");
  let aiEnforceEntitlement = $state(false);
  let savingAi = $state(false);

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

  const baseUrl = $derived(`/v1/projects/${encodeURIComponent(projectRef)}`);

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

    try {
      const bundle = await fetchPlatformHubBundle(projectRef, inboxChannel, $t("PlatformHub.load_failed"));
      overview = bundle.overview;
      syncPolicyForm(overview);
      failedJobs = bundle.failedJobs;
      inboxMessages = bundle.inboxMessages;
      pushDevices = bundle.pushDevices;
      flags = bundle.flags;
      auditSinks = bundle.auditSinks;
      if (bundle.aiConfig) {
        aiConfig = bundle.aiConfig;
        syncAiForm(aiConfig);
      }
      sandboxStatus = bundle.sandboxStatus;
      mcpTools = bundle.mcpTools;
      aiPrompts = bundle.aiPrompts;
      connectionProviders = bundle.connectionProviders;
      syncShapes = bundle.syncShapes;
      crdtRooms = bundle.crdtRooms;
      rtcConfig = bundle.rtcConfig;
      inboundEmailRoutes = bundle.inboundEmailRoutes;
      inboundEmails = bundle.inboundEmails;
      moderationPolicy = bundle.moderationPolicy;
      moderationQueue = bundle.moderationQueue;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : $t("PlatformHub.load_failed");
      if (!silent) loadError = msg;
      toast.error(msg);
    } finally {
      loading = false;
      refreshing = false;
    }
  }

  async function runHubAction(
    action: () => Promise<void>,
    successKey?: string,
    reload = false,
  ) {
    try {
      await action();
      if (successKey) toast.success($t(successKey));
      if (reload) await loadAll(true);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("PlatformHub.action_failed"));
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
      await runHubAction(
        async () => {
          await requestHubMutation(`${baseUrl}/platform-governance/policy`, "PUT", $t("PlatformHub.action_failed"), {
            paused: policyPaused,
            pause_reason: policyPauseReason.trim() || null,
            capabilities,
          });
        },
        "PlatformHub.policy_saved",
        true,
      );
    } finally {
      savingPolicy = false;
    }
  }

  async function toggleCircuit(capability: string, action: "trip" | "reset") {
    await runHubAction(
      async () => {
        await requestHubMutation(
          `${baseUrl}/platform-governance/circuits/${encodeURIComponent(capability)}/${action}`,
          "POST",
          $t("PlatformHub.action_failed"),
          action === "trip" ? { reason: "Tripped from Web Console Platform Hub" } : {},
        );
      },
      action === "trip" ? "PlatformHub.circuit_tripped" : "PlatformHub.circuit_reset",
      true,
    );
  }

  async function clearInbox() {
    const qs = inboxChannel ? `?channel=${encodeURIComponent(inboxChannel)}` : "";
    await runHubAction(
      async () => {
        await requestHubMutation(`${baseUrl}/notifications/inbox${qs}`, "DELETE", $t("PlatformHub.action_failed"));
      },
      "PlatformHub.inbox_cleared",
      true,
    );
  }

  async function revokeDevice(deviceId: string) {
    await runHubAction(
      async () => {
        await requestHubMutation(
          `${baseUrl}/notifications/devices/${encodeURIComponent(deviceId)}`,
          "DELETE",
          $t("PlatformHub.action_failed"),
        );
      },
      "PlatformHub.device_revoked",
      true,
    );
  }

  async function upsertFlag() {
    if (!newFlagKey.trim()) return;
    savingFlag = true;
    try {
      await runHubAction(
        async () => {
          const defaultValue: unknown = JSON.parse(newFlagValueJson);
          const valueType: FeatureFlagItem["value_type"] =
            typeof defaultValue === "boolean"
              ? "boolean"
              : typeof defaultValue === "number"
                ? "number"
                : typeof defaultValue === "string"
                  ? "string"
                  : "json";
          await requestHubMutation(
            `${baseUrl}/flags/${encodeURIComponent(newFlagKey.trim())}`,
            "PUT",
            $t("PlatformHub.action_failed"),
            {
              enabled: true,
              value_type: valueType,
              default_value: defaultValue,
              description: newFlagDescription.trim() || null,
            },
          );
          newFlagKey = "";
          newFlagDescription = "";
        },
        "PlatformHub.flag_saved",
        true,
      );
    } finally {
      savingFlag = false;
    }
  }

  async function deleteFlag(key: string) {
    await runHubAction(
      async () => {
        await requestHubMutation(`${baseUrl}/flags/${encodeURIComponent(key)}`, "DELETE", $t("PlatformHub.action_failed"));
      },
      "PlatformHub.flag_deleted",
      true,
    );
  }

  async function rollbackFlag(key: string, targetVersion: number) {
    await runHubAction(
      async () => {
        await requestHubMutation(
          `${baseUrl}/flags/${encodeURIComponent(key)}/rollback`,
          "POST",
          $t("PlatformHub.action_failed"),
          { version: targetVersion },
        );
      },
      "PlatformHub.flag_rolled_back",
      true,
    );
  }

  async function upsertAuditSink() {
    if (!newSinkName.trim() || !newSinkDestination.trim()) return;
    savingSink = true;
    try {
      await runHubAction(
        async () => {
          await requestHubMutation(`${baseUrl}/audit-sinks`, "POST", $t("PlatformHub.action_failed"), {
            name: newSinkName.trim(),
            kind: newSinkKind,
            destination: newSinkDestination.trim(),
            enabled: true,
          });
          newSinkName = "";
          newSinkDestination = "";
        },
        "PlatformHub.sink_saved",
        true,
      );
    } finally {
      savingSink = false;
    }
  }

  async function deleteAuditSink(sinkId: string) {
    await runHubAction(
      async () => {
        await requestHubMutation(
          `${baseUrl}/audit-sinks/${encodeURIComponent(sinkId)}`,
          "DELETE",
          $t("PlatformHub.action_failed"),
        );
      },
      "PlatformHub.sink_deleted",
      true,
    );
  }

  async function flushAuditSinks() {
    await runHubAction(
      async () => {
        await requestHubMutation(`${baseUrl}/audit-sinks/flush`, "POST", $t("PlatformHub.action_failed"), {
          batch_size: 200,
        });
      },
      "PlatformHub.sinks_flushed",
    );
  }

  async function saveAiBridgeConfig() {
    savingAi = true;
    try {
      await runHubAction(
        async () => {
          const rpm = aiRpmLimit.trim() ? Number(aiRpmLimit) : undefined;
          await requestHubMutation(`${baseUrl}/ai/config`, "PUT", $t("PlatformHub.action_failed"), {
            enabled: aiEnabled,
            default_provider: aiDefaultProvider.trim(),
            default_model: aiDefaultModel.trim(),
            ...(rpm !== undefined && Number.isFinite(rpm) && rpm > 0 ? { rpm_limit: Math.trunc(rpm) } : {}),
            redact_pii: aiRedactPii,
            metering_feature_key: aiMeteringKey.trim() || null,
            metering_enforce_entitlement: aiEnforceEntitlement,
          });
        },
        "PlatformHub.ai_saved",
        true,
      );
    } finally {
      savingAi = false;
    }
  }

  async function purgeAllCache() {
    await runHubAction(
      async () => {
        await requestHubMutation(`${baseUrl}/cache/purge`, "POST", $t("PlatformHub.action_failed"), { purge_all: true });
      },
      "PlatformHub.cache_purged",
    );
  }

  async function runLifecycleDrySweep() {
    await runHubAction(
      async () => {
        await requestHubMutation(`${baseUrl}/compliance/lifecycle/sweep`, "POST", $t("PlatformHub.action_failed"), {
          dry_run: true,
        });
      },
      "PlatformHub.sweep_completed",
    );
  }

  async function replayFailedJob(job: FailedJobEntry) {
    await runHubAction(
      async () => {
        await requestHubMutation(
          `${baseUrl}/platform-governance/failed-jobs/replay`,
          "POST",
          $t("PlatformHub.action_failed"),
          { subsystem: job.subsystem, job_id: job.job_id },
        );
      },
      "PlatformHub.job_replayed",
      true,
    );
  }

  async function runSandboxTest() {
    if (!sandboxCode.trim()) return;
    runningSandbox = true;
    sandboxOutput = null;
    try {
      await runHubAction(async () => {
        const payload = await requestHubMutation(`${baseUrl}/sandbox/exec`, "POST", $t("PlatformHub.action_failed"), {
          language: sandboxLanguage,
          code: sandboxCode,
        });
        sandboxOutput = JSON.stringify(payload, null, 2);
      }, "PlatformHub.sandbox_executed");
    } finally {
      runningSandbox = false;
    }
  }

  async function clearAiSemanticCache() {
    await runHubAction(
      async () => {
        await requestHubMutation(`${baseUrl}/ai/cache`, "DELETE", $t("PlatformHub.action_failed"));
      },
      "PlatformHub.ai_cache_cleared",
    );
  }

  async function compactCrdtRoom(roomId: string) {
    await runHubAction(
      async () => {
        await requestHubMutation(
          `${baseUrl}/crdt/rooms/${encodeURIComponent(roomId)}/snapshot`,
          "POST",
          $t("PlatformHub.action_failed"),
          {},
        );
      },
      "PlatformHub.crdt_compacted",
      true,
    );
  }

  async function replayInboundEmail(emailId: string) {
    await runHubAction(
      async () => {
        await requestHubMutation(
          `${baseUrl}/inbound-email/messages/${encodeURIComponent(emailId)}/replay`,
          "POST",
          $t("PlatformHub.action_failed"),
          {},
        );
      },
      "PlatformHub.email_replayed",
      true,
    );
  }

  async function resolveModerationItem(itemId: string, resolution: "approve" | "reject") {
    await runHubAction(
      async () => {
        await requestHubMutation(
          `${baseUrl}/moderation/review-queue/${encodeURIComponent(itemId)}/resolve`,
          "POST",
          $t("PlatformHub.action_failed"),
          { resolution },
        );
      },
      "PlatformHub.moderation_resolved",
      true,
    );
  }

  function usageFor(cap: string): DailyUsageRow | undefined {
    return overview?.daily_usage.find((row) => row.capability === cap);
  }

  onMount(() => {
    void loadAll();
  });
</script>

<div class="mx-auto max-w-7xl space-y-6 p-6">
  <PlatformHubHeaderTabs
    bind:activeTab
    {overview}
    {loading}
    {refreshing}
    inboxCount={inboxMessages.length}
    flagsCount={flags.length}
    failedJobsCount={failedJobs.length}
    onRefresh={() => void loadAll(true)}
  />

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
