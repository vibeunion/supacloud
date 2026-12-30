<script lang="ts">
  import { onMount } from "svelte";
  import { t } from "svelte-i18n";
  import { ArrowRightLeft, KeyRound, Loader2, RefreshCw, ShieldAlert } from "lucide-svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";
  import {
    applyPlatformCutover,
    clampCutoverWindowHours,
    loadPlatformCutoverPlan,
    retirePlatformLegacyApiKeys,
    type PlatformCutoverPlan,
    type PlatformCutoverReceipt,
    type PlatformRetireLegacyKeysReceipt,
  } from "$lib/platform-cutover";

  interface Props {
    onLog?: (operation: string, message: string, success: boolean) => void;
  }

  let { onLog }: Props = $props();

  let targetVersion = $state("2.0.0");
  let windowHoursText = $state("24");
  let projectFilter = $state("");
  let autoReactivateCompat = $state(true);
  let retireLegacyKeys = $state(true);
  let forceOverride = $state(false);

  let plan = $state<PlatformCutoverPlan | null>(null);
  let loadingPlan = $state(false);
  let executingCutover = $state(false);
  let retiringKeys = $state(false);
  let confirmCutover = $state(false);
  let confirmBatchRetire = $state(false);

  let bannerMessage = $state<string | null>(null);
  let bannerTone = $state<"info" | "warning" | "danger">("info");
  let latestCutoverReceipt = $state<PlatformCutoverReceipt | null>(null);
  let latestRetireReceipt = $state<PlatformRetireLegacyKeysReceipt | null>(null);

  function parsedWindowHours(): number {
    return clampCutoverWindowHours(Number(windowHoursText) || 24);
  }

  async function evaluatePlan() {
    loadingPlan = true;
    bannerMessage = null;
    confirmCutover = false;
    try {
      plan = await loadPlatformCutoverPlan(
        {
          targetVersion,
          windowHours: parsedWindowHours(),
          projectRef: projectFilter,
        },
        apiClient,
      );
      onLog?.(
        $t("PlatformOperations.cutover_evaluate_plan"),
        `sha256:${plan.planSha256.slice(0, 12)} (${plan.readyProjects}/${plan.totalProjects})`,
        true,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      bannerTone = "danger";
      bannerMessage = msg;
      onLog?.($t("PlatformOperations.cutover_evaluate_plan"), msg, false);
    } finally {
      loadingPlan = false;
    }
  }

  async function runCutover() {
    if (!plan || executingCutover) return;
    executingCutover = true;
    confirmCutover = false;
    bannerMessage = null;
    try {
      const outcome = await applyPlatformCutover(
        {
          targetVersion: plan.targetVersion,
          expectedPlanSha256: plan.planSha256,
          windowHours: plan.windowHours,
          autoReactivateCompat,
          retireLegacyKeys,
          force: forceOverride,
        },
        apiClient,
      );
      if (outcome.kind === "applied") {
        latestCutoverReceipt = outcome.receipt;
        bannerTone = "info";
        bannerMessage = `${outcome.receipt.cutoverId} · v${outcome.receipt.targetVersion} (${outcome.receipt.evaluatedProjects})`;
        onLog?.($t("PlatformOperations.cutover_execute_btn"), bannerMessage, true);
        await evaluatePlan();
      } else {
        if (outcome.currentPlan) {
          plan = outcome.currentPlan;
          bannerTone = "warning";
          bannerMessage = `${outcome.message} — ${$t("PlatformOperations.cutover_plan_stale_refreshed")}`;
        } else {
          bannerTone = "danger";
          bannerMessage = `[${outcome.code}] ${outcome.message}`;
        }
        onLog?.($t("PlatformOperations.cutover_execute_btn"), outcome.message, false);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      bannerTone = "danger";
      bannerMessage = msg;
      onLog?.($t("PlatformOperations.cutover_execute_btn"), msg, false);
    } finally {
      executingCutover = false;
    }
  }

  async function runBatchRetire(dryRun: boolean) {
    if (retiringKeys) return;
    retiringKeys = true;
    confirmBatchRetire = false;
    bannerMessage = null;
    try {
      const outcome = await retirePlatformLegacyApiKeys(
        {
          projectRef: projectFilter,
          windowHours: parsedWindowHours(),
          dryRun,
          force: forceOverride,
        },
        apiClient,
      );
      if (outcome.kind === "completed") {
        latestRetireReceipt = outcome.receipt;
        bannerTone = "info";
        bannerMessage = `${dryRun ? "dry-run" : "applied"}: retired=${outcome.receipt.retiredCount}, blocked=${outcome.receipt.blockedCount}`;
        onLog?.(
          dryRun ? $t("PlatformOperations.cutover_retire_dry_run") : $t("PlatformOperations.cutover_retire_apply"),
          bannerMessage,
          true,
        );
        if (!dryRun) await evaluatePlan();
      } else {
        if (outcome.receipt) latestRetireReceipt = outcome.receipt;
        bannerTone = "warning";
        bannerMessage = `[${outcome.code}] ${outcome.message}`;
        onLog?.($t("PlatformOperations.cutover_retire_apply"), outcome.message, false);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      bannerTone = "danger";
      bannerMessage = msg;
      onLog?.($t("PlatformOperations.cutover_retire_apply"), msg, false);
    } finally {
      retiringKeys = false;
    }
  }

  onMount(() => {
    void evaluatePlan();
  });
</script>

<DataPanel title={$t("PlatformOperations.cutover_title")} headingLevel="h3">
  {#snippet actions()}
    <div class="flex flex-wrap items-center gap-2">
      {#if plan}
        <StatusBadge
          status={plan.ready ? "success" : "warning"}
          label={$t(plan.ready ? "PlatformOperations.cutover_plan_ready" : "PlatformOperations.cutover_plan_blocked")}
        />
      {/if}
      <Button type="button" size="sm" variant="outline" onclick={() => void evaluatePlan()} disabled={loadingPlan}>
        {#if loadingPlan}<Loader2 size={12} class="animate-spin" />{:else}<RefreshCw size={12} />{/if}
        {$t("PlatformOperations.cutover_evaluate_plan")}
      </Button>
    </div>
  {/snippet}

  <div class="space-y-4">
    <p class="text-xs text-muted-foreground">{$t("PlatformOperations.cutover_subtitle")}</p>

    <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
      <label class="space-y-1 text-xs">
        <span class="font-semibold text-muted-foreground">{$t("PlatformOperations.cutover_target_version")}</span>
        <Input bind:value={targetVersion} placeholder="2.0.0" class="font-mono text-xs" />
      </label>
      <label class="space-y-1 text-xs">
        <span class="font-semibold text-muted-foreground">{$t("PlatformOperations.cutover_window_hours")}</span>
        <Input type="number" bind:value={windowHoursText} min={1} max={8760} class="font-mono text-xs" />
      </label>
      <label class="space-y-1 text-xs">
        <span class="font-semibold text-muted-foreground">{$t("PlatformOperations.cutover_project_filter")}</span>
        <Input bind:value={projectFilter} placeholder="default" class="font-mono text-xs" />
      </label>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/20 p-3 text-xs">
      <div class="flex flex-wrap items-center gap-4">
        <label class="inline-flex items-center gap-1.5">
          <input type="checkbox" bind:checked={autoReactivateCompat} class="rounded border" />
          <span>{$t("PlatformOperations.cutover_auto_reactivate")}</span>
        </label>
        <label class="inline-flex items-center gap-1.5">
          <input type="checkbox" bind:checked={retireLegacyKeys} class="rounded border" />
          <span>{$t("PlatformOperations.cutover_retire_legacy_keys")}</span>
        </label>
        <label class="inline-flex items-center gap-1.5 text-destructive">
          <input type="checkbox" bind:checked={forceOverride} class="rounded border" />
          <span>{$t("PlatformOperations.cutover_force_override")}</span>
        </label>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={retiringKeys}
          onclick={() => void runBatchRetire(true)}
        >
          {#if retiringKeys}<Loader2 size={12} class="animate-spin" />{:else}<KeyRound size={12} />{/if}
          {$t("PlatformOperations.cutover_retire_dry_run")}
        </Button>

        {#if confirmBatchRetire}
          <Button type="button" size="sm" variant="destructive" disabled={retiringKeys} onclick={() => void runBatchRetire(false)}>
            {$t("PlatformOperations.cutover_retire_confirm")}
          </Button>
          <Button type="button" size="sm" variant="ghost" onclick={() => { confirmBatchRetire = false; }}>
            {$t("Common.cancel")}
          </Button>
        {:else}
          <Button type="button" size="sm" variant="outline" disabled={retiringKeys} onclick={() => { confirmBatchRetire = true; }}>
            {$t("PlatformOperations.cutover_retire_apply")}
          </Button>
        {/if}

        {#if confirmCutover}
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={!plan || executingCutover}
            onclick={() => void runCutover()}
          >
            {#if executingCutover}<Loader2 size={12} class="animate-spin" />{:else}<ArrowRightLeft size={12} />{/if}
            {$t("PlatformOperations.cutover_confirm_btn")}
          </Button>
          <Button type="button" size="sm" variant="ghost" onclick={() => { confirmCutover = false; }}>
            {$t("Common.cancel")}
          </Button>
        {:else}
          <Button
            type="button"
            size="sm"
            disabled={!plan || executingCutover || (!plan.ready && !forceOverride)}
            onclick={() => { confirmCutover = true; }}
          >
            <ArrowRightLeft size={12} />
            {$t("PlatformOperations.cutover_execute_btn")}
          </Button>
        {/if}
      </div>
    </div>

    {#if bannerMessage}
      <FeedbackNotice tone={bannerTone} message={bannerMessage} />
    {/if}

    {#if plan}
      <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
        <MetricBlock label={$t("PlatformOperations.cutover_total_projects")} value={plan.totalProjects} />
        <MetricBlock label={$t("PlatformOperations.cutover_ready_projects")} value={plan.readyProjects} trendTone="positive" />
        <MetricBlock
          label={$t("PlatformOperations.cutover_blocked_projects")}
          value={plan.blockedProjects}
          trendTone={plan.blockedProjects > 0 ? "negative" : "neutral"}
        />
        <MetricBlock
          label={$t("PlatformOperations.cutover_compat_epoch")}
          value={`v${plan.minSupportedCompatEpoch} → v${plan.targetCompatEpoch}`}
        />
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/10 px-3 py-2 font-mono text-[11px] text-muted-foreground">
        <span>{$t("PlatformOperations.cutover_plan_sha256")}: {plan.planSha256}</span>
        <span>{plan.generatedAt}</span>
      </div>

      {#if plan.tenants.length > 0}
        <div class="max-h-80 overflow-auto rounded-lg border">
          <Table.Root class="w-full text-left text-xs">
            <Table.Header class="sticky top-0 border-b bg-muted/30">
              <Table.Row>
                <Table.Head class="px-3 py-2">{$t("PlatformOperations.cutover_tenant_col")}</Table.Head>
                <Table.Head class="px-3 py-2">{$t("PlatformOperations.cutover_signals_col")}</Table.Head>
                <Table.Head class="px-3 py-2">{$t("PlatformOperations.cutover_functions_col")}</Table.Head>
                <Table.Head class="px-3 py-2">{$t("PlatformOperations.cutover_keys_col")}</Table.Head>
                <Table.Head class="px-3 py-2">{$t("PlatformOperations.cutover_blockers_col")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body class="divide-y">
              {#each plan.tenants as tenant (tenant.projectRef)}
                <Table.Row class="align-top">
                  <Table.Cell class="px-3 py-2 font-mono">
                    <div class="font-semibold">{tenant.projectRef}</div>
                    <div class="mt-1">
                      <StatusBadge status={tenant.ready ? "success" : "danger"} label={tenant.status} />
                    </div>
                  </Table.Cell>
                  <Table.Cell class="px-3 py-2 font-mono">
                    {#if tenant.deprecatedSignals.length === 0}
                      <span class="text-muted-foreground">{$t("PlatformOperations.cutover_no_signals")}</span>
                    {:else}
                      <div class="space-y-1">
                        {#each tenant.deprecatedSignals as sig (`${sig.plane}:${sig.signal}`)}
                          <div>{sig.signal} ({sig.plane}): <b>{sig.countInWindow}</b></div>
                        {/each}
                      </div>
                    {/if}
                  </Table.Cell>
                  <Table.Cell class="px-3 py-2 font-mono">
                    {#if tenant.hardBlockedFunctions.length > 0}
                      <div class="text-destructive">hard: {tenant.hardBlockedFunctions.join(", ")}</div>
                    {/if}
                    {#if tenant.autoReactivatableFunctions.length > 0}
                      <div class="text-muted-foreground">auto: {tenant.autoReactivatableFunctions.join(", ")}</div>
                    {/if}
                    {#if tenant.hardBlockedFunctions.length === 0 && tenant.autoReactivatableFunctions.length === 0}
                      <span class="text-muted-foreground">OK</span>
                    {/if}
                  </Table.Cell>
                  <Table.Cell class="px-3 py-2">
                    {#if !tenant.legacyApiKeysEnabled}
                      <StatusBadge status="success" label={$t("PlatformOperations.cutover_keys_retired")} />
                    {:else if tenant.legacyApiKeysReadyToRetire}
                      <StatusBadge status="info" label={$t("PlatformOperations.cutover_keys_ready")} />
                    {:else}
                      <StatusBadge status="warning" label={$t("PlatformOperations.cutover_keys_active")} />
                    {/if}
                  </Table.Cell>
                  <Table.Cell class="px-3 py-2">
                    {#if tenant.blockers.length === 0 && tenant.catalogGucOffenders.length === 0}
                      <span class="text-muted-foreground">—</span>
                    {:else}
                      <div class="space-y-1">
                        {#each tenant.blockers as blk (`${blk.code}:${blk.message}`)}
                          <div class="flex items-start gap-1 {blk.hard ? 'text-destructive' : 'text-muted-foreground'}">
                            <ShieldAlert size={12} class="mt-0.5 shrink-0" />
                            <span>[{blk.code}] {blk.message}</span>
                          </div>
                        {/each}
                        {#each tenant.catalogGucOffenders as off (`${off.schemaName}.${off.objectName}:${off.claimField}`)}
                          <div class="font-mono text-[11px] text-destructive">
                            [{off.ruleCode}] {off.objectKind} {off.schemaName}.{off.objectName} ({off.claimField})
                          </div>
                        {/each}
                      </div>
                    {/if}
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {/if}
    {/if}

    {#if latestCutoverReceipt}
      <div class="rounded-lg border bg-muted/20 p-3 font-mono text-xs">
        <div class="font-sans font-semibold">{$t("PlatformOperations.cutover_receipt_title")}</div>
        <div class="mt-1 text-muted-foreground">
          id={latestCutoverReceipt.cutoverId} · target=v{latestCutoverReceipt.targetVersion} · retiredKeys={latestCutoverReceipt.retiredLegacyKeyProjects.length} · sha256={latestCutoverReceipt.verifiedPlanSha256.slice(0, 16)}
        </div>
      </div>
    {/if}

    {#if latestRetireReceipt}
      <div class="rounded-lg border bg-muted/20 p-3 font-mono text-xs">
        <div class="font-sans font-semibold">{$t("PlatformOperations.cutover_retire_receipt_title")}</div>
        <div class="mt-1 text-muted-foreground">
          dryRun={String(latestRetireReceipt.dryRun)} · retired={latestRetireReceipt.retiredCount} · blocked={latestRetireReceipt.blockedCount} · executedAt={latestRetireReceipt.executedAt}
        </div>
      </div>
    {/if}
  </div>
</DataPanel>
