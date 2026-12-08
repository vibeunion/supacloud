import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const pageSource = readFileSync(new URL("./+page.svelte", import.meta.url), "utf8");

describe("project dashboard", () => {
  test("loads the validated overview and service-control contracts", () => {
    expect(pageSource).toContain("loadProjectOverview(ref, apiClient, next.signal)");
    expect(pageSource).toContain("loadServiceControlState(ref, apiClient, next.signal)");
    expect(pageSource).toContain('data-metric="database"');
    expect(pageSource).toContain('data-metric="tasks"');
    expect(pageSource).toContain('aria-label={$t("Common.refresh")}');
    expect(pageSource).toContain('from "@svadmin/ui/components/content/DashboardPage.svelte"');
    expect(pageSource).toContain('from "@svadmin/ui/components/content/DataPanel.svelte"');
    expect(pageSource).toContain('from "@svadmin/ui/components/content/StatusBadge.svelte"');
    expect(pageSource).toContain('from "@svadmin/ui/components/content/StatusTabs.svelte"');
    expect(pageSource).toContain('from "@svadmin/ui/components/content/FeedbackNotice.svelte"');
    expect(pageSource).not.toContain("[data-svadmin-workspace-columns]");
    expect(pageSource).toContain("{#snippet toolbar()}");
    expect(pageSource).toContain("collapsible");
  });

  test("localizes service status, supports role perspectives, and folds secondary details", () => {
    expect(pageSource).toContain('title={service.status}');
    expect(pageSource).not.toContain('>{service.status}<');
    expect(pageSource).toContain('ProjectOverview.perspective_developer');
    expect(pageSource).toContain('ProjectOverview.perspective_operator');
    expect(pageSource).toContain('showServiceDetails');
    expect(pageSource).toContain('servicesExpanded');
    expect(pageSource).toContain('/project/[ref]/sql');
    expect(pageSource).toContain('/project/[ref]/settings/services');
  });

  test("clears and fences stale dashboard responses across project changes", () => {
    expect(pageSource).toContain("controller?.abort();");
    expect(pageSource).toContain("const next = new AbortController();");
    expect(pageSource).toContain("overview = null;");
    expect(pageSource).toContain("services = null;");
    expect(pageSource).toContain("if (next.signal.aborted) return;");
    expect(pageSource).toContain("return () => next.abort();");
    expect(pageSource).toContain("revision += 1;");
  });
});
