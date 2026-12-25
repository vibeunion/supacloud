<script lang="ts">
  import { page } from "$app/state";
  import {
    ArrowUpCircle,
    Clock,
    Database,
    GitBranch,
    GitCompare,
    GitPullRequest,
    Loader2,
    Plus,
    ShieldCheck,
    Trash2,
    TriangleAlert,
  } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import { t } from "svelte-i18n";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import Badge from "@svadmin/ui/components/ui/badge/badge.svelte";
  import Modal from "@svadmin/ui/components/Modal.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge, { type Status as BadgeStatus } from "@svadmin/ui/components/content/StatusBadge.svelte";
  import BranchAutomationPanels from "./BranchAutomationPanels.svelte";
  import BranchInspectModals from "./BranchInspectModals.svelte";
  import type {
    Branch,
    BranchDataMode,
    BranchSchemaDiffReport,
    PreviewSummary,
    PromotionEntry,
    PromotionPlan,
  } from "./branch-types";

  interface PromotionResult {
    applied: PromotionEntry[];
    plan: PromotionPlan;
  }

  interface ReplacementResult {
    backup_database: string;
  }

  class ApiOperationError extends Error {
    payload: Record<string, unknown>;
    constructor(message: string, payload: Record<string, unknown>) {
      super(message);
      this.name = "ApiOperationError";
      this.payload = payload;
    }
  }

  const projectRef = $derived(page.params.ref);
  const queryClient = useQueryClient();

  let showCreate = $state(false);
  let branchName = $state("");
  let dataMode = $state<BranchDataMode>("schema_only");
  let msg = $state<string | null>(null);
  let errMsg = $state<string | null>(null);
  let promoteTarget = $state<Branch | null>(null);
  let promotionPlan = $state<PromotionPlan | null>(null);
  let promotionError = $state<string | null>(null);
  let promotionNeedsRefresh = $state(false);
  let confirmDestructive = $state(false);
  let replaceTarget = $state<Branch | null>(null);
  let replaceConfirmation = $state("");
  let replaceError = $state<string | null>(null);
  let replacementRecoveryRequired = $state(false);
  const replaceExpected = $derived(replaceTarget ? `REPLACE ${projectRef} WITH ${replaceTarget.ref}` : "");

  let showAutoBranch = $state(false);
  let showPitrPlanner = $state(false);
  let snapshotTemplateRefreshing = $state(false);

  let previewTarget = $state<Branch | null>(null);
  let previewSummary = $state<PreviewSummary | null>(null);
  let previewLoading = $state(false);
  let previewError = $state<string | null>(null);
  let prCommentPosting = $state(false);

  let diffTarget = $state<Branch | null>(null);
  let diffReport = $state<BranchSchemaDiffReport | null>(null);
  let diffLoading = $state(false);
  let diffError = $state<string | null>(null);

  const createModeOptions = $derived([
    { value: "schema_only", label: $t("Branches.schema_only_recommended") },
    { value: "full_clone", label: $t("Branches.schema_and_data") },
  ]);

  function flashSuccess(message: string, duration = 4000) {
    msg = message;
    setTimeout(() => { if (msg === message) msg = null; }, duration);
  }

  async function refreshSnapshotTemplate() {
    if (!projectRef || snapshotTemplateRefreshing) return;
    snapshotTemplateRefreshing = true;
    errMsg = null;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/branches/snapshot-template`, { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as { template_db?: string; error?: string; message?: string };
      if (!res.ok) throw new Error(data.error || data.message || $t("Branches.snapshot_template_failed"));
      const dbLabel = data.template_db || `supa_${projectRef}__tpl`;
      flashSuccess($t("Branches.snapshot_template_done", { values: { db: dbLabel } }));
    } catch (cause) {
      errMsg = cause instanceof Error ? cause.message : $t("Branches.snapshot_template_failed");
    } finally {
      snapshotTemplateRefreshing = false;
    }
  }

  async function openSchemaDiff(branch: Branch) {
    diffTarget = branch;
    diffReport = null;
    diffError = null;
    diffLoading = true;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/branches/${branch.ref}/schema-diff`);
      const data = (await res.json().catch(() => ({}))) as BranchSchemaDiffReport & { error?: string; message?: string };
      if (!res.ok) throw new Error(data.error || data.message || $t("Branches.diff_failed"));
      diffReport = data;
    } catch (cause) {
      diffError = cause instanceof Error ? cause.message : $t("Branches.diff_failed");
    } finally {
      diffLoading = false;
    }
  }

  async function openPreviewWizard(branch: Branch) {
    previewTarget = branch;
    previewSummary = null;
    previewError = null;
    previewLoading = true;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/branches/${branch.ref}/preview-summary`);
      const data = (await res.json().catch(() => ({}))) as PreviewSummary & { error?: string; message?: string };
      if (!res.ok) throw new Error(data.error || data.message || $t("Branches.preview_load_failed"));
      previewSummary = data;
    } catch (cause) {
      previewError = cause instanceof Error ? cause.message : $t("Branches.preview_load_failed");
    } finally {
      previewLoading = false;
    }
  }

  async function postPrComment(branch: Branch) {
    if (!projectRef || prCommentPosting) return;
    prCommentPosting = true;
    errMsg = null;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/branches/${branch.ref}/pr-comment`, { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      if (!res.ok) throw new Error(data.error || data.message || $t("Branches.pr_comment_failed"));
      flashSuccess($t("Branches.pr_comment_posted"));
      await queryClient.invalidateQueries({ queryKey: ["branches", projectRef] });
      if (previewTarget?.ref === branch.ref) await openPreviewWizard(branch);
    } catch (cause) {
      errMsg = cause instanceof Error ? cause.message : $t("Branches.pr_comment_failed");
    } finally {
      prCommentPosting = false;
    }
  }

  function operationError(data: unknown, fallback: string): ApiOperationError {
    const payload = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const lines = [typeof payload.error === "string" ? payload.error : typeof payload.message === "string" ? payload.message : fallback];
    if (Array.isArray(payload.applied) && payload.applied.length > 0) {
      const versions = payload.applied
        .map((entry) => (entry && typeof entry === "object" ? (entry as Record<string, unknown>).version : null))
        .filter((version): version is string => typeof version === "string");
      lines.push($t("Branches.applied_before_failure", { values: { versions: versions.join(", ") || payload.applied.length } }));
    }
    if (payload.recovery_required === true) {
      const recoveryDatabase = typeof payload.recovery_database === "string" ? payload.recovery_database : null;
      const recoveryTarget = recoveryDatabase || (typeof payload.backup_database === "string" ? payload.backup_database : null);
      lines.push(
        recoveryTarget
          ? $t("Branches.manual_recovery_with_database", { values: { database: recoveryTarget } })
          : $t("Branches.manual_recovery"),
      );
    }
    return new ApiOperationError(lines.join(" "), payload);
  }

  const branchesQuery = createQuery(() => ({
    queryKey: ["branches", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/branches`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || data.message || $t("Branches.load_failed"));
      return (data.branches || []) as Branch[];
    },
    refetchInterval: 5000,
  }));

  const branches = $derived((branchesQuery.data as Branch[]) || []);
  const isLoading = $derived(branchesQuery.isPending);
  const loadError = $derived(branchesQuery.error?.message || null);

  const createBranchMut = createMutation(() => ({
    mutationFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/branches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: branchName.trim(), data_mode: dataMode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || data.message || $t("Branches.create_failed"));
      return data;
    },
    onSuccess: () => {
      showCreate = false;
      branchName = "";
      dataMode = "schema_only";
      flashSuccess($t("Branches.created"));
      queryClient.invalidateQueries({ queryKey: ["branches", projectRef] });
    },
    onError: (err: unknown) => {
      errMsg = err instanceof Error ? err.message : String(err);
    },
  }));

  const deleteBranchMut = createMutation(() => ({
    mutationFn: async (branchRef: string) => {
      const res = await apiClient(`/v1/projects/${projectRef}/branches/${branchRef}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || data.message || $t("Branches.delete_failed"));
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["branches", projectRef] });
    },
  }));

  const promotionPlanMut = createMutation(() => ({
    mutationFn: async (branchRef: string): Promise<PromotionPlan> => {
      const res = await apiClient(`/v1/projects/${projectRef}/branches/${branchRef}/promote/plan`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || data.message || $t("Branches.plan_failed"));
      return data as PromotionPlan;
    },
    onSuccess: (plan) => {
      promotionPlan = plan;
      promotionError = null;
      promotionNeedsRefresh = false;
    },
    onError: (err: unknown) => {
      promotionError = err instanceof Error ? err.message : String(err);
    },
  }));

  const promoteBranchMut = createMutation(() => ({
    mutationFn: async (input: { branchRef: string; plan: PromotionPlan }): Promise<PromotionResult> => {
      const res = await apiClient(`/v1/projects/${projectRef}/branches/${input.branchRef}/promote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "migrations",
          plan_checksum: input.plan.plan_checksum,
          confirm_destructive: confirmDestructive,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw operationError(data, $t("Branches.promote_failed"));
      return data as PromotionResult;
    },
    onSuccess: (result) => {
      const appliedCount = result.applied?.length || 0;
      closePromotion();
      flashSuccess(appliedCount > 0 ? $t("Branches.promoted", { values: { count: appliedCount } }) : $t("Branches.up_to_date"), 5000);
      queryClient.invalidateQueries({ queryKey: ["branches", projectRef] });
      queryClient.invalidateQueries({ queryKey: ["database_migrations", projectRef] });
    },
    onError: (err: unknown) => {
      promotionError = err instanceof Error ? err.message : String(err);
      if (err instanceof ApiOperationError) {
        const plan = err.payload.plan;
        if (plan && typeof plan === "object") promotionPlan = plan as PromotionPlan;
        if (Array.isArray(err.payload.applied) && err.payload.applied.length > 0) {
          promotionNeedsRefresh = true;
          queryClient.invalidateQueries({ queryKey: ["database_migrations", projectRef] });
        }
        if (err.payload.code === "promotion_plan_changed" || err.payload.code === "promotion_readback_failed") {
          promotionNeedsRefresh = true;
        }
      }
    },
  }));

  const replaceDatabaseMut = createMutation(() => ({
    mutationFn: async (branchRef: string): Promise<ReplacementResult> => {
      const res = await apiClient(`/v1/projects/${projectRef}/branches/${branchRef}/promote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "replace_database", confirmation: replaceConfirmation }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw operationError(data, $t("Branches.replace_failed"));
      if (!data || typeof data !== "object" || typeof (data as Record<string, unknown>).backup_database !== "string") {
        throw operationError({
          ...(data && typeof data === "object" ? (data as Record<string, unknown>) : {}),
          error: $t("Branches.backup_evidence_missing"),
          replacement_committed: true,
          recovery_required: true,
        }, $t("Branches.replace_backup_missing"));
      }
      return data as ReplacementResult;
    },
    onSuccess: (result) => {
      replaceTarget = null;
      replaceConfirmation = "";
      replacementRecoveryRequired = false;
      flashSuccess($t("Branches.replaced", { values: { database: result.backup_database } }), 6000);
      queryClient.invalidateQueries({ queryKey: ["branches", projectRef] });
    },
    onError: (err: unknown) => {
      replaceError = err instanceof Error ? err.message : String(err);
      replacementRecoveryRequired = err instanceof ApiOperationError && err.payload.recovery_required === true;
    },
  }));

  function handleCreate() {
    errMsg = null;
    if (!branchName.trim()) {
      errMsg = $t("Branches.name_required");
      return;
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(branchName.trim())) {
      errMsg = $t("Branches.name_invalid");
      return;
    }
    createBranchMut.mutate();
  }

  function openPromotion(branch: Branch) {
    errMsg = null;
    promoteTarget = branch;
    promotionPlan = null;
    promotionError = null;
    promotionNeedsRefresh = false;
    confirmDestructive = false;
    promotionPlanMut.mutate(branch.ref);
  }

  function closePromotion() {
    promoteTarget = null;
    promotionPlan = null;
    promotionError = null;
    promotionNeedsRefresh = false;
    confirmDestructive = false;
  }

  function openReplacement(branch: Branch) {
    closePromotion();
    replaceTarget = branch;
    replaceConfirmation = "";
    replaceError = null;
    replacementRecoveryRequired = false;
    errMsg = null;
  }

  function branchBadge(status: Branch["status"]): { tone: BadgeStatus; label: string } {
    switch (status) {
      case "active":
        return { tone: "success", label: $t("Branches.status_active") };
      case "creating":
        return { tone: "info", label: $t("Branches.status_creating") };
      case "deleting":
        return { tone: "warning", label: $t("Branches.status_deleting") };
      case "error":
        return { tone: "danger", label: $t("Branches.status_error") };
      default:
        return { tone: "neutral", label: status };
    }
  }
