<script lang="ts">
  import { onDestroy, onMount } from "svelte";

  let {
    value = $bindable(""),
    language = "sql",
    readOnly = false,
    placeholder = "",
    class: className = "",
    onRun,
  }: {
    value?: string;
    language?: string;
    readOnly?: boolean;
    placeholder?: string;
    class?: string;
    onRun?: () => void;
  } = $props();

  let containerEl = $state<HTMLDivElement | null>(null);
  let monacoReady = $state(false);
  let editorInstance: {
    getValue(): string;
    setValue(next: string): void;
    updateOptions(opts: Record<string, unknown>): void;
    dispose(): void;
  } | null = null;
  let syncingFromEditor = false;
  let disposed = false;

  onMount(async () => {
    if (typeof window === "undefined" || typeof navigator === "undefined") return;
    if (navigator.userAgent.toLowerCase().includes("jsdom")) return;
    if (!containerEl) return;
    try {
      const monaco = await import("monaco-editor");
      if (disposed || !containerEl) return;
      const instance = monaco.editor.create(containerEl, {
        value,
        language,
        readOnly,
        automaticLayout: true,
        minimap: { enabled: false },
        fontSize: 13,
        lineNumbersMinChars: 3,
        scrollBeyondLastLine: false,
        wordWrap: "on",
      });
      instance.onDidChangeModelContent(() => {
        syncingFromEditor = true;
        value = instance.getValue();
        syncingFromEditor = false;
      });
      if (onRun) {
        instance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
          onRun();
        });
      }
      editorInstance = instance;
      monacoReady = true;
    } catch {
      monacoReady = false;
    }
  });

  $effect(() => {
    const next = value;
    if (editorInstance && !syncingFromEditor && editorInstance.getValue() !== next) {
      editorInstance.setValue(next);
    }
  });

  $effect(() => {
    const ro = readOnly;
    if (editorInstance) {
      editorInstance.updateOptions({ readOnly: ro });
    }
  });

  onDestroy(() => {
    disposed = true;
    editorInstance?.dispose();
    editorInstance = null;
  });
</script>

<div class="relative h-full w-full {className}">
  <div bind:this={containerEl} class="h-full w-full {monacoReady ? 'block' : 'hidden'}"></div>
  {#if !monacoReady}
    <textarea
      bind:value
      readonly={readOnly}
      spellcheck="false"
      {placeholder}
      class="absolute inset-0 h-full w-full resize-none bg-transparent p-6 font-mono text-sm leading-relaxed selection:bg-primary/20 focus:outline-none"
      onkeydown={(e) => {
        if (onRun && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
          e.preventDefault();
          onRun();
        }
      }}
    ></textarea>
  {/if}
</div>
