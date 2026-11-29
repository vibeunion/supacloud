import { cpus, arch, platform, release } from "node:os";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import process from "node:process";
import { median, medianAbsoluteDeviation, percentile, shuffle } from "./stats.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const serverPath = resolve(root, "server.mjs");
const packageJson = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
const HOST = "127.0.0.1";
const execFileAsync = promisify(execFile);

const options = parseOptions(process.argv.slice(2));
const requests = positiveInteger(options.requests, 10_000, "requests");
const durationMs = parseDuration(options.duration);
const rounds = positiveInteger(options.rounds, 5, "rounds");
const concurrency = positiveInteger(options.concurrency, 32, "concurrency");
const warmup = positiveInteger(options.warmup, Math.min(1_000, requests), "warmup");
const requestIdMode = options["request-id-mode"] ?? "provided";
if (requestIdMode !== "provided" && requestIdMode !== "generated") {
  throw new Error("request-id-mode must be provided or generated");
}
const normalize = options.normalize ?? "true";
if (normalize !== "true" && normalize !== "false") {
  throw new Error("normalize must be true or false");
}
const seed = positiveInteger(options.seed, (Date.now() >>> 0) || 1, "seed");
const includeBaseline = options["include-baseline"] === true
  || options["include-baseline"] === "true";
const output = options.output ? resolve(process.cwd(), options.output) : undefined;
const allAdapters = [
  { id: "supacloud-elysia-bun", label: "SupaCloud compiled adapter / Elysia 2 / Bun (compiler-selected plan)", runtime: "bun", validation: "TypeBox native route schema" },
  { id: "express", label: "Express", runtime: "node", validation: "TypeBox Value.Check middleware" },
  { id: "fastify", label: "Fastify", runtime: "node", validation: "TypeBox JSON Schema / Ajv" },
  { id: "nestjs-express", label: "NestJS / Express", runtime: "node", validation: "TypeBox pipe" },
  { id: "nestjs-node", label: "NestJS / native Node", runtime: "node", validation: "TypeBox pipe" },
  { id: "elysia-native-contract-bun", label: "Elysia 2 native / same contracts / Bun", runtime: "bun", validation: "TypeBox native route schema" },
  { id: "gin-go", label: "Gin / Go 1.27", runtime: "go", validation: "go-playground/validator tags" },
  { id: "raw-bun", label: "Bun.serve raw baseline (no validation)", runtime: "bun", validation: "none (hand-serialized transport baseline)", baseline: true },
];
const only = options.only === undefined ? undefined : String(options.only).split(",").filter(Boolean);
const adapters = (only === undefined ? allAdapters : allAdapters.filter((adapter) => only.includes(adapter.id)))
  .filter((adapter) => includeBaseline || only?.includes(adapter.id) || !adapter.baseline);
if (adapters.length === 0) throw new Error("--only did not select a known adapter");
const adapterOrder = shuffle(adapters, seed);
const clientMode = options.client ?? "go";
if (clientMode !== "go" && clientMode !== "node") {
  throw new Error("client must be go or node");
}
const go = spawnSync(process.env.GO_BIN ?? "go", ["version"], { encoding: "utf8" });
const client = clientMode === "go" && go.status === 0 ? "go" : "node";
if (clientMode === "go" && go.status !== 0) {
  if (options.client === "go") throw new Error("Go is required for --client go");
  console.warn("Go not found; falling back to the Node client");
}
let loadgenPath;
if (client === "go") {
  const loadgenDir = resolve(root, "node_modules", ".cache", "loadgen");
  await mkdir(loadgenDir, { recursive: true });
  loadgenPath = resolve(loadgenDir, "loadgen");
  const build = spawnSync(process.env.GO_BIN ?? "go", ["build", "-o", loadgenPath, "."], {
    cwd: resolve(root, "loadgen"),
    stdio: "inherit",
  });
  if (build.status !== 0) throw new Error("Failed to build the Go load generator");
}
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

