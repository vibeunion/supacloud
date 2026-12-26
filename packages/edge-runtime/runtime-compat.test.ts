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
  test("parses compat_epoch and compat_flags in activation manifests and rejects retired or conflicting flags", () => {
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
        compat_flags: ["legacy_json_response_coercion"],
      })),
    ).toThrow(/invalid runtime compatibility settings/);

    expect(() =>
      parseEdgeFunctionActivationManifest(JSON.stringify({
        verify_jwt: false,
        compat_epoch: 2,
        compat_flags: ["legacy_follow_redirect_error"],
      })),
    ).toThrow(/invalid runtime compatibility settings/);

    expect(() =>
      parseEdgeFunctionActivationManifest(JSON.stringify({
        verify_jwt: false,
        compat_epoch: 2,
        compat_flags: ["strict_fetch_cache_mode", "allow_shared_fetch_cache"],
      })),
    ).toThrow(/mutually exclusive/);
  });

  test("unconditionally enforces redirect: 'error' and honors strictFetchCacheMode in outbound fetch policy", async () => {
    const fakeUpstream: typeof globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://example.com/next" },
      })) as unknown as typeof globalThis.fetch;

    const allowedCacheRes = await createEdgeOutboundFetch(
      (async () => new Response("ok", { status: 200 })) as unknown as typeof globalThis.fetch,
      {
        lookupImpl: async () => [{ address: "93.184.216.34" }],
        strictFetchCacheMode: false,
      },
    )("https://example.com/resource", { cache: "force-cache" });
    expect(allowedCacheRes.status).toBe(200);

    const optOutCacheFetch = createEdgeOutboundFetch(fakeUpstream, {
      lookupImpl: async () => [{ address: "93.184.216.34" }],
      strictFetchCacheMode: false,
    });
    await expect(optOutCacheFetch("https://example.com/start", { redirect: "error" }))
      .rejects.toThrow(/redirect: 'error' policy/);

    const modernFetch = createEdgeOutboundFetch(fakeUpstream, {
      lookupImpl: async () => [{ address: "93.184.216.34" }],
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

    // 1. Omitted compat defaults to hardened Epoch 2: non-Response return rejects with 500 TypeError
    const defaultRes = await pool.dispatch({
      functionId: "proj1_fn_default_v2",
      functionPath: fnPath,
      projectRoot,
      projectRef: "proj1",
      env: {},
      request: new Request("http://edge.local/coerce"),
    });
    expect(defaultRes.status).toBe(500);
    await defaultRes.text();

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

    // 4. Epoch 2 with `allow_shared_fetch_cache` toggles strictFetchCacheMode while keeping Response enforcement
    const cacheOptOutInspectRes = await pool.dispatch({
      functionId: "proj1_fn_v2_cache_optout",
      functionPath: fnPath,
      projectRoot,
      projectRef: "proj1",
      compat: {
        compat_epoch: 2,
        compat_flags: ["allow_shared_fetch_cache"],
      },
      env: {},
      request: new Request("http://edge.local/inspect"),
    });
    expect(cacheOptOutInspectRes.status).toBe(200);
    expect(await cacheOptOutInspectRes.json()).toEqual({
      epoch: 2,
      flags: {
        strictFetchRedirectError: true,
        strictFetchCacheMode: false,
        strictResponseType: true,
      },
      rawFlags: ["allow_shared_fetch_cache"],
    });

    // 5. Retired compat_epoch 1 fails preheat deterministically with retirement message
    const retiredPreheat = await pool.preheatIdleWorkers(
      "proj1_fn_retired_v1",
      fnPath,
      projectRoot,
      {},
      {
        projectRef: "proj1",
        compat: { compat_epoch: 1 },
      },
    );
    expect(retiredPreheat.succeeded).toBe(0);
    expect(retiredPreheat.error).toContain("has been retired");

    // 6. Future unsupported compat_epoch > maxSupportedEpoch fails preheat deterministically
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
