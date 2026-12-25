<script lang="ts">
  import { t } from "svelte-i18n";
  import { ArrowUpCircle, GitCompare, GitPullRequest, Loader2 } from "lucide-svelte";
  import Modal from "@svadmin/ui/components/Modal.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import type { Branch, BranchSchemaDiffReport, PreviewSummary } from "./branch-types";

  let {
    diffTarget = null,
    diffReport = null,
    diffLoading = false,
    diffError = null,
    onCloseDiff,
    previewTarget = null,
    previewSummary = null,
    previewLoading = false,
    previewError = null,
    prCommentPosting = false,
    onClosePreview,
    onReviewMigrations,
    onPostPrComment,
  }: {
    diffTarget?: Branch | null;
    diffReport?: BranchSchemaDiffReport | null;
    diffLoading?: boolean;
    diffError?: string | null;
    onCloseDiff?: () => void;
    previewTarget?: Branch | null;
    previewSummary?: PreviewSummary | null;
    previewLoading?: boolean;
    previewError?: string | null;
    prCommentPosting?: boolean;
    onClosePreview?: () => void;
    onReviewMigrations?: (branch: Branch) => void;
    onPostPrComment?: (branch: Branch) => void;
  } = $props();
</script>

<Modal
  open={Boolean(diffTarget)}
  width="42rem"
  footer={false}
  onCancel={() => onCloseDiff?.()}
