import { describe, expect, it, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import {
  detectMagicFileType,
  hasDangerousSvgContent,
  scanWithClamd,
  validateUploadSecurity,
} from "../../src/services/storage-security.service";
import {
  normalizeStoragePostprocessPolicy,
  sidecarObjectPath,
  SIDECAR_BUCKET,
  StoragePostprocessService,
} from "../../src/services/storage-postprocess.service";

function makeBytes(prefix: number[], total = 64): Uint8Array {
  const buf = new Uint8Array(total);
  buf.set(prefix, 0);
  return buf;
}

class MockClamdSocket extends EventEmitter {
  writes: Buffer[] = [];
  destroyed = false;

  constructor(private readonly replyText: string) {
    super();
    queueMicrotask(() => {
      this.emit("connect");
      queueMicrotask(() => {
        this.emit("data", Buffer.from(this.replyText, "utf8"));
        this.emit("end");
      });
    });
  }

  write(chunk: string | Uint8Array): boolean {
    this.writes.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
    return true;
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

describe("storage-security.service", () => {
  it("detects magic file signatures across images, media, docs, and executables", () => {
    expect(detectMagicFileType(makeBytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.mime).toBe("image/png");
    expect(detectMagicFileType(makeBytes([0xff, 0xd8, 0xff, 0xe0]))?.mime).toBe("image/jpeg");
    expect(detectMagicFileType(Buffer.from("RIFF\x24\x00\x00\x00WEBPxxxx"))?.mime).toBe("image/webp");
    expect(detectMagicFileType(Buffer.from("\x00\x00\x00\x1cftypavif\x00\x00\x00\x00"))?.mime).toBe("image/avif");
    expect(detectMagicFileType(Buffer.from("%PDF-1.7\n..."))?.mime).toBe("application/pdf");
    expect(detectMagicFileType(Buffer.from("\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00"))?.mime).toBe("video/mp4");
    expect(detectMagicFileType(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("xxxxwebmxxxx")]))?.mime).toBe("video/webm");
    expect(detectMagicFileType(makeBytes([0x7f, 0x45, 0x4c, 0x46]))).toEqual({
      mime: "application/x-elf",
      ext: "elf",
      category: "executable",
      dangerous: true,
    });
    expect(detectMagicFileType(makeBytes([0x4d, 0x5a, 0x90, 0x00]))?.dangerous).toBe(true);
    expect(detectMagicFileType(makeBytes([0xcf, 0xfa, 0xed, 0xfe]))?.mime).toBe("application/x-mach-binary");
    expect(detectMagicFileType(Buffer.from("#!/bin/sh\necho hi\n"))?.mime).toBe("text/x-shellscript");
    expect(detectMagicFileType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))?.mime).toBe("image/svg+xml");
  });

  it("blocks MIME spoofing, executables masquerading as images, and active scripts inside SVGs", () => {
    const elfBytes = makeBytes([0x7f, 0x45, 0x4c, 0x46]);
    const spoofed = validateUploadSecurity(elfBytes, "image/png");
    expect(spoofed.safe).toBe(false);
    expect(spoofed.code).toBe("dangerous_executable_upload");

    const pngBytes = makeBytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const wrongMime = validateUploadSecurity(pngBytes, "application/pdf", { strictMagicBytes: true });
    expect(wrongMime.safe).toBe(false);
    expect(wrongMime.code).toBe("magic_mime_mismatch");

    const relaxedMime = validateUploadSecurity(pngBytes, "application/pdf", { strictMagicBytes: false });
    expect(relaxedMime.safe).toBe(true);

    const xssSvg = Buffer.from('<svg onload="alert(1)"><script>fetch("x")</script></svg>');
    expect(hasDangerousSvgContent(xssSvg)).toBe(true);
    const svgCheck = validateUploadSecurity(xssSvg, "image/svg+xml", { blockSvgScripts: true });
    expect(svgCheck.safe).toBe(false);
    expect(svgCheck.code).toBe("svg_active_script_blocked");

    const cleanSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>');
    expect(validateUploadSecurity(cleanSvg, "image/svg+xml").safe).toBe(true);

    const zipBytes = makeBytes([0x50, 0x4b, 0x03, 0x04]);
    expect(validateUploadSecurity(
      zipBytes,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ).safe).toBe(true);
  });

  it("speaks clamd zINSTREAM protocol for clean and infected payloads", async () => {
    const cleanSock = new MockClamdSocket("stream: OK\0");
    const cleanRes = await scanWithClamd(Buffer.from("hello"), {
      connectImpl: () => cleanSock as unknown as Socket,
    });
    expect(cleanRes.status).toBe("clean");
    const wirePayload = Buffer.concat(cleanSock.writes);
    expect(wirePayload.subarray(0, 10).toString("utf8")).toBe("zINSTREAM\0");
    expect(wirePayload.readUInt32BE(10)).toBe(5);

    const infectedSock = new MockClamdSocket("stream: Eicar-Test-Signature FOUND\0");
    const infectedRes = await scanWithClamd(Buffer.from("eicar"), {
      connectImpl: () => infectedSock as unknown as Socket,
    });
    expect(infectedRes.status).toBe("infected");
    expect(infectedRes.signature).toBe("Eicar-Test-Signature");
  });
});

