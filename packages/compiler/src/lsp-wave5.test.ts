import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SupaCloudLanguageServer } from "./lsp";

describe("LSP Wave 5 ADE Divorce & Mechanized Falsification commands", () => {
  test("advertises previewAspectAde, previewAspectDivorce, and inspectFalsification and executes them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "supacloud-lsp-wave5-"));
    try {
      const srcDir = join(dir, "src");
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(
        join(srcDir, "runtime.ts"),
        [
          "export function Module(_options: unknown): ClassDecorator { return () => undefined; }",
          "export function Controller(_path: string, _options?: unknown): ClassDecorator { return () => undefined; }",
          "export function Post(_path: string, _options?: unknown): MethodDecorator { return () => undefined; }",
          "export function defineStaticAspect<T>(_meta: unknown, run: T): T { return run; }",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(dir, "supacloud.config.ts"),
        [
          "export default {",
          '  root: "src",',
          "  defaultAspects: {",
          '    route: [{ name: "auditAspect", from: "./src/audit.aspect" }],',
          "  },",
          "};",
        ].join("\n"),
        "utf8",
      );
      const aspectFile = join(srcDir, "audit.aspect.ts");
      writeFileSync(
        aspectFile,
        [
          'import { defineStaticAspect } from "./runtime";',
          'export const auditAspect = defineStaticAspect({ role: "telemetry", effectKind: "observer" }, async (_ctx: unknown, next: () => Promise<unknown>) => next());',
        ].join("\n"),
        "utf8",
      );
      const modFile = join(srcDir, "orders.module.ts");
      writeFileSync(
        modFile,
        [
          'import { Controller, Module, Post } from "./runtime";',
          '@Controller("/orders")',
          "export class OrdersController {",
          '  @Post("/")',
          "  createOrder() { return { ok: true }; }",
          "}",
          '@Module({ name: "orders", controllers: [OrdersController], providers: [] })',
          "export class OrdersModule {}",
        ].join("\n"),
        "utf8",
      );

      const server = new SupaCloudLanguageServer({ rootDir: srcDir });
      const initRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { rootPath: srcDir },
      });
      const commands = (
        (initRes?.result as { capabilities?: { executeCommandProvider?: { commands?: string[] } } })
          ?.capabilities?.executeCommandProvider?.commands ?? []
      );
      expect(commands).toEqual(
        expect.arrayContaining([
          "supacloud.previewAspectAde",
          "supacloud.previewAspectDivorce",
          "supacloud.inspectFalsification",
        ]),
      );

      const modUri = pathToFileURL(modFile).toString();
      const lensRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "textDocument/codeLens",
        params: { textDocument: { uri: modUri } },
      });
      const lensCommands = ((lensRes?.result as Array<{ command?: { command?: string } }>) ?? []).map(
        (item) => item.command?.command,
      );
      expect(lensCommands).toContain("supacloud.previewAspectAde");
      expect(lensCommands).toContain("supacloud.inspectFalsification");
      expect(lensCommands).toContain("supacloud.previewAspectDivorce");

      const falsifyRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "workspace/executeCommand",
        params: {
          command: "supacloud.inspectFalsification",
          arguments: [{ subject: "orders", uri: modUri }],
        },
      });
      const falsifyPayload = falsifyRes?.result as {
        ok: boolean;
        counterexampleCount: number;
        markdown: string;
      };
      expect(falsifyPayload.ok).toBe(false);
      expect(falsifyPayload.counterexampleCount).toBeGreaterThanOrEqual(1);
      expect(falsifyPayload.markdown).toContain("unprotected-mutating-route");

      const divorceRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "workspace/executeCommand",
        params: {
          command: "supacloud.previewAspectDivorce",
          arguments: [{ subject: "OrdersController", uri: modUri }],
        },
      });
      const divorcePayload = divorceRes?.result as {
        operationsMaterialized: number;
        changedFiles: string[];
        diff: string;
      };
      expect(divorcePayload.operationsMaterialized).toBe(1);
      expect(divorcePayload.changedFiles).toContain("src/orders.module.ts");
      expect(divorcePayload.diff).toContain("Static Aspect Divorce Preview");
      expect(divorcePayload.diff).toContain("aspects: [auditAspect]");

      await server.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
