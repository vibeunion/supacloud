<script lang="ts">
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { CheckCircle2, Loader2, RefreshCw, ShieldAlert, ShieldCheck, XCircle } from "lucide-svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import {
    loadProjectLegacyApiKeyPolicy,
    updateProjectLegacyApiKeyPolicy,
    type LegacyApiKeyPolicyReport,
  } from "$lib/legacy-api-key-policy";

  interface Props {
    projectRef: string | undefined;
  }

  let { projectRef }: Props = $props();

  let policy = $state<LegacyApiKeyPolicyReport | null>(null);
  let loading = $state(false);
  let mutating = $state(false);
  let forceRetire = $state(false);
  let confirmRetire = $state(false);
  let errorMsg = $state<string | null>(null);

  async function fetchPolicy(ref: string, signal?: AbortSignal) {
    loading = true;
    errorMsg = null;
    try {
      const report = await loadProjectLegacyApiKeyPolicy(ref, apiClient, signal);
      if (!signal?.aborted) {
        policy = report;
      }
    } catch (err: unknown) {
      if (!signal?.aborted) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (!signal?.aborted) {
        loading = false;
      }
    }
  }

  $effect(() => {
    const ref = projectRef?.trim();
    policy = null;
    confirmRetire = false;
    errorMsg = null;
    if (!ref) return;
    const controller = new AbortController();
    void fetchPolicy(ref, controller.signal);
    return () => controller.abort();
  });

  async function applyPolicyChange(enableLegacyKeys: boolean) {
    const ref = projectRef?.trim();
    if (!ref || mutating) return;
    mutating = true;
    confirmRetire = false;
    errorMsg = null;
    try {
      const outcome = await updateProjectLegacyApiKeyPolicy(
        ref,
        {
          legacy_api_keys_enabled: enableLegacyKeys,
          force: enableLegacyKeys ? false : forceRetire,
        },
        apiClient,
      );
      if (outcome.kind === "updated") {
        policy = outcome.policy;
        toast.success($t("ApiDocs.legacy_updated_toast"));
      } else {
        if (outcome.policy) policy = outcome.policy;
        errorMsg = `[${outcome.code}] ${outcome.message}`;
      }
    } catch (err: unknown) {
      errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      mutating = false;
    }
  }
</script>

