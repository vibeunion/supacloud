<script lang="ts">
  import {
    describeAuthzDenial,
    type AuthzDenialView,
    type PermissionBoundaryProps,
    type SvelteAuthzExplanation,
  } from "./authz.js";

  let {
    store,
    require: requiredPermission,
    locale = "zh-CN",
    onRequestAccess,
    onRetry,
    onCopyDiagnostics,
    children,
    loading,
    notFound,
    denied,
  }: PermissionBoundaryProps = $props();

  let reasonText = $state("");
  let copied = $state(false);

  const subPermissionDeniedView = $derived.by((): AuthzDenialView | null => {
    const state = $store;
    if (state.status !== "allowed" || !requiredPermission) return null;
    if (store.can(requiredPermission)) return null;
    const base = state.explanation;
    const synthetic: SvelteAuthzExplanation = {
      allowed: false,
      status: 403,
      denyReason: base && base.activeRoles.length > 0 ? "missing_role_capability" : "missing_resource_relation",
      permission: requiredPermission,
      domainType: base?.domainType ?? "resource",
      domainId: base?.domainId ?? "current",
      resourceExistsInTenant: true,
      permissions: base?.permissions ?? [],
      capabilities: state.capabilities,
      activeRoles: base?.activeRoles ?? [],
      matchedRelations: base?.matchedRelations ?? [],
      requiredRelations: [],
      requiredRoles: [],
      grantableByRoles: base?.grantableByRoles ?? [],
      ...(base?.requestId !== undefined ? { requestId: base.requestId } : {}),
    };
    return describeAuthzDenial(synthetic, { locale });
  });

  const activeDenialView = $derived($store.denialView ?? subPermissionDeniedView);

  async function handleRequestSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    await store.submitAccessRequest(reasonText, onRequestAccess);
  }

  async function handleCopy(): Promise<void> {
    const ticket = activeDenialView?.diagnosticTicket ?? store.buildDiagnosticTicket();
    if (!ticket) return;
    if (onCopyDiagnostics) {
      await onCopyDiagnostics(ticket);
    } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(ticket);
    }
    copied = true;
  }
</script>

