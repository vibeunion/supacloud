import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "../../..", "..");

function readRepoFile(path: string): string {
  return readFileSync(join(repoRoot, path), "utf8");
}

function composeService(source: string, service: string): string {
  const marker = `\n  ${service}:`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Missing Compose service boundary: ${service}`);
  const body = source.slice(start + marker.length);
  const nextBoundary = body.search(/\n(?:  [a-zA-Z0-9_-]+:|volumes:|networks:)\n/);
  return nextBoundary < 0 ? body : body.slice(0, nextBoundary);
}

describe("pgredis-runtime single-track Rust data-gateway boundary", () => {
  test("retires standalone Bun pgredis-runtime and consolidates onto supacloud-data-gateway.service", () => {
    const installer = readRepoFile("install.sh");
    const managementUnit = readRepoFile("infrastructure/systemd/supacloud.service");
    const dataGatewayUnit = readRepoFile("infrastructure/systemd/supacloud-data-gateway.service");
    const edgeUnit = readRepoFile("infrastructure/systemd/supacloud-edge-runtime.service");

    expect(existsSync(join(repoRoot, "packages/pgredis-runtime"))).toBe(false);
    expect(existsSync(join(repoRoot, "infrastructure/systemd/supacloud-pgredis-runtime.service"))).toBe(false);
    expect(installer.indexOf("install_pgredis_runtime\n")).toBeLessThan(installer.indexOf("install_management_api\n"));
    expect(installer).not.toContain("select_pgredis_runtime_binary_source");
    expect(installer).not.toContain("SUPACLOUD_PGREDIS_ENGINE");
    expect(installer).toContain("PGREDIS_RUNTIME_INTERNAL_URL");
    expect(installer).toContain("begin_pgredis_install_transaction");
    expect(installer).toContain("rollback_pgredis_install_transaction");
    expect(installer).toContain('trap \'abort_pgredis_install_transaction "$?"\' ERR EXIT');
    expect(installer).toContain("abort_pgredis_install_transaction 143");
    expect(installer).toContain('supacloud_capture_file_snapshot "$PGREDIS_RUNTIME_BIN_FILE"');
    expect(installer).toContain('supacloud_capture_directory_snapshot "$PGREDIS_RUNTIME_SOURCE_DIR"');
    expect(installer).toContain("SUPACLOUD_PGBACKREST_CONFIG");
    expect(managementUnit).toContain("Wants=patroni.service supacloud-data-gateway.service");
    expect(managementUnit).not.toContain("supacloud-pgredis-runtime.service");
    expect(dataGatewayUnit).toContain("Environment=DATA_GATEWAY_PORT=9112");
    expect(dataGatewayUnit).toContain("Environment=PGREDIS_RUNTIME_TENANTS_DIR=/etc/supabase/pgredis-tenants");
    expect(edgeUnit).toContain("supacloud-data-gateway.service");
    expect(edgeUnit).not.toContain("supacloud-pgredis-runtime.service");
    expect(edgeUnit).toContain("User=supacloud-edge");
    expect(edgeUnit).toContain("Group=supacloud-edge");
    expect(edgeUnit).toContain("EnvironmentFile=-/etc/supabase/edge-runtime.env");
    expect(edgeUnit).toContain("InaccessiblePaths=/etc/supabase/pgredis-tenants");
    expect(edgeUnit).not.toContain("EnvironmentFile=-/etc/supabase/management-api.env");
    expect(installer).toContain("ensure_edge_runtime_user");
    expect(installer).toContain('if ! capture_management_api_install "$management_transaction_dir"');
    expect(installer).toContain('recover_management_api_install "$transaction_dir" "$service_was_active" "$keep_current_env"');
    expect(installer.indexOf("commit_pgredis_install_transaction", installer.indexOf('log_info "SupaCloud Management API is healthy"')))
      .toBeLessThan(installer.indexOf("supacloud_upgrade_gotrue_binary"));
  });

  test("keeps self-host Rust data-gateway private to Edge and PostgreSQL networks", () => {
    const compose = readRepoFile("docker/self-host/docker-compose.yml");
    const dataGateway = composeService(compose, "data-gateway");
    const edgeGateway = composeService(compose, "edge-gateway");

    expect(compose).not.toContain("\n  pgredis-runtime:\n");
    expect(compose).not.toContain("\n  caddy:\n");
    expect(dataGateway).not.toContain("ports:");
    expect(dataGateway).toContain("pgredis-database");
    expect(dataGateway).toContain("edge-pgredis");
    expect(dataGateway).toContain("pgredis-tenant-config");
    expect(dataGateway).not.toContain("tenant-config:/etc/supabase/tenants");
    expect(edgeGateway).not.toContain("pgredis-runtime");
    expect(edgeGateway).not.toContain("edge-pgredis");
  });

  test("keeps the single development container from publishing data-gateway PgRedis port", () => {
    const compose = readRepoFile("docker/dev/docker-compose.yml");
    const parsed = Bun.YAML.parse(compose) as {
      services: Record<string, { ports?: string[] }>;
    };

    expect(Object.keys(parsed.services)).toEqual(["dev"]);
    expect(parsed.services.dev?.ports?.join("\n") ?? "").not.toContain("9010");
    expect(parsed.services.dev?.ports?.join("\n") ?? "").not.toContain("9112");
    expect(compose).toContain("DATA_GATEWAY_BIND_HOST: 127.0.0.1");
    expect(compose).toContain("pgredis-tenant-config:/etc/supabase/pgredis-tenants");
    expect(compose).not.toContain("pgredis-database");
  });

  test("does not add a second queue or gateway rate limiter", () => {
    const rustDataGatewayCargo = readRepoFile("crates/data-gateway/Cargo.toml");
    const sdk = readRepoFile("packages/supacloud-js/src/index.ts");

    expect(rustDataGatewayCargo).not.toContain("pg-boss");
    expect(sdk).toContain("pgmq_public");
  });

  test("keeps PostgreSQL credentials and cache state out of the Worker singleton", () => {
    const tenantRuntime = readRepoFile("packages/management-api/src/services/tenant-runtime.service.ts");
    const edgeManager = readRepoFile("packages/management-api/src/plugins/edge-runtime-manager.ts");
    const managementConfig = readRepoFile("packages/management-api/src/config.ts");
    const sandbox = readRepoFile("packages/edge-runtime/runtime-sandbox.ts");

    expect(tenantRuntime).not.toContain('renderSystemdEnvLine("SUPABASE_DB_URL"');
    expect(edgeManager).not.toContain("...process.env");
    expect(edgeManager).toContain("EDGE_RUNTIME_USER requires setpriv");
    expect(managementConfig).toContain('process.platform === "linux" ? "supacloud-edge" : ""');
    expect(managementConfig).toContain('const pgredisEngine = "rust" as const;');
    expect(sandbox).not.toContain("kvStores");
    expect(sandbox).toContain("Subprocess execution is disabled");
  });
});
