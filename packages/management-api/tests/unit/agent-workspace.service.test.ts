import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  applyAgentWorkspaceEdits,
  assertNoFrontendServiceRoleLeak,
  captureAgentWorkspaceGitTree,
  isSafeWorkspaceRelPath,
  listAgentWorkspaceFiles,
  readAgentWorkspaceFile,
  restoreAgentWorkspaceGitTree,
} from "../../src/services/agent-workspace.service";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("agentWorkspaceService", () => {
  test("blocks path traversal, .env/.git writes, and service_role exposure", () => {
    expect(isSafeWorkspaceRelPath("src/App.tsx")).toBe(true);
    expect(isSafeWorkspaceRelPath("../escape.ts")).toBe(false);
    expect(isSafeWorkspaceRelPath("/etc/passwd")).toBe(false);
    expect(isSafeWorkspaceRelPath(".git/config")).toBe(false);
    expect(isSafeWorkspaceRelPath(".env.local")).toBe(false);
    expect(isSafeWorkspaceRelPath("nested/.env")).toBe(false);

    expect(() =>
      assertNoFrontendServiceRoleLeak(
        "src/lib/supabase.ts",
        'const k = import.meta.env.VITE_SUPABASE_SERVICE_ROLE_KEY;',
      ),
    ).toThrow(/service_role/i);
    expect(() =>
      assertNoFrontendServiceRoleLeak(
        "src/lib/supabase.ts",
        'const SUPABASE_SERVICE_ROLE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.fake";',
      ),
    ).toThrow(/service_role/i);
  });

  test("applies edits, captures Git trees, lists/reads files, and restores previous tree", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "supacloud-agent-ws-"));
    tempDirs.push(root);

    const initial = await captureAgentWorkspaceGitTree("proj_ws1", root);
    expect(initial.gitTreeSha).toMatch(/^[a-f0-9]{40}$/);

    const turn1 = await applyAgentWorkspaceEdits(
      "proj_ws1",
      [
        { path: "src/App.tsx", content: "export const version = 1;\n" },
        { path: "supabase/migrations/001.sql", content: "CREATE TABLE items(id int);\n" },
      ],
      "turn 1",
      root,
    );
    expect(turn1.filesWritten).toEqual(["src/App.tsx", "supabase/migrations/001.sql"]);
    expect(turn1.gitTreeSha).not.toBe(initial.gitTreeSha);

    const turn2 = await applyAgentWorkspaceEdits(
      "proj_ws1",
      [
        { path: "src/App.tsx", content: "export const version = 2;\n" },
        { path: "src/ExtraBroken.tsx", content: "broken();\n" },
      ],
      "turn 2",
      root,
    );
    expect(turn2.gitTreeSha).not.toBe(turn1.gitTreeSha);

    const listedBeforeRollback = await listAgentWorkspaceFiles("proj_ws1", root);
    expect(listedBeforeRollback.files.map((f) => f.path)).toContain("src/ExtraBroken.tsx");

    await restoreAgentWorkspaceGitTree("proj_ws1", turn1.gitTreeSha, root);

    const restoredFile = await readAgentWorkspaceFile("proj_ws1", "src/App.tsx", root);
    expect(restoredFile.content).toBe("export const version = 1;\n");

    const listedAfterRollback = await listAgentWorkspaceFiles("proj_ws1", root);
    expect(listedAfterRollback.files.map((f) => f.path)).not.toContain("src/ExtraBroken.tsx");
  });

  test("refuses to read or write through a workspace symlink", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "supacloud-agent-ws-link-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "supacloud-agent-ws-outside-"));
    tempDirs.push(root, outside);
    const secret = path.join(outside, "secret.txt");
    await writeFile(secret, "host-secret");

    await captureAgentWorkspaceGitTree("proj_link", root);
    const workspace = path.join(root, "proj_link");
    await symlink(secret, path.join(workspace, "leak.txt"));
    await symlink(outside, path.join(workspace, "outside-dir"));

    await expect(readAgentWorkspaceFile("proj_link", "leak.txt", root)).rejects.toThrow(/symlink/i);
    await expect(applyAgentWorkspaceEdits(
      "proj_link",
      [{ path: "leak.txt", content: "overwrite" }],
      "should not follow",
      root,
    )).rejects.toThrow(/symlink/i);
    await expect(applyAgentWorkspaceEdits(
      "proj_link",
      [{ path: "outside-dir/evil.txt", content: "overwrite" }],
      "should not follow",
      root,
    )).rejects.toThrow(/symlink/i);
    expect(await readFile(secret, "utf8")).toBe("host-secret");
  });
});
