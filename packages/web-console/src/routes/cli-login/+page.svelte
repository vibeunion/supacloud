<script lang="ts">
  import { onMount } from "svelte";
  import { apiClient, getStudioSession } from "$lib/api";
  import {
    buildCliDenyRedirect,
    normalizeCliUserCode,
    parseCliDeviceParams,
    parseCliLoginParams,
    type CliLoginRequest,
  } from "$lib/cli-login";
  import { t, locale } from "svelte-i18n";
  import { mode, toggleMode } from "mode-watcher";
  import { Check, Globe, Laptop, Loader2, Moon, ShieldCheck, Sun, Terminal, X } from "lucide-svelte";

  interface ProjectOption {
    ref: string;
    name?: string;
  }

  function isProjectOption(value: unknown): value is ProjectOption {
    return Boolean(
      value
      && typeof value === "object"
      && typeof (value as Record<string, unknown>).ref === "string"
      && (value as Record<string, unknown>).ref,
    );
  }

  let requestParams = $state<CliLoginRequest | null>(null);
  let deviceMode = $state(false);
  let deviceCodeInput = $state("");
  let deviceOutcome = $state<"approved" | "denied" | null>(null);
  let parseError = $state<string | null>(null);
  let sessionChecked = $state(false);
  let sessionUsername = $state<string | null>(null);
  let projects = $state<ProjectOption[]>([]);
  let scope = $state<"project" | "admin">("project");
  let preferredScope = $state<"admin" | "project" | "">("");
  let selectedProjectRef = $state("");
  let submitting = $state(false);
  let submitError = $state<string | null>(null);

  onMount(() => {
    let mounted = true;
    const deviceParsed = parseCliDeviceParams(window.location.search);
    let projectHint = "";

    if (deviceParsed !== null) {
      deviceMode = true;
      deviceCodeInput = deviceParsed.userCode;
      projectHint = deviceParsed.projectRef;
      preferredScope = deviceParsed.preferredScope;
    } else {
      const parsed = parseCliLoginParams(window.location.search);
      if (!parsed.ok) {
        parseError = parsed.error;
        sessionChecked = true;
        return () => {
          mounted = false;
        };
      }
      requestParams = parsed.value;
      projectHint = parsed.value.projectRef;
      preferredScope = parsed.value.preferredScope;
    }

    if (preferredScope === "admin") {
      scope = "admin";
    }

    void (async () => {
      try {
        const session = await getStudioSession();
        if (!mounted) return;
        if (!session.authenticated) return;
        sessionUsername = session.username;

        const response = await apiClient("/v1/projects");
        if (mounted && response.ok) {
          const payload: unknown = await response.json();
          const list = Array.isArray(payload) ? payload.filter(isProjectOption) : [];
          projects = list;
          if (list.length > 0) {
            selectedProjectRef = projectHint && list.some((p) => p.ref === projectHint) ? projectHint : list[0].ref;
          }
          if (preferredScope === "admin" || list.length === 0) {
            scope = "admin";
          } else {
            scope = "project";
          }
        }
      } catch {
        // +layout.svelte redirects unauthenticated sessions to /login?next=...
      } finally {
        if (mounted) sessionChecked = true;
      }
    })();

    return () => {
      mounted = false;
    };
  });

  async function handleAuthorize() {
    if (submitting) return;
    if (scope === "project" && !selectedProjectRef) {
      submitError = $t("CliLogin.select_project") || "请选择要授权的项目";
      return;
    }

    if (deviceMode) {
      const normalized = normalizeCliUserCode(deviceCodeInput);
      if (!normalized) {
        submitError = $t("CliLogin.device_code_invalid") || "请输入有效的 8 位授权码（如 WXYZ-2345）";
        return;
      }
      deviceCodeInput = normalized;
      submitting = true;
      submitError = null;
      try {
        const response = await fetch("/auth/cli/device/approve", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "Accept": "application/json",
          },
          body: JSON.stringify({
            user_code: normalized,
            decision: "approve",
            scope,
            ...(scope === "project" ? { project_ref: selectedProjectRef } : {}),
          }),
        });
        const data = await response.json().catch(() => null) as { ok?: boolean; message?: string } | null;
        if (!response.ok || !data?.ok) {
          submitError = data?.message || $t("CliLogin.auth_failed") || "授权失败，请重试";
          return;
        }
        deviceOutcome = "approved";
      } catch (error: unknown) {
        submitError = error instanceof Error ? error.message : String(error);
      } finally {
        submitting = false;
      }
      return;
    }

    if (!requestParams) return;
    submitting = true;
    submitError = null;
    try {
      const response = await fetch("/auth/cli/authorize", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
        },
        body: JSON.stringify({
          state: requestParams.state,
          code_challenge: requestParams.codeChallenge,
          redirect_uri: requestParams.redirectUri,
          scope,
          ...(scope === "project" ? { project_ref: selectedProjectRef } : {}),
          ...(requestParams.label ? { label: requestParams.label } : {}),
        }),
      });
      const data = await response.json().catch(() => null) as {
        ok?: boolean;
        redirect_url?: string;
        message?: string;
      } | null;

      if (
        !response.ok
        || !data?.ok
        || typeof data.redirect_url !== "string"
        || !data.redirect_url.startsWith(`${requestParams.redirectUri}?`)
      ) {
        submitError = data?.message || $t("CliLogin.auth_failed") || "授权失败，请重试";
        return;
      }

      window.location.href = data.redirect_url;
    } catch (error: unknown) {
      submitError = error instanceof Error ? error.message : String(error);
    } finally {
      submitting = false;
    }
  }

  async function handleCancel() {
    if (deviceMode) {
      const normalized = normalizeCliUserCode(deviceCodeInput);
      if (!normalized) {
        deviceOutcome = "denied";
        return;
      }
      submitting = true;
      submitError = null;
      try {
        const response = await fetch("/auth/cli/device/approve", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "Accept": "application/json",
          },
          body: JSON.stringify({
            user_code: normalized,
            decision: "deny",
          }),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => null) as { message?: string } | null;
          submitError = data?.message || $t("CliLogin.auth_failed") || "操作失败，请重试";
          return;
        }
        deviceOutcome = "denied";
      } catch (error: unknown) {
        submitError = error instanceof Error ? error.message : String(error);
      } finally {
        submitting = false;
      }
      return;
    }

    if (!requestParams) return;
    window.location.href = buildCliDenyRedirect(requestParams.redirectUri, requestParams.state);
  }

  function toggleLanguage() {
    locale.set(($locale ?? "zh-CN").toLowerCase().startsWith("zh") ? "en" : "zh-CN");
  }
