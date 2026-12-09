import { describe, expect, test } from "bun:test";
import type { SupabaseClient } from "./supabase-types.js";
import {
  SupaCloudDocumentsClient,
  SupaCloudMediaPipelineClient,
  SupaCloudSearchClient,
  createSupaCloudClient,
} from "./index.js";

function makeMinimalSupabase(): SupabaseClient {
  return {
    auth: {
      getSession: async () => ({ data: { session: { access_token: "user-jwt" } } }),
    },
    functions: {
      invoke: async () => ({ data: null, error: null }),
    },
    rpc: async () => ({ data: null, error: null }),
  } as unknown as SupabaseClient;
}

describe("supacloud-js Stage 3 clients", () => {
  test("createSupaCloudClient attaches documents, media, and search clients", () => {
    const client = createSupaCloudClient({
      supabase: makeMinimalSupabase(),
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-3",
    });
    expect(client.documents).toBeInstanceOf(SupaCloudDocumentsClient);
    expect(client.media).toBeInstanceOf(SupaCloudMediaPipelineClient);
    expect(client.search).toBeInstanceOf(SupaCloudSearchClient);
  });

  test("documents, media, and search clients send proper capability headers and payloads", async () => {
    const calls: Array<{ url: string; cap: string | null; method: string }> = [];
    const transport = async (url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(url),
        cap: headers.get("x-supacloud-capability"),
        method: init?.method ?? "GET",
      });
      if (String(url).endsWith("/documents/render")) {
        return new Response("%PDF-1.4\n", { headers: { "content-type": "application/pdf" } });
      }
      return Response.json({ ok: true, results: [] });
    };

    const docs = new SupaCloudDocumentsClient({
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-3",
      capabilityToken: "cap-doc",
      transport,
    });
    const pdfRes = await docs.render({ format: "markdown", source: "# Hi" });
    expect(pdfRes.headers.get("content-type")).toBe("application/pdf");

    const media = new SupaCloudMediaPipelineClient({
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-3",
      capabilityToken: "cap-media",
      transport,
    });
    await media.submitJob({ bucket: "uploads", path: "a.png", process_immediately: true });

    const search = new SupaCloudSearchClient({
      managementApiUrl: "https://api.supacloud.local",
      projectRef: "proj-3",
      capabilityToken: "cap-search",
      transport,
    });
    await search.query("articles", { query: "hello", mode: "hybrid" });

    expect(calls).toEqual([
      {
        url: "https://api.supacloud.local/v1/projects/proj-3/documents/render",
        cap: "cap-doc",
        method: "POST",
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-3/media-pipeline/jobs",
        cap: "cap-media",
        method: "POST",
      },
      {
        url: "https://api.supacloud.local/v1/projects/proj-3/search/collections/articles/query",
        cap: "cap-search",
        method: "POST",
      },
    ]);
  });
});
