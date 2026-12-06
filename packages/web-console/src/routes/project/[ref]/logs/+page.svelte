<script lang="ts">
  import { page } from "$app/state";
  import LogsViewer from "./LogsViewer.svelte";

  const projectRef = $derived(page.params.ref);
  const searchParams = $derived("url" in page && page.url ? page.url.searchParams : null);
  const initialService = $derived(searchParams?.get("service") ?? "all");
  const initialSearch = $derived(searchParams?.get("search") ?? "");
  const initialTimeRange = $derived(searchParams?.get("range") ?? "1h");
</script>

{#if projectRef}
  {#key `${projectRef}:${initialService}:${initialSearch}:${initialTimeRange}`}
    <LogsViewer {projectRef} {initialService} {initialSearch} {initialTimeRange} />
  {/key}
{/if}
