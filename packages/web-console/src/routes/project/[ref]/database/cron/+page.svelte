<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormTextArea from "@svadmin/ui/components/pro-form/ProFormTextArea.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { CalendarClock, CheckCircle2, Loader2, Plus, Trash2, X, XCircle } from "lucide-svelte";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import type { FieldDefinition } from "@svadmin/core";

  interface CronJob {
    jobid: number;
    schedule: string;
    command: string;
    nodename: string;
    nodeport: number;
    database: string;
    username: string;
    active: boolean;
    jobname: string;
  }

  interface CronRun {
    runid: number;
    jobid: number;
    job_pid: number;
    database: string;
    username: string;
    command: string;
    status: string;
    return_message: string;
    start_time: string;
    end_time: string;
  }

  const queryClient = useQueryClient();
  let showAdd = $state(false);
  let actionError = $state<string | null>(null);
  let newName = $state("");
  let newSchedule = $state("* * * * *");
  let newCommand = $state("VACUUM analyze;");

  const projectRef = $derived(page.params.ref);
  const CRON_EXTENSION_SQL = "SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') AS installed;";
  const JOBS_SQL = "SELECT jobid, schedule, command, nodename, nodeport, database, username, active, jobname FROM cron.job ORDER BY jobid;";
  const RUNS_SQL = "SELECT runid, jobid, job_pid, database, username, command, status, return_message, start_time, end_time FROM cron.job_run_details ORDER BY start_time DESC LIMIT 50;";

  const cronQuery = createQuery(() => ({
    queryKey: ["database_cron", projectRef],
    queryFn: async () => {
      const extensionRes = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: CRON_EXTENSION_SQL, mode: "read" }),
      });
      const extensionData = await extensionRes.json();
      if (!extensionRes.ok || extensionData.error) {
        return { jobs: [] as CronJob[], runs: [] as CronRun[], unavailable: String(extensionData.message || extensionData.error || $t("CronJobs.status_unavailable")) };
      }
      if (!extensionData.rows?.[0]?.installed) {
        return { jobs: [] as CronJob[], runs: [] as CronRun[], unavailable: $t("CronJobs.not_installed") };
      }

      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: JOBS_SQL, mode: "read" }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.message || data.error);
      const jobs = (data.rows || []) as CronJob[];

      let runs: CronRun[] = [];
      try {
        const res2 = await apiClient(`/v1/projects/${projectRef}/database/query`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sql: RUNS_SQL, mode: "read" }),
        });
        const data2 = await res2.json();
        if (!data2.error) runs = (data2.rows || []) as CronRun[];
      } catch {
        // Run history table may be inaccessible
      }
      return { jobs, runs, unavailable: null as string | null };
    },
  }));

  const jobs = $derived(cronQuery.data?.jobs || []);
  const runs = $derived(cronQuery.data?.runs || []);
  const isLoading = $derived(cronQuery.isPending);
  const error = $derived(cronQuery.error?.message || null);
  const unavailableMsg = $derived(cronQuery.data?.unavailable || null);

  const jobFields = $derived<FieldDefinition[]>([
    { key: "jobid", label: "ID", type: "number", sortable: true },
    { key: "jobname", label: $t("CronJobs.name"), type: "text", sortable: true },
    { key: "schedule", label: $t("CronJobs.schedule"), type: "code" },
    { key: "command", label: $t("CronJobs.command"), type: "code" },
    { key: "database", label: $t("CronJobs.database"), type: "code" },
    { key: "active", label: $t("CronJobs.active"), type: "boolean" },
  ]);

  const runFields = $derived<FieldDefinition[]>([
    { key: "jobid", label: "Job ID", type: "number" },
    { key: "command", label: $t("CronJobs.command"), type: "code" },
    { key: "status", label: $t("CronJobs.status"), type: "text" },
    { key: "start_time", label: "Start", type: "text" },
    { key: "return_message", label: "Message", type: "text" },
  ]);

  const createJobMutation = createMutation(() => ({
    mutationFn: async () => {
      const sql = `SELECT cron.schedule('${newName.replace(/'/g, "''")}', '${newSchedule.replace(/'/g, "''")}', '${newCommand.replace(/'/g, "''")}');`;
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql, mode: "migration" }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.message || data.error);
      return data;
    },
    onSuccess: () => {
      showAdd = false;
      newName = "";
      newSchedule = "* * * * *";
      newCommand = "";
      queryClient.invalidateQueries({ queryKey: ["database_cron", projectRef] });
    },
    onError: (err: unknown) => {
      actionError = (err instanceof Error ? err.message : String(err)) || $t("CronJobs.create_failed");
    },
  }));

  function createJob() {
    if (!newName || !newSchedule || !newCommand) {
      actionError = $t("CronJobs.required_fields");
      return;
    }
    actionError = null;
    createJobMutation.mutate();
  }

  const deleteJobMutation = createMutation(() => ({
    mutationFn: async (jobId: number) => {
      const sql = `SELECT cron.unschedule(${jobId});`;
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql, mode: "migration" }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.message || data.error);
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["database_cron", projectRef] });
    },
    onError: (err: unknown) => {
      alert($t("CronJobs.unschedule_failed", { values: { message: err instanceof Error ? err.message : String(err) } }));
    },
  }));

  function deleteJob(jobId: number, jobName: string) {
    if (!confirm($t("CronJobs.unschedule_confirm", { values: { name: jobName, id: jobId } }))) return;
    deleteJobMutation.mutate(jobId);
  }

  function formatTime(ts: string): string {
    try { return new Date(ts).toLocaleString(); } catch { return ts; }
  }
