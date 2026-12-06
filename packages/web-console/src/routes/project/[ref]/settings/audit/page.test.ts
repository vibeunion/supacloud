import { describe, expect, test } from "bun:test";
import type { BunPlugin } from "bun";
import { JSDOM } from "jsdom";
import { compile, compileModule, preprocess } from "svelte/compiler";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  parseAuditExportList,
  parseAuditIntegrityPayload,
  parseAuditListPayload,
  parseGraphqlGovernance,
  parseProjectSecretsPayload,
} from "$lib/project-audit-vault";

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const pageSource = readFileSync(new URL("./+page.svelte", import.meta.url), "utf8");
const settingsLayoutSource = readFileSync(new URL("../+layout.svelte", import.meta.url), "utf8");

const auditCompilerPlugin: BunPlugin = {
  name: "audit-vault-dom-test",
  setup(builder) {
    builder.onResolve({ filter: /^(\$app\/state|svelte-i18n|svelte-sonner)$/ }, () => ({
      path: local("page.test-fixture.svelte.ts"),
    }));
    builder.onResolve({ filter: /^\$lib\// }, ({ path }) => ({
      path: local(`../../../../../lib/${path.slice(5)}.ts`),
    }));
    builder.onLoad({ filter: /\.svelte\.[jt]s$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      return {
        contents: compileModule(path.endsWith(".ts") ? new Bun.Transpiler({ loader: "ts" }).transformSync(source) : source, {
          filename: path,
          generate: "client",
        }).js.code,
        loader: "js",
      };
    });
    builder.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
      const source = await preprocess(await Bun.file(path).text(), vitePreprocess(), { filename: path });
      return {
        contents: compile(source.code, { filename: path, generate: "client", css: "injected" }).js.code,
        loader: "js",
      };
    });
  },
};

describe("settings Vault & Audit Center contracts", () => {
  test("wires audit tab in settings layout and real endpoints in page", () => {
    expect(settingsLayoutSource).toContain('id: "audit"');
    expect(settingsLayoutSource).toContain("ProjectSettings.tab_audit");
    expect(pageSource).toContain("/audit?");
    expect(pageSource).toContain("/audit/integrity");
    expect(pageSource).toContain("/audit/exports");
    expect(pageSource).toContain("/secrets");
  });

  test("decodes audit logs, integrity checkpoint, exports, secrets, and graphql governance safely", () => {
    const audit = parseAuditListPayload({
      items: [
        {
          id: "log-1",
          project_ref: "demo-app",
          event_type: "secrets.update",
          actor_id: "user-1",
          actor_type: "user",
          resource_type: "secret",
          resource_id: "API_KEY",
          details: { count: 1 },
          method: "POST",
          path: "/v1/projects/demo-app/secrets",
          status: 200,
          source: "management-api",
          request_id: "req-1",
          previous_hash: "0000",
          event_hash: "aaaa",
          chain_sequence: 1,
          created_at: "2026-12-06T00:00:00Z",
        },
      ],
      total: 1,
      next_cursor: "cursor-2",
    });
    expect(audit.items).toHaveLength(1);
    expect(audit.next_cursor).toBe("cursor-2");

    const integrity = parseAuditIntegrityPayload({
      status: "verified",
      consistent: true,
      reason: null,
      total_event_count: 10,
      verified_event_count: 10,
      checkpoint: {
        project_ref: "demo-app",
        last_event_id: "log-1",
        last_event_hash: "aaaa",
        event_count: 10,
        updated_at: "2026-12-06T00:00:00Z",
      },
    });
    expect(integrity.consistent).toBe(true);
    expect(integrity.status).toBe("verified");

    const exports = parseAuditExportList({
      items: [
        {
          id: "exp-1",
          project_ref: "demo-app",
          format: "jsonl",
          status: "completed",
          row_count: 10,
          checksum: "deadbeef",
          created_at: "2026-12-06T00:00:00Z",
        },
      ],
    });
    expect(exports[0]?.download_url).toBe("/v1/projects/demo-app/audit/exports/exp-1/download");

    const secrets = parseProjectSecretsPayload([{ name: "WEBHOOK_SECRET", value: "********" }]);
    expect(secrets).toEqual([{ name: "WEBHOOK_SECRET", value: "********" }]);

    const gov = parseGraphqlGovernance({ enabled: true, maxDepth: 8, maxComplexity: 250 });
    expect(gov).toEqual({
      enabled: true,
      persistedOnly: false,
      allowMutations: false,
      maxDepth: 8,
      maxFields: 200,
      maxComplexity: 250,
      maxPageSize: 1000,
    });
  });

  test("compiled Audit & Vault Svelte component handles filter submit, export, secret upsert/delete, and 403 alert in JSDOM", async () => {
    if (process.env.AUDIT_VAULT_DOM_TEST !== "1") {
      const child = Bun.spawn({
        cmd: [process.execPath, "test", fileURLToPath(import.meta.url)],
        env: { ...process.env, AUDIT_VAULT_DOM_TEST: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code, `${stdout}\n${stderr}`).toBe(0);
      return;
    }

    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      pretendToBeVisual: true,
      url: "http://localhost/",
    });
    const window = dom.window;
    Object.assign(globalThis, {
      window,
      document: window.document,
      navigator: window.navigator,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      HTMLButtonElement: window.HTMLButtonElement,
      HTMLMediaElement: window.HTMLMediaElement,
      Element: window.Element,
      Node: window.Node,
      Text: window.Text,
      Comment: window.Comment,
      Event: window.Event,
      CustomEvent: window.CustomEvent,
      MouseEvent: window.MouseEvent,
      getComputedStyle: window.getComputedStyle.bind(window),
      MutationObserver: window.MutationObserver,
      customElements: window.customElements,
      requestAnimationFrame: window.requestAnimationFrame.bind(window),
      cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    });

    const output = join(tmpdir(), `audit-vault-${crypto.randomUUID()}.mjs`);
    try {
      const result = await Bun.build({
        entrypoints: [local("page.test-entry.ts")],
        target: "browser",
        format: "esm",
        conditions: ["svelte", "browser"],
        external: ["node:assert"],
        plugins: [auditCompilerPlugin],
      });
      if (!result.success) throw new AggregateError(result.logs, "Audit Vault JSDOM build failed");
      await Bun.write(output, result.outputs[0]!);
      await import(pathToFileURL(output).href);
    } finally {
      await rm(output, { force: true });
      dom.window.close();
    }
  }, 30_000);
});
