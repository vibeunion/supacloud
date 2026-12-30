<script lang="ts">
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { t } from "svelte-i18n";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import TaskTelemetryOverview from "./TaskTelemetryOverview.svelte";
  import TaskPgmqQueuesPanel from "./TaskPgmqQueuesPanel.svelte";
  import TaskBackgroundSettingsPanel from "./TaskBackgroundSettingsPanel.svelte";
  import TaskSelectedDetailCard from "./TaskSelectedDetailCard.svelte";
  import {
    fetchPgmqMessages,
    fetchPgmqQueues,
    replayPgmqDlqMessages,
    type PgmqQueueMsgRow,
    type PgmqQueueRow,
  } from "./task-pgmq-api";
  import { toast } from "svelte-sonner";
  import { Loader2, RefreshCw, RotateCcw } from "lucide-svelte";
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
      const data = await fetchPgmqMessages(ref, queueName, archived, $t("TaskCenter.load_failed"));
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
      const data = await fetchPgmqQueues(ref, $t("TaskCenter.load_failed"));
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
      const count = await replayPgmqDlqMessages(
        ref,
        selectedQueue,
        [{ msg_id: selectedQueueMsgId, payload: parsedPayload, delete_from_archive: deleteAfterReplay }],
        $t("TaskCenter.pgmq_replay_failed"),
      );
      toast.success($t("TaskCenter.pgmq_replay_done", { values: { count } }));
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
      const count = await replayPgmqDlqMessages(ref, selectedQueue, batch, $t("TaskCenter.pgmq_replay_failed"));
      toast.success($t("TaskCenter.pgmq_replay_done", { values: { count } }));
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
    <TaskTelemetryOverview {taskSummary} {telemetry} {telemetryPeak} {formatTelemetryDuration} />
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
    <TaskBackgroundSettingsPanel
      {settingsError}
      {settings}
      bind:draft
      {savingSettings}
      {canSave}
      onSave={saveSettings}
    />
  {:else if activeTab === "queues"}
    <TaskPgmqQueuesPanel
      {pgmqQueues}
      bind:selectedQueue
      bind:queueArchived
      {queueMessages}
      {queueLoading}
      {queueReplaying}
      {queueError}
      {selectedQueueMsgId}
      bind:editedPayloadText
      bind:deleteAfterReplay
      onSelectQueue={(next) => { if (projectRef && next) void loadPgmqMessages(projectRef, next, queueArchived); }}
      onChangeArchived={(archived) => { queueArchived = archived; if (projectRef && selectedQueue) void loadPgmqMessages(projectRef, selectedQueue, archived); }}
      onPickMessage={pickQueueMessage}
      onReplaySelected={replaySelectedQueueMessage}
      onBatchReplayAllArchived={batchReplayAllArchived}
    />
  {:else}
    {#if !listError}
      <div class="flex flex-wrap items-center justify-between gap-2">
        <input
          type="search"
          bind:value={searchQuery}
          placeholder={$t("TaskCenter.search_placeholder")}
          class="w-full max-w-xs rounded-lg border bg-background px-3 py-1.5 text-xs outline-none focus:border-primary"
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
        <Table.Root class="w-full text-left text-sm">
          <Table.Header class="bg-muted/30 text-xs uppercase text-muted-foreground">
            <Table.Row>
              <Table.Head class="px-3 py-2">ID</Table.Head>
              <Table.Head class="px-3 py-2">{$t("TaskCenter.function")}</Table.Head>
              <Table.Head class="px-3 py-2">{$t("TaskCenter.status")}</Table.Head>
              <Table.Head class="px-3 py-2">{$t("TaskCenter.attempts")}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {#each filteredTasks as task (task.id)}
              <Table.Row
                class="cursor-pointer border-t hover:bg-muted/20 {selected?.id === task.id ? 'bg-muted/30' : ''}"
                onclick={() => selectTask(task.id)}
              >
                <Table.Cell class="px-3 py-2 font-mono text-xs">{task.id}</Table.Cell>
                <Table.Cell class="px-3 py-2 text-xs">{task.function_slug ?? task.task_type}</Table.Cell>
                <Table.Cell class="px-3 py-2">
                  <span title={task.status} class="text-xs font-medium">{taskStatusLabel(task.status)}</span>
                </Table.Cell>
                <Table.Cell class="px-3 py-2 text-xs">{task.attempt}/{task.max_attempts}</Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
        {#if filteredTasks.length === 0 && !loading}
          <div class="p-6 text-center text-sm text-muted-foreground">{$t("TaskCenter.no_tasks")}</div>
        {/if}
      </div>
    {/if}

    {#if selected}
      <TaskSelectedDetailCard
        {projectRef}
        {selected}
        {selectedError}
        {mutating}
        {taskStatusLabel}
        onRetry={retryTask}
        onCancel={cancelTask}
      />
    {/if}
  {/if}
</div>
