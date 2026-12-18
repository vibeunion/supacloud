import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  buildEdgeRuntimeHostCompatDescriptor,
  resolveEdgeRuntimeCompatWindow,
  type EdgeRuntimeCompatFlag,
} from "@supacloud/delivery/runtime-compat";

const functionsRoot = await mkdtemp(join(homedir(), ".supacloud-function-runtime-compat-"));
const originalFunctionsDir = process.env.EDGE_FUNCTIONS_DIR;
const originalRuntimeInternal = process.env.EDGE_RUNTIME_INTERNAL;
const originalFetch = globalThis.fetch;

process.env.EDGE_FUNCTIONS_DIR = functionsRoot;
process.env.EDGE_RUNTIME_INTERNAL = "127.0.0.1:65535";

const { edgeFunctionService, getVersionedArtifactPath } = await import(
  "../../src/services/edge-function.service"
);

const RUNTIME_INSTANCE_ID = "00000000-0000-4000-8000-000000000001";
const LOADED_REVISION = `hmac-sha256:${"a".repeat(64)}`;
const ENV_PROOF = `hmac-sha256:${"b".repeat(64)}`;
const FOREGROUND_MODULE_PROOF = `hmac-sha256:${"c".repeat(64)}`;
const BACKGROUND_MODULE_PROOF = `hmac-sha256:${"d".repeat(64)}`;

type ActivationDocument = {
  verify_jwt?: boolean;
  version?: string;
  compat_epoch?: number;
  compat_flags?: string[];
  _supacloud_activation?: {
    activation_id: string;
    activation_generation: number;
  };
};

async function activeDocument(ref: string, slug: string): Promise<ActivationDocument | null> {
  try {
    return JSON.parse(
      await readFile(join(functionsRoot, ref, `${slug}.config.json`), "utf8"),
    ) as ActivationDocument;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function candidateDocument(
  ref: string,
  slug: string,
  activationId: string,
): Promise<ActivationDocument> {
  return JSON.parse(await readFile(join(
    functionsRoot,
    ref,
    ".activation-generations",
    slug,
    `${activationId}.json`,
  ), "utf8")) as ActivationDocument;
}

function activationControlAck(
  activationId: string,
  state: "fenced" | "commit_pending" | "committed" | "aborted" | "uncertain",
  generation: number,
) {
  return {
    schema: "supacloud.edge-runtime-function-activation.v1",
    activation_id: activationId,
    state,
    runtime_instance_id: RUNTIME_INSTANCE_ID,
    foreground_generation: generation,
    background_generation: generation,
    cancelled_queued: 0,
  };
}

function preheatRotation() {
  return {
    generation: 2,
    attempted: 0,
    idleRetired: 0,
    busyTainted: 0,
    alreadyTainted: 0,
    immediateReplacements: 0,
  };
}

function preheatPool(attestation: object) {
  return {
    attempted: 1,
    succeeded: 1,
    cacheHits: 0,
    cacheMisses: 1,
    durationMs: 1,
    attestation,
    rotation: preheatRotation(),
  };
}

async function preheatAck(input: string, init?: RequestInit) {
  const url = new URL(input);
  const segments = url.pathname.split("/");
  const ref = segments.at(-2)!;
  const slug = segments.at(-1)!;
  const headers = new Headers(init?.headers);
  const activationId = headers.get("x-supacloud-activation-id")!;
  const requestedVersion = headers.get("x-supacloud-function-version")!;
  const candidate = await candidateDocument(ref, slug, activationId);
  const artifactPath = await getVersionedArtifactPath(ref, slug, requestedVersion);
  if (!artifactPath) throw new Error("Test candidate artifact is unavailable");
  const artifactSha256 = createHash("sha256")
    .update(await readFile(artifactPath))
    .digest("hex");
  const identity = {
    schema: "supacloud.edge-runtime-preheat-attestation.v1",
    project_ref: ref,
    function_slug: slug,
    requested_version: requestedVersion,
    target_version: requestedVersion,
    resolved_version: requestedVersion,
    artifact_sha256: artifactSha256,
    verify_jwt: candidate.verify_jwt !== false,
    activation_id: activationId,
    runtime_instance_id: RUNTIME_INSTANCE_ID,
    tenant_env: {
      loaded_revision: LOADED_REVISION,
      env_proof: ENV_PROOF,
      load_state: "loaded",
      load_source: "management_api",
    },
    module_loaded: true,
  };
  const foreground = {
    ...identity,
    execution_profile: "foreground",
    module_env_proof: FOREGROUND_MODULE_PROOF,
  };
  const background = {
    ...identity,
    execution_profile: "background",
    module_env_proof: BACKGROUND_MODULE_PROOF,
  };
  return {
    preheated: `${ref}_${slug}_v${requestedVersion}`,
    version: requestedVersion,
    success: true,
    attestation: foreground,
    foreground: preheatPool(foreground),
    background: preheatPool(background),
  };
}

class FakeCompatRuntime {
  readonly calls: string[] = [];
  readonly fenced = new Set<string>();
  hostWindow = resolveEdgeRuntimeCompatWindow();
  compatUnavailable = false;

  fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (init?.redirect !== "error") {
      throw new Error("Runtime control requests must reject redirects");
    }
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const activationId = headers.get("x-supacloud-activation-id")!;
    this.calls.push(url.pathname);
    if (url.pathname === "/internal/runtime-compat") {
      if (this.compatUnavailable) return new Response("Not Found", { status: 404 });
      return Response.json(buildEdgeRuntimeHostCompatDescriptor(this.hostWindow));
    }
    if (url.pathname.includes("/internal/function-activation/")) {
      return this.activationControl(url, activationId);
    }
    if (url.pathname.includes("/preheat/")) {
      return Response.json(await preheatAck(String(input), init));
    }
    throw new Error(`Unexpected runtime request: ${url.pathname}`);
  }) as typeof fetch;

  private async activationControl(url: URL, activationId: string): Promise<Response> {
    const segments = url.pathname.split("/");
    const action = segments.at(-1)!;
    const slug = segments.at(-2)!;
    const ref = segments.at(-3)!;
    if (action === "begin") {
      this.fenced.add(activationId);
      return Response.json(activationControlAck(activationId, "fenced", 1));
    }
    const activeId = (await activeDocument(ref, slug))?._supacloud_activation?.activation_id;
    if (action === "status") {
      if (activeId === activationId) {
        return Response.json(activationControlAck(
          activationId,
          this.fenced.has(activationId) ? "commit_pending" : "committed",
          2,
        ));
      }
      return Response.json(activationControlAck(
        activationId,
        this.fenced.has(activationId) ? "fenced" : "uncertain",
        1,
      ));
    }
    if (action === "commit") {
      if (activeId !== activationId) {
        return Response.json(activationControlAck(activationId, "uncertain", 1), {
          status: 409,
        });
      }
      this.fenced.delete(activationId);
      return Response.json(activationControlAck(activationId, "committed", 2));
    }
    if (action === "abort") {
      if (activeId === activationId) {
        return Response.json(activationControlAck(activationId, "committed", 2));
      }
      if (this.fenced.delete(activationId)) {
        return Response.json(activationControlAck(activationId, "aborted", 1));
      }
      return Response.json(activationControlAck(activationId, "uncertain", 1), {
        status: 409,
      });
    }
    throw new Error(`Unexpected activation action: ${action}`);
  }
}

