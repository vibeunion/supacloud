<script lang="ts">
  import { t } from "svelte-i18n";
  import { ArrowRightLeft, Archive, DatabaseBackup, Loader2, RefreshCw, Upload } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import DescriptionList from "@svadmin/ui/components/content/DescriptionList.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import { apiClient } from "$lib/api";
  import type { ApplicationScope } from "$lib/application-dashboard";
  import {
    executeApplicationPromotion,
    executeReleaseTransfer,
    loadApplicationPromotionPlan,
    loadApplicationPromotionStatus,
    loadApplicationRollbackSnapshot,
    loadReleaseTransferPlan,
    uploadApplicationReleaseTarZst,
    type ApplicationPromotionPlan,
    type ApplicationPromotionReceipt,
    type ApplicationPromotionStatus,
    type ApplicationRollbackSnapshot,
    type ReleaseTransferPlan,
  } from "$lib/application-promote";

  interface Props {
    scope: ApplicationScope;
    latestReleaseId?: string | null;
    onRefresh: () => void;
  }

  let { scope, latestReleaseId = null, onRefresh }: Props = $props();

  let expectedManifestSha = $state("");
  let uploadingBundle = $state(false);

  let transferSourceProject = $state("");
  let transferReleaseId = $state("");
  let transferPlan = $state<ReleaseTransferPlan | null>(null);
  let transferBusy = $state(false);

  let promoteSourceProject = $state("");
  let promoteSourceEnv = $state("");
  let promoteConfigId = $state("");
  let allowUnreadySource = $state(false);
  let promotionPlan = $state<ApplicationPromotionPlan | null>(null);
  let promotionReceipt = $state<ApplicationPromotionReceipt | null>(null);
  let promotionStatus = $state<ApplicationPromotionStatus | null>(null);
  let rollbackSnapshot = $state<ApplicationRollbackSnapshot | null>(null);
  let promoteBusy = $state(false);
  let confirmPromote = $state(false);

  let noticeMsg = $state<string | null>(null);
  let noticeTone = $state<"info" | "warning" | "danger">("info");

  $effect(() => {
    const currentRef = scope.ref;
    const currentEnv = scope.environment;
    void scope.application;
    transferPlan = null;
    promotionPlan = null;
    promotionReceipt = null;
    promotionStatus = null;
    rollbackSnapshot = null;
    confirmPromote = false;
    noticeMsg = null;
    promoteSourceProject = currentRef;
    promoteSourceEnv = currentEnv === "prod" ? "staging" : "";
  });

  $effect(() => {
    if (latestReleaseId && !transferReleaseId) {
      transferReleaseId = latestReleaseId;
    }
  });

  async function handleBundleFileUpload(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || uploadingBundle) return;
    uploadingBundle = true;
    noticeMsg = null;
    try {
      const buffer = await file.arrayBuffer();
      const uploaded = await uploadApplicationReleaseTarZst(
        scope,
        buffer,
        apiClient,
        expectedManifestSha,
      );
      noticeTone = "info";
      noticeMsg = `${$t("Applications.bundle_upload_success")}: ${uploaded.release_id.slice(0, 16)}…`;
      expectedManifestSha = "";
      onRefresh();
    } catch (err: unknown) {
      noticeTone = "danger";
      noticeMsg = err instanceof Error ? err.message : String(err);
    } finally {
      uploadingBundle = false;
      input.value = "";
    }
  }

  async function previewTransfer() {
    if (transferBusy) return;
    transferBusy = true;
    noticeMsg = null;
    try {
      transferPlan = await loadReleaseTransferPlan(
        scope,
        transferSourceProject,
        transferReleaseId,
        apiClient,
      );
    } catch (err: unknown) {
      noticeTone = "danger";
      noticeMsg = err instanceof Error ? err.message : String(err);
    } finally {
      transferBusy = false;
    }
  }

  async function runTransfer() {
    if (transferBusy) return;
    transferBusy = true;
    noticeMsg = null;
    try {
      const receipt = await executeReleaseTransfer(
        scope,
        transferSourceProject,
        transferReleaseId,
        apiClient,
      );
      noticeTone = "info";
      noticeMsg = `${receipt.action}: ${receipt.candidate_release_id.slice(0, 16)}…`;
      transferPlan = null;
      onRefresh();
    } catch (err: unknown) {
      noticeTone = "danger";
      noticeMsg = err instanceof Error ? err.message : String(err);
    } finally {
      transferBusy = false;
    }
  }

  async function previewPromotionPlan() {
    if (promoteBusy) return;
    promoteBusy = true;
    confirmPromote = false;
    noticeMsg = null;
    try {
      promotionPlan = await loadApplicationPromotionPlan(
        scope,
        {
          sourceProjectRef: promoteSourceProject,
          sourceEnvironmentId: promoteSourceEnv,
          configurationId: promoteConfigId,
        },
        apiClient,
      );
    } catch (err: unknown) {
      noticeTone = "danger";
      noticeMsg = err instanceof Error ? err.message : String(err);
    } finally {
      promoteBusy = false;
    }
  }

  async function runPromotion() {
    if (promoteBusy) return;
    promoteBusy = true;
    confirmPromote = false;
    noticeMsg = null;
    try {
      const receipt = await executeApplicationPromotion(
        scope,
        {
          sourceProjectRef: promoteSourceProject,
          sourceEnvironmentId: promoteSourceEnv,
          allowUnreadySource,
          configurationId: promoteConfigId,
          expectedPlanSha256: promotionPlan?.plan_sha256,
        },
        apiClient,
      );
      promotionReceipt = receipt;
      promotionStatus = null;
      noticeTone = "info";
      noticeMsg = `${receipt.action} · mutation=${receipt.mutation_id}`;
      onRefresh();
    } catch (err: unknown) {
      noticeTone = "danger";
      noticeMsg = err instanceof Error ? err.message : String(err);
    } finally {
      promoteBusy = false;
    }
  }

  async function refreshMutationStatus() {
    if (!promotionReceipt || promoteBusy) return;
    promoteBusy = true;
    try {
      promotionStatus = await loadApplicationPromotionStatus(
        scope,
        promotionReceipt.mutation_id,
        apiClient,
      );
    } catch (err: unknown) {
      noticeTone = "danger";
      noticeMsg = err instanceof Error ? err.message : String(err);
    } finally {
      promoteBusy = false;
    }
  }

  async function inspectRollbackPointers() {
    if (promoteBusy) return;
    promoteBusy = true;
    try {
      rollbackSnapshot = await loadApplicationRollbackSnapshot(scope, apiClient);
    } catch (err: unknown) {
      noticeTone = "danger";
      noticeMsg = err instanceof Error ? err.message : String(err);
    } finally {
      promoteBusy = false;
    }
  }
