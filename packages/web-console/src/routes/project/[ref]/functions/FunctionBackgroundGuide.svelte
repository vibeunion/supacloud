<script lang="ts">
  import { t } from "svelte-i18n";
  import { Activity, ArrowRight, BookOpen, Copy, ShieldCheck } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";

  let {
    projectRef,
    onCopy,
  }: {
    projectRef: string | undefined;
    onCopy: (content: string, label: string) => void;
  } = $props();

  const invokeAsyncHelperCode = `import type { SupabaseClient } from "@supabase/supabase-js";

type InvokeAsyncOptions = {
  body?: unknown;
  headers?: Record<string, string>;
  retries?: number;
  timeoutSec?: number;
  idempotencyKey?: string;
  method?: string;
};

export async function invokeAsync(
  supabase: SupabaseClient,
  functionName: string,
  options: InvokeAsyncOptions = {},
) {
  const { body, headers = {}, method } = options;
  const { data, error } = await supabase.functions.invoke(functionName, {
    body,
    method,
    headers,
  });
  if (error) throw error;
  return data as { task_id: string; status: "enqueued" };
}`;

  const invokeAsyncExampleCode = `const task = await invokeAsync(supabase, "mockup-generator", {
  body: {
    product_id: "prod_123",
    image_url: "https://example.com/source.png",
  },
  retries: 3,
  timeoutSec: 300,
  idempotencyKey: "mockup-prod_123-v1",
});

console.log(task);`;

  const taskPollingHelperCode = `async function getTask(
  managementApiUrl: string,
  projectRef: string,
  taskId: string,
  accessToken: string,
) {
  const response = await fetch(
    \`\${managementApiUrl}/v1/projects/\${projectRef}/tasks/\${taskId}\`,
    { headers: { authorization: \`Bearer \${accessToken}\` } },
  );
  if (!response.ok) throw new Error(\`Failed to fetch task: \${response.status}\`);
  return response.json();
}

const terminalStatuses = new Set(["succeeded", "failed", "dead_lettered", "cancelled"]);

export async function waitForTask(
  managementApiUrl: string,
  projectRef: string,
  taskId: string,
  accessToken: string,
  intervalMs = 2000,
) {
  while (true) {
    const task = await getTask(managementApiUrl, projectRef, taskId, accessToken);
    if (terminalStatuses.has(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}`;

  const cancellationAwareFunctionCode = `export default async function handler(req: Request) {
  const payload = await req.json();
  req.signal.throwIfAborted?.();
  const taskId = process.env.SUPACLOUD_BACKGROUND_TASK_ID;
  const attempt = process.env.SUPACLOUD_BACKGROUND_ATTEMPT || "1";
  const abortController = new AbortController();
  const onAbort = () => abortController.abort("supacloud task cancelled");
  req.signal.addEventListener("abort", onAbort, { once: true });

  try {
    for (let step = 0; step < 5; step += 1) {
      req.signal.throwIfAborted?.();
      console.log(\`[task=\${taskId}] attempt=\${attempt} step=\${step}\`);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 1000);
        abortController.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("Task cancelled", "AbortError"));
        }, { once: true });
      });
    }
    return Response.json({ ok: true, payload });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return Response.json({ ok: false, cancelled: true }, { status: 499 });
    }
    throw error;
  } finally {
    req.signal.removeEventListener("abort", onAbort);
  }
}`;
</script>

<DataPanel
  title={`${$t("Functions.background_heading")} supabase.functions.invoke()`}
  description={`${$t("Functions.background_description_before")} supabase-js, ${$t("Functions.background_description_between")} background_routes ${$t("Functions.background_description_after")} invokeAsync() ${$t("Functions.background_description_end")}`}
  collapsible
  defaultOpen={false}