</script>

{#snippet activeCell({ value }: { value: unknown; record: Record<string, unknown> })}
    {#if value}
      <CheckCircle2 size={14} class="text-primary" />
    {:else}
      <XCircle size={14} class="text-muted-foreground/40" />
    {/if}
  {/snippet}

{#snippet jobActions({ record }: { record: Record<string, unknown>; id: string | number })}
    <Button
      variant="ghost"
      size="icon-sm"
      type="button"
      onclick={() => deleteJob(Number(record.jobid), String(record.jobname ?? ""))}
      title={$t("CronJobs.unschedule")}
    >
      <Trash2 size={13} class="text-destructive" />
    </Button>
  {/snippet}

{#snippet cronEmpty()}
    <div class="flex flex-col items-center justify-center gap-3 py-16 text-muted-foreground">
      <CalendarClock size={40} class="opacity-25" />
      <p class="text-sm">{unavailableMsg || $t("CronJobs.empty")}</p>
    </div>
  {/snippet}

{#snippet runStatusCell({ value }: { value: unknown; record: Record<string, unknown> })}
      <StatusBadge status={value === "succeeded" ? "success" : "danger"} label={String(value ?? "")} />
    {/snippet}

{#snippet runTimeCell({ value }: { value: unknown; record: Record<string, unknown> })}
      <span class="text-xs text-muted-foreground">{formatTime(String(value ?? ""))}</span>
    {/snippet}

<PagePattern
  kind="list"
  title={$t("CronJobs.title")}
  description={$t("CronJobs.subtitle")}
  state={isLoading && jobs.length === 0 ? "loading" : error ? "error" : "ready"}
  stateTitle={$t("CronJobs.loading")}
  stateDescription={error ?? undefined}
>
  {#snippet actions()}
    <StatusBadge status="info" label={$t("CronJobs.job_count", { values: { count: jobs.length } })} />
    <Button type="button" size="sm" onclick={() => { showAdd = !showAdd; }} disabled={Boolean(unavailableMsg)}>
      {#if showAdd}<X size={14} />{:else}<Plus size={14} />{/if}
      {showAdd ? $t("Common.cancel") : $t("CronJobs.new_job")}
    </Button>
  {/snippet}

  {#if unavailableMsg}
    <FeedbackNotice tone="warning" message={unavailableMsg} />
  {/if}

  {#if showAdd}
    <DataPanel title={$t("CronJobs.create_panel_title")}>
      {#if actionError}
        <div class="mb-3">
          <FeedbackNotice tone="danger" message={actionError} />
        </div>
      {/if}
      <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={createJob}>
        <ProFormText
          name="jobname"
          label={$t("CronJobs.name_unique_label")}
          bind:value={newName}
          placeholder="nightly_vacuum"
          required={true}
          colProps={{ span: 12 }}
        />
        <ProFormText
          name="schedule"
          label={$t("CronJobs.cron_expression_label")}
          bind:value={newSchedule}
          placeholder="* * * * *"
          required={true}
          colProps={{ span: 12 }}
        />
        <ProFormTextArea
          name="command"
          label={$t("CronJobs.command_sql_label")}
          bind:value={newCommand}
          placeholder="VACUUM ANALYZE;"
          rows={3}
          required={true}
          colProps={{ span: 24 }}
        />
        <div class="col-span-full flex justify-end gap-2 pt-2">
          <Button variant="outline" type="button" size="sm" onclick={() => { showAdd = false; }}>{$t("Common.cancel")}</Button>
          <Button type="submit" size="sm" disabled={createJobMutation.isPending || !newName || !newCommand}>
            {#if createJobMutation.isPending}<Loader2 size={12} class="animate-spin" />{/if}
            {$t("CronJobs.confirm_schedule")}
          </Button>
        </div>
      </ProForm>
    </DataPanel>
  {/if}




  <AutoTable
    resourceName="database-cron-jobs"
    primaryKey="jobid"
    fieldDefs={jobFields}
    dataSource={jobs as unknown as Record<string, unknown>[]}
    selectable={false}
    syncWithLocation={false}
    title={`${$t("CronJobs.title")} (${jobs.length})`}
    pagination={false}
    columns={{ active: activeCell }}
    rowActions={jobActions}
    emptyState={cronEmpty}
  />

  {#if runs.length > 0}

    <AutoTable
      resourceName="database-cron-runs"
      primaryKey="runid"
      fieldDefs={runFields}
      dataSource={runs as unknown as Record<string, unknown>[]}
      selectable={false}
      syncWithLocation={false}
      title={`${$t("CronJobs.last_run")} (${runs.length})`}
      pagination={{ pageSize: 15, hideOnSinglePage: true }}
      columns={{ status: runStatusCell, start_time: runTimeCell }}
    />
  {/if}
</PagePattern>
