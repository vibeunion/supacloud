import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const pageSource = [
  readFileSync(new URL("./+page.svelte", import.meta.url), "utf8"),
  readFileSync(new URL("./PlatformHubHeaderTabs.svelte", import.meta.url), "utf8"),
  readFileSync(new URL("./platform-hub-api.ts", import.meta.url), "utf8"),
].join("\n");
const sidebarSource = readFileSync(new URL("../../../../lib/components/Sidebar.svelte", import.meta.url), "utf8");
const enLocale = JSON.parse(readFileSync(new URL("../../../../lib/i18n/locales/en.json", import.meta.url), "utf8")) as Record<string, unknown>;
const zhLocale = JSON.parse(readFileSync(new URL("../../../../lib/i18n/locales/zh.json", import.meta.url), "utf8")) as Record<string, unknown>;

describe("project platform hub console", () => {
  test("wires sidebar navigation and i18n translations", () => {
    expect(sidebarSource).toContain('titleKey: "Navigation.platform_hub"');
    expect(sidebarSource).toContain("/platform-hub");
    expect((enLocale.Navigation as Record<string, string>).platform_hub).toBeDefined();
    expect((zhLocale.Navigation as Record<string, string>).platform_hub).toBeDefined();
    expect(enLocale.PlatformHub).toBeDefined();
    expect(zhLocale.PlatformHub).toBeDefined();
  });

  test("uses authenticated apiClient across all 8 operational tabs", () => {
    expect(pageSource).toContain('"governance"');
    expect(pageSource).toContain('"messaging"');
    expect(pageSource).toContain('"flags"');
    expect(pageSource).toContain('"sinks_ai"');
    expect(pageSource).toContain('"failed_jobs"');
    expect(pageSource).toContain('"runtime_ai"');
    expect(pageSource).toContain('"sync_collab"');
    expect(pageSource).toContain('"inbound_safety"');
    expect(pageSource).toContain("apiClient(");
    expect(pageSource).toContain("/platform-governance/overview");
    expect(pageSource).toContain("/platform-governance/policy");
    expect(pageSource).toContain("/platform-governance/failed-jobs/replay");
    expect(pageSource).toContain("/notifications/inbox");
    expect(pageSource).toContain("/notifications/devices");
    expect(pageSource).toContain("/flags");
    expect(pageSource).toContain("/audit-sinks");
    expect(pageSource).toContain("/ai/config");
    expect(pageSource).toContain("/cache/purge");
    expect(pageSource).toContain("/compliance/lifecycle/sweep");
    expect(pageSource).toContain("/sandbox/status");
    expect(pageSource).toContain("/sandbox/exec");
    expect(pageSource).toContain("/mcp/tools");
    expect(pageSource).toContain("/ai/prompts");
    expect(pageSource).toContain("/ai/cache");
    expect(pageSource).toContain("/connections/providers");
    expect(pageSource).toContain("/sync/shapes");
    expect(pageSource).toContain("/crdt/rooms");
    expect(pageSource).toContain("/rtc/config");
    expect(pageSource).toContain("/inbound-email/routes");
    expect(pageSource).toContain("/inbound-email/messages");
    expect(pageSource).toContain("/moderation/policy");
    expect(pageSource).toContain("/moderation/review-queue");
  });
});