>
  {#snippet summary()}
    <span class="inline-flex items-center gap-1.5 text-xs font-medium text-primary">
      <Activity size={13} />
      {$t("Functions.view_examples")}
    </span>
  {/snippet}

  <div class="grid gap-4 xl:grid-cols-[1.15fr_0.85fr]">
    <div class="space-y-4">
      <div class="space-y-2.5 rounded-lg border bg-muted/20 p-4">
        <div class="flex items-center justify-between gap-3">
          <div>
            <div class="text-sm font-semibold">{$t("Functions.copy_helper")} <code>invokeAsync()</code></div>
            <p class="mt-0.5 text-xs text-muted-foreground">{$t("Functions.copy_helper_desc_before")} <code>supabase.functions.invoke()</code>, {$t("Functions.copy_helper_desc_after")} <code>background_routes</code>.</p>
          </div>
          <Button variant="outline" size="sm" type="button" onclick={() => onCopy(invokeAsyncHelperCode, "invokeAsync helper")}>
            <Copy size={13} />
            {$t("Functions.copy")}
          </Button>
        </div>
        <pre class="overflow-auto rounded-md border bg-muted/50 p-3 font-mono text-[11px] leading-5"><code>{invokeAsyncHelperCode}</code></pre>
      </div>

      <div class="space-y-2.5 rounded-lg border bg-muted/20 p-4">
        <div class="flex items-center justify-between gap-3">
          <div>
            <div class="text-sm font-semibold">{$t("Functions.copy_task_helper")}</div>
            <p class="mt-0.5 text-xs text-muted-foreground">{$t("Functions.copy_task_helper_desc")}</p>
          </div>
          <Button variant="outline" size="sm" type="button" onclick={() => onCopy(taskPollingHelperCode, "task polling helper")}>
            <Copy size={13} />
            {$t("Functions.copy")}
          </Button>
        </div>
        <pre class="overflow-auto rounded-md border bg-muted/50 p-3 font-mono text-[11px] leading-5"><code>{taskPollingHelperCode}</code></pre>
      </div>
    </div>

    <div class="space-y-4">
      <div class="space-y-2.5 rounded-lg border bg-muted/20 p-4">
        <div class="flex items-center justify-between gap-3">
          <div>
            <div class="text-sm font-semibold">{$t("Functions.copy_example")}</div>
            <p class="mt-0.5 text-xs text-muted-foreground">{$t("Functions.copy_example_desc")}</p>
          </div>
          <Button variant="outline" size="sm" type="button" onclick={() => onCopy(invokeAsyncExampleCode, "async example")}>
            <Copy size={13} />
            {$t("Functions.copy")}
          </Button>
        </div>
        <pre class="overflow-auto rounded-md border bg-muted/50 p-3 font-mono text-[11px] leading-5"><code>{invokeAsyncExampleCode}</code></pre>
      </div>

      <div class="space-y-2.5 rounded-lg border bg-muted/20 p-4">
        <div class="flex items-center justify-between gap-3">
          <div>
            <div class="text-sm font-semibold">{$t("Functions.copy_cancellable_example")}</div>
            <p class="mt-0.5 text-xs text-muted-foreground">{$t("Functions.copy_cancellable_example_desc")}</p>
          </div>
          <Button variant="outline" size="sm" type="button" onclick={() => onCopy(cancellationAwareFunctionCode, "cancellable function")}>
            <Copy size={13} />
            {$t("Functions.copy")}
          </Button>
        </div>
        <pre class="overflow-auto rounded-md border bg-muted/50 p-3 font-mono text-[11px] leading-5"><code>{cancellationAwareFunctionCode}</code></pre>
      </div>

      <div class="space-y-3 rounded-lg border bg-muted/20 p-4">
        <div class="flex items-center gap-2 text-sm font-semibold">
          <BookOpen size={15} class="text-primary" />
          {$t("Functions.integration_guidance")}
        </div>
        <div class="space-y-1.5 text-xs leading-5 text-muted-foreground">
          <p>1. {$t("Functions.guidance_sdk_before")} <code>supabase-js</code>, {$t("Functions.guidance_sdk_after")}</p>
          <p>2. {$t("Functions.guidance_routes_before")} <code>background_routes</code>, {$t("Functions.guidance_routes_after")}</p>
          <p>3. {$t("Functions.guidance_signal")}</p>
        </div>
        <div class="flex flex-wrap gap-2 pt-1">
          <Button size="sm" href={`/project/${projectRef}/tasks`}>
            {$t("Functions.view_task_status")}
            <ArrowRight size={13} />
          </Button>
          <Button variant="outline" size="sm" href={`/project/${projectRef}/functions/secrets`}>
            <ShieldCheck size={13} />
            {$t("Functions.manage_secrets")}
          </Button>
        </div>
        <p class="rounded-md border bg-background/60 px-3 py-2 text-[11px] text-muted-foreground">
          {$t("Functions.guidance_footer")}
        </p>
      </div>
    </div>
  </div>
</DataPanel>
