<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormGroup from "@svadmin/ui/components/ProFormGroup.svelte";
  import ProFormSelect from "@svadmin/ui/components/pro-form/ProFormSelect.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormPassword from "@svadmin/ui/components/pro-form/ProFormPassword.svelte";
  import ProFormDigit from "@svadmin/ui/components/pro-form/ProFormDigit.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { Loader2, Save, Send } from "lucide-svelte";
  import { t } from "svelte-i18n";

  type SmsConfig = {
    provider: "none" | "tencent_cloud";
    enabled: boolean;
    region: string;
    sms_sdk_app_id: string;
    sign_name: string;
    template_id: string;
    international_template_id: string;
    international_sign_name: string;
    international_sender_id: string;
    otp_validity_minutes: number | null;
    secret_id_configured: boolean;
    secret_key_configured: boolean;
    hook_configured: boolean;
  };

  const projectRef = $derived(page.params.ref ?? "");
  let config = $state<SmsConfig>({
    provider: "none",
    enabled: false,
    region: "ap-guangzhou",
    sms_sdk_app_id: "",
    sign_name: "",
    template_id: "",
    international_template_id: "",
    international_sign_name: "",
    international_sender_id: "",
    otp_validity_minutes: null,
    secret_id_configured: false,
    secret_key_configured: false,
    hook_configured: false,
  });
  let secretId = $state("");
  let secretKey = $state("");
  let testPhone = $state("");
  let loading = $state(true);
  let saving = $state(false);
  let testing = $state(false);
  let message = $state<{ success: boolean; text: string } | null>(null);

  async function loadConfig() {
    loading = true;
    try {
      const response = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/auth/sms`);
      if (!response.ok) throw new Error($t("AuthSms.load_failed"));
      const loaded = (await response.json()) as Partial<SmsConfig>;
      config = {
        ...config,
        ...loaded,
        international_template_id: loaded.international_template_id ?? "",
        international_sign_name: loaded.international_sign_name ?? "",
        international_sender_id: loaded.international_sender_id ?? "",
      };
    } catch (error) {
      message = { success: false, text: error instanceof Error ? error.message : $t("AuthSms.load_failed") };
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    if (projectRef) void loadConfig();
  });

  async function saveConfig() {
    if (saving) return;
    saving = true;
    message = null;
    try {
      const body: Record<string, string | null> = {
        provider: config.provider,
        region: config.region,
        sms_sdk_app_id: config.sms_sdk_app_id,
        sign_name: config.sign_name,
        template_id: config.template_id,
        international_template_id: config.international_template_id,
        international_sign_name: config.international_sign_name,
        international_sender_id: config.international_sender_id,
        otp_validity_minutes: config.otp_validity_minutes === null ? null : String(config.otp_validity_minutes),
      };
      if (secretId.trim()) body.secret_id = secretId.trim();
      if (secretKey.trim()) body.secret_key = secretKey.trim();
      const response = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/auth/sms`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.message || $t("AuthSms.save_failed"));
      const saved = result as Partial<SmsConfig>;
      config = {
        ...config,
        ...saved,
        international_template_id: saved.international_template_id ?? "",
        international_sign_name: saved.international_sign_name ?? "",
        international_sender_id: saved.international_sender_id ?? "",
      };
      secretId = "";
      secretKey = "";
      message = {
        success: true,
        text:
          config.provider === "none"
            ? $t("AuthSms.disabled_notice")
            : $t("AuthSms.saved_notice"),
      };
    } catch (error) {
      message = { success: false, text: error instanceof Error ? error.message : $t("AuthSms.save_failed") };
    } finally {
      saving = false;
    }
  }

  async function sendTest() {
    if (testing || !testPhone.trim()) return;
    testing = true;
    message = null;
    try {
      const response = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/auth/sms/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: testPhone.trim() }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.message || $t("AuthSms.test_failed"));
      message = { success: true, text: $t("AuthSms.test_sent") };
    } catch (error) {
      message = { success: false, text: error instanceof Error ? error.message : $t("AuthSms.test_failed") };
    } finally {
      testing = false;
    }
  }
</script>

<PagePattern
  kind="form"
  width="wide"
  title={$t("AuthSms.title")}
  description={$t("AuthSms.description")}
  state={loading ? "loading" : "ready"}
