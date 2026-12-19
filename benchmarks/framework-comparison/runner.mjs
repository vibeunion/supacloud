import { cpus, arch, platform, release, tmpdir } from "node:os";
import { spawn, execFile } from "node:child_process";
import { readFile, stat, writeFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { promisify } from "node:util";

// I have nothing but my burger and I want nothing more
const exec = promisify(execFile);

const root = dirname(fileURLToPath(import.meta.url));
const serverPath = resolve(root, "server.mjs");
const standaloneNativeEntry = resolve(root, "standalone-native.ts");
const packageJson = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
const HOST = "127.0.0.1";

const options = parseOptions(process.argv.slice(2));
const clientDriver = options.client ?? "node-fetch";
if (clientDriver !== "node-fetch" && clientDriver !== "go-loadgen") {
  throw new Error("client must be node-fetch or go-loadgen");
}
const requests = positiveInteger(options.requests, 10_000, "requests");
const rounds = positiveInteger(options.rounds, 5, "rounds");
const concurrency = positiveInteger(options.concurrency, clientDriver === "go-loadgen" ? 64 : 32, "concurrency");
const warmup = positiveInteger(options.warmup, Math.min(1_000, requests), "warmup");
const requestIdMode = options["request-id-mode"] ?? "provided";
if (requestIdMode !== "provided" && requestIdMode !== "generated") {
  throw new Error("request-id-mode must be provided or generated");
}
const output = options.output ? resolve(process.cwd(), options.output) : undefined;
const SUPACLOUD_ADAPTER_IDS = new Set([
  "supacloud-bun-native-compiled",
  "supacloud-bun-native-aot",
  "supacloud-elysia-bun",
]);
const allAdapters = [
  {
    id: "supacloud-bun-native-compiled",
    label: "SupaCloud native AOT binary / Bun.serve (--compile --bytecode --trim)",
    runtime: "bun-compiled",
    validation: "Compiler static TypeBox Code() AOT",
  },
  {
    id: "supacloud-bun-native-aot",
    label: "SupaCloud native host / Bun.serve (@supacloud/elysia/bun-native)",
    runtime: "bun",
    validation: "Compiler static TypeBox Code() AOT",
  },
  {
    id: "supacloud-elysia-bun",
    label: "SupaCloud compiled adapter / Elysia 2 / Bun",
    runtime: "bun",
    validation: "TypeBox native route schema + static AOT",
  },
  {
    id: "elysia-native-contract-bun",
    label: "Elysia 2 native / same contracts / Bun",
    runtime: "bun",
    validation: "TypeBox native route schema",
  },
  {
    id: "hono-bun",
    label: "Hono 4 / Bun",
    runtime: "bun",
    validation: "TypeBox Compile() middleware",
  },
  {
    id: "gin-go",
    label: "Gin / Go 1.27",
    runtime: "go",
    validation: "go-playground/validator tags",
  },
  {
    id: "fastify",
    label: "Fastify 5 / Node 24",
    runtime: "node",
    validation: "TypeBox JSON Schema / Ajv",
  },
  {
    id: "nestjs-node",
    label: "NestJS 12 / native Node",
    runtime: "node",
    validation: "TypeBox pipe",
  },
  {
    id: "nestjs-express",
    label: "NestJS 12 / Express",
    runtime: "node",
    validation: "TypeBox pipe",
  },
  {
    id: "express",
    label: "Express 5 / Node 24",
    runtime: "node",
    validation: "TypeBox Value.Check middleware",
  },
];
const only = options.only === undefined ? undefined : String(options.only).split(",").map((item) => item.trim()).filter(Boolean);
const adapters = only === undefined ? allAdapters : allAdapters.filter((adapter) => only.includes(adapter.id));
if (adapters.length === 0) throw new Error("--only did not select a known adapter");
const scenarios = [
  { id: "static-json", method: "GET", path: "/json", body: undefined, expected: { ok: true, value: 42 } },
  { id: "path-params", method: "GET", path: "/params/benchmark", body: undefined, expected: { ok: true, id: "benchmark" } },
  {
    id: "json-body",
    method: "POST",
    path: "/echo",
    body: JSON.stringify({ value: 42, label: "benchmark" }),
    expected: { ok: true, value: 42, label: "benchmark" },
  },
];

const needsBuildDir = clientDriver === "go-loadgen"
  || adapters.some((adapter) => adapter.runtime === "go" || adapter.runtime === "bun-compiled");
const buildDirectory = needsBuildDir
  ? await mkdtemp(resolve(tmpdir(), "supacloud-benchmark-"))
  : undefined;
const exeSuffix = process.platform === "win32" ? ".exe" : "";
const ginBinary = buildDirectory && adapters.some((adapter) => adapter.runtime === "go")
  ? resolve(buildDirectory, `gin${exeSuffix}`)
  : undefined;
const supacloudCompiledBinary = buildDirectory && adapters.some((adapter) => adapter.runtime === "bun-compiled")
  ? resolve(buildDirectory, `supacloud-native-aot${exeSuffix}`)
  : undefined;
const goLoadgenBinary = buildDirectory && clientDriver === "go-loadgen"
  ? resolve(buildDirectory, `loadgen${exeSuffix}`)
  : undefined;

const rows = new Map();
const adapterOrder = [];
const observedAdapters = new Map();
const compiledArtifacts = {};
let goVersionString = null;

try {
  if (adapters.some((adapter) => SUPACLOUD_ADAPTER_IDS.has(adapter.id))) {
    await exec(process.execPath, [resolve(root, "generate.mjs")], { cwd: root, timeout: 30_000 });
  }
  if (supacloudCompiledBinary) {
    const bunBin = process.env.BUN_BIN ?? "bun";
    await exec(bunBin, [
      "build",
      standaloneNativeEntry,
      "--compile",
      "--bytecode",
      "--trim",
      "--format=esm",
      "--minify-whitespace",
      "--minify-syntax",
      "--outfile",
      supacloudCompiledBinary,
    ], { cwd: root, timeout: 120_000 });
    const binaryStat = await stat(supacloudCompiledBinary);
    compiledArtifacts["supacloud-bun-native-compiled"] = {
      bytes: binaryStat.size,
      mib: Number((binaryStat.size / (1024 * 1024)).toFixed(2)),
      flags: ["--compile", "--bytecode", "--trim", "--format=esm", "--minify-whitespace", "--minify-syntax"],
    };
  }
  if (ginBinary) {
    const goBin = process.env.GO_BIN ?? "go";
    await exec(goBin, ["build", "-o", ginBinary, "."], {
      cwd: resolve(root, "gin-server"),
      timeout: 180_000,
    });
    const ginStat = await stat(ginBinary);
    compiledArtifacts["gin-go"] = {
      bytes: ginStat.size,
      mib: Number((ginStat.size / (1024 * 1024)).toFixed(2)),
    };
  }
  if (goLoadgenBinary) {
    const goBin = process.env.GO_BIN ?? "go";
    await exec(goBin, ["build", "-o", goLoadgenBinary, "."], {
      cwd: resolve(root, "loadgen"),
      timeout: 180_000,
    });
    goVersionString = (await exec(goBin, ["version"], { cwd: root, timeout: 10_000 })).stdout.trim();
  }

  for (let round = 0; round < rounds; round += 1) {
    const ordered = adapters.map((_, index) => adapters[(index + round) % adapters.length]);
    adapterOrder.push(ordered.map((adapter) => adapter.id));
    for (const [adapterOffset, adapter] of ordered.entries()) {
      const processInfo = await startServer(adapter);
      observedAdapters.set(adapter.id, processInfo.event);
      try {
        await verifyContract(processInfo.port, adapter.id);
        for (let scenarioOffset = 0; scenarioOffset < scenarios.length; scenarioOffset += 1) {
          const scenario = scenarios[(scenarioOffset + adapterOffset + round) % scenarios.length];
          const url = `http://${HOST}:${processInfo.port}${scenario.path}`;
          let sample;
          if (clientDriver === "go-loadgen") {
            sample = await loadWithGoLoadgen(url, scenario, requests, warmup, concurrency, requestIdMode);
          } else {
            const warmed = await loadWithNodeFetch(url, scenario, warmup, concurrency, false, requestIdMode);
            if (warmed.errors) throw new Error(`${adapter.id}/${scenario.id}: ${warmed.errors} warmup errors`);
            sample = await loadWithNodeFetch(url, scenario, requests, concurrency, true, requestIdMode);
          }
          const key = `${adapter.id}:${scenario.id}`;
          const row = rows.get(key) ?? { adapter: adapter.id, scenario: scenario.id, samples: [] };
          row.samples.push({ round, ...sample });
          rows.set(key, row);
        }
      } finally {
        await stopServer(processInfo.child);
      }
    }
  }
} finally {
  if (buildDirectory) await rm(buildDirectory, { recursive: true, force: true });
}

const resultRows = [...rows.values()].map((row) => ({ ...row, summary: summarize(row.samples) }));
const sourceCommit = (await exec("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  git: {
    sha: sourceCommit,
    ref: process.env.BENCHMARK_SOURCE_REF ?? (await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root })).stdout.trim(),
    releaseTag: process.env.BENCHMARK_RELEASE_TAG || null,
  },
  host: {
    platform: platform(),
    release: release(),
    arch: arch(),
    cpuModel: cpus()[0]?.model ?? "unknown",
    cpuCount: cpus().length,
  },
  configuration: { requests, rounds, concurrency, warmup, requestIdMode, clientDriver, adapterOrder },
  client: clientDriver === "go-loadgen"
    ? { runtime: goVersionString ?? "go", implementation: "go net/http keep-alive loadgen" }
    : { runtime: `node ${process.versions.node}`, implementation: "native fetch" },
  dependencies: packageJson.dependencies,
  compiledArtifacts,
  adapters: adapters.map((adapter) => ({ ...adapter, observed: observedAdapters.get(adapter.id) ?? null })),
  results: resultRows,
  comparisons: buildComparisons(resultRows),
  methodology: "Each adapter runs in a fresh isolated child process per round, with adapter order rotated between rounds. The same HTTP load driver, loopback address, response contract, warmup, concurrency, request-id mode and rotated scenario order are used for every adapter. SupaCloud paths use compiler-emitted inline static TypeBox Code() route validators and direct positional invokers; supacloud-bun-native-aot and supacloud-bun-native-compiled enforce requireStaticValidators=true on Bun.serve({ routes }) with zero Elysia runtime imports. Throughput and latency include client transport and JSON verification; server startup and AOT compilation time are excluded. These are relative framework overhead measurements, not production capacity or an SLA.",
};