async function deployConditional(
  runtime: FakeCompatRuntime,
  request: {
    ref: string;
    slug: string;
    code: string;
    config?: {
      verify_jwt?: boolean;
      compat_epoch?: number;
      compat_flags?: EdgeRuntimeCompatFlag[];
    };
  },
) {
  globalThis.fetch = runtime.fetch;
  const current = await edgeFunctionService.getConfig(request.ref, request.slug);
  return edgeFunctionService.deployRelease({
    ...request,
    expectedActiveVersion: current.version ?? "absent",
    expectedActivationId: current.activation_id,
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  if (originalFunctionsDir === undefined) delete process.env.EDGE_FUNCTIONS_DIR;
  else process.env.EDGE_FUNCTIONS_DIR = originalFunctionsDir;
  if (originalRuntimeInternal === undefined) delete process.env.EDGE_RUNTIME_INTERNAL;
  else process.env.EDGE_RUNTIME_INTERNAL = originalRuntimeInternal;
  await rm(functionsRoot, { recursive: true, force: true });
});

describe("edgeFunctionService runtime compatibility epochs and flags", () => {
  test("persists compat_epoch and normalized compat_flags across deploy and config update", async () => {
    const runtime = new FakeCompatRuntime();
    const ref = "proj_runtime_compat_persist";
    const slug = "compat-fn";

    const deployed = await deployConditional(runtime, {
      ref,
      slug,
      code: "export default { fetch: () => new Response('ok') };",
      config: {
        verify_jwt: true,
        compat_epoch: 2,
        compat_flags: ["allow_shared_fetch_cache", "legacy_json_response_coercion"],
      },
    });
    expect(deployed.success).toBe(true);
    expect(deployed.config?.compat_epoch).toBe(2);
    expect(deployed.config?.compat_flags).toEqual([
      "allow_shared_fetch_cache",
      "legacy_json_response_coercion",
    ]);
    expect(runtime.calls).toContain("/internal/runtime-compat");

    const persisted = await edgeFunctionService.getConfig(ref, slug);
    expect(persisted.compat_epoch).toBe(2);
    expect(persisted.compat_flags).toEqual([
      "allow_shared_fetch_cache",
      "legacy_json_response_coercion",
    ]);
    const document = await activeDocument(ref, slug);
    expect(document?.compat_epoch).toBe(2);
    expect(document?.compat_flags).toEqual([
      "allow_shared_fetch_cache",
      "legacy_json_response_coercion",
    ]);

    const updated = await edgeFunctionService.updateConfig(
      ref,
      slug,
      {
        verify_jwt: true,
        compat_epoch: 1,
        compat_flags: ["strict_response_type"],
      },
      persisted.activation_id,
    );
    expect(updated.compat_epoch).toBe(1);
    expect(updated.compat_flags).toEqual(["strict_response_type"]);
    const afterUpdate = await edgeFunctionService.getConfig(ref, slug);
    expect(afterUpdate.compat_epoch).toBe(1);
    expect(afterUpdate.compat_flags).toEqual(["strict_response_type"]);
  });

  test("keeps legacy unannotated Functions without compat fields", async () => {
    const runtime = new FakeCompatRuntime();
    const ref = "proj_runtime_compat_legacy";
    const slug = "legacy-fn";

    const deployed = await deployConditional(runtime, {
      ref,
      slug,
      code: "export default { fetch: () => new Response('legacy') };",
      config: { verify_jwt: true },
    });
    expect(deployed.success).toBe(true);
    expect(deployed.config?.compat_epoch).toBeUndefined();
    expect(deployed.config?.compat_flags).toBeUndefined();
    expect(runtime.calls).not.toContain("/internal/runtime-compat");
    const persisted = await edgeFunctionService.getConfig(ref, slug);
    expect(persisted.compat_epoch).toBeUndefined();
    expect(persisted.compat_flags).toBeUndefined();
  });

  test("blocks artifacts whose compat_epoch exceeds the host window with HTTP 503", async () => {
    const runtime = new FakeCompatRuntime();
    runtime.hostWindow = resolveEdgeRuntimeCompatWindow({
      minSupportedEpoch: 1,
      maxSupportedEpoch: 1,
      currentEpoch: 1,
      deprecatedBelowEpoch: null,
    });
    const ref = "proj_runtime_compat_too_new";
    const slug = "future-fn";

    const rejected = await deployConditional(runtime, {
      ref,
      slug,
      code: "export default { fetch: () => new Response('future') };",
      config: { verify_jwt: true, compat_epoch: 2 },
    });
    expect(rejected.success).toBe(false);
    expect(rejected.error_status).toBe(503);
    expect(rejected.error_code).toBe("SERVICE_UNAVAILABLE");
    expect(rejected.error).toContain("exceeds this Edge Runtime host maximum");
    expect(await activeDocument(ref, slug)).toBeNull();
    expect(runtime.calls).toContain("/internal/runtime-compat");
    expect(runtime.calls.some((path) => path.endsWith("/begin"))).toBe(false);
  });

  test("blocks config updates above the host window with a 503 service-unavailable error", async () => {
    const runtime = new FakeCompatRuntime();
    const ref = "proj_runtime_compat_update_window";
    const slug = "update-window";
    const deployed = await deployConditional(runtime, {
      ref,
      slug,
      code: "export default { fetch: () => new Response('legacy') };",
      config: { verify_jwt: true },
    });
    expect(deployed.success).toBe(true);
    const current = await edgeFunctionService.getConfig(ref, slug);

    runtime.hostWindow = resolveEdgeRuntimeCompatWindow({
      minSupportedEpoch: 1,
      maxSupportedEpoch: 1,
      currentEpoch: 1,
      deprecatedBelowEpoch: null,
    });
    const failure = await edgeFunctionService.updateConfig(
      ref,
      slug,
      { compat_epoch: 2 },
      current.activation_id,
    ).then(
      () => null,
      (error: unknown) => error as {
        statusCode?: number;
        code?: string;
        message: string;
      },
    );
    expect(failure).not.toBeNull();
    expect(failure?.statusCode).toBe(503);
    expect(failure?.code).toBe("SERVICE_UNAVAILABLE");
    expect(failure?.message).toContain("exceeds this Edge Runtime host maximum");
    const unchanged = await edgeFunctionService.getConfig(ref, slug);
    expect(unchanged.compat_epoch).toBeUndefined();
  });

  test("accepts flags-only config updates and keeps subsequent reads manageable", async () => {
    const runtime = new FakeCompatRuntime();
    const ref = "proj_runtime_compat_flags_only";
    const slug = "flags-only-fn";
    const deployed = await deployConditional(runtime, {
      ref,
      slug,
      code: "export default { fetch: () => new Response('ok') };",
      config: { verify_jwt: true },
    });
    expect(deployed.success).toBe(true);
    const before = await edgeFunctionService.getConfig(ref, slug);
    const updated = await edgeFunctionService.updateConfig(
      ref,
      slug,
      { compat_flags: ["strict_response_type"] },
      before.activation_id,
    );
    expect(updated.compat_epoch).toBeUndefined();
    expect(updated.compat_flags).toEqual(["strict_response_type"]);
    const reread = await edgeFunctionService.getConfig(ref, slug);
    expect(reread.compat_epoch).toBeUndefined();
    expect(reread.compat_flags).toEqual(["strict_response_type"]);
  });

  test("fails closed with 503 when the runtime does not advertise a compatibility window", async () => {
    const runtime = new FakeCompatRuntime();
    runtime.compatUnavailable = true;
    const deployed = await deployConditional(runtime, {
      ref: "proj_runtime_compat_missing_descriptor",
      slug: "compat-fn",
      code: "export default { fetch: () => new Response('ok') };",
      config: { verify_jwt: true, compat_epoch: 2 },
    });
    expect(deployed.success).toBe(false);
    expect(deployed.error_status).toBe(503);
    expect(deployed.error).toContain("compatibility descriptor");
  });

  test("upgrades an unversioned legacy Function to epoch 2 after epoch 1 is retired", async () => {
    const runtime = new FakeCompatRuntime();
    runtime.hostWindow = resolveEdgeRuntimeCompatWindow({
      minSupportedEpoch: 2,
      maxSupportedEpoch: 2,
      currentEpoch: 2,
      deprecatedBelowEpoch: 2,
    });
    const ref = "proj_runtime_compat_legacy_retired";
    const slug = "legacy-upgrade";
    await mkdir(join(functionsRoot, ref), { recursive: true });
    await writeFile(
      join(functionsRoot, ref, `${slug}.js`),
      "export default { fetch: () => new Response('legacy') };\n",
    );
    await writeFile(
      join(functionsRoot, ref, `${slug}.config.json`),
      JSON.stringify({ verify_jwt: true }),
    );
    globalThis.fetch = runtime.fetch;
    const current = await edgeFunctionService.getConfig(ref, slug);
    const deployed = await edgeFunctionService.deployRelease({
      ref,
      slug,
      code: "export default { fetch: () => new Response('epoch2') };",
      config: { verify_jwt: true, compat_epoch: 2 },
      expectedActiveVersion: "0",
      expectedActivationId: current.activation_id,
    });
    expect(deployed.success).toBe(true);
    expect(deployed.config?.compat_epoch).toBe(2);
    const persisted = await activeDocument(ref, slug);
    expect(persisted?.compat_epoch).toBe(2);
  });

  test("updates config on an unversioned legacy Function while retiring epoch 1", async () => {
    const runtime = new FakeCompatRuntime();
    runtime.hostWindow = resolveEdgeRuntimeCompatWindow({
      minSupportedEpoch: 2,
      maxSupportedEpoch: 2,
      currentEpoch: 2,
      deprecatedBelowEpoch: 2,
    });
    const ref = "proj_runtime_compat_legacy_config";
    const slug = "legacy-config-update";
    await mkdir(join(functionsRoot, ref), { recursive: true });
    await writeFile(
      join(functionsRoot, ref, `${slug}.js`),
      "export default { fetch: () => new Response('legacy') };\n",
    );
    await writeFile(
      join(functionsRoot, ref, `${slug}.config.json`),
      JSON.stringify({ verify_jwt: true }),
    );
    globalThis.fetch = runtime.fetch;
    const before = await edgeFunctionService.getConfig(ref, slug);
    const updated = await edgeFunctionService.updateConfig(
      ref,
      slug,
      { compat_epoch: 2 },
      before.activation_id,
    );
    expect(updated.compat_epoch).toBe(2);
  });
});
