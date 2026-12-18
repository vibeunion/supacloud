import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseEdgeFunctionActivationManifest } from "./function-activation";
import { createEdgeOutboundFetch } from "./outbound-egress-policy";
import { WorkerPool } from "./worker-pool";

const tempDirs: string[] = [];
const pools: WorkerPool[] = [];

afterEach(async () => {
  while (pools.length > 0) {
    await pools.pop()!.shutdown();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Edge Runtime compatibility epoch & ResolvedCompatFlags execution", () => {
  test("parses compat_epoch and compat_flags in activation manifests and rejects conflicts", () => {
    const legacy = parseEdgeFunctionActivationManifest(JSON.stringify({ verify_jwt: true }));
    expect(legacy.config.compat_epoch).toBeUndefined();
    expect(legacy.config.compat_flags).toBeUndefined();

    const modern = parseEdgeFunctionActivationManifest(JSON.stringify({
      verify_jwt: false,
      compat_epoch: 2,
      compat_flags: ["strict_response_type", "allow_shared_fetch_cache"],
    }));
    expect(modern.config.compat_epoch).toBe(2);
    expect(modern.config.compat_flags).toEqual([
      "allow_shared_fetch_cache",
      "strict_response_type",
    ]);

    expect(() =>
      parseEdgeFunctionActivationManifest(JSON.stringify({
        verify_jwt: false,
        compat_epoch: 2,
        compat_flags: ["strict_response_type", "legacy_json_response_coercion"],
      })),
    ).toThrow(/mutually exclusive/);
  });

  test("enforces strictFetchRedirectError and strictFetchCacheMode in outbound fetch policy", async () => {
    const fakeUpstream: typeof globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://example.com/next" },
      })) as unknown as typeof globalThis.fetch;

    const legacyUpstream: typeof globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      if (String(input) === "https://example.com/start") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://example.com/next" },
        });
      }
      return new Response("legacy-followed", { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const legacyFetch = createEdgeOutboundFetch(legacyUpstream, {
      lookupImpl: async () => [{ address: "93.184.216.34" }],
      maxRedirects: 1,
      strictFetchRedirectError: false,
      strictFetchCacheMode: false,
    });
    const allowedCacheRes = await createEdgeOutboundFetch(
      (async () => new Response("ok", { status: 200 })) as unknown as typeof globalThis.fetch,
      {
        lookupImpl: async () => [{ address: "93.184.216.34" }],
        strictFetchCacheMode: false,
      },
    )("https://example.com/resource", { cache: "force-cache" });
    expect(allowedCacheRes.status).toBe(200);
    const legacyFollowedRes = await legacyFetch("https://example.com/start", { redirect: "error" });
    expect(legacyFollowedRes.status).toBe(200);
    expect(await legacyFollowedRes.text()).toBe("legacy-followed");

    const modernFetch = createEdgeOutboundFetch(fakeUpstream, {
      lookupImpl: async () => [{ address: "93.184.216.34" }],
      strictFetchRedirectError: true,
      strictFetchCacheMode: true,
    });
    await expect(modernFetch("https://example.com/start", { redirect: "error" }))
      .rejects.toThrow(/redirect: 'error' policy/);
    await expect(modernFetch("https://example.com/start", { cache: "force-cache" }))
      .rejects.toThrow(/Unsupported shared fetch cache mode/);
    const standardCacheRes = await createEdgeOutboundFetch(
      (async () => new Response("ok", { status: 200 })) as unknown as typeof globalThis.fetch,
      {
        lookupImpl: async () => [{ address: "93.184.216.34" }],
        strictFetchCacheMode: true,
      },
    )("https://example.com/resource", { cache: "default" });
    expect(standardCacheRes.status).toBe(200);
  });

  test("isolates Worker execution semantics across compat_epoch 1, 2, flag overrides, and rejects unsupported epochs", async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), "edge-compat-worker-"));
    tempDirs.push(projectRoot);
    const fnPath = path.join(projectRoot, "handler.ts");
    writeFileSync(
      fnPath,
      [
        "export default async function handler(req: Request) {",
        "  const url = new URL(req.url);",
        "  const runtimeCompat = (globalThis as unknown as { EdgeRuntime?: { compat?: unknown } }).EdgeRuntime?.compat;",
        '  if (url.pathname === "/inspect") {',
        "    return Response.json(runtimeCompat ?? null);",
        "  }",
        "  // Intentionally return a non-Response object to test strictResponseType vs legacy coercion",
        "  return { coerced: true, compat: runtimeCompat };",
        "}",
      ].join("\n"),
      "utf8",
    );

    const pool = new WorkerPool({
      size: 1,
      requestTimeout: 5_000,
    });
    pools.push(pool);

    // 1. Omitted compat defaults to Epoch 1: plain object return is coerced to 200 JSON
    const legacyRes = await pool.dispatch({
      functionId: "proj1_fn_v1",
      functionPath: fnPath,
      projectRoot,
      projectRef: "proj1",
      env: {},
      request: new Request("http://edge.local/coerce"),
    });
    expect(legacyRes.status).toBe(200);
    const legacyBody = await legacyRes.json() as {
      coerced: boolean;
      compat: { epoch: number; flags: { strictResponseType: boolean } };
    };
    expect(legacyBody.coerced).toBe(true);
    expect(legacyBody.compat.epoch).toBe(1);
    expect(legacyBody.compat.flags.strictResponseType).toBe(false);

    // 2. Epoch 2 enforces strictResponseType: non-Response return rejects with 500 TypeError
    const epoch2CoerceRes = await pool.dispatch({
      functionId: "proj1_fn_v2",
      functionPath: fnPath,
      projectRoot,
      projectRef: "proj1",
      compat: { compat_epoch: 2 },
      env: {},
      request: new Request("http://edge.local/coerce"),
    });
    expect(epoch2CoerceRes.status).toBe(500);
    const epoch2Err = await epoch2CoerceRes.json() as { error: string; name: string };
    expect(epoch2Err.name).toBe("TypeError");
    expect(epoch2Err.error).toContain("must return a Response instance");

    // 3. Epoch 2 valid Response inspect exposes frozen EdgeRuntime.compat
    const epoch2InspectRes = await pool.dispatch({
      functionId: "proj1_fn_v2",
      functionPath: fnPath,
      projectRoot,
      projectRef: "proj1",
      compat: { compat_epoch: 2 },
      env: {},
      request: new Request("http://edge.local/inspect"),
    });
    expect(epoch2InspectRes.status).toBe(200);
    expect(await epoch2InspectRes.json()).toEqual({
      epoch: 2,
      flags: {
        strictFetchRedirectError: true,
        strictFetchCacheMode: true,
        strictResponseType: true,
      },
      rawFlags: [],
    });

    // 4. Epoch 2 with targeted opt-out flag `legacy_json_response_coercion` restores JSON coercion
    const optOutRes = await pool.dispatch({
      functionId: "proj1_fn_v2_optout",
      functionPath: fnPath,
      projectRoot,
      projectRef: "proj1",
      compat: {
        compat_epoch: 2,
        compat_flags: ["legacy_json_response_coercion"],
      },
      env: {},
      request: new Request("http://edge.local/coerce"),
    });
    expect(optOutRes.status).toBe(200);
    const optOutBody = await optOutRes.json() as {
      coerced: boolean;
      compat: { epoch: number; rawFlags: string[]; flags: { strictResponseType: boolean } };
    };
    expect(optOutBody.coerced).toBe(true);
    expect(optOutBody.compat.epoch).toBe(2);
    expect(optOutBody.compat.flags.strictResponseType).toBe(false);
    expect(optOutBody.compat.rawFlags).toEqual(["legacy_json_response_coercion"]);

    // 5. Future unsupported compat_epoch > maxSupportedEpoch fails preheat deterministically
    const futurePreheat = await pool.preheatIdleWorkers(
      "proj1_fn_future",
      fnPath,
      projectRoot,
      {},
      {
        projectRef: "proj1",
        compat: { compat_epoch: 99 },
      },
    );
    expect(futurePreheat.succeeded).toBe(0);
    expect(futurePreheat.error).toContain("exceeds this Edge Runtime host maximum");
  });

  test("initializes EdgeRuntime.compat before module evaluation during preheat", async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), "edge-compat-preheat-"));
    tempDirs.push(projectRoot);
    const fnPath = path.join(projectRoot, "handler.ts");
    writeFileSync(
      fnPath,
      [
        "const initCompat = (globalThis as unknown as { EdgeRuntime?: { compat?: { epoch: number } } }).EdgeRuntime?.compat?.epoch ?? null;",
        "export default function handler() {",
        "  const currentCompat = (globalThis as unknown as { EdgeRuntime?: { compat?: { epoch: number } } }).EdgeRuntime?.compat?.epoch ?? null;",
        "  return Response.json({ initCompat, currentCompat });",
        "}",
      ].join("\n"),
      "utf8",
    );
    const pool = new WorkerPool({ size: 1, requestTimeout: 5_000 });
    pools.push(pool);
    const functionId = "proj_preheat_compat";
    const preheated = await pool.preheatIdleWorkers(
      functionId,
      fnPath,
      projectRoot,
      {},
      { projectRef: "proj_preheat", compat: { compat_epoch: 2 } },
    );
    expect(preheated.succeeded).toBe(1);
    const response = await pool.dispatch({
      functionId,
      functionPath: fnPath,
      projectRoot,
      projectRef: "proj_preheat",
      compat: { compat_epoch: 2 },
      env: {},
      request: new Request("http://edge.local/"),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ initCompat: 2, currentCompat: 2 });
  });

  test("starts workers when the legacy epoch is retired and runs epoch 2", async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), "edge-compat-retired-"));
    tempDirs.push(projectRoot);
    const fnPath = path.join(projectRoot, "handler.ts");
    writeFileSync(
      fnPath,
      "export default function handler() { return new Response('epoch-2'); }\n",
      "utf8",
    );
    const previousMin = process.env.EDGE_RUNTIME_MIN_COMPAT_EPOCH;
    process.env.EDGE_RUNTIME_MIN_COMPAT_EPOCH = "2";
    const pool = new WorkerPool({ size: 1, requestTimeout: 5_000 });
    try {
      pools.push(pool);
      const response = await pool.dispatch({
        functionId: "proj_retired_epoch",
        functionPath: fnPath,
        projectRoot,
        projectRef: "proj_retired",
        compat: { compat_epoch: 2 },
        env: {},
        request: new Request("http://edge.local/"),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("epoch-2");
    } finally {
      await pool.shutdown();
      pools.pop();
      if (previousMin === undefined) delete process.env.EDGE_RUNTIME_MIN_COMPAT_EPOCH;
      else process.env.EDGE_RUNTIME_MIN_COMPAT_EPOCH = previousMin;
    }
  });
});
