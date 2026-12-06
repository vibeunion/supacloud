<script lang="ts">
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { Loader2, RefreshCw, RotateCcw, XCircle, Settings2, ArrowLeft } from "lucide-svelte";
  import {
    backgroundSettingLimits,
    canCancelTask,
    canRetryTask,
    equalBackgroundSettings,
    parseBackgroundReceipt,
    parseBackgroundSettings,
    parseTaskDetail,
    parseTaskList,
    parseTaskMutation,
    parseTaskNotification,
    requestTaskCenter,
    validTaskProjectRef,
    type BackgroundDraft,
    type BackgroundSettings,
    type TaskDetail,
    type TaskRecord,
  } from "$lib/task-center";
  import { computeTaskTelemetry, formatTelemetryDuration } from "$lib/task-telemetry";

  const settingKeys = Object.keys(backgroundSettingLimits) as (keyof BackgroundSettings)[];

  const statusKeys: Record<string, string> = {
    pending: "pending", leased: "leased", running: "running", retry_scheduled: "retry_scheduled",
    succeeded: "succeeded", failed: "failed", dead_lettered: "dead_lettered", cancelled: "cancelled",
  };

  const projectRef = $derived(page.params.ref);

  let tasks = $state<TaskRecord[]>([]);
  let listError = $state(false);
  let loading = $state(false);
  let activeTab = $state<"tasks" | "dlq" | "queues" | "settings">("tasks");

  interface PgmqQueueRow {
    queue_name: string;
    is_partitioned: boolean;
    is_unlogged: boolean;
  }
  interface PgmqQueueMsgRow {
    msg_id: string;
    read_ct: number;
    enqueued_at: string;
    vt: string;
    message: Record<string, unknown>;
    status: string;
  }

  let pgmqQueues = $state<PgmqQueueRow[]>([]);
  let selectedQueue = $state("");
  let queueArchived = $state(true);
  let queueMessages = $state<PgmqQueueMsgRow[]>([]);
  let queueLoading = $state(false);
  let queueError = $state<string | null>(null);
  let selectedQueueMsgId = $state<string | null>(null);
  let editedPayloadText = $state("{\n  \n}");
  let deleteAfterReplay = $state(false);
  let queueReplaying = $state(false);

  let settings = $state<BackgroundSettings | null>(null);
  let settingsError = $state(false);
  let draft = $state<BackgroundDraft>(emptyDraft());
  let savingSettings = $state(false);

  let searchQuery = $state("");
  let statusFilter = $state<"all" | "active" | "failed" | "succeeded">("all");
  let bulkRetrying = $state(false);
  let selected = $state<TaskDetail | null>(null);
  let selectedId = $state<string | null>(null);
  let selectedError = $state(false);
  let selectedLoading = $state(false);
  let mutating = $state(false);
  let detailStale = false;

  let projectScope = 0;
  let listController: AbortController | null = null;
  let settingsController: AbortController | null = null;
  let detailController: AbortController | null = null;
  let socket: WebSocket | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;

  function emptyDraft(): BackgroundDraft {
    return {
      concurrency: undefined, max_attempts: undefined, max_payload_bytes: undefined,
      timeout_sec_default: undefined, timeout_sec_max: undefined,
    };
  }
  function draftFrom(settingsValue: BackgroundSettings): BackgroundDraft {
    return {
      concurrency: settingsValue.concurrency, max_attempts: settingsValue.max_attempts,
      max_payload_bytes: settingsValue.max_payload_bytes,
      timeout_sec_default: settingsValue.timeout_sec_default, timeout_sec_max: settingsValue.timeout_sec_max,
    };
  }
  function draftValid(): boolean {
    for (const key of settingKeys) {
      const value = draft[key];
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return false;
      const limit = backgroundSettingLimits[key];
      if (value < limit.min || value > limit.max) return false;
    }
    return (draft.timeout_sec_default ?? 0) <= (draft.timeout_sec_max ?? 0);
  }
  const canSave = $derived(
    !savingSettings && settings !== null && draftValid() && !equalBackgroundSettings(draft, settings),
  );

  const taskSummary = $derived({
    total: tasks.length,
    active: tasks.filter((item) => ["pending", "leased", "running", "retry_scheduled"].includes(item.status)).length,
    failed: tasks.filter((item) => item.status === "failed" || item.status === "dead_lettered").length,
    succeeded: tasks.filter((item) => item.status === "succeeded").length,
  });
  const telemetry = $derived(computeTaskTelemetry(tasks));
  const telemetryPeak = $derived(Math.max(1, ...telemetry.buckets.map((b) => b.total)));

  const filteredTasks = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return tasks.filter((item) => {
      if (statusFilter === "active" && !["pending", "leased", "running", "retry_scheduled"].includes(item.status)) {
        return false;
      }
      if (statusFilter === "failed" && item.status !== "failed" && item.status !== "dead_lettered") {
        return false;
      }
      if (statusFilter === "succeeded" && item.status !== "succeeded") {
        return false;
      }
      if (!q) return true;
      return item.id.toLowerCase().includes(q)
        || item.task_type.toLowerCase().includes(q)
        || (item.function_slug ?? "").toLowerCase().includes(q);
    });
  });

  const retryableTasks = $derived(filteredTasks.filter((item) => canRetryTask(item)));

  function taskStatusLabel(status: string): string {
    const key = statusKeys[status];
    return key ? $t(`TaskCenter.status_${key}`) : status;
  }

  function current(scope: number): boolean {
    return scope === projectScope;
  }

  function listUrl(ref: string, dlq: boolean): string {
    return `/v1/projects/${ref}/tasks?summary=true${dlq ? "&dlq=true" : ""}`;
  }
  function detailUrl(ref: string, id: string): string {
    return `/v1/projects/${ref}/tasks/${id}`;
  }

  function loadList(ref: string, scope: number, dlq = false) {
    listController?.abort();
    const controller = new AbortController();
    listController = controller;
    loading = true;
    void requestTaskCenter(listUrl(ref, dlq), apiClient, (value) => parseTaskList(value, ref, dlq), { signal: controller.signal })
      .then((rows) => {
        if (!current(scope) || controller.signal.aborted) return;
        tasks = rows;
        listError = false;
        if (selectedId) {
          detailStale = true;
          if (!selectedLoading) loadDetail(ref, selectedId, scope);
        }
      })
      .catch(() => {
        if (!current(scope) || controller.signal.aborted) return;
        tasks = [];
        listError = true;
      })
      .finally(() => {
        if (current(scope) && !controller.signal.aborted) loading = false;
      });
  }

  function loadSettings(ref: string, scope: number) {
    settingsController?.abort();
    const controller = new AbortController();
    settingsController = controller;
    void requestTaskCenter(`/v1/projects/${ref}/tasks/settings/background`, apiClient, parseBackgroundSettings, { signal: controller.signal })
      .then((value) => {
        if (!current(scope) || controller.signal.aborted) return;
        settings = value;
        settingsError = false;
        draft = draftFrom(value);
      })
      .catch(() => {
        if (!current(scope) || controller.signal.aborted) return;
        settings = null;
        settingsError = true;
        draft = emptyDraft();
      });
  }

  function loadDetail(ref: string, id: string, scope: number) {
    detailController?.abort();
    const controller = new AbortController();
    detailController = controller;
    selectedLoading = true;
    detailStale = false;
    void requestTaskCenter(detailUrl(ref, id), apiClient, (value) => parseTaskDetail(value, ref, id), { signal: controller.signal })
      .then((value) => {
        if (!current(scope) || controller.signal.aborted) return;
        selected = value;
        selectedError = false;
      })
      .catch(() => {
        if (!current(scope) || controller.signal.aborted) return;
        selectedError = true;
      })
      .finally(() => {
        if (!current(scope) || controller.signal.aborted) return;
        selectedLoading = false;
        if (detailStale && selectedId === id) loadDetail(ref, id, scope);
      });
  }

  function selectTask(id: string) {
    const ref = projectRef;
    if (!ref) return;
    selectedId = id;
    loadDetail(ref, id, projectScope);
  }

  function scheduleRefresh(ref: string, scope: number) {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (current(scope)) loadList(ref, scope, activeTab === "dlq");
    }, 250);
  }

  function connectSocket(ref: string, scope: number) {
    socket?.close();
    socket = null;
    if (!validTaskProjectRef(ref)) return;
    let url = `/v1/projects/${ref}/tasks/stream`;
    try {
      const absolute = new URL(url, page.url.href);
      absolute.protocol = absolute.protocol === "https:" ? "wss:" : "ws:";
      url = absolute.toString();
    } catch { /* Fall back to the relative path. */ }
    const next = new WebSocket(url);
    socket = next;
    next.onopen = () => { if (current(scope)) scheduleRefresh(ref, scope); };
    next.onmessage = (event: MessageEvent<unknown>) => {
      if (!current(scope)) return;
      if (parseTaskNotification(event.data, ref)) scheduleRefresh(ref, scope);
    };
  }

  function refresh() {
    const ref = projectRef;
    if (!ref) return;
    if (activeTab === "queues") {
      void loadPgmqQueues(ref);
      return;
    }
    loadList(ref, projectScope, activeTab === "dlq");
  }

  async function loadPgmqMessages(ref: string, queueName: string, archived: boolean) {
    if (!queueName) {
      queueMessages = [];
      return;
    }
    queueLoading = true;
    queueError = null;
    try {
      const res = await apiClient(`/v1/projects/${ref}/tasks/queues/${encodeURIComponent(queueName)}/messages?archived=${archived ? "true" : "false"}&limit=50`);
      const data = await res.json().catch(() => ([])) as PgmqQueueMsgRow[] | { message?: string; error?: string };
      if (!res.ok || !Array.isArray(data)) {
        const msg = !Array.isArray(data) ? (data.message || data.error || $t("TaskCenter.load_failed")) : $t("TaskCenter.load_failed");
        throw new Error(msg);
      }
      queueMessages = data;
      if (data.length > 0) {
        const first = data.find((m) => m.msg_id === selectedQueueMsgId) ?? data[0]!;
        selectedQueueMsgId = first.msg_id;
        editedPayloadText = JSON.stringify(first.message ?? {}, null, 2);
      } else {
        selectedQueueMsgId = null;
      }
    } catch (err) {
      queueMessages = [];
      queueError = err instanceof Error ? err.message : $t("TaskCenter.load_failed");
    } finally {
      queueLoading = false;
    }
  }

  async function loadPgmqQueues(ref: string) {
    queueLoading = true;
    queueError = null;
    try {
      const res = await apiClient(`/v1/projects/${ref}/tasks/queues`);
      const data = await res.json().catch(() => ([])) as PgmqQueueRow[] | { message?: string; error?: string };
      if (!res.ok || !Array.isArray(data)) {
        throw new Error(!Array.isArray(data) ? (data.message || data.error || $t("TaskCenter.load_failed")) : $t("TaskCenter.load_failed"));
      }
      pgmqQueues = data;
      const targetQueue = selectedQueue && data.some((q) => q.queue_name === selectedQueue)
        ? selectedQueue
        : (data[0]?.queue_name ?? "");
      selectedQueue = targetQueue;
      if (targetQueue) {
        await loadPgmqMessages(ref, targetQueue, queueArchived);
      } else {
        queueMessages = [];
      }
    } catch (err) {
      pgmqQueues = [];
      queueMessages = [];
      queueError = err instanceof Error ? err.message : $t("TaskCenter.load_failed");
    } finally {
      queueLoading = false;
    }
  }

  function pickQueueMessage(row: PgmqQueueMsgRow) {
    selectedQueueMsgId = row.msg_id;
    editedPayloadText = JSON.stringify(row.message ?? {}, null, 2);
  }

  async function replaySelectedQueueMessage() {
    const ref = projectRef;
    if (!ref || !selectedQueue || !selectedQueueMsgId || queueReplaying) return;
    let parsedPayload: Record<string, unknown>;
    try {
      const raw = JSON.parse(editedPayloadText) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        toast.error($t("TaskCenter.pgmq_invalid_json"));
        return;
      }
      parsedPayload = raw as Record<string, unknown>;
    } catch {
      toast.error($t("TaskCenter.pgmq_invalid_json"));
      return;
    }

    queueReplaying = true;
    try {
      const res = await apiClient(`/v1/projects/${ref}/tasks/queues/${encodeURIComponent(selectedQueue)}/dlq/replay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [
            {
              msg_id: selectedQueueMsgId,
              payload: parsedPayload,
              delete_from_archive: deleteAfterReplay,
            },
          ],
        }),
      });
      const receipt = await res.json().catch(() => ({})) as { replayed?: unknown[]; message?: string; error?: string };
      if (!res.ok) {
        throw new Error(receipt.message || receipt.error || $t("TaskCenter.pgmq_replay_failed"));
      }
      toast.success($t("TaskCenter.pgmq_replay_done", { values: { count: receipt.replayed?.length ?? 1 } }));
      await loadPgmqMessages(ref, selectedQueue, queueArchived);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : $t("TaskCenter.pgmq_replay_failed"));
    } finally {
      queueReplaying = false;
    }
  }

  async function batchReplayAllArchived() {
    const ref = projectRef;
    if (!ref || !selectedQueue || queueMessages.length === 0 || queueReplaying) return;
    queueReplaying = true;
    try {
      const batch = queueMessages.slice(0, 100).map((m) => ({
        msg_id: m.msg_id,
        delete_from_archive: deleteAfterReplay,
      }));
      const res = await apiClient(`/v1/projects/${ref}/tasks/queues/${encodeURIComponent(selectedQueue)}/dlq/replay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: batch }),
      });
      const receipt = await res.json().catch(() => ({})) as { replayed?: unknown[]; message?: string; error?: string };
      if (!res.ok) {
        throw new Error(receipt.message || receipt.error || $t("TaskCenter.pgmq_replay_failed"));
      }
      toast.success($t("TaskCenter.pgmq_replay_done", { values: { count: receipt.replayed?.length ?? batch.length } }));
      await loadPgmqMessages(ref, selectedQueue, queueArchived);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : $t("TaskCenter.pgmq_replay_failed"));
    } finally {
      queueReplaying = false;
    }
  }

  $effect(() => {
    const ref = projectRef;
    projectScope += 1;
    const scope = projectScope;
    tasks = [];
    listError = false;
    loading = Boolean(ref);
    settings = null;
    settingsError = false;
    draft = emptyDraft();
    selected = null;
    selectedId = null;
    selectedError = false;
    selectedLoading = false;
    mutating = false;
    bulkRetrying = false;
    searchQuery = "";
    statusFilter = "all";
    detailStale = false;
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    if (!ref) {
      listController?.abort();
      settingsController?.abort();
      detailController?.abort();
      socket?.close();
      socket = null;
      return;
    }
    loadList(ref, scope);
    loadSettings(ref, scope);
    connectSocket(ref, scope);
    return () => {
      listController?.abort();
      settingsController?.abort();
      detailController?.abort();
      socket?.close();
      socket = null;
      if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    };
  });

  async function saveSettings() {
    const ref = projectRef;
    if (!ref || !canSave || !settings) return;
    const scope = projectScope;
    const submitted: BackgroundSettings = {
      concurrency: draft.concurrency ?? 0, max_attempts: draft.max_attempts ?? 0,
      max_payload_bytes: draft.max_payload_bytes ?? 0,
      timeout_sec_default: draft.timeout_sec_default ?? 0, timeout_sec_max: draft.timeout_sec_max ?? 0,
    };
    savingSettings = true;
    try {
      const receipt = await requestTaskCenter(
        `/v1/projects/${ref}/tasks/settings/background`, apiClient,
        (value) => parseBackgroundReceipt(value, submitted),
        { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(submitted) },
      );
      if (!current(scope)) return;
      settings = receipt;
      draft = draftFrom(receipt);
      toast.success($t("TaskCenter.save_settings_success"));
    } catch {
      if (current(scope)) toast.error($t("TaskCenter.save_settings_failed"));
    } finally {
      savingSettings = false;
    }
  }

  async function retryTask() {
    const ref = projectRef;
    const task = selected;
    if (!ref || !task || mutating || !canRetryTask(task)) return;
    const scope = projectScope;
    mutating = true;
    try {
      await requestTaskCenter(
        `/v1/projects/${ref}/tasks/${task.id}/retry`, apiClient,
        (value) => parseTaskMutation(value, ref, task.id, "retry"),
        { method: "POST" },
      );
    } catch {
      if (current(scope)) toast.error($t("TaskCenter.retry_failed"));
    } finally {
      mutating = false;
    }
  }

  async function bulkRetryDlq() {
    const ref = projectRef;
    const candidates = retryableTasks;
    if (!ref || bulkRetrying || mutating || candidates.length === 0) return;
    const scope = projectScope;
    bulkRetrying = true;
    let succeededCount = 0;
    let failedCount = 0;
    try {
      for (let i = 0; i < candidates.length; i += 3) {
        if (!current(scope)) return;
        const batch = candidates.slice(i, i + 3);
        const settled = await Promise.allSettled(
          batch.map((task) =>
            requestTaskCenter(
              `/v1/projects/${ref}/tasks/${task.id}/retry`, apiClient,
              (value) => parseTaskMutation(value, ref, task.id, "retry"),
              { method: "POST" },
            ),
          ),
        );
        for (const outcome of settled) {
          if (outcome.status === "fulfilled") succeededCount += 1;
          else failedCount += 1;
        }
      }
      if (!current(scope)) return;
      if (failedCount === 0) {
        toast.success($t("TaskCenter.bulk_retry_success", { values: { count: succeededCount } }));
      } else {
        toast.error($t("TaskCenter.bulk_retry_partial", { values: { succeeded: succeededCount, failed: failedCount } }));
      }
      loadList(ref, scope, activeTab === "dlq");
    } finally {
      bulkRetrying = false;
    }
  }

  async function cancelTask() {
    const ref = projectRef;
    const task = selected;
    if (!ref || !task || mutating || !canCancelTask(task)) return;
    const scope = projectScope;
    mutating = true;
    try {
      const result = await requestTaskCenter(
        `/v1/projects/${ref}/tasks/${task.id}/cancel`, apiClient,
        (value) => parseTaskMutation(value, ref, task.id, "cancel"),
        { method: "POST" },
      );
      if (!current(scope)) return;
      if (selected) selected = { ...selected, ...result };
      toast.success($t("TaskCenter.cancel_requested"));
    } catch {
      if (current(scope)) toast.error($t("TaskCenter.cancel_failed"));
    } finally {
      mutating = false;
    }
  }
