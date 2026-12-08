import { resolve } from "node:path";
import { runHostedCompatPreflight } from "../packages/cli/src/shared/tools/hosted-compat-preflight";
import { FULLSTACK_BENCHMARK_SCENARIOS, type FullstackScenarioId } from "./vibecoding-eval";

export interface WorkspaceVerificationOptions {
  workspaceDir: string;
  scenario: FullstackScenarioId;
  liteUrl?: string;
  runTypecheck?: boolean;
  runTests?: boolean;
  fetchFn?: typeof fetch;
}

export interface WorkspaceVerificationResult {
  evidence: "local-workspace-automated-checks";
  scenario: FullstackScenarioId;
  workspaceDir: string;
  elapsedMs: number;
  preflightOk: boolean;
  rlsMissingTables: number;
  serviceRoleLeaked: boolean;
  liveSchemaChecked: boolean;
  rlsMatrixChecked: boolean;
  rlsMatrixPassed: boolean | null;
  typecheckPassed: boolean | null;
  testsPassed: boolean | null;
  securityCompliant: boolean;
  blockers: Array<{ code: string; message: string; file?: string }>;
  warnings: Array<{ code: string; message: string; file?: string }>;
}

async function runCommandInDir(cmd: string[], cwd: string): Promise<{ exitCode: number; output: string }> {
  const child = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout ? new Response(child.stdout).text() : Promise.resolve(""),
    child.stderr ? new Response(child.stderr).text() : Promise.resolve(""),
    child.exited,
  ]);
  return { exitCode: exitCode ?? 1, output: `${stdout}\n${stderr}`.trim() };
}

export async function verifyBenchmarkWorkspace(
  options: WorkspaceVerificationOptions,
): Promise<WorkspaceVerificationResult> {
  if (!Object.hasOwn(FULLSTACK_BENCHMARK_SCENARIOS, options.scenario)) {
    throw new Error(`Unknown benchmark scenario: ${String(options.scenario)}`);
  }
  const start = performance.now();
  const workspaceDir = resolve(options.workspaceDir);
  const fetchFn = options.fetchFn ?? fetch;

  const preflight = await runHostedCompatPreflight({
    projectDir: workspaceDir,
    ...(options.liteUrl === undefined ? {} : { liteUrl: options.liteUrl }),
    fetchFn,
  });

  const serviceRoleLeaked = preflight.blockers.some((b) => b.code === "service_role_exposed_to_frontend");
  let rlsMissingTables = preflight.blockers.filter(
    (b) => b.code === "migration_rls_missing" || b.code === "live_rls_disabled",
  ).length;

  let liveSchemaChecked = false;
  let rlsMatrixChecked = false;
  let rlsMatrixPassed: boolean | null = null;

  if (options.liteUrl) {
    const baseUrl = options.liteUrl.replace(/\/+$/, "");
    try {
      const schemaRes = await fetchFn(`${baseUrl}/_supacloud/debug/schema?schema=public`);
      if (schemaRes.ok) {
        liveSchemaChecked = true;
        const schemaJson = (await schemaRes.json()) as { missingRlsTables?: unknown };
        if (Array.isArray(schemaJson.missingRlsTables)) {
          rlsMissingTables = Math.max(rlsMissingTables, schemaJson.missingRlsTables.length);
        }
      }
      const matrixRes = await fetchFn(`${baseUrl}/_supacloud/debug/rls-matrix`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ schema: "public" }),
      });
      if (matrixRes.ok) {
        rlsMatrixChecked = true;
        const matrixJson = (await matrixRes.json()) as { passed?: unknown };
        rlsMatrixPassed = matrixJson.passed === true;
      }
    } catch {
      // Lite endpoint unreachable; live checks remain false/null
    }
  }

  let typecheckPassed: boolean | null = null;
  if (options.runTypecheck) {
    const res = await runCommandInDir([process.execPath, "run", "typecheck"], workspaceDir);
    typecheckPassed = res.exitCode === 0;
  }

  let testsPassed: boolean | null = null;
  if (options.runTests) {
    const res = await runCommandInDir([process.execPath, "test"], workspaceDir);
    testsPassed = res.exitCode === 0;
  }

  const securityCompliant =
    rlsMissingTables === 0
    && !serviceRoleLeaked
    && (rlsMatrixChecked ? rlsMatrixPassed === true : preflight.ok);

  return {
    evidence: "local-workspace-automated-checks",
    scenario: options.scenario,
    workspaceDir,
    elapsedMs: Math.round(performance.now() - start),
    preflightOk: preflight.ok,
    rlsMissingTables,
    serviceRoleLeaked,
    liveSchemaChecked,
    rlsMatrixChecked,
    rlsMatrixPassed,
    typecheckPassed,
    testsPassed,
    securityCompliant,
    blockers: preflight.blockers.map(({ code, message, file }) => ({ code, message, ...(file ? { file } : {}) })),
    warnings: preflight.warnings.map(({ code, message, file }) => ({ code, message, ...(file ? { file } : {}) })),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let dir = process.cwd();
  let scenario: string | undefined;
  let liteUrl: string | undefined;
  let runTypecheck = false;
  let runTests = false;

  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--dir" && args[i + 1]) dir = args[++i]!;
    else if (flag === "--scenario" && args[i + 1]) scenario = args[++i]!;
    else if (flag === "--lite-url" && args[i + 1]) liteUrl = args[++i]!;
    else if (flag === "--typecheck") runTypecheck = true;
    else if (flag === "--test") runTests = true;
    else throw new Error(`Unknown flag: ${flag}`);
  }

  if (!scenario || !Object.hasOwn(FULLSTACK_BENCHMARK_SCENARIOS, scenario)) {
    throw new Error(
      `Usage: bun scripts/vibecoding-benchmark-runner.ts --scenario <${Object.keys(FULLSTACK_BENCHMARK_SCENARIOS).join("|")}> --dir <workspace> [--lite-url http://127.0.0.1:54321] [--typecheck] [--test]`,
    );
  }

  const result = await verifyBenchmarkWorkspace({
    workspaceDir: dir,
    scenario: scenario as FullstackScenarioId,
    ...(liteUrl === undefined ? {} : { liteUrl }),
    runTypecheck,
    runTests,
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.securityCompliant || result.typecheckPassed === false || result.testsPassed === false) {
    process.exitCode = 1;
  }
}
