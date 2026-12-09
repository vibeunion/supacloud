import { describe, expect, test } from "bun:test";
import type { Project } from "../../src/db";
import { createProjectContentRoutes } from "../../src/routes/project-content";
import {
  ContentExtractService,
  contentExtractInternals,
} from "../../src/services/content-extract.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(ref = "proj-content"): Project {
  return {
    id: "proj-content-1",
    ref,
    organization_id: null,
    name: "Content Project",
    db_name: "supa_content",
    db_user: "supa_content",
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: {},
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("content extract & OG card service", () => {
  test("extractHtmlContent strips scripts/nav, resolves relative links, and outputs Markdown", () => {
    const html = `
      <html>
        <head>
          <title>Page Title</title>
          <meta property="og:title" content="SupaCloud Guide &amp; Docs" />
          <meta name="description" content="Platform primitives overview" />
          <meta property="og:image" content="/assets/hero.png" />
          <link rel="canonical" href="/docs/guide" />
        </head>
        <body>
          <nav><a href="/login">Sign in</a></nav>
          <script>window.__SECRET__ = "leaked";</script>
          <main>
            <h1>Getting Started</h1>
            <p>Read the <a href="/docs/sdk">SDK docs</a> or run <code>bun test</code>.</p>
            <pre>console.log("ok")</pre>
          </main>
        </body>
      </html>
    `;
    const res = contentExtractInternals.extractHtmlContent(html, "https://supacloud.example/posts/1");
    expect(res.title).toBe("SupaCloud Guide & Docs");
    expect(res.description).toBe("Platform primitives overview");
    expect(res.canonical_url).toBe("https://supacloud.example/docs/guide");
    expect(res.og_image).toBe("https://supacloud.example/assets/hero.png");
    expect(res.markdown).toContain("# Getting Started");
    expect(res.markdown).toContain("[SDK docs](https://supacloud.example/docs/sdk)");
    expect(res.markdown).toContain("`bun test`");
    expect(res.markdown).not.toContain("__SECRET__");
    expect(res.markdown).not.toContain("Sign in");
  });

  test("extractUrlToMarkdown uses egressFetch and forwards accept header", async () => {
    const calls: Array<{ projectRef: string; url: string; accept: string | null }> = [];
    const service = new ContentExtractService({
      findProject: async (ref) => makeProject(ref),
      egressFetch: async (projectRef, url, init) => {
        calls.push({ projectRef, url, accept: new Headers(init.headers).get("accept") });
        return new Response("<html><head><title>Fetched</title></head><body><p>Hello world</p></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });

    const out = await service.extractUrlToMarkdown("proj-content", {
      url: "https://example.com/article",
    });
    expect(calls).toEqual([
      {
        projectRef: "proj-content",
        url: "https://example.com/article",
        accept: "text/html, text/markdown, text/plain;q=0.9",
      },
    ]);
    expect(out.title).toBe("Fetched");
    expect(out.markdown).toContain("Hello world");
  });

  test("renderOgCard generates escaped SVG, supports PNG rasterization and storage upload", async () => {
    const uploaded: Array<{ bucket: string; path: string; size: number }> = [];
    const service = new ContentExtractService({
      findProject: async (ref) => makeProject(ref),
      rasterizeSvg: async (svgBytes, format) => {
        expect(format).toBe("png");
        expect(new TextDecoder().decode(svgBytes)).toContain("<svg");
        return new Uint8Array([137, 80, 78, 71]);
      },
      uploadToStorage: async (_ref, bucket, path, body) => {
        uploaded.push({ bucket, path, size: body.length });
        return true;
      },
    });

    const svgRes = await service.renderOgCard("proj-content", {
      title: "Launch <Week> & Beyond",
      badge: "NEW",
      footer: "supacloud.dev",
      theme: "gradient",
    });
    const svgText = new TextDecoder().decode(svgRes.body);
    expect(svgRes.format).toBe("svg");
    expect(svgRes.content_type).toBe("image/svg+xml; charset=utf-8");
    expect(svgText).toContain("Launch &lt;Week&gt; &amp; Beyond");
    expect(svgText).toContain("NEW");

    const pngRes = await service.renderOgCard("proj-content", {
      title: "Social Card",
      format: "png",
      save_to_storage: { bucket: "assets", path: "og/social.png" },
    });
    expect(pngRes.format).toBe("png");
    expect(pngRes.storage).toEqual({ bucket: "assets", path: "og/social.png", uploaded: true });
    expect(uploaded).toEqual([{ bucket: "assets", path: "og/social.png", size: 4 }]);
  });

  test("project-content routes accept scoped capability tokens", async () => {
    const secret = "content-cap-secret";
    const service = new ContentExtractService({
      findProject: async (ref) => makeProject(ref),
      egressFetch: async () =>
        new Response("<html><body><h1>Edge</h1></body></html>", {
          headers: { "content-type": "text/html" },
        }),
    });

    const app = createProjectContentRoutes({
      service,
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "unauthorized" } }),
    });

    const denied = await app.handle(
      new Request("http://localhost/v1/projects/proj-content/content/og-card", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "No auth" }),
      }),
    );
    expect(denied.status).toBe(401);

    const token = createPlatformCapability(secret, {
      projectRef: "proj-content",
      subject: "fn-content",
      scopes: ["content"],
      ttlMs: 60_000,
    });

    const ogRes = await app.handle(
      new Request("http://localhost/v1/projects/proj-content/content/og-card", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-supacloud-capability": token,
        },
        body: JSON.stringify({ title: "Authorized Card", response_mode: "json" }),
      }),
    );
    expect(ogRes.status).toBe(200);
    const ogJson = (await ogRes.json()) as { format: string; content_base64: string };
    expect(ogJson.format).toBe("svg");
    expect(Buffer.from(ogJson.content_base64, "base64").toString("utf8")).toContain("Authorized Card");
  });
});
