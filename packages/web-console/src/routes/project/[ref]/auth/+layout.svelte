<script lang="ts">
  import type { Snippet } from "svelte";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { loadAuthRuntime, type AuthRuntimeDescriptor } from "$lib/auth-runtime";
  import { t } from "svelte-i18n";
  import { Users, Shield, KeyRound, Link2, Mail, Clock, Webhook, BadgeCheck, ChevronDown, Fingerprint, Smartphone } from "lucide-svelte";

  const projectRef = $derived(page.params.ref ?? "");
  const currentPath = $derived(page.url.pathname);
  type RuntimeState = { projectRef: string } & (
    | { status: "loading" | "error" }
    | { status: "ready"; runtime: AuthRuntimeDescriptor }
  );
  let runtimeState = $state.raw<RuntimeState>({ projectRef: "", status: "loading" });
  let retryRevision = $state(0);
  const authRuntime = $derived(runtimeState.projectRef === projectRef && runtimeState.status === "ready"
    ? runtimeState.runtime : null);
  const authRuntimeLoading = $derived(runtimeState.projectRef !== projectRef || runtimeState.status === "loading");

  const AUTH_GROUPS = [
    {
      labelKey: "AuthNav.users",
      tabs: [
        { labelKey: "AuthNav.tabs.users", path: "", route: "/project/[ref]/auth", icon: Users },
      ],
    },
    {
      labelKey: "AuthNav.sign_in",
      tabs: [
        { labelKey: "AuthNav.tabs.providers", path: "providers", route: "/project/[ref]/auth/providers", icon: KeyRound },
        { labelKey: "AuthNav.tabs.custom_oauth", path: "custom-providers", route: "/project/[ref]/auth/custom-providers", icon: KeyRound },
        { labelKey: "AuthNav.tabs.passkeys", path: "passkeys", route: "/project/[ref]/auth/passkeys", icon: Fingerprint },
        { labelKey: "AuthNav.tabs.oauth_server", path: "oauth-server", route: "/project/[ref]/auth/oauth-server", icon: BadgeCheck },
      ],
    },
    {
      labelKey: "AuthNav.security",
      tabs: [
        { labelKey: "AuthNav.tabs.rls_policies", path: "policies", route: "/project/[ref]/auth/policies", icon: Shield },
        { labelKey: "AuthNav.tabs.sessions", path: "sessions", route: "/project/[ref]/auth/sessions", icon: Clock },
        { labelKey: "AuthNav.tabs.mfa", path: "mfa", route: "/project/[ref]/auth/mfa", icon: Shield },
        { labelKey: "AuthNav.tabs.rate_limits", path: "rate-limits", route: "/project/[ref]/auth/rate-limits", icon: Shield },
        { labelKey: "AuthNav.tabs.protection", path: "protection", route: "/project/[ref]/auth/protection", icon: Shield },
      ],
    },
    {
      labelKey: "AuthNav.messaging",
      tabs: [
        { labelKey: "AuthNav.tabs.url_configuration", path: "url-configuration", route: "/project/[ref]/auth/url-configuration", icon: Link2 },
        { labelKey: "AuthNav.tabs.email_templates", path: "templates", route: "/project/[ref]/auth/templates", icon: Mail },
        { labelKey: "AuthNav.tabs.smtp", path: "smtp", route: "/project/[ref]/auth/smtp", icon: Mail },
        { labelKey: "AuthNav.tabs.sms", path: "sms", route: "/project/[ref]/auth/sms", icon: Smartphone },
      ],
    },
    {
      labelKey: "AuthNav.advanced",
      tabs: [
        { labelKey: "AuthNav.tabs.ferriskey", path: "ferriskey", route: "/project/[ref]/auth/ferriskey", icon: Shield },
        { labelKey: "AuthNav.tabs.hooks", path: "hooks", route: "/project/[ref]/auth/hooks", icon: Webhook },
      ],
    },
  ] as const;

  const visibleGroups = $derived(
    AUTH_GROUPS
      .map((group) => ({
        ...group,
        tabs: group.tabs.filter((tab) => authRuntime && (
          authRuntime.mode === "local" || authRuntime.mode === "owner" || tab.path === "policies")
        ),
      }))
      .filter((group) => group.tabs.length > 0),
  );
  const ownerManagedPage = $derived(
    authRuntime?.mode === "shared" && currentPath !== resolve("/project/[ref]/auth/policies", { ref: projectRef }),
  );
  let menuBar = $state<HTMLDivElement>();
  let openMenu = $state<string | null>(null);

  $effect(() => {
    const ref = projectRef;
    retryRevision;
    const controller = new AbortController();
    runtimeState = { projectRef: ref, status: "loading" };
    openMenu = null;
    void (async () => {
      try {
        const runtime = await loadAuthRuntime(ref, apiClient, controller.signal);
        if (!controller.signal.aborted && projectRef === ref) {
          runtimeState = { projectRef: ref, status: "ready", runtime };
        }
      } catch {
        if (!controller.signal.aborted && projectRef === ref) {
          runtimeState = { projectRef: ref, status: "error" };
        }
      }
    })();

    return () => controller.abort();
  });

  function isActive(tabPath: string): boolean {
    const base = resolve("/project/[ref]/auth", { ref: projectRef });
    if (tabPath === "") return currentPath === base;
    return currentPath === `${base}/${tabPath}`;
  }

  function groupIsActive(tabs: readonly { path: string }[]) {
    return tabs.some((tab) => isActive(tab.path));
  }

  function closeMenusOnOutsideClick(event: MouseEvent) {
    if (!(event.target instanceof Node) || !menuBar?.contains(event.target)) openMenu = null;
  }

  function toggleMenu(menuKey: string): void {
    openMenu = openMenu === menuKey ? null : menuKey;
  }

  function menuTriggerId(menuKey: string): string {
    return `auth-menu-trigger-${menuKey}`;
  }

  function closeMenuOnEscape(event: KeyboardEvent, menuKey: string): void {
    if (event.key !== "Escape") return;
    event.preventDefault();
    openMenu = null;
    document.getElementById(menuTriggerId(menuKey))?.focus();
  }

  function closeMenuFromLink(): void {
    openMenu = null;
  }

  let { children }: { children: Snippet } = $props();
