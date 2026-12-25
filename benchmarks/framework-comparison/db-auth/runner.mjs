import { cpus, arch, platform, release, tmpdir } from "node:os";
import { spawn, execFile } from "node:child_process";
import { appendFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { promisify } from "node:util";

import {
  DB_POOL_MAX,
  PBKDF2_ITERATIONS,
  generateAuthKeyMaterial,
  resetTransientAuthRows,
  seedAuthDatabase,
} from "./shared.mjs";

const exec = promisify(execFile);
const HOST = "127.0.0.1";
const dbAuthDir = dirname(fileURLToPath(import.meta.url));
const benchRoot = resolve(dbAuthDir, "..");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = "true";
    }
  }
  return out;
}

function posInt(raw, fallback, label) {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --${label}: ${raw}`);
  return n;
}

const opts = parseArgs(process.argv.slice(2));
const requests = posInt(opts.requests, 3_000, "requests");
const rounds = posInt(opts.rounds, 5, "rounds");
const concurrency = posInt(opts.concurrency, 64, "concurrency");
const warmup = posInt(opts.warmup, Math.min(300, requests), "warmup");
const outputJsonPath = opts.output ? resolve(process.cwd(), opts.output) : resolve(benchRoot, "db-auth-report.json");
const outputMdPath = outputJsonPath.replace(/\.json$/i, ".md");

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required to run the PostgreSQL + User Authentication benchmark");
}

const keyMaterial = generateAuthKeyMaterial();
const fixtures = await seedAuthDatabase(databaseUrl, keyMaterial);

const childEnv = {
  ...process.env,
  NODE_NO_WARNINGS: "1",
  DATABASE_URL: databaseUrl,
  BENCH_JWT_PRIVATE_JWK: JSON.stringify(keyMaterial.privateJwk),
  BENCH_JWT_PUBLIC_JWK: JSON.stringify(keyMaterial.publicJwk),
  BENCH_JWT_PRIVATE_PEM: keyMaterial.privatePem,
  BENCH_JWT_PUBLIC_PEM: keyMaterial.publicPem,
};

const scenarios = [
  {
    id: "auth-me",
    title: "GET /auth/me (ES256 JWT + PG18 Live Session Join)",
    method: "GET",
    path: "/auth/me",
    headers: [`Authorization: Bearer ${fixtures.activeToken}`],
    body: undefined,
    expectSubset: false,
    expected: {
      ok: true,
      id: "user_001",
      email: "user001@example.com",
      displayName: "User 001",
      tenantId: "tenant_alpha",
      role: "member",
    },
  },
  {
    id: "auth-profile-update",
    title: "POST /auth/profile (ES256 JWT + RBAC + PG18 Session & UPDATE RETURNING)",
    method: "POST",
    path: "/auth/profile",
    headers: [`Authorization: Bearer ${fixtures.profileToken}`],
    body: JSON.stringify({ displayName: "Cloud Verified User" }),
    expectSubset: false,
    expected: {
      ok: true,
      id: "user_003",
      email: "user003@example.com",
      displayName: "Cloud Verified User",
      tenantId: "tenant_alpha",
      role: "member",
    },
  },
  {
    id: "auth-login",
    title: "POST /auth/login (PBKDF2-SHA256 + PG18 Session INSERT + ES256 Sign)",
    method: "POST",
    path: "/auth/login",
    headers: [],
    body: JSON.stringify(fixtures.loginCredentials),
    expectSubset: true,
    expected: {
      ok: true,
      userId: "user_002",
      tenantId: "tenant_alpha",
      role: "member",
      tokenType: "Bearer",
    },
  },
];

const buildDir = await mkdtemp(resolve(tmpdir(), "supacloud-db-auth-bench-"));
const loadgenBin = resolve(buildDir, "loadgen");
const ginBin = resolve(buildDir, "gin-db-auth");
const supacloudStage2AotBin = resolve(buildDir, "supacloud-db-auth-stage2-aot");
const supacloudBytecodeBin = resolve(buildDir, "supacloud-db-auth-bytecode");
const serverMjs = resolve(dbAuthDir, "server.mjs");

async function freePort() {
  const s = createServer();
  await new Promise((res, rej) => {
    s.once("error", rej);
    s.listen({ host: HOST, port: 0 }, res);
  });
  const addr = s.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise((res, rej) => s.close((e) => (e ? rej(e) : res())));
  if (!port) throw new Error("Failed to allocate port");
  return port;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
  try {
    await new Promise((r) => child.once("exit", r));
  } finally {
    clearTimeout(timer);
  }
}

async function startChild(cmd, args, cwd) {
  const port = await freePort();
  const child = spawn(cmd, [...args, "--port", String(port)], {
    cwd,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let pending = "";
  let stderr = "";
  const readyInfo = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(
      () => rejectReady(new Error(`Timed out waiting for ${cmd} ${args.join(" ")}:\n${stderr}`)),
      25_000,
    );
    child.stdout.on("data", (chunk) => {
      pending += String(chunk);
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines.filter(Boolean)) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === "ready") {
            clearTimeout(timer);
            resolveReady(parsed);
          }
        } catch {}
      }
    });
    child.stderr.on("data", (c) => {
      stderr = `${stderr}${String(c)}`.slice(-6000);
    });
    child.once("error", (e) => {
      clearTimeout(timer);
      rejectReady(e);
    });
    child.once("exit", (code, sig) => {
      clearTimeout(timer);
      rejectReady(new Error(`${cmd} exited prematurely (${code ?? sig}):\n${stderr}`));
    });
  }).catch(async (err) => {
    await stopChild(child);
    throw err;
  });
  return { child, port, readyInfo };
}

async function verifySecurityAndBusinessContracts(port, adapterId) {
  const base = `http://${HOST}:${port}`;
  const req = async (method, path, headers = {}, body = undefined) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body,
      signal: AbortSignal.timeout(8_000),
    });
    const text = await res.text();
    return { status: res.status, text };
  };

  // 1. Valid login issues a real ES256 token that immediately authenticates against /auth/me
  const loginOk = await req("POST", "/auth/login", {}, JSON.stringify(fixtures.loginCredentials));
  if (loginOk.status !== 200) {
    throw new Error(`[${adapterId}] valid login failed (${loginOk.status}): ${loginOk.text}`);
  }
  const loginJson = JSON.parse(loginOk.text);
  if (!loginJson.accessToken || loginJson.userId !== "user_002") {
    throw new Error(`[${adapterId}] login payload missing accessToken: ${loginOk.text}`);
  }
  const meWithFreshLogin = await req("GET", "/auth/me", { authorization: `Bearer ${loginJson.accessToken}` });
  if (meWithFreshLogin.status !== 200 || JSON.parse(meWithFreshLogin.text).id !== "user_002") {
    throw new Error(`[${adapterId}] fresh login token failed /auth/me (${meWithFreshLogin.status}): ${meWithFreshLogin.text}`);
  }

  // 2. Malformed JSON -> 4xx
  const badJson = await req("POST", "/auth/login", {}, "{broken");
  if (badJson.status < 400 || badJson.status >= 500) {
    throw new Error(`[${adapterId}] malformed JSON did not return 4xx (${badJson.status})`);
  }

  // 3. Schema violation (short password) -> 400/422
  const badSchema = await req("POST", "/auth/login", {}, JSON.stringify({ email: "user002@example.com", password: "123" }));
  if (badSchema.status !== 400 && badSchema.status !== 422) {
    throw new Error(`[${adapterId}] invalid login schema expected 400/422, got ${badSchema.status}`);
  }

  // 4. Wrong password -> 401
  const badPass = await req("POST", "/auth/login", {}, JSON.stringify({ email: "user002@example.com", password: "WrongPassword#999" }));
  if (badPass.status !== 401) {
    throw new Error(`[${adapterId}] wrong password expected 401, got ${badPass.status}`);
  }

  // 5. Disabled user -> 403
  const disabledLogin = await req("POST", "/auth/login", {}, JSON.stringify({ email: "disabled@example.com", password: "Disabled#2026!Pass" }));
  if (disabledLogin.status !== 403) {
    throw new Error(`[${adapterId}] disabled user login expected 403, got ${disabledLogin.status}`);
  }

  // 6. Missing Authorization header -> 401
  const noAuth = await req("GET", "/auth/me");
  if (noAuth.status !== 401) {
    throw new Error(`[${adapterId}] missing token expected 401, got ${noAuth.status}`);
  }

  // 7. Tampered ES256 signature -> 401
  const tampered = await req("GET", "/auth/me", { authorization: `Bearer ${fixtures.tamperedToken}` });
  if (tampered.status !== 401) {
    throw new Error(`[${adapterId}] tampered ES256 token expected 401, got ${tampered.status}`);
  }

  // 8. Expired ES256 token -> 401
  const expired = await req("GET", "/auth/me", { authorization: `Bearer ${fixtures.expiredToken}` });
  if (expired.status !== 401) {
    throw new Error(`[${adapterId}] expired ES256 token expected 401, got ${expired.status}`);
  }

  // 9. Valid ES256 signature BUT revoked DB session -> 401/403 (proves live PostgreSQL check!)
  const revoked = await req("GET", "/auth/me", { authorization: `Bearer ${fixtures.revokedSessionToken}` });
  if (revoked.status !== 401 && revoked.status !== 403) {
    throw new Error(`[${adapterId}] revoked DB session must be rejected with 401/403, got ${revoked.status}`);
  }

  // 10. RBAC permission check: read-only user denied on POST /auth/profile -> 403
  const forbidden = await req(
    "POST",
    "/auth/profile",
    { authorization: `Bearer ${fixtures.readonlyToken}` },
    JSON.stringify({ displayName: "Blocked Write" }),
  );
  if (forbidden.status !== 403) {
    throw new Error(`[${adapterId}] missing 'profile:write' permission expected 403, got ${forbidden.status}`);
  }
}