const resultRows = [];
const observedAdapters = new Map();
for (let adapterOffset = 0; adapterOffset < adapterOrder.length; adapterOffset += 1) {
  const adapter = adapterOrder[adapterOffset];
  const processInfo = await startServer(adapter);
  observedAdapters.set(adapter.id, processInfo.event);
  try {
    for (let scenarioOffset = 0; scenarioOffset < scenarios.length; scenarioOffset += 1) {
      const scenario = scenarios[(scenarioOffset + adapterOffset) % scenarios.length];
      const url = `http://${HOST}:${processInfo.port}${scenario.path}`;
      if (client === "node") await load(url, scenario, warmup, concurrency, false, requestIdMode, client, loadgenPath);
      const samples = [];
      for (let round = 0; round < rounds; round += 1) {
        const sample = await withServerCpu(processInfo.child.pid, () =>
          load(url, scenario, requests, concurrency, true, requestIdMode, client, loadgenPath));
        samples.push({ round, ...sample });
      }
      resultRows.push({
        adapter: adapter.id,
        scenario: scenario.id,
        samples,
        summary: summarize(samples),
      });
    }
  } finally {
    await stopServer(processInfo.child);
  }
}

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  git: {
    sha: process.env.GITHUB_SHA ?? null,
    ref: process.env.GITHUB_REF_NAME ?? null,
    releaseTag: process.env.GITHUB_REF_NAME ?? null,
  },
  host: {
    platform: platform(),
    release: release(),
    arch: arch(),
    cpuModel: cpus()[0]?.model ?? "unknown",
    cpuCount: cpus().length,
  },
  configuration: {
    requests, durationMs, rounds, concurrency, warmup, requestIdMode,
    normalize: normalize === "true",
    seed,
    adapterOrder: adapterOrder.map((adapter) => adapter.id),
  },
  client: client === "go"
    ? { runtime: (go.stdout ?? "go").trim(), implementation: "Go net/http load generator" }
    : { runtime: `node ${process.versions.node}`, implementation: "native fetch" },
  dependencies: packageJson.dependencies,
  adapters: adapters.map((adapter) => ({ ...adapter, observed: observedAdapters.get(adapter.id) ?? null })),
  results: resultRows,
  comparisons: buildComparisons(resultRows),
  methodology: "Each adapter runs in an isolated child process. The same Go net/http load generator, loopback address, response contract, concurrency, request-id mode and rotated scenario order are used for every adapter. Adapter order is shuffled with the recorded seed. Values are medians of round-level measurements; spread is median absolute deviation. Server CPU is sampled from the adapter process tree. The provided request-id mode models the Edge Runtime header; generated mode measures the fallback UUID path. Throughput and latency include client transport and JSON handling; server startup time is excluded. These are relative framework overhead measurements, not production capacity or an SLA.",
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
  await writeFile(process.env.GITHUB_STEP_SUMMARY, markdown, { flag: "a" });
}
const totalErrors = resultRows.reduce((sum, row) => sum + row.summary.errorCount, 0);
if (totalErrors > 0) {
  throw new Error(`Benchmark response contract failed: ${totalErrors} errors`);
}

function parseOptions(values) {
  const parsed = {};
  const booleanFlags = new Set(["include-baseline"]);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (!value.startsWith("--")) throw new Error(`Unknown argument: ${value}`);
    const key = value.slice(2);
    const next = values[index + 1];
    if (booleanFlags.has(key) && (next === undefined || next.startsWith("--"))) {
      parsed[key] = true;
      continue;
    }
    parsed[key] = next ?? true;
    index += 1;
  }
  return parsed;
}

function positiveInteger(value, fallback, name) {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function parseDuration(value) {
  if (value === undefined) return null;
  const match = String(value).match(/^(\d+)(ms|s)?$/);
  if (!match) throw new Error("duration must be a number followed by ms or s");
  return Number(match[1]) * (match[2] === "s" ? 1000 : 1);
}

function commandFor(adapter) {
  if (adapter.runtime === "bun") return process.env.BUN_BIN ?? "bun";
  if (adapter.runtime === "go") return process.env.GO_BIN ?? "go";
  return process.execPath;
}

function commandArgs(adapter, port) {
  if (adapter.runtime === "go") return ["run", ".", "--port", String(port)];
  return [serverPath, "--adapter", adapter.id, "--port", String(port)];
}

async function startServer(adapter) {
  const port = await freePort();
  const child = spawn(commandFor(adapter), commandArgs(adapter, port), {
    cwd: adapter.runtime === "go" ? resolve(root, "gin-server") : root,
    env: {
      ...process.env,
      NODE_NO_WARNINGS: "1",
      BENCH_NORMALIZE: normalize,
    },
    detached: adapter.runtime === "go",
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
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
      for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) onLine(line);
    });
    child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-8_000); });
    child.once("error", (error) => { clearTimeout(timer); rejectReady(error); });
    child.once("exit", (code, signal) => {
      if (code !== 0) rejectReady(new Error(`${adapter.id} exited before ready: ${code ?? signal}\n${stdout}\n${stderr}`));
    });
  });
  const event = await ready.catch(async (error) => {
    child.kill("SIGTERM");
    await waitForExit(child);
    throw error;
  });
  return { child, port, event };
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => child.once("exit", resolveExit));
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  if (child.spawnargs?.[0] === (process.env.GO_BIN ?? "go")) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  } else {
    child.kill("SIGTERM");
  }
  await Promise.race([
    waitForExit(child),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out stopping benchmark server")), 10_000)),
  ]);
}

