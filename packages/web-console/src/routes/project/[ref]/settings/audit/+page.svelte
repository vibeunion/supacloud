<script lang="ts">
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { untrack } from "svelte";
  import {
    CheckCircle2,
    Download,
    KeyRound,
    Loader2,
    Plus,
    RefreshCw,
    ScrollText,
    ShieldAlert,
    ShieldCheck,
    Trash2,
  } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import {
    parseAuditExportList,
    parseAuditIntegrityPayload,
    parseAuditListPayload,
    parseProjectSecretsPayload,
    shortHash,
    type AuditExportRecord,
    type AuditIntegritySummary,
    type AuditLogItem,
    type ProjectSecretEntry,
  } from "$lib/project-audit-vault";

  const projectRef = $derived(page.params.ref ?? "");
  let activeTab = $state<"audit" | "vault">("audit");

  let logs = $state<AuditLogItem[]>([]);
  let totalLogs = $state(0);
  let nextCursor = $state<string | null>(null);
  let cursorStack = $state<(string | null)[]>([null]);
  let integrity = $state<AuditIntegritySummary | null>(null);
  let exportsList = $state<AuditExportRecord[]>([]);
  let selectedLog = $state<AuditLogItem | null>(null);

  let eventTypeFilter = $state("");
  let actorFilter = $state("");
  let methodFilter = $state("");
  let exportFormat = $state<"jsonl" | "csv">("jsonl");

  let auditLoading = $state(false);
  let auditError = $state("");
  let auditForbidden = $state(false);
  let exporting = $state(false);

  let secrets = $state<ProjectSecretEntry[]>([]);
  let vaultLoading = $state(false);
  let vaultError = $state("");
  let vaultForbidden = $state(false);
  let secretName = $state("");
  let secretValue = $state("");
  let savingSecret = $state(false);
  let deletingSecret = $state<string | null>(null);

  async function loadAudit(cursor: string | null = null) {
    if (!projectRef) return;
    auditLoading = true;
    auditError = "";
    auditForbidden = false;
    try {
      const params = new URLSearchParams({ limit: "30" });
      if (cursor) params.set("cursor", cursor);
      if (eventTypeFilter.trim()) params.set("event_type", eventTypeFilter.trim());
      if (actorFilter.trim()) params.set("actor_id", actorFilter.trim());
      if (methodFilter.trim()) params.set("method", methodFilter.trim().toUpperCase());

      const [logsRes, integrityRes, exportsRes] = await Promise.all([
        apiClient(`/v1/projects/${projectRef}/audit?${params.toString()}`),
        apiClient(`/v1/projects/${projectRef}/audit/integrity`),
        apiClient(`/v1/projects/${projectRef}/audit/exports`),
      ]);

      if (logsRes.status === 403) {
        auditForbidden = true;
        logs = [];
        integrity = null;
        exportsList = [];
        return;
      }
      if (!logsRes.ok) throw new Error($t("AuditVault.load_audit_failed"));
      const parsed = parseAuditListPayload(await logsRes.json());
      logs = parsed.items;
      totalLogs = parsed.total;
      nextCursor = parsed.next_cursor;

      if (integrityRes.ok) {
        integrity = parseAuditIntegrityPayload(await integrityRes.json());
      }
      if (exportsRes.ok) {
        exportsList = parseAuditExportList(await exportsRes.json());
      }
    } catch (cause) {
      auditError = cause instanceof Error ? cause.message : $t("AuditVault.load_audit_failed");
    } finally {
      auditLoading = false;
    }
  }

  async function loadSecrets() {
    if (!projectRef) return;
    vaultLoading = true;
    vaultError = "";
    vaultForbidden = false;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/secrets`);
      if (res.status === 403) {
        vaultForbidden = true;
        secrets = [];
        return;
      }
      if (!res.ok) throw new Error($t("AuditVault.load_secrets_failed"));
      secrets = parseProjectSecretsPayload(await res.json());
    } catch (cause) {
      vaultError = cause instanceof Error ? cause.message : $t("AuditVault.load_secrets_failed");
    } finally {
      vaultLoading = false;
    }
  }

  async function createExport() {
    if (!projectRef || exporting) return;
    exporting = true;
    try {
      const payload: Record<string, string> = { format: exportFormat };
      if (eventTypeFilter.trim()) payload.event_type = eventTypeFilter.trim();
      if (actorFilter.trim()) payload.actor_id = actorFilter.trim();
      if (methodFilter.trim()) payload.method = methodFilter.trim().toUpperCase();

      const res = await apiClient(`/v1/projects/${projectRef}/audit/exports`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { message?: string };
        throw new Error(body.message || $t("AuditVault.export_failed"));
      }
      toast.success($t("AuditVault.export_created"));
      await loadAudit(cursorStack.at(-1) ?? null);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : $t("AuditVault.export_failed"));
    } finally {
      exporting = false;
    }
  }

  async function saveSecret(event: SubmitEvent) {
    event.preventDefault();
    const name = secretName.trim();
    const value = secretValue;
    if (!projectRef || !name || !value || savingSecret) return;
    savingSecret = true;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/secrets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([{ name, value }]),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { message?: string };
        throw new Error(body.message || $t("AuditVault.save_secret_failed"));
      }
      toast.success($t("AuditVault.save_secret_success", { values: { name } }));
      secretName = "";
      secretValue = "";
      await loadSecrets();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : $t("AuditVault.save_secret_failed"));
    } finally {
      savingSecret = false;
    }
  }

  async function removeSecret(name: string) {
    if (!projectRef || deletingSecret) return;
    deletingSecret = name;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/secrets/${encodeURIComponent(name)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { message?: string };
        throw new Error(body.message || $t("AuditVault.delete_secret_failed"));
      }
      toast.success($t("AuditVault.delete_secret_success", { values: { name } }));
      await loadSecrets();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : $t("AuditVault.delete_secret_failed"));
    } finally {
      deletingSecret = null;
    }
  }

  function applyAuditFilters(event: SubmitEvent) {
    event.preventDefault();
    cursorStack = [null];
    void loadAudit(null);
  }

  function goNextPage() {
    if (!nextCursor || auditLoading) return;
    cursorStack = [...cursorStack, nextCursor];
    void loadAudit(nextCursor);
  }

  function goPrevPage() {
    if (cursorStack.length <= 1 || auditLoading) return;
    const prev = cursorStack.slice(0, -1);
    cursorStack = prev;
    void loadAudit(prev.at(-1) ?? null);
  }

  $effect(() => {
    void projectRef;
    untrack(() => {
      cursorStack = [null];
      selectedLog = null;
      void loadAudit(null);
      void loadSecrets();
    });
  });
</script>

<svelte:head>
  <title>{$t("AuditVault.title")} | SupaCloud</title>
</svelte:head>

<div class="space-y-5 pb-8">
  <div class="flex flex-wrap items-start justify-between gap-4">
    <div>
      <div class="mb-1.5 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-primary">
        <ShieldCheck class="h-4 w-4" />
        {$t("AuditVault.eyebrow")}
      </div>
      <h2 class="text-xl font-bold tracking-tight">{$t("AuditVault.title")}</h2>
      <p class="mt-1 max-w-2xl text-sm text-muted-foreground">{$t("AuditVault.subtitle")}</p>
    </div>

    <div class="flex items-center gap-2">
      <button
        type="button"
        onclick={() => { activeTab = "audit"; }}
        class="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors {activeTab === 'audit' ? 'bg-foreground text-background' : 'border bg-background hover:bg-muted/50'}"
      >
        <ScrollText class="h-3.5 w-3.5" />
        {$t("AuditVault.tab_audit")}
      </button>
      <button
        type="button"
        onclick={() => { activeTab = "vault"; }}
        class="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors {activeTab === 'vault' ? 'bg-foreground text-background' : 'border bg-background hover:bg-muted/50'}"
      >
        <KeyRound class="h-3.5 w-3.5" />
        {$t("AuditVault.tab_vault")}
      </button>
      <button
        type="button"
        onclick={() => activeTab === "audit" ? loadAudit(cursorStack.at(-1) ?? null) : loadSecrets()}
        disabled={auditLoading || vaultLoading}
        class="inline-flex items-center gap-1.5 rounded-lg border bg-background px-3 py-1.5 text-xs font-semibold hover:bg-muted/50 disabled:opacity-50"
      >
        {#if auditLoading || vaultLoading}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<RefreshCw class="h-3.5 w-3.5" />{/if}
        {$t("Common.refresh")}
      </button>
    </div>
  </div>

  {#if activeTab === "audit"}
    {#if auditForbidden}
      <div role="alert" class="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm text-amber-700">
        {$t("AuditVault.audit_forbidden")}
      </div>
    {:else if auditError}
      <div role="alert" class="rounded-xl border border-red-500/30 bg-red-500/5 p-4 text-sm text-red-700">
        {auditError}
      </div>
    {:else}
      {#if integrity}
        <section class="rounded-xl border bg-card p-4">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2.5">
              {#if integrity.consistent}
                <CheckCircle2 class="h-5 w-5 text-emerald-600" />
              {:else}
                <ShieldAlert class="h-5 w-5 text-amber-600" />
              {/if}
              <div>
                <div class="text-sm font-semibold">{$t("AuditVault.integrity_title")}: <span class="font-mono">{integrity.status}</span></div>
                <p class="text-xs text-muted-foreground">
                  {$t("AuditVault.integrity_counts", { values: { verified: integrity.verified_event_count, total: integrity.total_event_count } })}
                  {#if integrity.reason} · {integrity.reason}{/if}
                </p>
              </div>
            </div>
            {#if integrity.checkpoint}
              <div class="text-right font-mono text-xs text-muted-foreground">
                <div>Head: {shortHash(integrity.checkpoint.last_event_hash)}</div>
                <div>{integrity.checkpoint.updated_at}</div>
              </div>
            {/if}
          </div>
        </section>
      {/if}

      <div class="flex flex-wrap items-end justify-between gap-3 rounded-xl border bg-card p-4">
        <form onsubmit={applyAuditFilters} class="flex flex-wrap items-end gap-2.5">
          <label class="space-y-1 text-xs">
            <span class="block font-medium text-muted-foreground">{$t("AuditVault.filter_event_type")}</span>
            <Input bind:value={eventTypeFilter} placeholder="secrets.update" class="text-xs" />
          </label>
          <label class="space-y-1 text-xs">
            <span class="block font-medium text-muted-foreground">{$t("AuditVault.filter_actor")}</span>
            <Input bind:value={actorFilter} placeholder="user-1" class="text-xs" />
          </label>
          <label class="space-y-1 text-xs">
            <span class="block font-medium text-muted-foreground">{$t("AuditVault.filter_method")}</span>
            <Input bind:value={methodFilter} placeholder="POST" class="w-24 font-mono text-xs" />
          </label>
          <button type="submit" class="rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary/90">
            {$t("AuditVault.apply_filters")}
          </button>
        </form>

        <div class="flex items-center gap-2">
          <NativeCustomizableSelect
            value={exportFormat}
            onchange={(next) => { exportFormat = next as typeof exportFormat; }}
            ariaLabel={$t("AuditVault.export_format")}
            options={[
              { value: "jsonl", label: "JSONL" },
              { value: "csv", label: "CSV" },
            ]}
            class="text-xs"
          />
          <Button variant="outline" size="sm" type="button"
            onclick={createExport}
            disabled={exporting}>
            {#if exporting}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Download class="h-3.5 w-3.5" />{/if}
            {$t("AuditVault.create_export")}
          </Button>
        </div>
      </div>

      <div class="overflow-hidden rounded-xl border bg-card">
        <div class="overflow-x-auto">
          <Table.Root class="w-full min-w-[46rem] text-left text-xs">
            <Table.Header class="border-b bg-muted/30 text-muted-foreground">
              <Table.Row>
                <Table.Head class="px-3 py-2.5">{$t("AuditVault.col_time")}</Table.Head>
                <Table.Head class="px-3 py-2.5">{$t("AuditVault.col_event")}</Table.Head>
                <Table.Head class="px-3 py-2.5">{$t("AuditVault.col_actor")}</Table.Head>
                <Table.Head class="px-3 py-2.5">{$t("AuditVault.col_target")}</Table.Head>
                <Table.Head class="px-3 py-2.5">{$t("AuditVault.col_status")}</Table.Head>
                <Table.Head class="px-3 py-2.5">{$t("AuditVault.col_hash")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body class="divide-y">
              {#each logs as entry (entry.id)}
                <Table.Row
                  onclick={() => { selectedLog = entry; }}
                  class="cursor-pointer hover:bg-muted/20 {selectedLog?.id === entry.id ? 'bg-muted/30' : ''}"
                >
                  <Table.Cell class="px-3 py-2 font-mono text-muted-foreground">{entry.created_at}</Table.Cell>
                  <Table.Cell class="px-3 py-2 font-medium">{entry.event_type}</Table.Cell>
                  <Table.Cell class="px-3 py-2 font-mono">{entry.actor_id}</Table.Cell>
                  <Table.Cell class="px-3 py-2 font-mono">{entry.method} {entry.path}</Table.Cell>
                  <Table.Cell class="px-3 py-2 font-mono">{entry.status ?? "—"}</Table.Cell>
                  <Table.Cell class="px-3 py-2 font-mono text-muted-foreground">{shortHash(entry.event_hash, 8)}</Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
          {#if logs.length === 0 && !auditLoading}
            <div class="p-8 text-center text-sm text-muted-foreground">{$t("AuditVault.no_logs")}</div>
          {/if}
        </div>
        <div class="flex items-center justify-between border-t px-3 py-2 text-xs text-muted-foreground">
          <span>{$t("AuditVault.total_events", { values: { count: totalLogs } })}</span>
          <div class="flex items-center gap-2">
            <button type="button" onclick={goPrevPage} disabled={auditLoading || cursorStack.length <= 1} class="rounded border px-2 py-1 disabled:opacity-40">{$t("AuditVault.prev")}</button>
            <button type="button" onclick={goNextPage} disabled={auditLoading || !nextCursor} class="rounded border px-2 py-1 disabled:opacity-40">{$t("AuditVault.next")}</button>
          </div>
        </div>
      </div>

      {#if selectedLog}
        <section class="rounded-xl border bg-card p-4 space-y-2">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-semibold">{selectedLog.event_type}</h3>
            <span class="font-mono text-xs text-muted-foreground">#{selectedLog.chain_sequence ?? "—"} · {selectedLog.request_id ?? "—"}</span>
          </div>
          <div class="grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
            <div>previous_hash: <span class="font-mono break-all text-foreground">{selectedLog.previous_hash ?? "—"}</span></div>
            <div>event_hash: <span class="font-mono break-all text-foreground">{selectedLog.event_hash ?? "—"}</span></div>
          </div>
          <pre class="max-h-48 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs">{JSON.stringify(selectedLog.details, null, 2)}</pre>
        </section>
      {/if}

      {#if exportsList.length > 0}
        <section class="rounded-xl border bg-card p-4 space-y-2">
          <h3 class="text-sm font-semibold">{$t("AuditVault.recent_exports")}</h3>
          <div class="divide-y text-xs">
            {#each exportsList as exp (exp.id)}
              <div class="flex flex-wrap items-center justify-between gap-2 py-2">
                <div class="space-x-2">
                  <span class="rounded bg-muted px-1.5 py-0.5 font-mono uppercase">{exp.format}</span>
                  <span>{exp.row_count} rows</span>
                  <span class="font-mono text-muted-foreground">SHA-256: {shortHash(exp.checksum, 10)}</span>
                </div>
                {#if exp.download_url}
                  <a href={exp.download_url} class="inline-flex items-center gap-1 font-medium text-primary hover:underline">
                    <Download class="h-3.5 w-3.5" />
                    {$t("AuditVault.download")}
                  </a>
                {/if}
              </div>
            {/each}
          </div>
        </section>
      {/if}
    {/if}
  {:else}
    {#if vaultForbidden}
      <div role="alert" class="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm text-amber-700">
        {$t("AuditVault.vault_forbidden")}
      </div>
    {:else if vaultError}
      <div role="alert" class="rounded-xl border border-red-500/30 bg-red-500/5 p-4 text-sm text-red-700">
        {vaultError}
      </div>
    {:else}
      <form onsubmit={saveSecret} class="rounded-xl border bg-card p-4 space-y-3">
        <h3 class="text-sm font-semibold">{$t("AuditVault.upsert_secret")}</h3>
        <div class="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <label class="space-y-1 text-xs">
            <span class="block font-medium text-muted-foreground">{$t("AuditVault.secret_name")}</span>
            <Input bind:value={secretName} required placeholder="STRIPE_WEBHOOK_SECRET" class="w-full font-mono text-xs" />
          </label>
          <label class="space-y-1 text-xs">
            <span class="block font-medium text-muted-foreground">{$t("AuditVault.secret_value")}</span>
            <Input bind:value={secretValue} type="password" required autocomplete="new-password" placeholder="••••••••••••" class="w-full font-mono text-xs" />
          </label>
          <button
            type="submit"
            disabled={savingSecret || !secretName.trim() || !secretValue}
            class="inline-flex items-center justify-center gap-1.5 rounded-md bg-primary px-4 py-2 text-xs font-semibold text-white hover:bg-primary/90 disabled:opacity-50"
          >
            {#if savingSecret}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Plus class="h-3.5 w-3.5" />{/if}
            {$t("AuditVault.save_secret")}
          </button>
        </div>
        <p class="text-xs text-muted-foreground">{$t("AuditVault.vault_security_note")}</p>
      </form>

      <div class="overflow-hidden rounded-xl border bg-card">
        <Table.Root class="w-full text-left text-xs">
          <Table.Header class="border-b bg-muted/30 text-muted-foreground">
            <Table.Row>
              <Table.Head class="px-4 py-2.5">{$t("AuditVault.secret_name")}</Table.Head>
              <Table.Head class="px-4 py-2.5">{$t("AuditVault.secret_value")}</Table.Head>
              <Table.Head class="px-4 py-2.5 text-right">{$t("AuditVault.actions")}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y">
            {#each secrets as secret (secret.name)}
              <Table.Row class="hover:bg-muted/20">
                <Table.Cell class="px-4 py-2.5 font-mono font-medium">{secret.name}</Table.Cell>
                <Table.Cell class="px-4 py-2.5 font-mono text-muted-foreground">{secret.value}</Table.Cell>
                <Table.Cell class="px-4 py-2.5 text-right">
                  <button
                    type="button"
                    onclick={() => removeSecret(secret.name)}
                    disabled={deletingSecret === secret.name}
                    class="inline-flex items-center gap-1 rounded border border-destructive/40 px-2.5 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                  >
                    <Trash2 class="h-3.5 w-3.5" />
                    {$t("AuditVault.delete_secret")}
                  </button>
                </Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
        {#if secrets.length === 0 && !vaultLoading}
          <div class="p-8 text-center text-sm text-muted-foreground">{$t("AuditVault.no_secrets")}</div>
        {/if}
      </div>
    {/if}
  {/if}
</div>
