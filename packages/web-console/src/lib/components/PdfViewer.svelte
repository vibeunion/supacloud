<script lang="ts">
  import { PDFViewer } from "@embedpdf/viewer-svelte";
  import { mode } from "mode-watcher";

  let {
    src,
    filename,
  }: {
    src: Uint8Array;
    filename: string;
  } = $props();

  const theme = $derived(mode.current === "dark" ? "dark" : mode.current === "light" ? "light" : "system");
</script>

<div class="flex h-full min-h-0 flex-col" role="region" aria-label={filename}>
  <PDFViewer
    {src}
    {theme}
    locale="auto"
    readOnly
    features={{
      annotations: false,
      comments: false,
      stamps: false,
      signatures: false,
      pages: false,
      snapshots: false,
      "documents.open": false,
    }}
    plugins={{ stage: { scrollChaining: false } }}
    style="width: 100%; height: 100%; min-height: 0;"
  />
</div>