const json = JSON.stringify(report, null, 2) + "\n";
const markdown = renderMarkdown(report);
if (output) {
  await writeFile(output, json);
  await writeFile(output.replace(/\.json$/i, ".md"), markdown);
} else {
  process.stdout.write(json);
}
if (process.env.GITHUB_STEP_SUMMARY) {
  await writeFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, { flag: "a" });
}
const totalErrors = resultRows.reduce((sum, row) => sum + row.summary.errorCount, 0);
if (totalErrors > 0) {
  throw new Error(`Benchmark response contract failed: ${totalErrors} errors`);
}

function parseOptions(values) {
  const parsed = {};
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (!value.startsWith("--")) throw new Error(`Unknown argument: ${value}`);
    const key = value.slice(2);
    parsed[key] = values[index + 1] ?? true;
    index += 1;
  }
  return parsed;
}

function positiveInteger(value, fallback, name) {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function commandFor(adapter) {
  if (adapter.runtime === "bun-compiled") return supacloudCompiledBinary;
  if (adapter.runtime === "bun") return process.env.BUN_BIN ?? "bun";
  if (adapter.runtime === "go") return ginBinary;
  return process.execPath;
}

function commandArgs(adapter, port) {
  if (adapter.runtime === "go" || adapter.runtime === "bun-compiled") return ["--port", String(port)];
  return [serverPath, "--adapter", adapter.id, "--port", String(port)];
}

async function startServer(adapter) {
  const port = await freePort();
  const child = spawn(commandFor(adapter), commandArgs(adapter, port), {
    cwd: adapter.runtime === "go" ? resolve(root, "gin-server") : root,
    env: {
      ...process.env,
      NODE_NO_WARNINGS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let pending = "";
  const ready = new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`Timed out starting ${adapter.id}\n${stdout}\n${stderr}`)), 30_000);
    const onLine = (line) => {
      stdout = `${stdout}${line}\n`.slice(-8_000);
      try {
        const event = JSON.parse(line);
        if (event.event !== "ready") return;
        clearTimeout(timer);
        resolveReady(event);
      } catch {
        // Keep non-JSON startup output for diagnostics.
      }
    };
    child.stdout.on("data", (chunk) => {
      pending += String(chunk);
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines.filter(Boolean)) onLine(line);
    });
    child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-8_000); });
    child.once("error", (error) => { clearTimeout(timer); rejectReady(error); });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      rejectReady(new Error(`${adapter.id} exited before ready: ${code ?? signal}\n${stdout}\n${stderr}`));
    });
  });
  const event = await ready.catch(async (error) => {
    await stopServer(child);
    throw error;
  });
  return { child, port, event };
}