</script>

<div class="space-y-6">
  <div class="flex flex-wrap items-center justify-between gap-4">
    <div>
      <h2 class="flex items-center gap-2 text-lg font-semibold">
        <GitBranch class="h-5 w-5 text-primary" />
        {$t("Branches.title")}
      </h2>
      <p class="mt-1 text-sm text-muted-foreground">{$t("Branches.subtitle")}</p>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" type="button" disabled={snapshotTemplateRefreshing} onclick={refreshSnapshotTemplate}>
        {#if snapshotTemplateRefreshing}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Database class="h-3.5 w-3.5 text-primary" />{/if}
        {$t("Branches.snapshot_template_refresh")}
      </Button>
      <Button variant="outline" size="sm" type="button" onclick={() => { showPitrPlanner = !showPitrPlanner; }}>
        <Clock class="h-3.5 w-3.5 text-primary" />
        {$t("Branches.pitr_toggle")}
      </Button>
      <Button variant="outline" size="sm" type="button" onclick={() => { showAutoBranch = !showAutoBranch; }}>
        <GitPullRequest class="h-3.5 w-3.5 text-primary" />
        {$t("Branches.auto_pr_toggle")}
      </Button>
      {#if !showCreate}
        <Button size="sm" type="button" onclick={() => { showCreate = true; errMsg = null; }}>
          <Plus class="h-4 w-4" />
          {$t("Branches.new_branch")}
        </Button>
      {/if}
    </div>
  </div>

  <BranchAutomationPanels
    {projectRef}
    {showAutoBranch}
    {showPitrPlanner}
    onSavedMessage={(text) => flashSuccess(text)}
    onErrorMessage={(text) => { errMsg = text; }}
  />

  <DataPanel title={$t("Branches.migration_first")} description={$t("Branches.migration_first_description")}>
    <div class="flex flex-wrap items-center gap-4 text-xs">
      <a href={`/project/${projectRef}/database/migrations`} class="font-medium text-primary hover:underline">
        {$t("Migrations.title")} →
      </a>
      <a href={`/project/${projectRef}/database/visualizer`} class="font-medium text-primary hover:underline">
        {$t("DatabaseObjects.visualizer")} →
      </a>
    </div>
  </DataPanel>

  {#if msg}
    <FeedbackNotice tone="info" message={msg} />
  {/if}
  {#if errMsg}
    <FeedbackNotice tone="danger" message={errMsg} />
  {/if}

  {#if showCreate}
    <DataPanel title={$t("Branches.create_branch")}>
      <div class="space-y-3">
        <div class="flex flex-col gap-2.5 sm:flex-row sm:items-center">
          <Input
            type="text"
            bind:value={branchName}
            placeholder="e.g. feature-add-auth"
            class="min-w-0 flex-1"
            onkeydown={(event) => { if (event.key === "Enter") handleCreate(); }}
          />
          <NativeCustomizableSelect
            options={createModeOptions}
            bind:value={dataMode}
            ariaLabel={$t("Branches.data_mode")}
            class="sm:w-56"
          />
          <Button size="sm" type="button" onclick={handleCreate} disabled={createBranchMut.isPending}>
            {#if createBranchMut.isPending}<Loader2 class="h-4 w-4 animate-spin" />{:else}{$t("Branches.create")}{/if}
          </Button>
          <Button variant="outline" size="sm" type="button" onclick={() => { showCreate = false; branchName = ""; dataMode = "schema_only"; }}>
            {$t("Branches.cancel")}
          </Button>
        </div>
        <p class="text-xs text-muted-foreground">
          {dataMode === "schema_only" ? $t("Branches.schema_only_description") : $t("Branches.full_clone_description")}
        </p>
      </div>
    </DataPanel>
  {/if}

  {#if isLoading}
    <div class="flex items-center justify-center py-12">
      <Loader2 class="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
  {:else if loadError}
    <FeedbackNotice tone="danger" message={loadError} />
  {:else if branches.length === 0}
    <div class="rounded-lg border border-dashed py-12 text-center">
      <GitBranch class="mx-auto mb-2 h-8 w-8 text-muted-foreground" />
      <p class="text-sm text-muted-foreground">{$t("Branches.empty")}</p>
    </div>
  {:else}
    <div class="space-y-3">
      {#each branches as branch (branch.ref)}
        {let badge = $derived(branchBadge(branch.status))}
        <div class="rounded-lg border bg-card p-4">
          <div class="flex flex-wrap items-start justify-between gap-4">
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="truncate font-mono text-sm font-medium">{branch.name}</span>
                <StatusBadge status={badge.tone} label={badge.label} />
                <Badge variant="secondary">
                  {branch.data_mode === "schema_only" ? $t("Branches.schema_only") : $t("Branches.schema_and_data")}
                </Badge>
                {#if branch.pr_number}
                  <Badge variant="outline" class="font-mono">
                    <GitPullRequest class="mr-1 h-3 w-3 text-primary" />
                    PR #{branch.pr_number}
                  </Badge>
                {/if}
                {#if branch.git_commit}
                  <Badge variant="secondary" class="font-mono">{branch.git_commit.slice(0, 7)}</Badge>
                {/if}
                {#if branch.clone_strategy}
                  <Badge variant="secondary" class="font-mono">{branch.clone_strategy}</Badge>
                {/if}
              </div>
              {#if branch.pr_title}
                <div class="mt-0.5 truncate text-xs text-foreground/80">{branch.pr_title}</div>
              {/if}
              <div class="mt-1 text-xs text-muted-foreground">
                {$t("Branches.created_at", { values: { timestamp: new Date(branch.created_at).toLocaleString() } })}
              </div>
              {#if branch.error}
                <div class="mt-2 text-xs text-destructive">{branch.error}</div>
              {/if}
            </div>
            <div class="flex shrink-0 flex-wrap items-center gap-2">
              {#if branch.status === "active"}
                <Button variant="outline" size="sm" type="button" onclick={() => openPreviewWizard(branch)} title={$t("Branches.preview_pipeline")}>
                  <GitPullRequest class="h-3.5 w-3.5 text-primary" />
                  {$t("Branches.preview_pipeline")}
                </Button>
                <Button variant="outline" size="sm" type="button" onclick={() => openSchemaDiff(branch)} title={$t("Branches.schema_diff")}>
                  <GitCompare class="h-3.5 w-3.5 text-primary" />
                  {$t("Branches.schema_diff")}
                </Button>
                <Button variant="outline" size="sm" type="button" onclick={() => openPromotion(branch)} title={$t("Branches.review_migrations_title")}>
                  <ArrowUpCircle class="h-3.5 w-3.5 text-primary" />
                  {$t("Branches.review_migrations")}
                </Button>
              {/if}
              <Button
                variant="outline"
                size="sm"
                type="button"
                onclick={() => deleteBranchMut.mutate(branch.ref)}
                disabled={deleteBranchMut.isPending || branch.status === "deleting"}
                title={$t("Branches.delete_title")}
              >
                <Trash2 class="h-3.5 w-3.5 text-destructive" />
                {$t("Branches.delete")}
              </Button>
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>

<Modal
  open={Boolean(promoteTarget)}
  width="42rem"
  footer={false}
  onCancel={closePromotion}
>
  {#snippet title()}
    <div class="flex items-start gap-2.5">
      <ShieldCheck class="mt-0.5 h-5 w-5 shrink-0 text-primary" />
      <div>
        <div class="text-base font-semibold">{$t("Branches.promote_title", { values: { name: promoteTarget?.name ?? "" } })}</div>
        <p class="mt-0.5 text-xs font-normal text-muted-foreground">{$t("Branches.promote_description")}</p>
      </div>
    </div>
  {/snippet}

  <div class="space-y-4">
    {#if promotionPlanMut.isPending}
      <div class="flex items-center justify-center gap-2 rounded-md border py-10 text-sm text-muted-foreground">
        <Loader2 class="h-4 w-4 animate-spin" />
        {$t("Branches.building_plan")}
      </div>
    {:else if promotionError}
      <FeedbackNotice tone="danger" message={promotionError}>
        {#snippet action()}
          {#if promotionNeedsRefresh}
            <Button
              variant="outline"
              size="sm"
              type="button"
              onclick={() => promoteTarget && promotionPlanMut.mutate(promoteTarget.ref)}
              disabled={promotionPlanMut.isPending}
            >
              {$t("Branches.refresh_plan")}
            </Button>
          {/if}
        {/snippet}
      </FeedbackNotice>
    {:else if !promotionPlan}
      <FeedbackNotice tone="info" message={$t("Branches.no_plan")} />
    {:else}
      <div class="grid grid-cols-3 gap-3 text-center text-xs">
        <div class="rounded-md border p-3"><div class="text-lg font-semibold">{promotionPlan.pending.length}</div><div class="text-muted-foreground">{$t("Branches.pending")}</div></div>
        <div class="rounded-md border p-3"><div class="text-lg font-semibold">{promotionPlan.applied.length}</div><div class="text-muted-foreground">{$t("Branches.applied")}</div></div>
        <div class="rounded-md border p-3"><div class="text-lg font-semibold">{promotionPlan.blocked.length}</div><div class="text-muted-foreground">{$t("Branches.blocked")}</div></div>
      </div>

      <div class="rounded-md border bg-muted/30 p-3 text-xs">
        <div class="text-muted-foreground">{$t("Branches.reviewed_plan_checksum")}</div>
        <div class="mt-1 break-all font-mono">{promotionPlan.plan_checksum}</div>
      </div>

      {#if promotionPlan.pending.length > 0}
        <div class="max-h-64 space-y-2 overflow-y-auto">
          <h4 class="text-sm font-medium">{$t("Branches.pending_migrations")}</h4>
          {#each promotionPlan.pending as migration (migration.version)}
            <div class="flex items-start justify-between gap-3 rounded-md border p-3 text-xs">
              <div class="min-w-0">
                <div class="font-mono font-medium">{migration.version} · {migration.name || $t("Branches.unnamed")}</div>
                <div class="mt-1 text-muted-foreground">{$t("Branches.statement_count", { values: { count: migration.statement_count, checksum: migration.checksum.slice(0, 12) } })}</div>
                <details class="mt-2">
                  <summary class="cursor-pointer text-foreground">{$t("Branches.review_sql")}</summary>
                  <div class="mt-2 space-y-2">
                    {#each migration.statements || [] as statement, index (`${migration.version}-${index}`)}
                      <pre class="max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-2 font-mono text-[11px]" aria-label={$t("Branches.migration_statement", { values: { index: index + 1 } })}>{statement}</pre>
                    {/each}
                    {#if !migration.statements?.length}
                      <div class="text-muted-foreground">{$t("Branches.sql_unavailable")}</div>
                    {/if}
                  </div>
                </details>
              </div>
              {#if migration.destructive}
                <StatusBadge status="danger" label={$t("Branches.destructive")} />
              {/if}
            </div>
          {/each}
        </div>
      {/if}

      {#if promotionPlan.blocked.length > 0}
        <div class="space-y-2">
          <h4 class="flex items-center gap-1.5 text-sm font-medium text-destructive"><TriangleAlert class="h-4 w-4" />{$t("Branches.blocking_findings")}</h4>
          {#each promotionPlan.blocked as blocker (`${blocker.code}-${blocker.version}`)}
            <div class="rounded-md border border-destructive/25 bg-destructive/5 p-3 text-xs text-destructive">
              <div class="font-mono">[{blocker.code}] {blocker.version}</div>
              <div class="mt-1">{blocker.message}</div>
            </div>
          {/each}
        </div>
      {/if}

      {#if promotionPlan.warnings.length > 0}
        <ul class="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
          {#each promotionPlan.warnings as warning (warning)}
            <li>{warning}</li>
          {/each}
        </ul>
      {/if}

      {#if promotionPlan.requires_destructive_confirmation}
        <label class="flex items-start gap-2 rounded-md border bg-muted/30 p-3 text-xs">
          <input class="mt-0.5 accent-primary" type="checkbox" bind:checked={confirmDestructive} />
          <span>{$t("Branches.destructive_confirmation")}</span>
        </label>
      {/if}
    {/if}

    <div class="flex flex-col-reverse justify-between gap-3 border-t pt-4 sm:flex-row">
      <Button
        variant="destructive"
        size="sm"
        type="button"
        onclick={() => promoteTarget && openReplacement(promoteTarget)}
        disabled={promotionPlanMut.isPending || promoteBranchMut.isPending}
      >
        <Database class="h-3.5 w-3.5" />
        {$t("Branches.replace_database")}
      </Button>
      <div class="flex justify-end gap-2">
        <Button variant="outline" size="sm" type="button" onclick={closePromotion} disabled={promoteBranchMut.isPending}>
          {$t("Branches.cancel")}
        </Button>
        <Button
          size="sm"
          type="button"
          onclick={() => promotionPlan && promoteTarget && promoteBranchMut.mutate({ branchRef: promoteTarget.ref, plan: promotionPlan })}
          disabled={!promotionPlan || promotionNeedsRefresh || !promotionPlan.safe_to_apply || promotionPlan.pending.length === 0 || (promotionPlan.requires_destructive_confirmation && !confirmDestructive) || promoteBranchMut.isPending}
        >
          {#if promoteBranchMut.isPending}<Loader2 class="h-4 w-4 animate-spin" />{:else if promotionPlan?.pending.length === 0}{$t("Branches.up_to_date_short")}{:else}{$t("Branches.apply_migrations", { values: { count: promotionPlan?.pending.length || 0 } })}{/if}
        </Button>
      </div>
    </div>
  </div>
</Modal>

<Modal
  open={Boolean(replaceTarget)}
  width="32rem"
  footer={false}
  closable={!replacementRecoveryRequired && !replaceDatabaseMut.isPending}
  maskClosable={!replacementRecoveryRequired && !replaceDatabaseMut.isPending}
  escToClose={!replacementRecoveryRequired && !replaceDatabaseMut.isPending}
  onCancel={() => {
    if (!replacementRecoveryRequired && !replaceDatabaseMut.isPending) {
      replaceTarget = null;
      replaceConfirmation = "";
      replaceError = null;
    }
  }}
>
  {#snippet title()}
    <div class="flex items-start gap-2.5">
      <TriangleAlert class="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
      <div>
        <div class="text-base font-semibold text-destructive">{$t("Branches.replace_database")}</div>
        <p class="mt-0.5 text-xs font-normal text-muted-foreground">{$t("Branches.replace_description")}</p>
      </div>
    </div>
  {/snippet}

  <div class="space-y-4">
    <div class="rounded-md border border-destructive/25 bg-destructive/5 p-3 text-xs">
      <span>{$t("Branches.replace_confirmation_prefix")}</span>
      <code class="font-mono text-destructive">{replaceExpected}</code>
      <span>{$t("Branches.replace_confirmation_suffix")}</span>
    </div>
    <Input
      bind:value={replaceConfirmation}
      class="font-mono text-sm"
      placeholder={replaceExpected}
      autocomplete="off"
    />
    {#if replaceError}
      <FeedbackNotice tone="danger" message={replaceError} />
    {/if}
    {#if replacementRecoveryRequired}
      <FeedbackNotice tone="warning" message={$t("Branches.replacement_recovery_required")} />
    {/if}
    <div class="flex justify-end gap-2">
      <Button
        variant="outline"
        size="sm"
        type="button"
        onclick={() => { replaceTarget = null; replaceConfirmation = ""; replaceError = null; }}
        disabled={replacementRecoveryRequired || replaceDatabaseMut.isPending}
      >
        {$t("Branches.cancel")}
      </Button>
      <Button
        variant="destructive"
        size="sm"
        type="button"
        onclick={() => replaceTarget && replaceDatabaseMut.mutate(replaceTarget.ref)}
        disabled={replacementRecoveryRequired || replaceConfirmation !== replaceExpected || replaceDatabaseMut.isPending}
      >
        {#if replaceDatabaseMut.isPending}<Loader2 class="h-4 w-4 animate-spin" />{:else}{$t("Branches.replace_database")}{/if}
      </Button>
    </div>
  </div>
</Modal>

<BranchInspectModals
  {diffTarget}
  {diffReport}
  {diffLoading}
  {diffError}
  onCloseDiff={() => { diffTarget = null; diffReport = null; diffError = null; }}
  {previewTarget}
  {previewSummary}
  {previewLoading}
  {previewError}
  {prCommentPosting}
  onClosePreview={() => { previewTarget = null; previewSummary = null; previewError = null; }}
  onReviewMigrations={(branch) => openPromotion(branch)}
  onPostPrComment={(branch) => void postPrComment(branch)}
/>
