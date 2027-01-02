<script lang="ts">
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";

  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Loader2, HardDrive, CheckCircle2, Clock, AlertTriangle, UploadCloud, DownloadCloud, X, RefreshCw } from "lucide-svelte";
  import { createQuery, createMutation } from "@tanstack/svelte-query";

  interface LogicalBackup {
    id: string;
    label: string;
    status: string;
    created_at: string;
    type: string;
    size_bytes: number;
  }

  let createMsg = $state<{ tone: "ok" | "err"; text: string } | null>(null);
  let showRestore = $state(false);
  let isRestoring = $state(false);
  let restoreFile = $state("");
  let restoreMsg = $state<{ tone: "ok" | "err"; text: string } | null>(null);

  const projectRef = $derived(page.params.ref ?? "");

  function normalizeBackupItem(raw: unknown, idx: number): LogicalBackup | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    const id = String(rec.id ?? rec.backup_id ?? rec.file ?? rec.label ?? `backup_${idx}`);
    const label = String(rec.label ?? rec.file ?? rec.name ?? id);
    const status = String(rec.status ?? "completed").toLowerCase();
    const createdAt = String(rec.created_at ?? rec.timestamp ?? "");
    const type = String(rec.type ?? "logical");
    const sizeBytes = typeof rec.size_bytes === "number" ? rec.size_bytes : 0;
    return { id, label, status, created_at: createdAt, type, size_bytes: sizeBytes };
  }

  function extractBackupsArray(payload: unknown): LogicalBackup[] {
    const arr = Array.isArray(payload)
      ? payload
      : payload && typeof payload === "object"
        ? ((payload as { backups?: unknown; data?: unknown }).backups ?? (payload as { data?: unknown }).data)
        : [];
    if (!Array.isArray(arr)) return [];
    return arr
      .map((item, idx) => normalizeBackupItem(item, idx))
      .filter((item): item is LogicalBackup => item !== null);
  }

  const backupInfoQuery = createQuery(() => ({
    queryKey: ["database_backups", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async () => {
      const [sizeRes, listRes] = await Promise.all([
        apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/database/query`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sql: "SELECT pg_size_pretty(pg_database_size(current_database())) as size;", mode: "read" }),
        }),
        apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/database/backups/logical`),
      ]);
      const sizeData = await sizeRes.json().catch(() => ({})) as { rows?: Array<{ size?: string }> };
      const dbSize = sizeData.rows?.[0]?.size ?? "—";
      if (!listRes.ok) {
        const errBody = await listRes.json().catch(() => ({})) as { message?: string };
        return {
          dbSize,
          backups: [] as LogicalBackup[],
          loadError: errBody.message || `HTTP ${listRes.status}`,
        };
      }
      const listPayload: unknown = await listRes.json().catch(() => []);
      return {
        dbSize,
        backups: extractBackupsArray(listPayload),
        loadError: null as string | null,
      };
    },
  }));

  const dbSize = $derived(backupInfoQuery.data?.dbSize ?? "—");
  const backups = $derived(backupInfoQuery.data?.backups ?? []);
  const loadError = $derived(backupInfoQuery.data?.loadError ?? null);
  const isLoading = $derived(backupInfoQuery.isPending);

  function formatTime(ts: string): string {
    if (!ts) return "—";
    try { return new Date(ts).toLocaleString(); } catch { return ts; }
  }

  function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "—";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function getStatusIcon(status: string): typeof CheckCircle2 {
    if (status === "completed" || status === "ok") return CheckCircle2;
    if (status === "in_progress" || status === "running") return Clock;
    return AlertTriangle;
  }

  function getStatusColor(status: string): string {
    if (status === "completed" || status === "ok") return "text-green-500";
    if (status === "in_progress" || status === "running") return "text-amber-500 animate-pulse";
    return "text-red-500";
  }

  function backupStatusLabel(status: string) {
    if (status === "completed" || status === "ok") return $t("Backups.status_completed");
    if (status === "in_progress" || status === "running") return $t("Backups.status_in_progress");
    if (status === "failed") return $t("Backups.status_failed");
    return status;
  }

  function backupTypeLabel(type: string) {
    if (type === "scheduled") return $t("Backups.type_scheduled");
    if (type === "logical") return $t("Backups.type_logical");
    return type;
  }

  const createLogicalBackupMutation = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/database/backups/logical`, {
        method: "POST",
      });
      const data = await res.json().catch(() => ({})) as { success?: boolean; message?: string; file?: string; id?: string };
      if (!res.ok || data.success === false) {
        throw new Error(data.message || `HTTP ${res.status}`);
      }
      return data;
    },
    onSuccess: (data) => {
      const target = data.file || data.id || "ok";
      createMsg = { tone: "ok", text: $t("Backups.create_success", { values: { target } }) };
      void backupInfoQuery.refetch();
      setTimeout(() => { createMsg = null; }, 5000);
    },
    onError: (err: unknown) => {
      createMsg = {
        tone: "err",
        text: $t("Backups.create_failed", { values: { message: err instanceof Error ? err.message : String(err) } }),
      };
      setTimeout(() => { createMsg = null; }, 5000);
    },
  }));

  function createLogicalBackup() {
    createMsg = null;
    createLogicalBackupMutation.mutate();
  }

  async function restoreBackup(targetId?: string) {
    const chosen = (targetId ?? restoreFile).trim();
    if (!chosen) {
      restoreMsg = { tone: "err", text: $t("Backups.restore_file_required") };
      return;
    }
    if (!confirm($t("Backups.restore_confirm_prompt", { values: { target: chosen } }))) return;

    isRestoring = true;
    restoreMsg = null;
    try {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/database/backups/logical/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ backupId: chosen }),
      });
      const data = await res.json().catch(() => ({})) as { success?: boolean; message?: string };
      if (!res.ok || data.success === false) {
        throw new Error(data.message || `HTTP ${res.status}`);
      }
      restoreMsg = { tone: "ok", text: $t("Backups.restore_completed") };
      showRestore = false;
      restoreFile = "";
      void backupInfoQuery.refetch();
    } catch (err: unknown) {
      restoreMsg = {
        tone: "err",
        text: $t("Backups.restore_failed", { values: { message: err instanceof Error ? err.message : String(err) } }),
      };
    } finally {
      isRestoring = false;
      setTimeout(() => { restoreMsg = null; }, 5000);
    }
  }
</script>

<div class="h-full flex flex-col space-y-4">
  <div class="flex items-center justify-between gap-3">
    <div>
      <h1 class="text-2xl font-bold">{$t("Backups.title")}</h1>
      <p class="text-sm text-muted-foreground mt-1">{$t("Backups.subtitle")}</p>
      <span class="mt-2 inline-flex rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary">{$t("Backups.pitr")}</span>
    </div>
    <div class="flex items-center gap-2">
      <Button type="button" variant="outline" size="sm" onclick={() => void backupInfoQuery.refetch()} disabled={backupInfoQuery.isFetching}>
        <RefreshCw size={14} class={backupInfoQuery.isFetching ? "animate-spin" : ""} />
        {$t("Common.refresh")}
      </Button>
      <Button type="button" variant="outline" size="sm" onclick={() => { showRestore = true; }}>
        <DownloadCloud size={14} /> {$t("Backups.restore_from_file")}
      </Button>
      <Button type="button" size="sm" onclick={createLogicalBackup} disabled={createLogicalBackupMutation.isPending}>
        {#if createLogicalBackupMutation.isPending}
          <Loader2 size={14} class="animate-spin" />
        {:else}
          <UploadCloud size={14} />
        {/if}
        {$t("Backups.create_logical")}
      </Button>
    </div>
  </div>

  {#if createMsg}
    <div class="rounded-lg border px-4 py-2 text-xs font-medium {createMsg.tone === 'ok' ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-700' : 'bg-destructive/10 border-destructive/20 text-destructive'}">{createMsg.text}</div>
  {/if}

  {#if restoreMsg}
    <div class="rounded-lg border px-4 py-2 text-xs font-medium {restoreMsg.tone === 'ok' ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-700' : 'bg-destructive/10 border-destructive/20 text-destructive'}">{restoreMsg.text}</div>
  {/if}

  {#if loadError}
    <div class="rounded-lg border border-amber-500/20 bg-amber-500/10 px-4 py-2 text-xs text-amber-700">{loadError}</div>
  {/if}

  {#if showRestore}
    <div class="rounded-xl border bg-card p-5 space-y-4">
      <div class="flex items-center justify-between">
        <h3 class="text-sm font-semibold">{$t("Backups.restore_logical")}</h3>
        <button type="button" onclick={() => { showRestore = false; }} class="text-muted-foreground hover:text-foreground"><X size={16} /></button>
      </div>
      <div class="p-3 bg-amber-500/10 border border-amber-500/20 rounded-lg text-amber-600 text-[11px] leading-relaxed">
        <AlertTriangle size={14} class="inline mb-0.5 mr-1" />
        <strong>{$t("Backups.danger")}: </strong>{$t("Backups.restore_warning")}
      </div>
      <div>
        <span class="text-xs text-muted-foreground font-semibold">{$t("Backups.backup_file")}</span>
        <Input type="text" bind:value={restoreFile} placeholder={$t("Backups.backup_file_placeholder")}
          class="w-full mt-1.5 text-xs font-mono" />
        <p class="text-[10px] text-muted-foreground mt-1">{$t("Backups.restore_file_hint")}</p>
      </div>
      <div class="flex justify-end gap-3 pt-2">
        <Button type="button" variant="ghost" size="sm" onclick={() => { showRestore = false; }}>{$t("Common.cancel")}</Button>
        <Button type="button" variant="destructive" size="sm" onclick={() => void restoreBackup()} disabled={isRestoring || !restoreFile.trim()}>
          {#if isRestoring}<Loader2 size={12} class="animate-spin" />{/if} {$t("Backups.confirm_restore")}
        </Button>
      </div>
    </div>
  {/if}

  <div class="rounded-xl border bg-card p-5">
    <div class="flex items-center gap-3">
      <div class="w-10 h-10 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
        <HardDrive size={20} />
      </div>
      <div>
        <p class="text-xs text-muted-foreground">{$t("Backups.database_size")}</p>
        <p class="text-xl font-bold font-mono">{dbSize}</p>
      </div>
      <div class="ml-auto text-right">
        <p class="text-xs text-muted-foreground">{$t("Backups.frequency")}</p>
        <p class="text-sm font-semibold">{$t("Backups.frequency_value")}</p>
      </div>
      <div class="text-right">
        <p class="text-xs text-muted-foreground">{$t("Backups.retention")}</p>
        <p class="text-sm font-semibold">{$t("Backups.retention_value")}</p>
      </div>
    </div>
  </div>

  <div class="flex-1 rounded-xl border border-border/50 bg-background shadow-sm overflow-hidden">
    {#if isLoading}
      <div class="flex flex-col items-center justify-center py-24 text-muted-foreground gap-3">
        <Loader2 size={32} class="animate-spin text-primary opacity-50" />
        <p class="text-xs font-mono uppercase tracking-widest">{$t("Backups.loading")}</p>
      </div>
    {:else if backups.length === 0}
      <div class="flex flex-col items-center justify-center py-20 text-muted-foreground gap-2">
        <HardDrive size={28} class="opacity-30" />
        <p class="text-xs">{$t("Backups.empty_history")}</p>
      </div>
    {:else}
      <div class="overflow-auto">
        <Table.Root class="w-full text-left text-xs">
          <Table.Header class="bg-muted/30 border-b sticky top-0">
            <Table.Row>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("Backups.backup_file")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Backups.status")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Backups.type")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Backups.size")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Backups.created_at")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground text-right">{$t("Backups.actions")}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y divide-border/20">
            {#each backups as bk (bk.id)}
              {@const StatusIcon = getStatusIcon(bk.status)}
              <Table.Row class="hover:bg-muted/10 transition-colors">
                <Table.Cell class="px-4 py-2.5 font-mono">{bk.label}</Table.Cell>
                <Table.Cell class="px-3 py-2.5">
                  <div class="flex items-center gap-2">
                    <StatusIcon size={14} class={getStatusColor(bk.status)} />
                    <span title={bk.status} class="capitalize font-medium {getStatusColor(bk.status)}">{backupStatusLabel(bk.status)}</span>
                  </div>
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5">
                  <span title={bk.type} class="px-2 py-0.5 rounded bg-muted text-muted-foreground text-[10px] font-bold uppercase">{backupTypeLabel(bk.type)}</span>
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5 font-mono text-muted-foreground">{formatBytes(bk.size_bytes)}</Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-muted-foreground">{formatTime(bk.created_at)}</Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-right">
                  <Button type="button" variant="outline" size="sm" disabled={isRestoring} onclick={() => void restoreBackup(bk.id)}>
                    <DownloadCloud size={12} /> {$t("Backups.restore_action")}
                  </Button>
                </Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
    {/if}
  </div>
</div>