</script>

<div class="flex flex-col gap-4 p-4">
  {#if !listError && activeTab !== "settings" && activeTab !== "queues"}
    <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <div class="rounded-xl border bg-card p-3">
        <div class="text-xs text-muted-foreground">{$t("TaskCenter.summary_total")}</div>
        <div class="mt-1 text-xl font-semibold tabular-nums">{taskSummary.total}</div>
      </div>
      <div class="rounded-xl border bg-card p-3">
        <div class="text-xs text-muted-foreground">{$t("TaskCenter.summary_active")}</div>
        <div class="mt-1 text-xl font-semibold tabular-nums text-brand">{taskSummary.active}</div>
      </div>
      <div class="rounded-xl border bg-card p-3">
        <div class="text-xs text-muted-foreground">{$t("TaskCenter.summary_failed")}</div>
        <div class="mt-1 text-xl font-semibold tabular-nums text-destructive">{taskSummary.failed}</div>
      </div>
      <div class="rounded-xl border bg-card p-3">
        <div class="text-xs text-muted-foreground">{$t("TaskCenter.summary_succeeded")}</div>
        <div class="mt-1 text-xl font-semibold tabular-nums text-emerald-600">{taskSummary.succeeded}</div>
      </div>
    </div>

    <div class="rounded-xl border bg-card p-3.5">
      <div class="flex flex-wrap items-center justify-between gap-2 mb-2.5">
        <span class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{$t("TaskCenter.horizon_title")}</span>
        <div class="flex flex-wrap items-center gap-3 text-xs font-mono tabular-nums">
          <span>
            {$t("TaskCenter.horizon_success_rate")}:
            <strong class="text-emerald-600">{telemetry.successRatePct !== null ? `${telemetry.successRatePct}%` : "—"}</strong>
          </span>
          <span>
            {$t("TaskCenter.horizon_failure_rate")}:
            <strong class="text-destructive">{telemetry.failureRatePct !== null ? `${telemetry.failureRatePct}%` : "—"}</strong>
          </span>
          <span>
            {$t("TaskCenter.horizon_latency_percentiles")}:
            <strong class="text-foreground">p50 {formatTelemetryDuration(telemetry.p50Ms)}</strong> ·
            <strong class="text-foreground">p95 {formatTelemetryDuration(telemetry.p95Ms)}</strong> ·
            <strong class="text-foreground">p99 {formatTelemetryDuration(telemetry.p99Ms)}</strong>
          </span>
        </div>
      </div>
      <div class="space-y-1">
        <div class="flex items-center justify-between text-[11px] text-muted-foreground">
          <span>{$t("TaskCenter.horizon_throughput")}</span>
          {#if telemetry.avgMs === null}
            <span>{$t("TaskCenter.horizon_no_latency")}</span>
          {/if}
        </div>
        <div class="flex h-10 items-end gap-1 rounded-md border bg-muted/20 px-2 py-1.5" role="img" aria-label={$t("TaskCenter.horizon_throughput")}>
          {#each telemetry.buckets as bucket, idx (`bucket-${idx}`)}
            {@const totalHeightPct = bucket.total > 0 ? Math.max(12, Math.round((bucket.total / telemetryPeak) * 100)) : 4}
            <div
              class="flex flex-1 flex-col justify-end overflow-hidden rounded-xs bg-muted/50 h-full"
              title={`${bucket.label} UTC · ok:${bucket.succeeded} err:${bucket.failed} active:${bucket.active}`}
            >
              {#if bucket.total > 0}
                <div class="flex w-full flex-col justify-end" style="height: {totalHeightPct}%;">
                  {#if bucket.failed > 0}
                    <div class="w-full bg-destructive" style="height: {Math.round((bucket.failed / bucket.total) * 100)}%;"></div>
                  {/if}
                  {#if bucket.active > 0}
                    <div class="w-full bg-amber-500" style="height: {Math.round((bucket.active / bucket.total) * 100)}%;"></div>
                  {/if}
                  {#if bucket.succeeded > 0}
                    <div class="w-full flex-1 bg-emerald-500"></div>
                  {/if}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      </div>
    </div>
  {/if}

  <div class="flex flex-wrap items-center justify-between gap-2">
    <div class="flex flex-wrap items-center gap-1">
      <button
        class="rounded-lg px-3 py-1.5 text-sm {activeTab === 'tasks' ? 'bg-foreground text-background' : 'border hover:bg-muted/50'}"
        onclick={() => { activeTab = "tasks"; statusFilter = "all"; refresh(); }}
      >{$t("TaskCenter.all_tasks")}</button>
      <button
        class="rounded-lg px-3 py-1.5 text-sm {activeTab === 'dlq' ? 'bg-foreground text-background' : 'border hover:bg-muted/50'}"
        onclick={() => { activeTab = "dlq"; statusFilter = "all"; refresh(); }}
      >{$t("TaskCenter.dead_letter_queue")}</button>
      <button
        class="rounded-lg px-3 py-1.5 text-sm {activeTab === 'queues' ? 'bg-foreground text-background' : 'border hover:bg-muted/50'}"
        onclick={() => { activeTab = "queues"; if (projectRef) void loadPgmqQueues(projectRef); }}
      >{$t("TaskCenter.pgmq_queues")}</button>
      <button
        class="rounded-lg px-3 py-1.5 text-sm {activeTab === 'settings' ? 'bg-foreground text-background' : 'border hover:bg-muted/50'}"
        onclick={() => { activeTab = "settings"; }}
      >{$t("TaskCenter.background_settings")}</button>
    </div>
    <div class="flex items-center gap-2">
      {#if activeTab === "dlq"}
        <button
          onclick={bulkRetryDlq}
          disabled={bulkRetrying || mutating || retryableTasks.length === 0}
          class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold hover:bg-muted/50 disabled:opacity-50"
        >
          {#if bulkRetrying}<Loader2 size={14} class="animate-spin" />{:else}<RotateCcw size={14} />{/if}
          {$t("TaskCenter.bulk_retry_dlq")}
        </button>
      {/if}
      <button
        aria-label="Refresh"
        onclick={refresh}
        disabled={loading}
        class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold hover:bg-muted/50 disabled:opacity-50"
      >
        {#if loading}<Loader2 size={14} class="animate-spin" />{:else}<RefreshCw size={14} />{/if}
        {$t("Common.refresh")}
      </button>
    </div>
  </div>

  {#if listError}
    <div role="alert" class="rounded-lg border border-red-500/30 bg-red-500/5 p-3 text-xs text-red-600">
      {$t("TaskCenter.list_failed")}
    </div>
  {/if}

  {#if activeTab === "settings"}
    <div class="rounded-xl border bg-card p-4">
      {#if settingsError}
        <div role="alert" class="text-sm text-destructive">{$t("TaskCenter.settings_failed")}</div>
      {:else if settings}
        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <label class="space-y-1">
            <span class="text-xs font-medium">{$t("TaskCenter.concurrency")}</span>
            <input type="number" bind:value={draft.concurrency} disabled={savingSettings} class="w-full rounded-lg border px-3 py-2 text-sm" />
          </label>
          <label class="space-y-1">
            <span class="text-xs font-medium">{$t("TaskCenter.max_attempts")}</span>
            <input type="number" bind:value={draft.max_attempts} disabled={savingSettings} class="w-full rounded-lg border px-3 py-2 text-sm" />
          </label>
          <label class="space-y-1">
            <span class="text-xs font-medium">{$t("TaskCenter.default_timeout")}</span>
            <input type="number" bind:value={draft.timeout_sec_default} disabled={savingSettings} class="w-full rounded-lg border px-3 py-2 text-sm" />
          </label>
          <label class="space-y-1">
            <span class="text-xs font-medium">{$t("TaskCenter.max_timeout")}</span>
            <input type="number" bind:value={draft.timeout_sec_max} disabled={savingSettings} class="w-full rounded-lg border px-3 py-2 text-sm" />
          </label>
          <label class="space-y-1 md:col-span-2">
            <span class="text-xs font-medium">{$t("TaskCenter.max_payload")}</span>
            <input type="number" bind:value={draft.max_payload_bytes} disabled={savingSettings} class="w-full rounded-lg border px-3 py-2 text-sm" />
          </label>
        </div>
      {/if}
      <div class="mt-4 flex justify-end">
        <button
          onclick={saveSettings}
          disabled={!canSave}
          class="inline-flex items-center gap-1.5 rounded-lg bg-brand px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
        >
          {#if savingSettings}<Loader2 size={14} class="animate-spin" />{:else}<Settings2 size={14} />{/if}
          {$t("TaskCenter.save_settings")}
        </button>
      </div>
    </div>
  {:else if activeTab === "queues"}
    <div class="rounded-xl border bg-card p-4 space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <span class="font-medium text-muted-foreground">{$t("TaskCenter.pgmq_select_queue")}:</span>
          <select
            bind:value={selectedQueue}
            onchange={() => { if (projectRef && selectedQueue) void loadPgmqMessages(projectRef, selectedQueue, queueArchived); }}
            class="rounded-md border bg-background px-2.5 py-1.5 font-mono text-xs"
          >
            {#each pgmqQueues as q (q.queue_name)}
              <option value={q.queue_name}>{q.queue_name}</option>
            {/each}
          </select>
          <button
            type="button"
            onclick={() => { queueArchived = true; if (projectRef && selectedQueue) void loadPgmqMessages(projectRef, selectedQueue, true); }}
            class="rounded-md px-2.5 py-1 text-xs {queueArchived ? 'bg-foreground text-background' : 'border hover:bg-muted/50'}"
          >
            {$t("TaskCenter.pgmq_mode_archived")}
          </button>
          <button
            type="button"
            onclick={() => { queueArchived = false; if (projectRef && selectedQueue) void loadPgmqMessages(projectRef, selectedQueue, false); }}
            class="rounded-md px-2.5 py-1 text-xs {!queueArchived ? 'bg-foreground text-background' : 'border hover:bg-muted/50'}"
          >
            {$t("TaskCenter.pgmq_mode_active")}
          </button>
        </div>

        {#if queueArchived && queueMessages.length > 0}
          <button
            type="button"
            disabled={queueReplaying}
            onclick={batchReplayAllArchived}
            class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold hover:bg-muted/50 disabled:opacity-50"
          >
            {#if queueReplaying}<Loader2 size={14} class="animate-spin" />{:else}<RotateCcw size={14} />{/if}
            {$t("TaskCenter.pgmq_replay_all_archived")}
          </button>
        {/if}
      </div>

      {#if queueError}
        <div role="alert" class="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">{queueError}</div>
      {/if}

      {#if pgmqQueues.length === 0 && !queueLoading}
        <div class="rounded-lg border border-dashed py-8 text-center text-xs text-muted-foreground">
          {$t("TaskCenter.pgmq_no_queues")}
        </div>
      {:else if queueMessages.length === 0 && !queueLoading}
        <div class="rounded-lg border border-dashed py-8 text-center text-xs text-muted-foreground">
          {$t("TaskCenter.pgmq_no_messages")}
        </div>
      {:else}
        <div class="grid gap-4 lg:grid-cols-2">
          <div class="rounded-lg border overflow-hidden">
            <table class="w-full text-left text-xs">
              <thead class="bg-muted/30 uppercase text-muted-foreground">
                <tr>
                  <th class="px-3 py-2">msg_id</th>
                  <th class="px-3 py-2">read_ct</th>
                  <th class="px-3 py-2">status</th>
                </tr>
              </thead>
              <tbody>
                {#each queueMessages as qmsg (qmsg.msg_id)}
                  <tr
                    class="cursor-pointer border-t hover:bg-muted/20 {selectedQueueMsgId === qmsg.msg_id ? 'bg-muted/30' : ''}"
                    onclick={() => pickQueueMessage(qmsg)}
                  >
                    <td class="px-3 py-2 font-mono">{qmsg.msg_id}</td>
                    <td class="px-3 py-2">{qmsg.read_ct}</td>
                    <td class="px-3 py-2">{qmsg.status}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>

          <div class="space-y-3 rounded-lg border p-3">
            <div class="flex items-center justify-between text-xs font-medium">
              <span>{$t("TaskCenter.pgmq_payload_editor")} {selectedQueueMsgId ? `#${selectedQueueMsgId}` : ""}</span>
            </div>
            <textarea
              bind:value={editedPayloadText}
              rows="8"
              class="w-full rounded-md border bg-background p-2.5 font-mono text-xs"
            ></textarea>
            <label class="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <input type="checkbox" bind:checked={deleteAfterReplay} />
              {$t("TaskCenter.pgmq_delete_after_replay")}
            </label>
            <div class="flex justify-end">
              <button
                type="button"
                disabled={queueReplaying || !selectedQueueMsgId}
                onclick={replaySelectedQueueMessage}
                class="inline-flex items-center gap-1.5 rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand/90 disabled:opacity-50"
              >
                {#if queueReplaying}<Loader2 size={14} class="animate-spin" />{:else}<RotateCcw size={14} />{/if}
                {$t("TaskCenter.pgmq_replay_selected")}
              </button>
            </div>
          </div>
        </div>
      {/if}
    </div>
  {:else}
    {#if !listError}
    <div class="flex flex-wrap items-center justify-between gap-2">
      <input
        type="search"
        bind:value={searchQuery}
        placeholder={$t("TaskCenter.search_placeholder")}
        class="w-full max-w-xs rounded-lg border bg-background px-3 py-1.5 text-xs outline-none focus:border-brand"
      />
      <div class="flex flex-wrap items-center gap-1 text-xs">
        <button
          onclick={() => { statusFilter = "all"; }}
          class="rounded-md px-2.5 py-1 {statusFilter === 'all' ? 'bg-secondary font-medium text-foreground' : 'border text-muted-foreground hover:bg-muted/50'}"
        >{$t("TaskCenter.filter_all")}</button>
        <button
          onclick={() => { statusFilter = "active"; }}
          class="rounded-md px-2.5 py-1 {statusFilter === 'active' ? 'bg-secondary font-medium text-foreground' : 'border text-muted-foreground hover:bg-muted/50'}"
        >{$t("TaskCenter.filter_active")}</button>
        <button
          onclick={() => { statusFilter = "failed"; }}
          class="rounded-md px-2.5 py-1 {statusFilter === 'failed' ? 'bg-secondary font-medium text-foreground' : 'border text-muted-foreground hover:bg-muted/50'}"
        >{$t("TaskCenter.filter_failed")}</button>
        <button
          onclick={() => { statusFilter = "succeeded"; }}
          class="rounded-md px-2.5 py-1 {statusFilter === 'succeeded' ? 'bg-secondary font-medium text-foreground' : 'border text-muted-foreground hover:bg-muted/50'}"
        >{$t("TaskCenter.filter_succeeded")}</button>
      </div>
    </div>
    <div class="rounded-xl border bg-card overflow-hidden">
      <table class="w-full text-left text-sm">
        <thead class="bg-muted/30 text-xs uppercase text-muted-foreground">
          <tr>
            <th class="px-3 py-2">ID</th>
            <th class="px-3 py-2">{$t("TaskCenter.function")}</th>
            <th class="px-3 py-2">{$t("TaskCenter.status")}</th>
            <th class="px-3 py-2">{$t("TaskCenter.attempts")}</th>
          </tr>
        </thead>
        <tbody>
          {#each filteredTasks as task (task.id)}
            <tr
              class="cursor-pointer border-t hover:bg-muted/20 {selected?.id === task.id ? 'bg-muted/30' : ''}"
              onclick={() => selectTask(task.id)}
            >
              <td class="px-3 py-2 font-mono text-xs">{task.id}</td>
              <td class="px-3 py-2 text-xs">{task.function_slug ?? task.task_type}</td>
              <td class="px-3 py-2">
                <span title={task.status} class="text-xs font-medium">{taskStatusLabel(task.status)}</span>
              </td>
              <td class="px-3 py-2 text-xs">{task.attempt}/{task.max_attempts}</td>
            </tr>
          {/each}
        </tbody>
      </table>
      {#if filteredTasks.length === 0 && !loading}
        <div class="p-6 text-center text-sm text-muted-foreground">{$t("TaskCenter.no_tasks")}</div>
      {/if}
    </div>
    {/if}

    {#if selected}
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
            onclick={retryTask}
            disabled={mutating || !canRetryTask(selected)}
            class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
          >
            <RotateCcw size={14} />{$t("TaskCenter.retry")}
          </button>
          <button
            onclick={cancelTask}
            disabled={mutating || !canCancelTask(selected)}
            class="inline-flex items-center gap-1.5 rounded-lg border border-destructive px-3 py-1.5 text-xs font-semibold text-destructive disabled:opacity-50"
          >
            <XCircle size={14} />{$t("TaskCenter.cancel_task")}
          </button>
          <a
            href={`/project/${projectRef}/logs?search=${encodeURIComponent(selected.id)}`}
            class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium text-brand hover:bg-muted/50"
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
                  <span class="absolute -left-[1.3rem] top-1.5 h-2 w-2 rounded-full bg-brand"></span>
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
    {/if}
  {/if}
</div>
