import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFrontendTarZstd } from "@supacloud/delivery/frontend-archive";
import {
  ApplicationActiveStorage,
  ApplicationDeploymentEvidenceStorage,
  FrontendReleaseError,
  OpsdFrontendReleaseClient,
  RustOpsdService,
} from "../../src/services/rust-opsd.service";
import { runtimeInput } from "../helpers/application-runtime";

const MOCK_ORIGIN = ["http", "://127.0.0.1:19110"].join("");

describe("Wave 2 supacloud-opsd frontend & application release host orchestration", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "opsd-wave2-rpc-"));
  });

  afterEach(async () => {
    Bun.spawnSync({ cmd: ["chmod", "-R", "u+w", root] });
    await rm(root, { recursive: true, force: true });
  });

  test("forwards frontend release lifecycle & CAS activation over HTTP /v1/ops/release-rpc/*", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const svc = new RustOpsdService({
      opsdBaseUrl: MOCK_ORIGIN,
      opsdControlToken: "tok-wave2",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ url, body });
        if (url.endsWith("/frontend.status")) {
          return Response.json({
            ok: true,
            result: {
              activeReleaseId: "a".repeat(64),
              activeBuildDir: "/var/supacloud/frontends/demo/web/releases/" + "a".repeat(64) + "/build",
              hasActiveRelease: true,
              hasUnresolvedActivation: false,
            },
          });
        }
        if (url.endsWith("/frontend.recover_batch")) {
          return Response.json({ ok: true, result: { recovered: 3 } });
        }
        return Response.json({ ok: true, result: { supported: true } });
      },
    });

    await svc.frontendRelease.assertMutationSupported("demo", "web");
    expect(await svc.frontendRelease.hasActiveRelease("demo", "web")).toBe(true);
    expect(await svc.frontendRelease.activeReleaseId("demo", "web")).toBe("a".repeat(64));
    expect(await svc.frontendRelease.recoverAvailableBatch("worker-1", 16)).toBe(3);

    expect(calls.map((c) => c.url)).toEqual([
      `${MOCK_ORIGIN}/v1/ops/release-rpc/frontend.assert_supported`,
      `${MOCK_ORIGIN}/v1/ops/release-rpc/frontend.status`,
      `${MOCK_ORIGIN}/v1/ops/release-rpc/frontend.status`,
      `${MOCK_ORIGIN}/v1/ops/release-rpc/frontend.recover_batch`,
    ]);
  });

  test("executes real compiled supacloud-opsd Rust engine for tar.zst archive, blobs, active CAS & evidence", async () => {
    const feRoot = join(root, "frontends");
    const depDir = join(feRoot, "proj123", "dep123");
    await mkdir(depDir, { recursive: true });
    await writeFile(
      join(depDir, "deployment.json"),
      JSON.stringify({
        id: "dep123",
        project_ref: "proj123",
        framework: "static",
        domain: "site.local",
      }),
    );

    const client = new OpsdFrontendReleaseClient({ baseDir: feRoot });
    const htmlBytes = new TextEncoder().encode("<!doctype html><h1>Rust Opsd Wave 2</h1>");
    const archiveBuf = await createFrontendTarZstd(new Map([["index.html", htmlBytes]]));
    const archiveSha = createHash("sha256").update(archiveBuf).digest("hex");

    const upload = await client.prepareReleaseUpload("proj123", "dep123", archiveBuf.byteLength);
    await upload.write(new Uint8Array(archiveBuf));
    const staged = await upload.finish(archiveSha);
    const created = await client.createRelease("proj123", "dep123", staged);

    expect(created.release_id).toBe(archiveSha);
    expect(created.file_count).toBe(1);

    const listed = await client.listReleases("proj123", "dep123", { limit: 10 });
    expect(listed.releases).toHaveLength(1);
    expect(listed.releases[0]?.release_id).toBe(archiveSha);

    // Verify SSR deployments are rejected by Rust engine with 409 FRONTEND_RELEASE_SSR_UNSUPPORTED
    const ssrDir = join(feRoot, "proj123", "ssr123");
    await mkdir(ssrDir, { recursive: true });
    await writeFile(
      join(ssrDir, "deployment.json"),
      JSON.stringify({
        id: "ssr123",
        project_ref: "proj123",
        framework: "sveltekit",
        domain: "ssr.local",
      }),
    );
    await expect(client.assertMutationSupported("proj123", "ssr123")).rejects.toBeInstanceOf(
      FrontendReleaseError,
    );

    // Verify real Rust ApplicationActiveStorage & ApplicationDeploymentEvidenceStorage CAS
    const stateDir = join(root, "app-state");
    const activeStore = new ApplicationActiveStorage(stateDir);
    const rt = runtimeInput();
    const record = {
      schema: "supacloud.application-active.v1" as const,
      runtime: rt,
      configurationDigest: "c".repeat(64),
    };
    expect(await activeStore.read(rt)).toBeNull();
    await activeStore.write(record, null);
    expect((await activeStore.read(rt))?.runtime.activationId).toBe(rt.activationId);
    await activeStore.confirm(record);
    await activeStore.clear(rt, rt.activationId);
    expect(await activeStore.read(rt)).toBeNull();

    const evidenceStore = new ApplicationDeploymentEvidenceStorage(stateDir);
    expect(await evidenceStore.read("demo", "reviews", "test")).toBeNull();
  });
});
