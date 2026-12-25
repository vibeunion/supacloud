<script lang="ts">
  import { ArrowRight, BarChart3, BookOpen, Copy, GitBranch, Loader2, RadioTower } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import Badge from "@svadmin/ui/components/ui/badge/badge.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import {
    buildCurlExample,
    buildFunctionTaskConsolePath,
    buildInvokeAsyncExample,
    buildJsInvokeExample,
    buildTsInvokeExample,
    getStatusBadgeClass,
    type FunctionTaskRecord,
  } from "$lib/function-snippets";
  import { getTaskLatestLogPreview, hasTaskLogPreview } from "$lib/function-task-details";
  import {
    filterFunctionRuntimeLogs,
    getFunctionRuntimeErrorLogs,
    getFunctionRuntimeLogClass,
    getFunctionRuntimeSeveritySummary,
    getRecentFunctionRuntimeLogs,
    hasFunctionRuntimeWarnings,
    type FunctionRuntimeLogRecord,
    type FunctionRuntimeSeverityFilter,
  } from "$lib/function-runtime-logs";
  import { summarizeFunctionTasks } from "$lib/function-task-summary";

  type TaskDetailEntry = {
    id: string;
    status: string;
    error?: string | null;
    latest_logs?: Array<{ timestamp: string; stream: "stdout" | "stderr"; level: string; message: string }>;
    attempts?: Array<{
      attempt_no: number;
      status: string;
      started_at: string;
      completed_at?: string | null;
      duration_ms?: number | null;
      error?: string | null;
      response_status?: number | null;
      logs?: Array<{ timestamp: string; stream: "stdout" | "stderr"; level: string; message: string }> | null;
    }>;
  };

  let {
    projectRef,
    slug,
    selectedVersionKey,
    functionTasks,
    tasksLoading,
    tasksError,
    expandedTaskId,
    taskDetailLoadingId,
    taskDetailError,
    taskDetails,
    onToggleTask,
    functionRuntimeLogs,
    functionLogsLoading,
    functionLogsError,
    runtimeSeverityFilter = $bindable<FunctionRuntimeSeverityFilter>("all"),
    runtimeLogSearch = $bindable(""),
    runtimeLogLimit,
    onLoadMoreLogs,
    onCopy,
  }: {
    projectRef: string | undefined;
    slug: string;
    selectedVersionKey: string | null;
    functionTasks: FunctionTaskRecord[];
    tasksLoading: boolean;
    tasksError: string | null;
    expandedTaskId: string | null;
    taskDetailLoadingId: string | null;
    taskDetailError: string | null;
    taskDetails: Record<string, TaskDetailEntry>;
    onToggleTask: (taskId: string) => void;
    functionRuntimeLogs: FunctionRuntimeLogRecord[];
    functionLogsLoading: boolean;
    functionLogsError: string | null;
    runtimeSeverityFilter?: FunctionRuntimeSeverityFilter;
    runtimeLogSearch?: string;
    runtimeLogLimit: number;
    onLoadMoreLogs: () => void;
    onCopy: (content: string, label: string) => void;
  } = $props();

  const SEVERITY_OPTIONS = [
    { value: "all", label: "全部级别" },
    { value: "error", label: "仅 error" },
    { value: "warning", label: "仅 warning" },
    { value: "info", label: "仅 info" },
  ] as const;

  const functionTaskSummary = $derived(summarizeFunctionTasks(functionTasks));
  const filteredRuntimeLogs = $derived(
    filterFunctionRuntimeLogs(functionRuntimeLogs, {
      severity: runtimeSeverityFilter,
      search: runtimeLogSearch,
    }),
  );
  const functionRuntimeErrorLogs = $derived(getFunctionRuntimeErrorLogs(filteredRuntimeLogs));
  const functionRuntimeRecentLogs = $derived(getRecentFunctionRuntimeLogs(filteredRuntimeLogs, runtimeLogLimit));
  const functionHasRuntimeWarnings = $derived(hasFunctionRuntimeWarnings(functionRuntimeLogs));
  const runtimeSeveritySummary = $derived(getFunctionRuntimeSeveritySummary(functionRuntimeLogs));
</script>

