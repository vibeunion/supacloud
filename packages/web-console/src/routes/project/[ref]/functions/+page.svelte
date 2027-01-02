<script lang="ts">
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Activity, Clock, KeyRound, Loader2, Plus, Trash2, X, Zap } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import { createMutation } from "@tanstack/svelte-query";
  import { useList } from "$lib/admin/unsafe";
  import { buildFunctionTasksPath, type FunctionTaskRecord } from "$lib/function-snippets";
  import { requestImmutableFunctionVersion } from "$lib/function-version-details";
  import type { FunctionRuntimeLogRecord, FunctionRuntimeSeverityFilter } from "$lib/function-runtime-logs";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import FunctionBackgroundGuide from "./FunctionBackgroundGuide.svelte";
  import FunctionCreatePanel from "./FunctionCreatePanel.svelte";
  import FunctionDetailDrawer from "./FunctionDetailDrawer.svelte";
  import FunctionStudioPanels from "./FunctionStudioPanels.svelte";
  import type {
    EdgeFunction,
    EdgeFunctionVersion,
    EdgeFunctionVersionDetail,
    FunctionTaskDetailSnapshot,
    VerifyJwtRequest,
  } from "./function-types";
  import {
    isObservedFunctionActivationId,
    parseAbsentFunctionIdentity,
    parseFunctionActivationReceipt,
    parseFunctionConfigReceipt,
    parseFunctionCreateReceipt,
    parseFunctionDeleteReceipt,
  } from "$lib/edge-function-mutation-receipts";

  const projectRef = $derived(page.params.ref);

  function requiredProjectRef(): string {
    if (typeof projectRef !== "string" || projectRef.length === 0) {
      throw new Error($t("Functions.invalid_project_ref"));
    }
    return projectRef;
  }

  const query = useList<EdgeFunction>({ get resource() { return `v1/projects/${projectRef}/functions`; } });
  const fetchedFunctions = $derived(Array.isArray(query.data?.data) ? query.data.data : ((query.data?.data as unknown as Record<string, unknown>)?.functions as EdgeFunction[] || []));
  let functions = $state<EdgeFunction[]>([]);
  let showCreate = $state(false);
  let selectedFunction = $state<EdgeFunction | null>(null);
  let drawerOpen = $state(false);
  let jwtUpdatingSlug = $state<string | null>(null);
  let confirmDeleteSlug = $state<string | null>(null);
  let functionTasks = $state<FunctionTaskRecord[]>([]);
  let taskDetails = $state<Record<string, FunctionTaskDetailSnapshot>>({});
  let tasksLoading = $state(false);
  let tasksError = $state<string | null>(null);
  let taskDetailLoadingId = $state<string | null>(null);
  let taskDetailError = $state<string | null>(null);
  let functionRuntimeLogs = $state<FunctionRuntimeLogRecord[]>([]);
  let functionLogsLoading = $state(false);
  let functionLogsError = $state<string | null>(null);
  let functionVersions = $state<EdgeFunctionVersion[]>([]);
  let versionsLoading = $state(false);
  let versionsError = $state<string | null>(null);
  let selectedVersion = $state<EdgeFunctionVersionDetail | null>(null);
  let selectedVersionKey = $state<string | null>(null);
  let versionDetailLoading = $state<string | null>(null);
  let versionDetailError = $state<string | null>(null);
  let versionSwitching = $state<string | null>(null);
  let runtimeSeverityFilter = $state<FunctionRuntimeSeverityFilter>("all");
  let runtimeLogSearch = $state("");
  let runtimeLogLimit = $state(20);
  let expandedTaskId = $state<string | null>(null);
  let newSlug = $state("");
  let newCode = $state(`export default async function handler(req: Request) {
  const { name } = await req.json();
  const data = {
    message: \`Hello \${name}!\`,
  };

  return new Response(
    JSON.stringify(data),
    { headers: { "Content-Type": "application/json" } },
  );
}`);
  let deployMsg = $state<string | null>(null);

  $effect(() => {
    functions = fetchedFunctions;
  });

  function functionStatusLabel(status: string) {
    return status === "ACTIVE" ? $t("Functions.status_active") : status;
  }

  async function copySnippet(content: string, label: string) {
    try {
      await navigator.clipboard.writeText(content);
      toast.success($t("Functions.copied_label", { values: { label } }));
    } catch {
      toast.error($t("Functions.copy_failed_label", { values: { label } }));
    }
  }

  async function loadFunctionTasks(slug: string, version?: string | null) {
    tasksLoading = true;
    tasksError = null;
    try {
      const res = await apiClient(buildFunctionTasksPath(String(projectRef), slug, 8, version));
      const payload = await res.json().catch(() => []);
      if (!res.ok) throw new Error(payload?.message || $t("Functions.load_tasks_failed"));
      functionTasks = Array.isArray(payload) ? payload : [];
    } catch (error) {
      functionTasks = [];
      tasksError = error instanceof Error ? error.message : $t("Functions.load_tasks_failed");
    } finally {
      tasksLoading = false;
    }
  }

  async function loadFunctionRuntimeLogs(slug: string, limit = runtimeLogLimit, version?: string | null) {
    functionLogsLoading = true;
    functionLogsError = null;
    try {
      const queryParams = new URLSearchParams({ limit: String(limit) });
      if (version) queryParams.set("version", version);
      const res = await apiClient(
        `/v1/projects/${projectRef}/functions/${encodeURIComponent(slug)}/logs?${queryParams.toString()}`,
      );
      const payload = await res.json().catch(() => ({ logs: [] }));
      if (!res.ok) throw new Error(payload?.message || $t("Functions.load_logs_failed"));
      functionRuntimeLogs = Array.isArray(payload?.logs) ? payload.logs : [];
    } catch (error) {
      functionRuntimeLogs = [];
      functionLogsError = error instanceof Error ? error.message : $t("Functions.load_logs_failed");
    } finally {
      functionLogsLoading = false;
    }
  }

  async function loadFunctionVersions(slug: string) {
    versionsLoading = true;
    versionsError = null;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/functions/${encodeURIComponent(slug)}/versions`);
      const payload = await res.json().catch(() => []);
      if (!res.ok) throw new Error(payload?.message || $t("Functions.load_versions_failed"));
      functionVersions = Array.isArray(payload) ? payload : [];
    } catch (error) {
      functionVersions = [];
      versionsError = error instanceof Error ? error.message : $t("Functions.load_versions_failed");
    } finally {
      versionsLoading = false;
    }
  }

  async function loadVersionDetail(slug: string, version: string) {
    versionDetailLoading = version;
    versionDetailError = null;
    try {
      const res = await requestImmutableFunctionVersion(apiClient, { projectRef, slug, version });
      if (res === null) {
        selectedVersion = null;
        selectedVersionKey = null;
        versionDetailError = $t("Functions.v0_compat_notice");
        return;
      }
      const payload = await res.json().catch(() => null);
      if (!res.ok) throw new Error(payload?.message || $t("Functions.load_version_detail_failed"));
      selectedVersion = payload;
      selectedVersionKey = version;
      await Promise.all([
        loadFunctionTasks(slug, version),
        loadFunctionRuntimeLogs(slug, runtimeLogLimit, version),
      ]);
    } catch (error) {
      versionDetailError = error instanceof Error ? error.message : $t("Functions.load_version_detail_failed");
    } finally {
      versionDetailLoading = null;
    }
  }

  function activeVersionForSlug(slug: string): string {
    const activeVersion = functions.find((fn) => fn.slug === slug)?.version;
    if (typeof activeVersion !== "number" || !Number.isSafeInteger(activeVersion) || activeVersion < 0) {
      throw new Error($t("Functions.invalid_active_version"));
    }
    return String(activeVersion);
  }

  function activationIdForSlug(slug: string): string {
    const activationId = functions.find((fn) => fn.slug === slug)?.activation_id;
    if (!isObservedFunctionActivationId(activationId)) {
      throw new Error($t("Functions.invalid_activation_id"));
    }
    return activationId;
  }

  async function activateFunctionVersion(slug: string, version: string) {
    versionSwitching = version;
    try {
      const functionProjectRef = requiredProjectRef();
      const expectedActiveVersion = activeVersionForSlug(slug);
      const expectedActivationId = activationIdForSlug(slug);
      const res = await apiClient(`/v1/projects/${functionProjectRef}/functions/${encodeURIComponent(slug)}/versions/${encodeURIComponent(version)}/activate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expected_active_version: expectedActiveVersion,
          expected_activation_id: expectedActivationId,
        }),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok) throw new Error(payload?.message || $t("Functions.switch_version_failed"));
      const receipt = parseFunctionActivationReceipt(payload, {
        projectRef: functionProjectRef,
        slug,
        expectedActivationId,
        previousActiveVersion: expectedActiveVersion,
        targetVersion: version,
      });

      toast.success($t("Functions.switched_version", { values: { slug, version } }));
      if (selectedFunction?.slug === slug) {
        selectedFunction = {
          ...selectedFunction,
          version: Number(receipt.activeVersion),
          activation_id: receipt.activationId,
        };
      }
      await Promise.all([
        loadFunctionVersions(slug),
        query.refetch(),
        loadVersionDetail(slug, version),
      ]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Functions.switch_version_failed"));
    } finally {
      versionSwitching = null;
    }
  }

  async function loadTaskDetail(taskId: string) {
    taskDetailLoadingId = taskId;
    taskDetailError = null;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/tasks/${encodeURIComponent(taskId)}`);
      const payload = await res.json().catch(() => null);
      if (!res.ok) throw new Error(payload?.message || $t("Functions.load_task_detail_failed"));
      taskDetails = { ...taskDetails, [taskId]: payload };
    } catch (error) {
      taskDetailError = error instanceof Error ? error.message : $t("Functions.load_task_detail_failed");
    } finally {
      taskDetailLoadingId = null;
    }
  }

  async function openFunctionDrawer(fn: EdgeFunction) {
    selectedFunction = fn;
    drawerOpen = true;
    taskDetailError = null;
    runtimeSeverityFilter = "all";
    runtimeLogSearch = "";
    runtimeLogLimit = 20;
    selectedVersion = null;
    selectedVersionKey = null;
    versionDetailError = null;
    await Promise.all([
      loadFunctionTasks(fn.slug, String(fn.version)),
      loadFunctionRuntimeLogs(fn.slug, 20, String(fn.version)),
      loadFunctionVersions(fn.slug),
    ]);
    await loadVersionDetail(fn.slug, String(fn.version));
  }

  function closeFunctionDrawer() {
    drawerOpen = false;
    selectedFunction = null;
    functionTasks = [];
    taskDetails = {};
    tasksError = null;
    taskDetailError = null;
    functionRuntimeLogs = [];
    functionLogsError = null;
    functionVersions = [];
    versionsError = null;
    selectedVersion = null;
    selectedVersionKey = null;
    versionDetailError = null;
    versionDetailLoading = null;
    versionSwitching = null;
    runtimeSeverityFilter = "all";
    runtimeLogSearch = "";
    runtimeLogLimit = 20;
    expandedTaskId = null;
  }

  async function toggleExpandedTask(taskId: string) {
    expandedTaskId = expandedTaskId === taskId ? null : taskId;
    if (expandedTaskId === taskId && !taskDetails[taskId]) {
      await loadTaskDetail(taskId);
    }
  }

  const deployMutation = createMutation(() => ({
    mutationFn: async () => {
      const functionProjectRef = requiredProjectRef();
      const slug = newSlug.trim();
      const resourcePath = `/v1/projects/${functionProjectRef}/functions/${encodeURIComponent(slug)}`;
      const identityResponse = await apiClient(`${resourcePath}/config`);
      const identityPayload = await identityResponse.json().catch(() => null);
      if (!identityResponse.ok) {
        throw new Error(identityPayload?.message || $t("Functions.read_activation_failed"));
      }
      const identity = parseAbsentFunctionIdentity(identityPayload, {
        projectRef: functionProjectRef,
        slug,
      });
      const res = await apiClient(resourcePath, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: newCode,
          expected_active_version: "absent",
          expected_activation_id: identity.activationId,
        }),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(payload?.error || payload?.message || res.statusText);
      }
      const receipt = parseFunctionCreateReceipt(payload, {
        projectRef: functionProjectRef,
        slug,
        expectedActivationId: identity.activationId,
      });
      return { slug, receipt };
    },
    onSuccess: ({ slug }) => {
      deployMsg = $t("Functions.deploy_success", { values: { slug } });
      showCreate = false;
      newSlug = "";
      query.refetch();
      setTimeout(() => (deployMsg = null), 4000);
    },
    onError: (err: unknown) => {
      deployMsg = $t("Functions.deploy_failed", { values: { message: err instanceof Error ? err.message : String(err) } });
      setTimeout(() => (deployMsg = null), 4000);
    },
  }));

  function deployFunction() {
    if (!newSlug.trim()) {
      deployMsg = $t("Functions.slug_required");
      setTimeout(() => (deployMsg = null), 3000);
      return;
    }
    deployMsg = null;
    deployMutation.mutate();
  }

  const deleteMutation = createMutation(() => ({
    mutationFn: async (slug: string) => {
      const functionProjectRef = requiredProjectRef();
      const previousActiveVersion = activeVersionForSlug(slug);
      const expectedActivationId = activationIdForSlug(slug);
      const res = await apiClient(`/v1/projects/${functionProjectRef}/functions/${encodeURIComponent(slug)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected_activation_id: expectedActivationId }),
      });
      if (!res.ok) throw new Error("Delete failed");
      parseFunctionDeleteReceipt(await res.json(), {
        projectRef: functionProjectRef,
        slug,
        expectedActivationId,
        previousActiveVersion,
      });
      return { slug };
    },
    onSuccess: (data) => {
      confirmDeleteSlug = null;
      deployMsg = $t("Functions.deleted_success", { values: { slug: data.slug } });
      setTimeout(() => (deployMsg = null), 3000);
      query.refetch();
    },
    onError: () => {
      confirmDeleteSlug = null;
      toast.error($t("Functions.delete_failed"));
    },
  }));

  const verifyJwtMutation = createMutation(() => ({
    mutationFn: async ({ slug, verifyJwt }: VerifyJwtRequest) => {
      const functionProjectRef = requiredProjectRef();
      const expectedActivationId = activationIdForSlug(slug);
      const res = await apiClient(`/v1/projects/${functionProjectRef}/functions/${encodeURIComponent(slug)}/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          verify_jwt: verifyJwt,
          expected_activation_id: expectedActivationId,
        }),
      });
      if (!res.ok) throw new Error("Function configuration update failed");
      const receipt = parseFunctionConfigReceipt(await res.json(), {
        projectRef: functionProjectRef,
        slug,
        expectedActivationId,
        verifyJwt,
      });
      return { slug, verifyJwt: receipt.verifyJwt, activationId: receipt.activationId };
    },
    onMutate: ({ slug }) => {
      jwtUpdatingSlug = slug;
    },
    onSuccess: ({ slug, verifyJwt, activationId }) => {
      functions = functions.map((fn) => (
        fn.slug === slug ? { ...fn, verify_jwt: verifyJwt, activation_id: activationId } : fn
      ));
      if (selectedFunction?.slug === slug) {
        selectedFunction = { ...selectedFunction, verify_jwt: verifyJwt, activation_id: activationId };
      }
      toast.success(`${slug}: ${$t(verifyJwt ? "Functions.jwt_enabled" : "Functions.jwt_disabled")}`);
      void query.refetch();
    },
    onError: (_error, { slug }) => {
      toast.error($t("Functions.jwt_update_failed", { values: { slug } }));
    },
    onSettled: () => {
      jwtUpdatingSlug = null;
    },
  }));

  function toggleVerifyJwt(fn: EdgeFunction) {
    verifyJwtMutation.mutate({ slug: fn.slug, verifyJwt: !fn.verify_jwt });
  }
</script>

<div class="flex h-full flex-col space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <h1 class="text-2xl font-semibold tracking-tight">{$t("Navigation.edge_functions")}</h1>
    <div class="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" href={`/project/${projectRef}/tasks`}>
        <Activity size={14} />
        {$t("Functions.background_tasks")}
      </Button>
      <Button variant="outline" size="sm" href={`/project/${projectRef}/functions/secrets`}>
        <KeyRound size={14} />
        {$t("Functions.secrets")}
      </Button>
      <Button size="sm" type="button" onclick={() => (showCreate = !showCreate)}>
        {#if showCreate}<X size={14} /> {$t("Functions.cancel")}{:else}<Plus size={14} /> {$t("Functions.create_new")}{/if}
      </Button>
    </div>
  </div>

  <FunctionBackgroundGuide {projectRef} onCopy={(content, label) => void copySnippet(content, label)} />

  {#if deployMsg}
    <FeedbackNotice
      tone={deployMsg.startsWith("❌") ? "danger" : "info"}
      message={deployMsg}
    />
  {/if}

  {#if showCreate}
    <FunctionCreatePanel bind:newSlug bind:newCode deploying={deployMutation.isPending} onDeploy={deployFunction} />
  {/if}

  <DataPanel padding="none" class="flex-1 overflow-hidden">
    {#if query.isLoading}
      <div class="flex flex-col items-center justify-center gap-3 py-20 text-muted-foreground">
        <Loader2 size={28} class="animate-spin text-primary" />
        <p class="font-mono text-xs uppercase tracking-wider">{$t("Functions.loading_list")}</p>
      </div>
    {:else if functions.length === 0}
      <div class="flex flex-col items-center justify-center gap-3 py-20 text-center text-muted-foreground">
        <div class="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
          <Zap size={24} />
        </div>
        <p class="font-medium text-foreground">{$t("Functions.no_functions")}</p>
        <p class="max-w-md text-xs">{$t("Functions.description")}</p>
        <Button size="sm" type="button" onclick={() => (showCreate = true)} class="mt-2">
          <Plus size={14} />
          {$t("Functions.create_first")}
        </Button>
      </div>
    {:else}
      <Table.Root>
        <Table.Header>
          <Table.Row>
            <Table.Head>{$t("Functions.function_name")}</Table.Head>
            <Table.Head>{$t("Functions.status")}</Table.Head>
            <Table.Head>{$t("Functions.jwt_verification")}</Table.Head>
            <Table.Head>{$t("Functions.endpoint")}</Table.Head>
            <Table.Head>{$t("Functions.created_at")}</Table.Head>
            <Table.Head class="text-right"></Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {#each functions as fn (fn.slug)}
            <Table.Row>
              <Table.Cell>
                <Button variant="ghost" size="sm" type="button" onclick={() => openFunctionDrawer(fn)} class="px-1.5 font-mono text-xs font-semibold">
                  <Zap size={13} class="text-primary" />
                  {fn.slug}
                </Button>
              </Table.Cell>
              <Table.Cell>
                <span title={fn.status}>
                  <StatusBadge status={fn.status === "ACTIVE" ? "success" : "warning"} label={functionStatusLabel(fn.status)} />
                </span>
              </Table.Cell>
              <Table.Cell>
                <button
                  type="button"
                  onclick={() => toggleVerifyJwt(fn)}
                  disabled={verifyJwtMutation.isPending}
                  aria-busy={jwtUpdatingSlug === fn.slug}
                  aria-pressed={fn.verify_jwt}
                  aria-label={$t(fn.verify_jwt ? "Functions.jwt_disable_action" : "Functions.jwt_enable_action")}
                  class="relative inline-flex h-5 w-9 items-center rounded-full transition-colors disabled:cursor-wait disabled:opacity-70 {fn.verify_jwt ? 'bg-primary' : 'bg-muted-foreground/30'}"
                  title={$t(fn.verify_jwt ? "Functions.jwt_disable_action" : "Functions.jwt_enable_action")}
                >
                  {#if jwtUpdatingSlug === fn.slug}
                    <Loader2 size={12} class="absolute left-3 animate-spin text-primary-foreground" />
                  {:else}
                    <span class="inline-block h-3.5 w-3.5 rounded-full bg-background shadow-xs transition-transform {fn.verify_jwt ? 'translate-x-[18px]' : 'translate-x-[3px]'}"></span>
                  {/if}
                </button>
              </Table.Cell>
              <Table.Cell><code class="text-xs text-muted-foreground">/functions/v1/{fn.slug}</code></Table.Cell>
              <Table.Cell class="font-mono text-xs tabular-nums text-muted-foreground">
                <span class="inline-flex items-center gap-1"><Clock size={12} />{new Date(fn.created_at).toLocaleDateString()}</span>
              </Table.Cell>
              <Table.Cell class="text-right">
                {#if confirmDeleteSlug === fn.slug}
                  <div class="inline-flex items-center gap-1">
                    <Button
                      variant="destructive"
                      size="sm"
                      type="button"
                      disabled={deleteMutation.isPending}
                      onclick={() => deleteMutation.mutate(fn.slug)}
                    >
                      {$t("Common.delete")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onclick={() => { confirmDeleteSlug = null; }}
                    >
                      {$t("Functions.cancel")}
                    </Button>
                  </div>
                {:else}
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    onclick={() => { confirmDeleteSlug = fn.slug; }}
                    disabled={deleteMutation.isPending}
                    title={$t("Common.delete") || "Delete"}
                  >
                    <Trash2 size={14} class="text-destructive" />
                  </Button>
                {/if}
              </Table.Cell>
            </Table.Row>
          {/each}
        </Table.Body>
      </Table.Root>
    {/if}
  </DataPanel>

  <FunctionStudioPanels projectRef={String(projectRef ?? "")} {functions} />
</div>

{#if selectedFunction}
  <FunctionDetailDrawer
    bind:open={drawerOpen}
    {projectRef}
    {selectedFunction}
    {functionVersions}
    {versionsLoading}
    {versionsError}
    {selectedVersion}
    {selectedVersionKey}
    {versionDetailLoading}
    {versionDetailError}
    {versionSwitching}
    {functionTasks}
    {tasksLoading}
    {tasksError}
    {expandedTaskId}
    {taskDetailLoadingId}
    {taskDetailError}
    {taskDetails}
    {functionRuntimeLogs}
    {functionLogsLoading}
    {functionLogsError}
    bind:runtimeSeverityFilter
    bind:runtimeLogSearch
    {runtimeLogLimit}
    {functionStatusLabel}
    onClose={closeFunctionDrawer}
    onLoadVersionDetail={(slug, version) => void loadVersionDetail(slug, version)}
    onActivateVersion={(slug, version) => void activateFunctionVersion(slug, version)}
    onToggleTask={(taskId) => void toggleExpandedTask(taskId)}
    onLoadMoreLogs={() => selectedFunction && void loadFunctionRuntimeLogs(selectedFunction.slug, runtimeLogLimit + 20, selectedVersionKey)}
    onCopy={(content, label) => void copySnippet(content, label)}
  />
{/if}
