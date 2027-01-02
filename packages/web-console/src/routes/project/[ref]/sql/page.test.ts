import { expect, test } from "bun:test";
import type { BunPlugin } from "bun";
import { JSDOM } from "jsdom";
import { compile, compileModule, preprocess } from "svelte/compiler";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const localFile = (path: string) => fileURLToPath(new URL(path, import.meta.url));
function compiler(): BunPlugin {
  const typescript = new Bun.Transpiler({ loader: "ts" });
  return {
    name: "sql-editor-tests",
    setup(builder) {
      builder.onResolve({ filter: /^\$app\/state$|^\$lib\/api$|^svelte-sonner$/ }, () => ({
        path: localFile("page.test-fixture.svelte.ts"),
      }));
      builder.onResolve({ filter: /^\$lib\// }, ({ path }) => {
        const relative = path.slice("$lib/".length);
        const filename = /\.svelte(?:\.[jt]s)?$/.test(relative) ? relative : `${relative}.ts`;
        return { path: localFile(`../../../../lib/${filename}`) };
      });
      builder.onResolve({ filter: /^svelte-i18n$/ }, () => ({ path: "i18n", namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: "export const t = { subscribe(run) { run(key => key); return () => {}; } };", loader: "js",
      }));
      builder.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
        const source = await preprocess(await Bun.file(path).text(), vitePreprocess(), { filename: path });
        return { contents: compile(source.code, { filename: path, generate: "client", css: "injected" }).js.code, loader: "js" };
      });
      builder.onLoad({ filter: /\.svelte\.[jt]s$/ }, async ({ path }) => {
        const source = await Bun.file(path).text();
        return {
          contents: compileModule(path.endsWith(".ts") ? typescript.transformSync(source) : source, { filename: path, generate: "client" }).js.code,
          loader: "js",
        };
      });
    },
  };
}

test("SQL editor isolates projects, validates responses and survives unavailable storage", async () => {
  if (process.env.SUPACLOUD_SQL_EDITOR_TEST !== "1") {
    const child = Bun.spawn({
      cmd: [process.execPath, "test", fileURLToPath(import.meta.url)],
      env: { ...process.env, SUPACLOUD_SQL_EDITOR_TEST: "1" },
      stdout: "pipe", stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
    return;
  }
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
  const window = dom.window;
  Object.assign(globalThis, {
    window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
    HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLButtonElement: window.HTMLButtonElement,
    HTMLSelectElement: window.HTMLSelectElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, Element: window.Element, Node: window.Node, Text: window.Text, Comment: window.Comment,
    Event: window.Event, CustomEvent: window.CustomEvent, MouseEvent: window.MouseEvent,
    getComputedStyle: window.getComputedStyle.bind(window), MutationObserver: window.MutationObserver,
    customElements: window.customElements,
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  });
  const bundlePath = join(tmpdir(), `supacloud-sql-editor-${crypto.randomUUID()}.mjs`);
  try {
    const result = await Bun.build({
      entrypoints: [localFile("page.test-entry.ts")],
      target: "browser", format: "esm", conditions: ["svelte", "browser"], external: ["node:assert", "monaco-editor"],
      plugins: [compiler()],
    });
    if (!result.success) throw new AggregateError(result.logs, "SQL fixture build failed");
    const output = result.outputs[0];
    if (!output) throw new Error("Missing SQL fixture bundle");
    await Bun.write(bundlePath, output);
    await import(pathToFileURL(bundlePath).href);
  } finally {
    await rm(bundlePath, { force: true });
    dom.window.close();
  }
}, 60_000);
