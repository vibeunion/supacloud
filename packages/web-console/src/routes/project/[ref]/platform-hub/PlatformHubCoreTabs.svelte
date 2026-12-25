<script lang="ts">
  import { t } from "svelte-i18n";
  import { Trash2 } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import type {
    AuditSinkItem,
    CapabilityRuleEdit,
    DailyUsageRow,
    FeatureFlagItem,
    GovernanceOverview,
    HubTab,
    InboxMessage,
    PushDevice,
  } from "./platform-hub-types";

  let {
    activeTab,
    overview,
    policyPaused = $bindable(false),
    policyPauseReason = $bindable(""),
    ruleEdits = $bindable<Record<string, CapabilityRuleEdit>>({}),
    savingPolicy = false,
    inboxMessages,
    inboxChannel = $bindable<"" | "email" | "sms" | "push">(""),
    pushDevices,
    flags,
    newFlagKey = $bindable(""),
    newFlagValueJson = $bindable("true"),
    newFlagDescription = $bindable(""),
    savingFlag = false,
    auditSinks,
    newSinkName = $bindable(""),
    newSinkKind = $bindable<"webhook" | "siem_cef" | "storage_archive">("webhook"),
    newSinkDestination = $bindable(""),
    savingSink = false,
    aiEnabled = $bindable(false),
    aiDefaultProvider = $bindable("openai"),
    aiDefaultModel = $bindable("gpt-4o-mini"),
    aiRpmLimit = $bindable(""),
    aiRedactPii = $bindable(false),
    aiMeteringKey = $bindable(""),
    aiEnforceEntitlement = $bindable(false),
    savingAi = false,
    usageFor,
    onSavePolicy,
    onToggleCircuit,
    onReloadAll,
    onClearInbox,
    onRevokeDevice,
    onUpsertFlag,
    onRollbackFlag,
    onDeleteFlag,
    onFlushSinks,
    onUpsertSink,
    onDeleteSink,
    onSaveAi,
    onPurgeCache,
    onLifecycleSweep,
  }: {
    activeTab: HubTab;
    overview: GovernanceOverview | null;
    policyPaused: boolean;
    policyPauseReason: string;
    ruleEdits: Record<string, CapabilityRuleEdit>;
    savingPolicy: boolean;
    inboxMessages: InboxMessage[];
    inboxChannel: "" | "email" | "sms" | "push";
    pushDevices: PushDevice[];
    flags: FeatureFlagItem[];
    newFlagKey: string;
    newFlagValueJson: string;
    newFlagDescription: string;
    savingFlag: boolean;
    auditSinks: AuditSinkItem[];
    newSinkName: string;
    newSinkKind: "webhook" | "siem_cef" | "storage_archive";
    newSinkDestination: string;
    savingSink: boolean;
    aiEnabled: boolean;
    aiDefaultProvider: string;
    aiDefaultModel: string;
    aiRpmLimit: string;
    aiRedactPii: boolean;
    aiMeteringKey: string;
    aiEnforceEntitlement: boolean;
    savingAi: boolean;
    usageFor: (cap: string) => DailyUsageRow | undefined;
    onSavePolicy: () => void;
    onToggleCircuit: (capability: string, action: "trip" | "reset") => void;
    onReloadAll: () => void;
    onClearInbox: () => void;
    onRevokeDevice: (id: string) => void;
    onUpsertFlag: () => void;
    onRollbackFlag: (key: string, version: number) => void;
    onDeleteFlag: (key: string) => void;
    onFlushSinks: () => void;
    onUpsertSink: () => void;
    onDeleteSink: (id: string) => void;
    onSaveAi: () => void;
    onPurgeCache: () => void;
    onLifecycleSweep: () => void;
  } = $props();
</script>

