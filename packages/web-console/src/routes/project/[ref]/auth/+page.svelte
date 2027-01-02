<script lang="ts">
  import { resolve } from "$app/paths";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import {
    createAuthUserClient, type CreateAuthUserInput, type InviteAuthUserInput,
  } from "$lib/auth-user-mutations";
  import {
    generateAuthUserActionLink,
    setAuthUserSuspended,
  } from "$lib/auth-ferriskey";
  import { page } from "$app/state";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { t } from "svelte-i18n";
  import { ArrowRightLeft, Ban, CheckCircle2, Eye, KeyRound, Link2, Mail, Shield, UserPlus } from "lucide-svelte";
  import { createMutation } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import AuthUserDetailDrawer from "./AuthUserDetailDrawer.svelte";

  const projectRef = $derived(page.params.ref ?? "");
  const mutationScope = $derived({ projectRef, controller: new AbortController() });
  $effect(() => {
    const scope = mutationScope;
    return () => scope.controller.abort();
  });
  type MutationTarget<T> = { scope: typeof mutationScope; input: T };
  function ownsMutation(scope: typeof mutationScope) {
    return scope === mutationScope && !scope.controller.signal.aborted;
  }
  let tableVersion = $state(0);
  let showInvite = $state(false);
  let showCreateUser = $state(false);
  let inviteEmail = $state("");
  let newUserEmail = $state("");
  let newUserPassword = $state("");
  let confirmEmail = $state(true);
  let busyUserId = $state<string | null>(null);
  let detailOpen = $state(false);
  let selectedUser = $state<Record<string, unknown> | null>(null);

  function refreshUsers() {
    tableVersion += 1;
  }

  function closeInvite() {
    showInvite = false;
    inviteEmail = "";
  }

  function closeCreateUser() {
    showCreateUser = false;
    newUserEmail = "";
    newUserPassword = "";
    confirmEmail = true;
  }

  const inviteMutation = createMutation(() => ({
    retry: false,
    mutationFn: ({ scope, input }: MutationTarget<InviteAuthUserInput>) =>
      createAuthUserClient(scope.projectRef).invite(input, scope.controller.signal),
    onSuccess: (_result, { scope }) => {
      if (!ownsMutation(scope)) return;
      closeInvite();
      refreshUsers();
      toast.success($t("AuthUsers.invite_sent"));
    },
    onError: (error: unknown, { scope }) => {
      if (!ownsMutation(scope)) return;
      toast.error(error instanceof Error ? error.message : $t("AuthUsers.invite_failed"));
    },
  }));

  const createUserMutation = createMutation(() => ({
    retry: false,
    mutationFn: ({ scope, input }: MutationTarget<CreateAuthUserInput>) =>
      createAuthUserClient(scope.projectRef).create(input, scope.controller.signal),
    onSuccess: (_result, { scope }) => {
      if (!ownsMutation(scope)) return;
      closeCreateUser();
      refreshUsers();
      toast.success($t("AuthUsers.create_success"));
    },
    onError: (error: unknown, { scope }) => {
      if (!ownsMutation(scope)) return;
      toast.error(error instanceof Error ? error.message : $t("AuthUsers.create_failed"));
    },
  }));

  function inviteUser() {
    if (inviteMutation.isPending || mutationScope.controller.signal.aborted) return;
    if (!inviteEmail.trim()) {
      toast.error($t("AuthUsers.email_required"));
      return;
    }
    inviteMutation.mutate({ scope: mutationScope, input: { email: inviteEmail.trim() } });
  }

  function createUser() {
    if (createUserMutation.isPending || mutationScope.controller.signal.aborted) return;
    if (!newUserEmail.trim() || !newUserPassword) {
      toast.error($t("AuthUsers.email_and_password_required"));
      return;
    }
    createUserMutation.mutate({
      scope: mutationScope,
      input: { email: newUserEmail.trim(), password: newUserPassword, email_confirm: confirmEmail },
    });
  }

  function getProviders(record: Record<string, unknown>): string[] {
    const rawApp = record.raw_app_meta_data as Record<string, unknown> | undefined;
    if (rawApp?.providers && Array.isArray(rawApp.providers)) {
      return rawApp.providers.map((item) => String(item));
    }
    if (typeof rawApp?.provider === "string" && rawApp.provider.trim()) {
      return [rawApp.provider.trim()];
    }
    const rawUser = record.raw_user_meta_data as Record<string, unknown> | undefined;
    if (typeof rawUser?.provider === "string" && rawUser.provider.trim()) {
      return [rawUser.provider.trim()];
    }
    if (typeof rawUser?.iss === "string" && rawUser.iss.includes("/realms/")) {
      return ["ferriskey-oidc"];
    }
    if (record.phone && !record.email) {
      return ["phone"];
    }
    return ["email"];
  }

  function isUserBanned(record: Record<string, unknown>): boolean {
    const raw = record.banned_until;
    if (typeof raw !== "string" || !raw.trim()) return false;
    const ts = Date.parse(raw);
    return Number.isFinite(ts) && ts > Date.now();
  }

  async function copyUserActionLink(record: Record<string, unknown>, kind: "magiclink" | "recovery") {
    const uid = String(record.id ?? "").trim();
    if (!uid || busyUserId) return;
    const scope = mutationScope;
    busyUserId = uid;
    try {
      const result = await generateAuthUserActionLink(scope.projectRef, uid, kind, undefined, scope.controller.signal);
      if (!ownsMutation(scope)) return;
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(result.action_link).catch(() => undefined);
      }
      toast.success($t("FerrisKey.users_link_copied", { values: { link: result.action_link } }));
    } catch (error: unknown) {
      if (ownsMutation(scope)) {
        toast.error(error instanceof Error ? error.message : $t("FerrisKey.users_action_failed"));
      }
    } finally {
      if (busyUserId === uid) busyUserId = null;
    }
  }

  async function toggleUserSuspension(record: Record<string, unknown>) {
    const uid = String(record.id ?? "").trim();
    if (!uid || busyUserId) return;
    const suspend = !isUserBanned(record);
    const scope = mutationScope;
    busyUserId = uid;
    try {
      await setAuthUserSuspended(scope.projectRef, uid, suspend, undefined, scope.controller.signal);
      if (!ownsMutation(scope)) return;
      toast.success($t(suspend ? "FerrisKey.users_suspended_ok" : "FerrisKey.users_unsuspended_ok"));
      refreshUsers();
    } catch (error: unknown) {
      if (ownsMutation(scope)) {
        toast.error(error instanceof Error ? error.message : $t("FerrisKey.users_action_failed"));
      }
    } finally {
      if (busyUserId === uid) busyUserId = null;
    }
  }
