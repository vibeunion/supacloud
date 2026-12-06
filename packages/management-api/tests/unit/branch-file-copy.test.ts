import { afterEach, describe, expect, test } from "bun:test";
import {
  attemptPg18FileCopyClone,
  BranchCloneStrategyUnavailableError,
  probeBranchCloneCapabilities,
  resolveEffectiveBranchCloneStrategy,
  setBranchCloneExecutorForTests,
  setPgVersionProbeForTests,
} from "../../src/services/branch-clone-backend";

afterEach(() => {
  setBranchCloneExecutorForTests(null);
  setPgVersionProbeForTests(null);
});

describe("PG18 FILE_COPY branch cloning acceleration", () => {
  test("probeBranchCloneCapabilities promotes pg18_file_copy when PG >= 15 and host CoW is absent", async () => {
    setBranchCloneExecutorForTests(async () => ({
      success: true,
      output: JSON.stringify({ zfs_clone_supported: false, juicefs_clone_supported: false }),
    }));
    setPgVersionProbeForTests(async () => 180_001);

    const caps = await probeBranchCloneCapabilities({ forceRefresh: true });
    expect(caps.pg18_file_copy_supported).toBe(true);
    expect(caps.active_default_strategy).toBe("pg18_file_copy");
    expect(resolveEffectiveBranchCloneStrategy("auto", "full_clone", caps)).toBe("pg18_file_copy");
    expect(resolveEffectiveBranchCloneStrategy("pg18_file_copy", "full_clone", caps)).toBe("pg18_file_copy");
    expect(resolveEffectiveBranchCloneStrategy("pg18_file_copy", "schema_only", caps)).toBe("pg_dump");

    setPgVersionProbeForTests(async () => 140_012);
    const legacyCaps = await probeBranchCloneCapabilities({ forceRefresh: true });
    expect(legacyCaps.pg18_file_copy_supported).toBe(false);
    expect(() => resolveEffectiveBranchCloneStrategy("pg18_file_copy", "full_clone", legacyCaps))
      .toThrow(BranchCloneStrategyUnavailableError);
  });

  test("attemptPg18FileCopyClone executes CREATE DATABASE ... STRATEGY = FILE_COPY when source DB is idle", async () => {
    const statements: string[] = [];
    let fallbackCalled = false;

    const outcome = await attemptPg18FileCopyClone({
      sourceDb: "supa_parent",
      targetDb: "supa_branch",
      ownerRole: "supa_branch_owner",
      countActiveSessions: async () => 0,
      executeCreateFromTemplate: async (sql) => {
        statements.push(sql);
      },
      fallbackClone: async () => {
        fallbackCalled = true;
      },
    });

    expect(outcome).toEqual({ usedFileCopy: true });
    expect(fallbackCalled).toBe(false);
    expect(statements[0]).toBe(
      'CREATE DATABASE "supa_branch" TEMPLATE "supa_parent" OWNER "supa_branch_owner" STRATEGY = FILE_COPY',
    );
  });

  test("attemptPg18FileCopyClone safely falls back to pg_dump when active sessions exist or PG raises 55006", async () => {
    let fallbackCount = 0;

    const busySessions = await attemptPg18FileCopyClone({
      sourceDb: "supa_parent",
      targetDb: "supa_branch_1",
      ownerRole: "role_1",
      countActiveSessions: async () => 3,
      executeCreateFromTemplate: async () => {
        throw new Error("should not attempt CREATE DATABASE when active sessions exist");
      },
      fallbackClone: async () => {
        fallbackCount += 1;
      },
    });
    expect(busySessions).toEqual({
      usedFileCopy: false,
      fallbackReason: "source_db_has_active_sessions:3",
    });

    const raceErrorOutcome = await attemptPg18FileCopyClone({
      sourceDb: "supa_parent",
      targetDb: "supa_branch_2",
      ownerRole: "role_2",
      countActiveSessions: async () => 0,
      executeCreateFromTemplate: async () => {
        throw Object.assign(new Error("source database \"supa_parent\" is being accessed by other users"), {
          code: "55006",
        });
      },
      fallbackClone: async () => {
        fallbackCount += 1;
      },
    });
    expect(raceErrorOutcome).toEqual({
      usedFileCopy: false,
      fallbackReason: "pg_55006_source_in_use",
    });
    expect(fallbackCount).toBe(2);
  });
});