async function load(url, scenario, count, workerCount, measure, requestIdMode, client = "node", loadgenPath) {
  if (client === "go") {
    if (!measure) return { errors: 0 };
    return runGoLoad(url, scenario, count, workerCount, requestIdMode, loadgenPath);
  }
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
        if (requestIdMode === "provided") headers["x-request-id"] = `bench-${index}`;
        const response = await fetch(url, {
          method: scenario.method,
          headers,
          body: scenario.body,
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

function runGoLoad(url, scenario, count, concurrency, requestIdMode, loadgenPath) {
  const args = [
    "-url", url,
    "-method", scenario.method,
    "-c", String(concurrency),
    "-warmup", "1s",
    "-json",
  ];
  if (durationMs === null) args.push("-n", String(count));
  else args.push("-n", "0", "-d", `${durationMs}ms`);
  if (scenario.body !== undefined) args.push("-body", scenario.body);
  if (requestIdMode === "generated") args.push("-request-id=false");
  return new Promise((resolveLoad, rejectLoad) => {
    const child = spawn(loadgenPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      rejectLoad(new Error(`Go load generator timed out for ${scenario.id}\n${stderr}`));
    }, 120_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); rejectLoad(error); });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectLoad(new Error(`Go load generator exited with ${code ?? signal}\n${stderr}`));
        return;
      }
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
      try {
        const parsed = JSON.parse(line);
        resolveLoad({
          requests: parsed.requests,
          errors: parsed.errors,
          errorRate: parsed.requests > 0 ? parsed.errors / parsed.requests : 1,
          requestsPerSecond: parsed.rps,
          p50Ms: parsed.p50Ms,
          p95Ms: parsed.p95Ms,
          p99Ms: parsed.p99Ms,
          clientCpuPercent: parsed.clientCpuPercent,
        });
      } catch {
        rejectLoad(new Error(`Go load generator produced no JSON\n${stdout}\n${stderr}`));
      }
    });
  });
}

async function withServerCpu(pid, run) {
  const samples = [];
  const timer = setInterval(() => {
    sampleProcessTreeCpu(pid).then((value) => {
      if (Number.isFinite(value)) samples.push(value);
    });
  }, 250);
  try {
    const result = await run();
    return {
      ...result,
      serverCpuPercentMedian: samples.length ? median(samples) : null,
      serverCpuPercentMax: samples.length ? Math.max(...samples) : null,
    };
  } finally {
    clearInterval(timer);
  }
}

async function sampleProcessTreeCpu(rootPid) {
  if (process.platform === "win32") return null;
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,pcpu="], { maxBuffer: 1024 * 1024 });
    const rows = new Map();
    const children = new Map();
    for (const line of stdout.split("\n")) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const cpu = Number(match[3]);
      rows.set(pid, cpu);
      const list = children.get(ppid) ?? [];
      list.push(pid);
      children.set(ppid, list);
    }
    let total = 0;
    const queue = [rootPid];
    const seen = new Set();
    while (queue.length > 0) {
      const pid = queue.shift();
      if (seen.has(pid)) continue;
      seen.add(pid);
      total += rows.get(pid) ?? 0;
      for (const child of children.get(pid) ?? []) queue.push(child);
    }
    return total;
  } catch {
    return null;
  }
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: HOST, port: 0 }, resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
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

function summarize(samples) {
  return {
    requestsPerSecondMedian: median(samples.map((sample) => sample.requestsPerSecond)),
    requestsPerSecondMad: medianAbsoluteDeviation(samples.map((sample) => sample.requestsPerSecond)),
    p50MsMedian: median(samples.map((sample) => sample.p50Ms)),
    p95MsMedian: median(samples.map((sample) => sample.p95Ms)),
    p99MsMedian: median(samples.map((sample) => sample.p99Ms)),
    p95MsMad: medianAbsoluteDeviation(samples.map((sample) => sample.p95Ms)),
    p99MsMad: medianAbsoluteDeviation(samples.map((sample) => sample.p99Ms)),
    serverCpuPercentMedian: median(samples.map((sample) => sample.serverCpuPercentMedian).filter(Number.isFinite)),
    serverCpuPercentMax: Math.max(0, ...samples.map((sample) => sample.serverCpuPercentMax ?? 0)),
    errorCount: samples.reduce((sum, sample) => sum + sample.errors, 0),
  };
}

