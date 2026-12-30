<script lang="ts">
  import { t } from "svelte-i18n";
  import { Loader2, Settings2 } from "lucide-svelte";
  import type { BackgroundDraft, BackgroundSettings } from "$lib/task-center";

  interface Props {
    settingsError: boolean;
    settings: BackgroundSettings | null;
    draft: BackgroundDraft;
    savingSettings: boolean;
    canSave: boolean;
    onSave: () => void;
  }

  let {
    settingsError,
    settings,
    draft = $bindable(),
    savingSettings,
    canSave,
    onSave,
  }: Props = $props();
</script>

<div class="rounded-xl border bg-card p-4">
  {#if settingsError}
    <div role="alert" class="text-sm text-destructive">{$t("TaskCenter.settings_failed")}</div>
  {:else if settings}
    <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
      <label class="space-y-1">
        <span class="text-xs font-medium">{$t("TaskCenter.concurrency")}</span>
        <input type="number" bind:value={draft.concurrency} disabled={savingSettings} class="w-full rounded-lg border px-3 py-2 text-sm" />
      </label>
      <label class="space-y-1">
        <span class="text-xs font-medium">{$t("TaskCenter.max_attempts")}</span>
        <input type="number" bind:value={draft.max_attempts} disabled={savingSettings} class="w-full rounded-lg border px-3 py-2 text-sm" />
      </label>
      <label class="space-y-1">
        <span class="text-xs font-medium">{$t("TaskCenter.default_timeout")}</span>
        <input type="number" bind:value={draft.timeout_sec_default} disabled={savingSettings} class="w-full rounded-lg border px-3 py-2 text-sm" />
      </label>
      <label class="space-y-1">
        <span class="text-xs font-medium">{$t("TaskCenter.max_timeout")}</span>
        <input type="number" bind:value={draft.timeout_sec_max} disabled={savingSettings} class="w-full rounded-lg border px-3 py-2 text-sm" />
      </label>
      <label class="space-y-1 md:col-span-2">
        <span class="text-xs font-medium">{$t("TaskCenter.max_payload")}</span>
        <input type="number" bind:value={draft.max_payload_bytes} disabled={savingSettings} class="w-full rounded-lg border px-3 py-2 text-sm" />
      </label>
    </div>
  {/if}
  <div class="mt-4 flex justify-end">
    <button
      onclick={onSave}
      disabled={!canSave}
      class="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
    >
      {#if savingSettings}<Loader2 size={14} class="animate-spin" />{:else}<Settings2 size={14} />{/if}
      {$t("TaskCenter.save_settings")}
    </button>
  </div>
</div>
