<script lang="ts">
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { t } from "svelte-i18n";
  import {
    History,
    Layers,
    Puzzle,
    RotateCcw,
    ShieldCheck,
    Terminal,
  } from "lucide-svelte";
  import type {
    InstalledComponentSnapshot,
    OfflinePlatformOverview,
    OfflineUpgradePreflightReport,
    RiskClass,
  } from "./platform-packages-types";

  interface Props {
    overview: OfflinePlatformOverview;
    activePreflight: OfflineUpgradePreflightReport | null;
    isApplying: boolean;
    onToggleAddon: (addonId: string, enabled: boolean) => void;
    onRollbackToRelease: (releaseId: string) => void;
  }

  let {
    overview,
    activePreflight,
    isApplying,
    onToggleAddon,
    onRollbackToRelease,
  }: Props = $props();

  let confirmRollbackId = $state<string | null>(null);

  function riskBadgeLabel(risk: RiskClass): string {
    if (risk === "class-c") return $t("PlatformPackages.risk_class_c");
    if (risk === "class-b") return $t("PlatformPackages.risk_class_b");
    return $t("PlatformPackages.risk_class_a");
  }

  function riskBadgeClass(risk: RiskClass): string {
    if (risk === "class-c") return "bg-red-500/15 text-red-600 border-red-500/30";
    if (risk === "class-b") return "bg-amber-500/15 text-amber-600 border-amber-500/30";
    return "bg-emerald-500/15 text-emerald-600 border-emerald-500/30";
  }

  function statusLabel(status: InstalledComponentSnapshot["status"]): string {
    if (status === "healthy") return $t("PlatformPackages.status_healthy");
    if (status === "stopped") return $t("PlatformPackages.status_stopped");
    return $t("PlatformPackages.status_not_installed");
  }
</script>

