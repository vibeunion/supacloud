import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const root = dirname(fileURLToPath(import.meta.url));
const options = parseOptions(process.argv.slice(2));
const adapter = options.adapter ?? "supacloud-bun-native-aot";
const scenarioId = options.scenario ?? "json-body";
const requests = positiveInteger(options.requests, 50_000, "requests");
const concurrency = positiveInteger(options.concurrency, 64, "concurrency");
const normalize = options.normalize ?? "true";
if (normalize !== "true" && normalize !== "false") {
  throw new Error("normalize must be true or false");
}
const phases = options.phases === true || options.phases === "true";
const scenarios = {
  "static-json": { method: "GET", path: "/json" },
  "path-params": { method: "GET", path: "/params/benchmark" },
  "json-body": { method: "POST", path: "/echo", body: JSON.stringify({ value: 42, label: "benchmark" }) },
};
const scenario = scenarios[scenarioId];
if (!scenario) throw new Error(`Unknown scenario: ${scenarioId}`);
const output = resolve(process.cwd(), options.output ?? `profile-${adapter}-${scenarioId}.md`);

const port = await freePort();
const profileDir = await mkdtemp(resolve(tmpdir(), "supacloud-profile-"));
const childOutput = { stdout: "", stderr: "" };
const child = spawn(process.env.BUN_BIN ?? "bun", [
  ...(phases ? [] : ["--cpu-prof-md", "--cpu-prof-dir", profileDir, "--cpu-prof-name", "profile.md"]),
  resolve(root, "server.mjs"),
  "--adapter", adapter,
  "--port", String(port),
], {
  cwd: root,
  env: { ...process.env, BENCH_NORMALIZE: normalize, ...(phases ? { BENCH_PHASES: "1" } : {}) },
  stdio: ["ignore", "pipe", "pipe"],
});

try {
  await waitForReady(child, adapter, childOutput);
  const loadgen = resolve(root, "node_modules", ".cache", "loadgen", "loadgen");
  await mkdir(resolve(root, "node_modules", ".cache", "loadgen"), { recursive: true });
  const build = spawnSync(process.env.GO_BIN ?? "go", ["build", "-o", loadgen, "."], {
    cwd: resolve(root, "loadgen"),
    stdio: "inherit",
  });
  if (build.status !== 0) throw new Error("Failed to build the Go load generator");
  const args = [
    "-url", `http://127.0.0.1:${port}${scenario.path}`,
    "-method", scenario.method,
    "-c", String(concurrency),
    "-n", String(requests),
    "-warmup", "1s",
    "-json",
  ];
  if (scenario.body !== undefined) args.push("-body", scenario.body);
  const load = spawnSync(loadgen, args, { encoding: "utf8" });
  if (load.status !== 0) throw new Error(`Load generator failed\n${load.stderr}`);
  child.kill("SIGTERM");
  await waitForExit(child);
  if (phases) {
    const phaseLine = childOutput.stdout.split(/\r?\n/).find((line) => line.includes('"event":"phases"'));
    process.stdout.write(`${load.stdout.trim()}\n${phaseLine ?? "no phase data"}\n`);
  } else {
  const profile = await readFile(resolve(profileDir, "profile.md"), "utf8");
  await writeFile(output, profile);
  process.stdout.write(`${load.stdout.trim()}\nprofile: ${output}\n`);
  }
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await waitForExit(child).catch(() => undefined);
  await rm(profileDir, { recursive: true, force: true });
}

function parseOptions(values) {
  const parsed = {};
  const booleanFlags = new Set(["phases"]);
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

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, resolveListen);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  if (!port) throw new Error("Unable to allocate a profiling port");
  return port;
}

function waitForReady(child, adapter, output) {
  return new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`Timed out starting ${adapter}\n${output.stdout}\n${output.stderr}`)), 30_000);
    child.stdout.on("data", (chunk) => {
      output.stdout = `${output.stdout}${chunk}`.slice(-64_000);
      for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) {
        try {
          if (JSON.parse(line).event === "ready") {
            clearTimeout(timer);
            resolveReady();
          }
        } catch {
          // Ignore non-JSON startup output.
        }
      }
    });
    child.stderr.on("data", (chunk) => { output.stderr = `${output.stderr}${chunk}`.slice(-8_000); });
    child.once("error", (error) => { clearTimeout(timer); rejectReady(error); });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      rejectReady(new Error(`${adapter} exited before ready: ${code ?? signal}\n${output.stdout}\n${output.stderr}`));
    });
  });
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => child.once("exit", resolveExit));
}
