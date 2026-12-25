<script lang="ts">
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Card from "@svadmin/ui/components/ui/card/index.js";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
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

  const projectOptions = $derived(
    projects.map((project) => ({
      value: project.ref,
      label: `${project.name || project.ref} (${project.ref})`,
    })),
  );
</script>

<div class="relative flex min-h-screen flex-col items-center justify-center bg-muted/30 px-6 py-12 text-foreground">
  <div class="absolute right-6 top-6 flex items-center gap-2">
    <Button variant="outline" size="sm" type="button" onclick={toggleLanguage}>
      <Globe size={13} />
      <span>{($locale ?? "zh-CN").toLowerCase().startsWith("zh") ? "EN" : ($t("Common.chinese") || "中文")}</span>
    </Button>
    <Button variant="outline" size="icon-sm" type="button" onclick={toggleMode}>
      {#if mode.current === "dark"}
        <Sun size={14} />
      {:else}
        <Moon size={14} />
      {/if}
    </Button>
  </div>

  <div class="w-full max-w-md space-y-6">
    <div class="flex flex-col items-center text-center">
      <div class="mb-3 flex h-12 w-12 items-center justify-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
        <Terminal class="h-6 w-6" />
      </div>
      <h1 class="text-2xl font-semibold tracking-tight">
        {$t("CliLogin.title") || "授权 SupaCloud CLI"}
      </h1>
      <p class="mt-1 text-sm text-muted-foreground">
        {$t("CliLogin.subtitle") || "确认是否允许命令行工具访问您的 SupaCloud 控制台"}
      </p>
    </div>

    <Card.Root>
      <Card.Content class="space-y-5 pt-6">
        {#if !sessionChecked}
          <div class="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 size={16} class="animate-spin" />
            <span>{$t("Login.redirecting") || "正在验证登录状态..."}</span>
          </div>
        {:else if parseError || (!requestParams && !deviceMode)}
          <FeedbackNotice
            tone="danger"
            message={parseError || ($t("CliLogin.invalid_request") || "CLI 授权请求参数无效")}
          />
        {:else if deviceOutcome === "approved"}
          <div class="space-y-2 rounded-lg border border-primary/30 bg-primary/10 px-4 py-5 text-center">
            <div class="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-primary/20 text-primary">
              <Check size={20} />
            </div>
            <p class="text-sm font-semibold">
              {$t("CliLogin.device_approved_title") || "CLI 设备已授权"}
            </p>
            <p class="text-xs text-muted-foreground">
              {$t("CliLogin.device_approved_desc") || "您可以关闭此页面并返回终端继续操作。"}
            </p>
          </div>
        {:else if deviceOutcome === "denied"}
          <div class="space-y-2 rounded-lg border bg-muted/40 px-4 py-5 text-center">
            <p class="text-sm font-semibold">
              {$t("CliLogin.device_denied_title") || "已拒绝 CLI 设备授权"}
            </p>
            <p class="text-xs text-muted-foreground">
              {$t("CliLogin.device_denied_desc") || "您可以安全关闭此窗口。"}
            </p>
          </div>
        {:else}
          {#if submitError}
            <FeedbackNotice tone="danger" message={submitError} />
          {/if}

          <div class="space-y-2.5 rounded-lg border bg-muted/30 p-4 text-xs">
            {#if sessionUsername}
              <div class="flex items-center justify-between">
                <span class="text-muted-foreground">{$t("CliLogin.signed_in_as") || "当前账号"}</span>
                <span class="font-mono font-semibold">{sessionUsername}</span>
              </div>
            {/if}
            {#if requestParams?.label}
              <div class="flex items-center justify-between gap-3">
                <span class="text-muted-foreground">{$t("CliLogin.client_label") || "客户端标识"}</span>
                <span class="truncate font-mono">{requestParams.label}</span>
              </div>
            {/if}
            {#if requestParams}
              <div class="flex items-center justify-between gap-3">
                <span class="text-muted-foreground">{$t("CliLogin.loopback_callback") || "本地回调"}</span>
                <span class="truncate font-mono">{requestParams.redirectUri}</span>
              </div>
            {:else if deviceMode}
              <div class="space-y-1.5">
                <label for="cli-user-code" class="block font-medium text-muted-foreground">
                  {$t("CliLogin.device_code_label") || "终端显示的设备验证码"}
                </label>
                <Input
                  id="cli-user-code"
                  bind:value={deviceCodeInput}
                  placeholder="ABCD-EFGH"
                  autocomplete="off"
                  class="text-center font-mono text-base font-bold uppercase tracking-[0.2em]"
                />
              </div>
            {/if}
          </div>

          <div class="space-y-2.5">
            <div class="text-xs font-semibold text-muted-foreground">
              {$t("CliLogin.scope_label") || "选择授权范围"}
            </div>
            {#if preferredScope === "admin"}
              <FeedbackNotice
                tone="warning"
                message={$t("CliLogin.admin_requested_hint") || "CLI 请求管理员范围，您也可改为仅授权单个项目。"}
              />
            {/if}

            {#if projects.length > 0}
              <label class="flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors hover:border-primary/50">
                <input type="radio" name="cli-scope" value="project" bind:group={scope} class="mt-1 accent-primary" />
                <div class="flex-1 space-y-2">
                  <div class="text-sm font-medium">
                    {$t("CliLogin.scope_project") || "仅限单个项目（推荐）"}
                  </div>
                  {#if scope === "project"}
                    <NativeCustomizableSelect
                      options={projectOptions}
                      bind:value={selectedProjectRef}
                      ariaLabel={$t("CliLogin.scope_project") || "Project"}
                    />
                  {/if}
                </div>
              </label>
            {/if}

            <label class="flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors hover:border-primary/50">
              <input type="radio" name="cli-scope" value="admin" bind:group={scope} class="mt-1 accent-primary" />
              <div class="flex-1">
                <div class="text-sm font-medium">
                  {$t("CliLogin.scope_admin") || "全部项目（管理员控制台权限）"}
                </div>
              </div>
            </label>
          </div>

          <div class="flex items-start gap-2.5 rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
            <ShieldCheck size={15} class="mt-0.5 shrink-0 text-primary" />
            <span>{$t("CliLogin.session_hint") || "该会话有效期 30 天（活跃期间自动续期），可随时在平台设置或 `supacloud logout` 中吊销。"}</span>
          </div>

          <div class="flex items-center gap-3 pt-1">
            <Button variant="outline" type="button" class="flex-1" onclick={handleCancel} disabled={submitting}>
              <X size={14} />
              <span>{$t("CliLogin.cancel_btn") || "拒绝"}</span>
            </Button>
            <Button type="button" class="flex-1" onclick={handleAuthorize} disabled={submitting}>
              {#if submitting}
                <Loader2 size={14} class="animate-spin" />
                <span>{$t("CliLogin.authorizing") || "正在授权..."}</span>
              {:else}
                <Check size={14} />
                <span>{$t("CliLogin.authorize_btn") || "允许授权"}</span>
              {/if}
            </Button>
          </div>
        {/if}
      </Card.Content>
    </Card.Root>
  </div>
</div>