</script>

<div class="flex flex-col space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <h1 class="text-2xl font-bold">{$t("Navigation.auth") || "Authentication Users"}</h1>
    <div class="flex flex-wrap items-center gap-2">
      <a
        href={resolve("/project/[ref]/auth/ferriskey", { ref: projectRef })}
        class="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
      >
        <Shield class="h-3.5 w-3.5 text-primary" />
        {$t("FerrisKey.open_workbench")}
      </a>
      <a
        href={`${resolve("/project/[ref]/auth/ferriskey", { ref: projectRef })}#migration`}
        class="inline-flex items-center gap-1.5 rounded-lg border border-primary/25 bg-primary/5 px-3 py-1.5 text-xs font-medium text-primary hover:bg-primary/10"
      >
        <ArrowRightLeft class="h-3.5 w-3.5" />
        {$t("FerrisKey.open_migration")}
      </a>
    </div>
  </div>

  <div class="rounded-lg border border-border/60 bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground">
    <span class="font-semibold text-foreground">
      {$t("FerrisKey.users_banner_title", { values: { realm: projectRef } })}
    </span>
    <span class="ml-1.5">{$t("FerrisKey.users_banner_desc")}</span>
  </div>

  <div class="flex-1 rounded-xl bg-background overflow-hidden relative min-h-[500px]">
    {#key `${projectRef}:${tableVersion}`}
      {#snippet emailRenderer({ value, record }: { value: unknown, record: Record<string, unknown> })}
        <div class="flex items-center gap-3">
          <div class="w-8 h-8 rounded-full bg-primary/10 text-primary flex items-center justify-center font-bold text-xs ring-1 ring-ring/20">
            {String(value || '?').charAt(0).toUpperCase()}
          </div>
          <div class="flex flex-col">
            <span class="font-medium text-sm">{String(value || "-")}</span>
            <span class="text-[10px] text-muted-foreground font-mono">{String(record.id ?? "")}</span>
          </div>
        </div>
      {/snippet}

      {#snippet roleRenderer({ value, record }: { value: unknown, record: Record<string, unknown> })}
        <span class="px-2 py-0.5 bg-primary/10 text-primary text-[10px] rounded-full uppercase font-medium tracking-wider">
          {String(value || "user")}
        </span>
        <div class="mt-1 flex gap-1 flex-wrap">
          {#each getProviders(record) as provider (provider)}
            <span class="px-1.5 py-0.5 bg-muted rounded text-[9px] uppercase font-medium tracking-wider text-muted-foreground border border-border/50">
              {provider}
            </span>
          {/each}
        </div>
      {/snippet}

      {#snippet dateRenderer({ value }: { value: unknown })}
        <span class="text-xs text-muted-foreground tabular-nums">
          {value ? new Date(String(value)).toLocaleString() : '-'}
        </span>
      {/snippet}

      {#snippet userRowActions({ record }: { record: Record<string, unknown>; id: string | number })}
        {@const uid = String(record.id ?? "")}
        {@const banned = isUserBanned(record)}
        <div class="flex items-center justify-end gap-1">
          {#if typeof record.email === "string" && record.email.trim()}
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              disabled={busyUserId === uid}
              onclick={() => void copyUserActionLink(record, "magiclink")}
              title={$t("FerrisKey.users_action_magiclink")}
              aria-label={$t("FerrisKey.users_action_magiclink")}
            >
              <Link2 class="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              disabled={busyUserId === uid}
              onclick={() => void copyUserActionLink(record, "recovery")}
              title={$t("FerrisKey.users_action_recovery")}
              aria-label={$t("FerrisKey.users_action_recovery")}
            >
              <KeyRound class="h-3.5 w-3.5" />
            </Button>
          {/if}
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            onclick={() => { selectedUser = record; detailOpen = true; }}
            title={$t("AuthUsers.inspect_user")}
            aria-label={$t("AuthUsers.inspect_user")}
          >
            <Eye class="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            disabled={busyUserId === uid}
            onclick={() => void toggleUserSuspension(record)}
            title={$t(banned ? "FerrisKey.users_action_unsuspend" : "FerrisKey.users_action_suspend")}
            aria-label={$t(banned ? "FerrisKey.users_action_unsuspend" : "FerrisKey.users_action_suspend")}
          >
            {#if banned}
              <CheckCircle2 class="h-3.5 w-3.5 text-emerald-600" />
            {:else}
              <Ban class="h-3.5 w-3.5 text-destructive" />
            {/if}
          </Button>
        </div>
      {/snippet}

      <AutoTable
        resourceName={`v1/projects/${projectRef}/auth/users`}
        columns={{ email: emailRenderer, role: roleRenderer, created_at: dateRenderer, last_sign_in_at: dateRenderer }}
        rowActions={userRowActions}
      >
        {#snippet headerActions()}
          <Button onclick={() => { showCreateUser = true; }} size="sm" class="gap-2">
            <UserPlus class="h-4 w-4" />
            {$t("AuthUsers.create_user")}
          </Button>
          <Button onclick={() => { showInvite = true; }} variant="outline" size="sm" class="gap-2 border-primary/20 text-primary hover:bg-primary/10">
            <Mail class="h-4 w-4" />
            {$t("Auth.invite_user") || "Invite"}
          </Button>
        {/snippet}
      </AutoTable>
    {/key}

    {#if showInvite}
      <div class="absolute inset-0 z-10 flex items-center justify-center bg-background/70 p-4 backdrop-blur-sm">
        <form
          class="w-full max-w-md rounded-xl border bg-card p-5 shadow-xl space-y-4"
          onsubmit={(event) => { event.preventDefault(); inviteUser(); }}
        >
          <div>
            <h2 class="text-base font-semibold">{$t("AuthUsers.invite_title")}</h2>
            <p class="mt-1 text-xs text-muted-foreground">{$t("AuthUsers.invite_desc")}</p>
          </div>
          <label class="block space-y-1.5">
            <span class="text-xs font-medium">{$t("AuthUsers.email_label")}</span>
            <Input
              bind:value={inviteEmail}
              type="email"
              autocomplete="email"
              required
              placeholder="user@example.com"
              class="w-full text-sm focus:ring-ring/40" />
          </label>
          <div class="flex justify-end gap-2">
            <Button type="button" variant="outline" onclick={closeInvite}>{$t("Common.cancel")}</Button>
            <Button type="submit" disabled={inviteMutation.isPending}>
              {inviteMutation.isPending ? $t("AuthUsers.sending") : $t("AuthUsers.send_invite")}
            </Button>
          </div>
        </form>
      </div>
    {/if}

    {#if showCreateUser}
      <div class="absolute inset-0 z-10 flex items-center justify-center bg-background/70 p-4 backdrop-blur-sm">
        <form
          class="w-full max-w-md rounded-xl border bg-card p-5 shadow-xl space-y-4"
          onsubmit={(event) => { event.preventDefault(); createUser(); }}
        >
          <div>
            <h2 class="text-base font-semibold">{$t("AuthUsers.create_user")}</h2>
            <p class="mt-1 text-xs text-muted-foreground">{$t("AuthUsers.create_desc")}</p>
          </div>
          <label class="block space-y-1.5">
            <span class="text-xs font-medium">{$t("AuthUsers.email_label")}</span>
            <Input
              bind:value={newUserEmail}
              type="email"
              autocomplete="email"
              required
              placeholder="user@example.com"
              class="w-full text-sm focus:ring-ring/40" />
          </label>
          <label class="block space-y-1.5">
            <span class="text-xs font-medium">{$t("AuthUsers.password_label")}</span>
            <Input
              bind:value={newUserPassword}
              type="password"
              autocomplete="new-password"
              required
              class="w-full text-sm focus:ring-ring/40" />
          </label>
          <label class="flex items-center gap-2 text-xs text-muted-foreground">
            <input bind:checked={confirmEmail} type="checkbox" />
            {$t("AuthUsers.confirm_email")}
          </label>
          <div class="flex justify-end gap-2">
            <Button type="button" variant="outline" onclick={closeCreateUser}>{$t("Common.cancel")}</Button>
            <Button type="submit" disabled={createUserMutation.isPending}>
              {createUserMutation.isPending ? $t("AuthUsers.creating") : $t("AuthUsers.create_user")}
            </Button>
          </div>
        </form>
      </div>
    {/if}
  </div>

  <AuthUserDetailDrawer
    bind:open={detailOpen}
    {projectRef}
    user={selectedUser}
    onDeleted={refreshUsers}
  />
</div>
