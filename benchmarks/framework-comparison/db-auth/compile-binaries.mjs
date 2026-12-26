import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bundleStage1AotArtifact,
  compileDerivedDeliveryBinary,
  compileStandaloneBunBinary,
  derivePgoOptimizedDeliveryBinary,
} from "../../../packages/compiler/dist/index.js";

const dbAuthDir = dirname(fileURLToPath(import.meta.url));
const benchRoot = resolve(dbAuthDir, "..");
const standaloneEntry = resolve(dbAuthDir, "standalone-native.ts");

const args = process.argv.slice(2);
const enablePgo = args.includes("--pgo") || process.env.BENCH_ENABLE_PGO === "1";
const positional = args.filter((a) => !a.startsWith("--"));
const buildDir = positional[0];
if (!buildDir) {
  throw new Error("Usage: bun db-auth/compile-binaries.mjs <buildDir> [--pgo]");
}

const stage1Dir = resolve(buildDir, "stage1-bundle");
const supacloudStage2AotBin = resolve(buildDir, "supacloud-db-auth-stage2-aot");
const supacloudBytecodeBin = resolve(buildDir, "supacloud-db-auth-bytecode");

const stage1 = await bundleStage1AotArtifact({
  entrypoint: standaloneEntry,
  outdir: stage1Dir,
  cwd: benchRoot,
  pureAot: true,
});
if (!stage1.aotTsPath || !stage1.aotTsSha256) {
  throw new Error("Expected Stage-1 index.aot.ts to be emitted for db-auth/standalone-native.ts");
}

async function runDbAuthPgoWarmup(ctx) {
  const child = spawn(ctx.instrumentedBinaryPath, ["--port", "0"], {
    env: {
      ...process.env,
      ...ctx.orderEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let port = 0;
  let buffer = "";
  let stderr = "";
  try {
    port = await new Promise((resolvePort, rejectPort) => {
      const timer = setTimeout(() => rejectPort(new Error(`PGO warmup server timed out: ${stderr}`)), 15_000);
      child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
      child.stdout.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const idx = buffer.indexOf("\n");
        if (idx === -1) return;
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        try {
          const evt = JSON.parse(line);
          if (evt.event === "ready" && typeof evt.port === "number") {
            clearTimeout(timer);
            resolvePort(evt.port);
          }
        } catch {
          // ignore non-JSON startup noise
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        rejectPort(new Error(`PGO warmup server exited early (${String(code)}): ${stderr}`));
      });
    });

    const baseUrl = `http://127.0.0.1:${String(port)}`;
    // Always exercise unauthenticated /auth/me + validation error paths; if credentials are provided, exercise full login -> me -> profile loop.
    await fetch(`${baseUrl}/auth/me`).catch(() => undefined);
    await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "bad", password: "short" }),
    }).catch(() => undefined);
    const warmupEmail = process.env.BENCH_WARMUP_EMAIL;
    const warmupPassword = process.env.BENCH_WARMUP_PASSWORD;
    if (warmupEmail && warmupPassword) {
      const loginRes = await fetch(`${baseUrl}/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: warmupEmail, password: warmupPassword }),
      });
      if (loginRes.ok) {
        const loginJson = await loginRes.json();
        const token = loginJson.token;
        for (let i = 0; i < 8; i += 1) {
          await fetch(`${baseUrl}/auth/me`, { headers: { authorization: `Bearer ${token}` } });
        }
        await fetch(`${baseUrl}/auth/profile`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ displayName: loginJson.user?.displayName ?? "Bench User", bio: loginJson.user?.bio ?? "" }),
        });
      }
    }
  } finally {
    child.kill("SIGTERM");
    await new Promise((done) => {
      const killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        done();
      }, 5_000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        done();
      });
    });
  }
}

const usePgo = enablePgo && Boolean(process.env.DATABASE_URL);
const [stage2Aot, bytecodeBin] = await Promise.all([
  usePgo
    ? derivePgoOptimizedDeliveryBinary({
        bundlePath: stage1.aotTsPath,
        expectedSha256: stage1.aotTsSha256,
        outfile: supacloudStage2AotBin,
        mode: "aot",
        pureAot: true,
        saveOrderPath: resolve(buildDir, "supacloud-db-auth.aot.order"),
        warmupProbe: runDbAuthPgoWarmup,
      })
    : compileDerivedDeliveryBinary({
        bundlePath: stage1.aotTsPath,
        expectedSha256: stage1.aotTsSha256,
        outfile: supacloudStage2AotBin,
        mode: "aot",
        pureAot: true,
      }),
  compileStandaloneBunBinary({
    entrypoint: standaloneEntry,
    outfile: supacloudBytecodeBin,
    cwd: benchRoot,
    mode: "bytecode",
    pureAot: true,
    verifyZeroEval: true,
  }),
]);

console.log(JSON.stringify({
  stage1AotTsBytes: stage1.aotTsBytes,
  stage2AotBytes: stage2Aot.bytes,
  bytecodeBytes: bytecodeBin.bytes,
  pgoEnabled: usePgo,
  ...(usePgo && "pgoOrderSha256" in stage2Aot
    ? {
        pgoOrderSha256: stage2Aot.pgoOrderSha256,
        pgoRecordedSymbols: stage2Aot.pgoRecordedSymbols,
      }
    : {}),
}));
