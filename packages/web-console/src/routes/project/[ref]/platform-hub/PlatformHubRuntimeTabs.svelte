<script lang="ts">
  import { t } from "svelte-i18n";
  import { RotateCcw } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import type { FailedJobEntry, HubTab } from "./platform-hub-types";

  let {
    activeTab,
    failedJobs,
    sandboxStatus,
    sandboxLanguage = $bindable<"python" | "javascript" | "typescript" | "bash">("javascript"),
    sandboxCode = $bindable(""),
    sandboxOutput,
    runningSandbox = false,
    mcpTools,
    aiPrompts,
    connectionProviders,
    rtcConfig,
    syncShapes,
    crdtRooms,
    inboundEmailRoutes,
    inboundEmails,
    moderationPolicy,
    moderationQueue,
    onReplayFailedJob,
    onRunSandboxTest,
    onClearAiSemanticCache,
    onCompactCrdtRoom,
    onReplayInboundEmail,
    onResolveModerationItem,
  }: {
    activeTab: HubTab;
    failedJobs: FailedJobEntry[];
    sandboxStatus: Record<string, unknown> | null;
    sandboxLanguage: "python" | "javascript" | "typescript" | "bash";
    sandboxCode: string;
    sandboxOutput: string | null;
    runningSandbox: boolean;
    mcpTools: Array<Record<string, unknown>>;
    aiPrompts: Array<Record<string, unknown>>;
    connectionProviders: Array<Record<string, unknown>>;
    rtcConfig: Record<string, unknown> | null;
    syncShapes: Array<Record<string, unknown>>;
    crdtRooms: Array<Record<string, unknown>>;
    inboundEmailRoutes: Array<Record<string, unknown>>;
    inboundEmails: Array<Record<string, unknown>>;
    moderationPolicy: Record<string, unknown> | null;
    moderationQueue: Array<Record<string, unknown>>;
    onReplayFailedJob: (job: FailedJobEntry) => void;
    onRunSandboxTest: () => void;
    onClearAiSemanticCache: () => void;
    onCompactCrdtRoom: (roomId: string) => void;
    onReplayInboundEmail: (emailId: string) => void;
    onResolveModerationItem: (itemId: string, resolution: "approve" | "reject") => void;
  } = $props();
</script>

