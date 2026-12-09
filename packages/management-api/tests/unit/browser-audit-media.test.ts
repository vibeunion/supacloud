import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectAuditSinkRoutes } from "../../src/routes/project-audit-sink";
import { createProjectBrowserRoutes } from "../../src/routes/project-browser";
import { AuditSinkService, auditSinkInternals } from "../../src/services/audit-sink.service";
import { BrowserPoolSemaphore, BrowserRenderService } from "../../src/services/browser-render.service";
import { EdgeRoutingPrimitivesService } from "../../src/services/edge-routing-primitives.service";
import { MediaSecurityPipelineService } from "../../src/services/media-security-pipeline.service";
import { AppError } from "../../src/utils/errors";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(ref = "proj-sec"): Project {
  return {
    id: `${ref}-id`,
    ref,
    organization_id: null,
    name: ref,
    db_name: `supa_${ref}`,
    db_user: `supa_${ref}`,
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

describe("Browser pool, Audit sinks, Extended Media Pipeline & Edge Cache Purge", () => {
  test("BrowserRenderService enforces semaphore limits, SSRF egress blocks, and screenshot/pdf/scrape routes", async () => {
    const sem = new BrowserPoolSemaphore(2, 1);
    const r1 = sem.acquire("proj-a");
    expect(() => sem.acquire("proj-a")).toThrow(AppError);
    const r2 = sem.acquire("proj-b");
    expect(() => sem.acquire("proj-c")).toThrow(AppError);
    r1();
    r2();
    expect(sem.getStatus("proj-a").global_active).toBe(0);

    const service = new BrowserRenderService({
      findProject: async (ref) => makeProject(ref),
      evaluateEgress: async (_ref, url) => {
        if (url.includes("169.254.169.254")) {
          throw new AppError("Blocked metadata host", 403, "EGRESS_POLICY_DENIED");
        }
        return { url, bypassAllowed: true };
      },
      driver: {
        isAvailable: async () => true,
        screenshot: async ({ resolvedUrl }) => ({
          bytes: new Uint8Array([137, 80, 78, 71]),
          contentType: "image/png",
          finalUrl: resolvedUrl,
          title: "Rendered Page",
        }),
        pdf: async ({ resolvedUrl }) => ({
          bytes: Buffer.from("%PDF-1.4\n"),
          finalUrl: resolvedUrl,
          title: "Printable",
        }),
        scrape: async ({ resolvedUrl }) => ({
          html: "<html><body><h1>SPA Title</h1><p>Hydrated body</p></body></html>",
          finalUrl: resolvedUrl,
          title: "SPA Title",
          selectors: { headings: ["SPA Title"] },
        }),
      },
    });

    await expect(service.screenshot("proj-sec", { url: "http://169.254.169.254/latest" })).rejects.toThrow(AppError);

    const scrape = await service.scrape("proj-sec", {
      url: "https://app.example.com",
      selectors: { headings: "h1" },
    });
    expect(scrape.markdown).toContain("Hydrated body");
    expect(scrape.selectors).toEqual({ headings: ["SPA Title"] });

    const secret = "browser-cap-secret";
    const app = createProjectBrowserRoutes({
      service,
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "unauthorized" } }),
    });
    const cap = createPlatformCapability(secret, {
      projectRef: "proj-sec",
      subject: "fn-browser",
      scopes: ["browser"],
      ttlMs: 60_000,
    });
    const res = await app.handle(
      new Request("http://localhost/v1/projects/proj-sec/browser/pdf", {
        method: "POST",
        headers: { "content-type": "application/json", "x-supacloud-capability": cap },
        body: JSON.stringify({ url: "https://app.example.com", response_mode: "json" }),
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { content_type: string; pdf_base64: string };
    expect(json.content_type).toBe("application/pdf");
    expect(Buffer.from(json.pdf_base64, "base64").toString("utf8")).toStartWith("%PDF-1.4");
  });

  test("MediaSecurityPipelineService executes media_probe, audio_transcode, video_hls, and audio_transcribe STT", async () => {
    const uploaded: Array<{ bucket: string; path: string; ct: string }> = [];
    const indexed: Array<{ collection: string; sourceId: string; text: string }> = [];
    const jobs = new Map<string, Record<string, unknown>>();

    const db = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
        const q = strings.join("?");
        if (q.includes("INSERT INTO project_media_pipeline_jobs")) {
          const [id, projectRef, bucket, path, opsJson, idem] = values as [
            string,
            string,
            string,
            string,
            string,
            string | null,
          ];
          const row = {
            id,
            project_ref: projectRef,
            source_bucket: bucket,
            source_path: path,
            operations: JSON.parse(opsJson),
            status: "queued",
            scan_verdict: null,
            scan_findings: [],
            outputs: [],
            error_message: null,
            attempt: 0,
            idempotency_key: idem,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
            completed_at: null,
          };
          jobs.set(id, row);
          return [row];
        }
        if (q.includes("UPDATE project_media_pipeline_jobs")) {
          const jobId = String(values[values.length - 1]);
          const row = jobs.get(jobId);
          if (row && q.includes("status = 'succeeded'")) {
            row["status"] = "succeeded";
            row["outputs"] = JSON.parse(String(values[2]));
          }
          return row ? [row] : [];
        }
        if (q.includes("FROM project_media_pipeline_jobs") && q.includes("id =")) {
          const jobId = String(values[1]);
          const row = jobs.get(jobId);
          return row ? [row] : [];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const svc = new MediaSecurityPipelineService({
      db,
      findProject: async (ref) => makeProject(ref),
      downloadFromStorage: async () => ({ bytes: Buffer.from("ID3dummyAudio"), contentType: "audio/mpeg" }),
      uploadToStorage: async (_ref, bucket, path, _data, ct) => {
        uploaded.push({ bucket, path, ct });
        return true;
      },
      ffprobeRunner: async () => ({ format: { duration: "42.5" }, streams: [{ codec_name: "mp3" }] }),
      audioTranscodeRunner: async () => ({
        bytes: Buffer.from("opus-bytes"),
        contentType: "audio/ogg",
        ext: "ogg",
      }),
      hlsRunner: async () => ({
        playlist: { filename: "index.m3u8", bytes: Buffer.from("#EXTM3U\nseg_000.ts"), contentType: "application/vnd.apple.mpegurl" },
        segments: [{ filename: "seg_000.ts", bytes: Buffer.from("ts-seg"), contentType: "video/mp2t" }],
      }),
      sttRunner: async () => ({
        text: "Welcome to SupaCloud Edge STT",
        language: "en",
        duration_seconds: 42.5,
        model: "whisper-1",
      }),
      searchIngestRunner: async (_ref, collection, sourceId, text) => {
        indexed.push({ collection, sourceId, text });
      },
    });

    const job = await svc.submitJob("proj-sec", {
      bucket: "media",
      path: "episode1.mp3",
      process_immediately: true,
      operations: [
        { type: "media_probe" },
        { type: "audio_transcode", audio_format: "opus", target_path: "episode1.ogg" },
        { type: "video_hls", target_path: "episode1_hls" },
        { type: "audio_transcribe", search_collection: "podcasts", target_path: "episode1.transcript.json" },
      ],
    });

    expect(job.status).toBe("succeeded");
    expect(job.outputs.length).toBe(4);
    expect(uploaded.map((u) => u.path)).toEqual([
      "episode1.ogg",
      "episode1_hls/index.m3u8",
      "episode1_hls/seg_000.ts",
      "episode1.transcript.json",
    ]);
    expect(indexed).toEqual([
      { collection: "podcasts", sourceId: "media/episode1.mp3", text: "Welcome to SupaCloud Edge STT" },
    ]);
  });

  test("AuditSinkService appends hash-chained events, formats CEF, flushes SIEM + Storage Archive, and purges cache", async () => {
    const sinks = new Map<string, Record<string, unknown>>();
    const archiveUploads: Array<{ path: string; body: string }> = [];
    const webhookPosts: Array<{ url: string; body: string; sig: string | null }> = [];
    const purges: Array<Record<string, unknown>> = [];

    const db = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
        const q = strings.join("?");
        if (q.includes("INSERT INTO project_audit_sinks")) {
          const [id, projectRef, name, kind, dest, secretName, enabled] = values as [
            string,
            string,
            string,
            string,
            string,
            string | null,
            boolean,
          ];
          const row = {
            id,
            project_ref: projectRef,
            name,
            kind,
            destination: dest,
            secret_name: secretName,
            enabled,
            last_flushed_sequence: 0,
            last_flushed_at: null,
            last_error: null,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          };
          sinks.set(id, row);
          return [row];
        }
        if (q.includes("UPDATE project_audit_sinks") && q.includes("last_flushed_sequence")) {
          const [seq, , sinkId] = values as [number, string, string];
          const s = sinks.get(sinkId);
          if (s) s["last_flushed_sequence"] = seq;
          return [];
        }
        if (q.includes("FROM project_audit_sinks")) {
          return [...sinks.values()];
        }
        if (q.includes("FROM audit_logs")) {
          const seqAfter = Number(values[1]);
          if (seqAfter >= 1) return [];
          return [{
            id: "aud-1",
            project_ref: "proj-sec",
            actor: "svc_orders",
            actor_type: "app_service",
            action: "order.refund",
            method: "EVENT",
            path: "/v1/projects/proj-sec/audit-sinks/record",
            status: 200,
            request_id: "req-1",
            source: "supacloud:app-audit",
            metadata: { resource_id: "ord_1" },
            previous_hash: null,
            event_hash: "hash_1",
            chain_sequence: 1,
            created_at: "2026-06-01T00:00:00.000Z",
          }];
        }
        if (q.includes("INSERT INTO project_cache_purges")) {
          const row = {
            id: values[0],
            project_ref: values[1],
            urls: JSON.parse(String(values[2])),
            prefixes: JSON.parse(String(values[3])),
            tags: JSON.parse(String(values[4])),
            purge_all: values[5],
            status: values[6],
            invalidated_count: values[7],
            webhook_status: values[8],
            created_at: "2026-06-01T00:00:00.000Z",
          };
          purges.push(row);
          return [row];
        }
        if (q.includes("FROM project_cache_purges")) {
          return purges;
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const cef = auditSinkInternals.formatCefLine({
      id: "aud-1",
      project_ref: "proj-sec",
      actor: "alice",
      actor_type: "user",
      action: "doc|delete",
      method: "POST",
      path: "/v1/docs",
      status: 200,
      request_id: "r1",
      source: "app",
      metadata: {},
      previous_hash: null,
      event_hash: "eh=1",
      chain_sequence: 1,
      created_at: "2026-06-01T00:00:00.000Z",
    });
    expect(cef).toStartWith("CEF:0|SupaCloud|PlatformAudit|1.0|doc\\|delete|POST /v1/docs|3|");

    const auditSvc = new AuditSinkService({
      db,
      findProject: async (ref) => makeProject(ref),
      upsertSecret: async () => undefined,
      readSecret: async () => "sink-hmac-secret",
      appendAudit: async (ev) => ({ id: "aud-1", action: ev.action, event_hash: "hash_1" }),
      uploadToStorage: async (_ref, _bucket, path, data) => {
        archiveUploads.push({ path, body: Buffer.from(data).toString("utf8") });
        return true;
      },
      egressFetch: async (_ref, url, init) => {
        const sig = new Headers(init.headers).get("x-supacloud-signature-256");
        webhookPosts.push({ url, body: String(init.body), sig });
        return new Response("ok", { status: 200 });
      },
    });

    await auditSvc.upsertSink("proj-sec", {
      name: "siem",
      kind: "siem_cef",
      destination: "https://siem.example.com/ingest",
      signing_secret: "sink-hmac-secret",
    });
    await auditSvc.upsertSink("proj-sec", {
      name: "s3-archive",
      kind: "storage_archive",
      destination: "compliance-bucket/audit-logs",
    });

    const flushRes = await auditSvc.flushProjectSinks("proj-sec");
    expect(flushRes.events_exported).toBe(2);
    expect(webhookPosts.length).toBe(1);
    expect(webhookPosts[0]?.sig).toStartWith("sha256=");
    expect(webhookPosts[0]?.body).toContain("CEF:0|SupaCloud|PlatformAudit|1.0|order.refund|");
    expect(archiveUploads.some((u) => u.path.endsWith(".jsonl"))).toBe(true);
    expect(archiveUploads.some((u) => u.path.endsWith(".manifest.json"))).toBe(true);

    const secret = "audit-cap-secret";
    const app = createProjectAuditSinkRoutes({
      service: auditSvc,
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "unauthorized" } }),
    });
    const cap = createPlatformCapability(secret, {
      projectRef: "proj-sec",
      subject: "fn-audit",
      scopes: ["audit"],
      ttlMs: 60_000,
    });
    const recRes = await app.handle(
      new Request("http://localhost/v1/projects/proj-sec/audit-sinks/record", {
        method: "POST",
        headers: { "content-type": "application/json", "x-supacloud-capability": cap },
        body: JSON.stringify({
          actor: "svc_orders",
          action: "order.refund",
          resource_type: "order",
          resource_id: "ord_1",
        }),
      }),
    );
    expect(recRes.status).toBe(200);

    const routingSvc = new EdgeRoutingPrimitivesService({
      db,
      findProject: async (ref) => makeProject(ref),
      invalidateKeys: async (_ref, keys) => keys.urls.length + keys.tags.length,
    });
    const purgeRes = await routingSvc.purgeCache("proj-sec", {
      urls: ["https://cdn.example.com/a.js"],
      tags: ["blog"],
    });
    expect(purgeRes.status).toBe("succeeded");
    expect(purgeRes.invalidated_count).toBe(2);
    const listed = await routingSvc.listCachePurges("proj-sec");
    expect(listed.length).toBe(1);
  });
});
