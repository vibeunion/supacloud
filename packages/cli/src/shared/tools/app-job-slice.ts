import { join, resolve } from "node:path";
import {
    detectProjectFrontendFramework,
    resolveFrontendFramework,
    type FrontendFramework,
} from "./app-frontend-templates";

export interface JobSliceScaffoldInput {
    readonly root: string;
    readonly name: string;
    readonly dir?: string;
    readonly permission: string;
    readonly readPermission?: string;
    readonly frontend?: FrontendFramework;
}

export interface JobSliceScaffoldFile {
    readonly path: string;
    readonly content: string;
}

export interface JobSliceScaffoldResult {
    readonly slug: string;
    readonly className: string;
    readonly modelSchema: "public";
    readonly modelTable: "background_job_runs";
    readonly modulePath: string;
    readonly moduleSymbol: string;
    readonly migrationCandidatePath: string;
    readonly frontendPanelPath?: string;
    readonly files: readonly JobSliceScaffoldFile[];
}

function toPascal(raw: string): string {
    return raw
        .split(/[-_\s.]+/)
        .filter(Boolean)
        .map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}`)
        .join("");
}

function buildJobPanelReact(input: {
    readonly slug: string;
    readonly className: string;
    readonly controllerKey: string;
}): string {
    return `import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createProcedureMutationController, createProcedureQuerySubscription, type ProcedureQuerySnapshot } from "@supacloud/query";
import { bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";
import { statusBadgeClass } from "../../lib/ui-primitives";

interface JobRunRow {
  readonly id: string;
  readonly jobName: string;
  readonly status: string;
  readonly progress: number;
  readonly payload: Record<string, unknown>;
  readonly result: Record<string, unknown> | null;
  readonly errorMessage: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextRunAt: string | null;
  readonly pgmqMsgId: string | null;
  readonly logs: readonly string[];
}

export function ${input.className}Panel({ userKey }: { userKey: string }) {
  const api = useMemo(() => createUserApi(userKey), [userKey]);
  const [payloadText, setPayloadText] = useState("quarterly-summary");
  const [actionError, setActionError] = useState<string | null>(null);
  const [listState, setListState] = useState<ProcedureQuerySnapshot<unknown>>({
    data: undefined,
    error: null,
    status: "pending",
    isPending: true,
    isFetching: true,
    isError: false,
    isSuccess: false,
  });

  const listSubRef = useRef<ReturnType<typeof createProcedureQuerySubscription> | null>(null);

  useEffect(() => {
    const listSub = createProcedureQuerySubscription(queryClient, api.${input.controllerKey}.list.queryOptions({}));
    listSubRef.current = listSub;
    const unsub = listSub.subscribe(setListState);
    const rt = bindSliceRealtime({
      userKey,
      schema: "public",
      table: "background_job_runs",
      tags: [${JSON.stringify(`${input.slug}.list`)}],
    });
    return () => {
      unsub();
      listSub.destroy();
      if (listSubRef.current === listSub) listSubRef.current = null;
      void rt.unsubscribe();
    };
  }, [api, userKey]);

  const makeEnqueueCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.enqueue.mutationOptions({ queryClient }));
  const makeRunCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.runNow.mutationOptions({ queryClient }));
  const makeCancelCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.cancel.mutationOptions({ queryClient }));
  const makeReplayCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.replay.mutationOptions({ queryClient }));
  const makeProcessDueCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.processDue.mutationOptions({ queryClient }));
  const enqueueCtrlRef = useRef<ReturnType<typeof makeEnqueueCtrl> | null>(null);
  const runCtrlRef = useRef<ReturnType<typeof makeRunCtrl> | null>(null);
  const cancelCtrlRef = useRef<ReturnType<typeof makeCancelCtrl> | null>(null);
  const replayCtrlRef = useRef<ReturnType<typeof makeReplayCtrl> | null>(null);
  const processDueCtrlRef = useRef<ReturnType<typeof makeProcessDueCtrl> | null>(null);

  useEffect(() => {
    const enqueueCtrl = makeEnqueueCtrl();
    const runCtrl = makeRunCtrl();
    const cancelCtrl = makeCancelCtrl();
    const replayCtrl = makeReplayCtrl();
    const processDueCtrl = makeProcessDueCtrl();
    enqueueCtrlRef.current = enqueueCtrl;
    runCtrlRef.current = runCtrl;
    cancelCtrlRef.current = cancelCtrl;
    replayCtrlRef.current = replayCtrl;
    processDueCtrlRef.current = processDueCtrl;
    return () => {
      enqueueCtrl.destroy();
      runCtrl.destroy();
      cancelCtrl.destroy();
      replayCtrl.destroy();
      processDueCtrl.destroy();
      if (enqueueCtrlRef.current === enqueueCtrl) enqueueCtrlRef.current = null;
      if (runCtrlRef.current === runCtrl) runCtrlRef.current = null;
      if (cancelCtrlRef.current === cancelCtrl) cancelCtrlRef.current = null;
      if (replayCtrlRef.current === replayCtrl) replayCtrlRef.current = null;
      if (processDueCtrlRef.current === processDueCtrl) processDueCtrlRef.current = null;
    };
  }, [api]);

  const rows = Array.isArray(listState.data) ? (listState.data as JobRunRow[]) : [];
  const hasActiveJobs = rows.some((r) => r.status === "queued" || r.status === "running" || r.status === "retrying");

  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = setInterval(() => {
      void listSubRef.current?.refetch();
    }, 1500);
    return () => {
      clearInterval(timer);
    };
  }, [hasActiveJobs]);

  async function handleEnqueue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const ctrl = enqueueCtrlRef.current;
    if (!ctrl) return;
    setActionError(null);
    try {
      await ctrl.mutateAsync({
        input: { body: { payload: { label: payloadText.trim() || "task" } } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
    } catch (err) {
      setActionError(formatApiError(err));
    }
  }

  async function handleRunNow(row: JobRunRow) {
    const ctrl = runCtrlRef.current;
    if (!ctrl) return;
    setActionError(null);
    try {
      await ctrl.mutateAsync({
        input: { params: { id: row.id }, body: { label: String(row.payload["label"] ?? "task") } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
    } catch (err) {
      setActionError(formatApiError(err));
    }
  }

  async function handleCancel(row: JobRunRow) {
    const ctrl = cancelCtrlRef.current;
    if (!ctrl) return;
    setActionError(null);
    try {
      await ctrl.mutateAsync({
        input: { params: { id: row.id } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
    } catch (err) {
      setActionError(formatApiError(err));
    }
  }

  async function handleReplay(row: JobRunRow) {
    const ctrl = replayCtrlRef.current;
    if (!ctrl) return;
    setActionError(null);
    try {
      await ctrl.mutateAsync({
        input: { params: { id: row.id } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
    } catch (err) {
      setActionError(formatApiError(err));
    }
  }

  async function handleProcessDue() {
    const ctrl = processDueCtrlRef.current;
    if (!ctrl) return;
    setActionError(null);
    try {
      await ctrl.mutateAsync({
        input: {},
        execution: { idempotencyKey: crypto.randomUUID() },
      });
      await listSubRef.current?.refetch();
    } catch (err) {
      setActionError(formatApiError(err));
    }
  }

  return (
    <div data-testid="job-panel" className="rounded-xl border border-slate-800 bg-[var(--sc-surface,#0f172a)] p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-white">${input.className} Jobs</h3>
        <button data-testid="job-process-due-btn" type="button" onClick={() => void handleProcessDue()} className="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200">
          Process Due
        </button>
      </div>
      <form data-testid="job-enqueue-form" onSubmit={(e) => void handleEnqueue(e)} className="flex flex-wrap items-center gap-2">
        <input
          data-testid="job-payload-input"
          value={payloadText}
          onChange={(e) => setPayloadText(e.target.value)}
          placeholder="job label / payload"
          className="min-w-44 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
        />
        <button data-testid="job-enqueue-submit" type="submit" className="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">
          Enqueue Job
        </button>
      </form>
      {actionError && <div data-testid="job-error" className="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{actionError}</div>}
      {rows.length === 0 ? (
        <div data-testid="job-empty-state" className="rounded-lg border border-dashed border-slate-800 px-4 py-6 text-center text-xs text-slate-400">
          No queued or completed jobs yet.
        </div>
      ) : (
        <ul className="space-y-2">
          {rows.map((row) => (
            <li key={row.id} data-testid="job-row" className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-white">{String(row.payload["label"] ?? row.jobName)}</span>
                  <span data-testid="job-row-status" className={statusBadgeClass(row.status)}>{row.status}</span>
                  <span className="text-xs text-slate-400">{row.progress}%</span>
                  <span className="text-xs text-slate-500">attempt {row.attempts}/{row.maxAttempts}</span>
                  {row.nextRunAt && <span className="text-xs text-amber-300">retry after {row.nextRunAt}</span>}
                </div>
                <div className="flex items-center gap-1.5">
                  <button data-testid="job-run-btn" type="button" onClick={() => void handleRunNow(row)} className="rounded border border-emerald-500/40 px-2.5 py-1 text-xs text-emerald-300">Run Worker</button>
                  {(row.status === "failed" || row.status === "dead_letter") && (
                    <button data-testid="job-replay-btn" type="button" onClick={() => void handleReplay(row)} className="rounded border border-amber-500/40 px-2.5 py-1 text-xs text-amber-300">Replay DLQ</button>
                  )}
                  <button data-testid="job-cancel-btn" type="button" onClick={() => void handleCancel(row)} className="rounded border border-rose-500/40 px-2.5 py-1 text-xs text-rose-300">Cancel</button>
                </div>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded bg-slate-800">
                <div data-testid="job-progress-bar" className="h-full bg-emerald-500 transition-all" style={{ width: \`\${Math.min(100, Math.max(0, row.progress))}%\` }} />
              </div>
              {row.errorMessage && <div className="text-xs text-rose-300">{row.errorMessage}</div>}
              {row.logs.length > 0 && (
                <div data-testid="job-row-logs" className="rounded bg-slate-900/70 px-2 py-1 text-[11px] font-mono text-slate-400">
                  {row.logs.slice(-3).join(" · ")}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
`;
}

function buildJobPanelVue(input: {
    readonly slug: string;
    readonly className: string;
    readonly controllerKey: string;
}): string {
    return `<script setup lang="ts">
import { computed, onUnmounted, ref } from "vue";
import { createProcedureMutationController, createProcedureQuerySubscription } from "@supacloud/query";
import { bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";
import { statusBadgeClass } from "../../lib/ui-primitives";

interface JobRunRow {
  readonly id: string;
  readonly jobName: string;
  readonly status: string;
  readonly progress: number;
  readonly payload: Record<string, unknown>;
  readonly errorMessage: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextRunAt: string | null;
  readonly logs: readonly string[];
}

const props = defineProps<{ userKey: string }>();
const api = createUserApi(props.userKey);
const payloadText = ref("quarterly-summary");
const actionError = ref<string | null>(null);

const listSub = createProcedureQuerySubscription(queryClient, api.${input.controllerKey}.list.queryOptions({}));
const listState = ref(listSub.getSnapshot());
const unsub = listSub.subscribe((snap) => { listState.value = snap; });
const rt = bindSliceRealtime({
  userKey: props.userKey,
  schema: "public",
  table: "background_job_runs",
  tags: [${JSON.stringify(`${input.slug}.list`)}],
});

const enqueueCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.enqueue.mutationOptions({ queryClient }));
const runCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.runNow.mutationOptions({ queryClient }));
const cancelCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.cancel.mutationOptions({ queryClient }));
const replayCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.replay.mutationOptions({ queryClient }));
const processDueCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.processDue.mutationOptions({ queryClient }));

const rows = computed<JobRunRow[]>(() =>
  Array.isArray(listState.value.data) ? (listState.value.data as JobRunRow[]) : [],
);

const pollTimer = setInterval(() => {
  if (rows.value.some((r) => r.status === "queued" || r.status === "running" || r.status === "retrying")) {
    void listSub.refetch();
  }
}, 1500);

onUnmounted(() => {
  clearInterval(pollTimer);
  unsub();
  listSub.destroy();
  void rt.unsubscribe();
  enqueueCtrl.destroy();
  runCtrl.destroy();
  cancelCtrl.destroy();
  replayCtrl.destroy();
  processDueCtrl.destroy();
});

async function handleEnqueue() {
  actionError.value = null;
  try {
    await enqueueCtrl.mutateAsync({
      input: { body: { payload: { label: payloadText.value.trim() || "task" } } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError.value = formatApiError(err);
  }
}

async function handleRunNow(row: JobRunRow) {
  actionError.value = null;
  try {
    await runCtrl.mutateAsync({
      input: { params: { id: row.id }, body: { label: String(row.payload["label"] ?? "task") } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError.value = formatApiError(err);
  }
}

async function handleCancel(row: JobRunRow) {
  actionError.value = null;
  try {
    await cancelCtrl.mutateAsync({
      input: { params: { id: row.id } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError.value = formatApiError(err);
  }
}

async function handleReplay(row: JobRunRow) {
  actionError.value = null;
  try {
    await replayCtrl.mutateAsync({
      input: { params: { id: row.id } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError.value = formatApiError(err);
  }
}

async function handleProcessDue() {
  actionError.value = null;
  try {
    await processDueCtrl.mutateAsync({
      input: {},
      execution: { idempotencyKey: crypto.randomUUID() },
    });
    await listSub.refetch();
  } catch (err) {
    actionError.value = formatApiError(err);
  }
}
</script>

<template>
  <div data-testid="job-panel" class="rounded-xl border border-slate-800 bg-[var(--sc-surface,#0f172a)] p-4 space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="text-sm font-semibold text-white">${input.className} Jobs</h3>
      <button data-testid="job-process-due-btn" type="button" @click="handleProcessDue" class="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200">Process Due</button>
    </div>
    <form data-testid="job-enqueue-form" @submit.prevent="handleEnqueue" class="flex flex-wrap items-center gap-2">
      <input data-testid="job-payload-input" v-model="payloadText" placeholder="job label / payload" class="min-w-44 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />
      <button data-testid="job-enqueue-submit" type="submit" class="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">Enqueue Job</button>
    </form>
    <div v-if="actionError" data-testid="job-error" class="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{{ actionError }}</div>
    <div v-if="rows.length === 0" data-testid="job-empty-state" class="rounded-lg border border-dashed border-slate-800 px-4 py-6 text-center text-xs text-slate-400">
      No queued or completed jobs yet.
    </div>
    <ul v-else class="space-y-2">
      <li v-for="row in rows" :key="row.id" data-testid="job-row" class="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-medium text-white">{{ String(row.payload["label"] ?? row.jobName) }}</span>
            <span data-testid="job-row-status" :class="statusBadgeClass(row.status)">{{ row.status }}</span>
            <span class="text-xs text-slate-400">{{ row.progress }}%</span>
            <span class="text-xs text-slate-500">attempt {{ row.attempts }}/{{ row.maxAttempts }}</span>
            <span v-if="row.nextRunAt" class="text-xs text-amber-300">retry after {{ row.nextRunAt }}</span>
          </div>
          <div class="flex items-center gap-1.5">
            <button data-testid="job-run-btn" type="button" @click="handleRunNow(row)" class="rounded border border-emerald-500/40 px-2.5 py-1 text-xs text-emerald-300">Run Worker</button>
            <button v-if="row.status === 'failed' || row.status === 'dead_letter'" data-testid="job-replay-btn" type="button" @click="handleReplay(row)" class="rounded border border-amber-500/40 px-2.5 py-1 text-xs text-amber-300">Replay DLQ</button>
            <button data-testid="job-cancel-btn" type="button" @click="handleCancel(row)" class="rounded border border-rose-500/40 px-2.5 py-1 text-xs text-rose-300">Cancel</button>
          </div>
        </div>
        <div class="h-1.5 w-full overflow-hidden rounded bg-slate-800">
          <div data-testid="job-progress-bar" class="h-full bg-emerald-500 transition-all" :style="{ width: Math.min(100, Math.max(0, row.progress)) + '%' }" />
        </div>
        <div v-if="row.errorMessage" class="text-xs text-rose-300">{{ row.errorMessage }}</div>
        <div v-if="row.logs.length > 0" data-testid="job-row-logs" class="rounded bg-slate-900/70 px-2 py-1 text-[11px] font-mono text-slate-400">
          {{ row.logs.slice(-3).join(" · ") }}
        </div>
      </li>
    </ul>
  </div>
</template>
`;
}

function buildJobPanelSvelte(input: {
    readonly slug: string;
    readonly className: string;
    readonly controllerKey: string;
}): string {
    return `<script lang="ts">
import { onDestroy } from "svelte";
import { createProcedureMutationController, createProcedureQuerySubscription } from "@supacloud/query";
import { bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";
import { statusBadgeClass } from "../../lib/ui-primitives";

interface JobRunRow {
  readonly id: string;
  readonly jobName: string;
  readonly status: string;
  readonly progress: number;
  readonly payload: Record<string, unknown>;
  readonly errorMessage: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextRunAt: string | null;
  readonly logs: readonly string[];
}

let { userKey }: { userKey: string } = $props();
const api = createUserApi(userKey);
let payloadText = $state("quarterly-summary");
let actionError = $state<string | null>(null);

const listSub = createProcedureQuerySubscription(queryClient, api.${input.controllerKey}.list.queryOptions({}));
let listState = $state(listSub.getSnapshot());
const unsub = listSub.subscribe((snap) => { listState = snap; });
const rt = bindSliceRealtime({
  userKey,
  schema: "public",
  table: "background_job_runs",
  tags: [${JSON.stringify(`${input.slug}.list`)}],
});

const enqueueCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.enqueue.mutationOptions({ queryClient }));
const runCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.runNow.mutationOptions({ queryClient }));
const cancelCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.cancel.mutationOptions({ queryClient }));
const replayCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.replay.mutationOptions({ queryClient }));
const processDueCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.processDue.mutationOptions({ queryClient }));

let rows = $derived(Array.isArray(listState.data) ? (listState.data as JobRunRow[]) : []);

const pollTimer = setInterval(() => {
  if (rows.some((r) => r.status === "queued" || r.status === "running" || r.status === "retrying")) {
    void listSub.refetch();
  }
}, 1500);

onDestroy(() => {
  clearInterval(pollTimer);
  unsub();
  listSub.destroy();
  void rt.unsubscribe();
  enqueueCtrl.destroy();
  runCtrl.destroy();
  cancelCtrl.destroy();
  replayCtrl.destroy();
  processDueCtrl.destroy();
});

async function handleEnqueue(event: SubmitEvent) {
  event.preventDefault();
  actionError = null;
  try {
    await enqueueCtrl.mutateAsync({
      input: { body: { payload: { label: payloadText.trim() || "task" } } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError = formatApiError(err);
  }
}

async function handleRunNow(row: JobRunRow) {
  actionError = null;
  try {
    await runCtrl.mutateAsync({
      input: { params: { id: row.id }, body: { label: String(row.payload["label"] ?? "task") } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError = formatApiError(err);
  }
}

async function handleCancel(row: JobRunRow) {
  actionError = null;
  try {
    await cancelCtrl.mutateAsync({
      input: { params: { id: row.id } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError = formatApiError(err);
  }
}

async function handleReplay(row: JobRunRow) {
  actionError = null;
  try {
    await replayCtrl.mutateAsync({
      input: { params: { id: row.id } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError = formatApiError(err);
  }
}

async function handleProcessDue() {
  actionError = null;
  try {
    await processDueCtrl.mutateAsync({
      input: {},
      execution: { idempotencyKey: crypto.randomUUID() },
    });
    await listSub.refetch();
  } catch (err) {
    actionError = formatApiError(err);
  }
}
</script>

<div data-testid="job-panel" class="rounded-xl border border-slate-800 bg-[var(--sc-surface,#0f172a)] p-4 space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <h3 class="text-sm font-semibold text-white">${input.className} Jobs</h3>
    <button data-testid="job-process-due-btn" type="button" onclick={() => void handleProcessDue()} class="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200">Process Due</button>
  </div>
  <form data-testid="job-enqueue-form" onsubmit={handleEnqueue} class="flex flex-wrap items-center gap-2">
    <input data-testid="job-payload-input" bind:value={payloadText} placeholder="job label / payload" class="min-w-44 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />
    <button data-testid="job-enqueue-submit" type="submit" class="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">Enqueue Job</button>
  </form>
  {#if actionError}
    <div data-testid="job-error" class="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{actionError}</div>
  {/if}
  {#if rows.length === 0}
    <div data-testid="job-empty-state" class="rounded-lg border border-dashed border-slate-800 px-4 py-6 text-center text-xs text-slate-400">
      No queued or completed jobs yet.
    </div>
  {:else}
    <ul class="space-y-2">
      {#each rows as row (row.id)}
        <li data-testid="job-row" class="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium text-white">{String(row.payload["label"] ?? row.jobName)}</span>
              <span data-testid="job-row-status" class={statusBadgeClass(row.status)}>{row.status}</span>
              <span class="text-xs text-slate-400">{row.progress}%</span>
              <span class="text-xs text-slate-500">attempt {row.attempts}/{row.maxAttempts}</span>
              {#if row.nextRunAt}<span class="text-xs text-amber-300">retry after {row.nextRunAt}</span>{/if}
            </div>
            <div class="flex items-center gap-1.5">
              <button data-testid="job-run-btn" type="button" onclick={() => void handleRunNow(row)} class="rounded border border-emerald-500/40 px-2.5 py-1 text-xs text-emerald-300">Run Worker</button>
              {#if row.status === "failed" || row.status === "dead_letter"}
                <button data-testid="job-replay-btn" type="button" onclick={() => void handleReplay(row)} class="rounded border border-amber-500/40 px-2.5 py-1 text-xs text-amber-300">Replay DLQ</button>
              {/if}
              <button data-testid="job-cancel-btn" type="button" onclick={() => void handleCancel(row)} class="rounded border border-rose-500/40 px-2.5 py-1 text-xs text-rose-300">Cancel</button>
            </div>
          </div>
          <div class="h-1.5 w-full overflow-hidden rounded bg-slate-800">
            <div data-testid="job-progress-bar" class="h-full bg-emerald-500 transition-all" style:width={\`\${Math.min(100, Math.max(0, row.progress))}%\`}></div>
          </div>
          {#if row.errorMessage}<div class="text-xs text-rose-300">{row.errorMessage}</div>{/if}
          {#if row.logs.length > 0}
            <div data-testid="job-row-logs" class="rounded bg-slate-900/70 px-2 py-1 text-[11px] font-mono text-slate-400">
              {row.logs.slice(-3).join(" · ")}
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>
`;
}

/**
 * Scaffolds a full-stack async background job vertical slice (`--kind job-slice`):
 * TypeBox contracts, `@Job` worker, durable `@Command` enqueue/advance/cancel transitions,
 * Effect-governed HTTP controller, tenant-isolated `background_job_runs` SQL with RLS,
 * unit tests, and framework-native Realtime UI panel.
 */
export function buildJobSliceScaffold(input: JobSliceScaffoldInput): JobSliceScaffoldResult {
    const root = resolve(input.root);
    const slug = input.name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!slug) {
        throw new Error("job-slice requires a valid alphanumeric --name");
    }
    const className = toPascal(slug);
    const constPrefix = slug.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
    const controllerKey = `${className[0]!.toLowerCase()}${className.slice(1)}`;
    const dir = (input.dir ?? "src/features").replace(/^\/+|\/+$/g, "");
    const permission = input.permission.trim();
    const readPermission = input.readPermission?.trim() || permission;
    const jobWorkerName = `${slug}.worker`;
    const resolvedFrontend = input.frontend !== undefined
        ? resolveFrontendFramework(input.frontend)
        : detectProjectFrontendFramework(root);

    const contractsContent = `import { Type, type Static } from "typebox";

export const JobRunStatusSchema = Type.Union([
  Type.Literal("queued"),
  Type.Literal("running"),
  Type.Literal("retrying"),
  Type.Literal("completed"),
  Type.Literal("failed"),
  Type.Literal("dead_letter"),
  Type.Literal("cancelled"),
]);
export type JobRunStatus = Static<typeof JobRunStatusSchema>;

export const ${className}JobRun = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
  tenantId: Type.String({ minLength: 1, maxLength: 128 }),
  jobName: Type.String({ minLength: 1, maxLength: 128 }),
  status: JobRunStatusSchema,
  progress: Type.Integer({ minimum: 0, maximum: 100 }),
  payload: Type.Record(Type.String(), Type.Unknown()),
  result: Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
  errorMessage: Type.Union([Type.String(), Type.Null()]),
  attempts: Type.Integer({ minimum: 0 }),
  maxAttempts: Type.Integer({ minimum: 1 }),
  nextRunAt: Type.Union([Type.String(), Type.Null()]),
  pgmqMsgId: Type.Union([Type.String(), Type.Null()]),
  logs: Type.Array(Type.String()),
  createdAt: Type.String(),
  updatedAt: Type.String(),
}, { additionalProperties: false });
export type ${className}JobRun = Static<typeof ${className}JobRun>;

export const ${className}JobRunListResponse = Type.Array(${className}JobRun);
export type ${className}JobRunListResponse = Static<typeof ${className}JobRunListResponse>;

export const ${className}JobParams = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
}, { additionalProperties: false });
export type ${className}JobParams = Static<typeof ${className}JobParams>;

export const ${className}JobKeyHeaders = Type.Object({
  "idempotency-key": Type.String({ minLength: 1, maxLength: 128 }),
}, { additionalProperties: true });

export const Enqueue${className}JobBody = Type.Object({
  payload: Type.Record(Type.String(), Type.Unknown()),
  maxAttempts: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
}, { additionalProperties: false });
export type Enqueue${className}JobBody = Static<typeof Enqueue${className}JobBody>;

export const Enqueue${className}JobInput = Type.Object({
  jobName: Type.String({ minLength: 1, maxLength: 128 }),
  payload: Type.Record(Type.String(), Type.Unknown()),
  maxAttempts: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  pgmqMsgId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
}, { additionalProperties: false });
export type Enqueue${className}JobInput = Static<typeof Enqueue${className}JobInput>;

export const Advance${className}JobInput = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
  status: JobRunStatusSchema,
  progress: Type.Integer({ minimum: 0, maximum: 100 }),
  result: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])),
  errorMessage: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  logEntry: Type.Optional(Type.String()),
  retryable: Type.Optional(Type.Boolean()),
  baseBackoffMs: Type.Optional(Type.Integer({ minimum: 10 })),
}, { additionalProperties: false });
export type Advance${className}JobInput = Static<typeof Advance${className}JobInput>;

export const Cancel${className}JobInput = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
}, { additionalProperties: false });
export type Cancel${className}JobInput = Static<typeof Cancel${className}JobInput>;

export const Replay${className}JobInput = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
}, { additionalProperties: false });
export type Replay${className}JobInput = Static<typeof Replay${className}JobInput>;

export const ProcessDue${className}Response = Type.Object({
  processed: Type.Integer({ minimum: 0 }),
  completed: Type.Integer({ minimum: 0 }),
  retrying: Type.Integer({ minimum: 0 }),
  deadLettered: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
export type ProcessDue${className}Response = Static<typeof ProcessDue${className}Response>;

export const ${className}JobWorkerInput = Type.Object({
  label: Type.String({ minLength: 1, maxLength: 200 }),
  simulateFailure: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type ${className}JobWorkerInput = Static<typeof ${className}JobWorkerInput>;

export const ${className}JobWorkerOutput = Type.Object({
  processedLabel: Type.String(),
  completedAt: Type.String(),
}, { additionalProperties: false });
export type ${className}JobWorkerOutput = Static<typeof ${className}JobWorkerOutput>;

export const ${className}JobDecision = Type.Object({
  outcome: Type.Union([Type.Literal("applied"), Type.Literal("conflict")]),
  run: Type.Union([${className}JobRun, Type.Null()]),
}, { additionalProperties: false });
export type ${className}JobDecision = Static<typeof ${className}JobDecision>;

export const ${className}JobReceipt = Type.Object({
  tenantId: Type.String(),
  actorId: Type.String(),
  command: Type.String(),
  operationId: Type.String(),
  dispatchKey: Type.String(),
  status: Type.Literal("confirmed"),
  audit: Type.Literal("complete"),
  result: ${className}JobDecision,
}, { additionalProperties: false });
export type ${className}JobReceipt = Static<typeof ${className}JobReceipt>;

export interface ${className}JobPort {
  listRuns(context: unknown, jobName?: string): Promise<${className}JobRunListResponse>;
  enqueue(context: unknown, idempotencyKey: string, input: Enqueue${className}JobInput): Promise<${className}JobReceipt>;
  advance(context: unknown, idempotencyKey: string, input: Advance${className}JobInput): Promise<${className}JobReceipt>;
  cancel(context: unknown, idempotencyKey: string, input: Cancel${className}JobInput): Promise<${className}JobReceipt>;
  replay(context: unknown, idempotencyKey: string, input: Replay${className}JobInput): Promise<${className}JobReceipt>;
  processDueRuns(
    context: unknown,
    executor: (run: ${className}JobRun) => Promise<Record<string, unknown>>,
    options?: { readonly now?: Date; readonly limit?: number; readonly baseBackoffMs?: number },
  ): Promise<ProcessDue${className}Response>;
}
`;

    const jobContent = `import { Injectable, Job } from "@supacloud/app/core";
import {
  ${className}JobWorkerInput,
  ${className}JobWorkerOutput,
} from "./${slug}.contracts";

@Injectable({ scope: "job" })
@Job({
  name: ${JSON.stringify(jobWorkerName)},
  mode: "task",
  idempotency: "required",
  timeoutSec: 60,
  maxAttempts: 3,
  input: ${className}JobWorkerInput,
  output: ${className}JobWorkerOutput,
})
export class ${className}JobWorker {
  async run(input: ${className}JobWorkerInput): Promise<${className}JobWorkerOutput> {
    if (input.simulateFailure) {
      throw new Error(\`Simulated worker failure for \${input.label}\`);
    }
    return {
      processedLabel: input.label.trim(),
      completedAt: new Date().toISOString(),
    };
  }
}
`;

    const commandsContent = `import { Command, type ModelCommandPrincipal } from "@supacloud/app/core";
import { plaintextCommandInput } from "@supacloud/commands";
import { createTypeBoxTransactionalCommand } from "@supacloud/commands/typebox";
import {
  CommandError,
  type CommandIdentity,
  type CommandStore,
  type DurableCommandReceipt,
} from "@supacloud/contracts";
import {
  Advance${className}JobInput,
  Cancel${className}JobInput,
  Enqueue${className}JobInput,
  Replay${className}JobInput,
  ${className}JobDecision,
  type ${className}JobRun,
} from "./${slug}.contracts";

export interface ${className}JobStore {
  enqueueRun(
    tenantId: string,
    actorId: string,
    input: Enqueue${className}JobInput,
  ): Promise<${className}JobRun>;
  advanceRun(
    tenantId: string,
    actorId: string,
    input: Advance${className}JobInput,
  ): Promise<${className}JobRun | null>;
  cancelRun(
    tenantId: string,
    actorId: string,
    input: Cancel${className}JobInput,
  ): Promise<${className}JobRun | null>;
  replayRun(
    tenantId: string,
    actorId: string,
    input: Replay${className}JobInput,
  ): Promise<${className}JobRun | null>;
}

function canExecuteJobCommand(principal: ModelCommandPrincipal, permission: string): boolean {
  const perms = principal.permissions ?? [];
  return perms.includes("*") || perms.includes(permission);
}

@Command({
  name: ${JSON.stringify(`${slug}.enqueue`)},
  permission: ${JSON.stringify(permission)},
  transaction: "required",
  idempotency: "required",
  audit: ${JSON.stringify(`${slug}.enqueue.completed`)},
})
export class Enqueue${className}Job {
  readonly name = ${JSON.stringify(`${slug}.enqueue`)};
  readonly permission = ${JSON.stringify(permission)};
  readonly auditEvent = ${JSON.stringify(`${slug}.enqueue.completed`)};
  private readonly runner: {
    execute(
      identity: CommandIdentity,
      idempotencyKey: string,
      input: Enqueue${className}JobInput,
    ): Promise<DurableCommandReceipt<${className}JobDecision>>;
  };

  constructor(
    private readonly store: CommandStore<${className}JobStore>,
    private readonly principal: ModelCommandPrincipal,
  ) {
    this.runner = createTypeBoxTransactionalCommand({
      store: this.store,
      name: this.name,
      schemas: { input: Enqueue${className}JobInput, result: ${className}JobDecision },
      inputCodec: plaintextCommandInput,
      authorize: () => (canExecuteJobCommand(this.principal, this.permission) ? "allow" : "deny"),
      audit: {
        event: this.auditEvent,
        details: (input, result) => ({ jobName: input.jobName, id: result.run?.id ?? null }),
      },
      execute: async (tx, input): Promise<${className}JobDecision> => {
        const run = await tx.enqueueRun(this.principal.tenantId, this.principal.id, input);
        return { outcome: "applied", run };
      },
    });
  }

  execute(
    identity: CommandIdentity,
    idempotencyKey: string,
    input: Enqueue${className}JobInput,
  ): Promise<DurableCommandReceipt<${className}JobDecision>> {
    return this.runner.execute(identity, idempotencyKey, input);
  }
}

@Command({
  name: ${JSON.stringify(`${slug}.advance`)},
  permission: ${JSON.stringify(permission)},
  transaction: "required",
  idempotency: "required",
  audit: ${JSON.stringify(`${slug}.advance.completed`)},
})
export class Advance${className}Job {
  readonly name = ${JSON.stringify(`${slug}.advance`)};
  readonly permission = ${JSON.stringify(permission)};
  readonly auditEvent = ${JSON.stringify(`${slug}.advance.completed`)};
  private readonly runner: {
    execute(
      identity: CommandIdentity,
      idempotencyKey: string,
      input: Advance${className}JobInput,
    ): Promise<DurableCommandReceipt<${className}JobDecision>>;
  };

  constructor(
    private readonly store: CommandStore<${className}JobStore>,
    private readonly principal: ModelCommandPrincipal,
  ) {
    this.runner = createTypeBoxTransactionalCommand({
      store: this.store,
      name: this.name,
      schemas: { input: Advance${className}JobInput, result: ${className}JobDecision },
      inputCodec: plaintextCommandInput,
      authorize: () => (canExecuteJobCommand(this.principal, this.permission) ? "allow" : "deny"),
      audit: {
        event: this.auditEvent,
        details: (input, result) => ({ id: input.id, status: input.status, outcome: result.outcome }),
      },
      execute: async (tx, input): Promise<${className}JobDecision> => {
        const run = await tx.advanceRun(this.principal.tenantId, this.principal.id, input);
        return run ? { outcome: "applied", run } : { outcome: "conflict", run: null };
      },
    });
  }

  execute(
    identity: CommandIdentity,
    idempotencyKey: string,
    input: Advance${className}JobInput,
  ): Promise<DurableCommandReceipt<${className}JobDecision>> {
    return this.runner.execute(identity, idempotencyKey, input);
  }
}

@Command({
  name: ${JSON.stringify(`${slug}.cancel`)},
  permission: ${JSON.stringify(permission)},
  transaction: "required",
  idempotency: "required",
  audit: ${JSON.stringify(`${slug}.cancel.completed`)},
})
export class Cancel${className}Job {
  readonly name = ${JSON.stringify(`${slug}.cancel`)};
  readonly permission = ${JSON.stringify(permission)};
  readonly auditEvent = ${JSON.stringify(`${slug}.cancel.completed`)};
  private readonly runner: {
    execute(
      identity: CommandIdentity,
      idempotencyKey: string,
      input: Cancel${className}JobInput,
    ): Promise<DurableCommandReceipt<${className}JobDecision>>;
  };

  constructor(
    private readonly store: CommandStore<${className}JobStore>,
    private readonly principal: ModelCommandPrincipal,
  ) {
    this.runner = createTypeBoxTransactionalCommand({
      store: this.store,
      name: this.name,
      schemas: { input: Cancel${className}JobInput, result: ${className}JobDecision },
      inputCodec: plaintextCommandInput,
      authorize: () => (canExecuteJobCommand(this.principal, this.permission) ? "allow" : "deny"),
      audit: {
        event: this.auditEvent,
        details: (input, result) => ({ id: input.id, outcome: result.outcome }),
      },
      execute: async (tx, input): Promise<${className}JobDecision> => {
        const run = await tx.cancelRun(this.principal.tenantId, this.principal.id, input);
        return run ? { outcome: "applied", run } : { outcome: "conflict", run: null };
      },
    });
  }

  execute(
    identity: CommandIdentity,
    idempotencyKey: string,
    input: Cancel${className}JobInput,
  ): Promise<DurableCommandReceipt<${className}JobDecision>> {
    return this.runner.execute(identity, idempotencyKey, input);
  }
}

@Command({
  name: ${JSON.stringify(`${slug}.replay`)},
  permission: ${JSON.stringify(permission)},
  transaction: "required",
  idempotency: "required",
  audit: ${JSON.stringify(`${slug}.replay.completed`)},
})
export class Replay${className}Job {
  readonly name = ${JSON.stringify(`${slug}.replay`)};
  readonly permission = ${JSON.stringify(permission)};
  readonly auditEvent = ${JSON.stringify(`${slug}.replay.completed`)};
  private readonly runner: {
    execute(
      identity: CommandIdentity,
      idempotencyKey: string,
      input: Replay${className}JobInput,
    ): Promise<DurableCommandReceipt<${className}JobDecision>>;
  };

  constructor(
    private readonly store: CommandStore<${className}JobStore>,
    private readonly principal: ModelCommandPrincipal,
  ) {
    this.runner = createTypeBoxTransactionalCommand({
      store: this.store,
      name: this.name,
      schemas: { input: Replay${className}JobInput, result: ${className}JobDecision },
      inputCodec: plaintextCommandInput,
      authorize: () => (canExecuteJobCommand(this.principal, this.permission) ? "allow" : "deny"),
      audit: {
        event: this.auditEvent,
        details: (input, result) => ({ id: input.id, outcome: result.outcome }),
      },
      execute: async (tx, input): Promise<${className}JobDecision> => {
        const run = await tx.replayRun(this.principal.tenantId, this.principal.id, input);
        return run ? { outcome: "applied", run } : { outcome: "conflict", run: null };
      },
    });
  }

  execute(
    identity: CommandIdentity,
    idempotencyKey: string,
    input: Replay${className}JobInput,
  ): Promise<DurableCommandReceipt<${className}JobDecision>> {
    return this.runner.execute(identity, idempotencyKey, input);
  }
}

export function create${className}JobPrincipal(context: unknown): ModelCommandPrincipal {
  if (context === null || typeof context !== "object" || Array.isArray(context)) {
    throw new CommandError("COMMAND_REJECTED");
  }
  let actorId: string = "";
  let tenantId: string = "";
  let permsRaw: unknown;
  for (const [key, value] of Object.entries(context)) {
    if (key === "actorId" && typeof value === "string") actorId = value;
    else if (key === "tenantId" && typeof value === "string") tenantId = value;
    else if (key === "permissions") permsRaw = value;
  }
  if (!actorId || !tenantId) {
    throw new CommandError("COMMAND_REJECTED");
  }
  const permissions = Array.isArray(permsRaw)
    ? permsRaw.filter((entry: unknown): entry is string => typeof entry === "string")
    : [];
  return { id: actorId, tenantId, permissions };
}
`;

    const moduleContent = `import { Effect } from "effect";
import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Injectable,
  InjectionToken,
  Module,
  Optional,
  Param,
  Post,
  REQUEST_CONTEXT,
  STANDARD_GOVERNANCE_ERRORS,
  mapGovernanceError,
  type StandardGovernanceError,
} from "@supacloud/app/core";
import {
  Advance${className}Job,
  Cancel${className}Job,
  Enqueue${className}Job,
  Replay${className}Job,
} from "./${slug}.commands";
import {
  Enqueue${className}JobBody,
  ProcessDue${className}Response,
  ${className}JobKeyHeaders,
  ${className}JobParams,
  ${className}JobReceipt,
  ${className}JobRunListResponse,
  ${className}JobWorkerInput,
  type ${className}JobPort,
} from "./${slug}.contracts";
import { ${className}JobWorker } from "./${slug}.job";

export const ${constPrefix}_PORT = new InjectionToken<${className}JobPort>(${JSON.stringify(`${slug}.port`)});

@Injectable({ scope: "request" })
@Controller(${JSON.stringify(`/${slug}`)})
export class ${className}Controller {
  constructor(
    @Optional() @Inject(${constPrefix}_PORT) private readonly port: ${className}JobPort | null,
    @Inject(REQUEST_CONTEXT) private readonly context: unknown,
  ) {}

  @Get("/", {
    permission: ${JSON.stringify(readPermission)},
    tags: [${JSON.stringify(`${slug}.list`)}],
    responses: { 200: ${className}JobRunListResponse },
    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },
  })
  list(): Effect.Effect<${className}JobRunListResponse, StandardGovernanceError, never> {
    const port = this.port;
    if (!port) return Effect.fail({ _tag: "COMMAND_UNAVAILABLE" });
    return Effect.tryPromise({ try: () => port.listRuns(this.context), catch: mapGovernanceError });
  }

  @Post("/", {
    permission: ${JSON.stringify(permission)},
    body: Enqueue${className}JobBody,
    headers: ${className}JobKeyHeaders,
    idempotency: "required",
    invalidateTags: [${JSON.stringify(`${slug}.list`)}],
    responses: { 200: ${className}JobReceipt },
    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },
  })
  enqueue(
    @Body() body: Enqueue${className}JobBody,
    @Headers("idempotency-key") key: string,
  ): Effect.Effect<${className}JobReceipt, StandardGovernanceError, never> {
    const port = this.port;
    if (!port) return Effect.fail({ _tag: "COMMAND_UNAVAILABLE" });
    return Effect.tryPromise({
      try: () => port.enqueue(this.context, key, {
        jobName: ${JSON.stringify(jobWorkerName)},
        payload: body.payload,
        ...(body.maxAttempts !== undefined ? { maxAttempts: body.maxAttempts } : {}),
      }),
      catch: mapGovernanceError,
    });
  }

  @Post("/:id/run", {
    permission: ${JSON.stringify(permission)},
    params: ${className}JobParams,
    body: ${className}JobWorkerInput,
    headers: ${className}JobKeyHeaders,
    idempotency: "required",
    invalidateTags: [${JSON.stringify(`${slug}.list`)}],
    responses: { 200: ${className}JobReceipt },
    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },
  })
  runNow(
    @Param("id") id: string,
    @Body() body: ${className}JobWorkerInput,
    @Headers("idempotency-key") key: string,
  ): Effect.Effect<${className}JobReceipt, StandardGovernanceError, never> {
    const port = this.port;
    if (!port) return Effect.fail({ _tag: "COMMAND_UNAVAILABLE" });
    return Effect.tryPromise({
      try: async () => {
        const worker = new ${className}JobWorker();
        try {
          const output = await worker.run(body);
          return await port.advance(this.context, key, {
            id,
            status: "completed",
            progress: 100,
            result: output,
            errorMessage: null,
          });
        } catch (err) {
          return await port.advance(this.context, key, {
            id,
            status: "failed",
            progress: 0,
            errorMessage: err instanceof Error ? err.message : String(err),
            retryable: true,
          });
        }
      },
      catch: mapGovernanceError,
    });
  }

  @Post("/:id/cancel", {
    permission: ${JSON.stringify(permission)},
    params: ${className}JobParams,
    headers: ${className}JobKeyHeaders,
    idempotency: "required",
    invalidateTags: [${JSON.stringify(`${slug}.list`)}],
    responses: { 200: ${className}JobReceipt },
    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },
  })
  cancel(
    @Param("id") id: string,
    @Headers("idempotency-key") key: string,
  ): Effect.Effect<${className}JobReceipt, StandardGovernanceError, never> {
    const port = this.port;
    if (!port) return Effect.fail({ _tag: "COMMAND_UNAVAILABLE" });
    return Effect.tryPromise({
      try: () => port.cancel(this.context, key, { id }),
      catch: mapGovernanceError,
    });
  }

  @Post("/:id/replay", {
    permission: ${JSON.stringify(permission)},
    params: ${className}JobParams,
    headers: ${className}JobKeyHeaders,
    idempotency: "required",
    invalidateTags: [${JSON.stringify(`${slug}.list`)}],
    responses: { 200: ${className}JobReceipt },
    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },
  })
  replay(
    @Param("id") id: string,
    @Headers("idempotency-key") key: string,
  ): Effect.Effect<${className}JobReceipt, StandardGovernanceError, never> {
    const port = this.port;
    if (!port) return Effect.fail({ _tag: "COMMAND_UNAVAILABLE" });
    return Effect.tryPromise({
      try: () => port.replay(this.context, key, { id }),
      catch: mapGovernanceError,
    });
  }

  @Post("/process-due", {
    permission: ${JSON.stringify(permission)},
    headers: ${className}JobKeyHeaders,
    idempotency: "required",
    invalidateTags: [${JSON.stringify(`${slug}.list`)}],
    responses: { 200: ProcessDue${className}Response },
    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },
  })
  processDue(
    @Headers("idempotency-key") _key: string,
  ): Effect.Effect<ProcessDue${className}Response, StandardGovernanceError, never> {
    const port = this.port;
    if (!port) return Effect.fail({ _tag: "COMMAND_UNAVAILABLE" });
    return Effect.tryPromise({
      try: () => port.processDueRuns(this.context, async (run) => {
        const worker = new ${className}JobWorker();
        return worker.run({
          label: String(run.payload["label"] ?? "task"),
          ...(run.payload["simulateFailure"] === true ? { simulateFailure: true } : {}),
        });
      }),
      catch: mapGovernanceError,
    });
  }
}

@Module({
  name: ${JSON.stringify(slug)},
  tags: ["type:feature"],
  controllers: [${className}Controller],
  commands: [Enqueue${className}Job, Advance${className}Job, Cancel${className}Job, Replay${className}Job],
  jobs: [${className}JobWorker],
})
export class ${className}Module {}
`;

    const testContent = `import { describe, expect, test } from "bun:test";
import type { ModelCommandPrincipal } from "@supacloud/app/core";
import type { CommandStore, CommandStoreSession, OperationReference, StoredCommand } from "@supacloud/contracts";
import {
  Advance${className}Job,
  Cancel${className}Job,
  Enqueue${className}Job,
  Replay${className}Job,
  type ${className}JobStore,
} from "./${slug}.commands";
import type { ${className}JobRun } from "./${slug}.contracts";
import { ${className}JobWorker } from "./${slug}.job";

function createTestJobStore(): CommandStore<${className}JobStore> {
  const runs = new Map<string, ${className}JobRun>();
  const ledger = new Map<string, StoredCommand>();
  const refKey = (ref: OperationReference) => JSON.stringify([ref.tenantId, ref.actorId, ref.command, ref.operationId]);

  const tx: ${className}JobStore = {
    async enqueueRun(tenantId, _actorId, input) {
      const id = "job-" + String(runs.size + 1);
      const now = new Date().toISOString();
      const row: ${className}JobRun = {
        id,
        tenantId,
        jobName: input.jobName,
        status: "queued",
        progress: 0,
        payload: { ...input.payload },
        result: null,
        errorMessage: null,
        attempts: 0,
        maxAttempts: input.maxAttempts ?? 3,
        nextRunAt: null,
        pgmqMsgId: input.pgmqMsgId ?? null,
        logs: ["enqueued"],
        createdAt: now,
        updatedAt: now,
      };
      runs.set(id, row);
      return row;
    },
    async advanceRun(tenantId, _actorId, input) {
      const existing = runs.get(input.id);
      if (!existing || existing.tenantId !== tenantId) return null;
      let nextStatus = input.status;
      let nextAttempts = existing.attempts;
      let nextRunAt: string | null = null;
      if (input.status === "failed" || input.status === "dead_letter") {
        nextAttempts = existing.attempts + 1;
        if (input.status === "failed" && input.retryable !== false && nextAttempts < existing.maxAttempts) {
          nextStatus = "retrying";
          nextRunAt = new Date(Date.now() + 1000 * (2 ** (nextAttempts - 1))).toISOString();
        } else {
          nextStatus = "dead_letter";
        }
      } else if (input.status === "completed") {
        nextAttempts = Math.max(1, existing.attempts + (existing.status === "running" ? 0 : 1));
      }
      const next: ${className}JobRun = {
        ...existing,
        status: nextStatus,
        progress: input.progress,
        result: input.result ?? existing.result,
        errorMessage: input.errorMessage !== undefined ? input.errorMessage : existing.errorMessage,
        attempts: nextAttempts,
        nextRunAt,
        logs: [...existing.logs, input.logEntry ?? nextStatus],
        updatedAt: new Date().toISOString(),
      };
      runs.set(input.id, next);
      return next;
    },
    async cancelRun(tenantId, _actorId, input) {
      const existing = runs.get(input.id);
      if (!existing || existing.tenantId !== tenantId) return null;
      if (existing.status === "completed" || existing.status === "dead_letter" || existing.status === "cancelled") return null;
      const next: ${className}JobRun = { ...existing, status: "cancelled", nextRunAt: null, logs: [...existing.logs, "cancelled"], updatedAt: new Date().toISOString() };
      runs.set(input.id, next);
      return next;
    },
    async replayRun(tenantId, _actorId, input) {
      const existing = runs.get(input.id);
      if (!existing || existing.tenantId !== tenantId) return null;
      if (existing.status !== "failed" && existing.status !== "dead_letter") return null;
      const next: ${className}JobRun = {
        ...existing,
        status: "queued",
        progress: 0,
        attempts: 0,
        errorMessage: null,
        nextRunAt: null,
        logs: [...existing.logs, "replayed from dlq"],
        updatedAt: new Date().toISOString(),
      };
      runs.set(input.id, next);
      return next;
    },
  };

  return {
    async transaction<T>(run: (session: CommandStoreSession<${className}JobStore>) => Promise<T>): Promise<T> {
      return run({
        transaction: tx,
        async lock() {},
        async read(ref) {
          const prev = ledger.get(refKey(ref));
          return prev ? structuredClone(prev) : null;
        },
        async insert(record) {
          ledger.set(refKey(record.receipt), structuredClone(record));
        },
        async confirm(ref, result) {
          const prev = ledger.get(refKey(ref));
          if (prev) {
            ledger.set(refKey(ref), {
              ...prev,
              receipt: { ...prev.receipt, status: "confirmed", result },
            });
          }
        },
        async markUnknown(ref) {
          const prev = ledger.get(refKey(ref));
          if (prev && prev.receipt.status === "pending") {
            ledger.set(refKey(ref), {
              ...prev,
              receipt: { ...prev.receipt, status: "unknown" },
            });
          }
        },
        async audit() {},
        async completeAudit(ref) {
          const prev = ledger.get(refKey(ref));
          if (prev && prev.receipt.status === "confirmed") {
            ledger.set(refKey(ref), {
              ...prev,
              receipt: { ...prev.receipt, audit: "complete" },
            });
          }
        },
      });
    },
  };
}

function expectConfirmed<T>(receipt: { readonly status: string; readonly result?: T }): T {
  expect(receipt.status).toBe("confirmed");
  if (receipt.status !== "confirmed" || receipt.result === undefined) {
    throw new Error("Expected confirmed receipt");
  }
  return receipt.result;
}

describe(${JSON.stringify(`${className}JobSlice`)}, () => {
  test("enqueues, executes worker, completes, cancels, and enforces permission", async () => {
    const store = createTestJobStore();
    const principal: ModelCommandPrincipal = {
      id: "user-1",
      tenantId: "tenant-a",
      permissions: [${JSON.stringify(permission)}],
    };
    const identity = { tenantId: principal.tenantId, actorId: principal.id };

    const enqueued = await new Enqueue${className}Job(store, principal).execute(identity, "k-1", {
      jobName: ${JSON.stringify(jobWorkerName)},
      payload: { label: "monthly-export" },
    });
    const enqueuedResult = expectConfirmed(enqueued);
    expect(enqueuedResult.run?.status).toBe("queued");
    const runId = enqueuedResult.run!.id;

    const workerOut = await new ${className}JobWorker().run({ label: "monthly-export" });
    expect(workerOut.processedLabel).toBe("monthly-export");

    const completed = await new Advance${className}Job(store, principal).execute(identity, "k-2", {
      id: runId,
      status: "completed",
      progress: 100,
      result: workerOut,
      errorMessage: null,
    });
    expect(expectConfirmed(completed).run?.status).toBe("completed");
    expect(expectConfirmed(completed).run?.progress).toBe(100);

    const second = await new Enqueue${className}Job(store, principal).execute(identity, "k-3", {
      jobName: ${JSON.stringify(jobWorkerName)},
      payload: { label: "cancellable" },
    });
    const cancelled = await new Cancel${className}Job(store, principal).execute(identity, "k-4", {
      id: expectConfirmed(second).run!.id,
    });
    expect(expectConfirmed(cancelled).run?.status).toBe("cancelled");

    const retryableJob = await new Enqueue${className}Job(store, principal).execute(identity, "k-5", {
      jobName: ${JSON.stringify(jobWorkerName)},
      payload: { label: "dlq-check" },
      maxAttempts: 2,
    });
    const retryRunId = expectConfirmed(retryableJob).run!.id;
    const retried = await new Advance${className}Job(store, principal).execute(identity, "k-6", {
      id: retryRunId,
      status: "failed",
      progress: 0,
      errorMessage: "temporary timeout",
      retryable: true,
    });
    expect(expectConfirmed(retried).run?.status).toBe("retrying");
    expect(expectConfirmed(retried).run?.attempts).toBe(1);

    const dlq = await new Advance${className}Job(store, principal).execute(identity, "k-7", {
      id: retryRunId,
      status: "failed",
      progress: 0,
      errorMessage: "persistent failure",
      retryable: true,
    });
    expect(expectConfirmed(dlq).run?.status).toBe("dead_letter");
    expect(expectConfirmed(dlq).run?.attempts).toBe(2);

    const replayed = await new Replay${className}Job(store, principal).execute(identity, "k-8", {
      id: retryRunId,
    });
    expect(expectConfirmed(replayed).run?.status).toBe("queued");
    expect(expectConfirmed(replayed).run?.attempts).toBe(0);

    const deniedPrincipal: ModelCommandPrincipal = { id: "u2", tenantId: "tenant-a", permissions: [] };
    await expect(
      new Enqueue${className}Job(store, deniedPrincipal).execute(
        { tenantId: "tenant-a", actorId: "u2" },
        "k-denied",
        { jobName: ${JSON.stringify(jobWorkerName)}, payload: { label: "blocked" } },
      ),
    ).rejects.toMatchObject({ code: "COMMAND_REJECTED" });
  });
});
`;

    const migrationSql = `-- Candidate background job runs table with tenant RLS (review before moving to supabase/migrations/)
create table if not exists "public"."background_job_runs" (
  "id" text not null primary key,
  "tenant_id" text not null,
  "job_name" text not null,
  "status" text not null default 'queued',
  "progress" integer not null default 0,
  "payload" jsonb not null default '{}'::jsonb,
  "result" jsonb,
  "error_message" text,
  "attempts" integer not null default 0,
  "max_attempts" integer not null default 3,
  "next_run_at" timestamptz,
  "pgmq_msg_id" text,
  "logs" jsonb not null default '[]'::jsonb,
  "created_at" timestamptz not null default now(),
  "updated_at" timestamptz not null default now()
);

create index if not exists "idx_background_job_runs_tenant_id" on "public"."background_job_runs" ("tenant_id");
create index if not exists "idx_background_job_runs_job_name" on "public"."background_job_runs" ("job_name");
create index if not exists "idx_background_job_runs_due" on "public"."background_job_runs" ("status", "next_run_at");

do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'pgmq') then
    perform pgmq.create('supacloud_jobs');
  end if;
end
$$;

alter table "public"."background_job_runs" enable row level security;
alter table "public"."background_job_runs" force row level security;

drop policy if exists "background_job_runs_select" on "public"."background_job_runs";
create policy "background_job_runs_select" on "public"."background_job_runs"
  for select to authenticated
  using (
    "tenant_id" = coalesce(auth.jwt() ->> 'tenant_id', auth.jwt() -> 'app_metadata' ->> 'tenant_id', nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'tenantId')
  );

drop policy if exists "background_job_runs_manage" on "public"."background_job_runs";
create policy "background_job_runs_manage" on "public"."background_job_runs"
  for all to authenticated
  using (
    "tenant_id" = coalesce(auth.jwt() ->> 'tenant_id', auth.jwt() -> 'app_metadata' ->> 'tenant_id', nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'tenantId')
  )
  with check (
    "tenant_id" = coalesce(auth.jwt() ->> 'tenant_id', auth.jwt() -> 'app_metadata' ->> 'tenant_id', nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'tenantId')
  );

grant select, insert, update, delete on "public"."background_job_runs" to authenticated;
`;

    const modulePath = join(dir, slug, `${slug}.module.ts`).replaceAll("\\", "/");
    const migrationCandidatePath = "db/migration-candidates/background_job_runs.sql";
    const files: JobSliceScaffoldFile[] = [
        { path: join(dir, slug, `${slug}.contracts.ts`).replaceAll("\\", "/"), content: contractsContent },
        { path: join(dir, slug, `${slug}.job.ts`).replaceAll("\\", "/"), content: jobContent },
        { path: join(dir, slug, `${slug}.commands.ts`).replaceAll("\\", "/"), content: commandsContent },
        { path: modulePath, content: moduleContent },
        { path: join(dir, slug, `${slug}.test.ts`).replaceAll("\\", "/"), content: testContent },
        { path: migrationCandidatePath, content: migrationSql },
    ];

    let frontendPanelPath: string | undefined;
    if (resolvedFrontend !== "none") {
        const ext = resolvedFrontend === "react" ? "tsx" : resolvedFrontend;
        const panelRel = `web/src/features/${slug}/${className}Panel.${ext}`;
        const panelSource = resolvedFrontend === "react"
            ? buildJobPanelReact({ slug, className, controllerKey })
            : resolvedFrontend === "vue"
                ? buildJobPanelVue({ slug, className, controllerKey })
                : buildJobPanelSvelte({ slug, className, controllerKey });
        const panelTestSource = `import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

describe(${JSON.stringify(`${className}Panel`)}, () => {
  const source = readFileSync(resolve(import.meta.dir, ${JSON.stringify(`${className}Panel.${ext}`)}), "utf8");

  test("exposes job enqueue, worker run, progress, and cancel hooks", () => {
    expect(source).toContain('data-testid="job-panel"');
    expect(source).toContain('data-testid="job-enqueue-form"');
    expect(source).toContain('data-testid="job-payload-input"');
    expect(source).toContain('data-testid="job-enqueue-submit"');
    expect(source).toContain('data-testid="job-empty-state"');
    expect(source).toContain('data-testid="job-process-due-btn"');
    expect(source).toContain('data-testid="job-replay-btn"');
    expect(source).toContain('data-testid="job-row-logs"');
    expect(source).toContain("statusBadgeClass");
  });
});
`;
        frontendPanelPath = panelRel;
        files.push(
            { path: panelRel, content: panelSource },
            { path: `web/src/features/${slug}/${className}Panel.test.ts`, content: panelTestSource },
        );
    }

    return {
        slug,
        className,
        modelSchema: "public",
        modelTable: "background_job_runs",
        modulePath,
        moduleSymbol: `${className}Module`,
        migrationCandidatePath,
        ...(frontendPanelPath ? { frontendPanelPath } : {}),
        files,
    };
}
