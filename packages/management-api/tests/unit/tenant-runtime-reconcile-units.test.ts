// @supacloud-test-isolate
import { describe, expect, test } from "bun:test";
import { PostrustPoolMigrationGate } from "../../src/services/postrust-pool-reconcile";
import {
  MANAGED_TENANT_RUNTIME_UNIT_LIST_PATTERNS,
  parseManagedTenantRuntimeUnitRefs,
  tenantRuntimeService,
} from "../../src/services/tenant-runtime.service";

describe("TenantRuntimeService reconcile unit discovery", () => {
  test("queries postrust, legacy pgrst, and gotrue unit globs", () => {
    expect(MANAGED_TENANT_RUNTIME_UNIT_LIST_PATTERNS).toEqual([
      "supacloud-postrust@*",
      "supacloud-pgrst@*",
      "supacloud-gotrue@*",
    ]);
  });

  test("extracts and deduplicates canonical postrust, gotrue, and legacy pgrst refs from systemctl output", () => {
    const systemctlOutput = [
      "UNIT                                        LOAD   ACTIVE SUB     DESCRIPTION",
      "supacloud-postrust@tenant-shared-a.service  loaded active running SupaCloud Postrust REST for tenant tenant-shared-a",
      "supacloud-gotrue@tenant-owner.service       loaded active running SupaCloud GoTrue for tenant tenant-owner",
      "supacloud-postrust@tenant-owner.service     loaded active running SupaCloud Postrust REST for tenant tenant-owner",
      "supacloud-pgrst@tenant-legacy-b.service     loaded failed failed  Legacy PostgREST unit",
      "",
      "4 loaded units listed.",
    ].join("\n");

    expect(parseManagedTenantRuntimeUnitRefs(systemctlOutput)).toEqual([
      "tenant-shared-a",
      "tenant-owner",
      "tenant-legacy-b",
    ]);
  });

  test("ignores bare templates, non-runtime helper units, malformed refs, and description column tokens", () => {
    const systemctlOutput = [
      "supacloud-postrust@.service loaded inactive dead Bare template",
      "supacloud-systemd-unit@550e8400-e29b-41d4-a716-446655440000.service loaded failed failed Broker job",
      "supacloud-tenant-user@tenant-a.service loaded inactive dead Tenant user helper",
      "supacloud-postrust@../escape.service loaded active running Invalid traversal ref",
      "supacloud-postrust@UPPERCASE.service loaded active running Invalid uppercase ref",
      "other.service loaded active running Description mentions supacloud-postrust@spoofed-ref.service inline",
    ].join("\n");

    expect(parseManagedTenantRuntimeUnitRefs(systemctlOutput)).toEqual([]);
  });

  test("reconcileInactiveRuntimes stops orphan supacloud-postrust@ units that have no gotrue unit", async () => {
    const stoppedRefs: string[] = [];
    const pausedRefs: string[] = [];

    const runtime = Object.create(tenantRuntimeService) as typeof tenantRuntimeService;
    Object.assign(runtime, {
      POSTRUST_DB_POOL: 10,
      postrustPoolMigrationGate: new PostrustPoolMigrationGate(),
      listReconcileProjects: async () => [
        { ref: "paused-project", status: "paused", postrust_desired: "stopped", config: {} },
      ],
      listManagedTenantRuntimeUnitOutput: async () => [
        "supacloud-postrust@orphan-shared-project.service loaded active running SupaCloud Postrust REST for tenant orphan-shared-project",
      ].join("\n"),
      stopRuntime: async (ref: string) => {
        stoppedRefs.push(ref);
      },
      pauseProjectRuntime: async (ref: string) => {
        pausedRefs.push(ref);
      },
      pauseGoTrueRuntime: async () => {},
    });

    const stats = await runtime.reconcileInactiveRuntimes();

    expect(stoppedRefs).toEqual(["orphan-shared-project"]);
    expect(pausedRefs).toEqual(["paused-project"]);
    expect(stats).toEqual({
      checked: 2,
      stopped: 2,
      started: 0,
      updated: 0,
      errors: 0,
    });
  });
});
