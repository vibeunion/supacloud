import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  computeBootstrapSizingPresets,
  createBootstrapSetupUiHandler,
} from "../../src/bootstrap-ui";
import type { InstallInputValues } from "../../src/services/rust-platformd";

describe("Stage-1 ephemeral bootstrap web setup wizard", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "supacloud-bootstrap-ui-"));
    await mkdir(path.join(tmpDir, "addons"), { recursive: true });
    await writeFile(
      path.join(tmpDir, "addons", "addon-doc-media-v0.159.0-linux-amd64.tar.xz"),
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

  test("defaults to bundled PostgreSQL installation, enforces one-time token, discovers addons, exports atomic install.env + install.yaml, and executes install callback", async () => {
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
    const htmlText = await htmlRes.text();
    expect(htmlText).toContain("SupaCloud 内网离线安装向导");
    expect(htmlText).toContain("默认内置安装 PostgreSQL");
    expect(htmlText).toContain("对接已有 PostgreSQL 数据库");

    const preflightRes = await handler.fetch(new Request(`${baseUrl}/api/preflight`, { headers: authHeaders }));
    expect(preflightRes.status).toBe(200);
    const preflightJson = (await preflightRes.json()) as {
      state: { detectedAddons: string[]; defaultDatabaseMode: string };
    };
    expect(preflightJson.state.defaultDatabaseMode).toBe("bundled");
    expect(preflightJson.state.detectedAddons).toEqual([
      "addon-doc-media-v0.159.0-linux-amd64.tar.xz",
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
          selectedAddons: ["addon-doc-media-v0.159.0-linux-amd64.tar.xz"],
        }),
      }),
    );
    expect(exportRes.status).toBe(200);
    const exportPayload = (await exportRes.json()) as {
      databaseMode: string;
      persistedConfigPath: string;
      installYaml: string;
      credentialsSummary: string;
    };
    expect(exportPayload.databaseMode).toBe("bundled");
    expect(exportPayload.persistedConfigPath).toBe(configOut);
    expect(exportPayload.installYaml).toContain("schema: supacloud.offline-install-plan.v1");
    expect(exportPayload.installYaml).toContain('mode: "bundled"');
    expect(exportPayload.installYaml).toContain('local_service: "supacloud-postgres.service"');
    expect(exportPayload.installYaml).toContain('"addon-doc-media-v0.159.0-linux-amd64.tar.xz"');
    expect(exportPayload.credentialsSummary).toContain("studio.localhost");

    const envFileText = await readFile(configOut, "utf8");
    expect(envFileText).toContain('SUPACLOUD_DEPLOYMENT_PROFILE="podman"');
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
    expect(executedAddons).toEqual(["addon-doc-media-v0.159.0-linux-amd64.tar.xz"]);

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

  test("supports connecting an existing external PostgreSQL database with live /api/test-db preflight and password-redacted YAML export", async () => {
    const configOut = path.join(tmpDir, "etc", "external-install.env");
    let probedUrl = "";
    let executedPlan: InstallInputValues | null = null;

    const handler = createBootstrapSetupUiHandler({
      bundleRoot: tmpDir,
      configOutputPath: configOut,
      probeExternalDatabase: async (databaseUrl) => {
        probedUrl = databaseUrl;
        return {
          reachable: true,
          serverVersionNum: 180007,
          serverVersionText: "18.7",
          isSuperuser: false,
          canCreateDb: true,
          canCreateRole: true,
          availableExtensions: ["pgcrypto", "uuid-ossp", "vector"],
        };
      },
      onExecuteInstall: async (plan) => {
        executedPlan = plan;
      },
    });

    const baseUrl = "http://localhost:9443";
    const authHeaders = {
      Authorization: `Bearer ${handler.token}`,
      "Content-Type": "application/json",
    };

    const invalidTestRes = await handler.fetch(
      new Request(`${baseUrl}/api/test-db`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ databaseUrl: "not-a-valid-postgres-uri" }),
      }),
    );
    expect(invalidTestRes.status).toBe(400);

    const testDbRes = await handler.fetch(
      new Request(`${baseUrl}/api/test-db`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          host: "127.0.0.1",
          port: 5432,
          database: "supacloud_meta",
          username: "supa_rds_admin",
          password: "UltraSecretDbPass#2026",
          sslMode: "require",
        }),
      }),
    );
    expect(testDbRes.status).toBe(200);
    const testDbPayload = (await testDbRes.json()) as {
      normalized: { redactedDatabaseUrl: string };
      report: { ready: boolean; multiTenantProvisioningReady: boolean; majorVersion: number };
    };
    expect(probedUrl).toContain("UltraSecretDbPass%232026");
    expect(testDbPayload.normalized.redactedDatabaseUrl).toBe(
      "postgresql://supa_rds_admin:***@127.0.0.1:5432/supacloud_meta?sslmode=require",
    );
    expect(testDbPayload.normalized.redactedDatabaseUrl).not.toContain("UltraSecretDbPass");
    expect(testDbPayload.report.ready).toBe(true);
    expect(testDbPayload.report.majorVersion).toBe(18);
    expect(testDbPayload.report.multiTenantProvisioningReady).toBe(true);

    const exportRes = await handler.fetch(
      new Request(`${baseUrl}/api/export-plan`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          tier: "enterprise",
          internalIp: "127.0.0.1",
          apiDomain: "api.localhost",
          studioDomain: "studio.localhost",
          databaseMode: "external",
          externalDatabase: {
            host: "127.0.0.1",
            port: 5432,
            database: "supacloud_meta",
            username: "supa_rds_admin",
            password: "UltraSecretDbPass#2026",
            sslMode: "require",
          },
          selectedAddons: [],
        }),
      }),
    );
    expect(exportRes.status).toBe(200);
    const exportPayload = (await exportRes.json()) as {
      databaseMode: string;
      installYaml: string;
      credentialsSummary: string;
    };
    expect(exportPayload.databaseMode).toBe("external");
    expect(exportPayload.installYaml).toContain('profile: "external"');
    expect(exportPayload.installYaml).toContain('mode: "external"');
    expect(exportPayload.installYaml).toContain('local_service: "disabled"');
    expect(exportPayload.installYaml).toContain(
      'database_url_redacted: "postgresql://supa_rds_admin:***@127.0.0.1:5432/supacloud_meta?sslmode=require"',
    );
    expect(exportPayload.installYaml).not.toContain("UltraSecretDbPass");
    expect(exportPayload.credentialsSummary).toContain("local supacloud-postgres.service disabled");
    expect(exportPayload.credentialsSummary).not.toContain("UltraSecretDbPass");

    const persistedEnv = await readFile(configOut, "utf8");
    expect(persistedEnv).toContain('SUPACLOUD_DEPLOYMENT_PROFILE="external"');
    expect(persistedEnv).toContain(
      'SUPACLOUD_DATABASE_URL="postgresql://supa_rds_admin:UltraSecretDbPass%232026@127.0.0.1:5432/supacloud_meta?sslmode=require"',
    );

    const execRes = await handler.fetch(
      new Request(`${baseUrl}/api/execute`, {
        method: "POST",
        headers: authHeaders,
      }),
    );
    expect(execRes.status).toBe(200);
    const execJson = (await execRes.json()) as { databaseMode: string };
    expect(execJson.databaseMode).toBe("external");
    expect(executedPlan?.SUPACLOUD_DEPLOYMENT_PROFILE).toBe("external");
  });

  test("escapes dynamic HTML fields and refuses to report execute completed without a callback", async () => {
    const configOut = path.join(tmpDir, "etc", "install.env");
    const handler = createBootstrapSetupUiHandler({
      bundleRoot: tmpDir,
      configOutputPath: configOut,
    });
    const baseUrl = "http://localhost:9443";
    const authHeaders = {
      Authorization: `Bearer ${handler.token}`,
      "Content-Type": "application/json",
    };

    const html = await (await handler.fetch(new Request(`${baseUrl}/?token=${handler.token}`))).text();
    expect(html).toContain("function esc");
    expect(html).toContain("esc(a)");
    expect(html).toContain("esc(data.normalized.redactedDatabaseUrl)");

    const exportRes = await handler.fetch(
      new Request(`${baseUrl}/api/export-plan`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          tier: "starter",
          internalIp: "127.0.0.1",
          apiDomain: "api.localhost",
          studioDomain: "studio.localhost",
        }),
      }),
    );
    expect(exportRes.status).toBe(200);
    const execRes = await handler.fetch(
      new Request(`${baseUrl}/api/execute`, { method: "POST", headers: authHeaders }),
    );
    expect(execRes.status).toBe(501);
  });
});
