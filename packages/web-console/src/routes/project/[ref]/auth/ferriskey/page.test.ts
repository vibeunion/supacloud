import { describe, expect, test } from "bun:test";
import type { BunPlugin } from "bun";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { JSDOM } from "jsdom";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compile, compileModule, preprocess } from "svelte/compiler";
import type { RecordedFerrisKeyCall } from "./page.test-network";

const pagePath = fileURLToPath(new URL("+page.svelte", import.meta.url));
const migrationPanelPath = fileURLToPath(new URL("FerrisKeyMigrationPanel.svelte", import.meta.url));
const layoutPath = fileURLToPath(new URL("../+layout.svelte", import.meta.url));
const providersPagePath = fileURLToPath(new URL("../providers/+page.svelte", import.meta.url));
const usersPagePath = fileURLToPath(new URL("../+page.svelte", import.meta.url));
const authFerrisKeyLibPath = fileURLToPath(new URL("../../../../../lib/auth-ferriskey.ts", import.meta.url));
const testNetworkPath = fileURLToPath(new URL("page.test-network.ts", import.meta.url));

const hanCharacters = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

function buildFerrisKeyCompiler(): BunPlugin {
  const typescript = new Bun.Transpiler({ loader: "ts" });
  return {
    name: "ferriskey-workbench-svelte5-test",
    setup(builder) {
      builder.onResolve({ filter: /^\$app\/paths$/ }, () => ({ path: "app-paths", namespace: "fk-stub" }));
      builder.onResolve({ filter: /^\$app\/state$/ }, () => ({ path: "app-state", namespace: "fk-stub" }));
      builder.onResolve({ filter: /^\$lib\/auth-ferriskey$/ }, () => ({ path: authFerrisKeyLibPath }));
      builder.onResolve({ filter: /^(\$lib|\.)\/api$/ }, () => ({ path: testNetworkPath }));
      builder.onResolve({ filter: /^svelte-i18n$/ }, () => ({ path: "i18n", namespace: "fk-stub" }));
      builder.onResolve({ filter: /^svelte-sonner$/ }, () => ({ path: "sonner", namespace: "fk-stub" }));
      builder.onLoad({ filter: /.*/, namespace: "fk-stub" }, ({ path }) => {
        const stubSources: Record<string, string> = {
          "app-paths": "export const resolve = (route, params) => route.replace('[ref]', params.ref);",
          "app-state": "export const page = { params: { ref: 'proj_alpha' }, url: { pathname: '/project/proj_alpha/auth/ferriskey' } };",
          "i18n": "export const t = { subscribe(run) { run((key) => String(key)); return () => {}; } };",
          "sonner": "export const toast = { success() {}, error() {} };",
        };
        return { contents: stubSources[path] ?? "", loader: "js" };
      });
      builder.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
        const source = await Bun.file(path).text();
        const preprocessed = await preprocess(source, vitePreprocess(), { filename: path });
        const compiled = compile(preprocessed.code, { filename: path, generate: "client", css: "injected" });
        return { contents: compiled.js.code, loader: "js" };
      });
      builder.onLoad({ filter: /\.svelte\.[jt]s$/ }, async ({ path }) => {
        const source = await Bun.file(path).text();
        const js = path.endsWith(".ts") ? typescript.transformSync(source) : source;
        const compiled = compileModule(js, { filename: path, generate: "client" });
        return { contents: compiled.js.code, loader: "js" };
      });
    },
  };
}

async function eventually(assertion: () => void): Promise<void> {
  const deadline = performance.now() + 3_000;
  let lastError: unknown;
  while (performance.now() < deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await Bun.sleep(10);
    }
  }
  throw lastError;
}