describe("StoragePostprocessService", () => {
  it("runs clean upload post-processing, generates sidecars, registers artifacts, and serves WebP sidecars", async () => {
    const jobs = new Map<string, Record<string, unknown>>();
    const storedObjects = new Map<string, { bytes: Uint8Array; contentType: string }>();
    const pngBytes = makeBytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 32);
    storedObjects.set("avatars/user-1.png", { bytes: pngBytes, contentType: "image/png" });

    let projectConfig: Record<string, unknown> = {
      storage_postprocess: normalizeStoragePostprocessPolicy({
        enabled: true,
        quarantine_until_clean: true,
        generate_sidecars: ["webp"],
        register_artifacts: true,
      }),
    };
    const pgmqMessages: Record<string, unknown>[] = [];
    const registeredArtifacts: Record<string, unknown>[] = [];

    const mockDb = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(" ");
      if (q.includes("INSERT INTO storage_postprocess_jobs")) {
        const id = "11111111-1111-4111-8111-111111111111";
        const row: Record<string, unknown> = {
          id,
          project_ref: values[0],
          bucket_id: values[1],
          object_path: values[2],
          object_version: values[3],
          status: "pending",
          security_status: "pending",
          declared_mime: values[4],
          detected_mime: null,
          sha256: null,
          size_bytes: values[5],
          scan_result: {},
          sidecars: [],
          media_metadata: {},
          artifact_ids: [],
          attempts: 0,
          max_attempts: 3,
          last_error: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          completed_at: null,
        };
        jobs.set(id, row);
        return Promise.resolve([row]);
      }
      if (q.includes("SELECT security_status, last_error") && q.includes("FROM storage_postprocess_jobs")) {
        const latest = Array.from(jobs.values()).find(
          (r) => r.project_ref === values[0] && r.bucket_id === values[1] && r.object_path === values[2],
        );
        return Promise.resolve(latest ? [latest] : []);
      }
      if (q.includes("SELECT sidecars") && q.includes("FROM storage_postprocess_jobs")) {
        const latest = Array.from(jobs.values()).find(
          (r) =>
            r.project_ref === values[0]
            && r.bucket_id === values[1]
            && r.object_path === values[2]
            && r.status === "completed"
            && r.security_status === "clean",
        );
        return Promise.resolve(latest ? [latest] : []);
      }
      if (q.includes("SET status = 'completed'") && q.includes("security_status = 'clean'")) {
        const jobId = values[values.length - 1];
        const existing = jobs.get(String(jobId));
        if (!existing) return Promise.resolve([]);
        if (q.includes("detected_mime =")) {
          Object.assign(existing, {
            status: "completed",
            security_status: "clean",
            detected_mime: values[0],
            sha256: values[1],
            size_bytes: values[2],
            scan_result: JSON.parse(String(values[3])),
            sidecars: JSON.parse(String(values[4])),
            media_metadata: JSON.parse(String(values[5])),
            artifact_ids: JSON.parse(String(values[6])),
            last_error: null,
            completed_at: new Date().toISOString(),
          });
        } else {
          Object.assign(existing, { status: "completed", security_status: "clean", last_error: null });
        }
        return Promise.resolve([existing]);
      }
      return Promise.resolve([]);
    }) as unknown as import("bun").SQL;

    const service = new StoragePostprocessService({
      db: mockDb,
      getProjectConfig: async () => projectConfig,
      updateProjectConfig: async (_ref, cfg) => {
        projectConfig = cfg;
      },
      enqueuePgmq: async (_ref, payload) => {
        pgmqMessages.push(payload);
      },
      downloadObject: async (_ref, bucket, objectPath) => storedObjects.get(`${bucket}/${objectPath}`)?.bytes ?? null,
      uploadObject: async (_ref, bucket, objectPath, bytes, contentType) => {
        storedObjects.set(`${bucket}/${objectPath}`, { bytes, contentType });
        return true;
      },
      processImage: async (_bytes, format) => ({
        bytes: Buffer.from(`MOCK_${format.toUpperCase()}`),
        contentType: `image/${format}`,
      }),
      registerArtifact: async (_ref, input) => {
        registeredArtifacts.push(input);
        return ["art-123"];
      },
    });

    const job = await service.onObjectUploaded("proj-1", {
      bucket: "avatars",
      objectPath: "user-1.png",
      declaredMime: "image/png",
      sizeBytes: pngBytes.byteLength,
    });
    expect(job).not.toBeNull();
    expect(pgmqMessages.length).toBe(1);

    // While pending with quarantine_until_clean = true, downloads are gated
    const before = await service.isObjectQuarantined("proj-1", "avatars", "user-1.png");
    expect(before.quarantined).toBe(true);
    expect(before.status).toBe("pending");

    const completed = await service.processJob(job!);
    expect(completed.status).toBe("completed");
    expect(completed.security_status).toBe("clean");
    expect(completed.detected_mime).toBe("image/png");
    expect(completed.sidecars).toHaveLength(1);
    expect(completed.sidecars[0]?.path).toBe(sidecarObjectPath("avatars", "user-1.png", "webp"));
    expect(storedObjects.has(`${SIDECAR_BUCKET}/${sidecarObjectPath("avatars", "user-1.png", "webp")}`)).toBe(true);
    expect(registeredArtifacts).toHaveLength(1);

    const after = await service.isObjectQuarantined("proj-1", "avatars", "user-1.png");
    expect(after.quarantined).toBe(false);

    const sidecar = await service.resolveReadySidecar(
      "proj-1",
      "avatars",
      "user-1.png",
      "image/avif,image/webp,image/*,*/*;q=0.8",
    );
    expect(sidecar).toEqual({
      sidecarBucket: SIDECAR_BUCKET,
      sidecarPath: "avatars/user-1.png.webp",
      contentType: "image/webp",
      format: "webp",
    });
  });

  it("quarantines malicious uploads and supports operator releaseQuarantine", async () => {
    const jobs = new Map<string, Record<string, unknown>>();
    const elfBytes = makeBytes([0x7f, 0x45, 0x4c, 0x46], 32);

    const mockDb = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(" ");
      if (q.includes("INSERT INTO storage_postprocess_jobs")) {
        const id = "22222222-2222-4222-8222-222222222222";
        const row: Record<string, unknown> = {
          id,
          project_ref: values[0],
          bucket_id: values[1],
          object_path: values[2],
          object_version: null,
          status: "pending",
          security_status: "pending",
          declared_mime: values[4],
          detected_mime: null,
          sha256: null,
          size_bytes: values[5],
          scan_result: {},
          sidecars: [],
          media_metadata: {},
          artifact_ids: [],
          attempts: 0,
          max_attempts: 3,
          last_error: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          completed_at: null,
        };
        jobs.set(id, row);
        return Promise.resolve([row]);
      }
      if (q.includes("SET status = 'quarantined'")) {
        const row = jobs.get(String(values[5]));
        if (!row) return Promise.resolve([]);
        Object.assign(row, {
          status: "quarantined",
          security_status: "quarantined",
          detected_mime: values[0],
          sha256: values[1],
          size_bytes: values[2],
          scan_result: JSON.parse(String(values[3])),
          last_error: values[4],
        });
        return Promise.resolve([row]);
      }
      if (q.includes("SELECT security_status, last_error")) {
        const row = Array.from(jobs.values())[0];
        return Promise.resolve(row ? [row] : []);
      }
      if (q.includes("WHERE id =") && q.includes("SET status = 'completed'")) {
        const row = jobs.get(String(values[0]));
        if (!row) return Promise.resolve([]);
        Object.assign(row, { status: "completed", security_status: "clean", last_error: null });
        return Promise.resolve([row]);
      }
      return Promise.resolve([]);
    }) as unknown as import("bun").SQL;

    const service = new StoragePostprocessService({
      db: mockDb,
      getProjectConfig: async () => ({
        storage_postprocess: { enabled: true, register_artifacts: true },
      }),
      enqueuePgmq: async () => {},
      downloadObject: async () => elfBytes,
      registerArtifact: async () => {
        throw new Error("Quarantined uploads must NEVER register artifacts");
      },
    });

    const job = await service.onObjectUploaded("proj-1", {
      bucket: "uploads",
      objectPath: "fake.png",
      declaredMime: "image/png",
      sizeBytes: elfBytes.byteLength,
    });
    const processed = await service.processJob(job!);
    expect(processed.status).toBe("quarantined");
    expect(processed.security_status).toBe("quarantined");

    const gated = await service.isObjectQuarantined("proj-1", "uploads", "fake.png");
    expect(gated.quarantined).toBe(true);
    expect(gated.status).toBe("quarantined");

    const released = await service.releaseQuarantine("proj-1", job!.id);
    expect(released?.security_status).toBe("clean");

    const afterRelease = await service.isObjectQuarantined("proj-1", "uploads", "fake.png");
    expect(afterRelease.quarantined).toBe(false);
  });

  it("blocks stale sidecars when the latest job is pending, quarantined, or version-mismatched", async () => {
    expect(sidecarObjectPath("avatars", "user-1.png", "webp", "v2/rc1")).toBe("avatars/user-1.png.v2_rc1.webp");

    let latestRow: Record<string, unknown> = {
      sidecars: [{ format: "webp", bucket_id: SIDECAR_BUCKET, path: "avatars/user-1.png.v1.webp", content_type: "image/webp", size_bytes: 12 }],
      object_version: "v1",
      status: "completed",
      security_status: "clean",
    };

    const mockDb = ((strings: TemplateStringsArray) => {
      const q = strings.join(" ");
      if (q.includes("SELECT sidecars")) {
        return Promise.resolve([latestRow]);
      }
      return Promise.resolve([]);
    }) as unknown as import("bun").SQL;

    const service = new StoragePostprocessService({
      db: mockDb,
      getProjectConfig: async () => ({
        storage_postprocess: { enabled: true, generate_sidecars: ["webp"] },
      }),
    });

    const hit = await service.resolveReadySidecar("proj-1", "avatars", "user-1.png", "image/webp", "v1");
    expect(hit?.sidecarPath).toBe("avatars/user-1.png.v1.webp");

    const mismatched = await service.resolveReadySidecar("proj-1", "avatars", "user-1.png", "image/webp", "v2");
    expect(mismatched).toBeNull();

    latestRow = { ...latestRow, status: "pending", security_status: "pending" };
    expect(await service.resolveReadySidecar("proj-1", "avatars", "user-1.png", "image/webp", "v1")).toBeNull();

    latestRow = { ...latestRow, status: "quarantined", security_status: "quarantined" };
    expect(await service.resolveReadySidecar("proj-1", "avatars", "user-1.png", "image/webp", "v1")).toBeNull();
  });

  it("extracts PDF page count and cover.webp sidecar in a single transform hop", async () => {
    const pdfBytes = new Uint8Array(Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n"));
    const webpCover = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x0c, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
    const uploads: Array<{ bucket: string; path: string; contentType: string; bytes: Uint8Array }> = [];
    const fetchCalls: string[] = [];

    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      fetchCalls.push(url);
      return new Response(webpCover, {
        status: 200,
        headers: {
          "Content-Type": "image/webp",
          "X-PDF-Page-Count": "9",
        },
      });
    });

    const mockDb = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join("?");
      if (q.includes("UPDATE storage_postprocess_jobs")) {
        return Promise.resolve([{
          id: "job-pdf-1",
          project_ref: "proj-pdf",
          bucket_id: "docs",
          object_path: "manual.pdf",
          object_version: "v-pdf-1",
          status: "completed",
          security_status: "clean",
          declared_mime: "application/pdf",
          detected_mime: values[0],
          sha256: values[1],
          size_bytes: values[2],
          scan_result: JSON.parse(String(values[3])),
          sidecars: JSON.parse(String(values[4])),
          media_metadata: JSON.parse(String(values[5])),
          artifact_ids: JSON.parse(String(values[6])),
          attempts: 1,
          max_attempts: 3,
          last_error: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
          completed_at: "2026-01-01T00:00:00Z",
        }]);
      }
      return Promise.resolve([]);
    }) as unknown as import("bun").SQL;

    try {
      const service = new StoragePostprocessService({
        db: mockDb,
        getProjectConfig: async () => ({
          storage_postprocess: {
            enabled: true,
            extract_media_metadata: true,
            extract_pdf_cover: true,
            generate_sidecars: [],
          },
        }),
        downloadObject: async () => pdfBytes,
        uploadObject: async (_ref, bucket, path, data, contentType) => {
          uploads.push({ bucket, path, contentType, bytes: data });
          return true;
        },
        processImage: async () => {
          throw new Error("Should not re-encode already WebP cover sidecar");
        },
      });

      const result = await service.processJob({
        id: "job-pdf-1",
        project_ref: "proj-pdf",
        bucket_id: "docs",
        object_path: "manual.pdf",
        object_version: "v-pdf-1",
        status: "processing",
        security_status: "pending",
        declared_mime: "application/pdf",
        detected_mime: null,
        sha256: null,
        size_bytes: null,
        scan_result: {},
        sidecars: [],
        media_metadata: {},
        artifact_ids: [],
        attempts: 1,
        max_attempts: 3,
        last_error: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        completed_at: null,
      });

      expect(fetchCalls.length).toBe(1);
      expect(fetchCalls[0]).toContain("/media/pdf/page/1");
      expect(result.media_metadata).toEqual({ kind: "pdf", pages: 9 });
      expect(uploads.length).toBe(1);
      expect(uploads[0]).toMatchObject({
        bucket: SIDECAR_BUCKET,
        path: "docs/manual.pdf.v-pdf-1.cover.webp",
        contentType: "image/webp",
      });
      expect(result.sidecars[0]).toMatchObject({
        format: "cover.webp",
        content_type: "image/webp",
        size_bytes: webpCover.byteLength,
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
