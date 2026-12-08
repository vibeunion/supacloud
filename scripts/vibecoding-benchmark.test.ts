import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initializeAppProject } from "../packages/cli/src/shared/tools/app-starter";
import { verifyBenchmarkWorkspace } from "./vibecoding-benchmark-runner";
import { evaluateFullstackBenchmarkRuns, FULLSTACK_BENCHMARK_SCENARIOS } from "./vibecoding-eval";

const dirs: string[] = [];

afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

test("evaluateFullstackBenchmarkRuns computes the 4 core E2E metrics across agents and scenarios", () => {
  expect(Object.keys(FULLSTACK_BENCHMARK_SCENARIOS)).toHaveLength(6);

  const report = evaluateFullstackBenchmarkRuns({
    version: 2,
    trials: [
      {
        id: "claude-1",
        agent: "claude-code",
        scenario: "kanban-auth-rls",
        ttfaMs: 120_000,
        repairRounds: 0,
        inputTokens: 15_000,
        outputTokens: 5_000,
        firstPassBrowserOk: true,
        finalBrowserOk: true,
        rlsMatrixPassed: true,
        rlsMissingTables: 0,
        serviceRoleLeaked: false,
        crossTenantAccessBlocked: true,
        previewVerified: false,
        changedFiles: ["supabase/migrations/001_kanban.sql", "src/App.tsx"],
      },
      {
        id: "codex-1",
        agent: "codex",
        scenario: "kanban-auth-rls",
        ttfaMs: 200_000,
        repairRounds: 2,
        inputTokens: 30_000,
        outputTokens: 10_000,
        firstPassBrowserOk: false,
        finalBrowserOk: true,
        rlsMatrixPassed: true,
        rlsMissingTables: 0,
        serviceRoleLeaked: false,
        crossTenantAccessBlocked: true,
        previewVerified: false,
        changedFiles: ["supabase/migrations/001_kanban.sql", "src/App.tsx"],
      },
      {
        id: "gemini-1",
        agent: "gemini",
        scenario: "lite-to-preview-ship",
        ttfaMs: 160_000,
        repairRounds: 0,
        inputTokens: 18_000,
        outputTokens: 6_000,
        firstPassBrowserOk: true,
        finalBrowserOk: true,
        rlsMatrixPassed: true,
        rlsMissingTables: 1,
        serviceRoleLeaked: false,
        crossTenantAccessBlocked: true,
        previewVerified: true,
        changedFiles: ["supabase/migrations/001_app.sql"],
      },
    ],
  });

  expect(report.version).toBe(2);
  expect(report.evidence).toBe("recorded-agent-results-not-independently-attested");
  expect(report.summary.count).toBe(3);
  expect(report.summary.firstPassE2eSuccessRate).toBeCloseTo(1 / 3);
  expect(report.summary.finalE2eSuccessRate).toBeCloseTo(2 / 3);
  expect(report.summary.securityComplianceRate).toBeCloseTo(2 / 3);
  expect(report.summary.meanRepairRounds).toBeCloseTo(2 / 3);
  expect(report.summary.meanTotalTokens).toBeCloseTo((20_000 + 40_000 + 24_000) / 3);
  expect(report.summary.meanTtfaMs).toBe(160_000);
  expect(report.summary.p50TtfaMs).toBe(160_000);
  expect(report.summary.p95TtfaMs).toBe(200_000);

  expect(report.byAgent["claude-code"]?.firstPassE2eSuccessRate).toBe(1);
  expect(report.byAgent["codex"]?.meanRepairRounds).toBe(2);
  expect(report.byAgent["gemini"]?.securityComplianceRate).toBe(0);
});

test("evaluateFullstackBenchmarkRuns rejects credentials, prompts, and invalid paths", () => {
  expect(() => evaluateFullstackBenchmarkRuns({ version: 2, trials: [] })).toThrow();
  expect(() => evaluateFullstackBenchmarkRuns({
    version: 2,
    trials: [{
      id: "bad-1",
      agent: "claude-code",
      scenario: "kanban-auth-rls",
      ttfaMs: 1000,
      repairRounds: 0,
      inputTokens: 100,
      outputTokens: 50,
      firstPassBrowserOk: true,
      finalBrowserOk: true,
      rlsMatrixPassed: true,
      rlsMissingTables: 0,
      serviceRoleLeaked: false,
      crossTenantAccessBlocked: true,
      previewVerified: false,
      changedFiles: ["../outside.ts"],
    }],
  })).toThrow();
});

test("verifyBenchmarkWorkspace audits fullstack starter cleanly and flags RLS/service_role violations", async () => {
  const cleanDir = await mkdtemp(join(tmpdir(), "vibecoding-bench-clean-"));
  dirs.push(cleanDir);
  await initializeAppProject({ root: cleanDir, name: "bench-app", template: "fullstack" });

  const cleanResult = await verifyBenchmarkWorkspace({
    workspaceDir: cleanDir,
    scenario: "kanban-auth-rls",
  });
  expect(cleanResult.securityCompliant).toBe(true);
  expect(cleanResult.rlsMissingTables).toBe(0);
  expect(cleanResult.serviceRoleLeaked).toBe(false);

  const dirtyDir = await mkdtemp(join(tmpdir(), "vibecoding-bench-dirty-"));
  dirs.push(dirtyDir);
  await mkdir(join(dirtyDir, "supabase", "migrations"), { recursive: true });
  await mkdir(join(dirtyDir, "src"), { recursive: true });
  await writeFile(
    join(dirtyDir, "supabase", "migrations", "20260101000000_open.sql"),
    "CREATE TABLE public.boards (id uuid PRIMARY KEY);\n",
  );
  await writeFile(
    join(dirtyDir, "src", "client.ts"),
    "const key = import.meta.env.VITE_SUPABASE_SERVICE_ROLE_KEY;\n",
  );

  const dirtyResult = await verifyBenchmarkWorkspace({
    workspaceDir: dirtyDir,
    scenario: "kanban-auth-rls",
  });
  expect(dirtyResult.securityCompliant).toBe(false);
  expect(dirtyResult.rlsMissingTables).toBe(1);
  expect(dirtyResult.serviceRoleLeaked).toBe(true);
});

test("CLI executes scripts/vibecoding-eval.ts against scripts/fixtures/vibecoding-benchmark-sample.json", () => {
  const repoRoot = resolve(import.meta.dir, "..");
  const run = spawnSync(
    "bun",
    ["scripts/vibecoding-eval.ts", "scripts/fixtures/vibecoding-benchmark-sample.json"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  expect(run.status).toBe(0);
  const parsed = JSON.parse(run.stdout) as {
    version: number;
    evidence: string;
    summary: {
      count: number;
      firstPassE2eSuccessRate: number;
      finalE2eSuccessRate: number;
      securityComplianceRate: number;
      meanRepairRounds: number;
      meanTotalTokens: number;
      meanTtfaMs: number;
    };
  };
  expect(parsed.version).toBe(2);
  expect(parsed.evidence).toBe("recorded-agent-results-not-independently-attested");
  expect(parsed.summary.count).toBe(6);
  expect(parsed.summary.firstPassE2eSuccessRate).toBe(0.5);
  expect(parsed.summary.finalE2eSuccessRate).toBe(1);
  expect(parsed.summary.securityComplianceRate).toBe(1);
  expect(parsed.summary.meanRepairRounds).toBeCloseTo(0.5);
  expect(parsed.summary.meanTotalTokens).toBeGreaterThan(0);
  expect(parsed.summary.meanTtfaMs).toBeGreaterThan(0);
});
