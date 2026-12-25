<script lang="ts">
  import { untrack } from "svelte";
  import { t } from "svelte-i18n";
  import { Clock, GitPullRequest, Loader2 } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import Textarea from "@svadmin/ui/components/ui/textarea/textarea.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import type {
    AutoBranchingConfig,
    PitrBranchPlanResponse,
    PreviewPiiColumnRule,
  } from "./branch-types";

  let {
    projectRef,
    showAutoBranch = false,
    showPitrPlanner = false,
    onSavedMessage,
    onErrorMessage,
  }: {
    projectRef: string | undefined;
    showAutoBranch?: boolean;
    showPitrPlanner?: boolean;
    onSavedMessage?: (message: string) => void;
    onErrorMessage?: (message: string) => void;
  } = $props();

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

  let pitrBranchName = $state("pitr-recovery-preview");
  let pitrTargetType = $state<"time" | "lsn" | "name">("time");
  let pitrTargetValue = $state("");
  let pitrLoading = $state(false);
  let pitrError = $state<string | null>(null);
  let pitrPlan = $state<PitrBranchPlanResponse | null>(null);

  const dataModeOptions = $derived([
    { value: "schema_only", label: $t("Branches.schema_only") },
    { value: "full_clone", label: $t("Branches.schema_and_data") },
  ]);

  const cloneStrategyOptions = [
    { value: "auto", label: "auto" },
    { value: "pg_dump", label: "pg_dump" },
    { value: "zfs_clone", label: "zfs_clone" },
    { value: "juicefs_clone", label: "juicefs_clone" },
    { value: "pg18_file_copy", label: "pg18_file_copy" },
  ] as const;

  const pitrTargetOptions = [
    { value: "time", label: "time (ISO-8601)" },
    { value: "lsn", label: "lsn (0/16B4A80)" },
    { value: "name", label: "name (restore point)" },
  ] as const;

  async function loadAutoBranchingConfig(ref: string) {
    try {
      const res = await apiClient(`/v1/projects/${ref}/auto-branching`);
      if (!res.ok) return;
      const data = (await res.json()) as {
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

  $effect(() => {
    const ref = projectRef;
    if (!ref) return;
    untrack(() => { void loadAutoBranchingConfig(ref); });
  });

  async function saveAutoBranching(event: SubmitEvent) {
    event.preventDefault();
    if (!projectRef || autoBranchSaving) return;
    autoBranchSaving = true;
    try {
      let parsedAnonymizeRules: PreviewPiiColumnRule[] = [];
      if (previewAnonymizeJson.trim()) {
        const raw = JSON.parse(previewAnonymizeJson) as unknown;
        if (!Array.isArray(raw)) throw new Error("anonymize_columns must be a JSON array");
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
      const data = (await res.json().catch(() => ({}))) as { config?: AutoBranchingConfig; error?: string; message?: string };
      if (!res.ok) throw new Error(data.error || data.message || $t("Branches.auto_save_failed"));
      if (data.config) autoConfig = data.config;
      webhookSecretInput = "";
      gitTokenInput = "";
      onSavedMessage?.($t("Branches.auto_saved"));
    } catch (cause) {
      onErrorMessage?.(cause instanceof Error ? cause.message : $t("Branches.auto_save_failed"));
    } finally {
      autoBranchSaving = false;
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
      const data = (await res.json().catch(() => ({}))) as Partial<PitrBranchPlanResponse> & { error?: string; message?: string };
      if (!res.ok || !data.plan) throw new Error(data.error || data.message || $t("Branches.pitr_plan_failed"));
      pitrPlan = data as PitrBranchPlanResponse;
    } catch (cause) {
      pitrError = cause instanceof Error ? cause.message : $t("Branches.pitr_plan_failed");
    } finally {
      pitrLoading = false;
    }
  }
</script>

{#if showAutoBranch}
  <DataPanel title={$t("Branches.auto_pr_title")} description={$t("Branches.auto_pr_desc")}>
    {#snippet actions()}
      <label class="inline-flex items-center gap-2 text-xs font-semibold">
        <input type="checkbox" bind:checked={autoConfig.enabled} class="accent-primary" />
        {$t("Branches.auto_enabled")}
      </label>
    {/snippet}

    <form onsubmit={saveAutoBranching} class="space-y-3 text-xs">
      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.git_url")}</span>
          <Input bind:value={autoConfig.git_url} placeholder="https://github.com/org/repo.git" class="font-mono text-xs" />
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.base_branch")}</span>
          <Input bind:value={autoConfig.base_branch} placeholder="main" class="font-mono text-xs" />
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.branch_prefix")}</span>
          <Input bind:value={autoConfig.branch_prefix} placeholder="preview-" class="font-mono text-xs" />
        </label>
        <div class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.data_mode")}</span>
          <NativeCustomizableSelect options={dataModeOptions} bind:value={autoConfig.preview_data_mode} ariaLabel={$t("Branches.data_mode")} />
        </div>
        <div class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.clone_strategy")}</span>
          <NativeCustomizableSelect options={cloneStrategyOptions} bind:value={autoConfig.clone_strategy} ariaLabel={$t("Branches.clone_strategy")} class="font-mono" />
        </div>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.webhook_secret")}</span>
          <Input type="password" bind:value={webhookSecretInput} placeholder={autoConfig.has_webhook_secret ? "••••••••" : $t("Branches.webhook_secret_placeholder")} class="font-mono text-xs" />
        </label>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.git_token")}</span>
          <Input type="password" bind:value={gitTokenInput} placeholder={autoConfig.has_git_token ? "••••••••" : $t("Branches.git_token_placeholder")} class="font-mono text-xs" />
        </label>
      </div>

      <div class="grid gap-3 sm:grid-cols-2">
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.exclude_patterns")}</span>
          <Input bind:value={excludePatternsText} placeholder="dependabot/*, docs/*" class="font-mono text-xs" />
        </label>
        <div class="flex flex-wrap items-end gap-4 pb-1">
          <label class="inline-flex items-center gap-1.5">
            <input type="checkbox" bind:checked={autoConfig.pr_previews_enabled} class="accent-primary" />
            {$t("Branches.pr_previews_enabled")}
          </label>
          <label class="inline-flex items-center gap-1.5">
            <input type="checkbox" bind:checked={autoConfig.cleanup_on_pr_close} class="accent-primary" />
            {$t("Branches.cleanup_on_pr_close")}
          </label>
          <label class="inline-flex items-center gap-1.5">
            <input type="checkbox" bind:checked={autoConfig.post_pr_comments} class="accent-primary" />
            {$t("Branches.post_pr_comments")}
          </label>
        </div>
      </div>

      <div class="space-y-2.5 rounded-md border bg-muted/20 p-3">
        <label class="inline-flex items-center gap-2 font-medium">
          <input type="checkbox" bind:checked={previewSeedingEnabled} class="accent-primary" />
          {$t("Branches.preview_seeding_enabled")}
        </label>
        {#if previewSeedingEnabled}
          <div class="grid gap-3 md:grid-cols-2">
            <label class="space-y-1">
              <span class="block text-muted-foreground">{$t("Branches.preview_seed_sql")}</span>
              <Textarea bind:value={previewSeedSql} rows={3} placeholder="INSERT INTO public.demo_items (name) VALUES ('preview-sample');" class="font-mono text-[11px]" />
            </label>
            <label class="space-y-1">
              <span class="block text-muted-foreground">{$t("Branches.preview_anonymize_json")}</span>
              <Textarea bind:value={previewAnonymizeJson} rows={3} class="font-mono text-[11px]" />
            </label>
          </div>
        {/if}
      </div>

      {#if cloneCapabilitiesNote}
        <p class="text-[11px] text-muted-foreground">{cloneCapabilitiesNote}</p>
      {/if}

      <div class="flex justify-end">
        <Button size="sm" type="submit" disabled={autoBranchSaving}>
          {#if autoBranchSaving}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<GitPullRequest class="h-3.5 w-3.5" />{/if}
          {$t("Common.save")}
        </Button>
      </div>
    </form>
  </DataPanel>
{/if}

{#if showPitrPlanner}
  <DataPanel title={$t("Branches.pitr_title")} description={$t("Branches.pitr_desc")}>
    <form onsubmit={submitPitrPreview} class="space-y-3 text-xs">
      <div class="grid gap-3 sm:grid-cols-3">
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.pitr_branch_name")}</span>
          <Input bind:value={pitrBranchName} placeholder="pitr-recovery-preview" class="font-mono text-xs" />
        </label>
        <div class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.pitr_target_type")}</span>
          <NativeCustomizableSelect options={pitrTargetOptions} bind:value={pitrTargetType} ariaLabel={$t("Branches.pitr_target_type")} class="font-mono" />
        </div>
        <label class="space-y-1">
          <span class="block text-muted-foreground">{$t("Branches.pitr_target_value")}</span>
          <Input
            bind:value={pitrTargetValue}
            placeholder={pitrTargetType === "time" ? "2026-12-06T02:15:00Z" : pitrTargetType === "lsn" ? "0/16B4A80" : "before_deploy"}
            class="font-mono text-xs"
          />
        </label>
      </div>

      {#if pitrError}
        <FeedbackNotice tone="danger" message={pitrError} />
      {/if}

      {#if pitrPlan}
        <div class="space-y-1.5 rounded-md border bg-muted/20 p-3">
          <div class="font-medium text-foreground">{pitrPlan.plan.note}</div>
          <div class="font-mono text-[11px] text-muted-foreground">PGDATA: {pitrPlan.plan.staging_pgdata_dir}</div>
          <pre class="overflow-x-auto rounded bg-muted/60 p-2 font-mono text-[11px]">{pitrPlan.plan.restore_command.join(" ")}</pre>
        </div>
      {/if}

      <div class="flex justify-end">
        <Button size="sm" type="submit" disabled={pitrLoading || !pitrTargetValue.trim()}>
          {#if pitrLoading}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Clock class="h-3.5 w-3.5" />{/if}
          {$t("Branches.pitr_preview_plan")}
        </Button>
      </div>
    </form>
  </DataPanel>
{/if}
