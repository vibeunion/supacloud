import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  executePitrBranchPlan,
  PitrBranchUnavailableError,
  PitrBranchValidationError,
  planPitrBranchRecovery,
} from "../../src/services/pitr-branch.service";

describe("PITR point-in-time branch planning", () => {
  test("builds isolated pgbackrest restore preview for valid ISO timestamp or LSN targets", () => {
    const plan = planPitrBranchRecovery({
      parentRef: "proj_alpha",
      parentDb: "supa_proj_alpha",
      branchName: "pitr-forensics",
      target: { target_time: "2026-12-06T02:15:00.000Z" },
      dryRun: true,
      env: { SUPACLOUD_PITR_ENABLED: "false", SUPACLOUD_PGBACKREST_STANZA: "db-main" },
    });

    expect(plan.target_type).toBe("time");
    expect(plan.target_value).toBe("2026-12-06T02:15:00.000Z");
    expect(plan.pitr_enabled_on_host).toBe(false);
    expect(plan.restore_command).toContain("--type=time");
    expect(plan.restore_command).toContain("--db-include=supa_proj_alpha");
    expect(plan.staging_pgdata_dir).toContain("proj_alpha-pitr-forensics");

    const lsnPlan = planPitrBranchRecovery({
      parentRef: "proj_alpha",
      parentDb: "supa_proj_alpha",
      branchName: "lsn-check",
      target: { target_lsn: "0/16b4a80" },
      env: { SUPACLOUD_PITR_ENABLED: "true" },
    });
    expect(lsnPlan.target_type).toBe("lsn");
    expect(lsnPlan.target_value).toBe("0/16B4A80");
    expect(lsnPlan.pitr_enabled_on_host).toBe(true);
  });

  test("rejects ambiguous/invalid targets and blocks execution when PITR is disabled on host", async () => {
    expect(() =>
      planPitrBranchRecovery({
        parentRef: "p1",
        parentDb: "supa_p1",
        branchName: "bad",
        target: {},
      }),
    ).toThrow(PitrBranchValidationError);

    expect(() =>
      planPitrBranchRecovery({
        parentRef: "p1",
        parentDb: "supa_p1",
        branchName: "bad-lsn",
        target: { target_lsn: "not-an-lsn" },
      }),
    ).toThrow(PitrBranchValidationError);

    const disabledPlan = planPitrBranchRecovery({
      parentRef: "p1",
      parentDb: "supa_p1",
      branchName: "dry",
      target: { target_name: "before_deploy" },
      dryRun: false,
      env: { SUPACLOUD_PITR_ENABLED: "false" },
    });
    await expect(executePitrBranchPlan(disabledPlan)).rejects.toThrow(PitrBranchUnavailableError);

    expect(() =>
      planPitrBranchRecovery({
        parentRef: "p1",
        parentDb: "supa_p1",
        branchName: "..escape",
        target: { target_name: "before_deploy" },
      }),
    ).toThrow(PitrBranchValidationError);
  });

  test("executes pgbackrest runner when enabled and surfaces non-zero exit failures", async () => {
    const tempBase = mkdtempSync(join(tmpdir(), "supacloud-pitr-test-"));
    try {
      const enabledPlan = planPitrBranchRecovery({
        parentRef: "proj_beta",
        parentDb: "supa_proj_beta",
        branchName: "restore-check",
        target: { target_name: "pre_migration" },
        stagingBaseDir: tempBase,
        dryRun: false,
        env: { SUPACLOUD_PITR_ENABLED: "true", SUPACLOUD_PGBACKREST_STANZA: "db-main" },
      });

      const okRes = await executePitrBranchPlan(enabledPlan, {
        runner: async () => ({ exitCode: 0, stdout: "restore complete", stderr: "" }),
      });
      expect(okRes.executed).toBe(true);
      expect(okRes.stdout).toBe("restore complete");

      await expect(
        executePitrBranchPlan(enabledPlan, {
          runner: async () => ({ exitCode: 42, stdout: "", stderr: "wal segment missing" }),
        }),
      ).rejects.toThrow("wal segment missing");
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
  });
});