<div class="grid gap-4 xl:grid-cols-2">
  <DataPanel title="针对当前函数生成好的 invokeAsync() 示例" description={`直接预填 slug "${slug}"`}>
    {#snippet actions()}
      <Button variant="outline" size="sm" type="button" onclick={() => onCopy(buildInvokeAsyncExample(slug), `${slug} invokeAsync 示例`)}>
        <Copy size={13} />
        复制
      </Button>
    {/snippet}
    <pre class="overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-[11px] leading-5"><code>{buildInvokeAsyncExample(slug)}</code></pre>
  </DataPanel>

  <DataPanel title="复制 cURL / JS / TS 三种调用方式">
    <div class="space-y-3">
      {#each [
        { label: "cURL", code: buildCurlExample(slug) },
        { label: "JavaScript", code: buildJsInvokeExample(slug) },
        { label: "TypeScript", code: buildTsInvokeExample(slug) },
      ] as item (item.label)}
        <div class="space-y-1.5 rounded-md border p-2.5">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-semibold text-muted-foreground">{item.label}</span>
            <Button variant="outline" size="sm" type="button" onclick={() => onCopy(item.code, `${slug} ${item.label}`)}>
              <Copy size={12} />
              复制
            </Button>
          </div>
          <pre class="overflow-auto rounded border bg-muted/40 p-2.5 font-mono text-[10px] leading-5"><code>{item.code}</code></pre>
        </div>
      {/each}
    </div>
  </DataPanel>
</div>

<DataPanel
  title="版本关联任务和失败记录"
  description={selectedVersionKey ? `只看当前函数 ${slug} 的 v${selectedVersionKey} 任务记录` : `只看当前函数 ${slug} 的最新后台任务`}
