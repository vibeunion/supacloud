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
});