</script>

<section class="space-y-4 rounded-xl border bg-card p-4">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div>
      <h2 class="flex items-center gap-2 text-base font-semibold">
        <Archive class="h-4 w-4 text-primary" />
        {$t("Applications.bundle_promote_title")}
      </h2>
      <p class="mt-0.5 text-xs text-muted-foreground">{$t("Applications.bundle_promote_desc")}</p>
    </div>
    <Button type="button" variant="outline" size="sm" disabled={promoteBusy} onclick={() => void inspectRollbackPointers()}>
      <DatabaseBackup class="h-3.5 w-3.5" />
      {$t("Applications.promote_load_rollback_btn")}
    </Button>
  </div>

  {#if noticeMsg}
    <FeedbackNotice tone={noticeTone} message={noticeMsg} />
  {/if}

  <div class="grid gap-4 lg:grid-cols-2">
    <div class="space-y-3 rounded-lg border bg-muted/15 p-3.5">
      <h3 class="text-xs font-semibold uppercase text-muted-foreground">{$t("Applications.bundle_upload_title")}</h3>
      <Input
        bind:value={expectedManifestSha}
        placeholder={$t("Applications.bundle_expected_sha_placeholder")}
        class="font-mono text-xs"
      />
      <label class="inline-flex cursor-pointer items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90">
        {#if uploadingBundle}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Upload class="h-3.5 w-3.5" />{/if}
        <span>{$t("Applications.bundle_select_file")}</span>
        <input
          type="file"
          accept=".tar.zst,.zst,application/zstd"
          class="hidden"
          disabled={uploadingBundle}
          onchange={handleBundleFileUpload}
        />
      </label>
    </div>

    <div class="space-y-3 rounded-lg border bg-muted/15 p-3.5">
      <h3 class="text-xs font-semibold uppercase text-muted-foreground">{$t("Applications.transfer_section_title")}</h3>
      <div class="grid gap-2 sm:grid-cols-2">
        <Input
          bind:value={transferSourceProject}
          placeholder={$t("Applications.transfer_source_project")}
          class="font-mono text-xs"
        />
        <Input
          bind:value={transferReleaseId}
          placeholder={$t("Applications.transfer_release_id")}
          class="font-mono text-xs"
        />
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={transferBusy} onclick={() => void previewTransfer()}>
          {$t("Applications.transfer_plan_btn")}
        </Button>
        <Button type="button" size="sm" disabled={transferBusy || !transferSourceProject.trim() || !transferReleaseId.trim()} onclick={() => void runTransfer()}>
          {$t("Applications.transfer_execute_btn")}
        </Button>
      </div>
      {#if transferPlan}
        <div class="rounded border bg-background p-2.5 font-mono text-xs">
          action=<b>{transferPlan.action}</b> · candidate={transferPlan.candidate_release_id.slice(0, 16)}… · manifest={transferPlan.source.manifest_sha256.slice(0, 16)}…
        </div>
      {/if}
    </div>
  </div>

  <div class="space-y-3 rounded-lg border bg-muted/15 p-3.5">
    <h3 class="flex items-center gap-1.5 text-xs font-semibold uppercase text-muted-foreground">
      <ArrowRightLeft class="h-3.5 w-3.5" />
      {$t("Applications.promote_section_title")} (→ {scope.ref}/{scope.environment})
    </h3>

    <div class="grid gap-2.5 sm:grid-cols-3">
      <label class="space-y-1 text-xs">
        <span class="text-muted-foreground">{$t("Applications.promote_source_project")}</span>
        <Input bind:value={promoteSourceProject} placeholder="staging-project" class="font-mono text-xs" />
      </label>
      <label class="space-y-1 text-xs">
        <span class="text-muted-foreground">{$t("Applications.promote_source_env")}</span>
        <Input bind:value={promoteSourceEnv} placeholder="staging" class="font-mono text-xs" />
      </label>
      <label class="space-y-1 text-xs">
        <span class="text-muted-foreground">{$t("Applications.promote_config_id")}</span>
        <Input bind:value={promoteConfigId} placeholder="current" class="font-mono text-xs" />
      </label>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-3">
      <label class="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        <input type="checkbox" bind:checked={allowUnreadySource} class="rounded border" />
        <span>{$t("Applications.promote_allow_unready")}</span>
      </label>

      <div class="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={promoteBusy} onclick={() => void previewPromotionPlan()}>
          {#if promoteBusy}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if}
          {$t("Applications.promote_plan_btn")}
        </Button>

        {#if confirmPromote}
          <Button type="button" variant="destructive" size="sm" disabled={promoteBusy} onclick={() => void runPromotion()}>
            {$t("Applications.promote_confirm_btn")}
          </Button>
          <Button type="button" variant="ghost" size="sm" onclick={() => { confirmPromote = false; }}>
            {$t("Common.cancel")}
          </Button>
        {:else}
          <Button
            type="button"
            size="sm"
            disabled={promoteBusy || !promoteSourceProject.trim() || !promoteSourceEnv.trim() || promotionPlan?.action === "blocked"}
            onclick={() => { confirmPromote = true; }}
          >
            {$t("Applications.promote_execute_btn")}
          </Button>
        {/if}
      </div>
    </div>

    {#if promotionPlan}
      <div class="space-y-2 rounded-lg border bg-background p-3 text-xs">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="font-mono">plan_sha256: {promotionPlan.plan_sha256.slice(0, 20)}…</span>
          <StatusBadge
            status={promotionPlan.action === "promote" ? "success" : promotionPlan.action === "blocked" ? "danger" : "info"}
            label={promotionPlan.action}
          />
        </div>
        <DescriptionList columns={3} items={[
          { label: "Source Release", value: promotionPlan.source.release_id.slice(0, 16) },
          { label: "Artifact Action", value: promotionPlan.target.artifact_action },
          { label: "Migration Ledger", value: promotionPlan.migrations.ledger_compatible ? "compatible" : "incompatible" },
          { label: "Pre-Cutover Snapshot", value: promotionPlan.backup.required ? (promotionPlan.backup.confirmed ? "confirmed" : "required") : "optional" },
          { label: "Source Smoke", value: promotionPlan.source.smoke_verified ? "verified" : "unverified" },
          { label: "Recovery Mode", value: promotionPlan.data_recovery || "opsd" },
        ]} />
        {#if promotionPlan.blockers.length > 0}
          <div class="space-y-1 rounded border border-destructive/30 bg-destructive/5 p-2 text-destructive">
            {#each promotionPlan.blockers as blocker (blocker)}
              <div>• {blocker}</div>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#if promotionReceipt}
    <div class="space-y-2 rounded-lg border bg-muted/20 p-3.5 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="font-semibold">{$t("Applications.promote_receipt_title")}</span>
        <Button type="button" variant="outline" size="sm" disabled={promoteBusy} onclick={() => void refreshMutationStatus()}>
          <RefreshCw class="h-3 w-3" />
          {$t("Applications.promote_check_status_btn")}
        </Button>
      </div>
      <DescriptionList columns={3} items={[
        { label: "Mutation ID", value: promotionReceipt.mutation_id },
        {
          label: $t("Applications.promote_pre_cutover_backup"),
          value: promotionStatus?.pre_cutover_backup_id ?? promotionReceipt.pre_cutover_backup_id ?? $t("Applications.promote_no_snapshot"),
        },
        { label: $t("Applications.activation"), value: promotionReceipt.activation_id ?? "—" },
        { label: $t("Applications.release"), value: promotionReceipt.release_id.slice(0, 16) },
        ...(promotionStatus ? [{ label: $t("Applications.status"), value: `${promotionStatus.status} (${promotionStatus.phase})` }] : []),
      ]} />
    </div>
  {/if}

  {#if rollbackSnapshot}
    <div class="rounded-lg border bg-muted/15 p-3 text-xs">
      <DescriptionList columns={2} items={[
        {
          label: $t("Applications.promote_active_pointer"),
          value: rollbackSnapshot.active
            ? `${rollbackSnapshot.active.release_id.slice(0, 16)} (${rollbackSnapshot.active.activation_id ?? "—"})`
            : "—",
        },
        {
          label: $t("Applications.promote_previous_pointer"),
          value: rollbackSnapshot.previous
            ? `${rollbackSnapshot.previous.release_id.slice(0, 16)} (${rollbackSnapshot.previous.activation_id ?? "—"})`
            : "—",
        },
      ]} />
    </div>
  {/if}
</section>