function buildComparisons(rows) {
  const baselineIds = new Set(adapters.filter((adapter) => adapter.baseline).map((adapter) => adapter.id));
  return scenarios.map((scenario) => {
    const forScenario = rows.filter((row) => row.scenario === scenario.id);
    const supacloud = forScenario.find((row) => row.adapter === "supacloud-elysia-bun")?.summary;
    const nativeElysia = forScenario.find((row) => row.adapter === "elysia-native-contract-bun")?.summary;
    const native = forScenario.filter((row) => !["supacloud-elysia-bun", "elysia-native-contract-bun"].includes(row.adapter)
      && !baselineIds.has(row.adapter));
    const fastestNative = native.reduce((best, row) => !best || row.summary.requestsPerSecondMedian > best.summary.requestsPerSecondMedian ? row : best, undefined);
    return {
      scenario: scenario.id,
      supacloudVsNativeElysia: comparison(supacloud, nativeElysia),
      supacloudVsFastestNative: comparison(supacloud, fastestNative?.summary),
      fastestNativeAdapter: fastestNative?.adapter ?? null,
    };
  });
}

function comparison(left, right) {
  if (!left || !right) return null;
  if (!Number.isFinite(left.requestsPerSecondMedian) || !Number.isFinite(right.requestsPerSecondMedian)) return null;
  if (!Number.isFinite(left.p95MsMedian) || !Number.isFinite(right.p95MsMedian)) return null;
  return {
    requestsPerSecondDeltaPercent: (left.requestsPerSecondMedian / right.requestsPerSecondMedian - 1) * 100,
    p95DeltaPercent: (left.p95MsMedian / right.p95MsMedian - 1) * 100,
  };
}

function renderMarkdown(report) {
  const lines = [
    "# Framework comparison benchmark",
    "",
    `Generated: ${report.generatedAt} · ${report.client.implementation} (${report.client.runtime}) · ${report.host.platform}/${report.host.arch}`,
    "",
    `Configuration: ${report.configuration.durationMs ? `${report.configuration.durationMs}ms` : `${report.configuration.requests} requests`} × ${report.configuration.rounds} rounds, concurrency ${report.configuration.concurrency}, warmup ${report.configuration.warmup}, normalize ${report.configuration.normalize}, seed ${report.configuration.seed}; SupaCloud uses compiler-generated positional invokers.`,
    "",
    "Values are medians of round-level measurements; spread is median absolute deviation (MAD). Lower latency is better; higher throughput is better.",
    "",
  ];
  for (const scenario of scenarios) {
    lines.push(`## ${scenario.id}`, "", "| Adapter | Validation | Requests/s (median ± MAD) | P50 ms | P95 ms | P99 ms | Server CPU | Errors |", "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const row of report.results.filter((item) => item.scenario === scenario.id).sort((left, right) => right.summary.requestsPerSecondMedian - left.summary.requestsPerSecondMedian)) {
      const adapter = report.adapters.find((item) => item.id === row.adapter);
      lines.push(`| ${adapter?.label ?? row.adapter} | ${adapter?.validation ?? "-"} | ${formatRps(row.summary)} | ${format(row.summary.p50MsMedian)} | ${format(row.summary.p95MsMedian)} | ${format(row.summary.p99MsMedian)} | ${formatCpu(row.summary.serverCpuPercentMedian)} | ${row.summary.errorCount} |`);
    }
    const comparison = report.comparisons.find((item) => item.scenario === scenario.id);
    if (comparison?.supacloudVsNativeElysia && comparison.supacloudVsFastestNative) {
      lines.push(
        "",
        `SupaCloud vs native Elysia with the same contracts: RPS ${signed(comparison.supacloudVsNativeElysia.requestsPerSecondDeltaPercent)}%, P95 ${signed(comparison.supacloudVsNativeElysia.p95DeltaPercent)}%; vs fastest native (${comparison.fastestNativeAdapter}): RPS ${signed(comparison.supacloudVsFastestNative.requestsPerSecondDeltaPercent)}%, P95 ${signed(comparison.supacloudVsFastestNative.p95DeltaPercent)}%.`,
      );
    }
    lines.push("");
  }
  if (report.adapters.some((adapter) => adapter.baseline)) {
    lines.push("`raw-bun` is an unvalidated transport baseline and is excluded from the fastest-native comparison.", "");
  }
  lines.push("The benchmark measures relative loopback framework overhead. It does not model database, network, TLS, authentication, logging, or production concurrency.", "");
  return lines.join("\n");
}

function format(value) {
  return Number.isFinite(value) ? value.toFixed(3) : "-";
}

function formatRps(summary) {
  if (!Number.isFinite(summary.requestsPerSecondMedian)) return "-";
  const value = Math.round(summary.requestsPerSecondMedian).toLocaleString("en-US");
  return Number.isFinite(summary.requestsPerSecondMad)
    ? `${value} ± ${Math.round(summary.requestsPerSecondMad).toLocaleString("en-US")}`
    : value;
}

function formatCpu(value) {
  return Number.isFinite(value) ? `${value.toFixed(0)}%` : "-";
}

function signed(value) {
  return Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${value.toFixed(1)}` : "-";
}
