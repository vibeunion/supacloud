<script lang="ts">
  import { t } from "svelte-i18n";
  import { Loader2, Upload } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import MonacoEditor from "$lib/components/MonacoEditor.svelte";
  import { FUNCTION_TEMPLATES } from "$lib/function-templates";

  let {
    newSlug = $bindable(""),
    newCode = $bindable(""),
    deploying = false,
    onDeploy,
  }: {
    newSlug: string;
    newCode: string;
    deploying?: boolean;
    onDeploy: () => void;
  } = $props();
</script>

<DataPanel title={$t("Functions.create_title")}>
  <div class="space-y-4">
    <div class="space-y-2">
      <div>
        <div class="text-xs font-semibold text-foreground">{$t("Functions.templates_title")}</div>
        <p class="text-xs text-muted-foreground">{$t("Functions.templates_desc")}</p>
      </div>
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {#each FUNCTION_TEMPLATES as tpl (tpl.id)}
          <button
            type="button"
            onclick={() => {
              newSlug = tpl.slug;
              newCode = tpl.code;
            }}
            class="rounded-md border bg-background p-2.5 text-left transition-colors hover:border-primary/50 hover:bg-muted/30"
          >
            <div class="text-xs font-semibold text-foreground">{$t(tpl.titleKey)}</div>
            <p class="mt-0.5 text-[11px] text-muted-foreground">{$t(tpl.descKey)}</p>
          </button>
        {/each}
      </div>
    </div>
    <label class="block space-y-1">
      <span class="text-xs font-medium text-muted-foreground">{$t("Functions.slug_label")}</span>
      <Input type="text" bind:value={newSlug} placeholder="hello-world" class="font-mono text-xs" />
    </label>
    <div class="space-y-1">
      <span class="text-xs font-medium text-muted-foreground">{$t("Functions.code_label")}</span>
      <div class="h-64 overflow-hidden rounded-md border bg-background">
        <MonacoEditor bind:value={newCode} language="typescript" />
      </div>
    </div>
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p class="text-xs text-muted-foreground">
        {$t("Functions.deploy_target")} <code class="rounded bg-muted px-1 text-xs">/functions/v1/{newSlug || "slug"}</code>
      </p>
      <Button size="sm" type="button" onclick={onDeploy} disabled={deploying}>
        {#if deploying}<Loader2 size={14} class="animate-spin" />{:else}<Upload size={14} />{/if}
        {$t("Functions.deploy_action")}
      </Button>
    </div>
  </div>
</DataPanel>
