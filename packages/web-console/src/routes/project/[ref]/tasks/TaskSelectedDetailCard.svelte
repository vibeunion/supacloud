<script lang="ts">
  import { t } from "svelte-i18n";
  import { RotateCcw, XCircle } from "lucide-svelte";
  import { canCancelTask, canRetryTask, type TaskDetail } from "$lib/task-center";

  interface Props {
    projectRef: string | undefined;
    selected: TaskDetail;
    selectedError: boolean;
    mutating: boolean;
    taskStatusLabel: (status: string) => string;
    onRetry: () => void;
    onCancel: () => void;
  }

  let {
    projectRef,
    selected,
    selectedError,
    mutating,
    taskStatusLabel,
    onRetry,
    onCancel,
  }: Props = $props();
</script>

<div class="rounded-xl border bg-card p-4">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <div>
      <span class="font-mono text-xs">{selected.id}</span>
      <span class="ml-2 text-xs text-muted-foreground">{selected.function_slug ?? selected.task_type}</span>
    </div>
    <span title={selected.status} class="text-xs font-medium">{taskStatusLabel(selected.status)}</span>
  </div>
  <div class="mt-2 grid gap-2 rounded-lg border bg-muted/20 p-2.5 text-xs text-muted-foreground sm:grid-cols-3">
    <span>{$t("TaskCenter.attempts")}: {selected.attempt}/{selected.max_attempts}</span>
    <span>{$t("TaskCenter.created_at")}: {selected.created_at}</span>
    <span>{$t("TaskCenter.updated_at")}: {selected.updated_at}</span>
  </div>
  {#if selected.error}
    <p class="mt-2 break-words rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">{selected.error}</p>
  {/if}
  {#if selectedError}
    <div role="alert" class="mt-2 text-xs text-destructive">{$t("TaskCenter.detail_failed")}</div>
  {/if}
  <div class="mt-3 flex flex-wrap items-center gap-2">
    <button
      onclick={onRetry}
      disabled={mutating || !canRetryTask(selected)}
      class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
    >
      <RotateCcw size={14} />{$t("TaskCenter.retry")}
    </button>
    <button
      onclick={onCancel}
      disabled={mutating || !canCancelTask(selected)}
      class="inline-flex items-center gap-1.5 rounded-lg border border-destructive px-3 py-1.5 text-xs font-semibold text-destructive disabled:opacity-50"
    >
      <XCircle size={14} />{$t("TaskCenter.cancel_task")}
    </button>
    <a
      href={`/project/${projectRef}/logs?search=${encodeURIComponent(selected.id)}`}
      class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium text-primary hover:bg-muted/50"
    >
      {$t("TraceWaterfall.inspect_task_trace")}
    </a>
  </div>
  <section class="mt-5 space-y-2" aria-label={$t("TaskCenter.execution_timeline")}>
    <h3 class="text-sm font-semibold">{$t("TaskCenter.execution_timeline")}</h3>
    {#if selected.attempts.length === 0}
      <p class="text-xs text-muted-foreground">{$t("TaskCenter.no_attempts")}</p>
    {:else}
      <ol class="space-y-2 border-l pl-4">
        {#each selected.attempts as attempt (attempt.id)}
          <li class="relative">
            <span class="absolute -left-[1.3rem] top-1.5 h-2 w-2 rounded-full bg-primary"></span>
            <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span class="font-medium">{$t("TaskCenter.attempt_number", { values: { count: attempt.attempt_no } })}</span>
              <span class="text-muted-foreground">{taskStatusLabel(attempt.status)}</span>
            </div>
            <div class="mt-1 grid gap-1 text-xs text-muted-foreground sm:grid-cols-3">
              <span>{$t("TaskCenter.started_at")}: {attempt.started_at}</span>
              <span>{$t("TaskCenter.completed_at")}: {attempt.completed_at ?? "—"}</span>
              <span>{$t("TaskCenter.duration")}: {attempt.duration_ms === null ? "—" : `${attempt.duration_ms} ms`}</span>
            </div>
            {#if attempt.error}<p class="mt-1 break-words text-xs text-destructive">{attempt.error}</p>{/if}
          </li>
        {/each}
      </ol>
    {/if}
  </section>
</div>
