import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSupacloudConfig } from "./config";
import { compileProject, checkProject } from "./compile";
import { writeFixtureProject } from "./fixtures/helpers";
import { FIXTURE_TSCONFIG, RUNTIME_SOURCE } from "./fixtures/runtime-source";
import { validateGraph } from "./validate";
import type { ApplicationGraph, CommandExecutionCapabilities } from "./types";

function graph(transaction: "required" | "none" = "required"): ApplicationGraph {
  return {
    externalTokens: [],
    modules: [{
      name: "webhook", className: "WebhookModule", file: "webhook.module.ts", line: 1,
      imports: [], providers: [], controllers: [], queries: [], exports: [],
      commands: [{
        className: "UpdateWebhook", name: "webhook.update.v1", permission: "webhook.update",
        rpc: "update", audit: "webhook.updated", idempotency: "required", transaction,
      }],
    }],
  };
}

test("persistent command profile accepts database and external adapters with truthful boundaries", () => {
  for (const boundary of ["database", "external"] as const) {
    const capabilities: CommandExecutionCapabilities = {
      requirePersistentAdapters: true, permission: true,
      rpc: { update: { boundary, audit: true, idempotency: true, reconcile: boundary === "external", transaction: boundary === "database" } },
    };
    expect(validateGraph(graph(boundary === "database" ? "required" : "none"), { commandCapabilities: capabilities })
      .filter((item) => item.code.startsWith("command-"))).toEqual([]);
  }
});

