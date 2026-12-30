import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (relativePath: string) => readFileSync(new URL(relativePath, import.meta.url), "utf8");
const hanCharacters = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

describe("Wave 1 control-plane UI wiring (cutover, legacy key policy, .tar.zst promote)", () => {
  const operationsPage = read("./platform/operations/+page.svelte");
  const cutoverPanel = read("./platform/operations/PlatformCutoverPanel.svelte");
  const apiPage = read("./project/[ref]/api/+page.svelte");
  const legacyKeyCard = read("./project/[ref]/api/LegacyApiKeyPolicyCard.svelte");
  const applicationsPage = read("./project/[ref]/applications/+page.svelte");
  const bundlePromotePanel = read("./project/[ref]/applications/ApplicationBundlePromotePanel.svelte");

  test("mounts PlatformCutoverPanel in /platform/operations without window.confirm", () => {
    expect(operationsPage).toContain("PlatformCutoverPanel");
    expect(operationsPage).not.toMatch(/\bconfirm\s*\(/);
    expect(cutoverPanel).toContain("loadPlatformCutoverPlan");
    expect(cutoverPanel).toContain("applyPlatformCutover");
    expect(cutoverPanel).toContain("retirePlatformLegacyApiKeys");
    expect(cutoverPanel).not.toMatch(hanCharacters);
  });

  test("mounts LegacyApiKeyPolicyCard in /project/[ref]/api", () => {
    expect(apiPage).toContain("LegacyApiKeyPolicyCard");
    expect(legacyKeyCard).toContain("loadProjectLegacyApiKeyPolicy");
    expect(legacyKeyCard).toContain("updateProjectLegacyApiKeyPolicy");
    expect(legacyKeyCard).not.toMatch(hanCharacters);
  });

  test("mounts ApplicationBundlePromotePanel and .tar.zst export in /project/[ref]/applications", () => {
    expect(applicationsPage).toContain("ApplicationBundlePromotePanel");
    expect(applicationsPage).toContain("exportApplicationReleaseTarZst");
    expect(bundlePromotePanel).toContain("uploadApplicationReleaseTarZst");
    expect(bundlePromotePanel).toContain("loadReleaseTransferPlan");
    expect(bundlePromotePanel).toContain("executeReleaseTransfer");
    expect(bundlePromotePanel).toContain("loadApplicationPromotionPlan");
    expect(bundlePromotePanel).toContain("executeApplicationPromotion");
    expect(bundlePromotePanel).toContain("pre_cutover_backup_id");
    expect(bundlePromotePanel).toContain("loadApplicationRollbackSnapshot");
    expect(bundlePromotePanel).not.toMatch(hanCharacters);
  });
});