</script>

<div class="relative min-h-screen flex flex-col items-center justify-center bg-zinc-50 dark:bg-[#09090b] overflow-hidden transition-colors duration-500 px-6 py-12">
  <div class="absolute top-6 right-6 flex items-center gap-2">
    <button
      onclick={toggleLanguage}
      class="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-zinc-100/80 dark:bg-zinc-900/60 hover:bg-zinc-200 dark:hover:bg-zinc-800/80 text-zinc-500 dark:text-zinc-400 border border-zinc-200 dark:border-zinc-800/80 backdrop-blur-md transition-all cursor-pointer"
    >
      <Globe size={13} />
      <span>{($locale ?? "zh-CN").toLowerCase().startsWith("zh") ? "EN" : "中文"}</span>
    </button>
    <button
      onclick={toggleMode}
      class="p-2 text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-800/80 rounded-lg bg-zinc-100/80 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 backdrop-blur-md transition-all cursor-pointer"
    >
      {#if mode.current === "dark"}
        <Sun size={14} />
      {:else}
        <Moon size={14} />
      {/if}
    </button>
  </div>

  <div class="relative w-full max-w-[440px] flex flex-col items-center">
    <div class="mb-6 flex flex-col items-center text-center">
      <div class="w-14 h-14 rounded-2xl bg-gradient-to-br from-brand/20 via-brand/10 to-emerald-500/5 flex items-center justify-center mb-4 border border-brand/30 shadow-[0_8px_30px_rgba(16,185,129,0.15)]">
        <Terminal class="w-7 h-7 text-brand" />
      </div>
      <h1 class="text-2xl font-bold tracking-tight text-zinc-900 dark:text-zinc-100">
        {$t("CliLogin.title") || "授权 SupaCloud CLI"}
      </h1>
      <p class="text-[13px] text-zinc-500 dark:text-zinc-400 mt-1">
        {$t("CliLogin.subtitle") || "确认是否允许命令行工具访问您的 SupaCloud 控制台"}
      </p>
    </div>

    <div class="w-full rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#161616] p-7 space-y-5 shadow-xl">
      {#if !sessionChecked}
        <div class="flex items-center justify-center py-8 text-zinc-500 gap-2 text-sm">
          <Loader2 size={16} class="animate-spin" />
          <span>{$t("Login.redirecting") || "正在验证登录状态..."}</span>
        </div>
      {:else if parseError || (!requestParams && !deviceMode)}
        <div class="rounded-xl bg-red-500/5 border border-red-500/20 px-4 py-3 text-xs text-red-600 dark:text-red-400 font-medium">
          {parseError || ($t("CliLogin.invalid_request") || "CLI 授权请求参数无效")}
        </div>
      {:else if deviceOutcome === "approved"}
        <div class="rounded-xl bg-emerald-500/10 border border-emerald-500/25 px-4 py-5 text-center space-y-2">
          <div class="w-10 h-10 rounded-full bg-emerald-500/20 text-emerald-500 mx-auto flex items-center justify-center">
            <Check size={20} />
          </div>
          <p class="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            {$t("CliLogin.device_approved_title") || "CLI 设备已授权"}
          </p>
          <p class="text-xs text-zinc-500 dark:text-zinc-400">
            {$t("CliLogin.device_approved_desc") || "您可以关闭此页面并返回终端继续操作。"}
          </p>
        </div>
      {:else if deviceOutcome === "denied"}
        <div class="rounded-xl bg-zinc-500/10 border border-zinc-500/20 px-4 py-5 text-center space-y-2">
          <p class="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            {$t("CliLogin.device_denied_title") || "已拒绝此次 CLI 授权"}
          </p>
          <p class="text-xs text-zinc-500 dark:text-zinc-400">
            {$t("CliLogin.device_denied_desc") || "终端不会获得任何访问凭证，您可以安全关闭此页面。"}
          </p>
        </div>
      {:else}
        {#if submitError}
          <div class="rounded-xl bg-red-500/5 border border-red-500/20 px-4 py-3 text-xs text-red-600 dark:text-red-400 font-medium">
            {submitError}
          </div>
        {/if}

        <div class="rounded-xl bg-zinc-50 dark:bg-[#1e1e1e] border border-zinc-200 dark:border-zinc-800 p-4 space-y-2.5 text-xs">
          {#if sessionUsername}
            <div class="flex items-center justify-between gap-3">
              <span class="text-zinc-500">{$t("Login.username") || "当前账号"}</span>
              <span class="font-semibold text-zinc-900 dark:text-zinc-100">{sessionUsername}</span>
            </div>
          {/if}
          {#if requestParams?.label}
            <div class="flex items-center justify-between gap-3">
              <span class="text-zinc-500 flex items-center gap-1.5">
                <Laptop size={13} />
                {$t("CliLogin.device_label") || "请求设备"}
              </span>
              <span class="font-mono text-zinc-900 dark:text-zinc-100">{requestParams.label}</span>
            </div>
          {/if}
          {#if requestParams}
            <div class="flex items-center justify-between gap-3">
              <span class="text-zinc-500">{$t("CliLogin.callback_label") || "本地回调"}</span>
              <span class="font-mono text-zinc-700 dark:text-zinc-300">{requestParams.callbackOrigin}</span>
            </div>
          {:else if deviceMode}
            <div class="space-y-1.5 pt-1">
              <label for="cli-device-code" class="block text-zinc-500 font-medium">
                {$t("CliLogin.device_code_label") || "终端验证码"}
              </label>
              <input
                id="cli-device-code"
                type="text"
                bind:value={deviceCodeInput}
                placeholder="ABCD-EFGH"
                class="w-full px-3 py-2 text-center text-base font-mono font-bold tracking-[0.2em] uppercase rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#161616] text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-brand/50"
              />
            </div>
          {/if}
        </div>

        <div class="space-y-2.5">
          <p class="text-[11px] font-bold text-zinc-400 dark:text-zinc-500 uppercase tracking-wider">
            {$t("CliLogin.scope_label") || "授权范围"}
          </p>

          {#if preferredScope === "admin"}
            <div class="rounded-xl bg-brand/10 border border-brand/25 px-3.5 py-2.5 text-xs text-zinc-800 dark:text-zinc-200">
              {$t("CliLogin.admin_scope_notice") || "管理员 CLI 请求全平台管理权限，已默认选中管理员范围。"}
            </div>
          {/if}

          {#if projects.length > 0}
            <label class="flex items-start gap-3 p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 cursor-pointer hover:border-brand/50 transition-colors">
              <input type="radio" name="cli-scope" value="project" bind:group={scope} class="mt-0.5 accent-brand" />
              <div class="flex-1 space-y-2">
                <div class="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                  {$t("CliLogin.scope_project") || "仅授权指定项目"}
                </div>
                {#if scope === "project"}
                  <select
                    bind:value={selectedProjectRef}
                    class="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#161616] text-zinc-900 dark:text-zinc-100"
                  >
                    {#each projects as project (project.ref)}
                      <option value={project.ref}>
                        {project.name ? `${project.name} (${project.ref})` : project.ref}
                      </option>
                    {/each}
                  </select>
                {/if}
              </div>
            </label>
          {/if}

          <label class="flex items-start gap-3 p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 cursor-pointer hover:border-brand/50 transition-colors">
            <input type="radio" name="cli-scope" value="admin" bind:group={scope} class="mt-0.5 accent-brand" />
            <div class="flex-1">
              <div class="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                {$t("CliLogin.scope_admin") || "全部项目（管理员控制台权限）"}
              </div>
            </div>
          </label>
        </div>

        <div class="flex items-start gap-2.5 text-[11px] text-zinc-500 dark:text-zinc-400 bg-zinc-50 dark:bg-zinc-900/40 rounded-xl p-3 border border-zinc-200/80 dark:border-zinc-800/80">
          <ShieldCheck size={15} class="text-brand shrink-0 mt-0.5" />
          <span>{$t("CliLogin.session_hint") || "该会话有效期 30 天（活跃期间自动续期），可随时在平台设置或 `supacloud logout` 中吊销。"}</span>
        </div>

        <div class="flex items-center gap-3 pt-1">
          <button
            type="button"
            onclick={handleCancel}
            disabled={submitting}
            class="flex-1 py-2.5 px-4 text-xs font-semibold rounded-xl border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <X size={14} />
            <span>{$t("CliLogin.cancel_btn") || "拒绝"}</span>
          </button>
          <button
            type="button"
            onclick={handleAuthorize}
            disabled={submitting}
            class="flex-1 py-2.5 px-4 text-xs font-bold rounded-xl bg-brand text-[#121212] hover:bg-brand/90 transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {#if submitting}
              <Loader2 size={14} class="animate-spin" />
              <span>{$t("CliLogin.authorizing") || "正在授权..."}</span>
            {:else}
              <Check size={14} strokeWidth={2.5} />
              <span>{$t("CliLogin.authorize_btn") || "允许授权"}</span>
            {/if}
          </button>
        </div>
      {/if}
    </div>
  </div>
</div>
