<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormSwitch from "@svadmin/ui/components/pro-form/ProFormSwitch.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormTextArea from "@svadmin/ui/components/pro-form/ProFormTextArea.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { t } from "svelte-i18n";
  import { Loader2, Save } from "lucide-svelte";
  import { toast } from "svelte-sonner";

  const projectRef = $derived(page.params.ref ?? "");
  let loading = $state(true);
  let saving = $state(false);
  let enabled = $state(false);
  let rpId = $state("");
  let rpDisplayName = $state("SupaCloud");
  let rpOriginsText = $state("");
  let errorMessage = $state("");

  function record(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  }

  async function responseMessage(response: Response, fallback: string): Promise<string> {
    const payload = record(await response.json().catch(() => null));
    return typeof payload.message === "string" && payload.message.trim() ? payload.message : fallback;
  }

  async function loadConfig() {
    loading = true;
    errorMessage = "";
    try {
      const response = await apiClient(`/v1/projects/${projectRef}/config/auth`);
      if (!response.ok) throw new Error(await responseMessage(response, $t("Passkeys.load_failed")));
      const config = record(await response.json());
      enabled = config.passkey_enabled === true;
      rpId = typeof config.webauthn_rp_id === "string" ? config.webauthn_rp_id : "";
      rpDisplayName = typeof config.webauthn_rp_display_name === "string" ? config.webauthn_rp_display_name : "SupaCloud";
      rpOriginsText = typeof config.webauthn_rp_origins === "string"
        ? config.webauthn_rp_origins.split(",").join("\n")
        : Array.isArray(config.webauthn_rp_origins)
          ? config.webauthn_rp_origins.filter((origin): origin is string => typeof origin === "string").join("\n")
          : "";
    } catch (error: unknown) {
      errorMessage = error instanceof Error ? error.message : String(error);
    } finally {
      loading = false;
    }
  }

  function origins(): string[] {
    return [...new Set(rpOriginsText.split(/[\n,]/).map((origin) => origin.trim()).filter(Boolean))];
  }

  async function saveConfig() {
    if (enabled && (!rpId.trim() || !rpDisplayName.trim() || origins().length === 0)) {
      toast.error($t("Passkeys.validation_error"));
      return;
    }
    saving = true;
    try {
      const response = await apiClient(`/v1/projects/${projectRef}/config/auth`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          passkey_enabled: enabled,
          webauthn_rp_id: rpId.trim() || null,
          webauthn_rp_display_name: rpDisplayName.trim() || null,
          webauthn_rp_origins: origins().join(","),
        }),
      });
      if (!response.ok) throw new Error(await responseMessage(response, $t("Passkeys.save_failed")));
      toast.success($t("Passkeys.save_success"));
      await loadConfig();
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : $t("Passkeys.save_failed"));
    } finally {
      saving = false;
    }
  }

  onMount(() => { void loadConfig(); });
</script>

<PagePattern
  kind="form"
  width="wide"
  title={$t("Passkeys.title")}
  description={$t("Passkeys.subtitle")}
  state={loading ? "loading" : "ready"}
>
  {#snippet actions()}
    <Button type="button" size="sm" onclick={saveConfig} disabled={loading || saving}>
      {#if saving}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
      {$t("Common.save")}
    </Button>
  {/snippet}

  {#if errorMessage}
    <FeedbackNotice tone="danger" message={errorMessage} />
  {/if}

  <DataPanel title={$t("Passkeys.enable_title")} description={$t("Passkeys.enable_description")}>
    <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => void saveConfig()}>
      <ProFormSwitch name="passkey_enabled" label={$t("Passkeys.enable_title")} bind:checked={enabled} colProps={{ span: 24 }} />
      <ProFormText name="rp_id" label={$t("Passkeys.rp_id")} bind:value={rpId} placeholder="login.example.com" disabled={!enabled} colProps={{ span: 12 }} />
      <ProFormText name="rp_display_name" label={$t("Passkeys.rp_display_name")} bind:value={rpDisplayName} placeholder="Example App" disabled={!enabled} colProps={{ span: 12 }} />
      <ProFormTextArea
        name="allowed_origins"
        label={$t("Passkeys.allowed_origins")}
        bind:value={rpOriginsText}
        rows={4}
        placeholder="https://app.example.com"
        disabled={!enabled}
        colProps={{ span: 24 }}
      />
    </ProForm>
  </DataPanel>

  <FeedbackNotice
    tone="warning"
    message={`${$t("Passkeys.security_warning")} ${$t("Passkeys.sdk_warning_before")} auth.experimental.passkey = true ${$t("Passkeys.sdk_warning_after")}`}
  />
</PagePattern>
