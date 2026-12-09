import { describe, expect, test } from "bun:test";
import {
  createSupaCloudClient,
  SupaCloudApiError,
  SupaCloudImagesClient,
  SupaCloudVideoClient,
} from "./index.js";

describe("SupaCloudImagesClient & SupaCloudVideoClient", () => {
  test("SupaCloudImagesClient builds URLs, renders objects (including 304), inspects info, and transforms bytes", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers }> = [];
    const client = new SupaCloudImagesClient({
      managementApiUrl: "https://api.example.com",
      storageBaseUrl: "https://proj1.api.example.com",
      projectRef: "proj1",
      apikey: "anon-key",
      getAccessToken: () => "jwt-img",
      transport: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({ url, method: init?.method ?? "GET", headers });
        if (url.includes("/render/image/info/")) {
          return new Response(
            JSON.stringify({ width: 1200, height: 800, format: "jpeg", has_alpha: false }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (headers.get("if-none-match") === '"img-etag-1"') {
          return new Response(null, { status: 304, headers: { ETag: '"img-etag-1"' } });
        }
        if (url.includes("/transform/bytes")) {
          return new Response(new Uint8Array([9, 8, 7]), {
            status: 200,
            headers: { "Content-Type": "image/avif", "X-Image-Engine": "supacloud-image/rust" },
          });
        }
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: {
            "Content-Type": "image/webp",
            ETag: '"img-etag-1"',
            "X-Cache": "HIT",
            "X-Image-Engine": "supacloud-image/rust",
          },
        });
      },
    });

    expect(
      client.getObjectRenderUrl("photos", "2026/a b.png", {
        maxWidth: 800,
        format: "webp",
        quality: 80,
        noUpscale: true,
        watermarkText: "CONFIDENTIAL",
      }),
    ).toBe(
      "https://proj1.api.example.com/storage/v1/render/image/authenticated/photos/2026/a%20b.png?maxWidth=800&quality=80&format=webp&no_upscale=true&wm_text=CONFIDENTIAL",
    );

    expect(client.getObjectInfoUrl("avatars", "hero.png", { access: "public" })).toBe(
      "https://proj1.api.example.com/storage/v1/render/image/info/public/avatars/hero.png",
    );

    const rendered = await client.renderObject("photos", "hero.png", { maxWidth: 640, format: "webp" });
    expect(rendered.status).toBe(200);
    expect(rendered.notModified).toBe(false);
    expect(rendered.contentType).toBe("image/webp");
    expect(rendered.cacheStatus).toBe("HIT");
    expect(rendered.bytes).toEqual(new Uint8Array([1, 2, 3]));

    const notModified = await client.renderObject("photos", "hero.png", {
      maxWidth: 640,
      format: "webp",
      ifNoneMatch: '"img-etag-1"',
    });
    expect(notModified.status).toBe(304);
    expect(notModified.notModified).toBe(true);

    const info = await client.getObjectInfo("avatars", "hero.png", { access: "public" });
    expect(info).toEqual({ width: 1200, height: 800, format: "jpeg", has_alpha: false });
    expect(calls[2]?.headers.get("authorization")).toBeNull();

    const converted = await client.transformBytes(new Uint8Array([4, 5, 6]), "image/png", {
      format: "avif",
      quality: 75,
    });
    expect(converted.contentType).toBe("image/avif");
    expect(converted.bytes).toEqual(new Uint8Array([9, 8, 7]));
    expect(calls[3]?.headers.get("content-type")).toBe("image/png");
  });

  test("SupaCloudVideoClient inspects metadata, renders frames with X-Video headers, handles 304 and batch frames", async () => {
    const f1 = new Uint8Array([11, 12, 13]);
    const f2 = new Uint8Array([21, 22, 23, 24]);
    const calls: Array<{ url: string; headers: Headers }> = [];

    const client = new SupaCloudVideoClient({
      managementApiUrl: "https://api.example.com",
      storageBaseUrl: "https://proj1.api.example.com",
      projectRef: "proj1",
      getAccessToken: () => "jwt-vid",
      transport: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({ url, headers });
        if (url.includes("/render/video/meta/") || url.endsWith("/transform/video/meta")) {
          return new Response(
            JSON.stringify({ width: 1920, height: 1080, duration: 12.5, codec: "h264", format: "mp4" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/transform/video/frames")) {
          return new Response(
            JSON.stringify({
              duration: 12.5,
              width: 1920,
              height: 1080,
              content_type: "image/webp",
              frames: [
                {
                  second: 0,
                  content_type: "image/webp",
                  byte_length: f1.byteLength,
                  data_base64: Buffer.from(f1).toString("base64"),
                },
                {
                  second: 2.5,
                  content_type: "image/webp",
                  byte_length: f2.byteLength,
                  data_base64: Buffer.from(f2).toString("base64"),
                },
              ],
            }),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "X-Video-Duration": "12.5",
                "X-Video-Width": "1920",
                "X-Video-Height": "1080",
              },
            },
          );
        }
        if (headers.get("if-none-match") === '"vid-etag"') {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: '"vid-etag"',
              "X-Video-Duration": "12.5",
              "X-Video-Width": "1920",
              "X-Video-Height": "1080",
            },
          });
        }
        return new Response(f1, {
          status: 200,
          headers: {
            "Content-Type": "image/webp",
            ETag: '"vid-etag"',
            "X-Cache": "MISS",
            "X-Video-Duration": "12.5",
            "X-Video-Width": "1920",
            "X-Video-Height": "1080",
            "X-Image-Engine": "supacloud-image/rust",
          },
        });
      },
    });

    expect(
      client.getSignedFrameUrl("videos", "intro.mp4", "tok_v", 1900000100, {
        second: 2,
        format: "webp",
        maxWidth: 480,
      }),
    ).toBe(
      "https://proj1.api.example.com/storage/v1/render/video/frame/sign/videos/intro.mp4?second=2&format=webp&maxWidth=480&token=tok_v&expiresAt=1900000100",
    );

    const objMeta = await client.getObjectMeta("videos", "intro.mp4");
    expect(objMeta).toEqual({ width: 1920, height: 1080, duration: 12.5, codec: "h264", format: "mp4" });

    const frame = await client.renderObjectFrame("videos", "intro.mp4", { second: 1.5, maxWidth: 640 });
    expect(frame.duration).toBe(12.5);
    expect(frame.width).toBe(1920);
    expect(frame.height).toBe(1080);
    expect(frame.bytes).toEqual(f1);

    const cached304 = await client.renderObjectFrame("videos", "intro.mp4", {
      second: 1.5,
      maxWidth: 640,
      ifNoneMatch: '"vid-etag"',
    });
    expect(cached304.notModified).toBe(true);
    expect(cached304.duration).toBe(12.5);

    const batch = await client.extractBytesFrames(new Uint8Array([0, 0, 0, 24]), [0, 2.5], {
      maxWidth: 320,
      format: "webp",
    });
    expect(batch.duration).toBe(12.5);
    expect(batch.frames.map((f) => f.second)).toEqual([0, 2.5]);
    expect(batch.frames[0]?.bytes).toEqual(f1);
    expect(batch.frames[1]?.bytes).toEqual(f2);
  });

  test("createSupaCloudClient exposes client.images and client.video and surfaces SupaCloudApiError", async () => {
    const fakeSupabase = {
      supabaseUrl: "https://proj1.api.example.com",
      supabaseKey: "service-role-secret",
      auth: { getSession: async () => ({ data: { session: { access_token: "tok" } } }) },
      from: () => ({}),
      rpc: async () => ({ data: null, error: null }),
      channel: () => ({}),
      functions: { invoke: async () => ({ data: null, error: null }) },
    };
    const client = createSupaCloudClient({
      supabase: fakeSupabase as never,
      managementApiUrl: "https://mgmt.example.com",
      projectRef: "proj1",
    });

    expect(client.images).toBeInstanceOf(SupaCloudImagesClient);
    expect(client.video).toBeInstanceOf(SupaCloudVideoClient);

    await expect(
      client.video.extractBytesFrame(new Uint8Array([1, 2, 3]), {
        transport: async () =>
          new Response(JSON.stringify({ message: "Video codec unsupported" }), { status: 415 }),
      }),
    ).rejects.toThrow(SupaCloudApiError);
  });

  test("creates signed URLs for images, single video frames, and scoped multi-second video scrubbing", async () => {
    const imageClient = new SupaCloudImagesClient({
      managementApiUrl: "https://api.example.com",
      storageBaseUrl: "https://proj1.api.example.com",
      projectRef: "proj1",
      getAccessToken: () => "jwt-img",
      transport: async () =>
        new Response(JSON.stringify({
          signedURL: "/render/image/sign/photos/a.png?token=img_tok&expiresAt=1900000300&maxWidth=800&format=webp",
        }), { status: 200, headers: { "Content-Type": "application/json" } }),
    });
    const imgSigned = await imageClient.createSignedRenderUrl("photos", "a.png", 60, {
      maxWidth: 800,
      format: "webp",
    });
    expect(imgSigned.signedUrl).toBe(
      "https://proj1.api.example.com/storage/v1/render/image/sign/photos/a.png?token=img_tok&expiresAt=1900000300&maxWidth=800&format=webp",
    );

    const videoClient = new SupaCloudVideoClient({
      managementApiUrl: "https://api.example.com",
      storageBaseUrl: "https://proj1.api.example.com",
      projectRef: "proj1",
      getAccessToken: () => "jwt-vid",
      transport: async () =>
        new Response(JSON.stringify({
          signedURL: "/render/video/frame/sign/videos/clip.mp4?token=vid_tok&expiresAt=1900000400&scope=video&format=webp&maxWidth=640",
        }), { status: 200, headers: { "Content-Type": "application/json" } }),
    });
    const scoped = await videoClient.createSignedVideoUrls("videos", "clip.mp4", 120, {
      format: "webp",
      maxWidth: 640,
    });
    expect(scoped.token).toBe("vid_tok");
    expect(scoped.getFrameUrl(4.5)).toBe(
      "https://proj1.api.example.com/storage/v1/render/video/frame/sign/videos/clip.mp4?second=4.5&format=webp&maxWidth=640&token=vid_tok&expiresAt=1900000400&scope=video",
    );
    expect(scoped.getMetaUrl()).toBe(
      "https://proj1.api.example.com/storage/v1/render/video/meta/sign/videos/clip.mp4?format=webp&maxWidth=640&token=vid_tok&expiresAt=1900000400&scope=video",
    );
  });
});
