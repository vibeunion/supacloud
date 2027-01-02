<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormGroup from "@svadmin/ui/components/ProFormGroup.svelte";
  import ProFormSelect from "@svadmin/ui/components/pro-form/ProFormSelect.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import {
    BackupInventoryError,
    isBackupServiceUnavailable,
    toPhysicalBackupViewModel,
    type PhysicalBackupRecord,
  } from "$lib/physical-backup";
  import type { BaseRecord, FieldDefinition } from "@svadmin/core";
  import { t } from "svelte-i18n";
  import { Calendar, Loader2, Play, RefreshCw, RotateCcw } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";

  type BackupRow = ReturnType<typeof toPhysicalBackupViewModel> & BaseRecord;
  type ProjectOption = { value: string; label: string };

  let selectedScope = $state("platform");

  const projectsQuery = createQuery(() => ({
    queryKey: ["platform-backup-projects"],
    queryFn: async (): Promise<ProjectOption[]> => {
      const response = await apiClient("/v1/projects");
      if (!response.ok) return [];
      const payload: unknown = await response.json().catch(() => []);
      const list = Array.isArray(payload)
        ? payload
        : payload && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
          ? (payload as { data: unknown[] }).data
          : [];
      return list.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const rec = entry as { ref?: unknown; name?: unknown };
        if (typeof rec.ref !== "string" || !rec.ref) return [];
        return [{ value: rec.ref, label: typeof rec.name === "string" && rec.name ? `${rec.name} (${rec.ref})` : rec.ref }];
      });
    },
    retry: false,
  }));

  const scopeOptions = $derived<ProjectOption[]>([
    { value: "platform", label: $t("PlatformBackups.scope_platform") },
    ...(projectsQuery.data ?? []),
  ]);

  async function fetchBackupInventory(scope: string): Promise<PhysicalBackupRecord[]> {
    const endpoint =
      scope === "platform"
        ? "/v1/system/backups"
        : `/v1/projects/${encodeURIComponent(scope)}/database/backups`;
    const response = await apiClient(endpoint);
    if (!response.ok) throw new BackupInventoryError(response.status);

    const payload: unknown = await response.json();
    const arr = Array.isArray(payload)
      ? payload
      : payload && typeof payload === "object" && Array.isArray((payload as { backups?: unknown }).backups)
        ? (payload as { backups: unknown[] }).backups
        : null;
    if (!arr) throw new Error($t("PlatformBackups.invalid_response"));
    return arr as PhysicalBackupRecord[];
  }

  const backupHistoryQuery = createQuery(() => ({
    queryKey: ["platform-backup-history", selectedScope],
    queryFn: () => fetchBackupInventory(selectedScope),
    retry: false,
  }));
  const backupRecords = $derived(backupHistoryQuery.data || []);
  const backups = $derived<BackupRow[]>(
    backupRecords.map((item) => ({ ...toPhysicalBackupViewModel(item) }) as BackupRow),
  );
  const backupServiceUnavailable = $derived(isBackupServiceUnavailable(backupHistoryQuery.error));

  let actionMsg: { tone: "info" | "danger"; text: string } | null = $state.raw(null);
  let isCreating = $state(false);
  let backupType = $state("incr");

  let pitrDate = $state("");
  let pitrTime = $state("");
  let isRestoring = $state(false);

  const backupTypes = $derived([
    { value: "full", label: $t("PlatformBackups.full"), desc: $t("PlatformBackups.full_desc") },
    { value: "incr", label: $t("PlatformBackups.incr"), desc: $t("PlatformBackups.incr_desc") },
    { value: "diff", label: $t("PlatformBackups.diff"), desc: $t("PlatformBackups.diff_desc") },
  ]);

  const fieldDefs = $derived<FieldDefinition[]>([
    { key: "label", label: $t("PlatformBackups.label"), type: "code", sortable: true },
    { key: "type", label: $t("PlatformBackups.type"), type: "code", sortable: true },
    { key: "status", label: $t("PlatformBackups.status"), type: "text" },
    { key: "timestamp", label: $t("PlatformBackups.time"), type: "text", sortable: true },
    { key: "size", label: $t("PlatformBackups.size"), type: "code" },
  ]);

  function backupLabel(value: string) {
    return backupTypes.find((item) => item.value === value)?.label || value;
  }

  function backupDesc(value: string) {
    return backupTypes.find((item) => item.value === value)?.desc || "";
  }

  function buildPitrTargetIso() {
    const value = new Date(`${pitrDate}T${pitrTime}`);
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  async function readActionResponse(response: Response): Promise<Record<string, unknown>> {
    const payload: unknown = await response.json().catch(() => ({}));
    return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  }

  function responseMessage(payload: Record<string, unknown>, fallback: string): string {
    return typeof payload.message === "string" && payload.message ? payload.message : fallback;
  }

  function backupHistoryErrorMessage(error: unknown): string {
    if (isBackupServiceUnavailable(error)) return $t("PlatformBackups.service_unavailable");
    if (error instanceof BackupInventoryError) {
      return $t("PlatformBackups.history_request_failed", { values: { status: error.status } });
    }
    return error instanceof Error ? error.message : $t("PlatformBackups.history_request_failed", { values: { status: "?" } });
  }

  async function createBackup() {
    isCreating = true;
    actionMsg = null;
    try {
      const endpoint =
        selectedScope === "platform"
          ? "/v1/system/backups"
          : `/v1/projects/${encodeURIComponent(selectedScope)}/database/backups`;
      const res = await apiClient(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: backupType }),
      });
      const data = await readActionResponse(res);
      if (!res.ok) {
        throw new Error(responseMessage(data, $t("PlatformBackups.backup_failed")));
      }
      actionMsg = {
        tone: "info",
        text: responseMessage(data, `${$t("PlatformBackups.backup_triggered")} (${backupLabel(backupType)})`),
      };
      void backupHistoryQuery.refetch();
    } catch (err: unknown) {
      actionMsg = { tone: "danger", text: err instanceof Error ? err.message : String(err) };
    } finally {
      isCreating = false;
      setTimeout(() => { actionMsg = null; }, 6000);
    }
  }

  async function restorePitr() {
    if (!pitrDate || !pitrTime) {
      actionMsg = { tone: "danger", text: $t("PlatformBackups.choose_datetime") };
      return;
    }
    const target = buildPitrTargetIso();
    if (!target) {
      actionMsg = { tone: "danger", text: $t("PlatformBackups.choose_datetime") };
      return;
    }
    const displayTarget = `${pitrDate} ${pitrTime}`;
    if (!confirm(`${$t("PlatformBackups.restore_confirm", { values: { target: displayTarget } })}\n\n${$t("PlatformBackups.restore_warning")}`)) return;

    isRestoring = true;
    actionMsg = null;
    try {
      const res = await apiClient("/v1/platform/backups/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target, confirmation: `RESTORE_CLUSTER:${target}` }),
      });
      const data = await readActionResponse(res);
      if (!res.ok) {
        throw new Error(responseMessage(data, $t("PlatformBackups.restore_failed")));
      }
      actionMsg = { tone: "info", text: responseMessage(data, $t("PlatformBackups.restore_sent")) };
    } catch (err: unknown) {
      actionMsg = { tone: "danger", text: err instanceof Error ? err.message : String(err) };
    } finally {
      isRestoring = false;
      setTimeout(() => { actionMsg = null; }, 8000);
    }
  }

  function statusTone(status: string): "success" | "warning" | "danger" {
    if (status === "completed" || status === "ok") return "success";
    if (status === "running" || status === "in_progress") return "warning";
    return "danger";
  }