function waitForExit(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => child.once("exit", resolveExit));
}

async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try { await waitForExit(child); } finally { clearTimeout(timer); }
}

async function verifyContract(port, adapter) {
  const cases = [
    { body: '{"value":0,"label":""}', expected: { ok: true, value: 0, label: "" } },
    { body: '{"label":"missing number"}' },
    { body: '{"value":"invalid","label":"wrong type"}' },
    { body: '{"value":null,"label":"null number"}' },
    { body: '{"value":42,"label":null}' },
    { body: '{broken' },
  ];
  for (const probe of cases) {
    const response = await fetch(`http://${HOST}:${port}/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: probe.body,
      signal: AbortSignal.timeout(5_000),
    });
    const payload = await response.text();
    if (probe.expected ? response.status !== 200 || !samePayload(JSON.parse(payload), probe.expected)
      : response.status < 400 || response.status >= 500) {
      throw new Error(`${adapter} contract preflight failed for ${probe.body}: ${response.status} ${payload}`);
    }
  }
}

async function loadWithGoLoadgen(url, scenario, count, warmupCount, workerCount, reqIdMode) {
  const args = [
    "-url", url,
    "-method", scenario.method,
    "-c", String(Math.min(workerCount, count)),
    "-n", String(count),
    "-warmup-requests", String(warmupCount),
    "-expect-json", JSON.stringify(scenario.expected),
    `-request-id=${reqIdMode === "provided" ? "true" : "false"}`,
    "-json",
  ];
  if (scenario.body !== undefined) {
    args.push("-body", scenario.body);
  }
  const { stdout } = await exec(goLoadgenBinary, args, {
    cwd: root,
    timeout: 180_000,
  });
  const parsed = JSON.parse(stdout.trim());
  const totalRequests = Number(parsed.requests ?? count);
  const errorCount = Number(parsed.errors ?? 0);
  return {
    requests: totalRequests,
    errors: errorCount,
    errorRate: totalRequests > 0 ? errorCount / totalRequests : 1,
    requestsPerSecond: Number(parsed.rps ?? 0),
    p50Ms: Number(parsed.p50Ms ?? 0),
    p95Ms: Number(parsed.p95Ms ?? 0),
    p99Ms: Number(parsed.p99Ms ?? 0),
    clientCpuPercent: Number(parsed.clientCpuPercent ?? 0),
  };
}

async function loadWithNodeFetch(url, scenario, count, workerCount, measure, reqIdMode) {
  let next = 0;
  let errors = 0;
  const latencies = measure ? new Float64Array(count) : undefined;
  const startedAt = performance.now();
  const workers = Array.from({ length: Math.min(workerCount, count) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= count) return;
      const started = performance.now();
      try {
        const headers = scenario.body === undefined ? {} : { "content-type": "application/json" };
        if (reqIdMode === "provided") headers["x-request-id"] = `bench-${index}`;
        const response = await fetch(url, {
          method: scenario.method,
          headers,
          body: scenario.body,
          signal: AbortSignal.timeout(10_000),
        });
        const payload = await response.json();
        if (response.status !== 200 || !samePayload(payload, scenario.expected)) errors += 1;
      } catch {
        errors += 1;
      } finally {
        if (latencies) latencies[index] = performance.now() - started;
      }
    }
  });
  await Promise.all(workers);
  if (!measure) return { errors };
  const sorted = [...latencies].sort((left, right) => left - right);
  const elapsedMs = performance.now() - startedAt;
  return {
    requests: count,
    errors,
    errorRate: errors / count,
    requestsPerSecond: count / Math.max(1, elapsedMs) * 1000,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
  };
}

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen({ host: HOST, port: 0 }, resolveListen);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  if (!port) throw new Error("Unable to allocate a benchmark port");
  return port;
}

function samePayload(actual, expected) {
  if (!actual || typeof actual !== "object") return false;
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  return actualKeys.length === expectedKeys.length
    && actualKeys.every((key, index) => key === expectedKeys[index] && actual[key] === expected[key]);
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))];
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

function summarize(samples) {
  return {
    requestsPerSecondMedian: median(samples.map((sample) => sample.requestsPerSecond)),
    p50MsMedian: median(samples.map((sample) => sample.p50Ms)),
    p95MsMedian: median(samples.map((sample) => sample.p95Ms)),
    p99MsMedian: median(samples.map((sample) => sample.p99Ms)),
    errorCount: samples.reduce((sum, sample) => sum + sample.errors, 0),
  };
}

function buildComparisons(resultItems) {
  const internalIds = new Set([
    "supacloud-bun-native-compiled",
    "supacloud-bun-native-aot",
    "supacloud-elysia-bun",
    "elysia-native-contract-bun",
  ]);
  return scenarios.map((scenario) => {
    const forScenario = resultItems.filter((row) => row.scenario === scenario.id);
    const nativeCompiled = forScenario.find((row) => row.adapter === "supacloud-bun-native-compiled")?.summary;
    const nativeAot = forScenario.find((row) => row.adapter === "supacloud-bun-native-aot")?.summary;
    const supacloudElysia = forScenario.find((row) => row.adapter === "supacloud-elysia-bun")?.summary;
    const nativeElysia = forScenario.find((row) => row.adapter === "elysia-native-contract-bun")?.summary;
    const honoBun = forScenario.find((row) => row.adapter === "hono-bun")?.summary;
    const externalCompetitors = forScenario.filter((row) => !internalIds.has(row.adapter));
    const fastestNative = externalCompetitors.reduce(
      (best, row) => !best || row.summary.requestsPerSecondMedian > best.summary.requestsPerSecondMedian ? row : best,
      undefined,
    );
    const primarySupacloud = nativeCompiled ?? nativeAot ?? supacloudElysia;
    return {
      scenario: scenario.id,
      nativeAotVsSupacloudElysia: comparison(nativeAot, supacloudElysia),
      nativeCompiledVsSupacloudElysia: comparison(nativeCompiled, supacloudElysia),
      nativeAotVsNativeElysia: comparison(nativeAot, nativeElysia),
      nativeAotVsHonoBun: comparison(nativeAot, honoBun),
      supacloudVsNativeElysia: comparison(primarySupacloud, nativeElysia),
      supacloudVsFastestNative: comparison(primarySupacloud, fastestNative?.summary),
      fastestNativeAdapter: fastestNative?.adapter ?? null,
    };
  });
}

function comparison(left, right) {
  if (!left || !right) return null;
  return {
    requestsPerSecondDeltaPercent: (left.requestsPerSecondMedian / right.requestsPerSecondMedian - 1) * 100,
    p95DeltaPercent: (left.p95MsMedian / right.p95MsMedian - 1) * 100,
  };
}

function renderMarkdown(reportData) {
  const clientLabel = `${reportData.client.implementation} (${reportData.client.runtime})`;
  const lines = [
    `# Framework comparison benchmark (${reportData.configuration.clientDriver})`,
    "",
    `Generated: ${reportData.generatedAt} · Client: ${clientLabel} · Host: ${reportData.host.platform}/${reportData.host.arch} (${reportData.host.cpuModel}, ${reportData.host.cpuCount} vCPU)`,
    "",
    `Configuration: ${reportData.configuration.requests} requests × ${reportData.configuration.rounds} rounds, concurrency ${reportData.configuration.concurrency}, warmup ${reportData.configuration.warmup}; SupaCloud uses compiler-emitted static TypeBox Code() AOT route validators and positional invokers.`,
  ];
  if (reportData.compiledArtifacts?.["supacloud-bun-native-compiled"]) {
    const nativeArtifact = reportData.compiledArtifacts["supacloud-bun-native-compiled"];
    const ginArtifact = reportData.compiledArtifacts["gin-go"];
    lines.push(
      "",
      `Compiled standalone binaries: SupaCloud Native AOT = ${nativeArtifact.mib} MiB (${nativeArtifact.flags.join(" ")})${ginArtifact ? ` · Gin Go = ${ginArtifact.mib} MiB` : ""}.`,
    );
  }
  lines.push(
    "",
    "Values are medians of round-level measurements. Lower latency is better; higher throughput is better.",
    "",
  );
  for (const scenario of scenarios) {
    lines.push(`## ${scenario.id}`, "", "| Adapter | Validation | Requests/s | P50 ms | P95 ms | P99 ms | Errors |", "| --- | --- | ---: | ---: | ---: | ---: | ---: |");
    for (const row of reportData.results.filter((item) => item.scenario === scenario.id).sort((left, right) => right.summary.requestsPerSecondMedian - left.summary.requestsPerSecondMedian)) {
      const adapter = reportData.adapters.find((item) => item.id === row.adapter);
      lines.push(`| ${adapter?.label ?? row.adapter} | ${adapter?.validation ?? "-"} | ${format(row.summary.requestsPerSecondMedian)} | ${format(row.summary.p50MsMedian)} | ${format(row.summary.p95MsMedian)} | ${format(row.summary.p99MsMedian)} | ${row.summary.errorCount} |`);
    }
    const summaryComparison = reportData.comparisons.find((item) => item.scenario === scenario.id);
    const deltaParts = [];
    if (summaryComparison?.nativeAotVsSupacloudElysia) {
      deltaParts.push(`Bun-native AOT vs SupaCloud Elysia: RPS ${signed(summaryComparison.nativeAotVsSupacloudElysia.requestsPerSecondDeltaPercent)}%, P95 ${signed(summaryComparison.nativeAotVsSupacloudElysia.p95DeltaPercent)}%`);
    }
    if (summaryComparison?.nativeCompiledVsSupacloudElysia) {
      deltaParts.push(`Compiled AOT binary vs SupaCloud Elysia: RPS ${signed(summaryComparison.nativeCompiledVsSupacloudElysia.requestsPerSecondDeltaPercent)}%, P95 ${signed(summaryComparison.nativeCompiledVsSupacloudElysia.p95DeltaPercent)}%`);
    }
    if (summaryComparison?.nativeAotVsHonoBun) {
      deltaParts.push(`Bun-native AOT vs Hono/Bun: RPS ${signed(summaryComparison.nativeAotVsHonoBun.requestsPerSecondDeltaPercent)}%, P95 ${signed(summaryComparison.nativeAotVsHonoBun.p95DeltaPercent)}%`);
    }
    if (summaryComparison?.supacloudVsFastestNative && summaryComparison.fastestNativeAdapter) {
      deltaParts.push(`Primary SupaCloud vs fastest external (${summaryComparison.fastestNativeAdapter}): RPS ${signed(summaryComparison.supacloudVsFastestNative.requestsPerSecondDeltaPercent)}%, P95 ${signed(summaryComparison.supacloudVsFastestNative.p95DeltaPercent)}%`);
    }
    if (deltaParts.length > 0) {
      lines.push("", deltaParts.join(" · ") + ".");
    }
    lines.push("");
  }
  lines.push("The benchmark measures relative loopback framework overhead. It does not model database, network, TLS, authentication, logging, or production concurrency.", "");
  return lines.join("\n");
}

function format(value) {
  return Number.isFinite(value) ? value.toFixed(3) : "-";
}

function signed(value) {
  return Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${value.toFixed(1)}` : "-";
}
