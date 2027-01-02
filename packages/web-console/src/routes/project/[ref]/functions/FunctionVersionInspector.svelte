<script lang="ts">
  import { Loader2, Copy } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import { t } from "svelte-i18n";

  interface VersionSnapshot {
    version: string;
    has_bundle: boolean;
    has_source: boolean;
    bundle_code: string | null;
    source_code: string | null;
  }

  let {
    selectedVersion,
    versionDetailLoading,
    versionDetailError,
    onCopy,
  }: {
    selectedVersion: VersionSnapshot | null;
    versionDetailLoading: string | null;
    versionDetailError: string | null;
    onCopy: (content: string, label: string) => void;
  } = $props();
</script>

<div class="space-y-4">
  <div class="space-y-3 rounded-xl border border-border/60 bg-muted/20 p-4">
    <div class="flex items-center justify-between gap-3">
      <div>
        <div class="text-sm font-semibold">{$t("Functions.inspector_title")}</div>
        <p class="mt-1 text-xs text-muted-foreground">{$t("Functions.inspector_desc")}</p>
      </div>
      {#if selectedVersion}
        <div class="text-[11px] text-muted-foreground">{$t("Functions.inspector_viewing_version", { values: { version: selectedVersion.version } })}</div>
      {/if}
    </div>

    {#if versionDetailLoading}
      <div class="flex flex-col items-center justify-center gap-3 rounded-xl border border-border/50 bg-background/80 py-10 text-muted-foreground">
        <Loader2 size={24} class="animate-spin" />
        <p class="font-mono text-xs uppercase tracking-[0.16em]">{$t("Functions.inspector_loading")}</p>
      </div>
    {:else if versionDetailError}
      <FeedbackNotice tone="danger" message={versionDetailError} />
    {:else if selectedVersion}
      <div class="space-y-4">
        <div class="grid gap-3 sm:grid-cols-3">
          <div class="rounded-lg border border-border/50 bg-background/70 p-3">
            <div class="text-[11px] font-bold uppercase tracking-[0.14em] text-muted-foreground">Version</div>
            <div class="mt-2 text-lg font-semibold">v{selectedVersion.version}</div>
          </div>
          <div class="rounded-lg border border-border/50 bg-background/70 p-3">
            <div class="text-[11px] font-bold uppercase tracking-[0.14em] text-muted-foreground">Bundle</div>
            <div class="mt-2 text-lg font-semibold">{selectedVersion.has_bundle ? "Ready" : "Missing"}</div>
          </div>
          <div class="rounded-lg border border-border/50 bg-background/70 p-3">
            <div class="text-[11px] font-bold uppercase tracking-[0.14em] text-muted-foreground">Source</div>
            <div class="mt-2 text-lg font-semibold">{selectedVersion.has_source ? "Ready" : "Missing"}</div>
          </div>
        </div>

        <div class="space-y-3">
          <div>
            <div class="flex items-center justify-between gap-3">
              <div class="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">Source Code</div>
              {#if selectedVersion.source_code}
                <Button variant="outline" size="sm" type="button" onclick={() => onCopy(selectedVersion.source_code || "", `v${selectedVersion.version} source code`)}>
                  <Copy size={13} />
                  {$t("Functions.inspector_copy_source")}
                </Button>
              {/if}
            </div>
            {#if selectedVersion.source_code}
              <pre class="mt-2 max-h-72 overflow-auto rounded-xl border bg-muted/50 p-4 font-mono text-[11px] leading-5"><code>{selectedVersion.source_code}</code></pre>
            {:else}
              <div class="mt-2 rounded-lg border border-border/50 bg-background/70 px-3 py-2 text-xs text-muted-foreground">{$t("Functions.inspector_no_source")}</div>
            {/if}
          </div>

          <div>
            <div class="flex items-center justify-between gap-3">
              <div class="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">Bundled Output</div>
              {#if selectedVersion.bundle_code}
                <Button variant="outline" size="sm" type="button" onclick={() => onCopy(selectedVersion.bundle_code || "", `v${selectedVersion.version} bundle output`)}>
                  <Copy size={13} />
                  {$t("Functions.inspector_copy_bundle")}
                </Button>
              {/if}
            </div>
            {#if selectedVersion.bundle_code}
              <pre class="mt-2 max-h-72 overflow-auto rounded-xl border bg-muted/50 p-4 font-mono text-[11px] leading-5"><code>{selectedVersion.bundle_code}</code></pre>
            {:else}
              <div class="mt-2 rounded-lg border border-border/50 bg-background/70 px-3 py-2 text-xs text-muted-foreground">{$t("Functions.inspector_no_bundle")}</div>
            {/if}
          </div>
        </div>
      </div>
    {:else}
      <div class="rounded-xl border border-border/50 bg-background/80 py-10 text-center text-sm text-muted-foreground">
        {$t("Functions.inspector_select_prompt")}
      </div>
    {/if}
  </div>
</div>