</script>

{#snippet labelCell({ record }: { value: unknown; record: Record<string, unknown> })}
  <span class="font-mono text-xs font-medium">{String(record.label || record.id || "—")}</span>
{/snippet}

{#snippet statusCell({ record }: { value: unknown; record: Record<string, unknown> })}
  <StatusBadge status={statusTone(String(record.status ?? ""))} label={String(record.status ?? "")} />
{/snippet}

{#snippet sizeCell({ record }: { value: unknown; record: Record<string, unknown> })}
  <span class="font-mono text-xs text-muted-foreground">{String(record.size || "—")}</span>
{/snippet}

{#snippet backupEmpty()}
  <div class="flex flex-col items-center justify-center gap-2 py-12 text-muted-foreground">
    <Calendar size={32} class="opacity-25" />
    <p class="text-xs">{$t("PlatformBackups.no_history")}</p>
  </div>
{/snippet}

<PagePattern
  kind="list"
  title={$t("PlatformBackups.title")}
  description={$t("PlatformBackups.subtitle")}
>
  {#snippet actions()}
    <Button variant="outline" size="sm" type="button" onclick={() => void backupHistoryQuery.refetch()} disabled={backupHistoryQuery.isFetching}>
      <RefreshCw size={12} class={backupHistoryQuery.isFetching ? "animate-spin" : ""} />
      {$t("Common.refresh")}
    </Button>
  {/snippet}

  {#if actionMsg}
    <FeedbackNotice tone={actionMsg.tone} message={actionMsg.text} />
  {/if}

  <DataPanel title={$t("PlatformBackups.create_backup")} description={backupDesc(backupType)}>
    <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => void createBackup()}>
      <ProFormSelect
        name="backup_scope"
        label={$t("PlatformBackups.scope_label")}
        value={selectedScope}
        onchange={(next) => { if (next) selectedScope = String(next); }}
        options={scopeOptions}
        colProps={{ span: 9 }}
      />
      <ProFormSelect
        name="backup_type"
        label={$t("PlatformBackups.backup_type")}
        value={backupType}
        onchange={(next) => { if (next) backupType = String(next); }}
        options={backupTypes.map((opt) => ({ value: opt.value, label: opt.label }))}
        colProps={{ span: 9 }}
      />
      <div class="col-span-6 flex items-end justify-end pb-0.5">
        <Button
          type="submit"
          size="sm"
          disabled={isCreating || backupServiceUnavailable}
          title={backupServiceUnavailable ? $t("PlatformBackups.backup_disabled_tooltip") : undefined}
        >
          {#if isCreating}<Loader2 size={14} class="animate-spin" />{:else}<Play size={14} />{/if}
          {$t("PlatformBackups.execute_backup")}
        </Button>
      </div>
    </ProForm>
  </DataPanel>

  <DataPanel>
    <ProFormGroup
      title={$t("PlatformBackups.pitr_title")}
      collapsible={true}
      defaultCollapsed={true}
    >
      <div class="space-y-4">
        <FeedbackNotice
          tone="danger"
          message={$t("PlatformBackups.restore_warning")}
        />
        <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => void restorePitr()}>
          <ProFormText
            name="pitr_date"
            label={$t("PlatformBackups.restore_to_date")}
            bind:value={pitrDate}
            placeholder="2026-12-25"
            colProps={{ span: 9 }}
          />
          <ProFormText
            name="pitr_time"
            label={$t("Common.time")}
            bind:value={pitrTime}
            placeholder="12:00:00"
            colProps={{ span: 9 }}
          />
          <div class="col-span-6 flex items-end justify-end pb-0.5">
            <Button variant="destructive" type="submit" size="sm" disabled={isRestoring}>
              {#if isRestoring}<Loader2 size={14} class="animate-spin" />{:else}<RotateCcw size={14} />{/if}
              {$t("PlatformBackups.execute_restore")}
            </Button>
          </div>
        </ProForm>
      </div>
    </ProFormGroup>
  </DataPanel>

  <DataPanel title={$t("PlatformBackups.history")}>
    {#if backupHistoryQuery.isLoading}
      <div class="flex items-center justify-center py-12">
        <Loader2 size={24} class="animate-spin text-primary opacity-50" />
      </div>
    {:else if backupHistoryQuery.isError}
      <div class="space-y-2">
        <FeedbackNotice tone="danger" message={backupHistoryErrorMessage(backupHistoryQuery.error)} />
        {#if backupServiceUnavailable}
          <p class="text-xs text-muted-foreground">{$t("PlatformBackups.service_unavailable_guidance")}</p>
          <a href="/platform/operations" class="inline-block text-xs font-medium text-primary underline underline-offset-2 hover:no-underline">
            {$t("PlatformBackups.view_operations")}
          </a>
        {/if}
      </div>
    {:else}
      <AutoTable
        resourceName="platform-backups"
        primaryKey="id"
        {fieldDefs}
        dataSource={backups}
        selectable={false}
        syncWithLocation={false}
        showHeader={false}
        pagination={false}
        columns={{ label: labelCell, status: statusCell, size: sizeCell }}
        emptyState={backupEmpty}
      />
    {/if}
  </DataPanel>
</PagePattern>
