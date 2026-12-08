import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAgentWorkbenchRoutes } from "../../src/routes/agent-workbench";
import { WorkbenchCheckpointService } from "../../src/services/workbench-checkpoint.service";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("agentWorkbenchRoutes", () => {
  test("GET /status reports fail-closed sandbox readiness and POST /sandbox/exec returns 503 when disabled", async () => {
    const routes = createAgentWorkbenchRoutes({
      authorize: async () => null,
      inspectSandbox: async () => ({
        ready: false,
        enabled: false,
        backend: null,
        isolationLevel: null,
        image: "oven/bun:1-alpine",
        runtimeBinary: null,
        runtimeAvailable: false,
        allowInstallEgress: false,
        hardenedFlags: [],
        reason: "Isolated agent sandbox is disabled",
      }),
    });

    const statusRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_a/workbench/status"),
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      project_ref: string;
      sandbox: { ready: boolean };
      checkpoints_count: number;
    };
    expect(statusJson.project_ref).toBe("proj_a");
    expect(statusJson.sandbox.ready).toBe(false);
    expect(statusJson.checkpoints_count).toBe(0);

    const execRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_a/workbench/sandbox/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspace_dir: "proj_a",
          command: ["bun", "test"],
        }),
      }),
    );
    expect(execRes.status).toBe(503);
  });

  test("POST /sandbox/exec delegates to isolated runner when sandbox is ready", async () => {
    const routes = createAgentWorkbenchRoutes({
      authorize: async () => null,
      inspectSandbox: async () => ({
        ready: true,
        enabled: true,
        backend: "gvisor",
        isolationLevel: "microvm-or-user-kernel",
        image: "oven/bun:1-alpine",
        runtimeBinary: "docker",
        runtimeAvailable: true,
        allowInstallEgress: false,
        hardenedFlags: ["--read-only"],
      }),
      runSandbox: async (req) => ({
        ok: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 42,
        stdout: `ran ${req.command.join(" ")}`,
        stderr: "",
        truncated: false,
        isolationBackend: "gvisor",
        isolationLevel: "microvm-or-user-kernel",
        networkMode: "none",
      }),
    });

    const execRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_a/workbench/sandbox/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspace_dir: "proj_a",
          command: ["bun", "run", "build"],
        }),
      }),
    );
    expect(execRes.status).toBe(200);
    const receipt = (await execRes.json()) as { ok: boolean; isolationBackend: string; stdout: string };
    expect(receipt.ok).toBe(true);
    expect(receipt.isolationBackend).toBe("gvisor");
    expect(receipt.stdout).toBe("ran bun run build");
  });

  test("coupled Code + CoW DB branch checkpoints create, list, rollback, and enforce project isolation", async () => {
    const branchesCreated: Array<{ projectRef: string; checkpointId: string }> = [];
    const checkpointService = new WorkbenchCheckpointService(undefined, {
      createDbBranch: async ({ projectRef, checkpointId }) => {
        branchesCreated.push({ projectRef, checkpointId });
        return {
          branchRef: `br_${checkpointId.slice(-6)}`,
          cloneStrategy: "zfs_clone",
          previewUrl: `https://br_${checkpointId.slice(-6)}.preview.local`,
        };
      },
    });
    const routes = createAgentWorkbenchRoutes({
      authorize: async () => null,
      inspectSandbox: async () => ({
        ready: false,
        enabled: false,
        backend: null,
        isolationLevel: null,
        image: "oven/bun:1-alpine",
        runtimeBinary: null,
        runtimeAvailable: false,
        allowInstallEgress: false,
        hardenedFlags: [],
      }),
      checkpointService,
    });

    const tree1 = "a".repeat(40);
    const tree2 = "b".repeat(40);

    const cp1Res = await routes.handle(
      new Request("http://localhost/v1/projects/proj_a/workbench/checkpoints", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          label: "Turn 1: initial auth + tasks",
          git_tree_sha: tree1,
          turn_id: "turn-1",
          files_changed: ["src/App.tsx"],
          capture_db_branch: true,
        }),
      }),
    );
    expect(cp1Res.status).toBe(200);
    const cp1Body = (await cp1Res.json()) as {
      checkpoint: { id: string; dbBranchRef: string; previewUrl: string; dbCloneStrategy: string };
    };
    expect(cp1Body.checkpoint.dbBranchRef).toContain("br_");
    expect(cp1Body.checkpoint.dbCloneStrategy).toBe("zfs_clone");
    expect(branchesCreated).toHaveLength(1);

    await routes.handle(
      new Request("http://localhost/v1/projects/proj_a/workbench/checkpoints", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          label: "Turn 2: broken edit",
          git_tree_sha: tree2,
          turn_id: "turn-2",
          capture_db_branch: true,
        }),
      }),
    );

    // Cross-project rollback must return 404
    const crossRes = await routes.handle(
      new Request(`http://localhost/v1/projects/proj_other/workbench/checkpoints/${cp1Body.checkpoint.id}/rollback`, {
        method: "POST",
      }),
    );
    expect(crossRes.status).toBe(404);

    // Roll back proj_a to Turn 1
    const rbRes = await routes.handle(
      new Request(`http://localhost/v1/projects/proj_a/workbench/checkpoints/${cp1Body.checkpoint.id}/rollback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ create_safety_checkpoint: true }),
      }),
    );
    expect(rbRes.status).toBe(200);
    const rbJson = (await rbRes.json()) as {
      ok: boolean;
      rolledBackTo: { id: string; status: string };
      safetyCheckpoint: { label: string } | null;
      activeDbBranchRef: string;
    };
    expect(rbJson.ok).toBe(true);
    expect(rbJson.rolledBackTo.id).toBe(cp1Body.checkpoint.id);
    expect(rbJson.rolledBackTo.status).toBe("active");
    expect(rbJson.safetyCheckpoint?.label).toBe(`pre-rollback:${cp1Body.checkpoint.id}`);
    expect(rbJson.activeDbBranchRef).toBe(cp1Body.checkpoint.dbBranchRef);
  });

  test("telemetry ingestion redacts tokens/keys, returns newest first, and clears cleanly", async () => {
    const routes = createAgentWorkbenchRoutes({
      authorize: async () => null,
    });

    const postRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_a/workbench/telemetry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          events: [
            {
              kind: "network_error",
              method: "GET",
              status: 403,
              url: "https://api.example.com/rest/v1/tasks?apikey=secret123",
              message: "Authorization: Bearer my-secret-token failed with 42501",
              traceId: "trace-rls-1",
            },
          ],
        }),
      }),
    );
    expect(postRes.status).toBe(200);

    const getRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_a/workbench/telemetry"),
    );
    const getJson = (await getRes.json()) as {
      total: number;
      events: Array<{ url?: string; message: string; traceId?: string }>;
    };
    expect(getJson.total).toBe(1);
    expect(getJson.events[0]?.url).toContain("apikey=[REDACTED]");
    expect(getJson.events[0]?.message).toContain("Bearer [REDACTED]");
    expect(getJson.events[0]?.traceId).toBe("trace-rls-1");

    const delRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_a/workbench/telemetry", { method: "DELETE" }),
    );
    expect(delRes.status).toBe(200);
    const afterDel = (await (await routes.handle(
      new Request("http://localhost/v1/projects/proj_a/workbench/telemetry"),
    )).json()) as { total: number };
    expect(afterDel.total).toBe(0);
  });

  test("POST /files/apply -> GET /files -> GET /files/content -> POST /checkpoints/:id/rollback restores Git workspace and rejects service_role", async () => {
    const workspacesRoot = await mkdtemp(path.join(os.tmpdir(), "supacloud-wb-routes-"));
    tempDirs.push(workspacesRoot);

    const routes = createAgentWorkbenchRoutes({
      authorize: async () => null,
      workspacesRoot,
      createDbBranch: async ({ checkpointId }) => ({
        branchRef: `br_${checkpointId.slice(-6)}`,
        cloneStrategy: "zfs_clone",
      }),
    });

    const leakRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_ws/workbench/files/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          edits: [{ path: "src/client.ts", content: "const k = import.meta.env.VITE_SUPABASE_SERVICE_ROLE_KEY;" }],
        }),
      }),
    );
    expect(leakRes.status).toBe(400);

    const apply1 = await routes.handle(
      new Request("http://localhost/v1/projects/proj_ws/workbench/files/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          label: "Turn 1: initial app",
          edits: [{ path: "src/App.tsx", content: "export function App() { return 'v1'; }\n" }],
          capture_db_branch: false,
        }),
      }),
    );
    expect(apply1.status).toBe(200);
    const body1 = (await apply1.json()) as {
      files_written: string[];
      git_tree_sha: string;
      checkpoint: { id: string; gitTreeSha: string };
    };
    expect(body1.files_written).toEqual(["src/App.tsx"]);
    expect(body1.checkpoint.gitTreeSha).toBe(body1.git_tree_sha);

    const apply2 = await routes.handle(
      new Request("http://localhost/v1/projects/proj_ws/workbench/files/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          label: "Turn 2: bad edit",
          edits: [
            { path: "src/App.tsx", content: "export function App() { return 'broken-v2'; }\n" },
            { path: "src/NewBroken.tsx", content: "export const bad = true;\n" },
          ],
          capture_db_branch: false,
        }),
      }),
    );
    expect(apply2.status).toBe(200);

    const listRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_ws/workbench/files"),
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { files: Array<{ path: string }> };
    expect(listJson.files.map((f) => f.path)).toContain("src/NewBroken.tsx");

    const rollbackRes = await routes.handle(
      new Request(`http://localhost/v1/projects/proj_ws/workbench/checkpoints/${body1.checkpoint.id}/rollback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ create_safety_checkpoint: true }),
      }),
    );
    expect(rollbackRes.status).toBe(200);

    const contentRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_ws/workbench/files/content?path=src%2FApp.tsx"),
    );
    expect(contentRes.status).toBe(200);
    const contentJson = (await contentRes.json()) as { content: string };
    expect(contentJson.content).toContain("'v1'");

    const missingAfterRollback = await routes.handle(
      new Request("http://localhost/v1/projects/proj_ws/workbench/files/content?path=src%2FNewBroken.tsx"),
    );
    expect(missingAfterRollback.status).toBe(404);

    // Omitting git_tree_sha captures live workspace tree automatically
    const autoCpRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj_ws/workbench/checkpoints", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Manual auto-tree snapshot", capture_db_branch: false }),
      }),
    );
    expect(autoCpRes.status).toBe(200);
    const autoCpJson = (await autoCpRes.json()) as { checkpoint: { gitTreeSha: string } };
    expect(autoCpJson.checkpoint.gitTreeSha).toMatch(/^[a-f0-9]{40}$/);
  });
});
