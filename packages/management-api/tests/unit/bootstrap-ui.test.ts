import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  computeBootstrapSizingPresets,
  createBootstrapSetupUiHandler,
} from "../../src/bootstrap-ui";
import type { InstallInputValues } from "../../src/install";

describe("Stage-1 ephemeral bootstrap web setup wizard", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "supacloud-bootstrap-ui-"));
    await mkdir(path.join(tmpDir, "addons"), { recursive: true });
    await writeFile(
      path.join(tmpDir, "addons", "addon-doc-media-v0.159.0-linux-amd64.tar.zst"),
      "stub-addon",
      "utf8",
    );
  });

  afterEach(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("computes memory-aware sizing tiers accurately", () => {
    expect(computeBootstrapSizingPresets(8 * 1024 * 1024 * 1024).recommendedTier).toBe("starter");
    expect(computeBootstrapSizingPresets(16 * 1024 * 1024 * 1024).recommendedTier).toBe("department");
    expect(computeBootstrapSizingPresets(64 * 1024 * 1024 * 1024).recommendedTier).toBe("enterprise");
  });

  test("enforces one-time token, discovers addons, exports atomic install.env + install.yaml, and executes install callback", async () => {
    const configOut = path.join(tmpDir, "etc", "install.env");
    let executedPlan: InstallInputValues | null = null;
    let executedAddons: string[] = [];
    let toreDown = false;

    const handler = createBootstrapSetupUiHandler({
      bundleRoot: tmpDir,
      configOutputPath: configOut,
      onExecuteInstall: async (plan, addons) => {
        executedPlan = plan;
        executedAddons = addons;
      },
      onTeardown: () => {
        toreDown = true;
      },
    });

    const baseUrl = "http://localhost:9443";

    const healthRes = await handler.fetch(new Request(`${baseUrl}/healthz`));
    expect(healthRes.status).toBe(200);

    const unauthorizedRes = await handler.fetch(new Request(`${baseUrl}/api/preflight`));
    expect(unauthorizedRes.status).toBe(401);

    const authHeaders = {
      Authorization: `Bearer ${handler.token}`,
      "Content-Type": "application/json",
    };

    const htmlRes = await handler.fetch(new Request(`${baseUrl}/?token=${handler.token}`));
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain("SupaCloud 内网离线安装向导");

    const preflightRes = await handler.fetch(new Request(`${baseUrl}/api/preflight`, { headers: authHeaders }));
    expect(preflightRes.status).toBe(200);
    const preflightJson = (await preflightRes.json()) as {
      state: { detectedAddons: string[] };
    };
    expect(preflightJson.state.detectedAddons).toEqual([
      "addon-doc-media-v0.159.0-linux-amd64.tar.zst",
    ]);

    const prematureExecRes = await handler.fetch(
      new Request(`${baseUrl}/api/execute`, {
        method: "POST",
        headers: authHeaders,
      }),
    );
    expect(prematureExecRes.status).toBe(409);

    const exportRes = await handler.fetch(
      new Request(`${baseUrl}/api/export-plan`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          tier: "department",
          internalIp: "127.0.0.1",
          apiDomain: "api.localhost",
          studioDomain: "studio.localhost",
          selectedAddons: ["addon-doc-media-v0.159.0-linux-amd64.tar.zst"],
        }),
      }),
    );
    expect(exportRes.status).toBe(200);
    const exportPayload = (await exportRes.json()) as {
      persistedConfigPath: string;
      installYaml: string;
      credentialsSummary: string;
    };
    expect(exportPayload.persistedConfigPath).toBe(configOut);
    expect(exportPayload.installYaml).toContain("schema: supacloud.offline-install-plan.v1");
    expect(exportPayload.installYaml).toContain('"addon-doc-media-v0.159.0-linux-amd64.tar.zst"');
    expect(exportPayload.credentialsSummary).toContain("studio.localhost");

    const envFileText = await readFile(configOut, "utf8");
    expect(envFileText).toContain('INTERNAL_IP="127.0.0.1"');
    expect(envFileText).toContain('SUPABASE_STUDIO_DOMAIN="studio.localhost"');

    const execRes = await handler.fetch(
      new Request(`${baseUrl}/api/execute`, {
        method: "POST",
        headers: authHeaders,
      }),
    );
    expect(execRes.status).toBe(200);
    expect(executedPlan).not.toBeNull();
    expect(executedAddons).toEqual(["addon-doc-media-v0.159.0-linux-amd64.tar.zst"]);

    const teardownRes = await handler.fetch(
      new Request(`${baseUrl}/api/teardown`, {
        method: "POST",
        headers: authHeaders,
      }),
    );
    expect(teardownRes.status).toBe(200);
    await Bun.sleep(40);
    expect(toreDown).toBe(true);
  });
});