</script>

<svelte:window onclick={closeMenusOnOutsideClick} />

<div class="h-full flex flex-col space-y-4">
  <!-- Group by user tasks to prevent more than a dozen auth entries from overflowing horizontally on narrow screens. -->
  <div bind:this={menuBar} class="flex flex-wrap items-center gap-2 border-b border-border/30 px-1 pb-3">
    {#each visibleGroups as group (group.labelKey)}
      <div class="relative">
        <button
          type="button"
          id={menuTriggerId(group.labelKey)}
          aria-haspopup="menu"
          aria-controls={`auth-menu-${group.labelKey}`}
          aria-expanded={openMenu === group.labelKey}
          onclick={() => toggleMenu(group.labelKey)}
          onkeydown={(event) => closeMenuOnEscape(event, group.labelKey)}
          class="flex cursor-pointer list-none items-center gap-2 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors {groupIsActive(group.tabs) ? 'border-primary/30 bg-primary/10 text-primary' : 'bg-background text-muted-foreground hover:bg-muted hover:text-foreground'}"
        >
          {$t(group.labelKey)}
          <ChevronDown class="h-3.5 w-3.5 transition-transform {openMenu === group.labelKey ? 'rotate-180' : ''}" />
        </button>
        {#if openMenu === group.labelKey}
          <div id={`auth-menu-${group.labelKey}`} role="menu" tabindex="-1" onkeydown={(event) => closeMenuOnEscape(event, group.labelKey)} class="absolute left-0 z-30 mt-2 w-56 overflow-hidden rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl">
            {#each group.tabs as tab (tab.path)}
              {let Icon = $derived(tab.icon)}
              <a role="menuitem" href={resolve(tab.route, { ref: projectRef })} onclick={closeMenuFromLink} class="flex items-center gap-2.5 rounded-lg px-3 py-2 text-xs font-medium transition-colors {isActive(tab.path) ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}">
                <Icon class="h-4 w-4" />
                {$t(tab.labelKey)}
              </a>
            {/each}
          </div>
        {/if}
      </div>
    {/each}
  </div>

  {#if authRuntimeLoading}
    <div class="rounded-lg border border-border/50 bg-muted/20 px-4 py-3 text-xs text-muted-foreground">
      正在确认项目认证运行模式…
    </div>
  {:else if !authRuntime}
    <div role="alert" class="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-destructive">
      无法读取或验证认证运行模式，认证管理面暂不可用。
      <button type="button" onclick={() => retryRevision += 1} class="ml-2 underline underline-offset-2">{$t("Common.retry")}</button>
    </div>
  {:else if authRuntime?.mode === "local" && authRuntime.engine === "ferriskey"}
    <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-4 py-3 text-xs text-emerald-950 dark:text-emerald-200">
      <div class="space-y-0.5">
        <p class="font-semibold">{$t("FerrisKey.banner_local_title")}</p>
        <p class="text-muted-foreground">
          {$t("FerrisKey.banner_local_desc", { values: { realm: authRuntime.realm ?? authRuntime.project_ref } })}
        </p>
      </div>
      <a
        class="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-background px-3 py-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/10"
        href={resolve("/project/[ref]/auth/ferriskey", { ref: projectRef })}
      >
        <Shield class="h-3.5 w-3.5" />
        {$t("FerrisKey.open_workbench")}
      </a>
    </div>
  {:else if authRuntime?.mode === "owner"}
    <div class="rounded-lg border border-blue-500/30 bg-blue-500/5 px-4 py-4 text-sm text-blue-950 dark:text-blue-200 space-y-2">
      {#if authRuntime.engine === "ferriskey"}
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="space-y-1">
            <p class="font-semibold">{$t("FerrisKey.banner_owner_title", { values: { realm: authRuntime.realm ?? authRuntime.project_ref } })}</p>
            <p class="text-xs leading-5">{$t("FerrisKey.banner_owner_desc")}</p>
          </div>
          <a
            class="inline-flex items-center gap-1.5 rounded-lg border border-blue-500/30 bg-background px-3 py-1.5 text-xs font-semibold text-blue-700 dark:text-blue-300 hover:bg-blue-500/10"
            href={resolve("/project/[ref]/auth/ferriskey", { ref: projectRef })}
          >
            <Shield class="h-3.5 w-3.5" />
            {$t("FerrisKey.open_workbench")}
          </a>
        </div>
      {:else}
        <p class="font-semibold">此项目是 SupAuth 认证权威</p>
        <p class="text-xs leading-5">
          此处的用户、OAuth、MFA、邮件和安全配置会影响所有使用 SupAuth 的从属项目。GoTrue 在本项目运行，并作为共享身份目录的唯一管理入口。
        </p>
      {/if}
    </div>
  {:else if authRuntime?.mode === "shared"}
    <div class="rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-4 text-sm text-amber-950 dark:text-amber-200 space-y-2">
      {#if authRuntime.engine === "ferriskey"}
        <p class="font-semibold">{$t("FerrisKey.banner_shared_title", { values: { realm: authRuntime.realm ?? authRuntime.authority_project_ref } })}</p>
        <p class="text-xs leading-5">
          {$t("FerrisKey.banner_shared_desc", { values: { realm: authRuntime.realm ?? authRuntime.authority_project_ref } })}
        </p>
      {:else}
        <p class="font-semibold">此项目使用 SupAuth 共享认证</p>
        <p class="text-xs leading-5">
          本项目的公开认证请求会转发到 SupAuth，但本地 GoTrue 已停用。用户、OAuth、MFA、邮件和认证安全配置由权威项目
          <code class="font-mono">{authRuntime.authority_project_ref}</code> 统一管理；当前项目的本地数据库只负责业务数据、成员关系和 RLS。
        </p>
        <p class="text-xs leading-5 font-medium">
          shared 模式只接受权威项目签发的用户令牌；本项目的第三方 JWT 配置不会参与认证验证，请在权威项目统一规划认证来源。
        </p>
      {/if}
      {#if !authRuntime.realtime_auth_supported}
        <p class="text-xs leading-5 font-medium">
          当前官方 Realtime 租户仅支持单个 HS256 密钥，尚不能验证 SupAuth 的非对称用户令牌；共享模式下请暂不启用 Realtime 用户订阅。
        </p>
      {/if}
      {#if authRuntime.owner_management_path}
        <a
          class="inline-flex text-xs font-semibold text-amber-800 dark:text-amber-300 underline underline-offset-2"
          href={resolve("/project/[ref]/auth", { ref: authRuntime.authority_project_ref })}
        >
          前往权威项目管理认证
        </a>
      {/if}
    </div>
  {/if}

  <!-- Sub-page content -->
  <div class="flex-1 min-h-0 overflow-auto">
    {#if authRuntimeLoading}
      <div class="h-full flex items-center justify-center text-xs text-muted-foreground">正在加载…</div>
    {:else if !authRuntime}
      <div class="h-full flex items-center justify-center text-xs text-muted-foreground">认证管理面已安全锁定。</div>
    {:else if ownerManagedPage}
      <div class="h-full flex items-center justify-center p-8">
        <div class="max-w-lg rounded-xl border border-amber-500/30 bg-amber-500/5 p-6 text-center space-y-3">
          <h1 class="text-lg font-semibold">认证设置由 SupAuth 权威项目管理</h1>
          <p class="text-xs leading-5 text-muted-foreground">
            为避免把共享用户误显示为本地用户，当前项目不提供本地 GoTrue 用户管理或认证配置写入。
            请在上方链接的权威项目中完成操作。
          </p>
        </div>
      </div>
    {:else}
      {#key authRuntime.project_ref}
        {@render children()}
      {/key}
    {/if}
  </div>
</div>
