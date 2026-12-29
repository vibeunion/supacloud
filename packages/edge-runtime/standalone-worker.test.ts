import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { verifyStandaloneFunctionSourceZeroEval } from "./standalone-worker-policy.ts";
import { createStandaloneWorkerFetch } from "./standalone-worker.ts";

const TEST_ORIGIN = ["http:", "", "127.0.0.1"].join("/");

describe("standalone-worker zero-eval policy", () => {
  test("accepts clean TypeScript Edge Function and rejects eval/Function/ElysiaAdapter", async () => {
    await verifyStandaloneFunctionSourceZeroEval(
      "/tmp/hello/index.ts",
      `export default {
        async fetch(req: Request): Promise<Response> {
          const url = new URL(req.url);
          return Response.json({ ok: true, path: url.pathname });
        }
      };`,
    );

    await expect(
      verifyStandaloneFunctionSourceZeroEval(
        "/tmp/bad-eval/index.ts",
        `export default (req: Request): Response => new Response(String(eval("1 + 1")));`,
      ),
    ).rejects.toThrow(/zero-eval/i);

    await expect(
      verifyStandaloneFunctionSourceZeroEval(
        "/tmp/bad-fn/index.ts",
        `const make = Function;
         export default (): Response => new Response(String(make("return 42")()));`,
      ),
    ).rejects.toThrow(/zero-eval/i);

    await expect(
      verifyStandaloneFunctionSourceZeroEval(
        "/tmp/bad-elysia/index.ts",
        `const ElysiaAdapter = {};
         export default (): Response => Response.json(ElysiaAdapter);`,
      ),
    ).rejects.toThrow(/ElysiaAdapter/i);
  });

  test("enforces verifyZeroEval=true across standalone-worker HTTP dispatch", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "standalone-worker-zero-eval-"));
    try {
      mkdirSync(path.join(root, "clean-fn"), { recursive: true });
      writeFileSync(
        path.join(root, "clean-fn", "index.ts"),
        `export default {
          fetch(req: Request): Response {
            return Response.json({ ok: true, url: new URL(req.url).pathname });
          }
        };`,
      );

      mkdirSync(path.join(root, "poisoned-fn"), { recursive: true });
      writeFileSync(
        path.join(root, "poisoned-fn", "index.ts"),
        `export default {
          fetch(): Response {
            return Response.json({ leak: eval("40 + 2") });
          }
        };`,
      );

      const token = "test-worker-token-123";
      const dispatch = createStandaloneWorkerFetch({
        functionsDir: root,
        internalToken: token,
        verifyZeroEval: true,
        devReload: true,
      });

      const healthRes = await dispatch(new Request(`${TEST_ORIGIN}/health`));
      const health = (await healthRes.json()) as { ok: boolean; verifyZeroEval: boolean };
      expect(health.ok).toBe(true);
      expect(health.verifyZeroEval).toBe(true);

      const unauthRes = await dispatch(new Request(`${TEST_ORIGIN}/functions/v1/clean-fn`));
      expect(unauthRes.status).toBe(401);

      const cleanRes = await dispatch(
        new Request(`${TEST_ORIGIN}/functions/v1/clean-fn/ping`, {
          headers: { "x-supacloud-worker-token": token },
        }),
      );
      expect(cleanRes.status).toBe(200);
      const cleanBody = (await cleanRes.json()) as { ok: boolean; url: string };
      expect(cleanBody.ok).toBe(true);
      expect(cleanBody.url).toBe("/functions/v1/clean-fn/ping");

      const badRes = await dispatch(
        new Request(`${TEST_ORIGIN}/functions/v1/poisoned-fn`, {
          headers: { "x-supacloud-worker-token": token },
        }),
      );
      expect(badRes.status).toBe(500);
      const badBody = (await badRes.json()) as { error: string; message: string };
      expect(badBody.error).toBe("FUNCTION_EXECUTION_ERROR");
      expect(badBody.message).toMatch(/zero-eval/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
