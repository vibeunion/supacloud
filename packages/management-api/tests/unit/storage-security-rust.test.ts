import { describe, expect, it } from "bun:test";
import {
  validateUploadSecurityWithRust,
} from "../../src/services/storage-security.service";
import {
  StorageSecurityRustService,
  type StorageMediaInspectionReport,
} from "../../src/services/storage-security-rust.service";

const TOKEN = "t".repeat(32);

function fakeClient(report: StorageMediaInspectionReport | Error) {
  return {
    isConfigured: () => true,
    async inspectMedia() {
      if (report instanceof Error) throw report;
      return report;
    },
  };
}

describe("StorageSecurityRustService", () => {
  it("calls the data-gateway internal storage security endpoints", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(
        JSON.stringify({ valid: true, etag: '"abcd1234-2"', detected_mime: "image/png", risk: "safe", reasons: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const client = new StorageSecurityRustService({
      baseUrl: "http://127.0.0.1:9112",
      internalToken: TOKEN,
      timeoutMs: 1000,
      fetchImpl,
    });

    await expect(client.validateKey({ bucket: "assets", objectKey: "a/b.png" })).resolves.toBe(true);
    await expect(client.multipartEtag([{ partNumber: 1, etag: '"aaa"', sizeBytes: 5 }])).resolves.toBe('"abcd1234-2"');
    await expect(client.inspectMedia("image/png", new Uint8Array([137, 80, 78, 71]))).resolves.toEqual({
      detected_mime: "image/png",
      risk: "safe",
      reasons: [],
    });

    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/internal/v1/storage/security/validate-key",
      "/internal/v1/storage/security/multipart/etag",
      "/internal/v1/storage/security/media/inspect",
    ]);
    expect(new Headers(calls[0]!.init.headers).get("x-supacloud-internal-auth")).toBe(TOKEN);
    expect(JSON.parse(String(calls[2]!.init.body))).toMatchObject({
      declared_mime: "image/png",
      sample_base64: "iVBORw==",
    });
  });

  it("returns valid:false for a rejected SigV4 signature", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({ valid: false, access_key_id: "AKIA", region: "us-east-1", service: "s3", date: "20261220" }),
        { status: 403, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    const client = new StorageSecurityRustService({
      baseUrl: "http://127.0.0.1:9112",
      internalToken: TOKEN,
      timeoutMs: 1000,
      fetchImpl,
    });
    await expect(
      client.verifySigV4({ authorization: "AWS4-HMAC-SHA256 ...", secretKey: "secret", stringToSign: "sts" }),
    ).resolves.toEqual({ valid: false, access_key_id: "AKIA", region: "us-east-1", service: "s3", date: "20261220" });
  });

  it("surfaces upstream validation failures", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ valid: false, error: "invalid_object_key" }), { status: 400 })) as typeof fetch;
    const client = new StorageSecurityRustService({
      baseUrl: "http://127.0.0.1:9112",
      internalToken: TOKEN,
      timeoutMs: 1000,
      fetchImpl,
    });
    await expect(client.validateKey({ objectKey: "../secret" })).rejects.toMatchObject({
      status: 400,
      code: "invalid_object_key",
    });
  });
});

describe("validateUploadSecurityWithRust", () => {
  it("normalizes blocked executable reports", async () => {
    const result = await validateUploadSecurityWithRust(
      new Uint8Array([0x7f, 0x45, 0x4c, 0x46]),
      "image/png",
      {},
      fakeClient({
        detected_mime: "application/x-elf",
        risk: "blocked",
        reasons: ["executable_binary_blocked"],
      }),
    );
    expect(result.safe).toBe(false);
    expect(result.code).toBe("dangerous_executable_upload");
    expect(result.detected).toEqual({
      mime: "application/x-elf",
      ext: "elf",
      category: "executable",
      dangerous: true,
    });
  });

  it("honors strictMagicBytes and blockSvgScripts options", async () => {
    const mismatch = { detected_mime: "image/png", risk: "warning" as const, reasons: ["declared_mime_mismatch"] };
    const strict = await validateUploadSecurityWithRust(new Uint8Array([137, 80]), "application/pdf", {}, fakeClient(mismatch));
    expect(strict.safe).toBe(false);
    expect(strict.code).toBe("magic_mime_mismatch");

    const relaxed = await validateUploadSecurityWithRust(
      new Uint8Array([137, 80]),
      "application/pdf",
      { strictMagicBytes: false },
      fakeClient(mismatch),
    );
    expect(relaxed.safe).toBe(true);

    const svgReport = {
      detected_mime: "image/svg+xml",
      risk: "blocked" as const,
      reasons: ["svg_active_content_blocked"],
    };
    const svgBlocked = await validateUploadSecurityWithRust(new Uint8Array([60, 115]), "image/svg+xml", {}, fakeClient(svgReport));
    expect(svgBlocked.safe).toBe(false);
    expect(svgBlocked.code).toBe("svg_active_script_blocked");

    const svgRelaxed = await validateUploadSecurityWithRust(
      new Uint8Array([60, 115]),
      "image/svg+xml",
      { blockSvgScripts: false },
      fakeClient(svgReport),
    );
    expect(svgRelaxed.safe).toBe(true);
  });

  it("blocks wasm masquerading as an image while allowing declared wasm", async () => {
    const wasmReport = {
      detected_mime: "application/wasm",
      risk: "blocked" as const,
      reasons: ["executable_binary_blocked"],
    };
    const spoofed = await validateUploadSecurityWithRust(
      new Uint8Array([0, 0x61, 0x73, 0x6d]),
      "image/png",
      {},
      fakeClient(wasmReport),
    );
    expect(spoofed.safe).toBe(false);
    expect(spoofed.code).toBe("dangerous_executable_upload");

    const declared = await validateUploadSecurityWithRust(
      new Uint8Array([0, 0x61, 0x73, 0x6d]),
      "application/wasm",
      {},
      fakeClient(wasmReport),
    );
    expect(declared.safe).toBe(true);
  });

  it("still enforces strict magic when active SVG blocking is disabled", async () => {
    const svgReport = {
      detected_mime: "image/svg+xml",
      risk: "blocked" as const,
      reasons: ["svg_active_content_blocked"],
    };
    const result = await validateUploadSecurityWithRust(
      new Uint8Array([60, 115, 118, 103]),
      "image/png",
      { strictMagicBytes: true, blockSvgScripts: false },
      fakeClient(svgReport),
    );
    expect(result.safe).toBe(false);
    expect(result.code).toBe("magic_mime_mismatch");
  });

  it("falls back to the local kernel when the bridge fails", async () => {
    const result = await validateUploadSecurityWithRust(
      new Uint8Array([0x7f, 0x45, 0x4c, 0x46]),
      "image/png",
      {},
      fakeClient(new Error("unavailable")),
    );
    expect(result.safe).toBe(false);
    expect(result.code).toBe("dangerous_executable_upload");
  });

  it("uses the local kernel when unconfigured", async () => {
    const result = await validateUploadSecurityWithRust(
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      "image/png",
      {},
      { isConfigured: () => false, inspectMedia: async () => { throw new Error("should not be called"); } },
    );
    expect(result.safe).toBe(true);
  });
});
