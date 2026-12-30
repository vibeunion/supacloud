<script lang="ts">
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { untrack } from "svelte";
  import { t } from "svelte-i18n";
  import { Download, RefreshCw } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import DescriptionList from "@svadmin/ui/components/content/DescriptionList.svelte";
  import { apiClient } from "$lib/api";
  import {
    ApplicationRuntimeChanged, validApplicationScope, loadApplicationRuntime, loadApplicationReleases,
    loadApplicationDeploymentEvidence, type RuntimeResponse, type ReleasePage, type DeploymentEvidenceResponse,
  } from "$lib/application-dashboard";
  import {
    loadApplicationDevelopment, type ApplicationDevelopmentResponse,
  } from "$lib/application-development";
  import { APPLICATION_BUNDLE_MEDIA_TYPE, exportApplicationReleaseTarZst } from "$lib/application-promote";
  import ApplicationSandboxDrawer from "$lib/components/ApplicationSandboxDrawer.svelte";
  import CommandLedgerInspector, { type CommandMetricsMap } from "$lib/components/CommandLedgerInspector.svelte";
  import type { ArchGraphNode } from "$lib/application-graph";
  import ApplicationBundlePromotePanel from "./ApplicationBundlePromotePanel.svelte";
  import ApplicationCapacityPreviewsPanel, {
    type CapacityHistoryEntry,
    type CapacitySnapshot,
    type PreviewRecord,
  } from "./ApplicationCapacityPreviewsPanel.svelte";
  import ApplicationDevelopmentPanel, { type TopologyNodeSelection } from "./ApplicationDevelopmentPanel.svelte";

  let application = $state("");
  let environment = $state("");
  let runtime = $state<RuntimeResponse | null>(null);
  let releases = $state<ReleasePage | null>(null);
  let runtimeState = $state("idle");
  let evidence = $state<DeploymentEvidenceResponse | null>(null);
  let evidenceState = $state("idle");
  let releaseState = $state("idle");
  let revision = $state(0);
  let cursor = $state<string | undefined>();
  let previousCursors = $state<(string | undefined)[]>([]);
  let development = $state<ApplicationDevelopmentResponse | null>(null);
  let developmentState = $state("idle");
  let developmentSelection = $state<{ releaseId: string; target: string; objectId: string } | null>(null);
  let capacity = $state<CapacitySnapshot | null>(null);
  let capacityState = $state("idle");
  let capacityHistory = $state<CapacityHistoryEntry[]>([]);
  let previews = $state<PreviewRecord[]>([]);
  let previewState = $state("idle");
  let previewMutation = $state(false);
  let exportingReleaseId = $state<string | null>(null);
  let selectedTopologyNode = $state<TopologyNodeSelection>(null);
  let topologyViewMode = $state<"graph" | "list">("graph");
  let commandMetrics = $state<CommandMetricsMap>({});
  let sandboxOpen = $state(false);
  let sandboxNode = $state<ArchGraphNode | null>(null);
  let ledgerRevision = $state(0);

  const scope = $derived({
    ref: page.params.ref ?? "",
    application: page.url.searchParams.get("application") ?? "",
    environment: page.url.searchParams.get("environment") ?? "",
  });
  const valid = $derived(validApplicationScope(scope));

  $effect(() => {
    const selected = scope;
    application = selected.application;
    environment = selected.environment;
    cursor = undefined;
    previousCursors = [];
    developmentSelection = null;
  });
  $effect(() => {
    const selected = scope;
    void revision;
    const controller = new AbortController();
    previews = [];
    previewState = validApplicationScope(selected) ? "loading" : "idle";
    if (validApplicationScope(selected)) {
      void apiClient(`/v1/projects/${selected.ref}/applications/${selected.application}/environments/${selected.environment}/previews`, {
        signal: controller.signal,
      }).then(async response => {
        if (!response.ok) throw new Error("previews");
        const payload = await response.json() as { previews?: PreviewRecord[] };
        return Array.isArray(payload.previews) ? payload.previews : [];
      }).then(value => {
        if (!controller.signal.aborted) { previews = value; previewState = "ready"; }
      }).catch(() => {
        if (!controller.signal.aborted) previewState = "error";
      });
    }
    return () => controller.abort();
  });
  $effect(() => {
    const selected = scope;
    void revision;
    const controller = new AbortController();
    capacity = null;
    capacityHistory = [];
    capacityState = validApplicationScope(selected) ? "loading" : "idle";
    if (validApplicationScope(selected)) {
      void Promise.all([
        apiClient(`/v1/projects/${selected.ref}/capacity`, { signal: controller.signal }),
        apiClient(`/v1/projects/${selected.ref}/capacity/history?limit=12`, { signal: controller.signal }),
      ]).then(async ([response, historyResponse]) => {
        if (!response.ok || !historyResponse.ok) throw new Error("capacity");
        const value = await response.json() as unknown;
        const historyValue = await historyResponse.json() as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)
          || !("usage" in value) || !value.usage || typeof value.usage !== "object"
          || !("pressure" in value) || typeof value.pressure !== "string") {
          throw new Error("capacity");
        }
        const history = historyValue && typeof historyValue === "object" && !Array.isArray(historyValue)
          && "history" in historyValue && Array.isArray(historyValue.history) ? historyValue.history : [];
        return { value: value as CapacitySnapshot, history };
      }).then(result => {
        if (!controller.signal.aborted) {
          capacity = result.value;
          capacityHistory = result.history as CapacityHistoryEntry[];
          capacityState = "ready";
        }
      }).catch(() => {
        if (!controller.signal.aborted) capacityState = "error";
      });
    }
    return () => controller.abort();
  });
  $effect(() => {
    const selected = scope;
    void revision;
    const controller = new AbortController();
    evidence = null;
    evidenceState = validApplicationScope(selected) ? "loading" : "idle";
    if (validApplicationScope(selected)) {
      void loadApplicationDeploymentEvidence(selected, apiClient, controller.signal).then(value => {
        if (!controller.signal.aborted) { evidence = value; evidenceState = "ready"; }
      }).catch(() => {
        if (!controller.signal.aborted) evidenceState = "error";
      });
    }
    return () => controller.abort();
  });
  $effect(() => {
    const selected = scope;
    void revision;
    const controller = new AbortController();
    runtime = null;
    runtimeState = validApplicationScope(selected) ? "loading" : "idle";
    if (validApplicationScope(selected)) {
      void loadApplicationRuntime(selected, apiClient, controller.signal).then(value => {
        if (!controller.signal.aborted) { runtime = value; runtimeState = "ready"; }
      }).catch(error => {
        if (!controller.signal.aborted) runtimeState = error instanceof ApplicationRuntimeChanged ? "changed" : "error";
      });
    }
    return () => controller.abort();
  });
  $effect(() => {
    const selected = scope;
    const selectedCursor = cursor;
    void revision;
    const controller = new AbortController();
    releases = null;
    releaseState = validApplicationScope(selected) ? "loading" : "idle";
    if (validApplicationScope(selected)) {
      void loadApplicationReleases(selected, apiClient, controller.signal, selectedCursor).then(value => {
        if (!controller.signal.aborted) { releases = value; releaseState = "ready"; }
      }).catch(() => {
        if (!controller.signal.aborted) releaseState = "error";
      });
    }
    return () => controller.abort();
  });
  $effect(() => {
    const selected = scope;
    const selection = developmentSelection;
    const controller = new AbortController();
    development = null;
    if (!validApplicationScope(selected) || !selection) {
      developmentState = "idle";
      return () => controller.abort();
    }
    developmentState = "loading";
    void loadApplicationDevelopment(selected, selection.releaseId, selection.target, apiClient, controller.signal, selection.objectId)
      .then(value => {
        if (!controller.signal.aborted) { development = value; developmentState = "ready"; }
      })
      .catch(() => {
        if (!controller.signal.aborted) developmentState = "error";
      });
    return () => controller.abort();
  });

  function select(event: SubmitEvent) {
    event.preventDefault();
    const url = new URL(page.url.href);
    url.searchParams.set("application", application.trim());
    url.searchParams.set("environment", environment.trim());
    void goto(`${url.pathname}${url.search}`, { invalidateAll: false });
  }
  function refresh() {
    untrack(() => { cursor = undefined; previousCursors = []; revision += 1; });
  }
  function inspect(releaseId: string, target: string, objectId: string) {
    selectedTopologyNode = null;
    developmentSelection = { releaseId, target, objectId };
  }
  async function downloadReleaseBundle(releaseId: string) {
    if (!valid || exportingReleaseId) return;
    exportingReleaseId = releaseId;
    try {
      const bundle = await exportApplicationReleaseTarZst(scope, releaseId, apiClient);
      const blob = new Blob([bundle.bytes as unknown as BlobPart], { type: APPLICATION_BUNDLE_MEDIA_TYPE });
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = bundle.fileName;
      anchor.click();
      URL.revokeObjectURL(objectUrl);
    } finally {
      exportingReleaseId = null;
    }
  }
  async function createPreview() {
    const selected = scope;
    const releaseId = releases?.releases[0]?.release_id;
    if (!validApplicationScope(selected) || !releaseId || previewMutation) return;
    previewMutation = true;
    try {
      const response = await apiClient(`/v1/projects/${selected.ref}/applications/${selected.application}/environments/${selected.environment}/previews`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ release_id: releaseId, data_mode: "schema_only" }),
      });
      if (!response.ok) throw new Error("preview");
      const created = await response.json() as PreviewRecord;
      previews = [created, ...previews];
      previewState = "ready";
    } catch {
      previewState = "error";
    } finally {
      previewMutation = false;
    }
  }
  async function cleanupPreview(previewId: string) {
    const selected = scope;
    if (!validApplicationScope(selected) || previewMutation) return;
    previewMutation = true;
    try {
      const response = await apiClient(`/v1/projects/${selected.ref}/applications/${selected.application}/environments/${selected.environment}/previews/${previewId}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error("cleanup");
      const updated = await response.json() as PreviewRecord;
      previews = previews.map(item => item.preview_id === previewId ? updated : item);
    } catch {
      previewState = "error";
    } finally {
      previewMutation = false;
    }
  }
</script>

<svelte:head><title>{$t("Applications.title")} | SupaCloud</title></svelte:head>
<PagePattern kind="workspace" pageId="application-runtime" title={$t("Applications.title")}>
  {#snippet actions()}
    <Button variant="outline" onclick={refresh} disabled={!valid} aria-label={$t("Common.refresh")} title={$t("Common.refresh")}>
      <RefreshCw class="h-4 w-4" />
    </Button>
  {/snippet}
  {#snippet toolbar()}
    <form onsubmit={select} class="flex flex-wrap items-end gap-3">
      <label for="application-id" class="grid min-w-0 gap-1 text-sm">{$t("Applications.application")}
        <Input id="application-id" bind:value={application} required pattern={"[A-Za-z0-9_\\-]{1,64}"} maxlength={64} name="application" />
      </label>
      <label for="environment-id" class="grid min-w-0 gap-1 text-sm">{$t("Applications.environment")}
        <Input id="environment-id" bind:value={environment} required pattern={"[A-Za-z0-9_\\-]{1,64}"} maxlength={64} name="environment" />
      </label>
      <Button type="submit">{$t("Applications.open")}</Button>
    </form>
  {/snippet}
  {#if !valid}
    <DataState state="empty" title={$t("Applications.scope_required")} description="" />
  {:else}
    <section class="space-y-3" aria-busy={runtimeState === "loading"}>
      <h2 class="text-base font-semibold">{$t("Applications.runtime")}</h2>
      {#if runtimeState === "loading"}<DataState state="loading" loadingLabel={$t("Applications.loading")} />
      {:else if runtimeState === "error" || runtimeState === "changed"}
        <DataState state="error" title={$t(runtimeState === "changed" ? "Applications.changed" : "Applications.unavailable")} description="" retry={refresh} retryLabel={$t("Common.retry")} />
      {:else if runtime}
        {#if runtime.readiness === null}<DataState state="empty" title={$t("Applications.no_active")} description="" />
        {:else}
          <p class="text-sm font-medium">{$t(runtime.readiness.ready ? "Applications.ready" : "Applications.not_ready")}</p>
          <DescriptionList columns={3} items={[
            { label: $t("Applications.release"), value: runtime.readiness.release_id },
            { label: $t("Applications.activation"), value: runtime.readiness.activation_id },
            ...(runtime.configuration_id ? [{ label: $t("Applications.configuration"), value: runtime.configuration_id }] : []),
          ]} />
          <div class="min-w-0 overflow-x-auto">
            <Table.Root class="w-full min-w-[640px] text-left text-sm">
              <Table.Header><Table.Row class="border-b"><Table.Head class="p-2">{$t("Applications.target")}</Table.Head><Table.Head class="p-2">{$t("Applications.kind")}</Table.Head><Table.Head class="p-2">{$t("Applications.status")}</Table.Head><Table.Head class="p-2">PID</Table.Head></Table.Row></Table.Header>
              <Table.Body>{#each runtime.readiness.targets as target (target.target)}
                <Table.Row class="border-b"><Table.Cell class="whitespace-nowrap p-2 font-mono">{target.target}</Table.Cell><Table.Cell class="whitespace-nowrap p-2">{target.kind}</Table.Cell><Table.Cell class="p-2">{target.code}</Table.Cell><Table.Cell class="whitespace-nowrap p-2 font-mono">{target.pid}</Table.Cell></Table.Row>
              {/each}</Table.Body>
            </Table.Root>
          </div>
        {/if}
      {/if}
    </section>

    <section class="space-y-3" aria-busy={evidenceState === "loading"}>
      <h2 class="text-base font-semibold">Deployment evidence</h2>
      {#if evidenceState === "loading"}<DataState state="loading" loadingLabel={$t("Applications.loading")} />
      {:else if evidenceState === "error"}<DataState state="error" title={$t("Applications.unavailable")} description="" retry={refresh} retryLabel={$t("Common.retry")} />
      {:else if evidence?.evidence === null}<DataState state="empty" title={$t("Applications.no_evidence")} description="" />
      {:else if evidence?.evidence}
        <p class="text-sm font-medium">Status: <span class="font-mono">{evidence.evidence.status}</span></p>
        <DescriptionList columns={3} items={[
          { label: "Migration", value: evidence.evidence.database.migration.status },
          { label: "Backup", value: evidence.evidence.database.backup.status },
          { label: "Recovery", value: evidence.evidence.database.recovery.status },
          { label: "Authenticated smoke", value: evidence.evidence.health.authenticated_smoke },
          { label: "Rollback", value: evidence.evidence.rollback.status },
          { label: "Recorded", value: evidence.evidence.recorded_at },
        ]} />
      {/if}
    </section>

    <ApplicationCapacityPreviewsPanel
      {capacityState}
      {capacity}
      {capacityHistory}
      {previewState}
      {previews}
      {previewMutation}
      hasReleases={Boolean(releases?.releases.length)}
      onRetry={refresh}
      onCreatePreview={() => void createPreview()}
      onCleanupPreview={(previewId) => void cleanupPreview(previewId)}
    />

    <ApplicationBundlePromotePanel
      {scope}
      latestReleaseId={releases?.releases[0]?.release_id ?? null}
      onRefresh={refresh}
    />

    <section class="space-y-3" aria-busy={releaseState === "loading"}>
      <h2 class="text-base font-semibold">{$t("Applications.releases")}</h2>
      {#if releaseState === "loading"}<DataState state="loading" loadingLabel={$t("Applications.loading")} />
      {:else if releaseState === "error"}<DataState state="error" title={$t("Applications.unavailable")} description="" retry={refresh} retryLabel={$t("Common.retry")} />
      {:else if releases}
        {#if releases.releases.length === 0}<DataState state="empty" title={$t("Applications.no_releases")} description="" />
        {:else}
          <div class="min-w-0 overflow-x-auto">
            <Table.Root class="w-full min-w-[820px] text-left text-sm">
              <Table.Header><Table.Row class="border-b"><Table.Head class="min-w-[260px] p-2">{$t("Applications.release")}</Table.Head><Table.Head class="whitespace-nowrap p-2">{$t("Applications.stored_at")}</Table.Head><Table.Head class="p-2">{$t("Applications.target")}</Table.Head><Table.Head class="p-2">{$t("Applications.development")}</Table.Head></Table.Row></Table.Header>
              <Table.Body>{#each releases.releases as release (release.release_id)}
                <Table.Row class="border-b align-top"><Table.Cell class="min-w-[260px] max-w-[360px] whitespace-normal break-all p-2 font-mono text-xs">{release.release_id}</Table.Cell><Table.Cell class="whitespace-nowrap p-2 font-mono text-xs">{release.created_at}</Table.Cell><Table.Cell class="whitespace-normal break-words p-2">{release.targets.map(target => `${target.name} (${target.kind})`).join(", ")}</Table.Cell>
                  <Table.Cell class="p-2"><div class="flex flex-wrap gap-1">{#each release.targets as target (target.name)}
                    <Button variant="outline" disabled={developmentState === "loading"} onclick={() => inspect(release.release_id, target.name, target.object_id)}>{target.name}</Button>
                  {/each}
                    <Button
                      variant="outline"
                      disabled={exportingReleaseId === release.release_id}
                      onclick={() => void downloadReleaseBundle(release.release_id)}
                    >
                      <Download class="h-3.5 w-3.5" />
                      {$t("Applications.bundle_export_btn")}
                    </Button>
                  </div></Table.Cell>
                </Table.Row>
              {/each}</Table.Body>
            </Table.Root>
          </div>
        {/if}
      {/if}
      <div class="flex gap-2">
        <Button variant="outline" disabled={releaseState === "loading" || previousCursors.length === 0} onclick={() => {
          cursor = previousCursors.at(-1); previousCursors = previousCursors.slice(0, -1);
        }}>{$t("Applications.previous")}</Button>
        <Button variant="outline" disabled={releaseState !== "ready" || !releases?.next_cursor} onclick={() => {
          if (releases?.next_cursor) { previousCursors = [...previousCursors, cursor]; cursor = releases.next_cursor; }
        }}>{$t("Applications.next")}</Button>
      </div>
    </section>

    <ApplicationDevelopmentPanel
      {developmentState}
      {development}
      {commandMetrics}
      bind:selectedTopologyNode
      bind:topologyViewMode
      onRetry={() => {
        if (developmentSelection) inspect(developmentSelection.releaseId, developmentSelection.target, developmentSelection.objectId);
      }}
      onTestNode={(node) => {
        sandboxNode = node;
        sandboxOpen = true;
      }}
    />

    {#if scope.ref}
      <CommandLedgerInspector
        projectRef={scope.ref}
        refreshTrigger={ledgerRevision}
        onMetricsLoaded={(metrics) => { commandMetrics = metrics; }}
      />
      <ApplicationSandboxDrawer
        bind:open={sandboxOpen}
        projectRef={scope.ref}
        node={sandboxNode}
        onExecuted={() => { ledgerRevision += 1; }}
      />
    {/if}
  {/if}
</PagePattern>
