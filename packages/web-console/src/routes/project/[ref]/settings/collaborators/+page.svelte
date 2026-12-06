<script lang="ts">
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import {
    CAPABILITY_GROUPS,
    COLLABORATOR_ROLES,
    CollaboratorAccessError,
    INVITATION_ROLES,
    ROLE_CAPABILITIES,
    inviteCollaborator,
    loadCollaboratorInvitations,
    loadCollaborators,
    removeCollaborator,
    resendCollaboratorInvitation,
    revokeCollaboratorInvitation,
    updateCollaborator,
    type CollaboratorInvitation,
    type CollaboratorRecord,
    type CollaboratorRole,
    type CollaboratorStatus,
  } from "$lib/project-collaborators";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import StatusTabs, { type StatusTabItem } from "@svadmin/ui/components/content/StatusTabs.svelte";
  import { Check, Copy, Loader2, MailPlus, RefreshCw, Shield, Trash2, Users } from "lucide-svelte";
  import { t } from "svelte-i18n";

  type CollaboratorTab = "members" | "invitations" | "matrix";

  const projectRef = $derived(page.params.ref ?? "");

  let activeTab = $state<CollaboratorTab>("members");
  let members = $state<CollaboratorRecord[]>([]);
  let invitations = $state<CollaboratorInvitation[]>([]);
  let loading = $state(false);
  let errorMsg = $state<string | null>(null);
  let readonlyNotice = $state(false);
  let busyId = $state<string | null>(null);
  let confirmRemoveId = $state<string | null>(null);
  let expandedCapsId = $state<string | null>(null);
  let refreshRevision = $state(0);

  let inviteEmail = $state("");
  let inviteRole = $state<CollaboratorRole>("member");
  let inviteTtl = $state(168);
  let inviting = $state(false);
  let issuedToken = $state<string | null>(null);
  let copiedToken = $state(false);

  const tabItems = $derived<StatusTabItem[]>([
    { key: "members", label: $t("Collaborators.tab_members"), count: members.length },
    { key: "invitations", label: $t("Collaborators.tab_invitations"), count: invitations.filter((i) => i.status === "pending").length },
    { key: "matrix", label: $t("Collaborators.tab_matrix") },
  ]);

  function roleLabel(role: CollaboratorRole): string {
    return $t(`Collaborators.role_${role}`);
  }

  function statusTone(status: string): "success" | "warning" | "danger" | "info" | "neutral" {
    if (status === "active" || status === "accepted") return "success";
    if (status === "pending") return "info";
    if (status === "suspended" || status === "expired") return "warning";
    return "danger";
  }

  function formatDate(value: string | null): string {
    if (!value) return "—";
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
  }

  $effect(() => {
    const ref = projectRef;
    void refreshRevision;
    if (!ref) return;
    const controller = new AbortController();
    let cancelled = false;
    loading = true;
    errorMsg = null;
    readonlyNotice = false;

    void Promise.all([
      loadCollaborators(ref, apiClient, controller.signal),
      loadCollaboratorInvitations(ref, apiClient, controller.signal),
    ])
      .then(([memberList, invitationList]) => {
        if (cancelled) return;
        members = memberList;
        invitations = invitationList;
      })
      .catch((err: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        if (err instanceof CollaboratorAccessError) {
          readonlyNotice = true;
          return;
        }
        errorMsg = err instanceof Error ? err.message : $t("Common.network_error");
      })
      .finally(() => {
        if (!cancelled) loading = false;
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  });

  async function handleRoleChange(member: CollaboratorRecord, role: CollaboratorRole) {
    if (!projectRef || role === member.role || busyId) return;
    busyId = member.id;
    errorMsg = null;
    try {
      const updated = await updateCollaborator(projectRef, member.id, { role }, apiClient);
      members = members.map((item) => (item.id === member.id ? updated : item));
    } catch (err: unknown) {
      if (err instanceof CollaboratorAccessError) readonlyNotice = true;
      else errorMsg = err instanceof Error ? err.message : $t("Common.error");
    } finally {
      busyId = null;
    }
  }

  async function handleStatusToggle(member: CollaboratorRecord) {
    if (!projectRef || busyId) return;
    const nextStatus: CollaboratorStatus = member.status === "active" ? "suspended" : "active";
    busyId = member.id;
    errorMsg = null;
    try {
      const updated = await updateCollaborator(projectRef, member.id, { status: nextStatus }, apiClient);
      members = members.map((item) => (item.id === member.id ? updated : item));
    } catch (err: unknown) {
      if (err instanceof CollaboratorAccessError) readonlyNotice = true;
      else errorMsg = err instanceof Error ? err.message : $t("Common.error");
    } finally {
      busyId = null;
    }
  }

  async function handleRemoveMember(member: CollaboratorRecord) {
    if (!projectRef || busyId) return;
    busyId = member.id;
    errorMsg = null;
    try {
      await removeCollaborator(projectRef, member.id, apiClient);
      members = members.filter((item) => item.id !== member.id);
      confirmRemoveId = null;
    } catch (err: unknown) {
      if (err instanceof CollaboratorAccessError) readonlyNotice = true;
      else errorMsg = err instanceof Error ? err.message : $t("Common.error");
    } finally {
      busyId = null;
    }
  }

  async function handleInviteSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (!projectRef || inviting || !inviteEmail.trim()) return;
    inviting = true;
    errorMsg = null;
    issuedToken = null;
    try {
      const created = await inviteCollaborator(
        projectRef,
        { email: inviteEmail.trim(), role: inviteRole, ttl_hours: inviteTtl },
        apiClient,
      );
      issuedToken = created.token ?? null;
      inviteEmail = "";
      refreshRevision += 1;
    } catch (err: unknown) {
      if (err instanceof CollaboratorAccessError) readonlyNotice = true;
      else errorMsg = err instanceof Error ? err.message : $t("Common.error");
    } finally {
      inviting = false;
    }
  }

  async function handleResend(invitation: CollaboratorInvitation) {
    if (!projectRef || busyId) return;
    busyId = invitation.id;
    errorMsg = null;
    issuedToken = null;
    try {
      const updated = await resendCollaboratorInvitation(projectRef, invitation.id, apiClient);
      issuedToken = updated.token ?? null;
      refreshRevision += 1;
    } catch (err: unknown) {
      if (err instanceof CollaboratorAccessError) readonlyNotice = true;
      else errorMsg = err instanceof Error ? err.message : $t("Common.error");
    } finally {
      busyId = null;
    }
  }

  async function handleRevoke(invitation: CollaboratorInvitation) {
    if (!projectRef || busyId) return;
    busyId = invitation.id;
    errorMsg = null;
    try {
      await revokeCollaboratorInvitation(projectRef, invitation.id, apiClient);
      invitations = invitations.map((item) => (item.id === invitation.id ? { ...item, status: "revoked" } : item));
    } catch (err: unknown) {
      if (err instanceof CollaboratorAccessError) readonlyNotice = true;
      else errorMsg = err instanceof Error ? err.message : $t("Common.error");
    } finally {
      busyId = null;
    }
  }

  async function copyIssuedToken() {
    if (!issuedToken) return;
    try { await navigator.clipboard.writeText(issuedToken); } catch {}
    copiedToken = true;
    setTimeout(() => { copiedToken = false; }, 2000);
  }
</script>

<div class="space-y-4 pb-12">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div>
      <h2 class="flex items-center gap-2 text-lg font-semibold">
        <Users class="size-4 text-brand" />
        {$t("Collaborators.title")}
      </h2>
      <p class="mt-0.5 text-xs text-muted-foreground">{$t("Collaborators.subtitle")}</p>
    </div>
    <Button
      variant="outline"
      size="sm"
      onclick={() => { refreshRevision += 1; }}
      disabled={loading}
    >
      {#if loading}<Loader2 class="size-3.5 animate-spin" />{:else}<RefreshCw class="size-3.5" />{/if}
      {$t("Collaborators.refresh")}
    </Button>
  </div>

  {#if readonlyNotice}
    <FeedbackNotice tone="info" priority="contextual" message={$t("Collaborators.readonly_notice")} />
  {/if}

  {#if errorMsg}
    <FeedbackNotice tone="danger" priority="blocking" message={errorMsg} />
  {/if}

  {#if issuedToken}
    <div class="rounded-lg border border-brand/30 bg-brand/5 p-3.5 text-xs space-y-2">
      <p class="font-medium text-foreground">{$t("Collaborators.invite_token_notice")}</p>
      <div class="flex items-center gap-2">
        <code class="flex-1 rounded border bg-background px-2.5 py-1.5 font-mono text-xs break-all">{issuedToken}</code>
        <Button variant="outline" size="sm" onclick={copyIssuedToken}>
          {#if copiedToken}<Check class="size-3.5 text-green-600" />{:else}<Copy class="size-3.5" />{/if}
          {$t("Common.copy")}
        </Button>
      </div>
    </div>
  {/if}

  <StatusTabs
    items={tabItems}
    value={activeTab}
    variant="segmented"
    onchange={(next) => { activeTab = next as CollaboratorTab; }}
  />

  {#if loading && members.length === 0 && activeTab !== "matrix"}
    <DataState state="loading" loadingLabel={$t("Collaborators.loading")} />
  {:else if activeTab === "members"}
    <DataPanel title={$t("Collaborators.tab_members")}>
      {#if members.length === 0}
        <DataState state="empty" title={$t("Collaborators.empty_members")} />
      {:else}
        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs">
            <thead class="border-b bg-muted/30">
              <tr>
                <th class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Collaborators.member_email")}</th>
                <th class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Collaborators.member_role")}</th>
                <th class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Collaborators.member_status")}</th>
                <th class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Collaborators.member_capabilities")}</th>
                <th class="px-3 py-2.5 text-right font-semibold text-muted-foreground">{$t("Collaborators.member_actions")}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border/40">
              {#each members as member (member.id)}
                <tr class="align-top hover:bg-muted/20">
                  <td class="px-3 py-3">
                    <div class="font-medium text-foreground">{member.email || member.principal_id}</div>
                    <div class="font-mono text-[11px] text-muted-foreground">{member.principal_id}</div>
                  </td>
                  <td class="px-3 py-3">
                    <select
                      value={member.role}
                      disabled={readonlyNotice || busyId === member.id}
                      aria-label={`${member.email || member.principal_id} ${$t("Collaborators.member_role")}`}
                      onchange={(e) => void handleRoleChange(member, e.currentTarget.value as CollaboratorRole)}
                      class="h-8 rounded-md border bg-background px-2 text-xs disabled:opacity-60"
                    >
                      {#each COLLABORATOR_ROLES as role (role)}
                        <option value={role}>{roleLabel(role)}</option>
                      {/each}
                    </select>
                  </td>
                  <td class="px-3 py-3">
                    <StatusBadge
                      status={statusTone(member.status)}
                      label={$t(`Collaborators.status_${member.status}`)}
                    />
                  </td>
                  <td class="px-3 py-3">
                    <button
                      type="button"
                      onclick={() => { expandedCapsId = expandedCapsId === member.id ? null : member.id; }}
                      class="inline-flex items-center gap-1.5 rounded border px-2 py-1 text-xs hover:bg-muted/40"
                    >
                      <Shield class="size-3 text-brand" />
                      <span class="tabular-nums font-semibold">{member.capabilities.length}</span>
                      {#if member.capability_allowlist}
                        <span class="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700">{$t("Collaborators.capabilities_narrowed")}</span>
                      {/if}
                    </button>
                    {#if expandedCapsId === member.id}
                      <div class="mt-2 flex max-w-md flex-wrap gap-1">
                        {#each member.capabilities as cap (cap)}
                          <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{cap}</span>
                        {/each}
                      </div>
                    {/if}
                  </td>
                  <td class="px-3 py-3 text-right">
                    <div class="inline-flex items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={readonlyNotice || busyId === member.id}
                        onclick={() => void handleStatusToggle(member)}
                      >
                        {member.status === "active" ? $t("Collaborators.suspend") : $t("Collaborators.activate")}
                      </Button>
                      {#if confirmRemoveId === member.id}
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={readonlyNotice || busyId === member.id}
                          onclick={() => void handleRemoveMember(member)}
                        >
                          {$t("Collaborators.remove_confirm")}
                        </Button>
                      {:else}
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={readonlyNotice || busyId === member.id}
                          onclick={() => { confirmRemoveId = member.id; }}
                        >
                          <Trash2 class="size-3.5" />
                          {$t("Collaborators.remove")}
                        </Button>
                      {/if}
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </DataPanel>
  {:else if activeTab === "invitations"}
    <div class="space-y-4">
      <DataPanel title={$t("Collaborators.invite_title")}>
        <form onsubmit={handleInviteSubmit} class="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_120px_auto] sm:items-end">
          <label class="space-y-1 text-xs">
            <span class="font-medium text-muted-foreground">{$t("Collaborators.invite_email")}</span>
            <input
              type="email"
              required
              bind:value={inviteEmail}
              disabled={readonlyNotice || inviting}
              placeholder="developer@example.com"
              class="h-9 w-full rounded-md border bg-background px-3 text-xs"
            />
          </label>
          <label class="space-y-1 text-xs">
            <span class="font-medium text-muted-foreground">{$t("Collaborators.invite_role")}</span>
            <select
              bind:value={inviteRole}
              disabled={readonlyNotice || inviting}
              class="h-9 w-full rounded-md border bg-background px-2.5 text-xs"
            >
              {#each INVITATION_ROLES as role (role)}
                <option value={role}>{roleLabel(role)}</option>
              {/each}
            </select>
          </label>
          <label class="space-y-1 text-xs">
            <span class="font-medium text-muted-foreground">{$t("Collaborators.invite_ttl")}</span>
            <input
              type="number"
              min="1"
              max="720"
              bind:value={inviteTtl}
              disabled={readonlyNotice || inviting}
              class="h-9 w-full rounded-md border bg-background px-2.5 text-xs tabular-nums"
            />
          </label>
          <Button type="submit" size="sm" disabled={readonlyNotice || inviting || !inviteEmail.trim()}>
            {#if inviting}<Loader2 class="size-3.5 animate-spin" />{:else}<MailPlus class="size-3.5" />{/if}
            {$t("Collaborators.invite_submit")}
          </Button>
        </form>
      </DataPanel>

      <DataPanel title={$t("Collaborators.tab_invitations")}>
        {#if invitations.length === 0}
          <DataState state="empty" title={$t("Collaborators.empty_invitations")} />
        {:else}
          <div class="overflow-x-auto">
            <table class="w-full text-left text-xs">
              <thead class="border-b bg-muted/30">
                <tr>
                  <th class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Collaborators.member_email")}</th>
                  <th class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Collaborators.member_role")}</th>
                  <th class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Collaborators.member_status")}</th>
                  <th class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Collaborators.invitation_expires")}</th>
                  <th class="px-3 py-2.5 text-right font-semibold text-muted-foreground">{$t("Collaborators.member_actions")}</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-border/40">
                {#each invitations as invitation (invitation.id)}
                  <tr class="hover:bg-muted/20">
                    <td class="px-3 py-3 font-medium">{invitation.email}</td>
                    <td class="px-3 py-3">{roleLabel(invitation.role)}</td>
                    <td class="px-3 py-3">
                      <StatusBadge status={statusTone(invitation.status)} label={invitation.status} />
                    </td>
                    <td class="px-3 py-3 text-muted-foreground">{formatDate(invitation.expires_at)}</td>
                    <td class="px-3 py-3 text-right">
                      {#if invitation.status === "pending"}
                        <div class="inline-flex items-center gap-1.5">
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={readonlyNotice || busyId === invitation.id}
                            onclick={() => void handleResend(invitation)}
                          >
                            {$t("Collaborators.resend")}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={readonlyNotice || busyId === invitation.id}
                            onclick={() => void handleRevoke(invitation)}
                          >
                            {$t("Collaborators.revoke")}
                          </Button>
                        </div>
                      {/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </DataPanel>
    </div>
  {:else}
    <DataPanel
      title={$t("Collaborators.tab_matrix")}
      description={$t("Collaborators.matrix_desc")}
    >
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="border-b bg-muted/30">
            <tr>
              <th class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Collaborators.matrix_group")}</th>
              {#each COLLABORATOR_ROLES as role (role)}
                <th class="px-3 py-2.5 font-semibold text-muted-foreground">
                  {roleLabel(role)} ({ROLE_CAPABILITIES[role].length})
                </th>
              {/each}
            </tr>
          </thead>
          <tbody class="divide-y divide-border/40">
            {#each CAPABILITY_GROUPS as group (group.id)}
              <tr class="align-top">
                <td class="px-3 py-3 font-medium text-foreground">{$t(group.labelKey)}</td>
                {#each COLLABORATOR_ROLES as role (role)}
                  {@const granted = group.capabilities.filter((c) => ROLE_CAPABILITIES[role].includes(c))}
                  <td class="px-3 py-3">
                    {#if granted.length === 0}
                      <span class="text-muted-foreground">—</span>
                    {:else}
                      <div class="flex flex-wrap gap-1">
                        {#each granted as cap (cap)}
                          <span class="rounded bg-brand/10 px-1.5 py-0.5 font-mono text-[10px] text-brand">{cap}</span>
                        {/each}
                      </div>
                    {/if}
                  </td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </DataPanel>
  {/if}
</div>