>
  {#snippet title()}
    <span class="flex items-center gap-2 text-base font-semibold">
      <GitCompare class="h-4 w-4 text-primary" />
      {$t("Branches.schema_diff_title", { values: { name: diffTarget?.name ?? "" } })}
    </span>
  {/snippet}

  {#if diffLoading}
    <div class="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
      <Loader2 class="h-4 w-4 animate-spin" />
      {$t("Common.loading")}
    </div>
  {:else if diffError}
    <FeedbackNotice tone="danger" message={diffError} />
  {:else if diffReport}
    <div class="space-y-4">
      <div class="grid grid-cols-3 gap-2 text-center text-xs">
        <div class="rounded-md border p-2.5">
          <div class="text-base font-semibold text-primary">+{diffReport.added_tables.length} / -{diffReport.removed_tables.length}</div>
          <div class="text-muted-foreground">{$t("Branches.diff_tables")}</div>
        </div>
        <div class="rounded-md border p-2.5">
          <div class="text-base font-semibold">{diffReport.column_changes.length}</div>
          <div class="text-muted-foreground">{$t("Branches.diff_columns")}</div>
        </div>
        <div class="rounded-md border p-2.5">
          <div class="text-base font-semibold">{diffReport.policy_changes.length}</div>
          <div class="text-muted-foreground">{$t("Branches.diff_policies")}</div>
        </div>
      </div>

      {#if diffReport.added_tables.length === 0 && diffReport.removed_tables.length === 0 && diffReport.column_changes.length === 0 && diffReport.policy_changes.length === 0}
        <p class="rounded-md border border-dashed py-6 text-center text-xs text-muted-foreground">{$t("Branches.diff_empty")}</p>
      {:else}
        <div class="max-h-[55vh] space-y-2 overflow-y-auto font-mono text-xs">
          {#each diffReport.added_tables as tbl (`add-${tbl}`)}
            <div class="rounded border border-primary/30 bg-primary/5 px-3 py-1.5 text-primary">+ TABLE public.{tbl}</div>
          {/each}
          {#each diffReport.removed_tables as rmTbl (`rm-${rmTbl}`)}
            <div class="rounded border border-destructive/30 bg-destructive/5 px-3 py-1.5 text-destructive">- TABLE public.{rmTbl}</div>
          {/each}
          {#each diffReport.column_changes as ch (`${ch.table}.${ch.column}`)}
            <div class="rounded border bg-muted/20 px-3 py-1.5">
              <span class="font-semibold uppercase">{ch.kind}</span> {ch.table}.{ch.column}
              {#if ch.parent_type || ch.branch_type}
                <span class="text-muted-foreground">({ch.parent_type ?? "∅"} → {ch.branch_type ?? "∅"})</span>
              {/if}
            </div>
          {/each}
          {#each diffReport.policy_changes as pol (`${pol.table}.${pol.policy}`)}
            <div class="rounded border bg-muted/20 px-3 py-1.5">
              <span class="font-semibold uppercase">RLS {pol.kind}</span> {pol.table} · {pol.policy} ({pol.branch_cmd ?? pol.parent_cmd ?? ""})
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</Modal>

<Modal
  open={Boolean(previewTarget)}
  width="48rem"
  footer={false}
  onCancel={() => onClosePreview?.()}
>
  {#snippet title()}
    <div>
      <div class="flex items-center gap-2 text-base font-semibold">
        <GitPullRequest class="h-4 w-4 text-primary" />
        {$t("Branches.preview_wizard_title", { values: { name: previewTarget?.name ?? "" } })}
      </div>
      <p class="mt-0.5 text-xs font-normal text-muted-foreground">{$t("Branches.preview_wizard_subtitle")}</p>
    </div>
  {/snippet}

  {#if previewLoading}
    <div class="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
      <Loader2 class="h-4 w-4 animate-spin" />
      {$t("Common.loading")}
    </div>
  {:else if previewError}
    <FeedbackNotice tone="danger" message={previewError} />
  {:else if previewSummary}
    <div class="space-y-4 text-xs">
      <div class="grid gap-3 md:grid-cols-2">
        <div class="space-y-1.5 rounded-lg border bg-muted/20 p-3">
          <div class="font-semibold text-foreground">{$t("Branches.stage_urls")}</div>
          <div class="break-all font-mono text-[11px]">API: <span class="text-primary">{previewSummary.urls.api}</span></div>
          <div class="break-all font-mono text-[11px]">Studio: <span class="text-primary">{previewSummary.urls.studio}</span></div>
          {#if previewSummary.branch.pr_comment_url}
            <a href={previewSummary.branch.pr_comment_url} target="_blank" rel="noreferrer" class="inline-block text-[11px] text-primary hover:underline">
              {$t("Branches.view_pr_comment")} →
            </a>
          {/if}
        </div>

        <div class="space-y-1.5 rounded-lg border bg-muted/20 p-3">
          <div class="font-semibold text-foreground">{$t("Branches.stage_diff")}</div>
          {#if previewSummary.schema_diff_error}
            <div class="text-muted-foreground">{previewSummary.schema_diff_error}</div>
          {:else if previewSummary.schema_diff}
            <div>
              +{previewSummary.schema_diff.added_tables.length} / -{previewSummary.schema_diff.removed_tables.length} {$t("Branches.diff_tables")},
              {previewSummary.schema_diff.column_changes.length} {$t("Branches.diff_columns")},
              {previewSummary.schema_diff.policy_changes.length} {$t("Branches.diff_policies")}
            </div>
          {/if}
        </div>
      </div>

      <div class="space-y-2 rounded-lg border bg-muted/20 p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="font-semibold text-foreground">{$t("Branches.stage_promote")}</div>
          {#if previewSummary.promotion_plan}
            <span class="rounded bg-muted px-2 py-0.5 font-mono text-[11px]">
              {$t("Branches.pending")}: {previewSummary.promotion_plan.pending.length} ·
              {$t("Branches.blocked")}: {previewSummary.promotion_plan.blocked.length}
            </span>
          {/if}
        </div>
        {#if previewSummary.promotion_plan_error}
          <div class="text-muted-foreground">{previewSummary.promotion_plan_error}</div>
        {:else if previewSummary.promotion_plan && previewTarget}
          <div class="flex flex-wrap items-center gap-2 pt-1">
            <Button
              variant="outline"
              size="sm"
              type="button"
              onclick={() => { const b = previewTarget; onClosePreview?.(); if (b) onReviewMigrations?.(b); }}
            >
              <ArrowUpCircle class="h-3.5 w-3.5 text-primary" />
              {$t("Branches.review_migrations")}
            </Button>
            {#if previewSummary.branch.pr_number}
              <Button
                variant="outline"
                size="sm"
                type="button"
                disabled={prCommentPosting || !previewSummary.pr_comment_ready}
                onclick={() => previewTarget && onPostPrComment?.(previewTarget)}
              >
                {#if prCommentPosting}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<GitPullRequest class="h-3.5 w-3.5 text-primary" />{/if}
                {$t("Branches.post_pr_comment")}
              </Button>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  {/if}
</Modal>