<div class="space-y-3 rounded-xl border bg-card p-5">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div>
      <h2 class="flex items-center gap-2 text-sm font-semibold">
        <ShieldCheck size={15} class="text-primary" />
        {$t("ApiDocs.legacy_policy_title")}
      </h2>
      <p class="mt-0.5 text-xs text-muted-foreground">{$t("ApiDocs.legacy_policy_desc")}</p>
    </div>

    <div class="flex flex-wrap items-center gap-2">
      {#if policy}
        <StatusBadge
          status={policy.legacy_api_keys_enabled ? "warning" : "success"}
          label={$t(policy.legacy_api_keys_enabled ? "ApiDocs.legacy_status_enabled" : "ApiDocs.legacy_status_retired")}
        />
        {#if policy.legacy_api_keys_enabled}
          <StatusBadge
            status={policy.ready_to_retire ? "info" : "danger"}
            label={$t(policy.ready_to_retire ? "ApiDocs.legacy_ready_badge" : "ApiDocs.legacy_not_ready_badge")}
          />
        {/if}
      {/if}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={loading || !projectRef}
        onclick={() => projectRef && void fetchPolicy(projectRef)}
      >
        {#if loading}<Loader2 size={12} class="animate-spin" />{:else}<RefreshCw size={12} />{/if}
        {$t("ApiDocs.legacy_refresh_btn")}
      </Button>
    </div>
  </div>

  {#if errorMsg}
    <FeedbackNotice tone="danger" message={errorMsg} />
  {/if}

  {#if policy}
    <div class="grid gap-2.5 sm:grid-cols-2">
      <div class="flex items-center justify-between rounded-lg border bg-muted/20 px-3 py-2 text-xs">
        <span>{$t("ApiDocs.legacy_check_es256")}</span>
        {#if policy.checks.es256_jwt_keys_active}
          <CheckCircle2 size={14} class="text-emerald-600" />
        {:else}
          <XCircle size={14} class="text-destructive" />
        {/if}
      </div>

      <div class="flex items-center justify-between rounded-lg border bg-muted/20 px-3 py-2 text-xs">
        <span>{$t("ApiDocs.legacy_check_publishable")}</span>
        {#if policy.checks.publishable_key_configured}
          <CheckCircle2 size={14} class="text-emerald-600" />
        {:else}
          <XCircle size={14} class="text-destructive" />
        {/if}
      </div>

      <div class="flex items-center justify-between rounded-lg border bg-muted/20 px-3 py-2 text-xs">
        <span>{$t("ApiDocs.legacy_check_secret")}</span>
        {#if policy.checks.secret_key_configured}
          <CheckCircle2 size={14} class="text-emerald-600" />
        {:else}
          <XCircle size={14} class="text-destructive" />
        {/if}
      </div>

      <div class="flex items-center justify-between rounded-lg border bg-muted/20 px-3 py-2 text-xs">
        <span>{$t("ApiDocs.legacy_check_zero_traffic")}</span>
        <span class="inline-flex items-center gap-1.5 font-mono">
          <span>{$t("ApiDocs.legacy_observed_uses")}: {policy.checks.observed_legacy_uses_total}</span>
          {#if policy.checks.zero_observed_legacy_traffic}
            <CheckCircle2 size={14} class="text-emerald-600" />
          {:else}
            <ShieldAlert size={14} class="text-amber-600" />
          {/if}
        </span>
      </div>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/10 px-3 py-2 text-xs text-muted-foreground">
      <span>
        {$t("ApiDocs.legacy_check_runtime_mode")}:
        <code class="font-mono text-foreground">{policy.checks.auth_runtime_mode}</code>
        ({policy.checks.authority_project_ref})
      </span>
      {#if Object.keys(policy.checks.observed_by_surface).length > 0}
        <span class="font-mono">
          {$t("ApiDocs.legacy_surface_breakdown")}:
          {Object.entries(policy.checks.observed_by_surface)
            .map(([surface, count]) => `${surface}=${count}`)
            .join(", ")}
        </span>
      {/if}
    </div>

    {#if policy.blockers.length > 0}
      <div class="space-y-1 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs">
        {#each policy.blockers as blk (`${blk.code}:${blk.message}`)}
          <div class="flex items-start gap-1.5 {blk.hard ? 'text-destructive' : 'text-amber-700'}">
            <ShieldAlert size={13} class="mt-0.5 shrink-0" />
            <span><code class="font-mono">[{blk.code}]</code> {blk.message}</span>
          </div>
        {/each}
      </div>
    {/if}

    <div class="flex flex-wrap items-center justify-between gap-3 pt-1">
      {#if policy.legacy_api_keys_enabled}
        <label class="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <input type="checkbox" bind:checked={forceRetire} class="rounded border" />
          <span>{$t("ApiDocs.legacy_force_label")}</span>
        </label>

        <div class="flex items-center gap-2">
          {#if confirmRetire}
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={mutating}
              onclick={() => void applyPolicyChange(false)}
            >
              {#if mutating}<Loader2 size={12} class="animate-spin" />{/if}
              {$t("ApiDocs.legacy_retire_confirm_btn")}
            </Button>
            <Button type="button" variant="ghost" size="sm" onclick={() => { confirmRetire = false; }}>
              {$t("Common.cancel")}
            </Button>
          {:else}
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={mutating || (!policy.ready_to_retire && !forceRetire)}
              onclick={() => { confirmRetire = true; }}
            >
              {$t("ApiDocs.legacy_retire_btn")}
            </Button>
          {/if}
        </div>
      {:else}
        <div></div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={mutating}
          onclick={() => void applyPolicyChange(true)}
        >
          {#if mutating}<Loader2 size={12} class="animate-spin" />{/if}
          {$t("ApiDocs.legacy_reenable_btn")}
        </Button>
      {/if}
    </div>
  {/if}
</div>