>
  {#snippet actions()}
    <Button variant="outline" size="sm" href={buildFunctionTaskConsolePath(String(projectRef), slug)}>
      打开完整任务面板
      <ArrowRight size={13} />
    </Button>
  {/snippet}

  <div class="space-y-4">
    <div class="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-5">
      <div class="rounded-md border bg-muted/20 p-3"><div class="text-[11px] font-semibold uppercase text-muted-foreground">Running</div><div class="mt-1 text-lg font-semibold">{functionTaskSummary.running}</div></div>
      <div class="rounded-md border bg-muted/20 p-3"><div class="text-[11px] font-semibold uppercase text-muted-foreground">Retry</div><div class="mt-1 text-lg font-semibold">{functionTaskSummary.retryScheduled}</div></div>
      <div class="rounded-md border bg-muted/20 p-3"><div class="text-[11px] font-semibold uppercase text-muted-foreground">DLQ</div><div class="mt-1 text-lg font-semibold text-destructive">{functionTaskSummary.deadLettered}</div></div>
      <div class="rounded-md border bg-muted/20 p-3"><div class="text-[11px] font-semibold uppercase text-muted-foreground">Failed</div><div class="mt-1 text-lg font-semibold text-destructive">{functionTaskSummary.failed}</div></div>
      <div class="rounded-md border bg-muted/20 p-3"><div class="text-[11px] font-semibold uppercase text-muted-foreground">Cancelled</div><div class="mt-1 text-lg font-semibold">{functionTaskSummary.cancelled}</div></div>
    </div>

    {#if tasksLoading}
      <div class="flex items-center justify-center gap-2 rounded-md border bg-muted/20 py-8 text-xs text-muted-foreground">
        <Loader2 size={18} class="animate-spin" />
        <span>{selectedVersionKey ? `正在加载 v${selectedVersionKey} 相关任务...` : "正在加载函数相关任务..."}</span>
      </div>
    {:else if tasksError}
      <FeedbackNotice tone="danger" message={tasksError} />
    {:else if functionTasks.length === 0}
      <div class="rounded-md border bg-muted/20 py-8 text-center text-xs text-muted-foreground">
        {selectedVersionKey ? `当前函数的 v${selectedVersionKey} 还没有后台任务记录。` : "当前函数还没有后台任务记录。"}
      </div>
    {:else}
      {#if functionTaskSummary.recentFailures.length > 0}
        <div class="space-y-2 rounded-md border border-destructive/25 bg-destructive/5 p-3">
          <div class="text-xs font-semibold text-destructive">最近失败摘要</div>
          {#each functionTaskSummary.recentFailures.slice(0, 3) as failure (failure.id)}
            <div class="rounded border bg-background/80 px-3 py-2 text-xs">
              <div class="flex items-center justify-between gap-2">
                <span class="break-all font-mono text-[11px] text-muted-foreground">{failure.id}</span>
                <span class={`inline-flex rounded border px-2 py-0.5 text-[10px] font-bold uppercase ${getStatusBadgeClass(failure.status)}`}>{failure.status}</span>
              </div>
              {#if failure.error}
                <div class="mt-1.5 text-destructive">{failure.error}</div>
              {/if}
            </div>
          {/each}
        </div>
      {/if}

      <div class="space-y-3">
        {#each functionTasks as task (task.id)}
          <div class="space-y-2.5 rounded-lg border bg-muted/20 p-3.5 text-xs">
            <div class="flex items-start justify-between gap-3">
              <div class="space-y-1">
                <div class="break-all font-mono text-muted-foreground">{task.id}</div>
                <div class="flex flex-wrap items-center gap-2">
                  <span class={`inline-flex rounded border px-2 py-0.5 text-[10px] font-bold uppercase ${getStatusBadgeClass(task.status)}`}>{task.status}</span>
                  {#if task.function_version}
                    <Badge variant="outline"><GitBranch size={11} class="mr-1" />v{task.function_version}</Badge>
                  {/if}
                  <span class="text-muted-foreground">attempt {task.attempt || 0} / {task.max_attempts || "-"}</span>
                </div>
              </div>
              <div class="text-right text-[11px] text-muted-foreground">
                <div>{new Date(task.updated_at).toLocaleString()}</div>
                <div>created {new Date(task.created_at).toLocaleDateString()}</div>
              </div>
            </div>

            {#if task.error}
              <FeedbackNotice tone="danger" message={task.error} />
            {/if}

            <div class="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" type="button" onclick={() => onToggleTask(task.id)}>
                {expandedTaskId === task.id ? "收起日志" : "展开日志"}
              </Button>
              <Button variant="outline" size="sm" href={buildFunctionTaskConsolePath(String(projectRef), slug, task.id)}>
                在任务页查看详情
                <ArrowRight size={12} />
              </Button>
            </div>

            {#if expandedTaskId === task.id}
              <div class="space-y-2.5 rounded-md border bg-background p-3">
                <div class="text-[11px] font-semibold uppercase text-muted-foreground">Recent Logs</div>
                {#if taskDetailLoadingId === task.id}
                  <div class="flex items-center justify-center gap-2 py-4 text-muted-foreground">
                    <Loader2 size={16} class="animate-spin" />
                    <span>正在加载 task detail...</span>
                  </div>
                {:else if taskDetailError}
                  <FeedbackNotice tone="danger" message={taskDetailError} />
                {:else if taskDetails[task.id]?.attempts && taskDetails[task.id]!.attempts!.length > 0}
                  {#each taskDetails[task.id]!.attempts!.slice(0, 2) as attempt (attempt.attempt_no)}
                    <div class="space-y-2 rounded border bg-muted/20 p-2.5">
                      <div class="flex items-center justify-between">
                        <span class="font-semibold">Attempt #{attempt.attempt_no} · {attempt.status}</span>
                        <span class="font-mono text-muted-foreground">{attempt.duration_ms != null ? `${attempt.duration_ms} ms` : "-"}</span>
                      </div>
                      {#if attempt.error}
                        <FeedbackNotice tone="danger" message={attempt.error} />
                      {/if}
                      {#if attempt.logs && attempt.logs.length > 0}
                        {#each attempt.logs.slice(0, 4) as log, lidx (`${attempt.attempt_no}-${lidx}`)}
                          <div class="rounded border bg-background px-2.5 py-1.5">
                            <div class="flex justify-between font-mono text-[10px] text-muted-foreground">
                              <span>{log.stream}</span>
                              <span>{new Date(log.timestamp).toLocaleTimeString()}</span>
                            </div>
                            <div class="mt-0.5 break-words">{log.message}</div>
                          </div>
                        {/each}
                      {:else}
                        <div class="text-muted-foreground">这个 attempt 暂时没有采集到日志。</div>
                      {/if}
                    </div>
                  {/each}
                {:else if hasTaskLogPreview(task)}
                  {#each getTaskLatestLogPreview(task, 5) as log, pidx (`preview-${pidx}`)}
                    <div class="rounded border bg-background px-2.5 py-1.5">
                      <div class="flex justify-between font-mono text-[10px] text-muted-foreground">
                        <span>{log.stream}</span>
                        <span>{new Date(log.timestamp).toLocaleTimeString()}</span>
                      </div>
                      <div class="mt-0.5 break-words">{log.message}</div>
                    </div>
                  {/each}
                {:else}
                  <div class="text-muted-foreground">当前任务还没有最近日志摘要。</div>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>
</DataPanel>

<DataPanel title="调试 / 日志 / 指标" description="聚合当前函数运行日志与版本关联诊断">
  {#snippet actions()}
    <span class="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <RadioTower size={13} />
      最近 {runtimeLogLimit} 条
    </span>
  {/snippet}

  <div class="space-y-4 text-xs">
    <div class="grid gap-3 sm:grid-cols-3">
      <div class="rounded-md border bg-muted/20 p-3"><div class="text-[11px] font-semibold uppercase text-muted-foreground">Logs</div><div class="mt-1 text-lg font-semibold">{functionRuntimeLogs.length}</div></div>
      <div class="rounded-md border bg-muted/20 p-3"><div class="text-[11px] font-semibold uppercase text-muted-foreground">Errors</div><div class="mt-1 text-lg font-semibold text-destructive">{runtimeSeveritySummary.errors}</div></div>
      <div class="rounded-md border bg-muted/20 p-3"><div class="text-[11px] font-semibold uppercase text-muted-foreground">Warnings</div><div class="mt-1 text-lg font-semibold">{runtimeSeveritySummary.warnings || (functionHasRuntimeWarnings ? "Yes" : "0")}</div></div>
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <NativeCustomizableSelect
        options={SEVERITY_OPTIONS}
        bind:value={runtimeSeverityFilter}
        ariaLabel="日志级别过滤"
        class="w-36"
      />
      <Input bind:value={runtimeLogSearch} placeholder="搜索函数原始日志" class="min-w-[180px] flex-1" />
      <Button variant="outline" size="sm" type="button" onclick={() => onCopy(JSON.stringify(functionRuntimeLogs, null, 2), `${slug} 原始函数日志`)}>
        <Copy size={13} />
        复制日志
      </Button>
      <Button variant="outline" size="sm" type="button" onclick={onLoadMoreLogs}>
        加载更多
      </Button>
    </div>

    {#if functionLogsLoading}
      <div class="flex items-center justify-center gap-2 rounded-md border bg-muted/20 py-8 text-muted-foreground">
        <Loader2 size={18} class="animate-spin" />
        <span>正在加载函数原始日志...</span>
      </div>
    {:else if functionLogsError}
      <FeedbackNotice tone="danger" message={functionLogsError} />
    {:else if filteredRuntimeLogs.length === 0}
      <div class="rounded-md border bg-muted/20 py-8 text-center text-muted-foreground">
        {selectedVersionKey ? `v${selectedVersionKey} 当前过滤条件下没有函数运行日志。` : "当前过滤条件下没有函数运行日志。"}
      </div>
    {:else}
      {#if functionRuntimeErrorLogs.length > 0}
        <div class="space-y-2 rounded-md border border-destructive/25 bg-destructive/5 p-3">
          <div class="font-semibold text-destructive">最近原始错误</div>
          {#each functionRuntimeErrorLogs as log, eidx (`err-${eidx}`)}
            <div class="rounded border bg-background/80 px-3 py-2">
              <div class="flex items-center justify-between gap-2 font-mono text-[11px] text-muted-foreground">
                <span class="flex items-center gap-2">
                  <span>{log.severity}</span>
                  {#if typeof log.metadata?.function_version === "string" && log.metadata.function_version}
                    <Badge variant="outline"><GitBranch size={10} class="mr-1" />v{log.metadata.function_version}</Badge>
                  {/if}
                </span>
                <span>{new Date(log.timestamp).toLocaleString()}</span>
              </div>
              <div class="mt-1 break-words text-destructive">{log.message}</div>
            </div>
          {/each}
        </div>
      {/if}

      <div class="space-y-2">
        {#each functionRuntimeRecentLogs as log, ridx (`recent-${ridx}`)}
          <div class={`rounded-md border px-3 py-2 leading-5 ${getFunctionRuntimeLogClass(log)}`}>
            <div class="flex items-center justify-between gap-3 font-mono text-[11px] text-muted-foreground">
              <span class="flex flex-wrap items-center gap-2">
                <span>{log.severity} · {log.event_type}</span>
                {#if typeof log.metadata?.function_version === "string" && log.metadata.function_version}
                  <Badge variant="outline"><GitBranch size={10} class="mr-1" />v{log.metadata.function_version}</Badge>
                {/if}
              </span>
              <span>{new Date(log.timestamp).toLocaleString()}</span>
            </div>
            <div class="mt-1 break-words">{log.message}</div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</DataPanel>
