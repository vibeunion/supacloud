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
    name: "hosting-environment-tests",
    setup(builder) {
      builder.onResolve({ filter: /^\$app\/state$/ }, () => ({ path: localFile("env.test-fixture.svelte.ts") }));
      builder.onResolve({ filter: /^\$lib\// },
        ({ path }) => ({ path: localFile(`../../../../../lib/${path.slice("$lib/".length)}.ts`) }));
      builder.onResolve({ filter: /^svelte-i18n$/ }, () => ({ path: "svelte-i18n", namespace: "i18n-zh" }));
      builder.onLoad({ filter: /.*/, namespace: "i18n-zh" }, async () => {
        const dict = await Bun.file(localFile("../../../../../lib/i18n/locales/zh.json")).text();
        return {
          contents: `const dict = ${dict};
function lookup(key, options) {
  let cur = dict;
  for (const part of String(key).split(".")) {
    if (!cur || typeof cur !== "object" || !(part in cur)) return String(key);
    cur = cur[part];
  }
  if (typeof cur !== "string") return String(key);
  const values = options && options.values;
  return values ? cur.replace(/\\{([a-zA-Z0-9_]+)\\}/g, (_, k) => k in values ? String(values[k]) : "{" + k + "}") : cur;
}
export const t = { subscribe(run) { run(lookup); return () => {}; } };`,
          loader: "js",
        };
      });
      builder.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
        const source = await preprocess(await Bun.file(path).text(), vitePreprocess(), { filename: path });
        return { contents: compile(source.code, { filename: path, generate: "client", css: "injected" }).js.code, loader: "js" };
      });
      builder.onLoad({ filter: /\.svelte\.[jt]s$/ }, async ({ path }) => ({
        contents: compileModule(typescript.transformSync(await Bun.file(path).text()),
          { filename: path, generate: "client" }).js.code, loader: "js",
      }));
    },
  };
}
test("compiled hosting forms bind configuration snapshots, environment revisions, and A-B-A completion", async () => {
  if (process.env.SUPACLOUD_HOSTING_ENV_TEST !== "1") {
    const child = Bun.spawn({
      cmd: [process.execPath, "test", fileURLToPath(import.meta.url)],
      env: { ...process.env, SUPACLOUD_HOSTING_ENV_TEST: "1" }, stdout: "pipe", stderr: "pipe",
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
    window, document: window.document, navigator: window.navigator,
    HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLButtonElement: window.HTMLButtonElement,
    Element: window.Element, Node: window.Node, Text: window.Text, Comment: window.Comment,
    Event: window.Event, CustomEvent: window.CustomEvent, MouseEvent: window.MouseEvent,
    getComputedStyle: window.getComputedStyle.bind(window), MutationObserver: window.MutationObserver,
    customElements: window.customElements,
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  });
  const bundlePath = join(tmpdir(), `supacloud-hosting-env-${crypto.randomUUID()}.mjs`);
  try {
    const result = await Bun.build({
      entrypoints: [localFile("env.test-entry.ts")], target: "browser", format: "esm",
      conditions: ["svelte", "browser"], external: ["node:assert"], plugins: [compiler()],
    });
    if (!result.success) throw new AggregateError(result.logs, "Hosting environment fixture build failed");
    const output = result.outputs[0];
    if (!output) throw new Error("Missing hosting environment bundle");
    await Bun.write(bundlePath, output);
    await import(pathToFileURL(bundlePath).href);
  } finally {
    await rm(bundlePath, { force: true });
    dom.window.close();
  }
}, 30_000);