{#if activeTab === "governance" && overview}
  <DataPanel title={$t("PlatformHub.kill_switch")}>
    {#snippet actions()}
      <Button size="sm" type="button" onclick={onSavePolicy} disabled={savingPolicy}>
        {savingPolicy ? "..." : $t("PlatformHub.save_policy")}
      </Button>
    {/snippet}
    <div class="space-y-3">
      <label class="inline-flex cursor-pointer items-center gap-2 text-sm">
        <input type="checkbox" bind:checked={policyPaused} class="rounded border" />
        <span>{$t("PlatformHub.paused_label")}</span>
      </label>
      {#if policyPaused}
        <Input type="text" bind:value={policyPauseReason} placeholder={$t("PlatformHub.pause_reason")} />
      {/if}
    </div>
  </DataPanel>

  <DataPanel padding="none">
    <Table.Root>
      <Table.Header>
        <Table.Row>
          <Table.Head>{$t("PlatformHub.capability")}</Table.Head>
          <Table.Head>{$t("PlatformHub.enabled")}</Table.Head>
          <Table.Head>{$t("PlatformHub.rpm_limit")}</Table.Head>
          <Table.Head>{$t("PlatformHub.daily_limit")}</Table.Head>
          <Table.Head>{$t("PlatformHub.usage_today")}</Table.Head>
          <Table.Head>{$t("PlatformHub.circuit_state")}</Table.Head>
          <Table.Head class="text-right">{$t("PlatformHub.actions")}</Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {#each overview.circuits as circuit (circuit.capability)}
          {let edit = $derived(ruleEdits[circuit.capability])}
          {let usage = $derived(usageFor(circuit.capability))}
          <Table.Row>
            <Table.Cell class="font-mono font-medium">{circuit.capability}</Table.Cell>
            <Table.Cell>
              {#if edit}<input type="checkbox" bind:checked={edit.enabled} />{/if}
            </Table.Cell>
            <Table.Cell>
              {#if edit}
                <Input type="number" min="1" bind:value={edit.rpm_limit} placeholder="∞" class="h-7 w-24 text-xs" />
              {/if}
            </Table.Cell>
            <Table.Cell>
              {#if edit}
                <Input type="number" min="1" bind:value={edit.daily_limit} placeholder="∞" class="h-7 w-28 text-xs" />
              {/if}
            </Table.Cell>
            <Table.Cell class="font-mono text-xs">{usage?.request_count ?? 0} / {usage?.error_count ?? 0}</Table.Cell>
            <Table.Cell>
              <StatusBadge status={circuit.state === "open" ? "danger" : "success"} label={circuit.state} />
            </Table.Cell>
            <Table.Cell class="space-x-2 text-right">
              <Button variant="outline" size="sm" type="button" onclick={() => onToggleCircuit(circuit.capability, "trip")}>
                {$t("PlatformHub.trip")}
              </Button>
              <Button variant="outline" size="sm" type="button" onclick={() => onToggleCircuit(circuit.capability, "reset")}>
                {$t("PlatformHub.reset")}
              </Button>
            </Table.Cell>
          </Table.Row>
        {/each}
      </Table.Body>
    </Table.Root>
  </DataPanel>
{:else if activeTab === "messaging"}
  <DataPanel title={$t("PlatformHub.inbox_title")}>
    {#snippet actions()}
      <div class="flex items-center gap-2">
        <NativeCustomizableSelect
          bind:value={inboxChannel}
          onchange={() => onReloadAll()}
          options={[
            { value: "", label: "all" },
            { value: "email", label: "email" },
            { value: "sms", label: "sms" },
            { value: "push", label: "push" },
          ]}
          class="w-28 text-xs"
        />
        <Button variant="destructive" size="sm" type="button" onclick={onClearInbox}>
          <Trash2 class="h-3.5 w-3.5" />
          {$t("PlatformHub.clear_inbox")}
        </Button>
      </div>
    {/snippet}
    {#if inboxMessages.length === 0}
      <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_inbox")}</p>
    {:else}
      <div class="divide-y rounded-md border">
        {#each inboxMessages as msg (msg.id)}
          <div class="flex items-start justify-between gap-4 p-3 text-sm">
            <div>
              <div class="font-medium">[{msg.channel}] {msg.subject ?? "(no subject)"} → {msg.recipient}</div>
              {#if msg.body_preview}
                <div class="mt-1 text-xs text-muted-foreground">{msg.body_preview}</div>
              {/if}
            </div>
            <span class="whitespace-nowrap text-xs text-muted-foreground">{msg.created_at}</span>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>

  <DataPanel title={$t("PlatformHub.devices_title")}>
    {#if pushDevices.length === 0}
      <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_devices")}</p>
    {:else}
      <div class="divide-y rounded-md border">
        {#each pushDevices as dev (dev.id)}
          <div class="flex items-center justify-between gap-4 p-3 text-sm">
            <div>
              <span class="font-mono font-medium">{dev.platform}</span>
              <span class="ml-2 text-muted-foreground">{dev.user_id ?? "anonymous"}</span>
              <div class="max-w-md truncate font-mono text-xs text-muted-foreground">{dev.token}</div>
            </div>
            <Button variant="destructive" size="sm" type="button" onclick={() => onRevokeDevice(dev.id)}>
              {$t("PlatformHub.revoke")}
            </Button>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>
{:else if activeTab === "flags"}
  <DataPanel title={$t("PlatformHub.flags_title")}>
    <div class="space-y-3">
      <div class="grid grid-cols-1 gap-2 md:grid-cols-4">
        <Input type="text" bind:value={newFlagKey} placeholder={$t("PlatformHub.flag_key")} />
        <Input type="text" bind:value={newFlagValueJson} placeholder={$t("PlatformHub.default_value_json")} class="font-mono" />
        <Input type="text" bind:value={newFlagDescription} placeholder={$t("PlatformHub.flag_description")} />
        <Button type="button" onclick={onUpsertFlag} disabled={savingFlag || !newFlagKey.trim()}>
          {$t("PlatformHub.upsert_flag")}
        </Button>
      </div>
      {#if flags.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_flags")}</p>
      {:else}
        <div class="divide-y rounded-md border">
          {#each flags as flag (flag.flag_key)}
            <div class="flex items-center justify-between gap-4 p-3 text-sm">
              <div>
                <div class="font-mono font-medium">{flag.flag_key} <span class="text-xs text-muted-foreground">v{flag.version} ({flag.value_type})</span></div>
                <div class="mt-0.5 font-mono text-xs text-muted-foreground">default: {JSON.stringify(flag.default_value)}</div>
              </div>
              <div class="flex items-center gap-2">
                {#if flag.version > 1}
                  <Button variant="outline" size="sm" type="button" onclick={() => onRollbackFlag(flag.flag_key, flag.version - 1)}>
                    {$t("PlatformHub.rollback_v1")}
                  </Button>
                {/if}
                <Button variant="destructive" size="icon-sm" type="button" onclick={() => onDeleteFlag(flag.flag_key)}>
                  <Trash2 class="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </DataPanel>
{:else if activeTab === "sinks_ai"}
  <DataPanel title={$t("PlatformHub.sinks_title")}>
    {#snippet actions()}
      <Button variant="outline" size="sm" type="button" onclick={onFlushSinks}>
        {$t("PlatformHub.flush_sinks")}
      </Button>
    {/snippet}
    <div class="space-y-3">
      <div class="grid grid-cols-1 gap-2 md:grid-cols-4">
        <Input type="text" bind:value={newSinkName} placeholder={$t("PlatformHub.sink_name")} />
        <NativeCustomizableSelect
          bind:value={newSinkKind}
          options={[
            { value: "webhook", label: "webhook" },
            { value: "siem_cef", label: "siem_cef" },
            { value: "storage_archive", label: "storage_archive" },
          ]}
        />
        <Input type="text" bind:value={newSinkDestination} placeholder={$t("PlatformHub.sink_destination")} />
        <Button type="button" onclick={onUpsertSink} disabled={savingSink || !newSinkName.trim()}>
          {$t("PlatformHub.add_sink")}
        </Button>
      </div>
      {#if auditSinks.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_sinks")}</p>
      {:else}
        <div class="divide-y rounded-md border">
          {#each auditSinks as sink (sink.id)}
            <div class="flex items-center justify-between gap-4 p-3 text-sm">
              <div>
                <span class="font-medium">{sink.name}</span>
                <span class="ml-2 font-mono text-xs text-muted-foreground">[{sink.kind}] {sink.destination}</span>
              </div>
              <Button variant="destructive" size="icon-sm" type="button" onclick={() => onDeleteSink(sink.id)}>
                <Trash2 class="h-3.5 w-3.5" />
              </Button>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </DataPanel>

  <DataPanel title={$t("PlatformHub.ai_bridge_title")}>
    {#snippet actions()}
      <Button size="sm" type="button" onclick={onSaveAi} disabled={savingAi}>
        {$t("PlatformHub.save_ai")}
      </Button>
    {/snippet}
    <div class="grid grid-cols-1 gap-3 text-sm md:grid-cols-3">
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
      <Input type="text" bind:value={aiDefaultProvider} placeholder={$t("PlatformHub.default_provider")} />
      <Input type="text" bind:value={aiDefaultModel} placeholder={$t("PlatformHub.default_model")} />
      <Input type="text" bind:value={aiMeteringKey} placeholder={$t("PlatformHub.metering_feature_key")} />
      <Input type="number" min="1" bind:value={aiRpmLimit} placeholder={$t("PlatformHub.rpm_limit")} />
    </div>
  </DataPanel>

  <DataPanel title={$t("PlatformHub.maintenance_title")}>
    {#snippet actions()}
      <div class="flex gap-2">
        <Button variant="outline" size="sm" type="button" onclick={onPurgeCache}>
          {$t("PlatformHub.purge_all_cache")}
        </Button>
        <Button variant="outline" size="sm" type="button" onclick={onLifecycleSweep}>
          {$t("PlatformHub.lifecycle_sweep")}
        </Button>
      </div>
    {/snippet}
    <p class="text-xs text-muted-foreground">{$t("PlatformHub.subtitle")}</p>
  </DataPanel>
{/if}
