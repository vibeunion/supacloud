<script lang="ts">
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { Loader2, Play, RefreshCw, Activity } from "lucide-svelte";
  import Drawer from "@svadmin/ui/components/Drawer.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import Textarea from "@svadmin/ui/components/ui/textarea/textarea.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import { apiClient } from "$lib/api";
  import type { ArchGraphNode } from "$lib/application-graph";

  let {
    open = $bindable(false),
    projectRef,
    node,
    onExecuted,
  }: {
    open: boolean;
    projectRef: string;
    node: ArchGraphNode | null;
    onExecuted?: () => void;
  } = $props();

  let method = $state<"GET" | "POST" | "PUT" | "PATCH" | "DELETE">("POST");
  let requestPath = $state("/");
  let idempotencyKey = $state("");
  let authToken = $state("");
  let roleHeader = $state<"anon" | "authenticated" | "service_role">("authenticated");
  let sandboxSub = $state("");
  let sandboxClaimsText = $state("{}");
  let bodyText = $state("{\n  \n}");
  let running = $state(false);
  let responseStatus = $state<number | null>(null);
  let durationMs = $state<number | null>(null);
  let traceId = $state<string | null>(null);
  let responseBody = $state("");
  let errorText = $state<string | null>(null);

  let lastNodeId = "";

  $effect(() => {
    if (!open || !node) return;
    if (node.id === lastNodeId && requestPath !== "/") return;
    lastNodeId = node.id;
    responseStatus = null;
    durationMs = null;
    traceId = null;
    responseBody = "";
    errorText = null;
    idempotencyKey = `sandbox-${crypto.randomUUID().slice(0, 8)}`;

    if (node.kind === "route") {
      const spaceIdx = node.label.indexOf(" ");
      const rawMethod = spaceIdx > 0 ? node.label.slice(0, spaceIdx).toUpperCase() : "GET";
      const rawPath = spaceIdx > 0 ? node.label.slice(spaceIdx + 1) : node.label;
      if (rawMethod === "GET" || rawMethod === "POST" || rawMethod === "PUT" || rawMethod === "PATCH" || rawMethod === "DELETE") {
        method = rawMethod;
      } else {
        method = "GET";
      }
      requestPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
      bodyText = method === "GET" ? "" : '{\n  "sample": true\n}';
    } else if (node.kind === "command") {
      method = "POST";
      requestPath = `/applications/commands/${encodeURIComponent(node.label)}`;
      bodyText = JSON.stringify(
        {
          operation_key: idempotencyKey,
          input: {},
        },
        null,
        2,
      );
    }
  });

  async function executeRequest() {
    if (running || !requestPath.trim()) return;
    running = true;
    errorText = null;
    responseBody = "";
    responseStatus = null;
    traceId = null;
    const t0 = performance.now();

    try {
      let parsedClaims: Record<string, unknown> | undefined;
      if (sandboxClaimsText.trim() && sandboxClaimsText.trim() !== "{}") {
        const rawClaims = JSON.parse(sandboxClaimsText) as unknown;
        if (!rawClaims || typeof rawClaims !== "object" || Array.isArray(rawClaims)) {
          throw new Error($t("Applications.sandbox_invalid_claims"));
        }
        parsedClaims = rawClaims as Record<string, unknown>;
      }

      let parsedBody: unknown;
      if (method !== "GET" && bodyText.trim()) {
        parsedBody = JSON.parse(bodyText) as unknown;
      }

      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/applications/sandbox/invoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method,
          path: requestPath.trim(),
          role: roleHeader,
          ...(sandboxSub.trim() ? { sub: sandboxSub.trim() } : {}),
          ...(parsedClaims ? { claims: parsedClaims } : {}),
          ...(idempotencyKey.trim() ? { idempotency_key: idempotencyKey.trim() } : {}),
          ...(authToken.trim() ? { bearer_token: authToken.trim() } : {}),
          ...(parsedBody !== undefined ? { body: parsedBody } : {}),
        }),
      });

      const payload = await res.json().catch(() => ({})) as {
        status?: number;
        duration_ms?: number;
        trace_id?: string | null;
        body?: unknown;
        error?: string;
        message?: string;
      };
      durationMs = payload.duration_ms ?? Math.round(performance.now() - t0);
      responseStatus = payload.status ?? res.status;
      traceId = payload.trace_id ?? res.headers.get("x-supacloud-trace-id") ?? null;

      if (!res.ok) {
        errorText = payload.error || payload.message || `HTTP ${res.status}`;
      }
      if (payload.body !== undefined) {
        responseBody = typeof payload.body === "string"
          ? payload.body || "(empty)"
          : JSON.stringify(payload.body, null, 2);
      } else {
        responseBody = JSON.stringify(payload, null, 2);
      }
      onExecuted?.();
    } catch (err) {
      durationMs = Math.round(performance.now() - t0);
      errorText = err instanceof Error ? err.message : String(err);
      toast.error(errorText);
    } finally {
      running = false;
    }
  }

  const METHOD_OPTIONS = [
    { value: "GET", label: "GET" },
    { value: "POST", label: "POST" },
    { value: "PUT", label: "PUT" },
    { value: "PATCH", label: "PATCH" },
    { value: "DELETE", label: "DELETE" },
  ] as const;

  const ROLE_OPTIONS = [
    { value: "authenticated", label: "authenticated" },
    { value: "anon", label: "anon" },
    { value: "service_role", label: "service_role" },
  ] as const;
