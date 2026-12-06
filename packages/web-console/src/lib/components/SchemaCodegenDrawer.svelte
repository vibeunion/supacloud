<script lang="ts">
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { Check, Clipboard, Code2, X } from "lucide-svelte";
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

  let selectedIndex = $state(0);
  let activeTab = $state<"typebox" | "command" | "sdk" | "python" | "go" | "flutter">("typebox");
  let copied = $state(false);

  const activeSpec = $derived(specs[selectedIndex] ?? specs[0] ?? null);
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

{#if open}
  <div class="fixed inset-0 z-50 flex justify-end bg-black/50" role="dialog" aria-modal="true" aria-label={$t("Codegen.drawer_title")}>
    <div class="flex h-full w-full max-w-2xl flex-col border-l bg-card shadow-xl">
      <div class="flex items-center justify-between border-b px-5 py-4">
        <div>
          <h2 class="flex items-center gap-2 text-base font-semibold">
            <Code2 class="h-4 w-4 text-brand" />
            {$t("Codegen.drawer_title")}
          </h2>
          <p class="mt-0.5 text-xs text-muted-foreground">{$t("Codegen.drawer_subtitle")}</p>
        </div>
        <button
          type="button"
          onclick={() => { open = false; }}
          class="rounded-md border p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label={$t("Common.close")}
        >
          <X class="h-4 w-4" />
        </button>
      </div>

      {#if specs.length === 0}
        <div class="flex flex-1 items-center justify-center p-8 text-center text-sm text-muted-foreground">
          {$t("Codegen.no_tables")}
        </div>
      {:else}
        <div class="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-5 py-3">
          <div class="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onclick={() => { activeTab = "typebox"; }}
              class="rounded-md px-3 py-1.5 text-xs font-semibold transition-colors {activeTab === 'typebox' ? 'bg-brand text-white' : 'border bg-background hover:bg-muted'}"
            >
              {$t("Codegen.tab_typebox")}
            </button>
            <button
              type="button"
              onclick={() => { activeTab = "command"; }}
              class="rounded-md px-3 py-1.5 text-xs font-semibold transition-colors {activeTab === 'command' ? 'bg-brand text-white' : 'border bg-background hover:bg-muted'}"
            >
              {$t("Codegen.tab_command")}
            </button>
            <button
              type="button"
              onclick={() => { activeTab = "sdk"; }}
              class="rounded-md px-3 py-1.5 text-xs font-semibold transition-colors {activeTab === 'sdk' ? 'bg-brand text-white' : 'border bg-background hover:bg-muted'}"
            >
              {$t("Codegen.tab_sdk")}
            </button>
            <button
              type="button"
              onclick={() => { activeTab = "python"; }}
              class="rounded-md px-3 py-1.5 text-xs font-semibold transition-colors {activeTab === 'python' ? 'bg-brand text-white' : 'border bg-background hover:bg-muted'}"
            >
              {$t("Codegen.tab_python")}
            </button>
            <button
              type="button"
              onclick={() => { activeTab = "go"; }}
              class="rounded-md px-3 py-1.5 text-xs font-semibold transition-colors {activeTab === 'go' ? 'bg-brand text-white' : 'border bg-background hover:bg-muted'}"
            >
              {$t("Codegen.tab_go")}
            </button>
            <button
              type="button"
              onclick={() => { activeTab = "flutter"; }}
              class="rounded-md px-3 py-1.5 text-xs font-semibold transition-colors {activeTab === 'flutter' ? 'bg-brand text-white' : 'border bg-background hover:bg-muted'}"
            >
              {$t("Codegen.tab_flutter")}
            </button>
          </div>
          {#if specs.length > 1}
            <select bind:value={selectedIndex} class="rounded-md border bg-background px-2.5 py-1 font-mono text-xs">
              {#each specs as item, idx (item.schema + "." + item.table)}
                <option value={idx}>{item.schema}.{item.table}</option>
              {/each}
            </select>
          {:else if activeSpec}
            <span class="rounded bg-muted px-2 py-1 font-mono text-xs">{activeSpec.schema}.{activeSpec.table}</span>
          {/if}
        </div>

        <div class="flex items-center justify-between border-b px-5 py-2 text-xs text-muted-foreground">
          <span>{activeSpec?.columns.length ?? 0} {$t("Codegen.columns_count")}</span>
          <button
            type="button"
            onclick={copyCode}
            class="inline-flex items-center gap-1.5 rounded-md border bg-background px-2.5 py-1 text-xs font-semibold text-foreground hover:bg-muted"
          >
            {#if copied}<Check class="h-3.5 w-3.5 text-emerald-600" />{:else}<Clipboard class="h-3.5 w-3.5" />{/if}
            {copied ? $t("Common.copied") : $t("Common.copy")}
          </button>
        </div>

        <div class="flex-1 overflow-auto bg-zinc-950 p-5">
          <pre class="whitespace-pre-wrap font-mono text-xs leading-6 text-zinc-100">{generatedCode}</pre>
        </div>
      {/if}
    </div>
  </div>
{/if}