{#if activePreflight}
  <div class="overflow-hidden rounded-xl border bg-card">
    <div class="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-5 py-3">
      <h3 class="flex items-center gap-2 text-sm font-semibold">
        <ShieldCheck size={16} />
        {$t("PlatformPackages.preflight_report_title")} — <span class="font-mono">{activePreflight.bundleId}</span>
      </h3>
      <div class="flex items-center gap-2">
        <span class="rounded-full border px-2.5 py-0.5 text-[11px] font-bold {riskBadgeClass(activePreflight.highestRiskClass)}">
          {riskBadgeLabel(activePreflight.highestRiskClass)}
        </span>
        <span class="rounded-full px-2.5 py-0.5 text-[11px] font-bold {activePreflight.ready ? 'bg-emerald-500/15 text-emerald-600' : 'bg-red-500/15 text-red-600'}">
          {activePreflight.ready ? $t("PlatformPackages.preflight_ready") : $t("PlatformPackages.preflight_blocked")}
        </span>
      </div>
    </div>
    <div class="space-y-3 p-4">
      {#if activePreflight.blockers.length > 0}
        <div class="space-y-1 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-600">
          {#each activePreflight.blockers as blocker (blocker)}
            <div>• {blocker}</div>
          {/each}
        </div>
      {/if}
      {#if activePreflight.warnings.length > 0}
        <div class="space-y-1 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700">
          {#each activePreflight.warnings as warning (warning)}
            <div>• {warning}</div>
          {/each}
        </div>
      {/if}
      <div class="overflow-x-auto">
        <Table.Root class="w-full text-left text-xs">
          <Table.Header class="border-b bg-muted/30">
            <Table.Row>
              <Table.Head class="px-3 py-2 font-semibold">Component</Table.Head>
              <Table.Head class="px-3 py-2 font-semibold">Installed</Table.Head>
              <Table.Head class="px-3 py-2 font-semibold">Target</Table.Head>
              <Table.Head class="px-3 py-2 font-semibold">Action</Table.Head>
              <Table.Head class="px-3 py-2 font-semibold">Risk Class</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y font-mono">
            {#each activePreflight.componentDiffs as diff (diff.id)}
              <Table.Row>
                <Table.Cell class="px-3 py-2 font-bold">{diff.id}</Table.Cell>
                <Table.Cell class="px-3 py-2 text-muted-foreground">{diff.previousVersion ?? "—"}</Table.Cell>
                <Table.Cell class="px-3 py-2">{diff.targetVersion}</Table.Cell>
                <Table.Cell class="px-3 py-2 uppercase">{diff.changeType}</Table.Cell>
                <Table.Cell class="px-3 py-2">
                  <span class="rounded border px-1.5 py-0.5 font-sans text-[10px] font-semibold {riskBadgeClass(diff.upgradeClass)}">
                    {diff.upgradeClass.toUpperCase()}
                  </span>
                </Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
    </div>
  </div>
{/if}

<div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
  <div class="overflow-hidden rounded-xl border bg-card">
    <div class="border-b bg-muted/20 px-5 py-3">
      <h3 class="flex items-center gap-2 text-sm font-semibold">
        <Layers size={16} />
        {$t("PlatformPackages.core_components_title")}
      </h3>
    </div>
    <div class="grid grid-cols-1 gap-2.5 p-4 sm:grid-cols-2">
      {#each overview.coreComponents as comp (comp.id)}
        <div class="flex items-center justify-between gap-2 rounded-lg border p-3">
          <div class="min-w-0">
            <div class="truncate font-mono text-xs font-bold">{comp.id}</div>
            <div class="truncate font-mono text-[11px] text-muted-foreground">
              {comp.version ?? "—"} · {comp.upgradeClass.toUpperCase()}
            </div>
          </div>
          <span class="shrink-0 rounded px-2 py-0.5 text-[10px] font-bold {comp.status === 'healthy' ? 'bg-emerald-500/15 text-emerald-600' : 'bg-muted text-muted-foreground'}">
            {statusLabel(comp.status)}
          </span>
        </div>
      {/each}
    </div>
  </div>

  <div class="overflow-hidden rounded-xl border bg-card">
    <div class="border-b bg-muted/20 px-5 py-3">
      <h3 class="flex items-center gap-2 text-sm font-semibold">
        <Puzzle size={16} />
        {$t("PlatformPackages.optional_addons_title")}
      </h3>
    </div>
    <div class="space-y-2.5 p-4">
      {#each overview.optionalAddons as addon (addon.id)}
        <div class="flex items-center justify-between gap-3 rounded-lg border p-3">
          <div class="min-w-0">
            <div class="truncate font-mono text-xs font-bold">{addon.id}</div>
            <div class="truncate font-mono text-[11px] text-muted-foreground">
              {addon.binaryOrUnit} · {statusLabel(addon.status)}
            </div>
          </div>
          <button
            type="button"
            onclick={() => onToggleAddon(addon.id, !addon.enabled)}
            class="shrink-0 rounded-md border px-3 py-1 text-xs font-semibold transition-colors {addon.enabled
              ? 'border-red-500/30 text-red-600 hover:bg-red-500/10'
              : 'border-primary/30 text-primary hover:bg-primary/10'}"
          >
            {addon.enabled ? $t("PlatformPackages.addon_disable") : $t("PlatformPackages.addon_enable")}
          </button>
        </div>
      {/each}
    </div>
  </div>
</div>

<div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
  <div class="overflow-hidden rounded-xl border bg-card">
    <div class="border-b bg-muted/20 px-5 py-3">
      <h3 class="flex items-center gap-2 text-sm font-semibold">
        <RotateCcw size={16} />
        {$t("PlatformPackages.releases_rollback_title")}
      </h3>
    </div>
    <div class="p-4">
      {#if overview.retainedReleases.length === 0}
        <div class="py-4 text-center text-xs text-muted-foreground">{$t("PlatformPackages.no_retained_releases")}</div>
      {:else}
        <div class="space-y-2">
          {#each overview.retainedReleases as rel (rel.releaseId)}
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
              <div>
                <div class="flex items-center gap-2">
                  <span class="font-mono text-xs font-bold">{rel.releaseId}</span>
                  {#if rel.active}
                    <span class="rounded bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold text-emerald-600">
                      {$t("PlatformPackages.active_release")}
                    </span>
                  {/if}
                </div>
                <div class="mt-0.5 font-mono text-[11px] text-muted-foreground">{rel.path}</div>
              </div>
              {#if !rel.active}
                {#if confirmRollbackId === rel.releaseId}
                  <div class="flex items-center gap-1.5">
                    <button
                      type="button"
                      onclick={() => {
                        confirmRollbackId = null;
                        onRollbackToRelease(rel.releaseId);
                      }}
                      disabled={isApplying}
                      class="rounded-md bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
                    >
                      {$t("PlatformPackages.rollback_here")}
                    </button>
                    <button
                      type="button"
                      onclick={() => { confirmRollbackId = null; }}
                      class="rounded-md border px-2.5 py-1.5 text-xs hover:bg-muted"
                    >
                      {$t("Common.cancel")}
                    </button>
                  </div>
                {:else}
                  <button
                    type="button"
                    onclick={() => { confirmRollbackId = rel.releaseId; }}
                    disabled={isApplying}
                    class="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-700 transition-colors hover:bg-amber-500/20 disabled:opacity-50"
                  >
                    {$t("PlatformPackages.rollback_here")}
                  </button>
                {/if}
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>

  <div class="overflow-hidden rounded-xl border bg-card">
    <div class="border-b bg-muted/20 px-5 py-3">
      <h3 class="flex items-center gap-2 text-sm font-semibold">
        <History size={16} />
        {$t("PlatformPackages.transactions_title")}
      </h3>
    </div>
    <div class="p-4">
      {#if overview.recentTransactions.length === 0}
        <div class="py-4 text-center text-xs text-muted-foreground">{$t("PlatformPackages.no_transactions")}</div>
      {:else}
        <div class="max-h-64 space-y-2 overflow-y-auto">
          {#each overview.recentTransactions as tx (tx.transactionId)}
            <div class="space-y-1.5 rounded-lg border p-3">
              <div class="flex items-center justify-between">
                <span class="font-mono text-xs font-bold">{tx.action} → v{tx.targetVersion}</span>
                <span class="rounded px-2 py-0.5 text-[10px] font-bold uppercase {tx.lifecycle === 'succeeded' || tx.lifecycle === 'rolled_back' ? 'bg-emerald-500/15 text-emerald-600' : tx.lifecycle === 'failed' ? 'bg-red-500/15 text-red-600' : 'bg-amber-500/15 text-amber-600'}">
                  {tx.lifecycle}
                </span>
              </div>
              {#each tx.events as ev (`${ev.timestamp}-${ev.stage}`)}
                <div class="font-mono text-[11px] text-muted-foreground">
                  [{ev.stage}] {ev.message}
                </div>
              {/each}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>
</div>

<div class="flex items-start gap-2.5 rounded-lg border border-primary/20 bg-primary/5 p-3.5">
  <Terminal size={15} class="mt-0.5 shrink-0 text-primary" />
  <div class="text-xs">
    <b>{$t("PlatformPackages.cli_hint_title")}: </b>
    <span class="text-muted-foreground">{$t("PlatformPackages.cli_hint_desc")}</span>
  </div>
</div>
