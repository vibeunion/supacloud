import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectMediaPipelineRoutes } from "../../src/routes/project-media-pipeline";
import {
  MediaSecurityPipelineService,
  mediaPipelineInternals,
} from "../../src/services/media-security-pipeline.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(): Project {
  return {
    id: "proj-media-1",
    ref: "tenant-media",
    organization_id: null,
    name: "Media Project",
    db_name: "supa_tenant_media",
    db_user: "supa_tenant_media",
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

function buildMinimalPngWithTextChunk(): Uint8Array {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    Buffer.from(data).copy(out, 8);
    return out;
  };
  const ihdr = chunk("IHDR", Buffer.alloc(13));
  const text = chunk("tEXt", Buffer.from("Author\0SecretGPS"));
  const idat = chunk("IDAT", Buffer.from([1, 2, 3, 4]));
  const iend = chunk("IEND", Buffer.alloc(0));
  return new Uint8Array(Buffer.concat([sig, ihdr, text, idat, iend]));
}

describe("media security & async pipeline service", () => {
  test("detects executables, MIME spoofing, SVG XSS, and strips PNG/JPEG EXIF metadata", async () => {
    const elfScan = await mediaPipelineInternals.inspectMediaSecurity({
      bytes: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
      declaredContentType: "image/png",
    });
    expect(elfScan.verdict).toBe("quarantined");
    expect(elfScan.findings.some((f) => f.rule === "executable_binary_blocked")).toBe(true);
    expect(elfScan.findings.some((f) => f.rule === "mime_spoofing_mismatch")).toBe(true);

    const svgScan = await mediaPipelineInternals.inspectMediaSecurity({
      bytes: new TextEncoder().encode('<svg onload="alert(1)"><script>steal()</script></svg>'),
      declaredContentType: "image/svg+xml",
    });
    expect(svgScan.verdict).toBe("quarantined");
    expect(svgScan.findings.some((f) => f.rule === "svg_script_tag")).toBe(true);

    const png = buildMinimalPngWithTextChunk();
    const strippedPng = mediaPipelineInternals.stripImageMetadata(png, "image/png");
    expect(strippedPng.strippedSegments).toBe(1);
    expect(Buffer.from(strippedPng.bytes).includes(Buffer.from("SecretGPS"))).toBe(false);
    expect(Buffer.from(strippedPng.bytes).includes(Buffer.from("IDAT"))).toBe(true);
  });

  test("quarantines infected media and executes strip_exif pipeline jobs cleanly", async () => {
    const jobs = new Map<string, Record<string, unknown>>();
    const storage = new Map<string, { bytes: Uint8Array; contentType: string }>([
      ["uploads/photo.png", { bytes: buildMinimalPngWithTextChunk(), contentType: "image/png" }],
      ["uploads/malware.pdf", { bytes: new TextEncoder().encode("%PDF-1.4\n"), contentType: "application/pdf" }],
    ]);

    const dbFn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
      const query = strings.join("?");
      if (query.includes("INSERT INTO project_media_pipeline_jobs")) {
        const [id, project_ref, source_bucket, source_path, opsJson, idempotency_key] = values as [
          string,
          string,
          string,
          string,
          string,
          string | null,
        ];
        const row: Record<string, unknown> = {
          id,
          project_ref,
          source_bucket,
          source_path,
          operations: JSON.parse(opsJson),
          status: "queued",
          scan_verdict: null,
          scan_findings: [],
          outputs: [],
          error_message: null,
          attempt: 0,
          idempotency_key,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
          completed_at: null,
        };
        jobs.set(id, row);
        return [row];
      }
      if (query.includes("FROM project_media_pipeline_jobs") && query.includes("AND id =")) {
        const [, id] = values as [string, string];
        const row = jobs.get(id);
        return row ? [row] : [];
      }
      if (query.includes("UPDATE project_media_pipeline_jobs") && query.includes("SET status = 'running'")) {
        const [, id] = values as [string, string];
        const row = jobs.get(id)!;
        row.status = "running";
        row.attempt = Number(row.attempt ?? 0) + 1;
        return [row];
      }
      if (query.includes("UPDATE project_media_pipeline_jobs") && query.includes("SET status = 'quarantined'")) {
        const [verdict, findingsJson, outputsJson, , id] = values as [string, string, string, string, string];
        const row = jobs.get(id)!;
        row.status = "quarantined";
        row.scan_verdict = verdict;
        row.scan_findings = JSON.parse(findingsJson);
        row.outputs = JSON.parse(outputsJson);
        row.completed_at = "2026-01-01T00:00:01.000Z";
        return [row];
      }
      if (query.includes("UPDATE project_media_pipeline_jobs") && query.includes("SET status = 'succeeded'")) {
        const [verdict, findingsJson, outputsJson, , id] = values as [string | null, string, string, string, string];
        const row = jobs.get(id)!;
        row.status = "succeeded";
        row.scan_verdict = verdict;
        row.scan_findings = JSON.parse(findingsJson);
        row.outputs = JSON.parse(outputsJson);
        row.completed_at = "2026-01-01T00:00:01.000Z";
        return [row];
      }
      return [];
    };
    const db = Object.assign(dbFn, { unsafe: async () => [] }) as unknown as SQL;

    const service = new MediaSecurityPipelineService({
      db,
      findProject: async () => makeProject(),
      downloadFromStorage: async (_ref, bucket, path) => storage.get(`${bucket}/${path}`)!,
      uploadToStorage: async (_ref, bucket, path, data, contentType) => {
        storage.set(`${bucket}/${path}`, { bytes: data, contentType });
        return true;
      },
      clamdScanner: async (bytes) => {
        if (Buffer.from(bytes).includes(Buffer.from("%PDF-"))) {
          return { clean: false, signature: "Eicar-Test-Signature" };
        }
        return { clean: true };
      },
    });

    const cleanJob = await service.submitJob("tenant-media", {
      bucket: "uploads",
      path: "photo.png",
      process_immediately: true,
      operations: [
        { type: "scan" },
        { type: "strip_exif", target_bucket: "uploads", target_path: "photo.clean.png" },
      ],
    });
    expect(cleanJob.status).toBe("succeeded");
    expect(cleanJob.scan_verdict).toBe("clean");
    expect(storage.has("uploads/photo.clean.png")).toBe(true);

    const quarantinedJob = await service.submitJob("tenant-media", {
      bucket: "uploads",
      path: "malware.pdf",
      process_immediately: true,
      operations: [{ type: "scan" }, { type: "pdf_preview" }],
    });
    expect(quarantinedJob.status).toBe("quarantined");
    expect(quarantinedJob.scan_verdict).toBe("infected");
    expect(quarantinedJob.outputs.length).toBe(0);

    const routes = createProjectMediaPipelineRoutes({
      service,
      capabilitySecret: "media-cap-secret",
      requireProject: async () => ({ status: 401, body: { error: "Unauthorized" } }),
    });
    const mediaToken = createPlatformCapability("media-cap-secret", {
      projectRef: "tenant-media",
      subject: "fn-upload",
      scopes: ["media"],
      ttlMs: 60_000,
    });
    const scanRes = await routes.handle(new Request("http://localhost/v1/projects/tenant-media/media-pipeline/scan", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supacloud-capability": mediaToken },
      body: JSON.stringify({
        content_base64: Buffer.from(buildMinimalPngWithTextChunk()).toString("base64"),
        declared_content_type: "image/png",
      }),
    }));
    expect(scanRes.status).toBe(200);
    expect((await scanRes.json() as { verdict: string }).verdict).toBe("clean");
  });
});
