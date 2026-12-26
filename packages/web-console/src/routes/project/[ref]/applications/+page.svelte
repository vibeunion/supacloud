<script lang="ts">
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { untrack } from "svelte";
  import { t } from "svelte-i18n";
  import { Loader2, Plus, RefreshCw, Trash2 } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import DescriptionList from "@svadmin/ui/components/content/DescriptionList.svelte";
  import { apiClient } from "$lib/api";
  import {
    ApplicationRuntimeChanged, validApplicationScope, loadApplicationRuntime, loadApplicationReleases,
    loadApplicationDeploymentEvidence, summarizeDeploymentEvidence,
    type RuntimeResponse, type ReleasePage, type DeploymentEvidenceResponse,
  } from "$lib/application-dashboard";
  import {
    loadApplicationDevelopment, type ApplicationDevelopmentResponse,
  } from "$lib/application-development";
  import ApplicationArchitectureGraph from "$lib/components/ApplicationArchitectureGraph.svelte";
  import ApplicationSandboxDrawer from "$lib/components/ApplicationSandboxDrawer.svelte";
  import CommandLedgerInspector, { type CommandMetricsMap } from "$lib/components/CommandLedgerInspector.svelte";
  import type { ArchGraphNode } from "$lib/application-graph";

  type PreviewRecord = {
    preview_id: string; status: string; release_id: string; branch_name: string;
    created_at: string; updated_at: string;
    cleanup: { required: boolean; completed: boolean; error: string | null };
    resources: {
      database_branch: { status: string; branch_ref: string };
      smoke_test: { status: string; passed: string[]; failed: string[] };
    };
  };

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
  let capacity = $state<{
    pressure: string; activeAllocations: number; activePorts: number; projectAllocations: number;
    usage: { cpu: number; memoryMiB: number; connections: number; concurrency: number; ports: number };
    remaining: { cpu: number; memoryMiB: number; connections: number; concurrency: number; ports: number } | null;
  } | null>(null);
  let capacityState = $state("idle");
  let capacityHistory = $state<Array<{
    generatedAt: string; pressure: string; activeAllocations: number; activePorts: number;
    usage: { cpu: number; memoryMiB: number; connections: number; concurrency: number; ports: number };
  }>>([]);
  let previews = $state<PreviewRecord[]>([]);
  let previewState = $state("idle");
  let previewMutation = $state(false);
  let selectedTopologyNode = $state<{ kind: "route" | "command" | "job" | "module" | "resource"; key: string } | null>(null);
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
  const evidenceSummary = $derived(
    evidence?.evidence ? summarizeDeploymentEvidence($state.snapshot(evidence.evidence)) : null,
  );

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
        return { value: value as NonNullable<typeof capacity>, history };
      }).then(result => {
        if (!controller.signal.aborted) {
          capacity = result.value;
          capacityHistory = result.history as typeof capacityHistory;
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

  function isTopologyHighlighted(kind: "route" | "command" | "job" | "module" | "resource", key: string): boolean {
    if (!selectedTopologyNode || !development) return false;
    const sel = selectedTopologyNode;
    if (sel.kind === kind && sel.key === key) return true;
    const ctx = development.context;
    if (sel.kind === "module") {
      if (kind === "route") return ctx.routes.some((r) => `${r.method}:${r.path}` === key && r.module === sel.key);
      if (kind === "command") return ctx.commands.some((c) => `${c.module}.${c.name}` === key && c.module === sel.key);
      if (kind === "job") return ctx.jobs.some((j) => `${j.module}.${j.name}` === key && j.module === sel.key);
      if (kind === "resource") {
        return ctx.commands.some((c) => c.module === sel.key && c.resources.some((r) => r.resource === key))
          || ctx.jobs.some((j) => j.module === sel.key && j.resources.some((r) => r.resource === key));
      }
    }
    if (sel.kind === "route") {
      const route = ctx.routes.find((r) => `${r.method}:${r.path}` === sel.key);
      if (!route) return false;
      if (kind === "module") return route.module === key;
      if (kind === "command") return Boolean(route.command) && `${route.module}.${route.command}` === key;
      if (kind === "resource" && route.command) {
        const cmd = ctx.commands.find((c) => c.module === route.module && c.name === route.command);
        return Boolean(cmd?.resources.some((r) => r.resource === key));
      }
    }
    if (sel.kind === "command") {
      const cmd = ctx.commands.find((c) => `${c.module}.${c.name}` === sel.key);
      if (!cmd) return false;
      if (kind === "module") return cmd.module === key;
      if (kind === "route") return ctx.routes.some((r) => `${r.method}:${r.path}` === key && r.module === cmd.module && r.command === cmd.name);
      if (kind === "resource") return cmd.resources.some((r) => r.resource === key);
    }
    if (sel.kind === "job") {
      const job = ctx.jobs.find((j) => `${j.module}.${j.name}` === sel.key);
      if (!job) return false;
      if (kind === "module") return job.module === key;
      if (kind === "resource") return job.resources.some((r) => r.resource === key);
    }
    if (sel.kind === "resource") {
      if (kind === "command") return ctx.commands.some((c) => `${c.module}.${c.name}` === key && c.resources.some((r) => r.resource === sel.key));
      if (kind === "job") return ctx.jobs.some((j) => `${j.module}.${j.name}` === key && j.resources.some((r) => r.resource === sel.key));
      if (kind === "module") {
        return ctx.commands.some((c) => c.module === key && c.resources.some((r) => r.resource === sel.key))
          || ctx.jobs.some((j) => j.module === key && j.resources.some((r) => r.resource === sel.key));
      }
    }
    return false;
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
        {#if evidenceSummary}
          <div class="flex flex-wrap items-center gap-3 text-sm font-medium">
            <span>{$t("Applications.customer_assessment")}: <span class="font-mono">{evidenceSummary.status}</span></span>
            <span class="text-muted-foreground">{$t("Applications.recorded_status")}: <span class="font-mono">{evidenceSummary.recordedStatus}</span></span>
          </div>
        {/if}
        <DescriptionList columns={3} items={[
          { label: "Database", value: `${evidence.evidence.database.provider} ${evidence.evidence.database.version} (${evidence.evidence.database.topology})` },
          { label: "Migration", value: `${evidence.evidence.database.migration.status} (${evidence.evidence.database.migration.compatibility})` },
          { label: "Backup", value: evidence.evidence.database.backup.status },
          { label: "Recovery", value: evidence.evidence.database.recovery.status },
          { label: "Authenticated smoke", value: evidence.evidence.health.authenticated_smoke },
          { label: "Rollback", value: evidence.evidence.rollback.status },
          { label: "Recorded", value: evidence.evidence.recorded_at },
        ]} />
        {#if evidenceSummary && evidenceSummary.issues.length > 0}
          <div class="rounded-md border bg-muted/20 p-3 space-y-1.5">
            <h3 class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{$t("Applications.next_actions")}</h3>
            <ul class="space-y-1 text-xs">
              {#each evidenceSummary.issues as issue (`${issue.component}:${issue.status}`)}
                <li>
                  <span class="font-mono font-medium">{issue.component}</span>
                  <span class="mx-1 rounded bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px]">{issue.status}</span>
                  <span class="text-muted-foreground">{issue.nextAction}</span>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
      {/if}
    </section>
    <section class="space-y-3" aria-busy={capacityState === "loading"}>
      <div class="flex items-center justify-between gap-3">
        <h2 class="text-base font-semibold">{$t("Applications.capacity")}</h2>
        {#if capacity}<span class="text-xs font-medium uppercase text-muted-foreground">{capacity.pressure}</span>{/if}
      </div>
      {#if capacityState === "loading"}<DataState state="loading" loadingLabel={$t("Applications.loading")} />
      {:else if capacityState === "error"}<DataState state="error" title={$t("Applications.capacity_unavailable")} description="" retry={refresh} retryLabel={$t("Common.retry")} />
      {:else if capacity}
        <DescriptionList columns={3} items={[
          { label: $t("Applications.active_allocations"), value: capacity.activeAllocations },
          { label: $t("Applications.project_allocations"), value: capacity.projectAllocations },
          { label: $t("Applications.active_ports"), value: `${capacity.activePorts} / ${capacity.usage.ports + (capacity.remaining?.ports ?? 0)}` },
          { label: "CPU", value: `${capacity.usage.cpu} / ${capacity.usage.cpu + (capacity.remaining?.cpu ?? 0)}` },
          { label: $t("Applications.memory"), value: `${capacity.usage.memoryMiB} MiB / ${capacity.usage.memoryMiB + (capacity.remaining?.memoryMiB ?? 0)} MiB` },
          { label: $t("Applications.concurrency"), value: `${capacity.usage.concurrency} / ${capacity.usage.concurrency + (capacity.remaining?.concurrency ?? 0)}` },
        ]} />
        <p class="text-xs text-muted-foreground">{$t("Applications.capacity_note")}</p>
        {#if capacityHistory.length > 0}
          <div class="border-t pt-3">
            <h3 class="text-sm font-semibold">{$t("Applications.capacity_history")}</h3>
            <div class="mt-2 min-w-0">
              <Table.Root class="w-full text-left text-xs">
                <Table.Header><Table.Row class="border-b">
                  <Table.Head class="p-2">{$t("Applications.time")}</Table.Head>
                  <Table.Head class="p-2">{$t("Applications.status")}</Table.Head>
                  <Table.Head class="p-2">CPU</Table.Head>
                  <Table.Head class="p-2">{$t("Applications.memory")}</Table.Head>
                  <Table.Head class="p-2">{$t("Applications.active_ports")}</Table.Head>
                </Table.Row></Table.Header>
                <Table.Body>{#each capacityHistory.slice(0, 6) as item (item.generatedAt)}
                  <Table.Row class="border-b">
                    <Table.Cell class="p-2">{item.generatedAt}</Table.Cell>
                    <Table.Cell class="p-2">{item.pressure}</Table.Cell>
                    <Table.Cell class="p-2">{item.usage.cpu}</Table.Cell>
                    <Table.Cell class="p-2">{item.usage.memoryMiB} MiB</Table.Cell>
                    <Table.Cell class="p-2">{item.activePorts}</Table.Cell>
                  </Table.Row>
                {/each}</Table.Body>
              </Table.Root>
            </div>
          </div>
        {/if}
      {/if}
    </section>
    <section class="space-y-3" aria-busy={previewState === "loading"}>
      <div class="flex flex-wrap items-center justify-between gap-3">
        <h2 class="text-base font-semibold">{$t("Applications.previews")}</h2>
        <Button variant="outline" onclick={createPreview} disabled={previewMutation || !releases?.releases.length} title={$t("Applications.create_preview")}>
          {#if previewMutation}<Loader2 class="h-4 w-4 animate-spin" />{:else}<Plus class="h-4 w-4" />{/if}
          {$t("Applications.create_preview")}
        </Button>
      </div>
      {#if previewState === "loading"}<DataState state="loading" loadingLabel={$t("Applications.loading")} />
      {:else if previewState === "error"}<DataState state="error" title={$t("Applications.preview_unavailable")} description="" retry={refresh} retryLabel={$t("Common.retry")} />
      {:else if previews.length === 0}<DataState state="empty" title={$t("Applications.no_previews")} description="" />
      {:else}
        <div class="min-w-0">
          <Table.Root class="w-full min-w-[720px] text-left text-sm">
            <Table.Header><Table.Row class="border-b">
              <Table.Head class="p-2">{$t("Applications.preview")}</Table.Head><Table.Head class="p-2">{$t("Applications.status")}</Table.Head>
              <Table.Head class="p-2">{$t("Applications.branch")}</Table.Head><Table.Head class="p-2">{$t("Applications.smoke_test")}</Table.Head><Table.Head class="p-2"></Table.Head>
            </Table.Row></Table.Header>
            <Table.Body>{#each previews as preview (preview.preview_id)}
              <Table.Row class="border-b">
                <Table.Cell class="p-2 font-mono text-xs">{preview.preview_id.slice(0, 12)}</Table.Cell>
                <Table.Cell class="p-2">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span>{preview.status}</span>
                    {#if preview.cleanup.error}
                      <span class="rounded bg-red-500/10 px-1.5 py-0.5 text-[10px] text-red-700">{preview.cleanup.error}</span>
                    {:else if preview.cleanup.required}
                      <span class="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700">
                        {preview.cleanup.completed ? $t("Applications.cleanup_done") : $t("Applications.cleanup_pending")}
                      </span>
                    {/if}
                  </div>
                </Table.Cell>
                <Table.Cell class="p-2 font-mono text-xs">{preview.resources.database_branch.branch_ref}</Table.Cell>
                <Table.Cell class="p-2">
                  <div>{preview.resources.smoke_test.status}</div>
                  {#if preview.resources.smoke_test.passed.length > 0 || preview.resources.smoke_test.failed.length > 0}
                    <div class="text-[11px] text-muted-foreground">
                      {$t("Applications.smoke_passed_failed", {
                        values: {
                          passed: preview.resources.smoke_test.passed.length,
                          failed: preview.resources.smoke_test.failed.length,
                        },
                      })}
                    </div>
                  {/if}
                </Table.Cell>
                <Table.Cell class="p-2 text-right">
                  <Button variant="outline" onclick={() => cleanupPreview(preview.preview_id)} disabled={previewMutation || preview.status === "cleaned"} aria-label={$t("Applications.cleanup_preview")} title={$t("Applications.cleanup_preview")}>
                    <Trash2 class="h-4 w-4" />
                  </Button>
                </Table.Cell>
              </Table.Row>
            {/each}</Table.Body>
          </Table.Root>
        </div>
      {/if}
    </section>
    <section class="space-y-3" aria-busy={releaseState === "loading"}>
      <h2 class="text-base font-semibold">{$t("Applications.releases")}</h2>
      {#if releaseState === "loading"}<DataState state="loading" loadingLabel={$t("Applications.loading")} />
      {:else if releaseState === "error"}<DataState state="error" title={$t("Applications.unavailable")} description="" retry={refresh} retryLabel={$t("Common.retry")} />
      {:else if releases}
        {#if releases.releases.length === 0}<DataState state="empty" title={$t("Applications.no_releases")} description="" />
        {:else}
          <div class="min-w-0 overflow-x-auto">
            <Table.Root class="w-full min-w-[760px] text-left text-sm">
              <Table.Header><Table.Row class="border-b"><Table.Head class="min-w-[260px] p-2">{$t("Applications.release")}</Table.Head><Table.Head class="whitespace-nowrap p-2">{$t("Applications.stored_at")}</Table.Head><Table.Head class="p-2">{$t("Applications.target")}</Table.Head><Table.Head class="p-2">{$t("Applications.development")}</Table.Head></Table.Row></Table.Header>
              <Table.Body>{#each releases.releases as release (release.release_id)}
                <Table.Row class="border-b align-top"><Table.Cell class="min-w-[260px] max-w-[360px] whitespace-normal break-all p-2 font-mono text-xs">{release.release_id}</Table.Cell><Table.Cell class="whitespace-nowrap p-2 font-mono text-xs">{release.created_at}</Table.Cell><Table.Cell class="whitespace-normal break-words p-2">{release.targets.map(target => `${target.name} (${target.kind})`).join(", ")}</Table.Cell>
                  <Table.Cell class="p-2"><div class="flex flex-wrap gap-1">{#each release.targets as target (target.name)}
                    <Button variant="outline" disabled={developmentState === "loading"} onclick={() => inspect(release.release_id, target.name, target.object_id)}>{target.name}</Button>
                  {/each}</div></Table.Cell>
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
    {#if developmentState !== "idle"}
      <section class="space-y-3" aria-busy={developmentState === "loading"}>
        <h2 class="text-base font-semibold">{$t("Applications.development")}</h2>
        {#if developmentState === "loading"}<DataState state="loading" loadingLabel={$t("Applications.loading")} />
        {:else if developmentState === "error"}
          <DataState state="error" title={$t("Applications.development_unavailable")} description="" retryLabel={$t("Common.retry")} retry={() => {
            if (developmentSelection) inspect(developmentSelection.releaseId, developmentSelection.target, developmentSelection.objectId);
          }} />
        {:else if development}
          <p class="text-sm font-medium">{$t("Applications.development_verified")}: <span class="font-mono">{development.target}</span> · <span class="break-all font-mono">{development.object_id.slice(0, 12)}</span></p>
          <p class="break-all text-sm">{$t("Applications.release")}: <span class="font-mono">{development.release_id}</span></p>
          <DescriptionList columns={3} items={[
            { label: $t("Applications.modules"), value: development.context.modules.length },
            { label: $t("Applications.routes"), value: development.context.routes.length },
            { label: $t("Applications.commands"), value: development.context.commands.length },
            { label: $t("Applications.jobs"), value: development.context.jobs.length },
            { label: $t("Applications.resources"), value: development.context.resources.length },
          ]} />
          <div class="grid gap-3 md:grid-cols-2">
            {#if development.release_evidence}
              {let re = $derived(development.release_evidence)}
              <div class="space-y-2 rounded-lg border bg-muted/20 p-3 text-xs">
                <div class="flex items-center justify-between gap-2">
                  <h3 class="text-sm font-semibold">{$t("Applications.build_evidence")}</h3>
                  <span class="rounded border bg-background px-1.5 py-0.5 font-mono text-[10px]">{re.schema}</span>
                </div>
                <DescriptionList columns={2} items={[
                  { label: "Manifest", value: re.build.manifestSha256.slice(0, 12) },
                  { label: "Entry", value: `${re.build.entryKind} (${re.build.files} / ${re.build.bytes} B)` },
                  { label: $t("Applications.recommended_tier"), value: re.aot.recommendedDeliveryTier },
                  { label: $t("Applications.zero_eval"), value: `${String(re.aot.zeroEvalVerified)} (fallbacks=${re.aot.aotFallbackCount})` },
                  { label: "Governance", value: `${re.governance.commands} cmd / ${re.governance.jobs} job` },
                  { label: $t("Applications.migration_inventory"), value: re.migrations.status === "present" ? `${re.migrations.count} (${re.migrations.latestVersion ?? "—"})` : "absent" },
                ]} />
                <div class="space-y-1 border-t pt-2">
                  <div class="font-semibold text-muted-foreground">{$t("Applications.rollback_boundaries")}</div>
                  <p><span class="font-mono">app:</span> {re.rollback.application}</p>
                  <p><span class="font-mono">db:</span> {re.rollback.database}</p>
                  <p><span class="font-mono">storage:</span> {re.rollback.storage}</p>
                </div>
              </div>
            {/if}
            <div class="space-y-2 rounded-lg border bg-muted/20 p-3 text-xs">
              <div class="flex items-center justify-between gap-2">
                <h3 class="text-sm font-semibold">{$t("Applications.deployment_correlation")}</h3>
                {#if evidence?.evidence}
                  {let matched = $derived(evidence.evidence.activation.release_id === development.release_id)}
                  <span class="rounded px-1.5 py-0.5 font-mono text-[10px] {matched ? 'bg-emerald-500/10 text-emerald-700' : 'bg-amber-500/10 text-amber-700'}">
                    {$t(matched ? "Applications.correlated_active_release" : "Applications.different_active_release")}
                  </span>
                {/if}
              </div>
              {#if evidence?.evidence}
                {let dep = $derived(evidence.evidence)}
                <DescriptionList columns={2} items={[
                  { label: $t("Applications.customer_assessment"), value: evidenceSummary?.status ?? dep.status },
                  { label: $t("Applications.recorded_status"), value: dep.status },
                  { label: "Database", value: `${dep.database.provider} ${dep.database.version}` },
                  { label: "Migration", value: `${dep.database.migration.status} (${dep.database.migration.compatibility})` },
                  { label: "Backup / Recovery", value: `${dep.database.backup.status} / ${dep.database.recovery.status}` },
                  { label: "Smoke / Rollback", value: `${dep.health.authenticated_smoke} / ${dep.rollback.status}` },
                ]} />
              {:else}
                <p class="text-muted-foreground">{$t("Applications.no_evidence")}</p>
              {/if}
            </div>
          </div>
          <div class="space-y-3 rounded-lg border bg-muted/20 p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 class="text-sm font-semibold">{$t("Applications.topology_title")}</h3>
                <p class="text-xs text-muted-foreground">{$t("Applications.topology_hint")}</p>
              </div>
              <div class="flex items-center gap-2">
                <div class="inline-flex rounded-md border bg-background p-0.5 text-xs">
                  <button type="button" onclick={() => { topologyViewMode = "graph"; }} class="rounded px-2 py-1 {topologyViewMode === 'graph' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}">
                    {$t("Applications.topology_view_graph")}
                  </button>
                  <button type="button" onclick={() => { topologyViewMode = "list"; }} class="rounded px-2 py-1 {topologyViewMode === 'list' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}">
                    {$t("Applications.topology_view_list")}
                  </button>
                </div>
                {#if selectedTopologyNode}
                  <button type="button" onclick={() => { selectedTopologyNode = null; }} class="rounded border bg-background px-2 py-1 text-xs hover:bg-muted">
                    {$t("Applications.topology_clear")}
                  </button>
                {/if}
              </div>
            </div>
            {#if topologyViewMode === "graph"}
              <ApplicationArchitectureGraph
                context={development.context}
                {commandMetrics}
                bind:selectedNode={selectedTopologyNode}
                onTestNode={(node) => {
                  sandboxNode = node;
                  sandboxOpen = true;
                }}
              />
            {:else}
              <div class="grid gap-3 md:grid-cols-4">
              <div class="space-y-1.5">
                <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Applications.routes")}</div>
                {#each development.context.routes as route (`topo-route:${route.method}:${route.path}`)}
                  {let key = $derived(`${route.method}:${route.path}`)}
                  <button type="button" onclick={() => { selectedTopologyNode = { kind: "route", key }; }}
                    class="block w-full truncate rounded border px-2 py-1.5 text-left font-mono text-xs transition-colors {isTopologyHighlighted('route', key) ? 'border-primary bg-primary/10 text-primary' : 'bg-background hover:bg-muted'}">
                    {route.method} {route.path}
                  </button>
                {/each}
              </div>
              <div class="space-y-1.5">
                <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Applications.commands")} / {$t("Applications.jobs")}</div>
                {#each development.context.commands as cmd (`topo-cmd:${cmd.module}:${cmd.name}`)}
                  {let key = $derived(`${cmd.module}.${cmd.name}`)}
                  <button type="button" onclick={() => { selectedTopologyNode = { kind: "command", key }; }}
                    class="block w-full truncate rounded border px-2 py-1.5 text-left font-mono text-xs transition-colors {isTopologyHighlighted('command', key) ? 'border-primary bg-primary/10 text-primary' : 'bg-background hover:bg-muted'}">
                    cmd: {cmd.name}
                  </button>
                {/each}
                {#each development.context.jobs as job (`topo-job:${job.module}:${job.name}`)}
                  {let key = $derived(`${job.module}.${job.name}`)}
                  <button type="button" onclick={() => { selectedTopologyNode = { kind: "job", key }; }}
                    class="block w-full truncate rounded border px-2 py-1.5 text-left font-mono text-xs transition-colors {isTopologyHighlighted('job', key) ? 'border-primary bg-primary/10 text-primary' : 'bg-background hover:bg-muted'}">
                    job: {job.name}
                  </button>
                {/each}
              </div>
              <div class="space-y-1.5">
                <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Applications.modules")}</div>
                {#each development.context.modules as mod (`topo-mod:${mod.name}`)}
                  <button type="button" onclick={() => { selectedTopologyNode = { kind: "module", key: mod.name }; }}
                    class="block w-full truncate rounded border px-2 py-1.5 text-left font-mono text-xs transition-colors {isTopologyHighlighted('module', mod.name) ? 'border-primary bg-primary/10 text-primary' : 'bg-background hover:bg-muted'}">
                    {mod.name}
                  </button>
                {/each}
              </div>
              <div class="space-y-1.5">
                <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Applications.resources")}</div>
                {#each development.context.resources as res (`topo-res:${res.name}`)}
                  <button type="button" onclick={() => { selectedTopologyNode = { kind: "resource", key: res.name }; }}
                    class="block w-full truncate rounded border px-2 py-1.5 text-left font-mono text-xs transition-colors {isTopologyHighlighted('resource', res.name) ? 'border-primary bg-primary/10 text-primary' : 'bg-background hover:bg-muted'}">
                    {res.name} ({res.kind})
                  </button>
                {/each}
              </div>
            </div>
            {/if}
          </div>
          <div class="space-y-2">
            <h3 class="text-sm font-semibold">{$t("Applications.relationships")}</h3>
            {#if development.context.routes.length === 0 && development.context.jobs.length === 0}
              <DataState state="empty" title={$t("Applications.no_relationships")} description="" />
            {:else}
              <div class="min-w-0 rounded-md border">
                <Table.Root class="w-full min-w-[720px] text-left text-xs">
                  <Table.Header class="bg-muted/50">
                    <Table.Row>
                      <Table.Head class="p-2 font-medium">{$t("Applications.api")}</Table.Head>
                      <Table.Head class="p-2 font-medium">{$t("Applications.command")}</Table.Head>
                      <Table.Head class="p-2 font-medium">{$t("Applications.job")}</Table.Head>
                      <Table.Head class="p-2 font-medium">{$t("Applications.resources")}</Table.Head>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body class="divide-y">
                    {#each development.context.routes as route (`${route.method}:${route.path}`)}
                      {let command = $derived(route.command ? development.context.commands.find(candidate => candidate.module === route.module && candidate.name === route.command) : undefined)}
                      <Table.Row>
                        <Table.Cell class="p-2 font-mono">{route.method} {route.path}</Table.Cell>
                        <Table.Cell class="p-2">{route.command ?? "—"}</Table.Cell>
                        <Table.Cell class="p-2">—</Table.Cell>
                        <Table.Cell class="p-2">{command?.resources.map(resource => resource.resource).join(", ") || "—"}</Table.Cell>
                      </Table.Row>
                    {/each}
                    {#each development.context.jobs as job (`job:${job.module}:${job.name}`)}
                      <Table.Row>
                        <Table.Cell class="p-2">—</Table.Cell>
                        <Table.Cell class="p-2">—</Table.Cell>
                        <Table.Cell class="p-2 font-mono">{job.module}.{job.name}</Table.Cell>
                        <Table.Cell class="p-2">{job.resources.map(resource => resource.resource).join(", ") || "—"}</Table.Cell>
                      </Table.Row>
                    {/each}
                  </Table.Body>
                </Table.Root>
              </div>
            {/if}
          </div>
          <h3 class="text-sm font-semibold">{$t("Applications.diagnostics")}</h3>
          {#if development.context.diagnostics.length === 0}<DataState state="empty" title={$t("Applications.no_diagnostics")} description="" />
          {:else}
            <div class="min-w-0">
              <Table.Root class="w-full table-fixed text-left text-sm">
                <Table.Header><Table.Row class="border-b"><Table.Head class="p-2">{$t("Applications.status")}</Table.Head><Table.Head class="p-2">Code</Table.Head><Table.Head class="p-2">File</Table.Head></Table.Row></Table.Header>
                <Table.Body>{#each development.context.diagnostics as diagnostic, index (index)}
                  <Table.Row class="border-b"><Table.Cell class="break-all p-2">{diagnostic.severity}</Table.Cell><Table.Cell class="break-all p-2 font-mono">{diagnostic.code}</Table.Cell><Table.Cell class="break-all p-2">{diagnostic.file ?? ""}{diagnostic.line === undefined ? "" : `:${diagnostic.line}`}</Table.Cell></Table.Row>
                {/each}</Table.Body>
              </Table.Root>
            </div>
          {/if}
        {/if}
      </section>
    {/if}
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
