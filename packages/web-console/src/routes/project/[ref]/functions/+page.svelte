<script lang="ts">
  import { apiClient } from "$lib/api";

  import { page } from "$app/state";
  import dayjs from "dayjs";
  import { t } from "svelte-i18n";
  import { Loader2, Zap, Trash2, KeyRound, Clock, Plus, X, Upload, Code2, Copy, BookOpen, ArrowRight, Activity, RadioTower, ShieldCheck, RotateCcw, GitBranch, Bug, BarChart3 } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import { createMutation } from "@tanstack/svelte-query";
  import { useList } from "$lib/admin/unsafe";
  import type { BaseRecord } from "@svadmin/core";
  import { buildFunctionTasksPath, type FunctionTaskRecord } from "$lib/function-snippets";
  import { requestImmutableFunctionVersion } from "$lib/function-version-details";
  import type { FunctionRuntimeSeverityFilter, FunctionRuntimeLogRecord } from "$lib/function-runtime-logs";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import Drawer from "@svadmin/ui/components/Drawer.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import FunctionBackgroundGuide from "./FunctionBackgroundGuide.svelte";
  import FunctionCreatePanel from "./FunctionCreatePanel.svelte";
  import FunctionDrawerObservability from "./FunctionDrawerObservability.svelte";
  import FunctionVersionInspector from "./FunctionVersionInspector.svelte";
  import {
    isObservedFunctionActivationId,
    parseAbsentFunctionIdentity,
    parseFunctionActivationReceipt,
    parseFunctionConfigReceipt,
    parseFunctionCreateReceipt,
    parseFunctionDeleteReceipt,
  } from "$lib/edge-function-mutation-receipts";

  interface EdgeFunction extends BaseRecord {
    id: string;
    slug: string;
    name: string;
    status: string;
    version: number;
    activation_id: string;
    verify_jwt: boolean;
    created_at: string;
    updated_at: string;
  }

  interface EdgeFunctionVersion {
    version: string;
    is_active: boolean;
    created_at: string;
    updated_at: string;
    bundle_path: string | null;
    source_path: string | null;
    source_dir_path: string | null;
    has_bundle: boolean;
    has_source: boolean;
    has_source_dir: boolean;
  }

  interface EdgeFunctionVersionDetail extends EdgeFunctionVersion {
    bundle_code: string | null;
    source_code: string | null;
  }

  interface VerifyJwtRequest {
    slug: string;
    verifyJwt: boolean;
  }

  const projectRef = $derived(page.params.ref);

  function requiredProjectRef(): string {
    if (typeof projectRef !== "string" || projectRef.length === 0) {
      throw new Error("当前项目标识无效，请刷新后重试");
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
  let functionTasks = $state<FunctionTaskRecord[]>([]);
  let taskDetails = $state<Record<string, {
    id: string;
    status: string;
    error?: string | null;
    latest_logs?: Array<{
      timestamp: string;
      stream: "stdout" | "stderr";
      level: string;
      message: string;
    }>;
    attempts?: Array<{
      attempt_no: number;
      status: string;
      started_at: string;
      completed_at?: string | null;
      duration_ms?: number | null;
      error?: string | null;
      response_status?: number | null;
      logs?: Array<{
        timestamp: string;
        stream: "stdout" | "stderr";
        level: string;
        message: string;
      }> | null;
    }>;
  }>>({});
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
  let deploying = $state(false);
  let deployMsg = $state<string | null>(null);

  $effect(() => {
    functions = fetchedFunctions;
  });

  const currentDrawerSlug = $derived(selectedFunction?.slug || "");
  const selectedVersionSnapshot = $derived(selectedVersion);

  function functionStatusLabel(status: string) {
    return status === "ACTIVE" ? $t("Functions.status_active") : status;
  }

  async function copySnippet(content: string, label: string) {
    try {
      await navigator.clipboard.writeText(content);
      toast.success(`${label} 已复制`);
    } catch {
      toast.error(`无法复制 ${label}`);
    }
  }

  async function loadFunctionTasks(slug: string, version?: string | null) {
    tasksLoading = true;
    tasksError = null;
    try {
      const res = await apiClient(
        buildFunctionTasksPath(String(projectRef), slug, 8, version),
      );
      const payload = await res.json().catch(() => []);
      if (!res.ok) {
        throw new Error(payload?.message || "获取函数任务失败");
      }
      functionTasks = Array.isArray(payload) ? payload : [];
    } catch (error) {
      functionTasks = [];
      tasksError = error instanceof Error ? error.message : "获取函数任务失败";
    } finally {
      tasksLoading = false;
    }
  }

  async function loadFunctionRuntimeLogs(slug: string, limit = runtimeLogLimit, version?: string | null) {
    functionLogsLoading = true;
    functionLogsError = null;
    try {
      const query = new URLSearchParams({
        limit: String(limit),
      });
      if (version) {
        query.set("version", version);
      }
      const res = await apiClient(
        `/v1/projects/${projectRef}/functions/${encodeURIComponent(slug)}/logs?${query.toString()}`,
      );
      const payload = await res.json().catch(() => ({ logs: [] }));
      if (!res.ok) {
        throw new Error(payload?.message || "获取函数日志失败");
      }

      functionRuntimeLogs = Array.isArray(payload?.logs) ? payload.logs : [];
    } catch (error) {
      functionRuntimeLogs = [];
      functionLogsError = error instanceof Error ? error.message : "获取函数日志失败";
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
      if (!res.ok) {
        throw new Error(payload?.message || "获取函数版本失败");
      }
      functionVersions = Array.isArray(payload) ? payload : [];
    } catch (error) {
      functionVersions = [];
      versionsError = error instanceof Error ? error.message : "获取函数版本失败";
    } finally {
      versionsLoading = false;
    }
  }

  async function loadVersionDetail(slug: string, version: string) {
    versionDetailLoading = version;
    versionDetailError = null;
    try {
      const res = await requestImmutableFunctionVersion(apiClient, {
        projectRef,
        slug,
        version,
      });
      if (res === null) {
        selectedVersion = null;
        selectedVersionKey = null;
        versionDetailError = "兼容版本 v0 仅作为并发控制标记，不提供不可变版本详情";
        return;
      }
      const payload = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(payload?.message || "获取函数版本详情失败");
      }
      selectedVersion = payload;
      selectedVersionKey = version;
      await Promise.all([
        loadFunctionTasks(slug, version),
        loadFunctionRuntimeLogs(slug, runtimeLogLimit, version),
      ]);
    } catch (error) {
      versionDetailError = error instanceof Error ? error.message : "获取函数版本详情失败";
    } finally {
      versionDetailLoading = null;
    }
  }

  function activeVersionForSlug(slug: string): string {
    const activeVersion = functions.find((fn) => fn.slug === slug)?.version;
    if (typeof activeVersion !== "number" || !Number.isSafeInteger(activeVersion) || activeVersion < 0) {
      throw new Error("当前函数激活版本无效，请刷新后重试");
    }
    return String(activeVersion);
  }

  function activationIdForSlug(slug: string): string {
    const activationId = functions.find((fn) => fn.slug === slug)?.activation_id;
    if (!isObservedFunctionActivationId(activationId)) {
      throw new Error("当前函数激活标识无效，请刷新后重试");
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
      if (!res.ok) {
        throw new Error(payload?.message || "切换函数版本失败");
      }
      const receipt = parseFunctionActivationReceipt(payload, {
        projectRef: functionProjectRef,
        slug,
        expectedActivationId,
        previousActiveVersion: expectedActiveVersion,
        targetVersion: version,
      });

      toast.success(`${slug} 已切换到 v${version}`);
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
      toast.error(error instanceof Error ? error.message : "切换函数版本失败");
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
      if (!res.ok) {
        throw new Error(payload?.message || "获取任务详情失败");
      }

      taskDetails = {
        ...taskDetails,
        [taskId]: payload,
      };
    } catch (error) {
      taskDetailError = error instanceof Error ? error.message : "获取任务详情失败";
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
        throw new Error(identityPayload?.message || "读取函数激活标识失败");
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
      deployMsg = `✅ 函数 "${slug}" 部署成功`;
      showCreate = false;
      newSlug = "";
      query.refetch();
      setTimeout(() => deployMsg = null, 4000);
    },
    onError: (err: unknown) => {
      deployMsg = `❌ 部署失败: ${(err instanceof Error ? err.message : String(err))}`;
      setTimeout(() => deployMsg = null, 4000);
    }
  }));

  function deployFunction() {
    if (!newSlug.trim()) {
      deployMsg = "❌ 请输入函数名称（slug）";
      setTimeout(() => deployMsg = null, 3000);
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
      deployMsg = `函数 "${data.slug}" 已删除`;
      setTimeout(() => deployMsg = null, 3000);
      query.refetch();
    },
    onError: () => {
      toast.error("无法删除函数");
    }
  }));

  function deleteFunction(slug: string) {
    if (!confirm(`确定删除 Edge Function "${slug}"？此操作不可恢复。`)) return;
    deleteMutation.mutate(slug);
  }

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
                <Button variant="ghost" size="icon-sm" type="button" onclick={() => deleteFunction(fn.slug)} disabled={deleteMutation.isPending} title={$t("Common.delete") || "Delete"}>
                  <Trash2 size={14} class="text-destructive" />
                </Button>
              </Table.Cell>
            </Table.Row>
          {/each}
        </Table.Body>
      </Table.Root>
    {/if}
  </DataPanel>
