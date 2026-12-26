<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Loader2, Play, RefreshCw } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import type { FieldDefinition } from "@svadmin/core";

  interface Schedule {
    id: string;
    name: string;
    slug: string;
    cron: string;
    method: "GET" | "POST";
    enabled: boolean;
    updated_at: string;
  }
  interface Run {
    id: string;
    scheduled_for: string;
    status: string;
    attempt: number;
    max_attempts: number;
    http_status: number | null;
    error: string | null;
    started_at: string | null;
    finished_at: string | null;
    created_at: string;
  }

  const projectRef = $derived(page.params.ref);
  let schedules = $state<Schedule[]>([]);
  let selectedId = $state<string | null>(null);
  let runs = $state<Run[]>([]);
  let loading = $state(false);
  let runsLoading = $state(false);
  let triggering = $state(false);
  let error = $state("");
  let runsError = $state("");

  const selected = $derived(schedules.find((schedule) => schedule.id === selectedId) ?? null);

  const runFields = $derived<FieldDefinition[]>([
    { key: "scheduled_for", label: $t("ScheduledFunctions.scheduled_for"), type: "code" },
    { key: "status", label: $t("ScheduledFunctions.status"), type: "text" },
    { key: "attempt", label: $t("ScheduledFunctions.attempt"), type: "text" },
    { key: "http_status", label: "HTTP", type: "code" },
    { key: "started_at", label: $t("ScheduledFunctions.started"), type: "text" },
    { key: "finished_at", label: $t("ScheduledFunctions.finished"), type: "text" },
    { key: "error", label: $t("ScheduledFunctions.error"), type: "text" },
  ]);

  function statusTone(status: string): "success" | "danger" | "warning" | "info" | "neutral" {
    if (status === "succeeded") return "success";
    if (status === "dead_lettered") return "danger";
    if (status === "retry_scheduled") return "warning";
    if (status === "running") return "info";
    return "neutral";
  }

  function formatTime(value: string | null): string {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
  }

  async function loadSchedules() {
    if (!projectRef) return;
    loading = true;
    error = "";
    try {
      const response = await apiClient(`/v1/projects/${projectRef}/scheduled-functions`);
      const payload = (await response.json()) as { schedules?: Schedule[]; error?: string };
      if (!response.ok) throw new Error(payload.error || $t("ScheduledFunctions.load_failed"));
      schedules = payload.schedules ?? [];
      if (!selectedId || !schedules.some((schedule) => schedule.id === selectedId)) {
        selectedId = schedules[0]?.id ?? null;
      }
      await loadRuns();
    } catch (cause) {
      schedules = [];
      error = cause instanceof Error ? cause.message : $t("ScheduledFunctions.load_failed");
    } finally {
      loading = false;
    }
  }

  async function loadRuns() {
    if (!projectRef || !selectedId) {
      runs = [];
      return;
    }
    runsLoading = true;
    runsError = "";
    try {
      const response = await apiClient(`/v1/projects/${projectRef}/scheduled-functions/${selectedId}/runs?limit=50`);
      const payload = (await response.json()) as { runs?: Run[]; error?: string };
      if (!response.ok) throw new Error(payload.error || $t("ScheduledFunctions.runs_failed"));
      runs = payload.runs ?? [];
    } catch (cause) {
      runs = [];
      runsError = cause instanceof Error ? cause.message : $t("ScheduledFunctions.runs_failed");
    } finally {
      runsLoading = false;
    }
  }

  async function selectSchedule(id: string) {
    selectedId = id;
    await loadRuns();
  }

  async function runNow() {
    if (!projectRef || !selectedId) return;
    triggering = true;
    runsError = "";
    try {
      const response = await apiClient(`/v1/projects/${projectRef}/scheduled-functions/${selectedId}/trigger`, {
        method: "POST",
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(payload.error || $t("ScheduledFunctions.trigger_failed"));
      await loadRuns();
    } catch (cause) {
      runsError = cause instanceof Error ? cause.message : $t("ScheduledFunctions.trigger_failed");
    } finally {
      triggering = false;
    }
  }

  $effect(() => {
    void projectRef;
    void loadSchedules();
  });
</script>

<svelte:head>
  <title>{$t("ScheduledFunctions.title")} | SupaCloud</title>
</svelte:head>

{#snippet timeCell({ value }: { value: unknown; record: Record<string, unknown> })}
  <span class="whitespace-nowrap font-mono text-xs text-muted-foreground">
    {formatTime(typeof value === "string" ? value : null)}
  </span>
{/snippet}

{#snippet statusCell({ value }: { value: unknown; record: Record<string, unknown> })}
  <StatusBadge status={statusTone(String(value ?? ""))} label={String(value ?? "")} />
{/snippet}

{#snippet attemptCell({ record }: { value: unknown; record: Record<string, unknown> })}
  <span class="font-mono text-xs">{String(record.attempt ?? 0)}/{String(record.max_attempts ?? 0)}</span>
{/snippet}

{#snippet httpCell({ value }: { value: unknown; record: Record<string, unknown> })}
  <span class="font-mono text-xs">{value ?? "—"}</span>
{/snippet}

{#snippet errorCell({ value }: { value: unknown; record: Record<string, unknown> })}
  <span class="block max-w-xs truncate text-xs text-destructive" title={String(value ?? "")}>
    {value ? String(value) : "—"}
  </span>
{/snippet}

{#snippet runsEmpty()}
  <p class="px-4 py-12 text-center text-xs text-muted-foreground">{$t("ScheduledFunctions.no_runs")}</p>
{/snippet}

<PagePattern
  kind="list"
  eyebrow={$t("ScheduledFunctions.eyebrow")}
  title={$t("ScheduledFunctions.title")}
  description={$t("ScheduledFunctions.subtitle")}
>
  {#snippet actions()}
    <Button variant="outline" type="button" size="sm" onclick={loadSchedules} disabled={loading}>
      {#if loading}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<RefreshCw class="h-3.5 w-3.5" />{/if}
      {$t("ScheduledFunctions.refresh")}
    </Button>
  {/snippet}

  {#if error}
    <FeedbackNotice tone="danger" message={error} />
  {/if}

  <div class="grid gap-5 lg:grid-cols-[20rem_minmax(0,1fr)]">
    <DataPanel title={$t("ScheduledFunctions.schedules")} padding="none">
      {#if loading && schedules.length === 0}
        <div class="flex justify-center py-10"><Loader2 class="h-5 w-5 animate-spin text-muted-foreground" /></div>
      {:else if schedules.length === 0}
        <p class="px-4 py-8 text-center text-xs text-muted-foreground">{$t("ScheduledFunctions.no_schedules")}</p>
      {:else}
        <ul class="divide-y">
          {#each schedules as schedule (schedule.id)}
            <li>
              <button
                type="button"
                onclick={() => void selectSchedule(schedule.id)}
                class="w-full px-4 py-3 text-left transition-colors hover:bg-muted/40 {selectedId === schedule.id ? 'bg-primary/5' : ''}"
              >
                <div class="flex items-center justify-between gap-2">
                  <span class="truncate text-sm font-medium">{schedule.name}</span>
                  <StatusBadge
                    status={schedule.enabled ? "success" : "neutral"}
                    label={schedule.enabled ? $t("ScheduledFunctions.enabled") : $t("ScheduledFunctions.disabled")}
                  />
                </div>
                <div class="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                  <span class="font-mono">{schedule.cron}</span>
                  <span>·</span>
                  <span class="font-mono">{schedule.method} {schedule.slug}</span>
                </div>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </DataPanel>

    <section class="space-y-4">
      {#if selected}
        <DataPanel title={selected.name}>
          {#snippet actions()}
            <Button type="button" size="sm" onclick={runNow} disabled={triggering || !selected.enabled}>
              {#if triggering}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Play class="h-3.5 w-3.5" />{/if}
              {$t("ScheduledFunctions.run_now")}
            </Button>
          {/snippet}
          <p class="font-mono text-xs text-muted-foreground">{selected.cron} · {selected.method} {selected.slug}</p>
        </DataPanel>

        {#if runsError}
          <FeedbackNotice tone="danger" message={runsError} />
        {/if}

        <AutoTable
          resourceName="scheduled-function-runs"
          primaryKey="id"
          fieldDefs={runFields}
          dataSource={runs as unknown as Record<string, unknown>[]}
          selectable={false}
          syncWithLocation={false}
          title={$t("ScheduledFunctions.runs")}
          pagination={{ pageSize: 20, hideOnSinglePage: true }}
          columns={{
            scheduled_for: timeCell,
            status: statusCell,
            attempt: attemptCell,
            http_status: httpCell,
            started_at: timeCell,
            finished_at: timeCell,
            error: errorCell,
          }}
          emptyState={runsEmpty}
        >
          {#snippet headerActions()}
            <Button variant="outline" type="button" size="sm" onclick={loadRuns} disabled={runsLoading}>
              {#if runsLoading}<Loader2 class="h-3 w-3 animate-spin" />{:else}<RefreshCw class="h-3 w-3" />{/if}
              {$t("ScheduledFunctions.refresh")}
            </Button>
          {/snippet}
        </AutoTable>
      {:else}
        <DataPanel>
          <p class="py-8 text-center text-sm text-muted-foreground">{$t("ScheduledFunctions.select_hint")}</p>
        </DataPanel>
      {/if}
    </section>
  </div>
</PagePattern>