test("compiler defaults require persistent command governance", async () => {
  const root = await mkdtemp(join(tmpdir(), "supacloud-default-governance-"));
  try {
    await writeFixtureProject(root, { "runtime.ts": RUNTIME_SOURCE, "command.ts": `
import { Module, Command } from "./runtime";
@Command({ name: "unsafe.run", permission: "unsafe:run" })
export class UnsafeCommand {}
@Module({ name: "unsafe", commands: [UnsafeCommand] })
export class UnsafeModule {}
` });
    const result = await compileProject({ rootDir: root, outDir: join(root, "generated") });
    expect(result.diagnostics.some((item) => item.code === "command-persistence-required")).toBe(true);
    expect(result.written).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("external effects cannot acquire transaction guarantees from metadata", () => {
  const diagnostics = validateGraph(graph(), { commandCapabilities: {
    rpc: { update: { boundary: "external", audit: true, idempotency: true, reconcile: true, transaction: false } },
  } });
  expect(diagnostics.some((item) => item.code === "command-external-transaction"
    && item.errorCode === "SC4021" && item.severity === "error")).toBe(true);
});

test("conditional command branches preserve independent adapters and governance", async () => {
  const root = await mkdtemp(join(tmpdir(), "supacloud-command-branches-"));
  try {
    await symlink(join(import.meta.dir, "../node_modules"), join(root, "node_modules"),
      process.platform === "win32" ? "junction" : "dir");
    await writeFixtureProject(root, { "runtime.ts": RUNTIME_SOURCE, "command.ts": `
import { Module, Command } from "./runtime";
@Command({
  name: "config.resource.save",
  permission: "config.save",
  branchesFallback: "command",
  transaction: "required",
  audit: "config.saved",
  idempotency: "required",
  branches: [
    { when: 'resource === "a"', rpc: "save_a", transaction: "required", audit: "config.a.saved", idempotency: "required", boundary: "database" },
    { when: 'resource === "b"', rpc: "save_b", transaction: "none", audit: "config.b.saved", idempotency: "required", boundary: "external" },
  ],
})
export class SaveConfig {}
@Module({ name: "config", commands: [SaveConfig] })
export class ConfigModule {}
` });
    const options = {
      rootDir: root, outDir: join(root, "generated"),
      commandCapabilities: {
        requirePersistentAdapters: true, permission: true, audit: true, transaction: true, idempotency: true,
        rpc: {
          save_a: { boundary: "database" as const, audit: true, transaction: true, idempotency: true },
          save_b: { boundary: "external" as const, audit: true, transaction: false, idempotency: true, reconcile: true },
        },
      },
    };
    const result = await compileProject(options);
    expect(result.diagnostics.filter((item) => item.severity === "error")).toEqual([]);
    expect(result.graph.modules[0]?.commands[0]?.branches).toEqual([
      expect.objectContaining({ when: 'resource === "a"', rpc: "save_a", transaction: "required" }),
      expect.objectContaining({ when: 'resource === "b"', rpc: "save_b", boundary: "external" }),
    ]);
    expect(result.graph.modules[0]?.commands[0]?.branchesFallback).toBe("command");
    const generated = await Bun.file(join(root, "generated/application.ts")).text();
    expect(generated).toContain('"rpc":"save_a"');
    expect(generated).toContain('"rpc":"save_b"');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("persistent profile rejects unproven adapters and weak command policy", () => {
  const diagnostics = validateGraph(graph(), { commandCapabilities: {
    requirePersistentAdapters: true, rpc: { update: { audit: true, idempotency: true, transaction: true } },
  } });
  expect(diagnostics.some((item) => item.code === "command-persistence-required"
    && item.errorCode === "SC4020")).toBe(true);
});

test("untrusted configuration rejects mistyped persistence capabilities", () => {
  for (const capabilities of [null, [], { requirePersistentAdapters: "true" },
    { rpc: [] }, { rpc: { update: { boundary: "external", transaction: true } } },
    { rpc: { update: { boundary: "magical" } } }, { rpc: { update: { idempotency: "yes" } } }]) {
    expect(() => Reflect.apply(defineSupacloudConfig, undefined, [{ commandCapabilities: capabilities }])).toThrow();
  }
});

test("a complete decorated module retains the persistent binding and refuses an unsafe external migration", async () => {
  const root = await mkdtemp(join(tmpdir(), "supacloud-webhook-migration-"));
  try {
    await symlink(join(import.meta.dir, "../node_modules"), join(root, "node_modules"),
      process.platform === "win32" ? "junction" : "dir");
    await writeFixtureProject(root, {
      "tsconfig.json": FIXTURE_TSCONFIG,
      "runtime.ts": RUNTIME_SOURCE,
      "webhook.ts": `
import { Module, Controller, Command, Post, Body } from "./runtime";
import { Type } from "typebox";
export const Input = Type.Object({ id: Type.String(), enabled: Type.Boolean() });
export const Receipt = Type.Object({ status: Type.Literal("confirmed"), result: Input });
@Command({ name: "webhook.update.v1", permission: "webhook.update", rpc: "webhookUpdate",
  transaction: "required", audit: "webhook.updated", idempotency: "required" })
export class UpdateWebhook {}
@Controller("/webhooks")
export class WebhookController {
  @Post("/update", { body: Input, responses: { 200: Receipt }, command: UpdateWebhook })
  update(@Body() input: unknown): never { throw new Error("Persistent adapter required"); }
}
@Module({ name: "webhook", controllers: [WebhookController], commands: [UpdateWebhook] })
export class WebhookModule {}
` });
    const options = {
      rootDir: root, outDir: join(root, "generated"), requireRouteContracts: true,
      commandCapabilities: {
        requirePersistentAdapters: true, permission: true,
        rpc: { webhookUpdate: { boundary: "database" as const, audit: true, transaction: true, idempotency: true, reconcile: false } },
      },
    };
    const compiled = await compileProject(options);
    expect(compiled.diagnostics.filter((item) => item.severity === "error")).toEqual([]);
    expect(compiled.graph.modules[0]?.controllers[0]?.routes[0]?.command).toBe("UpdateWebhook");
    const generated = await Bun.file(join(root, "generated/application.ts")).text();
    expect(generated).toContain('rpc: "webhookUpdate"');
    expect((await checkProject(options)).upToDate).toBe(true);
    const failed = await compileProject({
      ...options, commandCapabilities: {
        ...options.commandCapabilities,
        rpc: { webhookUpdate: { boundary: "external", audit: true, transaction: false, idempotency: true, reconcile: false } },
      },
    });
    expect(failed.written).toEqual([]);
    expect(failed.diagnostics).toContainEqual(expect.objectContaining({
      code: "command-external-transaction", severity: "error",
      suggestion: expect.stringContaining("reconciliation"),
    }));
    expect(await Bun.file(join(root, "generated/application.ts")).text()).toBe(generated);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);
