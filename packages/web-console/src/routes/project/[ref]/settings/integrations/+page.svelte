<script lang="ts">
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { t } from "svelte-i18n";
  import { apiClient } from "$lib/api";
  import { createQuery } from "@tanstack/svelte-query";
  import { ArrowUpRight, Bot, Database, Loader2, Shield, Webhook } from "lucide-svelte";

  const projectRef = $derived(page.params.ref ?? "");

  const integrationsQuery = createQuery(() => ({
    queryKey: ["project-integrations", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async () => {
      const [webhooksRes, wrappersRes, oauthRes, aiRes] = await Promise.all([
        apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/webhooks`).catch(() => null),
        apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/database/wrappers`).catch(() => null),
        apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/auth/oauth-server`).catch(() => null),
        apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/ai-gateway`).catch(() => null),
      ]);

      const readCount = async (res: Response | null, field: string): Promise<number | null> => {
        if (!res || !res.ok) return null;
        const body: unknown = await res.json().catch(() => null);
        if (Array.isArray(body)) return body.length;
        if (body && typeof body === "object") {
          const nested = (body as Record<string, unknown>)[field] ?? (body as { data?: unknown }).data;
          if (Array.isArray(nested)) return nested.length;
        }
        return 0;
      };

      const readEnabled = async (res: Response | null): Promise<boolean | null> => {
        if (!res || !res.ok) return null;
        const body = (await res.json().catch(() => null)) as { enabled?: unknown } | null;
        return typeof body?.enabled === "boolean" ? body.enabled : false;
      };

      return {
        webhooksCount: await readCount(webhooksRes, "webhooks"),
        wrappersCount: await readCount(wrappersRes, "wrappers"),
        oauthEnabled: await readEnabled(oauthRes),
        aiGatewayEnabled: await readEnabled(aiRes),
      };
    },
  }));

  const cards = $derived([
    {
      id: "webhooks",
      icon: Webhook,
      title: $t("Integrations.webhooks_title"),
      description: $t("Integrations.webhooks_desc"),
      status:
        integrationsQuery.data?.webhooksCount === null || integrationsQuery.data?.webhooksCount === undefined
          ? "—"
          : $t("Integrations.count_configured", { values: { count: integrationsQuery.data.webhooksCount } }),
      href: resolve("/project/[ref]/database/hooks", { ref: projectRef }),
    },
    {
      id: "wrappers",
      icon: Database,
      title: $t("Integrations.wrappers_title"),
      description: $t("Integrations.wrappers_desc"),
      status:
        integrationsQuery.data?.wrappersCount === null || integrationsQuery.data?.wrappersCount === undefined
          ? "—"
          : $t("Integrations.count_configured", { values: { count: integrationsQuery.data.wrappersCount } }),
      href: resolve("/project/[ref]/database/wrappers", { ref: projectRef }),
    },
    {
      id: "oauth",
      icon: Shield,
      title: $t("Integrations.oauth_title"),
      description: $t("Integrations.oauth_desc"),
      status:
        integrationsQuery.data?.oauthEnabled === null || integrationsQuery.data?.oauthEnabled === undefined
          ? "—"
          : $t(integrationsQuery.data.oauthEnabled ? "Integrations.status_enabled" : "Integrations.status_disabled"),
      href: resolve("/project/[ref]/auth/oauth-server", { ref: projectRef }),
    },
    {
      id: "ai-gateway",
      icon: Bot,
      title: $t("Integrations.ai_gateway_title"),
      description: $t("Integrations.ai_gateway_desc"),
      status:
        integrationsQuery.data?.aiGatewayEnabled === null || integrationsQuery.data?.aiGatewayEnabled === undefined
          ? "—"
          : $t(integrationsQuery.data.aiGatewayEnabled ? "Integrations.status_enabled" : "Integrations.status_disabled"),
      href: resolve("/platform/settings"),
    },
  ]);
</script>

<div class="h-full flex flex-col space-y-4">
  <div>
    <h1 class="text-2xl font-bold">{$t("Integrations.title")}</h1>
    <p class="text-sm text-muted-foreground mt-1">{$t("Integrations.subtitle")}</p>
  </div>

  {#if integrationsQuery.isPending}
    <div class="flex items-center gap-2 text-xs text-muted-foreground py-8">
      <Loader2 size={16} class="animate-spin" /> {$t("Common.loading")}
    </div>
  {:else}
    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
      {#each cards as card (card.id)}
        <div class="rounded-xl border bg-card hover:border-primary/30 transition-colors overflow-hidden flex flex-col">
          <div class="p-5 flex items-start gap-3 flex-1">
            <div class="w-10 h-10 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <card.icon size={18} />
            </div>
            <div class="space-y-1">
              <div class="flex items-center gap-2">
                <span class="font-semibold text-sm">{card.title}</span>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-muted text-muted-foreground">{card.status}</span>
              </div>
              <p class="text-xs text-muted-foreground leading-relaxed">{card.description}</p>
            </div>
          </div>
          <div class="border-t px-5 py-2.5 bg-muted/10 flex justify-end">
            <a href={card.href} class="text-xs font-medium text-primary inline-flex items-center gap-1 hover:underline">
              {$t("Integrations.manage")}
              <ArrowUpRight size={12} />
            </a>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>