</div>

{#if selectedFunction}
  <Drawer bind:open={drawerOpen} placement="right" width="48rem" footer={false} onCancel={closeFunctionDrawer}>
    {#snippet title()}
      <div>
        <div class="font-mono text-base font-semibold">{selectedFunction?.slug}</div>
        <p class="mt-0.5 text-xs font-normal text-muted-foreground">版本切换、调用示例、关联后台任务与原始运行日志</p>
      </div>
    {/snippet}

    <div class="space-y-5">
      <div class="grid gap-3 md:grid-cols-3">
        <div class="rounded-lg border bg-muted/20 p-3">
          <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Functions.status")}</div>
          <div title={selectedFunction.status} class="mt-1 text-sm font-semibold">{functionStatusLabel(selectedFunction.status)}</div>
        </div>
        <div class="rounded-lg border bg-muted/20 p-3">
          <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Functions.version")}</div>
          <div class="mt-1 text-sm font-semibold">v{selectedFunction.version}</div>
        </div>
        <div class="rounded-lg border bg-muted/20 p-3">
          <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Functions.jwt_verification")}</div>
          <div class="mt-1 text-sm font-semibold">{selectedFunction.verify_jwt ? $t("Functions.enabled") : $t("Functions.disabled")}</div>
        </div>
        <div class="rounded-lg border bg-muted/20 p-3">
          <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Functions.endpoint")}</div>
          <div class="mt-1 break-all font-mono text-xs">/functions/v1/{selectedFunction?.slug}</div>
        </div>
        <div class="rounded-lg border bg-muted/20 p-3">
          <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Functions.last_deploy")}</div>
          <div class="mt-1 text-sm font-semibold">{dayjs(selectedFunction.updated_at).format("YYYY-MM-DD HH:mm:ss")}</div>
        </div>
        <div class="rounded-lg border bg-muted/20 p-3">
          <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Functions.created_at")}</div>
          <div class="mt-1 text-sm font-semibold">{dayjs(selectedFunction.created_at).format("YYYY-MM-DD HH:mm:ss")}</div>
        </div>
      </div>

        <div class="flex items-center justify-between gap-3">
          <div>
            <div class="text-sm font-semibold flex items-center gap-2">
              <GitBranch size={15} class="text-primary" />
              函数版本管理
            </div>
            <p class="text-xs text-muted-foreground mt-1">查看历史版本、检查源码/编译产物，并将当前激活版本切换到任意历史版本。</p>
          </div>
          <div class="text-[11px] text-muted-foreground">
            {$t("Functions.active_version", { values: { version: selectedFunction.version } })}
          </div>
        </div>

        {#if versionsLoading}
          <div class="rounded-xl border border-border/50 bg-muted/20 py-10 flex flex-col items-center justify-center gap-3 text-muted-foreground">
            <Loader2 size={24} class="animate-spin" />
            <p class="text-xs font-mono uppercase tracking-[0.16em]">正在加载函数版本...</p>
          </div>
        {:else if versionsError}
          <div class="rounded-xl border border-red-500/20 bg-red-500/5 px-4 py-3 text-sm text-red-700">
            {versionsError}
          </div>
        {:else}
          <div class="grid gap-4 xl:grid-cols-[0.95fr_1.05fr]">
            <div class="space-y-3">
              {#if functionVersions.length === 0}
                <div class="rounded-xl border border-border/50 bg-muted/20 py-8 text-center text-sm text-muted-foreground">
                  暂时没有可用的版本快照。
                </div>
              {:else}
                {#each functionVersions as versionRecord}
                  <div class={`rounded-xl border p-4 space-y-3 transition-colors ${
                    versionRecord.is_active
                      ? "border-primary/30 bg-primary/5"
                      : "border-border/50 bg-muted/20"
                  }`}>
                    <div class="flex items-start justify-between gap-3">
                      <div class="space-y-1">
                        <div class="flex items-center gap-2 flex-wrap">
                          <span class="font-mono font-semibold text-sm">v{versionRecord.version}</span>
                          {#if versionRecord.is_active}
                            <span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-primary/10 text-primary">{$t("Functions.status_active")}</span>
                          {/if}
                        </div>
                        <div class="text-[11px] text-muted-foreground">
                          {dayjs(versionRecord.updated_at).format("YYYY-MM-DD HH:mm:ss")}
                        </div>
                      </div>
                      <div class="flex items-center gap-2">
                        <button
                          onclick={() => loadVersionDetail(currentDrawerSlug, versionRecord.version)}
                          disabled={versionRecord.version === "0"}
                          title={versionRecord.version === "0" ? "兼容版本 v0 不提供不可变版本详情" : "查看版本详情"}
                          class="inline-flex items-center gap-2 px-3 py-2 rounded-lg border text-xs font-semibold hover:bg-muted/40 transition-colors disabled:opacity-50"
                        >
                          <Bug size={13} />
                          查看详情
                        </button>
                        <button
                          onclick={() => activateFunctionVersion(currentDrawerSlug, versionRecord.version)}
                          disabled={versionRecord.version === "0" || versionRecord.is_active || versionSwitching === versionRecord.version}
                          title={versionRecord.version === "0" ? "兼容版本 v0 仅供服务内部恢复" : "切换到此版本"}
                          class="inline-flex items-center gap-2 px-3 py-2 rounded-lg border text-xs font-semibold hover:bg-muted/40 transition-colors disabled:opacity-50"
                        >
                          {#if versionSwitching === versionRecord.version}
                            <Loader2 size={13} class="animate-spin" />
                          {:else}
                            <RotateCcw size={13} />
                          {/if}
                          切换到此版本
                        </button>
                      </div>
                    </div>

                    <div class="flex flex-wrap gap-2 text-[11px] text-muted-foreground">
                      <span class="px-2 py-1 rounded-md border bg-background/70">bundle: {versionRecord.has_bundle ? "yes" : "no"}</span>
                      <span class="px-2 py-1 rounded-md border bg-background/70">source: {versionRecord.has_source ? "yes" : "no"}</span>
                      <span class="px-2 py-1 rounded-md border bg-background/70">source dir: {versionRecord.has_source_dir ? "yes" : "no"}</span>
                    </div>
                  </div>
                {/each}
              {/if}
            </div>

            <FunctionVersionInspector
              selectedVersion={selectedVersionSnapshot}
              {versionDetailLoading}
              {versionDetailError}
              onCopy={(content, label) => void copySnippet(content, label)}
            />
          </div>
        {/if}

      <FunctionDrawerObservability
        {projectRef}
        slug={currentDrawerSlug}
        {selectedVersionKey}
        {functionTasks}
        {tasksLoading}
        {tasksError}
        {expandedTaskId}
        {taskDetailLoadingId}
        {taskDetailError}
        {taskDetails}
        onToggleTask={(taskId) => void toggleExpandedTask(taskId)}
        {functionRuntimeLogs}
        {functionLogsLoading}
        {functionLogsError}
        bind:runtimeSeverityFilter
        bind:runtimeLogSearch
        {runtimeLogLimit}
        onLoadMoreLogs={() => selectedFunction && void loadFunctionRuntimeLogs(selectedFunction.slug, runtimeLogLimit + 20, selectedVersionKey)}
        onCopy={(content, label) => void copySnippet(content, label)}
      />
    </div>
  </Drawer>
{/if}
