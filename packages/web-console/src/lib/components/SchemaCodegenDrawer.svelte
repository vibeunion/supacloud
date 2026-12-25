<script lang="ts">
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { Check, Clipboard, Code2 } from "lucide-svelte";
  import Drawer from "@svadmin/ui/components/Drawer.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import StatusTabs from "@svadmin/ui/components/content/StatusTabs.svelte";
  import {
    generateDurableCommandSnippet,
    generateFlutterClientSnippet,
    generateGoClientSnippet,
    generatePythonClientSnippet,
    generateTypeBoxContract,
    generateTypedSdkSnippet,
    type CodegenTableSpec,
  } from "$lib/schema-codegen";

  let {
    open = $bindable(false),
    specs,
    apiUrl,
  }: {
    open: boolean;
    specs: CodegenTableSpec[];
    apiUrl: string;
  } = $props();

  let selectedKey = $state("0");
  let activeTab = $state<"typebox" | "command" | "sdk" | "python" | "go" | "flutter">("typebox");
  let copied = $state(false);

  const selectedIndex = $derived(Number.parseInt(selectedKey, 10) || 0);
  const activeSpec = $derived(specs[selectedIndex] ?? specs[0] ?? null);
  const specOptions = $derived(
    specs.map((item, idx) => ({
      value: String(idx),
      label: `${item.schema}.${item.table}`,
    })),
  );
  const tabItems = $derived([
    { key: "typebox", label: $t("Codegen.tab_typebox") },
    { key: "command", label: $t("Codegen.tab_command") },
    { key: "sdk", label: $t("Codegen.tab_sdk") },
    { key: "python", label: $t("Codegen.tab_python") },
    { key: "go", label: $t("Codegen.tab_go") },
    { key: "flutter", label: $t("Codegen.tab_flutter") },
  ]);

  const generatedCode = $derived.by(() => {
    if (!activeSpec) return "";
    const resolvedUrl = apiUrl || "https://api.supacloud.local";
    if (activeTab === "typebox") return generateTypeBoxContract(activeSpec);
    if (activeTab === "command") return generateDurableCommandSnippet(activeSpec);
    if (activeTab === "python") return generatePythonClientSnippet(activeSpec, resolvedUrl);
    if (activeTab === "go") return generateGoClientSnippet(activeSpec, resolvedUrl);
    if (activeTab === "flutter") return generateFlutterClientSnippet(activeSpec, resolvedUrl);
    return generateTypedSdkSnippet(activeSpec, resolvedUrl);
  });

  async function copyCode() {
    if (!generatedCode) return;
    try {
      await navigator.clipboard.writeText(generatedCode);
      copied = true;
      toast.success($t("Codegen.copied"));
      setTimeout(() => { copied = false; }, 1600);
    } catch {
      toast.error($t("Codegen.copy_failed"));
    }
  }
</script>

<Drawer bind:open placement="right" width="42rem" footer={false}>
  {#snippet title()}
    <div>
      <div class="flex items-center gap-2 text-base font-semibold">
        <Code2 class="h-4 w-4 text-primary" />
        {$t("Codegen.drawer_title")}
      </div>
      <p class="mt-0.5 text-xs font-normal text-muted-foreground">{$t("Codegen.drawer_subtitle")}</p>
    </div>
  {/snippet}

  {#if specs.length === 0}
    <div class="flex items-center justify-center p-8 text-center text-sm text-muted-foreground">
      {$t("Codegen.no_tables")}
    </div>
  {:else}
    <div class="space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <StatusTabs
          items={tabItems}
          value={activeTab}
          onchange={(next) => { activeTab = next as typeof activeTab; }}
        />
        {#if specs.length > 1}
          <NativeCustomizableSelect
            options={specOptions}
            bind:value={selectedKey}
            ariaLabel={$t("Codegen.drawer_title")}
            class="w-48 font-mono text-xs"
          />
        {:else if activeSpec}
          <span class="rounded bg-muted px-2 py-1 font-mono text-xs">{activeSpec.schema}.{activeSpec.table}</span>
        {/if}
      </div>

      <div class="flex items-center justify-between text-xs text-muted-foreground">
        <span>{activeSpec?.columns.length ?? 0} {$t("Codegen.columns_count")}</span>
        <Button variant="outline" size="sm" type="button" onclick={copyCode}>
          {#if copied}<Check class="h-3.5 w-3.5 text-primary" />{:else}<Clipboard class="h-3.5 w-3.5" />{/if}
          {copied ? $t("Common.copied") : $t("Common.copy")}
        </Button>
      </div>

      <div class="max-h-[68vh] overflow-auto rounded-md border bg-muted/40 p-4">
        <pre class="whitespace-pre-wrap font-mono text-xs leading-6 text-foreground">{generatedCode}</pre>
      </div>
    </div>
  {/if}
</Drawer>
