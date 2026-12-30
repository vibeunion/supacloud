<script lang="ts">
  import {
    Activity,
    Bell,
    Flag,
    Layers,
    Mail,
    Radio,
    RefreshCw,
    ShieldAlert,
    Terminal,
    Webhook,
  } from "lucide-svelte";
  import { t } from "svelte-i18n";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import type { GovernanceOverview, HubTab } from "./platform-hub-types";

  interface Props {
    activeTab: HubTab;
    overview: GovernanceOverview | null;
    loading: boolean;
    refreshing: boolean;
    inboxCount: number;
    flagsCount: number;
    failedJobsCount: number;
    onRefresh: () => void;
  }

  let {
    activeTab = $bindable(),
    overview,
    loading,
    refreshing,
    inboxCount,
    flagsCount,
    failedJobsCount,
    onRefresh,
  }: Props = $props();
</script>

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
    <Button variant="outline" size="sm" type="button" onclick={onRefresh} disabled={refreshing || loading}>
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
    {$t("PlatformHub.tab_messaging")} ({inboxCount})
  </Button>
  <Button variant={activeTab === "flags" ? "default" : "ghost"} size="sm" type="button" onclick={() => (activeTab = "flags")}>
    <Flag class="h-4 w-4" />
    {$t("PlatformHub.tab_flags")} ({flagsCount})
  </Button>
  <Button variant={activeTab === "sinks_ai" ? "default" : "ghost"} size="sm" type="button" onclick={() => (activeTab = "sinks_ai")}>
    <Webhook class="h-4 w-4" />
    {$t("PlatformHub.tab_sinks_ai")}
  </Button>
  <Button variant={activeTab === "failed_jobs" ? "default" : "ghost"} size="sm" type="button" onclick={() => (activeTab = "failed_jobs")}>
    <ShieldAlert class="h-4 w-4" />
    {$t("PlatformHub.tab_failed_jobs")} ({failedJobsCount})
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