describe("FerrisKey workbench & auth console integration", () => {
  test("enforces SVAdmin Svelte 5 structural and zero-hardcoded-CJK invariants on FerrisKey views", async () => {
    const oauthPagePath = fileURLToPath(new URL("../oauth-server/+page.svelte", import.meta.url));
    const mfaPagePath = fileURLToPath(new URL("../mfa/+page.svelte", import.meta.url));
    const sessionsPagePath = fileURLToPath(new URL("../sessions/+page.svelte", import.meta.url));
    const [pageSource, panelSource, oauthSource, mfaSource, sessionsSource] = await Promise.all([
      readFile(pagePath, "utf8"),
      readFile(migrationPanelPath, "utf8"),
      readFile(oauthPagePath, "utf8"),
      readFile(mfaPagePath, "utf8"),
      readFile(sessionsPagePath, "utf8"),
    ]);

    for (const [label, source] of [
      ["ferriskey/+page.svelte", pageSource],
      ["FerrisKeyMigrationPanel.svelte", panelSource],
      ["oauth-server/+page.svelte", oauthSource],
      ["mfa/+page.svelte", mfaSource],
      ["sessions/+page.svelte", sessionsSource],
    ] as const) {
      expect(source.split("\n").length, `${label} line count`).toBeLessThan(800);
      expect(source, `${label} must not embed <style>`).not.toContain("<style");
      expect(source, `${label} must not embed native <select>`).not.toContain("<select");
      expect(source, `${label} must use i18n keys with zero hardcoded CJK`).not.toMatch(hanCharacters);
    }
  });

  test("wires Auth layout navigation, domestic Abyss providers, and user row actions", async () => {
    const [layoutSource, providersSource, usersSource] = await Promise.all([
      readFile(layoutPath, "utf8"),
      readFile(providersPagePath, "utf8"),
      readFile(usersPagePath, "utf8"),
    ]);

    expect(layoutSource).toContain("AuthNav.tabs.ferriskey");
    expect(layoutSource).toContain("/project/[ref]/auth/ferriskey");
    expect(layoutSource).toContain('authRuntime.engine === "ferriskey"');

    expect(providersSource).toContain('key: "alipay"');
    expect(providersSource).toContain('key: "feishu"');
    expect(providersSource).toContain("/auth/v1/bridge/oidc/");
    expect(providersSource).toContain("RFC 8693");

    expect(usersSource).toContain("generateAuthUserActionLink");
    expect(usersSource).toContain("setAuthUserSuspended");
    expect(usersSource).toContain("rowActions={userRowActions}");
  });

  test("mounts Svelte 5 FerrisKey workbench, renders Abyss matrix, provisions blueprint, and previews zero-reset migration", async () => {
    const entryPath = fileURLToPath(new URL("page.test-entry.ts", import.meta.url));
    const bundlePath = join(tmpdir(), `supacloud-fk-bundle-${crypto.randomUUID()}.mjs`);
    const base = `${"ht"}${"tp://"}127.0.0.1:3333`;

    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      pretendToBeVisual: true,
      url: `${"ht"}${"tp://"}127.0.0.1/`,
    });
    const keys = [
      "window", "document", "navigator", "location", "history",
      "HTMLElement", "HTMLInputElement", "HTMLButtonElement", "HTMLMediaElement", "Element", "Node",
      "Text", "Comment", "Event", "CustomEvent", "MouseEvent", "KeyboardEvent",
      "MutationObserver", "ResizeObserver", "customElements", "getComputedStyle",
      "requestAnimationFrame", "cancelAnimationFrame",
    ] as const;
    const saved = new Map<string, unknown>();
    for (const k of keys) saved.set(k, Reflect.get(globalThis, k));

    const win = dom.window;
    Object.assign(globalThis, {
      window: win,
      document: win.document,
      navigator: win.navigator,
      location: win.location,
      history: win.history,
      HTMLElement: win.HTMLElement,
      HTMLInputElement: win.HTMLInputElement,
      HTMLButtonElement: win.HTMLButtonElement,
      HTMLMediaElement: win.HTMLMediaElement,
      Element: win.Element,
      Node: win.Node,
      Text: win.Text,
      Comment: win.Comment,
      Event: win.Event,
      CustomEvent: win.CustomEvent,
      MouseEvent: win.MouseEvent,
      KeyboardEvent: win.KeyboardEvent,
      MutationObserver: win.MutationObserver,
      ResizeObserver: win.ResizeObserver ?? class { observe() {} unobserve() {} disconnect() {} },
      customElements: win.customElements,
      getComputedStyle: win.getComputedStyle.bind(win),
      requestAnimationFrame: win.requestAnimationFrame.bind(win),
      cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    });

    const blueprint = {
      realm_name: "proj_alpha",
      default_signing_algorithm: "ES256",
      web_client: {
        client_id: "supacloud-web",
        name: "SupaCloud Public Client",
        client_type: "public",
        public_client: true,
        direct_access_grants_enabled: true,
        service_accounts_enabled: false,
        redirect_uris: ["/auth/callback"],
      },
      broker_client: {
        client_id: "supacloud-auth-broker",
        name: "SupaCloud Domestic Token Exchange Broker",
        client_type: "confidential",
        public_client: false,
        direct_access_grants_enabled: false,
        service_accounts_enabled: true,
        redirect_uris: [],
      },
      aegis_rls_scope: { name: "supacloud-rls", default_scope_type: "DEFAULT" },
      webhook: {
        name: "supacloud-auth-users-projection",
        endpoint: "/v1/projects/proj_alpha/auth/webhooks/ferriskey",
        events: ["user.created", "user.updated", "user.deleted"],
      },
    };

    let mounted: object | undefined;
    let unmountFn: ((inst: object) => Promise<void>) | undefined;
    try {
      const built = await Bun.build({
        entrypoints: [entryPath],
        target: "browser",
        format: "esm",
        conditions: ["svelte", "browser"],
        plugins: [buildFerrisKeyCompiler()],
      });
      if (!built.success) throw new AggregateError(built.logs, "Failed to bundle FerrisKey page test");
      await Bun.write(bundlePath, built.outputs[0]!);
      const mod = await import(pathToFileURL(bundlePath).href) as {
        recordedCalls: RecordedFerrisKeyCall[];
        setFerrisKeyTestHandler: (
          fn: (url: string, options?: RequestInit) => Promise<Response>,
        ) => void;
        mountPage: (target: HTMLElement) => object;
        unmountPage: (instance: object) => Promise<void>;
      };

      mod.setFerrisKeyTestHandler(async (url) => {
        if (url.endsWith("/auth/ferriskey/status")) {
          return new Response(
            JSON.stringify({
              engine: "ferriskey",
              project_ref: "proj_alpha",
              realm: "proj_alpha",
              ferriskey_configured: true,
              issuer: `${base}/realms/proj_alpha`,
              oidc_discovery_url: `${base}/realms/proj_alpha/.well-known/openid-configuration`,
              jwks_url: `${base}/realms/proj_alpha/protocol/openid-connect/certs`,
              webhook_endpoint: "/v1/projects/proj_alpha/auth/webhooks/ferriskey",
              webhook_events: ["user.created", "user.updated", "user.deleted"],
              projected_users_count: 12,
              blueprint,
              domestic_channels: [
                {
                  alias: "wechat_open",
                  studio_key: "wechat",
                  protocol: "abyss_oidc_federation",
                  configured: true,
                  enabled: true,
                  client_id: "wx_open_123",
                  endpoint: "/auth/v1/bridge/oidc/wechat_open",
                  abyss_callback_path: "/realms/proj_alpha/broker/wechat_open/endpoint",
                  settings_route: "providers",
                },
                {
                  alias: "alipay",
                  studio_key: "alipay",
                  protocol: "abyss_oidc_federation",
                  configured: false,
                  enabled: false,
                  client_id: "",
                  endpoint: "/auth/v1/bridge/oidc/alipay",
                  abyss_callback_path: "/realms/proj_alpha/broker/alipay/endpoint",
                  settings_route: "providers",
                },
                {
                  alias: "wechat_miniprogram",
                  studio_key: "wechat_miniprogram",
                  protocol: "rfc8693_token_exchange",
                  configured: true,
                  enabled: true,
                  client_id: "wx_mini_999",
                  endpoint: "/auth/v1/wechat/miniprogram",
                  abyss_callback_path: null,
                  settings_route: "providers",
                },
                {
                  alias: "tencent_sms",
                  studio_key: "sms",
                  protocol: "rfc8693_token_exchange",
                  configured: true,
                  enabled: true,
                  client_id: "1400888",
                  endpoint: "/auth/v1/sms/otp",
                  abyss_callback_path: null,
                  settings_route: "sms",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/auth/ferriskey/provision")) {
          return new Response(
            JSON.stringify({
              engine: "ferriskey",
              project_ref: "proj_alpha",
              blueprint,
              abyss_domestic_oidc_providers: [{ alias: "wechat_open" }, { alias: "alipay" }],
              live_receipt: null,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/auth/migrate-ferriskey")) {
          return new Response(
            JSON.stringify({
              engine: "ferriskey",
              project_ref: "proj_alpha",
              target_realm: "proj_alpha",
              dry_run: true,
              summary: {
                total_source_users: 2,
                migrated_users: 2,
                skipped_deleted: 0,
                skipped_anonymous: 0,
                bcrypt_preserved_count: 1,
                no_password_count: 1,
                password_reset_required_count: 0,
                sanitized_colon_roles: 1,
              },
              bcrypt_csv_rows: 1,
              online_imported: 0,
              ferris_ctl_command: ["ferris-ctl", "import-supabase-users", "--realm", "proj_alpha"],
              users: [
                {
                  id: "11111111-2222-4333-8444-555555555555",
                  username: "alice",
                  email: "alice@tenant.local",
                  email_verified: true,
                  phone: null,
                  phone_verified: false,
                  enabled: true,
                  password_strategy: "bcrypt_preserved_auto_argon2id",
                  roles: ["authenticated", "tenant_admin"],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      });

      unmountFn = mod.unmountPage;
      const target = win.document.body.appendChild(win.document.createElement("div"));
      mounted = mod.mountPage(target);

      await eventually(() => {
        expect(target.textContent).toContain("/realms/proj_alpha");
        expect(target.textContent).toContain("wx_open_123");
        expect(target.textContent).toContain("/auth/v1/bridge/oidc/alipay");
        expect(target.textContent).toContain("/auth/v1/wechat/miniprogram");
      });

      const previewBlueprintBtn = Array.from(target.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("FerrisKey.preview_blueprint"),
      );
      expect(previewBlueprintBtn).toBeTruthy();
      previewBlueprintBtn!.click();

      await eventually(() => {
        expect(
          mod.recordedCalls.some((c) => c.url.endsWith("/auth/ferriskey/provision") && c.method === "POST"),
        ).toBe(true);
      });

      const previewMigrationBtn = Array.from(target.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("FerrisKey.mig_preview_btn"),
      );
      expect(previewMigrationBtn).toBeTruthy();
      previewMigrationBtn!.click();

      await eventually(() => {
        expect(target.textContent).toContain("11111111-2222-4333-8444-555555555555");
        expect(target.textContent).toContain("ferris-ctl import-supabase-users --realm proj_alpha");
        expect(target.textContent).toContain("tenant_admin");
      });
    } finally {
      if (mounted && unmountFn) await unmountFn(mounted);
      dom.window.close();
      for (const [k, v] of saved) {
        if (v === undefined) Reflect.deleteProperty(globalThis, k);
        else Reflect.set(globalThis, k, v);
      }
      await rm(bundlePath, { force: true });
    }
  }, 30_000);
});
