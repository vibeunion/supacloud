<script lang="ts">
  import { page } from "$app/state";
  import {
    AlertCircle,
    ArrowUpCircle,
    CheckCircle2,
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
    XCircle,
  } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import { untrack } from "svelte";
  import { t } from "svelte-i18n";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";

  type BranchDataMode = "schema_only" | "full_clone";
  type CloneStrategy = "auto" | "pg_dump" | "zfs_clone" | "juicefs_clone" | "pg18_file_copy";
  type PiiAnonymizeStrategy = "email_hash" | "phone_mask" | "redact" | "nullify";

  interface PreviewPiiColumnRule {
    schema?: string;
    table: string;
    column: string;
    strategy: PiiAnonymizeStrategy;
  }

  interface PreviewSeedingConfig {
    enabled: boolean;
    seed_sql?: string;
    anonymize_columns?: PreviewPiiColumnRule[];
  }

  interface PitrBranchPlanResponse {
    executed: boolean;
    plan: {
      parent_ref: string;
      parent_db: string;
      branch_name: string;
      target_type: "time" | "lsn" | "name";
      target_value: string;
      pitr_enabled_on_host: boolean;
      stanza: string;
      staging_pgdata_dir: string;
      restore_command: string[];
      dry_run: boolean;
      note: string;
    };
  }

  interface Branch {
    ref: string;
    name: string;
    parent_ref: string;
    status: "creating" | "active" | "deleting" | "error";
    created_at: string;
    updated_at?: string;
    data_mode?: BranchDataMode;
    clone_strategy?: string;
    git_branch?: string;
    git_commit?: string;
    pr_number?: number;
    pr_title?: string;
    pr_url?: string;
    pr_comment_url?: string;
    error?: string;
  }

  interface AutoBranchingConfig {
    enabled: boolean;
    git_url: string;
    base_branch: string;
    branch_prefix: string;
    exclude_patterns: string[];
    pr_previews_enabled: boolean;
    cleanup_on_pr_close: boolean;
    preview_data_mode: BranchDataMode;
    clone_strategy: CloneStrategy;
    post_pr_comments?: boolean;
    preview_seeding?: PreviewSeedingConfig;
    has_webhook_secret?: boolean;
    has_git_token?: boolean;
  }

  interface PreviewSummary {
    project_ref: string;
    branch: Branch;
    urls: { api: string; studio: string };
    schema_diff: BranchSchemaDiffReport | null;
    schema_diff_error?: string | null;
    promotion_plan: PromotionPlan | null;
    promotion_plan_error?: string | null;
    pr_comment_ready: boolean;
  }

  interface BranchSchemaDiffReport {
    parent_ref: string;
    branch_ref: string;
    added_tables: string[];
    removed_tables: string[];
    column_changes: Array<{ table: string; column: string; kind: "added" | "removed" | "type_changed"; parent_type?: string; branch_type?: string }>;
    policy_changes: Array<{ table: string; policy: string; kind: "added" | "removed" | "changed"; parent_cmd?: string; branch_cmd?: string }>;
    pending_migrations_count: number;
    safe_to_apply: boolean;
  }

  interface PromotionEntry {
    version: string;
    name: string | null;
    checksum: string;
    statement_count: number;
    statements?: string[];
    destructive: boolean;
  }

  interface PromotionBlock {
    code: string;
    version: string;
    name: string | null;
    message: string;
  }

  interface PromotionPlan {
    mode: "migrations";
    parent_ref: string;
    branch_ref: string;
    safe_to_apply: boolean;
    plan_checksum: string;
    pending: PromotionEntry[];
    applied: PromotionEntry[];
    blocked: PromotionBlock[];
    warnings: string[];
    requires_destructive_confirmation: boolean;
    ignored_branch_data: true;
  }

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
  let autoConfig = $state<AutoBranchingConfig>({
    enabled: false,
    git_url: "",
    base_branch: "main",
    branch_prefix: "",
    exclude_patterns: [],
    pr_previews_enabled: true,
    cleanup_on_pr_close: true,
    preview_data_mode: "schema_only",
    clone_strategy: "auto",
    post_pr_comments: true,
    has_webhook_secret: false,
    has_git_token: false,
  });
  let excludePatternsText = $state("");
  let webhookSecretInput = $state("");
  let gitTokenInput = $state("");
  let cloneCapabilitiesNote = $state("");
  let autoBranchSaving = $state(false);
  let previewSeedingEnabled = $state(false);
  let previewSeedSql = $state("");
  let previewAnonymizeJson = $state('[\n  { "table": "profiles", "column": "email", "strategy": "email_hash" }\n]');

  let snapshotTemplateRefreshing = $state(false);
  let snapshotTemplateInfo = $state<string | null>(null);

  let showPitrPlanner = $state(false);
  let pitrBranchName = $state("pitr-recovery-preview");
  let pitrTargetType = $state<"time" | "lsn" | "name">("time");
  let pitrTargetValue = $state("");
  let pitrLoading = $state(false);
  let pitrError = $state<string | null>(null);
  let pitrPlan = $state<PitrBranchPlanResponse | null>(null);

  let previewTarget = $state<Branch | null>(null);
  let previewSummary = $state<PreviewSummary | null>(null);
  let previewLoading = $state(false);
  let previewError = $state<string | null>(null);
  let prCommentPosting = $state(false);

  let diffTarget = $state<Branch | null>(null);
  let diffReport = $state<BranchSchemaDiffReport | null>(null);
  let diffLoading = $state(false);
  let diffError = $state<string | null>(null);

  async function loadAutoBranchingConfig(ref: string) {
    try {
      const res = await apiClient(`/v1/projects/${ref}/auto-branching`);
      if (!res.ok) return;
      const data = await res.json() as {
        config?: AutoBranchingConfig;
        clone_capabilities?: { note?: string };
      };
      if (data.config) {
        autoConfig = data.config;
        excludePatternsText = (data.config.exclude_patterns ?? []).join(", ");
        previewSeedingEnabled = Boolean(data.config.preview_seeding?.enabled);
        previewSeedSql = data.config.preview_seeding?.seed_sql ?? "";
        if (data.config.preview_seeding?.anonymize_columns) {
          previewAnonymizeJson = JSON.stringify(data.config.preview_seeding.anonymize_columns, null, 2);
        }
      }
      if (data.clone_capabilities?.note) {
        cloneCapabilitiesNote = data.clone_capabilities.note;
      }
    } catch {
      // Non-fatal if auto-branching config endpoint unavailable.
    }
  }

  async function refreshSnapshotTemplate() {
    if (!projectRef || snapshotTemplateRefreshing) return;
    snapshotTemplateRefreshing = true;
    errMsg = null;
    snapshotTemplateInfo = null;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/branches/snapshot-template`, {
        method: "POST",
      });
      const data = await res.json().catch(() => ({})) as {
        template_db?: string;
        error?: string;
        message?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || data.message || $t("Branches.snapshot_template_failed"));
      }
      const dbLabel = data.template_db || `supa_${projectRef}__tpl`;
      snapshotTemplateInfo = $t("Branches.snapshot_template_done", { values: { db: dbLabel } });
      msg = snapshotTemplateInfo;
      setTimeout(() => { msg = null; }, 4000);
    } catch (cause) {
      errMsg = cause instanceof Error ? cause.message : $t("Branches.snapshot_template_failed");
    } finally {
      snapshotTemplateRefreshing = false;
    }
  }

  async function submitPitrPreview(event: SubmitEvent) {
    event.preventDefault();
    if (!projectRef || pitrLoading) return;
    pitrLoading = true;
    pitrError = null;
    pitrPlan = null;
    try {
      const val = pitrTargetValue.trim();
      const bodyPayload: Record<string, unknown> = {
        branch_name: pitrBranchName.trim() || "pitr-recovery-preview",
        dry_run: true,
      };
      if (pitrTargetType === "time") bodyPayload.target_time = val;
      else if (pitrTargetType === "lsn") bodyPayload.target_lsn = val;
      else bodyPayload.target_name = val;

      const res = await apiClient(`/v1/projects/${projectRef}/branches/pitr`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyPayload),
      });
      const data = await res.json().catch(() => ({})) as Partial<PitrBranchPlanResponse> & { error?: string; message?: string };
      if (!res.ok || !data.plan) {
        throw new Error(data.error || data.message || $t("Branches.pitr_plan_failed"));
      }
      pitrPlan = data as PitrBranchPlanResponse;
    } catch (cause) {
      pitrError = cause instanceof Error ? cause.message : $t("Branches.pitr_plan_failed");
    } finally {
      pitrLoading = false;
    }
  }

  async function saveAutoBranching(event: SubmitEvent) {
    event.preventDefault();
    if (!projectRef || autoBranchSaving) return;
    autoBranchSaving = true;
    errMsg = null;
    try {
      let parsedAnonymizeRules: PreviewPiiColumnRule[] = [];
      if (previewAnonymizeJson.trim()) {
        const raw = JSON.parse(previewAnonymizeJson) as unknown;
        if (!Array.isArray(raw)) {
          throw new Error("anonymize_columns must be a JSON array");
        }
        parsedAnonymizeRules = raw as PreviewPiiColumnRule[];
      }
      const payload: Record<string, unknown> = {
        enabled: autoConfig.enabled,
        git_url: autoConfig.git_url.trim(),
        base_branch: autoConfig.base_branch.trim() || "main",
        branch_prefix: autoConfig.branch_prefix.trim(),
        exclude_patterns: excludePatternsText.split(",").map((s) => s.trim()).filter(Boolean),
        pr_previews_enabled: autoConfig.pr_previews_enabled,
        cleanup_on_pr_close: autoConfig.cleanup_on_pr_close,
        preview_data_mode: autoConfig.preview_data_mode,
        clone_strategy: autoConfig.clone_strategy,
        post_pr_comments: autoConfig.post_pr_comments !== false,
        preview_seeding: {
          enabled: previewSeedingEnabled,
          seed_sql: previewSeedSql.trim() || undefined,
          anonymize_columns: parsedAnonymizeRules,
        },
      };
      if (webhookSecretInput.trim()) payload.webhook_secret = webhookSecretInput.trim();
      if (gitTokenInput.trim()) payload.git_token = gitTokenInput.trim();
      const res = await apiClient(`/v1/projects/${projectRef}/auto-branching`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({})) as { config?: AutoBranchingConfig; error?: string; message?: string };
      if (!res.ok) throw new Error(data.error || data.message || $t("Branches.auto_save_failed"));
      if (data.config) autoConfig = data.config;
      webhookSecretInput = "";
      gitTokenInput = "";
      msg = $t("Branches.auto_saved");
      setTimeout(() => { msg = null; }, 4000);
    } catch (cause) {
      errMsg = cause instanceof Error ? cause.message : $t("Branches.auto_save_failed");
    } finally {
      autoBranchSaving = false;
    }
  }

  async function openSchemaDiff(branch: Branch) {
    diffTarget = branch;
    diffReport = null;
    diffError = null;
    diffLoading = true;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/branches/${branch.ref}/schema-diff`);
      const data = await res.json().catch(() => ({})) as BranchSchemaDiffReport & { error?: string; message?: string };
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
      const data = await res.json().catch(() => ({})) as PreviewSummary & { error?: string; message?: string };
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
      const res = await apiClient(`/v1/projects/${projectRef}/branches/${branch.ref}/pr-comment`, {
        method: "POST",
      });
      const data = await res.json().catch(() => ({})) as { comment_url?: string; error?: string; message?: string };
      if (!res.ok) throw new Error(data.error || data.message || $t("Branches.pr_comment_failed"));
      msg = $t("Branches.pr_comment_posted");
      setTimeout(() => { msg = null; }, 4000);
      await queryClient.invalidateQueries({ queryKey: ["branches", projectRef] });
      if (previewTarget?.ref === branch.ref) {
        await openPreviewWizard(branch);
      }
    } catch (cause) {
      errMsg = cause instanceof Error ? cause.message : $t("Branches.pr_comment_failed");
    } finally {
      prCommentPosting = false;
    }
  }

  $effect(() => {
    const ref = projectRef;
    if (!ref) return;
    untrack(() => { void loadAutoBranchingConfig(ref); });
  });

  function operationError(data: unknown, fallback: string): ApiOperationError {
    const payload = data && typeof data === "object" ? data as Record<string, unknown> : {};
    const lines = [typeof payload.error === "string" ? payload.error : typeof payload.message === "string" ? payload.message : fallback];
    if (Array.isArray(payload.applied) && payload.applied.length > 0) {
      const versions = payload.applied
        .map((entry) => entry && typeof entry === "object" ? (entry as Record<string, unknown>).version : null)
        .filter((version): version is string => typeof version === "string");
      lines.push($t("Branches.applied_before_failure", { values: { versions: versions.join(", ") || payload.applied.length } }));
    }
    if (payload.recovery_required === true) {
      const recoveryDatabase = typeof payload.recovery_database === "string" ? payload.recovery_database : null;
      const recoveryTarget = recoveryDatabase || (typeof payload.backup_database === "string" ? payload.backup_database : null);
      lines.push(recoveryTarget
        ? $t("Branches.manual_recovery_with_database", { values: { database: recoveryTarget } })
        : $t("Branches.manual_recovery"));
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
      msg = $t("Branches.created");
      setTimeout(() => (msg = null), 4000);
      queryClient.invalidateQueries({ queryKey: ["branches", projectRef] });
    },
    onError: (err: unknown) => {
      errMsg = err instanceof Error ? err.message : String(err);
    },
  }));

  const deleteBranchMut = createMutation(() => ({
    mutationFn: async (branchRef: string) => {
      const res = await apiClient(`/v1/projects/${projectRef}/branches/${branchRef}`, {
        method: "DELETE",
      });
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
      msg = appliedCount > 0
        ? $t("Branches.promoted", { values: { count: appliedCount } })
        : $t("Branches.up_to_date");
      setTimeout(() => (msg = null), 5000);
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
          ...(data && typeof data === "object" ? data as Record<string, unknown> : {}),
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
      msg = $t("Branches.replaced", { values: { database: result.backup_database } });
      setTimeout(() => (msg = null), 6000);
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

  function statusBadge(status: Branch["status"]) {
    switch (status) {
      case "active":
        return { icon: CheckCircle2, class: "text-emerald-500", label: $t("Branches.status_active") };
      case "creating":
        return { icon: Clock, class: "text-blue-400", label: $t("Branches.status_creating") };
      case "deleting":
        return { icon: Clock, class: "text-amber-400", label: $t("Branches.status_deleting") };
      case "error":
        return { icon: AlertCircle, class: "text-red-500", label: $t("Branches.status_error") };
      default:
        return { icon: XCircle, class: "text-muted-foreground", label: status };
    }
  }
</script>

<div class="space-y-6">
  <div class="flex items-center justify-between gap-4">
    <div>
      <h2 class="text-lg font-semibold flex items-center gap-2">
        <GitBranch class="w-5 h-5 text-brand" />
        {$t("Branches.title")}
      </h2>
      <p class="text-sm text-muted-foreground mt-1">
        {$t("Branches.subtitle")}
      </p>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={snapshotTemplateRefreshing}
        class="inline-flex items-center gap-1.5 rounded-md border bg-card px-3 py-1.5 text-xs font-medium hover:bg-muted transition-colors disabled:opacity-50"
        onclick={refreshSnapshotTemplate}
      >
        {#if snapshotTemplateRefreshing}
          <Loader2 class="w-3.5 h-3.5 animate-spin text-brand" />
        {:else}
          <Database class="w-3.5 h-3.5 text-brand" />
        {/if}
        {$t("Branches.snapshot_template_refresh")}
      </button>
      <button
        type="button"
        class="inline-flex items-center gap-1.5 rounded-md border bg-card px-3 py-1.5 text-xs font-medium hover:bg-muted transition-colors"
        onclick={() => { showPitrPlanner = !showPitrPlanner; }}
      >
        <Clock class="w-3.5 h-3.5 text-brand" />
        {$t("Branches.pitr_toggle")}
      </button>
      <button
        type="button"
        class="inline-flex items-center gap-1.5 rounded-md border bg-card px-3 py-1.5 text-xs font-medium hover:bg-muted transition-colors"
        onclick={() => { showAutoBranch = !showAutoBranch; }}
      >
        <GitPullRequest class="w-3.5 h-3.5 text-brand" />
        {$t("Branches.auto_pr_toggle")}
      </button>
      {#if !showCreate}
        <button
          class="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-sm font-medium text-white hover:bg-brand/90 transition-colors"
          onclick={() => { showCreate = true; errMsg = null; }}
        >
          <Plus class="w-4 h-4" />
          {$t("Branches.new_branch")}
        </button>
      {/if}
    </div>
  </div>

  {#if showAutoBranch}
    <form onsubmit={saveAutoBranching} class="rounded-lg border border-border bg-card p-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 class="text-sm font-semibold flex items-center gap-1.5">
            <GitPullRequest class="h-4 w-4 text-brand" />
            {$t("Branches.auto_pr_title")}
          </h3>
          <p class="text-xs text-muted-foreground">{$t("Branches.auto_pr_desc")}</p>
        </div>
        <label class="inline-flex items-center gap-2 text-xs font-semibold">
          <input type="checkbox" bind:checked={autoConfig.enabled} />
          {$t("Branches.auto_enabled")}
        </label>
      </div>
      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 text-xs">
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.git_url")}</span>
          <input bind:value={autoConfig.git_url} placeholder="https://github.com/org/repo.git" class="w-full rounded border bg-background px-2.5 py-1.5 font-mono" />
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.base_branch")}</span>
          <input bind:value={autoConfig.base_branch} placeholder="main" class="w-full rounded border bg-background px-2.5 py-1.5 font-mono" />
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.branch_prefix")}</span>
          <input bind:value={autoConfig.branch_prefix} placeholder="preview-" class="w-full rounded border bg-background px-2.5 py-1.5 font-mono" />
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.data_mode")}</span>
          <select bind:value={autoConfig.preview_data_mode} class="w-full rounded border bg-background px-2.5 py-1.5">
            <option value="schema_only">{$t("Branches.schema_only")}</option>
            <option value="full_clone">{$t("Branches.schema_and_data")}</option>
          </select>
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.clone_strategy")}</span>
          <select bind:value={autoConfig.clone_strategy} class="w-full rounded border bg-background px-2.5 py-1.5 font-mono">
            <option value="auto">auto</option>
            <option value="pg_dump">pg_dump</option>
            <option value="zfs_clone">zfs_clone</option>
            <option value="juicefs_clone">juicefs_clone</option>
            <option value="pg18_file_copy">pg18_file_copy</option>
          </select>
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.webhook_secret")}</span>
          <input type="password" bind:value={webhookSecretInput} placeholder={autoConfig.has_webhook_secret ? "••••••••" : $t("Branches.webhook_secret_placeholder")} class="w-full rounded border bg-background px-2.5 py-1.5 font-mono" />
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.git_token")}</span>
          <input type="password" bind:value={gitTokenInput} placeholder={autoConfig.has_git_token ? "••••••••" : $t("Branches.git_token_placeholder")} class="w-full rounded border bg-background px-2.5 py-1.5 font-mono" />
        </label>
      </div>
      <div class="grid gap-3 sm:grid-cols-2 text-xs">
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.exclude_patterns")}</span>
          <input bind:value={excludePatternsText} placeholder="dependabot/*, docs/*" class="w-full rounded border bg-background px-2.5 py-1.5 font-mono" />
        </label>
        <div class="flex flex-wrap items-end gap-4 pb-1">
          <label class="inline-flex items-center gap-1.5">
            <input type="checkbox" bind:checked={autoConfig.pr_previews_enabled} />
            {$t("Branches.pr_previews_enabled")}
          </label>
          <label class="inline-flex items-center gap-1.5">
            <input type="checkbox" bind:checked={autoConfig.cleanup_on_pr_close} />
            {$t("Branches.cleanup_on_pr_close")}
          </label>
          <label class="inline-flex items-center gap-1.5">
            <input type="checkbox" bind:checked={autoConfig.post_pr_comments} />
            {$t("Branches.post_pr_comments")}
          </label>
        </div>
      </div>
      <div class="rounded-md border border-border/70 bg-background/60 p-3 space-y-2.5 text-xs">
        <label class="inline-flex items-center gap-2 font-medium">
          <input type="checkbox" bind:checked={previewSeedingEnabled} />
          {$t("Branches.preview_seeding_enabled")}
        </label>
        {#if previewSeedingEnabled}
          <div class="grid gap-3 md:grid-cols-2">
            <label class="space-y-1">
              <span class="block text-muted-foreground">{$t("Branches.preview_seed_sql")}</span>
              <textarea
                bind:value={previewSeedSql}
                rows="3"
                placeholder="INSERT INTO public.demo_items (name) VALUES ('preview-sample');"
                class="w-full rounded border bg-background px-2.5 py-1.5 font-mono text-[11px]"
              ></textarea>
            </label>
            <label class="space-y-1">
              <span class="block text-muted-foreground">{$t("Branches.preview_anonymize_json")}</span>
              <textarea
                bind:value={previewAnonymizeJson}
                rows="3"
                class="w-full rounded border bg-background px-2.5 py-1.5 font-mono text-[11px]"
              ></textarea>
            </label>
          </div>
        {/if}
      </div>
      {#if cloneCapabilitiesNote}
        <p class="text-[11px] text-muted-foreground">{cloneCapabilitiesNote}</p>
      {/if}
      <div class="flex justify-end">
        <button type="submit" disabled={autoBranchSaving} class="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand/90 disabled:opacity-50">
          {#if autoBranchSaving}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if}
          {$t("Common.save")}
        </button>
      </div>
    </form>
  {/if}

  {#if showPitrPlanner}
    <form onsubmit={submitPitrPreview} class="rounded-lg border border-border bg-card p-4 space-y-3">
      <div>
        <h3 class="text-sm font-semibold flex items-center gap-1.5">
          <Clock class="h-4 w-4 text-brand" />
          {$t("Branches.pitr_title")}
        </h3>
        <p class="text-xs text-muted-foreground">{$t("Branches.pitr_desc")}</p>
      </div>
      <div class="grid gap-3 sm:grid-cols-3 text-xs">
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.pitr_branch_name")}</span>
          <input bind:value={pitrBranchName} placeholder="pitr-recovery-preview" class="w-full rounded border bg-background px-2.5 py-1.5 font-mono" />
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.pitr_target_type")}</span>
          <select bind:value={pitrTargetType} class="w-full rounded border bg-background px-2.5 py-1.5 font-mono">
            <option value="time">time (ISO-8601)</option>
            <option value="lsn">lsn (0/16B4A80)</option>
            <option value="name">name (restore point)</option>
          </select>
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.pitr_target_value")}</span>
          <input
            bind:value={pitrTargetValue}
            placeholder={pitrTargetType === "time" ? "2026-12-06T02:15:00Z" : pitrTargetType === "lsn" ? "0/16B4A80" : "before_deploy"}
            class="w-full rounded border bg-background px-2.5 py-1.5 font-mono"
          />
        </label>
      </div>
      {#if pitrError}
        <div class="rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {pitrError}
        </div>
      {/if}
      {#if pitrPlan}
        <div class="rounded border border-border bg-background/80 p-3 space-y-1.5 text-xs">
          <div class="font-medium text-foreground">{pitrPlan.plan.note}</div>
          <div class="font-mono text-[11px] text-muted-foreground">PGDATA: {pitrPlan.plan.staging_pgdata_dir}</div>
          <pre class="overflow-x-auto rounded bg-muted/60 p-2 font-mono text-[11px] text-foreground">{pitrPlan.plan.restore_command.join(" ")}</pre>
        </div>
      {/if}
      <div class="flex justify-end">
        <button type="submit" disabled={pitrLoading || !pitrTargetValue.trim()} class="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand/90 disabled:opacity-50">
          {#if pitrLoading}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if}
          {$t("Branches.pitr_preview_plan")}
        </button>
      </div>
    </form>
  {/if}

  <div class="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-4 text-sm">
    <div class="flex items-start gap-2">
      <ShieldCheck class="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
      <div>
        <div class="font-medium text-foreground">{$t("Branches.migration_first")}</div>
        <p class="mt-1 text-muted-foreground">
          {$t("Branches.migration_first_description")}
        </p>
        <div class="mt-2.5 flex flex-wrap items-center gap-3 text-xs">
          <a href={`/project/${projectRef}/database/migrations`} class="font-medium text-brand hover:underline">
            {$t("Migrations.title")} →
          </a>
          <a href={`/project/${projectRef}/database/visualizer`} class="font-medium text-brand hover:underline">
            {$t("DatabaseObjects.visualizer")} →
          </a>
        </div>
      </div>
    </div>
  </div>

  {#if msg}
    <div class="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-4 py-2 text-sm text-emerald-400">
      {msg}
    </div>
  {/if}
  {#if errMsg}
    <div class="rounded-md border border-red-500/30 bg-red-500/10 px-4 py-2 text-sm text-red-400">
      {errMsg}
    </div>
  {/if}

  {#if showCreate}
    <div class="rounded-lg border border-border bg-card p-4 space-y-4">
      <h3 class="font-medium">{$t("Branches.create_branch")}</h3>
      <div class="flex flex-col gap-3 sm:flex-row sm:items-center">
        <input
          type="text"
          bind:value={branchName}
          placeholder="e.g. feature-add-auth"
          class="min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-2 text-sm"
          onkeydown={(event) => { if (event.key === "Enter") handleCreate(); }}
        />
        <select
          bind:value={dataMode}
          class="rounded-md border border-border bg-background px-3 py-2 text-sm"
          aria-label={$t("Branches.data_mode")}
        >
          <option value="schema_only">{$t("Branches.schema_only_recommended")}</option>
          <option value="full_clone">{$t("Branches.schema_and_data")}</option>
        </select>
        <button
          class="rounded-md bg-brand px-3 py-2 text-sm font-medium text-white hover:bg-brand/90 disabled:opacity-50"
          onclick={handleCreate}
          disabled={createBranchMut.isPending}
        >
          {#if createBranchMut.isPending}<Loader2 class="w-4 h-4 animate-spin" />{:else}{$t("Branches.create")}{/if}
        </button>
        <button
          class="rounded-md border border-border px-3 py-2 text-sm text-muted-foreground hover:text-foreground"
          onclick={() => { showCreate = false; branchName = ""; dataMode = "schema_only"; }}
        >
          {$t("Branches.cancel")}
        </button>
      </div>
      <p class="text-xs text-muted-foreground">
        {#if dataMode === "schema_only"}
          {$t("Branches.schema_only_description")}
        {:else}
          {$t("Branches.full_clone_description")}
        {/if}
      </p>
    </div>
  {/if}

  {#if isLoading}
    <div class="flex items-center justify-center py-12">
      <Loader2 class="w-6 h-6 animate-spin text-muted-foreground" />
    </div>
  {:else if loadError}
    <div class="rounded-md border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-400">
      {loadError}
    </div>
  {:else if branches.length === 0}
    <div class="rounded-lg border border-dashed border-border py-12 text-center">
      <GitBranch class="w-8 h-8 text-muted-foreground mx-auto mb-2" />
      <p class="text-sm text-muted-foreground">{$t("Branches.empty")}</p>
    </div>
  {:else}
    <div class="space-y-3">
      {#each branches as branch (branch.ref)}
        {@const badge = statusBadge(branch.status)}
        <div class="rounded-lg border border-border bg-card p-4">
          <div class="flex items-start justify-between gap-4">
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-mono text-sm font-medium truncate">{branch.name}</span>
                <span class="inline-flex items-center gap-1 text-xs {badge.class}">
                  <badge.icon class="w-3.5 h-3.5" />
                  {badge.label}
                </span>
                <span class="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {branch.data_mode === "schema_only" ? $t("Branches.schema_only") : $t("Branches.schema_and_data")}
                </span>
                {#if branch.pr_number}
                  <span class="inline-flex items-center gap-1 rounded bg-brand/10 px-1.5 py-0.5 font-mono text-[10px] text-brand">
                    <GitPullRequest class="h-3 w-3" />
                    PR #{branch.pr_number}
                  </span>
                {/if}
                {#if branch.git_commit}
                  <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{branch.git_commit.slice(0, 7)}</span>
                {/if}
                {#if branch.clone_strategy}
                  <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{branch.clone_strategy}</span>
                {/if}
              </div>
              {#if branch.pr_title}
                <div class="mt-0.5 text-xs text-foreground/80 truncate">{branch.pr_title}</div>
              {/if}
              <div class="mt-1 text-xs text-muted-foreground">
                {$t("Branches.created_at", { values: { timestamp: new Date(branch.created_at).toLocaleString() } })}
              </div>
              {#if branch.error}
                <div class="mt-2 text-xs text-red-400">{branch.error}</div>
              {/if}
            </div>
            <div class="flex items-center gap-2 shrink-0">
              {#if branch.status === "active"}
                <button
                  class="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs hover:bg-muted transition-colors"
                  onclick={() => openPreviewWizard(branch)}
                  title={$t("Branches.preview_pipeline")}
                >
                  <GitPullRequest class="w-3.5 h-3.5 text-brand" />
                  {$t("Branches.preview_pipeline")}
                </button>
                <button
                  class="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs hover:bg-muted transition-colors"
                  onclick={() => openSchemaDiff(branch)}
                  title={$t("Branches.schema_diff")}
                >
                  <GitCompare class="w-3.5 h-3.5 text-brand" />
                  {$t("Branches.schema_diff")}
                </button>
                <button
                  class="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 px-2.5 py-1 text-xs text-emerald-500 hover:bg-emerald-500/10 transition-colors"
                  onclick={() => openPromotion(branch)}
                  title={$t("Branches.review_migrations_title")}
                >
                  <ArrowUpCircle class="w-3.5 h-3.5" />
                  {$t("Branches.review_migrations")}
                </button>
              {/if}
              <button
                class="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground hover:text-red-400 hover:border-red-400/30 transition-colors"
                onclick={() => deleteBranchMut.mutate(branch.ref)}
                disabled={deleteBranchMut.isPending || branch.status === "deleting"}
                title={$t("Branches.delete_title")}
              >
                <Trash2 class="w-3.5 h-3.5" />
                {$t("Branches.delete")}
              </button>
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}

  {#if promoteTarget}
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true">
      <div class="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-card p-6 space-y-5">
        <div class="flex items-start gap-3">
          <ShieldCheck class="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" />
          <div>
            <h3 class="font-semibold text-base">{$t("Branches.promote_title", { values: { name: promoteTarget.name } })}</h3>
            <p class="mt-1 text-sm text-muted-foreground">
              {$t("Branches.promote_description")}
            </p>
          </div>
        </div>

        {#if promotionPlanMut.isPending}
          <div class="flex items-center justify-center gap-2 rounded-md border border-border py-10 text-sm text-muted-foreground">
            <Loader2 class="h-4 w-4 animate-spin" />
            {$t("Branches.building_plan")}
          </div>
        {:else if promotionError}
          <div class="space-y-3 rounded-md border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">
            <div>{promotionError}</div>
            {#if promotionNeedsRefresh}
              <button
                class="rounded border border-red-500/30 px-2 py-1 text-xs hover:bg-red-500/10 disabled:opacity-50"
                onclick={() => promoteTarget && promotionPlanMut.mutate(promoteTarget.ref)}
                disabled={promotionPlanMut.isPending}
              >{$t("Branches.refresh_plan")}</button>
            {/if}
          </div>
        {:else if !promotionPlan}
          <div class="rounded-md border border-border p-3 text-sm text-muted-foreground">
            {$t("Branches.no_plan")}
          </div>
        {:else}
          <div class="grid grid-cols-3 gap-3 text-center text-xs">
            <div class="rounded-md border border-border p-3"><div class="text-lg font-semibold">{promotionPlan.pending.length}</div><div class="text-muted-foreground">{$t("Branches.pending")}</div></div>
            <div class="rounded-md border border-border p-3"><div class="text-lg font-semibold">{promotionPlan.applied.length}</div><div class="text-muted-foreground">{$t("Branches.applied")}</div></div>
            <div class="rounded-md border border-border p-3"><div class="text-lg font-semibold">{promotionPlan.blocked.length}</div><div class="text-muted-foreground">{$t("Branches.blocked")}</div></div>
          </div>

          <div class="rounded-md border border-border bg-background/50 p-3 text-xs">
            <div class="text-muted-foreground">{$t("Branches.reviewed_plan_checksum")}</div>
            <div class="mt-1 break-all font-mono">{promotionPlan.plan_checksum}</div>
          </div>

          {#if promotionPlan.pending.length > 0}
            <div class="space-y-2">
              <h4 class="text-sm font-medium">{$t("Branches.pending_migrations")}</h4>
              {#each promotionPlan.pending as migration (migration.version)}
                <div class="flex items-start justify-between gap-3 rounded-md border border-border p-3 text-xs">
                  <div class="min-w-0">
                    <div class="font-mono font-medium">{migration.version} · {migration.name || $t("Branches.unnamed")}</div>
                    <div class="mt-1 text-muted-foreground">{$t("Branches.statement_count", { values: { count: migration.statement_count, checksum: migration.checksum.slice(0, 12) } })}</div>
                    <details class="mt-2">
                      <summary class="cursor-pointer text-foreground">{$t("Branches.review_sql")}</summary>
                      <div class="mt-2 space-y-2">
                        {#each migration.statements || [] as statement, index}
                          <pre class="max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-2 font-mono text-[11px]" aria-label={$t("Branches.migration_statement", { values: { index: index + 1 } })}>{statement}</pre>
                        {/each}
                        {#if !migration.statements?.length}
                          <div class="text-muted-foreground">{$t("Branches.sql_unavailable")}</div>
                        {/if}
                      </div>
                    </details>
                  </div>
                  {#if migration.destructive}
                    <span class="rounded bg-red-500/10 px-2 py-0.5 text-red-400">{$t("Branches.destructive")}</span>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}

          {#if promotionPlan.blocked.length > 0}
            <div class="space-y-2">
              <h4 class="flex items-center gap-1.5 text-sm font-medium text-red-400"><TriangleAlert class="h-4 w-4" />{$t("Branches.blocking_findings")}</h4>
              {#each promotionPlan.blocked as blocker (`${blocker.code}-${blocker.version}`)}
                <div class="rounded-md border border-red-500/20 bg-red-500/5 p-3 text-xs text-red-300">
                  <div class="font-mono">[{blocker.code}] {blocker.version}</div>
                  <div class="mt-1">{blocker.message}</div>
                </div>
              {/each}
            </div>
          {/if}

          {#if promotionPlan.warnings.length > 0}
            <ul class="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {#each promotionPlan.warnings as warning}
                <li>{warning}</li>
              {/each}
            </ul>
          {/if}

          {#if promotionPlan.requires_destructive_confirmation}
            <label class="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs">
              <input class="mt-0.5" type="checkbox" bind:checked={confirmDestructive} />
              <span>{$t("Branches.destructive_confirmation")}</span>
            </label>
          {/if}
        {/if}

        <div class="flex flex-col-reverse justify-between gap-3 border-t border-border pt-4 sm:flex-row">
          <button
            class="inline-flex items-center justify-center gap-1.5 rounded-md border border-red-500/30 px-3 py-2 text-xs text-red-400 hover:bg-red-500/10"
            onclick={() => openReplacement(promoteTarget!)}
            disabled={promotionPlanMut.isPending || promoteBranchMut.isPending}
          >
            <Database class="h-3.5 w-3.5" />
            {$t("Branches.replace_database")}
          </button>
          <div class="flex justify-end gap-2">
            <button class="rounded-md border border-border px-4 py-2 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50" onclick={closePromotion} disabled={promoteBranchMut.isPending}>{$t("Branches.cancel")}</button>
            <button
              class="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
              onclick={() => promotionPlan && promoteBranchMut.mutate({ branchRef: promoteTarget!.ref, plan: promotionPlan })}
              disabled={!promotionPlan || promotionNeedsRefresh || !promotionPlan.safe_to_apply || promotionPlan.pending.length === 0 || (promotionPlan.requires_destructive_confirmation && !confirmDestructive) || promoteBranchMut.isPending}
            >
              {#if promoteBranchMut.isPending}<Loader2 class="h-4 w-4 animate-spin" />{:else if promotionPlan?.pending.length === 0}{$t("Branches.up_to_date_short")}{:else}{$t("Branches.apply_migrations", { values: { count: promotionPlan?.pending.length || 0 } })}{/if}
            </button>
          </div>
        </div>
      </div>
    </div>
  {/if}

  {#if replaceTarget}
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" role="dialog" aria-modal="true">
      <div class="w-full max-w-lg rounded-lg border border-red-500/30 bg-card p-6 space-y-4">
        <div class="flex items-start gap-3">
          <TriangleAlert class="mt-0.5 h-5 w-5 shrink-0 text-red-500" />
          <div>
            <h3 class="font-semibold text-red-400">{$t("Branches.replace_database")}</h3>
            <p class="mt-1 text-sm text-muted-foreground">
              {$t("Branches.replace_description")}
            </p>
          </div>
        </div>
        <div class="rounded-md bg-red-500/5 p-3 text-xs">
          <span>{$t("Branches.replace_confirmation_prefix")}</span>
          <code class="font-mono text-red-300">{replaceExpected}</code>
          <span>{$t("Branches.replace_confirmation_suffix")}</span>
        </div>
        <input
          bind:value={replaceConfirmation}
          class="w-full rounded-md border border-red-500/30 bg-background px-3 py-2 font-mono text-sm"
          placeholder={replaceExpected}
          autocomplete="off"
        />
        {#if replaceError}
          <div class="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">{replaceError}</div>
        {/if}
        {#if replacementRecoveryRequired}
          <div class="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300">
            {$t("Branches.replacement_recovery_required")}
          </div>
        {/if}
        <div class="flex justify-end gap-2">
          <button
            class="rounded-md border border-border px-4 py-2 text-sm text-muted-foreground hover:text-foreground"
            onclick={() => { replaceTarget = null; replaceConfirmation = ""; replaceError = null; }}
            disabled={replacementRecoveryRequired || replaceDatabaseMut.isPending}
          >
            {$t("Branches.cancel")}
          </button>
          <button
            class="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
            onclick={() => replaceDatabaseMut.mutate(replaceTarget!.ref)}
            disabled={replacementRecoveryRequired || replaceConfirmation !== replaceExpected || replaceDatabaseMut.isPending}
          >
            {#if replaceDatabaseMut.isPending}<Loader2 class="h-4 w-4 animate-spin" />{:else}{$t("Branches.replace_database")}{/if}
          </button>
        </div>
      </div>
    </div>
  {/if}

  {#if diffTarget}
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true">
      <div class="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-card p-6 space-y-4">
        <div class="flex items-center justify-between gap-3">
          <h3 class="flex items-center gap-2 text-base font-semibold">
            <GitCompare class="h-4 w-4 text-brand" />
            {$t("Branches.schema_diff_title", { values: { name: diffTarget.name } })}
          </h3>
          <button type="button" onclick={() => { diffTarget = null; diffReport = null; diffError = null; }} class="rounded border px-2 py-1 text-xs hover:bg-muted">
            {$t("Common.close")}
          </button>
        </div>
        {#if diffLoading}
          <div class="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <Loader2 class="h-4 w-4 animate-spin" />
            {$t("Common.loading")}
          </div>
        {:else if diffError}
          <div class="rounded border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400">{diffError}</div>
        {:else if diffReport}
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="rounded border p-2.5"><div class="text-base font-semibold text-emerald-500">+{diffReport.added_tables.length} / -{diffReport.removed_tables.length}</div><div class="text-muted-foreground">{$t("Branches.diff_tables")}</div></div>
            <div class="rounded border p-2.5"><div class="text-base font-semibold">{diffReport.column_changes.length}</div><div class="text-muted-foreground">{$t("Branches.diff_columns")}</div></div>
            <div class="rounded border p-2.5"><div class="text-base font-semibold">{diffReport.policy_changes.length}</div><div class="text-muted-foreground">{$t("Branches.diff_policies")}</div></div>
          </div>
          {#if diffReport.added_tables.length === 0 && diffReport.removed_tables.length === 0 && diffReport.column_changes.length === 0 && diffReport.policy_changes.length === 0}
            <p class="rounded border border-dashed py-6 text-center text-xs text-muted-foreground">{$t("Branches.diff_empty")}</p>
          {:else}
            <div class="space-y-2 text-xs font-mono">
              {#each diffReport.added_tables as tbl (`add-${tbl}`)}
                <div class="rounded border border-emerald-500/30 bg-emerald-500/5 px-3 py-1.5 text-emerald-600">+ TABLE public.{tbl}</div>
              {/each}
              {#each diffReport.removed_tables as tbl (`rm-${tbl}`)}
                <div class="rounded border border-red-500/30 bg-red-500/5 px-3 py-1.5 text-red-500">- TABLE public.{tbl}</div>
              {/each}
              {#each diffReport.column_changes as ch (`${ch.table}.${ch.column}`)}
                <div class="rounded border bg-muted/20 px-3 py-1.5">
                  <span class="uppercase font-semibold">{ch.kind}</span> {ch.table}.{ch.column}
                  {#if ch.parent_type || ch.branch_type}
                    <span class="text-muted-foreground">({ch.parent_type ?? "∅"} → {ch.branch_type ?? "∅"})</span>
                  {/if}
                </div>
              {/each}
              {#each diffReport.policy_changes as pol (`${pol.table}.${pol.policy}`)}
                <div class="rounded border bg-muted/20 px-3 py-1.5">
                  <span class="uppercase font-semibold">RLS {pol.kind}</span> {pol.table} · {pol.policy} ({pol.branch_cmd ?? pol.parent_cmd ?? ""})
                </div>
              {/each}
            </div>
          {/if}
        {/if}
      </div>
    </div>
  {/if}

  {#if previewTarget}
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true">
      <div class="max-h-[88vh] w-full max-w-3xl overflow-y-auto rounded-lg border border-border bg-card p-6 space-y-5">
        <div class="flex items-center justify-between gap-3">
          <div>
            <h3 class="flex items-center gap-2 text-base font-semibold">
              <GitPullRequest class="h-4 w-4 text-brand" />
              {$t("Branches.preview_wizard_title", { values: { name: previewTarget.name } })}
            </h3>
            <p class="mt-0.5 text-xs text-muted-foreground">{$t("Branches.preview_wizard_subtitle")}</p>
          </div>
          <button type="button" onclick={() => { previewTarget = null; previewSummary = null; previewError = null; }} class="rounded border px-2 py-1 text-xs hover:bg-muted">
            {$t("Common.close")}
          </button>
        </div>

        {#if previewLoading}
          <div class="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
            <Loader2 class="h-4 w-4 animate-spin" />
            {$t("Common.loading")}
          </div>
        {:else if previewError}
          <div class="rounded border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400">{previewError}</div>
        {:else if previewSummary}
          <div class="grid gap-3 md:grid-cols-2 text-xs">
            <div class="rounded-lg border bg-background p-3 space-y-1.5">
              <div class="font-semibold text-foreground">{$t("Branches.stage_urls")}</div>
              <div class="font-mono text-[11px] break-all">API: <span class="text-brand">{previewSummary.urls.api}</span></div>
              <div class="font-mono text-[11px] break-all">Studio: <span class="text-brand">{previewSummary.urls.studio}</span></div>
              {#if previewSummary.branch.pr_comment_url}
                <a href={previewSummary.branch.pr_comment_url} target="_blank" rel="noreferrer" class="inline-block text-[11px] text-brand hover:underline">
                  {$t("Branches.view_pr_comment")} →
                </a>
              {/if}
            </div>

            <div class="rounded-lg border bg-background p-3 space-y-1.5">
              <div class="font-semibold text-foreground">{$t("Branches.stage_diff")}</div>
              {#if previewSummary.schema_diff_error}
                <div class="text-amber-500">{previewSummary.schema_diff_error}</div>
              {:else if previewSummary.schema_diff}
                <div>
                  +{previewSummary.schema_diff.added_tables.length} / -{previewSummary.schema_diff.removed_tables.length} {$t("Branches.diff_tables")},
                  {previewSummary.schema_diff.column_changes.length} {$t("Branches.diff_columns")},
                  {previewSummary.schema_diff.policy_changes.length} {$t("Branches.diff_policies")}
                </div>
              {/if}
            </div>
          </div>

          <div class="rounded-lg border bg-background p-3 space-y-2 text-xs">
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
              <div class="text-amber-500">{previewSummary.promotion_plan_error}</div>
            {:else if previewSummary.promotion_plan}
              <div class="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 px-2.5 py-1.5 text-xs text-emerald-500 hover:bg-emerald-500/10"
                  onclick={() => { const b = previewTarget; previewTarget = null; if (b) openPromotion(b); }}
                >
                  <ArrowUpCircle class="h-3.5 w-3.5" />
                  {$t("Branches.review_migrations")}
                </button>
                {#if previewSummary.branch.pr_number}
                  <button
                    type="button"
                    disabled={prCommentPosting || !previewSummary.pr_comment_ready}
                    class="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs hover:bg-muted disabled:opacity-50"
                    onclick={() => previewTarget && void postPrComment(previewTarget)}
                  >
                    {#if prCommentPosting}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<GitPullRequest class="h-3.5 w-3.5 text-brand" />{/if}
                    {$t("Branches.post_pr_comment")}
                  </button>
                {/if}
              </div>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  {/if}
</div>