</script>

{#if node}
  <Drawer bind:open placement="right" width="36rem" footer={false}>
    {#snippet title()}
      <div class="min-w-0">
        <div class="truncate text-base font-semibold">
          {$t("Applications.sandbox_title")}: <span class="font-mono text-primary">{node.label}</span>
        </div>
        <p class="mt-0.5 text-xs font-normal text-muted-foreground">{$t("Applications.sandbox_subtitle")}</p>
      </div>
    {/snippet}

    <div class="space-y-4 text-xs">
      <div class="grid gap-2 sm:grid-cols-[120px_minmax(0,1fr)]">
        <NativeCustomizableSelect
          options={METHOD_OPTIONS}
          bind:value={method}
          ariaLabel="HTTP method"
          class="font-mono text-xs"
        />
        <Input
          type="text"
          bind:value={requestPath}
          class="font-mono text-xs"
          aria-label="Request path"
        />
      </div>

      <div class="grid gap-3 sm:grid-cols-2">
        <div class="space-y-1">
          <span class="block font-medium text-muted-foreground">{$t("Applications.sandbox_role")}</span>
          <NativeCustomizableSelect
            options={ROLE_OPTIONS}
            bind:value={roleHeader}
            ariaLabel={$t("Applications.sandbox_role")}
          />
        </div>
        <label class="space-y-1">
          <span class="block font-medium text-muted-foreground">Idempotency-Key</span>
          <div class="flex items-center gap-1">
            <Input type="text" bind:value={idempotencyKey} class="font-mono text-xs" />
            <Button
              variant="outline"
              size="icon-sm"
              type="button"
              onclick={() => { idempotencyKey = `sandbox-${crypto.randomUUID().slice(0, 8)}`; }}
              title={$t("Applications.sandbox_regen_key")}
              aria-label={$t("Applications.sandbox_regen_key")}
            >
              <RefreshCw class="h-3.5 w-3.5" />
            </Button>
          </div>
        </label>
      </div>

      <label class="block space-y-1">
        <span class="font-medium text-muted-foreground">{$t("Applications.sandbox_bearer_optional")}</span>
        <Input type="password" bind:value={authToken} placeholder="eyJ..." class="font-mono text-xs" />
      </label>

      <div class="grid gap-3 sm:grid-cols-2">
        <label class="space-y-1">
          <span class="font-medium text-muted-foreground">{$t("Applications.sandbox_sub")}</span>
          <Input type="text" bind:value={sandboxSub} placeholder="user_123 (auto Mock JWT)" class="font-mono text-xs" />
        </label>
        <label class="space-y-1">
          <span class="font-medium text-muted-foreground">{$t("Applications.sandbox_claims")}</span>
          <Input type="text" bind:value={sandboxClaimsText} placeholder={'{"org_id":"org_1"}'} class="font-mono text-xs" />
        </label>
      </div>

      {#if method !== "GET"}
        <label class="block space-y-1">
          <span class="font-medium text-muted-foreground">{$t("Applications.sandbox_body")}</span>
          <Textarea bind:value={bodyText} rows={7} spellcheck={false} class="font-mono text-xs" />
        </label>
      {/if}

      <div class="flex justify-end">
        <Button size="sm" type="button" onclick={executeRequest} disabled={running}>
          {#if running}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Play class="h-3.5 w-3.5" />{/if}
          {$t("Applications.sandbox_send")}
        </Button>
      </div>

      {#if errorText}
        <FeedbackNotice tone="danger" message={errorText} />
      {/if}

      {#if responseStatus !== null}
        <div class="space-y-2 rounded-lg border bg-muted/20 p-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2 font-mono">
              <StatusBadge
                status={responseStatus < 400 ? "success" : "danger"}
                label={`HTTP ${responseStatus}`}
              />
              {#if durationMs !== null}
                <span class="text-muted-foreground">{durationMs} ms</span>
              {/if}
            </div>
            {#if traceId}
              <Button
                variant="outline"
                size="sm"
                href={`/project/${encodeURIComponent(projectRef)}/logs?search=${encodeURIComponent(traceId)}`}
              >
                <Activity class="h-3 w-3" />
                {$t("Applications.sandbox_inspect_trace")} ({traceId.slice(0, 8)})
              </Button>
            {/if}
          </div>
          <pre class="max-h-72 overflow-auto whitespace-pre-wrap rounded border bg-muted/40 p-3 font-mono text-[11px]">{responseBody}</pre>
        </div>
      {/if}
    </div>
  </Drawer>
{/if}
