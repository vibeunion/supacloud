import { afterEach, describe, expect, test } from "bun:test";
import {
  BranchCloneStrategyUnavailableError,
  cleanupCowStorageClone,
  executeCowStorageClone,
  probeBranchCloneCapabilities,
  resolveEffectiveBranchCloneStrategy,
  setBranchCloneExecutorForTests,
} from "../../src/services/branch-clone-backend";

afterEach(() => {
  setBranchCloneExecutorForTests(null);
});

describe("branch CoW clone backend", () => {
  test("probes host CoW capabilities and falls back cleanly when unsupported", async () => {
    setBranchCloneExecutorForTests(async () => ({
      success: true,
      output: JSON.stringify({ zfs_clone_supported: false, juicefs_clone_supported: true }),
    }));
    const caps = await probeBranchCloneCapabilities({ forceRefresh: true });
    expect(caps.pg_dump).toBe(true);
    expect(caps.zfs_clone_supported).toBe(false);
    expect(caps.juicefs_clone_supported).toBe(true);
    expect(caps.active_default_strategy).toBe("juicefs_clone");
  });

  test("resolves strategy automatically and fails closed when forced CoW backend is missing", async () => {
    setBranchCloneExecutorForTests(async () => ({
      success: true,
      output: JSON.stringify({ zfs_clone_supported: false, juicefs_clone_supported: false }),
    }));
    const noneCaps = await probeBranchCloneCapabilities({ forceRefresh: true });
    expect(resolveEffectiveBranchCloneStrategy("auto", "full_clone", noneCaps)).toBe("pg_dump");
    expect(resolveEffectiveBranchCloneStrategy("zfs_clone", "schema_only", noneCaps)).toBe("pg_dump");
    expect(() => resolveEffectiveBranchCloneStrategy("zfs_clone", "full_clone", noneCaps))
      .toThrow(BranchCloneStrategyUnavailableError);

    setBranchCloneExecutorForTests(async () => ({
      success: true,
      output: JSON.stringify({ zfs_clone_supported: true, juicefs_clone_supported: true }),
    }));
    const zfsCaps = await probeBranchCloneCapabilities({ forceRefresh: true });
    expect(resolveEffectiveBranchCloneStrategy("auto", "full_clone", zfsCaps)).toBe("zfs_clone");
    expect(resolveEffectiveBranchCloneStrategy("juicefs_clone", "full_clone", zfsCaps)).toBe("juicefs_clone");
  });

  test("executes zfs/juicefs clone and cleanup with exact expected argv", async () => {
    const calls: string[][] = [];
    setBranchCloneExecutorForTests(async (args) => {
      calls.push(args);
      if (args[0] === "zfs_clone") {
        return {
          success: true,
          output: JSON.stringify({
            backend: "zfs_clone",
            dataset: "tank/supa/branch1",
            snapshot: "tank/supa/parent1@br_branch1",
            mountpoint: "/tank/supa/branch1",
          }),
        };
      }
      if (args[0] === "juicefs_clone") {
        return {
          success: true,
          output: JSON.stringify({
            backend: "juicefs_clone",
            path: "/jfs/supacloud/branch2",
          }),
        };
      }
      return { success: true, output: JSON.stringify({ destroyed: true }) };
    });

    const zfsArtifact = await executeCowStorageClone("zfs_clone", "parent1", "branch1");
    expect(zfsArtifact).toEqual({
      backend: "zfs_clone",
      parent_ref: "parent1",
      dataset: "tank/supa/branch1",
      snapshot: "tank/supa/parent1@br_branch1",
      mountpoint: "/tank/supa/branch1",
    });
    await cleanupCowStorageClone(zfsArtifact, "branch1");

    const jfsArtifact = await executeCowStorageClone("juicefs_clone", "parent1", "branch2");
    expect(jfsArtifact).toEqual({
      backend: "juicefs_clone",
      parent_ref: "parent1",
      path: "/jfs/supacloud/branch2",
    });
    await cleanupCowStorageClone(jfsArtifact, "branch2");

    expect(calls).toEqual([
      ["zfs_clone", "parent1", "branch1"],
      ["zfs_destroy", "branch1", "parent1"],
      ["juicefs_clone", "parent1", "branch2"],
      ["juicefs_destroy", "branch2"],
    ]);
  });
});
