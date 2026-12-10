<script lang="ts">
  import { tick, untrack } from "svelte";
  import { t } from "svelte-i18n";
  import type { Component } from "svelte";
  import {
    Download,
    File as FileIcon,
    FileText,
    Image as ImageIcon,
    Loader2,
    RefreshCw,
    X,
  } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import type { PreviewFile } from "./file-preview.types";

  type PreviewMode = "pdf" | "docx" | "image" | "text" | "unsupported";
  type PdfViewerProps = {
    src: Uint8Array;
    filename: string;
  };

  let {
    open = $bindable(false),
    file,
    onDownload,
  }: {
    open?: boolean;
    file: PreviewFile | null;
    onDownload?: (file: PreviewFile) => void;
  } = $props();

  let mode = $state<PreviewMode>("unsupported");
  let loading = $state(false);
  let error = $state<string | null>(null);
  let pdfBytes = $state<Uint8Array | null>(null);
  let imageUrl = $state<string | null>(null);
  let textContent = $state<string | null>(null);
  let docxContainer = $state<HTMLDivElement | null>(null);
  let docxScale = $state(1);
  let usedFallback = $state(false);
  let retryToken = $state(0);
  let PdfViewerComponent = $state<Component<PdfViewerProps> | null>(null);
  let loadToken = 0;
  let loadController: AbortController | null = null;
  let docxNaturalWidth = 0;

  function extensionOf(name: string): string {
    return /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  }

  function detectMode(target: PreviewFile): PreviewMode {
    const extension = extensionOf(target.name);
    const mime = target.type.split(";")[0]?.trim().toLowerCase() ?? "";
    if (extension === "pdf" || mime === "application/pdf") return "pdf";
    if (extension === "docx" || mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
    if (mime.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico"].includes(extension)) return "image";
    if (mime.startsWith("text/") || ["txt", "md", "markdown", "csv", "json", "log", "xml", "yml", "yaml", "toml", "ini"].includes(extension)) return "text";
    return "unsupported";
  }

  function isPdfBytes(bytes: Uint8Array): boolean {
    return bytes.byteLength >= 5
      && bytes[0] === 0x25
      && bytes[1] === 0x50
      && bytes[2] === 0x44
      && bytes[3] === 0x46
      && bytes[4] === 0x2d;
  }

  async function responseErrorMessage(response: Response): Promise<string> {
    try {
      const payload = await response.json() as { message?: string; error?: string };
      return payload.message || payload.error || response.statusText;
    } catch {
      return response.statusText || $t("Storage.preview_failed");
    }
  }

  async function fetchBlob(url: string, signal: AbortSignal): Promise<Blob> {
    const response = await apiClient(url, { timeoutMs: 0, signal });
    if (!response.ok) throw new Error(await responseErrorMessage(response));
    return await response.blob();
  }

  async function fetchBytes(url: string, signal: AbortSignal): Promise<Uint8Array> {
    const blob = await fetchBlob(url, signal);
    return new Uint8Array(await blob.arrayBuffer());
  }

  async function readTextPreview(blob: Blob): Promise<string> {
    const text = await blob.text();
    return text.length > 2_000_000 ? `${text.slice(0, 2_000_000)}\n\n...` : text;
  }

  function resetState(): void {
    loading = true;
    error = null;
    pdfBytes = null;
    textContent = null;
    usedFallback = false;
    docxScale = 1;
    docxNaturalWidth = 0;
    PdfViewerComponent = null;
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = null;
    if (docxContainer) docxContainer.innerHTML = "";
  }

  async function renderDocxFallback(bytes: Uint8Array, token: number): Promise<void> {
    await tick();
    const container = docxContainer;
    if (!container) throw new Error($t("Storage.preview_failed"));
    const { renderAsync } = await import("docx-preview");
    if (token !== loadToken) return;
    await renderAsync(bytes, container, container, {
      className: "docx",
      inWrapper: true,
      ignoreWidth: false,
      ignoreHeight: false,
      ignoreFonts: false,
      breakPages: true,
      ignoreLastRenderedPageBreak: false,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
      useBase64URL: true,
    });
    fitDocxToWidth();
  }

  function fitDocxToWidth(): void {
    const container = docxContainer;
    if (!container) return;
    const pageWidth = container.scrollWidth;
    if (!pageWidth) return;
    docxNaturalWidth = pageWidth;
    const available = container.parentElement ? availableDocxWidth(container.parentElement) : pageWidth;
    docxScale = Math.min(1, available / pageWidth);
  }

  function availableDocxWidth(parent: HTMLElement): number {
    const style = getComputedStyle(parent);
    return parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  }

  async function loadPreview(target: PreviewFile, token: number, signal: AbortSignal): Promise<void> {
    resetState();
    const kind = detectMode(target);
    mode = kind;
    if (kind === "unsupported") {
      loading = false;
      return;
    }

    try {
      if (kind === "pdf") {
        const bytes = await fetchBytes(target.contentUrl, signal);
        if (token !== loadToken) return;
        pdfBytes = bytes;
        loading = false;
        return;
      }

      if (kind === "docx") {
        if (target.previewUrl) {
          const response = await apiClient(target.previewUrl, { method: "POST", timeoutMs: 0, signal });
          if (token !== loadToken) return;
          if (response.ok) {
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (token !== loadToken) return;
            if (isPdfBytes(bytes)) {
              mode = "pdf";
              pdfBytes = bytes;
              loading = false;
              return;
            }
          }
        }

        usedFallback = true;
        const bytes = await fetchBytes(target.contentUrl, signal);
        if (token !== loadToken) return;
        await renderDocxFallback(bytes, token);
        if (token !== loadToken) return;
        loading = false;
        return;
      }

      const blob = await fetchBlob(target.contentUrl, signal);
      if (token !== loadToken) return;
      if (kind === "image") {
        imageUrl = URL.createObjectURL(blob);
        loading = false;
        return;
      }

      textContent = await readTextPreview(blob);
      if (token !== loadToken) return;
      loading = false;
    } catch (err) {
      if (token !== loadToken) return;
      error = err instanceof Error ? err.message : $t("Storage.preview_failed");
      loading = false;
    }
  }

  $effect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  });

  $effect(() => {
    if (!open) {
      untrack(() => {
        if (imageUrl) URL.revokeObjectURL(imageUrl);
        imageUrl = null;
        if (docxContainer) docxContainer.innerHTML = "";
      });
    }
  });

  $effect(() => {
    if (mode !== "pdf" || !pdfBytes) return;
    let cancelled = false;
    void import("./PdfViewer.svelte")
      .then((module) => {
        if (!cancelled) PdfViewerComponent = module.default;
      })
      .catch((err: unknown) => {
        if (!cancelled) error = err instanceof Error ? err.message : $t("Storage.preview_failed");
      });
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    if (mode !== "docx" || !docxContainer) return;
    const parent = docxContainer.parentElement;
    if (!parent) return;
    const update = () => {
      if (docxNaturalWidth > 0) {
        docxScale = Math.min(1, availableDocxWidth(parent) / docxNaturalWidth);
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(parent);
    return () => observer.disconnect();
  });

  $effect(() => {
    if (!open || !file) return;
    void retryToken;
    const target = file;
    const token = ++loadToken;
    const controller = new AbortController();
    loadController?.abort();
    loadController = controller;
    untrack(() => {
      void loadPreview(target, token, controller.signal);
    });
    return () => {
      controller.abort();
      if (token === loadToken) loadToken += 1;
    };
  });

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape" && open) open = false;
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open && file}
  <div
    class="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-3 sm:p-6"
    role="dialog"
    tabindex="-1"
    aria-modal="true"
    aria-label={$t("Storage.preview_file")}
    onclick={(event) => { if (event.target === event.currentTarget) open = false; }}
    onkeydown={(event) => { if (event.key === "Escape") open = false; }}
  >
    <div class="flex h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-lg border bg-background shadow-2xl">
      <header class="flex h-14 shrink-0 items-center gap-3 border-b px-4">
        <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-brand/10 text-brand">
          {#if mode === "image"}
            <ImageIcon size={16} />
          {:else if mode === "pdf" || mode === "docx"}
            <FileText size={16} />
          {:else}
            <FileIcon size={16} />
          {/if}
        </div>
        <div class="min-w-0 flex-1">
          <h2 class="truncate text-sm font-semibold" title={file.name}>{file.name}</h2>
          <p class="truncate text-[11px] text-muted-foreground">
            {file.type || "—"}{#if file.size} · {file.size}{/if}
          </p>
        </div>
        {#if usedFallback}
          <span class="shrink-0 rounded bg-amber-500/10 px-2 py-1 text-[10px] font-medium text-amber-700">
            {$t("Storage.preview_fast_mode")}
          </span>
        {/if}
        <button
          type="button"
          onclick={() => onDownload?.(file)}
          class="rounded-md p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          title={$t("Storage.download_file")}
          aria-label={$t("Storage.download_file")}
        >
          <Download size={16} />
        </button>
        <button
          type="button"
          onclick={() => { open = false; }}
          class="rounded-md p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          title={$t("Common.close")}
          aria-label={$t("Common.close")}
        >
          <X size={16} />
        </button>
      </header>

      <div class="relative min-h-0 flex-1 overflow-hidden bg-muted/30">
        <div class="h-full overflow-auto bg-muted/50 p-4 sm:p-6 {mode === 'docx' ? '' : 'hidden'}">
          <div
            bind:this={docxContainer}
            class="docx-preview mx-auto"
            style:zoom={docxScale < 1 ? docxScale : undefined}
          ></div>
        </div>

        {#if loading || (mode === "pdf" && !PdfViewerComponent)}
          <div class="absolute inset-0 flex flex-col items-center justify-center gap-3 text-muted-foreground">
            <Loader2 size={28} class="animate-spin text-brand" />
            <span class="text-xs">{$t("Storage.preview_loading")}</span>
          </div>
        {:else if error}
          <div class="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
            <p class="max-w-md text-sm text-destructive">{error}</p>
            <button
              type="button"
              onclick={() => { retryToken += 1; }}
              class="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted"
            >
              <RefreshCw size={13} />
              {$t("Common.retry")}
            </button>
          </div>
        {:else if mode === "pdf" && pdfBytes && PdfViewerComponent}
          <div class="h-full w-full">
            <PdfViewerComponent src={pdfBytes} filename={file.name} />
          </div>
        {:else if mode === "docx"}
          <!-- The DOCX fallback renders into the persistent container above. -->
        {:else if mode === "image" && imageUrl}
          <div class="flex h-full items-center justify-center overflow-auto p-4">
            <img src={imageUrl} alt={file.name} class="max-h-full max-w-full rounded bg-background object-contain shadow-lg" />
          </div>
        {:else if mode === "text" && textContent !== null}
          <pre class="h-full overflow-auto whitespace-pre-wrap break-words p-4 font-mono text-[11px] leading-relaxed">{textContent}</pre>
        {:else}
          <div class="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
            <FileIcon size={36} class="text-muted-foreground/40" />
            <p class="text-sm text-muted-foreground">{$t("Storage.preview_unsupported")}</p>
            <button
              type="button"
              onclick={() => onDownload?.(file)}
              class="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted"
            >
              <Download size={13} />
              {$t("Storage.download_file")}
            </button>
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}

<style>
  .docx-preview :global(.docx-wrapper) {
    background: transparent;
    padding: 0;
  }

  .docx-preview :global(.docx-wrapper > section.docx) {
    margin: 0 auto 16px;
    box-shadow: 0 2px 12px rgb(0 0 0 / 0.12);
  }
</style>
