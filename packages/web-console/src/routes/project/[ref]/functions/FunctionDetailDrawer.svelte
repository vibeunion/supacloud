<script lang="ts">
  import dayjs from "dayjs";
  import { t } from "svelte-i18n";
  import { Bug, GitBranch, Loader2, RotateCcw } from "lucide-svelte";
  import Drawer from "@svadmin/ui/components/Drawer.svelte";
  import type { FunctionTaskRecord } from "$lib/function-snippets";
  import type {
    FunctionRuntimeLogRecord,
    FunctionRuntimeSeverityFilter,
  } from "$lib/function-runtime-logs";
  import FunctionDrawerObservability from "./FunctionDrawerObservability.svelte";
  import FunctionVersionInspector from "./FunctionVersionInspector.svelte";
  import type {
    EdgeFunction,
    EdgeFunctionVersion,
    EdgeFunctionVersionDetail,
    FunctionTaskDetailSnapshot,
  } from "./function-types";

  interface Props {
    open: boolean;
    projectRef: string | undefined;
    selectedFunction: EdgeFunction;
    functionVersions: EdgeFunctionVersion[];
    versionsLoading: boolean;
    versionsError: string | null;
    selectedVersion: EdgeFunctionVersionDetail | null;
    selectedVersionKey: string | null;
    versionDetailLoading: string | null;
    versionDetailError: string | null;
    versionSwitching: string | null;
    functionTasks: FunctionTaskRecord[];
    tasksLoading: boolean;
    tasksError: string | null;
    expandedTaskId: string | null;
    taskDetailLoadingId: string | null;
    taskDetailError: string | null;
    taskDetails: Record<string, FunctionTaskDetailSnapshot>;
    functionRuntimeLogs: FunctionRuntimeLogRecord[];
    functionLogsLoading: boolean;
    functionLogsError: string | null;
    runtimeSeverityFilter: FunctionRuntimeSeverityFilter;
    runtimeLogSearch: string;
    runtimeLogLimit: number;
    functionStatusLabel: (status: string) => string;
    onClose: () => void;
    onLoadVersionDetail: (slug: string, version: string) => void;
    onActivateVersion: (slug: string, version: string) => void;
    onToggleTask: (taskId: string) => void;
    onLoadMoreLogs: () => void;
    onCopy: (content: string, label: string) => void;
  }

  let {
    open = $bindable(),
    projectRef,
    selectedFunction,
    functionVersions,
    versionsLoading,
    versionsError,
    selectedVersion,
    selectedVersionKey,
    versionDetailLoading,
    versionDetailError,
    versionSwitching,
    functionTasks,
    tasksLoading,
    tasksError,
    expandedTaskId,
    taskDetailLoadingId,
    taskDetailError,
    taskDetails,
    functionRuntimeLogs,
    functionLogsLoading,
    functionLogsError,
    runtimeSeverityFilter = $bindable(),
    runtimeLogSearch = $bindable(),
    runtimeLogLimit,
    functionStatusLabel,
    onClose,
    onLoadVersionDetail,
    onActivateVersion,
    onToggleTask,
    onLoadMoreLogs,
    onCopy,
  }: Props = $props();

  const currentDrawerSlug = $derived(selectedFunction.slug);
</script>

<Drawer bind:open placement="right" width="48rem" footer={false} onCancel={onClose}>
  {#snippet title()}
    <div>
      <div class="font-mono text-base font-semibold">{selectedFunction.slug}</div>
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
        <div class="mt-1 break-all font-mono text-xs">/functions/v1/{selectedFunction.slug}</div>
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
        <div class="flex items-center gap-2 text-sm font-semibold">
          <GitBranch size={15} class="text-primary" />
          函数版本管理
        </div>
        <p class="mt-1 text-xs text-muted-foreground">查看历史版本、检查源码/编译产物，并将当前激活版本切换到任意历史版本。</p>
      </div>
      <div class="text-[11px] text-muted-foreground">
        {$t("Functions.active_version", { values: { version: selectedFunction.version } })}
      </div>
    </div>

    {#if versionsLoading}
      <div class="flex flex-col items-center justify-center gap-3 rounded-xl border border-border/50 bg-muted/20 py-10 text-muted-foreground">
        <Loader2 size={24} class="animate-spin" />
        <p class="font-mono text-xs uppercase tracking-[0.16em]">正在加载函数版本...</p>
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
            {#each functionVersions as versionRecord (versionRecord.version)}
              <div class={`space-y-3 rounded-xl border p-4 transition-colors ${
                versionRecord.is_active
                  ? "border-primary/30 bg-primary/5"
                  : "border-border/50 bg-muted/20"
              }`}>
                <div class="flex items-start justify-between gap-3">
                  <div class="space-y-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="font-mono text-sm font-semibold">v{versionRecord.version}</span>
                      {#if versionRecord.is_active}
                        <span class="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-bold text-primary">{$t("Functions.status_active")}</span>
                      {/if}
                    </div>
                    <div class="text-[11px] text-muted-foreground">
                      {dayjs(versionRecord.updated_at).format("YYYY-MM-DD HH:mm:ss")}
                    </div>
                  </div>
                  <div class="flex items-center gap-2">
                    <button
                      type="button"
                      onclick={() => onLoadVersionDetail(currentDrawerSlug, versionRecord.version)}
                      disabled={versionRecord.version === "0"}
                      title={versionRecord.version === "0" ? "兼容版本 v0 不提供不可变版本详情" : "查看版本详情"}
                      class="inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors hover:bg-muted/40 disabled:opacity-50"
                    >
                      <Bug size={13} />
                      查看详情
                    </button>
                    <button
                      type="button"
                      onclick={() => onActivateVersion(currentDrawerSlug, versionRecord.version)}
                      disabled={versionRecord.version === "0" || versionRecord.is_active || versionSwitching === versionRecord.version}
                      title={versionRecord.version === "0" ? "兼容版本 v0 仅供服务内部恢复" : "切换到此版本"}
                      class="inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors hover:bg-muted/40 disabled:opacity-50"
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
                  <span class="rounded-md border bg-background/70 px-2 py-1">bundle: {versionRecord.has_bundle ? "yes" : "no"}</span>
                  <span class="rounded-md border bg-background/70 px-2 py-1">source: {versionRecord.has_source ? "yes" : "no"}</span>
                  <span class="rounded-md border bg-background/70 px-2 py-1">source dir: {versionRecord.has_source_dir ? "yes" : "no"}</span>
                </div>
              </div>
            {/each}
          {/if}
        </div>

        <FunctionVersionInspector
          {selectedVersion}
          {versionDetailLoading}
          {versionDetailError}
          {onCopy}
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
      {onToggleTask}
      {functionRuntimeLogs}
      {functionLogsLoading}
      {functionLogsError}
      bind:runtimeSeverityFilter
      bind:runtimeLogSearch
      {runtimeLogLimit}
      {onLoadMoreLogs}
      {onCopy}
    />
  </div>
</Drawer>