async function runLoadgen(port, scenario) {
  const args = [
    "-url", `http://${HOST}:${port}${scenario.path}`,
    "-method", scenario.method,
    "-c", String(Math.min(concurrency, requests)),
    "-n", String(requests),
    "-warmup-requests", String(warmup),
    "-expect-json", JSON.stringify(scenario.expected),
    ...(scenario.expectSubset ? ["-expect-subset"] : []),
    "-request-id=true",
    "-json",
  ];
  for (const h of scenario.headers) {
    args.push("-header", h);
  }
  if (scenario.body !== undefined) {
    args.push("-body", scenario.body);
  }
  const { stdout } = await exec(loadgenBin, args, { cwd: benchRoot, timeout: 180_000 });
  const parsed = JSON.parse(stdout.trim());
  return {
    requests: Number(parsed.requests ?? requests),
    errors: Number(parsed.errors ?? 0),
    rps: Number(parsed.rps ?? 0),
    p50Ms: Number(parsed.p50Ms ?? 0),
    p95Ms: Number(parsed.p95Ms ?? 0),
    p99Ms: Number(parsed.p99Ms ?? 0),
    clientCpuPercent: Number(parsed.clientCpuPercent ?? 0),
  };
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

const compiledArtifacts = {};

try {
  console.error("[1/4] Building Go loadgen & Gin PostgreSQL server...");
  await Promise.all([
    exec("go", ["build", "-o", loadgenBin, "."], { cwd: resolve(benchRoot, "loadgen"), timeout: 120_000 }),
    exec("go", ["build", "-o", ginBin, "."], { cwd: resolve(benchRoot, "gin-server"), timeout: 120_000 }),
  ]);

  console.error("[2/4] Compiling SupaCloud static AOT application & Stage-1/Stage-2 binaries...");
  await exec("bun", [resolve(dbAuthDir, "generate.mjs")], { cwd: dbAuthDir, timeout: 30_000 });

  const [{ stdout: compileOut }, ginStat] = await Promise.all([
    exec("bun", [resolve(dbAuthDir, "compile-binaries.mjs"), buildDir], { cwd: dbAuthDir, timeout: 180_000 }),
    stat(ginBin),
  ]);
  const compiledInfo = JSON.parse(compileOut.trim().split(/\r?\n/).pop());

  compiledArtifacts["supacloud-stage2-aot"] = {
    stage1AotTsKiB: Number((compiledInfo.stage1AotTsBytes / 1024).toFixed(1)),
    bytes: compiledInfo.stage2AotBytes,
    mib: Number((compiledInfo.stage2AotBytes / (1024 * 1024)).toFixed(2)),
  };
  compiledArtifacts["supacloud-bytecode"] = {
    bytes: compiledInfo.bytecodeBytes,
    mib: Number((compiledInfo.bytecodeBytes / (1024 * 1024)).toFixed(2)),
  };
  compiledArtifacts["gin-go"] = {
    bytes: ginStat.size,
    mib: Number((ginStat.size / (1024 * 1024)).toFixed(2)),
  };

  const allAdapters = [
    {
      id: "supacloud-stage2-aot",
      label: "SupaCloud Stage-2 Native --aot (.aot.ts + Bun.SQL)",
      cmd: supacloudStage2AotBin,
      args: ["--label", "supacloud-stage2-aot"],
      cwd: benchRoot,
    },
    {
      id: "supacloud-bytecode",
      label: "SupaCloud Bytecode + FTL JIT (Bun.SQL)",
      cmd: supacloudBytecodeBin,
      args: ["--label", "supacloud-bytecode"],
      cwd: benchRoot,
    },
    {
      id: "supacloud-bun-native-aot",
      label: "SupaCloud Native Host (Bun.serve + Bun.SQL)",
      cmd: "bun",
      args: [serverMjs, "--adapter", "supacloud-bun-native-aot"],
      cwd: benchRoot,
    },
    {
      id: "elysia-native-contract-bun",
      label: "Elysia 2 (Bun 1.5 + Bun.SQL)",
      cmd: "bun",
      args: [serverMjs, "--adapter", "elysia-native-contract-bun"],
      cwd: benchRoot,
    },
    {
      id: "hono-bun",
      label: "Hono 5 (Bun 1.5 + Bun.SQL)",
      cmd: "bun",
      args: [serverMjs, "--adapter", "hono-bun"],
      cwd: benchRoot,
    },
    {
      id: "gin-go",
      label: "Gin 1.11 (Go 1.27 + database/sql pq)",
      cmd: ginBin,
      args: ["--mode", "db-auth"],
      cwd: resolve(benchRoot, "gin-server"),
    },
    {
      id: "fastify",
      label: "Fastify 5 (Node 24 + pg.Pool)",
      cmd: process.execPath,
      args: [serverMjs, "--adapter", "fastify"],
      cwd: benchRoot,
    },
    {
      id: "nestjs-node",
      label: "NestJS 12 (Node 24 + pg.Pool)",
      cmd: process.execPath,
      args: [serverMjs, "--adapter", "nestjs-node"],
      cwd: benchRoot,
    },
    {
      id: "express",
      label: "Express 5 (Node 24 + pg.Pool)",
      cmd: process.execPath,
      args: [serverMjs, "--adapter", "express"],
      cwd: benchRoot,
    },
  ];

  const onlyList = opts.only ? opts.only.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const adapters = onlyList ? allAdapters.filter((a) => onlyList.includes(a.id)) : allAdapters;
  if (adapters.length === 0) throw new Error("--only matched zero adapters");

  const rows = new Map();
  const observedRuntimes = {};

  console.error(`[3/4] Running ${rounds} interleaved rounds (${requests} reqs/round, c=${concurrency}, pool=${DB_POOL_MAX})...`);
  for (let round = 0; round < rounds; round += 1) {
    console.error(`  -> Round ${round + 1}/${rounds}`);
    const rotatedAdapters = adapters.map((_, i) => adapters[(i + round) % adapters.length]);
    for (const [aIdx, adapter] of rotatedAdapters.entries()) {
      await resetTransientAuthRows(databaseUrl);
      const proc = await startChild(adapter.cmd, adapter.args, adapter.cwd);
      observedRuntimes[adapter.id] = proc.readyInfo?.runtime ?? "unknown";
      try {
        await verifySecurityAndBusinessContracts(proc.port, adapter.id);
        await resetTransientAuthRows(databaseUrl);
        for (let sIdx = 0; sIdx < scenarios.length; sIdx += 1) {
          const scenario = scenarios[(sIdx + aIdx + round) % scenarios.length];
          const sample = await runLoadgen(proc.port, scenario);
          if (sample.errors > 0) {
            throw new Error(`[${adapter.id}/${scenario.id}] recorded ${sample.errors} errors in round ${round + 1}`);
          }
          const key = `${adapter.id}:${scenario.id}`;
          const entry = rows.get(key) ?? {
            adapter: adapter.id,
            label: adapter.label,
            scenario: scenario.id,
            samples: [],
          };
          entry.samples.push({ round: round + 1, ...sample });
          rows.set(key, entry);
        }
      } finally {
        await stopChild(proc.child);
      }
    }
  }

  console.error("[4/4] Writing JSON & Markdown reports...");
  const cpuList = cpus();
  const summaryRows = [...rows.values()].map((entry) => ({
    adapter: entry.adapter,
    label: entry.label,
    runtime: observedRuntimes[entry.adapter] ?? "",
    scenario: entry.scenario,
    rpsMedian: Number(median(entry.samples.map((s) => s.rps)).toFixed(1)),
    p50MsMedian: Number(median(entry.samples.map((s) => s.p50Ms)).toFixed(3)),
    p95MsMedian: Number(median(entry.samples.map((s) => s.p95Ms)).toFixed(3)),
    p99MsMedian: Number(median(entry.samples.map((s) => s.p99Ms)).toFixed(3)),
    errors: entry.samples.reduce((sum, s) => sum + s.errors, 0),
    samples: entry.samples,
  }));

  const report = {
    schemaVersion: 1,
    suite: "postgresql-es256-user-auth",
    generatedAt: new Date().toISOString(),
    gitSha: process.env.BENCHMARK_SOURCE_REF ?? null,
    host: {
      platform: platform(),
      arch: arch(),
      osRelease: release(),
      cpuModel: cpuList[0]?.model ?? "unknown",
      cpuCount: cpuList.length,
    },
    configuration: {
      requests,
      rounds,
      concurrency,
      warmup,
      dbPoolMax: DB_POOL_MAX,
      jwtAlgorithm: "ES256 (ECDSA P-256)",
      passwordKdf: `PBKDF2-HMAC-SHA256 (${PBKDF2_ITERATIONS} iterations, constant-time)`,
    },
    compiledArtifacts,
    results: summaryRows,
  };

  const mdLines = [
    "# Cloud PostgreSQL 18 + ES256 User Authentication Benchmark",
    "",
    `- **Generated**: ${report.generatedAt}`,
    `- **Host**: ${report.host.platform}/${report.host.arch} (${report.host.cpuModel}, ${report.host.cpuCount} vCPU)`,
    `- **Workload**: ${requests} requests × ${rounds} rounds, concurrency ${concurrency}, warmup ${warmup}, DB pool max ${DB_POOL_MAX}, ES256 JWT + PBKDF2-SHA256 (${PBKDF2_ITERATIONS} iter)`,
    "",
  ];

  for (const scenario of scenarios) {
    mdLines.push(`## ${scenario.title}`, "");
    mdLines.push("| Framework / Runtime | Median RPS | P50 (ms) | P95 (ms) | P99 (ms) | Errors |");
    mdLines.push("| :--- | ---: | ---: | ---: | ---: | ---: |");
    const scRows = summaryRows
      .filter((r) => r.scenario === scenario.id)
      .sort((a, b) => b.rpsMedian - a.rpsMedian);
    for (const r of scRows) {
      mdLines.push(
        `| ${r.label} | ${r.rpsMedian.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} | ${r.p50MsMedian.toFixed(3)} | ${r.p95MsMedian.toFixed(3)} | ${r.p99MsMedian.toFixed(3)} | ${r.errors} |`,
      );
    }
    mdLines.push("");
  }

  const mdText = mdLines.join("\n");
  await writeFile(outputJsonPath, JSON.stringify(report, null, 2));
  await writeFile(outputMdPath, mdText);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${mdText}\n`);
  }
  if (process.env.GITHUB_ACTIONS === "true") {
    const meta = {
      generatedAt: report.generatedAt,
      gitSha: report.gitSha,
      host: report.host,
      configuration: report.configuration,
      compiledArtifacts: report.compiledArtifacts,
    };
    console.log(`::notice title=PG18 Auth Benchmark Metadata::${JSON.stringify(meta)}`);
    for (const scenario of scenarios) {
      const scRows = summaryRows
        .filter((r) => r.scenario === scenario.id)
        .sort((a, b) => b.rpsMedian - a.rpsMedian)
        .map(({ samples: _samples, ...rest }) => rest);
      console.log(`::notice title=PG18 Auth Benchmark (${scenario.id})::${JSON.stringify(scRows)}`);
    }
  }
  console.log(mdText);
} finally {
  await rm(buildDir, { recursive: true, force: true }).catch(() => undefined);
}