{#if $store.status === "loading"}
  {#if loading}
    {@render loading()}
  {:else}
    <div class="supacloud-authz-card" role="status" aria-busy="true">
      <p class="supacloud-authz-summary">
        {locale === "en-US" ? "Verifying workspace permissions..." : "正在核验访问权限…"}
      </p>
    </div>
  {/if}
{:else if $store.status === "not_found"}
  {#if notFound}
    {@render notFound($store.explanation)}
  {:else if activeDenialView}
    <section class="supacloud-authz-card" role="alert" data-deny-reason="resource_not_found">
      <div class="supacloud-authz-header">
        <span class="supacloud-authz-badge">{activeDenialView.badgeLabel}</span>
        <h3 class="supacloud-authz-title">{activeDenialView.title}</h3>
      </div>
      <p class="supacloud-authz-summary">{activeDenialView.summary}</p>
      <p class="supacloud-authz-remediation">{activeDenialView.remediation}</p>
    </section>
  {/if}
{:else if $store.status === "error"}
  <section class="supacloud-authz-card" role="alert" data-deny-reason="adapter_error">
    <h3 class="supacloud-authz-title">
      {locale === "en-US" ? "Authorization check unavailable" : "权限校验服务暂时不可用"}
    </h3>
    <p class="supacloud-authz-summary">{$store.errorMessage}</p>
    {#if onRetry}
      <div class="supacloud-authz-actions">
        <button type="button" class="supacloud-authz-btn" onclick={() => onRetry()}>
          {locale === "en-US" ? "Retry" : "重试"}
        </button>
      </div>
    {/if}
  </section>
{:else if activeDenialView}
  {#if denied}
    {@render denied(activeDenialView, $store)}
  {:else}
    <section
      class="supacloud-authz-card"
      role="alert"
      data-deny-reason={$store.explanation?.denyReason ?? "denied"}
    >
      <div class="supacloud-authz-header">
        <span class="supacloud-authz-badge">{activeDenialView.badgeLabel}</span>
        <h3 class="supacloud-authz-title">{activeDenialView.title}</h3>
      </div>

      <p class="supacloud-authz-summary">{activeDenialView.summary}</p>
      <p class="supacloud-authz-remediation">{activeDenialView.remediation}</p>

      {#if activeDenialView.requiredRelationBadges.length > 0 || activeDenialView.requiredRoleBadges.length > 0}
        <div class="supacloud-authz-chips">
          {#each activeDenialView.requiredRelationBadges as rel (rel)}
            <span class="supacloud-authz-chip">{rel}</span>
          {/each}
          {#each activeDenialView.requiredRoleBadges as role (role)}
            <span class="supacloud-authz-chip">{role}</span>
          {/each}
        </div>
      {/if}

      {#if activeDenialView.canRequestAccess && onRequestAccess}
        {#if $store.requestStatus === "submitted" || $store.requestStatus === "already_granted"}
          <p class="supacloud-authz-request-ok" role="status">
            {$store.requestMessage ?? activeDenialView.requestSuccessText}
          </p>
        {:else}
          <form class="supacloud-authz-form" onsubmit={handleRequestSubmit}>
            <input
              type="text"
              class="supacloud-authz-input"
              bind:value={reasonText}
              placeholder={activeDenialView.requestPlaceholder}
              disabled={$store.requestStatus === "submitting"}
            />
            <button
              type="submit"
              class="supacloud-authz-btn supacloud-authz-btn-primary"
              disabled={$store.requestStatus === "submitting"}
            >
              {$store.requestStatus === "submitting"
                ? activeDenialView.requestSubmittingLabel
                : activeDenialView.requestButtonLabel}
            </button>
          </form>
          {#if $store.requestStatus === "failed" && $store.requestMessage}
            <p class="supacloud-authz-request-err">{$store.requestMessage}</p>
          {/if}
        {/if}
      {/if}

      <div class="supacloud-authz-footer">
        {#if $store.explanation?.requestId}
          <span class="supacloud-authz-reqid">
            {activeDenialView.requestIdLabel}：<code>{$store.explanation.requestId}</code>
          </span>
        {/if}
        <div class="supacloud-authz-actions">
          <button type="button" class="supacloud-authz-btn" onclick={handleCopy}>
            {copied ? activeDenialView.copiedDiagnosticLabel : activeDenialView.copyDiagnosticLabel}
          </button>
          {#if onRetry}
            <button type="button" class="supacloud-authz-btn" onclick={() => onRetry()}>
              {activeDenialView.retryLabel}
            </button>
          {/if}
        </div>
      </div>
    </section>
  {/if}
{:else if children}
  {@render children($store.capabilities)}
{/if}

<style>
  .supacloud-authz-card {
    border: 1px solid var(--supacloud-authz-border, #d0d7de);
    border-radius: 12px;
    padding: 1.25rem;
    background: var(--supacloud-authz-bg, #ffffff);
    color: var(--supacloud-authz-fg, #1f2328);
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .supacloud-authz-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }
  .supacloud-authz-badge {
    font-size: 0.75rem;
    padding: 0.15rem 0.55rem;
    border-radius: 999px;
    background: var(--supacloud-authz-badge-bg, #fff8c5);
    color: var(--supacloud-authz-badge-fg, #7d4e00);
    font-weight: 500;
  }
  .supacloud-authz-title {
    margin: 0;
    font-size: 1.05rem;
    font-weight: 600;
  }
  .supacloud-authz-summary,
  .supacloud-authz-remediation {
    margin: 0;
    font-size: 0.9rem;
    line-height: 1.5;
  }
  .supacloud-authz-remediation {
    color: var(--supacloud-authz-muted, #57606a);
  }
  .supacloud-authz-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
  }
  .supacloud-authz-chip {
    font-size: 0.78rem;
    padding: 0.15rem 0.5rem;
    border-radius: 6px;
    background: var(--supacloud-authz-chip-bg, #f6f8fa);
    border: 1px solid var(--supacloud-authz-border, #d0d7de);
  }
  .supacloud-authz-form {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .supacloud-authz-input {
    flex: 1 1 220px;
    padding: 0.45rem 0.7rem;
    border-radius: 8px;
    border: 1px solid var(--supacloud-authz-border, #d0d7de);
    font-size: 0.875rem;
  }
  .supacloud-authz-footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
    padding-top: 0.35rem;
    border-top: 1px solid var(--supacloud-authz-border, #eaeef2);
  }
  .supacloud-authz-reqid {
    font-size: 0.8rem;
    color: var(--supacloud-authz-muted, #57606a);
  }
  .supacloud-authz-actions {
    display: flex;
    gap: 0.5rem;
  }
  .supacloud-authz-btn {
    padding: 0.4rem 0.8rem;
    border-radius: 8px;
    border: 1px solid var(--supacloud-authz-border, #d0d7de);
    background: var(--supacloud-authz-btn-bg, #f6f8fa);
    cursor: pointer;
    font-size: 0.85rem;
  }
  .supacloud-authz-btn-primary {
    background: var(--supacloud-authz-primary-bg, #0969da);
    border-color: var(--supacloud-authz-primary-bg, #0969da);
    color: #ffffff;
  }
  .supacloud-authz-request-ok {
    margin: 0;
    font-size: 0.875rem;
    color: var(--supacloud-authz-ok, #1a7f37);
  }
  .supacloud-authz-request-err {
    margin: 0;
    font-size: 0.85rem;
    color: var(--supacloud-authz-err, #cf222e);
  }
</style>