{#if activeTab === "failed_jobs"}
  <DataPanel title={$t("PlatformHub.failed_jobs_title")}>
    {#if failedJobs.length === 0}
      <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_failed_jobs")}</p>
    {:else}
      <div class="divide-y rounded-md border">
        {#each failedJobs as job (`${job.subsystem}-${job.job_id}`)}
          <div class="flex items-center justify-between gap-4 p-3 text-sm">
            <div>
              <div class="font-medium">
                <span class="mr-2 rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{job.subsystem}</span>
                {job.summary}
              </div>
              {#if job.error_message}
                <div class="mt-1 text-xs text-destructive">{job.error_message}</div>
              {/if}
              <div class="mt-0.5 font-mono text-xs text-muted-foreground">{job.job_id} · {job.timestamp}</div>
            </div>
            <Button variant="outline" size="sm" type="button" onclick={() => onReplayFailedJob(job)}>
              <RotateCcw class="h-3.5 w-3.5" />
              {$t("PlatformHub.replay")}
            </Button>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>
{:else if activeTab === "runtime_ai"}
  <DataPanel title={$t("PlatformHub.sandbox_title")}>
    {#snippet actions()}
      <span class="rounded bg-muted px-2 py-0.5 font-mono text-xs">
        runtime: {String(sandboxStatus?.runtime ?? "configured")}
      </span>
    {/snippet}
    <div class="space-y-3">
      <div class="flex flex-wrap items-center gap-2">
        <NativeCustomizableSelect
          bind:value={sandboxLanguage}
          options={[
            { value: "javascript", label: "javascript" },
            { value: "typescript", label: "typescript" },
            { value: "python", label: "python" },
            { value: "bash", label: "bash" },
          ]}
          class="w-36"
        />
        <Input type="text" bind:value={sandboxCode} class="min-w-60 flex-1 font-mono" />
        <Button size="sm" type="button" onclick={onRunSandboxTest} disabled={runningSandbox}>
          {runningSandbox ? "..." : $t("PlatformHub.sandbox_run")}
        </Button>
      </div>
      {#if sandboxOutput}
        <pre class="overflow-x-auto rounded bg-muted p-3 text-xs">{sandboxOutput}</pre>
      {/if}
    </div>
  </DataPanel>

  <DataPanel title={`${$t("PlatformHub.mcp_tools_title")} (${mcpTools.length})`}>
    {#snippet actions()}
      <Button variant="outline" size="sm" type="button" onclick={onClearAiSemanticCache}>
        {$t("PlatformHub.ai_clear_cache")}
      </Button>
    {/snippet}
    {#if mcpTools.length === 0}
      <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_mcp_tools")}</p>
    {:else}
      <div class="divide-y rounded-md border">
        {#each mcpTools as tool, idx (String(tool.name ?? tool.tool_name ?? idx))}
          <div class="flex items-center justify-between p-3 text-sm">
            <span class="font-mono font-medium">{String(tool.name ?? tool.tool_name ?? "")}</span>
            <span class="text-xs text-muted-foreground">{String(tool.description ?? "")}</span>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>

  <DataPanel title={`${$t("PlatformHub.ai_prompts_title")} (${aiPrompts.length})`}>
    {#if aiPrompts.length === 0}
      <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_ai_prompts")}</p>
    {:else}
      <div class="divide-y rounded-md border">
        {#each aiPrompts as prompt, idx (String(prompt.prompt_key ?? idx))}
          <div class="flex items-center justify-between p-3 text-sm">
            <span class="font-mono">{String(prompt.prompt_key ?? "")}</span>
            <span class="text-xs text-muted-foreground">v{String(prompt.active_version ?? prompt.version ?? 1)}</span>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>
{:else if activeTab === "sync_collab"}
  <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
    <DataPanel title={`${$t("PlatformHub.connections_title")} (${connectionProviders.length})`}>
      {#if connectionProviders.length === 0}
        <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_items")}</p>
      {:else}
        <ul class="divide-y rounded border text-sm">
          {#each connectionProviders as p, idx (String(p.provider ?? idx))}
            <li class="flex justify-between p-2 font-mono text-xs">
              <span>{String(p.provider ?? "")}</span>
              <span>{Boolean(p.enabled) ? "enabled" : "disabled"}</span>
            </li>
          {/each}
        </ul>
      {/if}
    </DataPanel>

    <DataPanel title={$t("PlatformHub.rtc_title")}>
      <div class="space-y-1 font-mono text-xs text-muted-foreground">
        <div>TURN: {String(rtcConfig?.turn_urls ?? rtcConfig?.turn_configured ?? "not configured")}</div>
        <div>LiveKit: {String(rtcConfig?.livekit_url ?? rtcConfig?.livekit_configured ?? "not configured")}</div>
      </div>
    </DataPanel>
  </div>

  <DataPanel title={`${$t("PlatformHub.sync_shapes_title")} (${syncShapes.length})`}>
    {#if syncShapes.length === 0}
      <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_items")}</p>
    {:else}
      <div class="divide-y rounded-md border">
        {#each syncShapes as shape, idx (String(shape.shape_key ?? idx))}
          <div class="flex justify-between p-2.5 font-mono text-xs">
            <span>{String(shape.shape_key ?? "")}</span>
            <span class="text-muted-foreground">{String(shape.schema_name ?? "public")}.{String(shape.table_name ?? "")}</span>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>

  <DataPanel title={`${$t("PlatformHub.crdt_rooms_title")} (${crdtRooms.length})`}>
    {#if crdtRooms.length === 0}
      <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_items")}</p>
    {:else}
      <div class="divide-y rounded-md border">
        {#each crdtRooms as room, idx (String(room.room_id ?? idx))}
          <div class="flex items-center justify-between gap-4 p-3 text-sm">
            <div class="font-mono text-xs">
              {String(room.room_id ?? "")} · mode={String(room.mode ?? "lww_json")} · seq={String(room.latest_seq ?? 0)}
            </div>
            <Button variant="outline" size="sm" type="button" onclick={() => onCompactCrdtRoom(String(room.room_id ?? ""))}>
              {$t("PlatformHub.crdt_compact")}
            </Button>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>
{:else if activeTab === "inbound_safety"}
  <DataPanel title={`${$t("PlatformHub.inbound_email_title")} (${inboundEmailRoutes.length} routes · ${inboundEmails.length} messages)`}>
    {#if inboundEmails.length === 0}
      <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_items")}</p>
    {:else}
      <div class="divide-y rounded-md border">
        {#each inboundEmails as msg, idx (String(msg.id ?? idx))}
          <div class="flex items-center justify-between gap-4 p-3 text-sm">
            <div>
              <div class="font-medium">[{String(msg.status ?? "")}] {String(msg.subject ?? "(no subject)")}</div>
              <div class="font-mono text-xs text-muted-foreground">from {String(msg.from_address ?? "")}</div>
            </div>
            <Button variant="outline" size="sm" type="button" onclick={() => onReplayInboundEmail(String(msg.id ?? ""))}>
              <RotateCcw class="h-3 w-3" />
              {$t("PlatformHub.replay")}
            </Button>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>

  <DataPanel title={`${$t("PlatformHub.moderation_title")} (${moderationQueue.length})`}>
    {#snippet actions()}
      <span class="rounded bg-muted px-2 py-0.5 font-mono text-xs">
        provider: {String(moderationPolicy?.provider ?? "local")}
      </span>
    {/snippet}
    {#if moderationQueue.length === 0}
      <p class="text-sm text-muted-foreground">{$t("PlatformHub.no_items")}</p>
    {:else}
      <div class="divide-y rounded-md border">
        {#each moderationQueue as item, idx (String(item.id ?? idx))}
          <div class="flex items-center justify-between gap-4 p-3 text-sm">
            <div>
              <div class="font-medium">[{String(item.status ?? "")}] {String(item.content_preview ?? item.source_ref ?? item.id)}</div>
              <div class="font-mono text-xs text-muted-foreground">before={String(item.decision_before ?? "")}</div>
            </div>
            {#if item.status === "pending"}
              <div class="flex gap-2">
                <Button variant="outline" size="sm" type="button" onclick={() => onResolveModerationItem(String(item.id ?? ""), "approve")}>
                  {$t("PlatformHub.approve")}
                </Button>
                <Button variant="destructive" size="sm" type="button" onclick={() => onResolveModerationItem(String(item.id ?? ""), "reject")}>
                  {$t("PlatformHub.reject")}
                </Button>
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>
{/if}
