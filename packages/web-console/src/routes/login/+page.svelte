<script lang="ts">
  import { getStudioSession, loginStudio } from "$lib/api";
  import { safePostLoginRedirect } from "$lib/cli-login";
  import { onMount } from "svelte";
  import { mode, toggleMode } from "mode-watcher";
  import { t, locale } from "svelte-i18n";
  import { Eye, EyeOff, Globe, Info, Loader2, Lock, Moon, Sun, Zap } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import Label from "@svadmin/ui/components/ui/label/label.svelte";
  import * as Card from "@svadmin/ui/components/ui/card/index.js";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";

  const CONSOLE_LANDING_PATH = "/projects";

  let username = $state("");
  let password = $state("");
  let isLoading = $state(false);
  let error: string | null = $state.raw(null);
  let showPassword = $state(false);

  onMount(() => {
    let isMounted = true;

    void getStudioSession()
      .then((session) => {
        if (isMounted && session.authenticated) {
          const nextPath = safePostLoginRedirect(window.location.search);
          if (nextPath) {
            window.location.replace(nextPath);
          } else {
            window.location.replace(CONSOLE_LANDING_PATH);
          }
        }
      })
      .catch(() => {
        // Keep login page on session probe failure, allowing user to log in normally.
      });

    return () => {
      isMounted = false;
    };
  });

  async function handleLogin() {
    if (!username.trim() || !password.trim()) {
      error = $t("Login.error_empty") || "Please enter username and password";
      return;
    }
    isLoading = true;
    error = null;
    try {
      const result = await loginStudio(username.trim(), password);
      if (result.success) {
        const nextPath = safePostLoginRedirect(window.location.search);
        if (nextPath) {
          window.location.href = nextPath;
        } else {
          window.location.href = CONSOLE_LANDING_PATH;
        }
      } else {
        error = result.error || ($t("Login.error_failed") || "Sign in failed");
      }
    } catch (err: unknown) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      isLoading = false;
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === "Enter") void handleLogin();
  }

  function toggleLanguage() {
    locale.set(($locale ?? "zh-CN").toLowerCase().startsWith("zh") ? "en" : "zh-CN");
  }
</script>

<div class="relative flex min-h-screen flex-col items-center justify-center bg-muted/30 px-6 py-12 text-foreground">
  <div class="absolute right-6 top-6 flex items-center gap-2">
    <Button variant="outline" size="sm" type="button" onclick={toggleLanguage}>
      <Globe size={14} />
      <span>{($locale ?? "zh-CN").toLowerCase().startsWith("zh") ? "EN" : ($t("Common.chinese") || "ZH")}</span>
    </Button>
    <Button
      variant="outline"
      size="icon-sm"
      type="button"
      onclick={toggleMode}
      aria-label={mode.current === "dark" ? ($t("Common.light_mode") || "Light mode") : ($t("Common.dark_mode") || "Dark mode")}
    >
      {#if mode.current === "dark"}
        <Sun size={14} />
      {:else}
        <Moon size={14} />
      {/if}
    </Button>
  </div>

  <div class="w-full max-w-sm space-y-6">
    <div class="flex flex-col items-center text-center">
      <div class="mb-3 flex h-12 w-12 items-center justify-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
        <Zap class="h-6 w-6" />
      </div>
      <h1 class="text-2xl font-semibold tracking-tight">SupaCloud Studio</h1>
      <p class="mt-1 text-sm text-muted-foreground">{$t("Login.title")}</p>
    </div>

    <Card.Root>
      <Card.Content class="space-y-4 pt-6">
        {#if error}
          <FeedbackNotice tone="danger" message={error} />
        {/if}

        <div class="space-y-1.5">
          <Label for="login-username">{$t("Login.username")}</Label>
          <Input
            id="login-username"
            bind:value={username}
            onkeydown={handleKeydown}
            placeholder={$t("Login.username_placeholder") || "admin"}
            autocomplete="username"
          />
        </div>

        <div class="space-y-1.5">
          <Label for="login-password">{$t("Login.password")}</Label>
          <div class="relative flex items-center">
            <Input
              id="login-password"
              type={showPassword ? "text" : "password"}
              bind:value={password}
              onkeydown={handleKeydown}
              placeholder={$t("Login.password_placeholder") || "••••••••"}
              autocomplete="current-password"
              class="pr-10"
            />
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              onclick={() => (showPassword = !showPassword)}
              class="absolute right-1"
              aria-label={showPassword ? "Hide password" : "Show password"}
            >
              {#if showPassword}<EyeOff size={14} />{:else}<Eye size={14} />{/if}
            </Button>
          </div>
        </div>

        <Button type="button" class="w-full" onclick={handleLogin} disabled={isLoading}>
          {#if isLoading}
            <Loader2 size={15} class="animate-spin" />
            <span>{$t("Login.logging_in")}</span>
          {:else}
            <Lock size={14} />
            <span>{$t("Login.login_btn")}</span>
          {/if}
        </Button>
      </Card.Content>
    </Card.Root>

    <div class="flex items-start gap-2.5 rounded-lg border border-dashed bg-card/60 p-3.5 text-xs text-muted-foreground">
      <Info size={14} class="mt-0.5 shrink-0" />
      <div class="space-y-1">
        <p class="font-medium text-foreground">{$t("Login.credentials_hint_title")}</p>
        <p>{$t("Login.env_modify_hint")}</p>
      </div>
    </div>
  </div>
</div>
