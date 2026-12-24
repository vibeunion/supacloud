import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDiagnosticFix } from "./fixes";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-fix-"));
  tempDirs.push(dir);
  return dir;
}

describe("applyDiagnosticFix", () => {
  test("previews and atomically applies an explicit permission fix", async () => {
    const root = await makeTempRoot();
    const file = join(root, "case.ts");
    await writeFile(file, [
      'import { Command } from "@supacloud/app";',
      '@Command({ name: "case.accept" })',
      "export class AcceptCommand {}",
      "",
    ].join("\n"), "utf8");
    const fix = {
      type: "add_command_permission",
      targetFile: file,
      command: "AcceptCommand",
      module: "case",
      permission: "case.accept",
    } as const;
    const preview = await applyDiagnosticFix(fix, { rootDir: root, dryRun: true });
    expect(preview.changed).toBe(true);
    expect(await readFile(file, "utf8")).not.toContain("permission");
    await applyDiagnosticFix(fix, { rootDir: root, dryRun: false });
    expect(await readFile(file, "utf8")).toContain('permission: "case.accept"');
  });

  test("updates module imports and binds the same-named route parameter", async () => {
    const root = await makeTempRoot();
    const file = join(root, "case.ts");
    await writeFile(file, [
      'import { Controller, Post, defineModule } from "@supacloud/app";',
      'const CaseModule = defineModule({ name: "case", imports: [] });',
      '@Controller("/cases")',
      "export class CaseController {",
      '  @Post("/:id")',
      "  accept(id: unknown) { return id; }",
      "}",
      "",
    ].join("\n"), "utf8");
    await applyDiagnosticFix({
      type: "add_module_import",
      targetFile: file,
      module: "audit",
      provider: "AUDIT_SERVICE",
      importPath: "./audit.module",
      symbol: "AuditModule",
      targetModule: "case",
    }, { rootDir: root, dryRun: false });
    await applyDiagnosticFix({
      type: "add_route_parameter_binding",
      targetFile: file,
      controller: "CaseController",
      route: "accept",
      parameter: "id",
      binding: "param",
    }, { rootDir: root, dryRun: false });
    const result = await readFile(file, "utf8");
    expect(result).toContain('import { AuditModule } from "./audit.module";');
    expect(result).toContain("imports: [AuditModule]");
    expect(result).toContain('@Param("id") id');
    expect(result).toContain("Controller, Post, defineModule, Param");
  });

  test("remove_aspect_policy previews without writing and removes only the target policy when dryRun is false", async () => {
    const root = await makeTempRoot();
    const configFile = join(root, "supacloud.config.ts");
    const originalConfig = [
      'import { defineSupacloudConfig } from "@supacloud/compiler";',
      "",
      "export default defineSupacloudConfig({",
      '  governance: "starter",',
      '  root: "src",',
      "  defaultAspects: {",
      '    route: [{ name: "defaultRouteAspect", from: "./src/aspects/policies.ts" }],',
      "  },",
      "  aspectPolicies: [",
      "    {",
      '      id: "orders-module-pci",',
      '      target: "route",',
      '      aspect: { name: "pciTagPolicyAspect", from: "./src/aspects/policies.ts" },',
      '      match: { modules: ["orders"] },',
      "    },",
      "    {",
      '      id: "pci-tag-wide",',
      '      target: "route",',
      '      aspect: { name: "pciTagPolicyAspect", from: "./src/aspects/policies.ts" },',
      '      match: { tags: ["tier:pci"] },',
      "    },",
      "    {",
      '      id: "orders-capture-cmd",',
      '      target: "command",',
      '      aspect: { name: "captureCommandPolicyAspect", from: "./src/aspects/policies.ts" },',
      '      match: { operations: ["orders.capture"] },',
      "    },",
      "  ],",
      "});",
      "",
    ].join("\n");
    await writeFile(configFile, originalConfig, "utf8");

    const fix = {
      type: "remove_aspect_policy",
      targetFile: "supacloud.config.ts",
      policyId: "pci-tag-wide",
    } as const;

    // Default dryRun (preview) must not write to disk
    const defaultPreview = await applyDiagnosticFix(fix, { rootDir: root });
    expect(defaultPreview.changed).toBe(true);
    expect(defaultPreview.content).not.toContain('"pci-tag-wide"');
    expect(defaultPreview.content).toContain('"orders-module-pci"');
    expect(defaultPreview.content).toContain('"orders-capture-cmd"');
    expect(defaultPreview.content).toContain('governance: "starter"');
    expect(defaultPreview.content).toContain("defaultRouteAspect");
    expect(await readFile(configFile, "utf8")).toBe(originalConfig);

    // Mismatched expectedSourceHash must fail closed without writing
    await expect(
      applyDiagnosticFix(fix, { rootDir: root, dryRun: false, expectedSourceHash: "stale-hash" }),
    ).rejects.toThrow("Fix source changed since preview");
    expect(await readFile(configFile, "utf8")).toBe(originalConfig);

    // Apply with verified expectedSourceHash and dryRun: false
    const applied = await applyDiagnosticFix(fix, {
      rootDir: root,
      dryRun: false,
      expectedSourceHash: defaultPreview.sourceHash,
    });
    expect(applied.changed).toBe(true);
    const writtenAfterFirst = await readFile(configFile, "utf8");
    expect(writtenAfterFirst).toBe(defaultPreview.content);
    expect(writtenAfterFirst).not.toContain('"pci-tag-wide"');
    expect(writtenAfterFirst).toContain('"orders-module-pci"');
    expect(writtenAfterFirst).toContain('"orders-capture-cmd"');

    // Removing remaining policies down to zero keeps valid TypeScript config syntax
    await applyDiagnosticFix(
      { type: "remove_aspect_policy", targetFile: "supacloud.config.ts", policyId: "orders-module-pci" },
      { rootDir: root, dryRun: false },
    );
    await applyDiagnosticFix(
      { type: "remove_aspect_policy", targetFile: "supacloud.config.ts", policyId: "orders-capture-cmd" },
      { rootDir: root, dryRun: false },
    );
    const writtenEmpty = await readFile(configFile, "utf8");
    expect(writtenEmpty).not.toContain("aspectPolicies");
    expect(writtenEmpty).toContain('governance: "starter"');
    expect(writtenEmpty).toContain("defaultRouteAspect");
  });

  test("remove_aspect_policy fails closed on missing aspectPolicies, missing policyId, duplicate policyId, or dynamic entries", async () => {
    const root = await makeTempRoot();
    const configFile = join(root, "supacloud.config.ts");

    // 1. Missing aspectPolicies property
    const noPoliciesSource = 'export default { governance: "starter", root: "src" };\n';
    await writeFile(configFile, noPoliciesSource, "utf8");
    await expect(
      applyDiagnosticFix(
        { type: "remove_aspect_policy", targetFile: "supacloud.config.ts", policyId: "p1" },
        { rootDir: root, dryRun: false },
      ),
    ).rejects.toThrow("Expected exactly one aspectPolicies property; found 0");
    expect(await readFile(configFile, "utf8")).toBe(noPoliciesSource);

    // 2. Missing target policyId
    const singlePolicySource = [
      "export default {",
      "  aspectPolicies: [",
      '    { id: "existing-policy", target: "route", aspect: { name: "a", from: "./a.ts" } },',
      "  ],",
      "};",
      "",
    ].join("\n");
    await writeFile(configFile, singlePolicySource, "utf8");
    await expect(
      applyDiagnosticFix(
        { type: "remove_aspect_policy", targetFile: "supacloud.config.ts", policyId: "missing-policy" },
        { rootDir: root, dryRun: false },
      ),
    ).rejects.toThrow("Aspect policy 'missing-policy' was not found in aspectPolicies");
    expect(await readFile(configFile, "utf8")).toBe(singlePolicySource);

    // 3. Duplicate matching policyId
    const duplicateIdSource = [
      "export default {",
      "  aspectPolicies: [",
      '    { id: "dup-policy", target: "route", aspect: { name: "a", from: "./a.ts" } },',
      '    { id: "dup-policy", target: "command", aspect: { name: "b", from: "./b.ts" } },',
      "  ],",
      "};",
      "",
    ].join("\n");
    await writeFile(configFile, duplicateIdSource, "utf8");
    await expect(
      applyDiagnosticFix(
        { type: "remove_aspect_policy", targetFile: "supacloud.config.ts", policyId: "dup-policy" },
        { rootDir: root, dryRun: false },
      ),
    ).rejects.toThrow("Duplicate aspect policy 'dup-policy' in aspectPolicies");
    expect(await readFile(configFile, "utf8")).toBe(duplicateIdSource);

    // 4. Non-static aspectPolicies array
    const dynamicArraySource = [
      "const SHARED = [];",
      "export default { aspectPolicies: SHARED };",
      "",
    ].join("\n");
    await writeFile(configFile, dynamicArraySource, "utf8");
    await expect(
      applyDiagnosticFix(
        { type: "remove_aspect_policy", targetFile: "supacloud.config.ts", policyId: "p1" },
        { rootDir: root, dryRun: false },
      ),
    ).rejects.toThrow("aspectPolicies must be a static array");
    expect(await readFile(configFile, "utf8")).toBe(dynamicArraySource);
  });

  test("remove_fabric_weave_rule previews and removes conflicting weave rules in supacloud.config.ts (including from src rootDir) and colocated defineModuleFabric", async () => {
    const root = await makeTempRoot();
    const { mkdir } = await import("node:fs/promises");
    const srcDir = join(root, "src");
    await mkdir(srcDir, { recursive: true });

    const configFile = join(root, "supacloud.config.ts");
    const originalConfig = [
      'import { defineSupacloudConfig } from "@supacloud/compiler";',
      "",
      "export default defineSupacloudConfig({",
      '  root: "src",',
      "  fabrics: [",
      "    {",
      '      id: "pci-fabric",',
      '      match: { modules: ["orders"] },',
      '      verify: { forbidImports: ["raw-pg"] },',
      "      weave: [",
      '        { id: "pci-quota-low", target: "route", aspect: { name: "quotaAspect", from: "./src/aspects.ts", args: [{ limit: 5 }] } },',
      '        { id: "pci-quota-high", target: "route", aspect: { name: "quotaAspect", from: "./src/aspects.ts", args: [{ limit: 50 }] } },',
      "      ],",
      "    },",
      "    {",
      '      id: "weave-only-fabric",',
      "      weave: [",
      '        { target: "command", aspect: { name: "cmdAudit", from: "./src/aspects.ts" } },',
      "      ],",
      "    },",
      "  ],",
      "});",
      "",
    ].join("\n");
    await writeFile(configFile, originalConfig, "utf8");

    // Resolve supacloud.config.ts cleanly even when rootDir points to <project>/src
    const preview = await applyDiagnosticFix(
      {
        type: "remove_fabric_weave_rule",
        targetFile: "supacloud.config.ts",
        fabricId: "pci-fabric",
        policyId: "pci-quota-high",
      },
      { rootDir: srcDir, dryRun: true },
    );
    expect(preview.changed).toBe(true);
    expect(preview.content).toContain('"pci-quota-low"');
    expect(preview.content).not.toContain('"pci-quota-high"');
    expect(await readFile(configFile, "utf8")).toBe(originalConfig);

    await expect(
      applyDiagnosticFix(
        {
          type: "remove_fabric_weave_rule",
          targetFile: "supacloud.config.ts",
          fabricId: "pci-fabric",
          policyId: "pci-quota-high",
        },
        { rootDir: srcDir, dryRun: false, expectedSourceHash: "stale-hash" },
      ),
    ).rejects.toThrow("Fix source changed since preview");

    await applyDiagnosticFix(
      {
        type: "remove_fabric_weave_rule",
        targetFile: "supacloud.config.ts",
        fabricId: "pci-fabric",
        policyId: "pci-quota-high",
      },
      { rootDir: srcDir, dryRun: false, expectedSourceHash: preview.sourceHash },
    );
    // Remove remaining weave rule on pci-fabric (which still has verify -> removes weave property only)
    await applyDiagnosticFix(
      {
        type: "remove_fabric_weave_rule",
        targetFile: "supacloud.config.ts",
        fabricId: "pci-fabric",
        policyId: "pci-quota-low",
      },
      { rootDir: srcDir, dryRun: false },
    );
    // Remove sole auto-indexed weave rule on weave-only-fabric (no verify -> removes fabric entry)
    await applyDiagnosticFix(
      {
        type: "remove_fabric_weave_rule",
        targetFile: "supacloud.config.ts",
        fabricId: "weave-only-fabric",
        policyId: "weave-only-fabric#0",
      },
      { rootDir: srcDir, dryRun: false },
    );
    const updatedConfig = await readFile(configFile, "utf8");
    expect(updatedConfig).toContain('"pci-fabric"');
    expect(updatedConfig).toContain("forbidImports");
    expect(updatedConfig).not.toContain("weave-only-fabric");
    expect(updatedConfig).not.toContain("weave:");

    // Colocated @Module({ fabric: defineModuleFabric(...) })
    const modFile = join(srcDir, "orders.module.ts");
    await writeFile(
      modFile,
      [
        'import { Module, defineModuleFabric } from "@supacloud/app";',
        "",
        "@Module({",
        '  name: "orders",',
        "  fabric: defineModuleFabric({",
        "    weave: [",
        '      { target: "route", aspect: { name: "a1", from: "./aspects" } },',
        "    ],",
        "  }),",
        "})",
        "export class OrdersModule {}",
        "",
      ].join("\n"),
      "utf8",
    );
    await applyDiagnosticFix(
      {
        type: "remove_fabric_weave_rule",
        targetFile: "orders.module.ts",
        fabricId: "module:orders",
        policyId: "module:orders#0",
        targetModule: "orders",
      },
      { rootDir: srcDir, dryRun: false },
    );
    const updatedMod = await readFile(modFile, "utf8");
    expect(updatedMod).not.toContain("fabric:");
    expect(updatedMod).toContain('name: "orders"');
  });

  test("remove_module_import previews and removes direct or forwardRef module imports for SC4037 repairs", async () => {
    const root = await makeTempRoot();
    const modFile = join(root, "marketing.module.ts");
    const original = [
      'import { Module, forwardRef } from "@supacloud/app";',
      'import { SharedModule } from "./shared.module";',
      'import { VaultModule } from "./vault.module";',
      "",
      "@Module({",
      '  name: "marketing",',
      "  imports: [SharedModule, forwardRef(() => VaultModule)],",
      "})",
      "export class MarketingModule {}",
      "",
    ].join("\n");
    await writeFile(modFile, original, "utf8");

    const fix = {
      type: "remove_module_import",
      targetFile: "marketing.module.ts",
      targetModule: "marketing",
      importedModule: "vault",
      importedSymbol: "VaultModule",
    } as const;

    const preview = await applyDiagnosticFix(fix, { rootDir: root, dryRun: true });
    expect(preview.changed).toBe(true);
    expect(preview.content).toContain("imports: [SharedModule]");
    expect(preview.content).not.toContain("forwardRef(() => VaultModule)");
    expect(await readFile(modFile, "utf8")).toBe(original);

    await applyDiagnosticFix(fix, {
      rootDir: root,
      dryRun: false,
      expectedSourceHash: preview.sourceHash,
    });
    expect(await readFile(modFile, "utf8")).toContain("imports: [SharedModule]");

    // Removing the last remaining import drops the empty imports property cleanly
    await applyDiagnosticFix(
      {
        type: "remove_module_import",
        targetFile: "marketing.module.ts",
        targetModule: "marketing",
        importedModule: "shared",
        importedSymbol: "SharedModule",
      },
      { rootDir: root, dryRun: false },
    );
    const emptied = await readFile(modFile, "utf8");
    expect(emptied).not.toContain("imports:");
    expect(emptied).toContain('name: "marketing"');
  });
});