>
  {#snippet actions()}
    <Button type="button" size="sm" onclick={saveConfig} disabled={saving || loading}>
      {#if saving}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
      {$t("AuthSms.save")}
    </Button>
  {/snippet}

  {#if message}
    <FeedbackNotice tone={message.success ? "info" : "danger"} message={message.text} />
  {/if}

  <FeedbackNotice
    tone="info"
    message={$t("AuthSms.intro_notice")}
  />

  <DataPanel title={$t("AuthSms.panel_title")}>
    <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => void saveConfig()}>
      <ProFormSelect
        name="provider"
        label={$t("AuthSms.provider_label")}
        value={config.provider}
        onchange={(next) => { config.provider = next === "tencent_cloud" ? "tencent_cloud" : "none"; }}
        options={[
          { value: "none", label: $t("AuthSms.provider_none") },
          { value: "tencent_cloud", label: $t("AuthSms.provider_tencent") },
        ]}
        colProps={{ span: 24 }}
      />

      {#if config.provider === "tencent_cloud"}
        <div class="col-span-full space-y-4">
          <ProFormGroup title={$t("AuthSms.domestic_group_title")} grid={true} rowProps={{ gutter: 16 }}>
            <ProFormText name="region" label={$t("AuthSms.region_label")} bind:value={config.region} placeholder="ap-guangzhou" colProps={{ span: 12 }} />
            <ProFormText name="sms_sdk_app_id" label="SmsSdkAppId" bind:value={config.sms_sdk_app_id} placeholder="1400xxxxxx" colProps={{ span: 12 }} />
            <ProFormText name="sign_name" label={$t("AuthSms.domestic_sign_name")} bind:value={config.sign_name} placeholder={$t("AuthSms.sign_name_placeholder")} colProps={{ span: 12 }} />
            <ProFormText name="template_id" label={$t("AuthSms.domestic_template_id")} bind:value={config.template_id} placeholder="1234567" colProps={{ span: 12 }} />
            <ProFormDigit
              name="otp_validity_minutes"
              label={$t("AuthSms.validity_minutes_label")}
              tooltip={$t("AuthSms.validity_minutes_tooltip")}
              bind:value={config.otp_validity_minutes}
              min={1}
              max={60}
              step={1}
              placeholder="5"
              colProps={{ span: 8 }}
            />
            <ProFormPassword
              name="secret_id"
              label={config.secret_id_configured ? $t("AuthSms.secret_id_configured") : "SecretId"}
              bind:value={secretId}
              placeholder={config.secret_id_configured ? $t("AuthSms.keep_existing_secret") : $t("AuthSms.enter_secret_id")}
              colProps={{ span: 8 }}
            />
            <ProFormPassword
              name="secret_key"
              label={config.secret_key_configured ? $t("AuthSms.secret_key_configured") : "SecretKey"}
              bind:value={secretKey}
              placeholder={config.secret_key_configured ? $t("AuthSms.keep_existing_secret") : $t("AuthSms.enter_secret_key")}
              colProps={{ span: 8 }}
            />
          </ProFormGroup>

          <ProFormGroup title={$t("AuthSms.international_group_title")} grid={true} rowProps={{ gutter: 16 }}>
            <ProFormText
              name="international_template_id"
              label={$t("AuthSms.international_template_id")}
              tooltip={$t("AuthSms.international_template_tooltip")}
              bind:value={config.international_template_id}
              placeholder="2345678"
              colProps={{ span: 24 }}
            />
            <ProFormText
              name="international_sign_name"
              label={$t("AuthSms.international_sign_name")}
              bind:value={config.international_sign_name}
              placeholder={$t("AuthSms.international_sign_name_placeholder")}
              colProps={{ span: 12 }}
            />
            <ProFormText
              name="international_sender_id"
              label={$t("AuthSms.international_sender_id")}
              bind:value={config.international_sender_id}
              placeholder={$t("AuthSms.international_sender_id_placeholder")}
              colProps={{ span: 12 }}
            />
          </ProFormGroup>

          <FeedbackNotice
            tone="warning"
            message={$t("AuthSms.test_warning")}
          />

          <div class="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div class="flex-1">
              <ProFormText name="test_phone" label={$t("AuthSms.test_phone_label")} bind:value={testPhone} placeholder={$t("AuthSms.test_phone_placeholder")} />
            </div>
            <Button
              variant="outline"
              type="button"
              onclick={sendTest}
              disabled={testing || !config.secret_id_configured || !config.secret_key_configured}
            >
              {#if testing}<Loader2 size={14} class="animate-spin" />{:else}<Send size={14} />{/if}
              {$t("AuthSms.send_test")}
            </Button>
          </div>
        </div>
      {/if}
    </ProForm>
  </DataPanel>
</PagePattern>
