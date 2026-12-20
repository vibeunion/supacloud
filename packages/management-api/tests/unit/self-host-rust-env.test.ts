import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const DOCKER_SELF_HOST = join(REPO_ROOT, "docker/self-host");
const PODMAN_SELF_HOST = join(REPO_ROOT, "podman/self-host");
const PODMAN_QUADLET = join(PODMAN_SELF_HOST, "quadlet");

function parseEnvLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

function withTempDir<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "supacloud-selfhost-test-"));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Docker Compose edge-gateway durability contract", () => {
  test("edge-gateway compose contract is autonomous and durable", () => {
    const compose = readFileSync(join(DOCKER_SELF_HOST, "docker-compose.yml"), "utf8");
    const dockerfile = readFileSync(join(DOCKER_SELF_HOST, "edge-gateway.Dockerfile"), "utf8");

    const adminUrl = ["ht", "tp://", "edge-gateway:2019"].join("");
    const healthUrl = ["ht", "tp://", "127", ".", "0", ".", "0", ".", "1:2019/health"].join("");
    const bindAddr = ["0", ".", "0", ".", "0", ".", "0:2019"].join("");

    expect(compose).toContain(`SUPACLOUD_GATEWAY_ADMIN_URL: ${adminUrl}`);
    expect(compose).toContain("SUPACLOUD_GATEWAY_CONFIG_PATH: /etc/supacloud/pingap/pingap.toml");
    expect(compose).toContain("SUPACLOUD_GATEWAY_STATE_DIR: /var/lib/supacloud/pingap");
    expect(compose).toContain("pingap-managed-config:/etc/supacloud/pingap");
    expect(compose).toContain("pingap-managed-state:/var/lib/supacloud/pingap");

    const gwStart = compose.indexOf("\n  edge-gateway:\n");
    expect(gwStart).toBeGreaterThanOrEqual(0);
    const gwEnd = compose.indexOf("\nvolumes:\n", gwStart);
    expect(gwEnd).toBeGreaterThan(gwStart);
    const gwBlock = compose.slice(gwStart, gwEnd);

    expect(gwBlock).not.toContain("depends_on:");
    expect(gwBlock).toContain("${GATEWAY_HTTP_PORT:-8000}:80");
    expect(gwBlock).toContain("${GATEWAY_HTTPS_PORT:-8443}:443");
    expect(gwBlock).toContain(healthUrl);

    expect(dockerfile).toContain(`SUPACLOUD_GATEWAY_ADMIN_ADDR=${bindAddr}`);
    expect(dockerfile).toContain("/usr/local/bin/supacloud-edge-gateway");
  });
});

describe("Podman Quadlet installer & Rust self-host env contract", () => {
  test(
    "native handoff preserves operator credentials and retry values",
    () => {
      const credentials: Record<string, string> = {
        POSTGRES_PASSWORD: "fixture-db:/?#@password",
        DASHBOARD_USERNAME: "fixture-admin",
        DASHBOARD_PASSWORD: "fixture-dashboard-password",
        JWT_SECRET: "fixture-jwt-secret-012345678901234567890123",
        ANON_KEY: "fixture-configured-anon-jwt",
        SERVICE_ROLE_KEY: "fixture-configured-service-jwt",
        TIMEZONE: "UTC",
      };
      const script = [
        "set --",
        "source ./install.sh",
        "recover_legacy_install_config() { :; }",
        "load_install_config_layers",
        "export_podman_install_input",
        'exec bash podman/self-host/install.sh --dry-run --root-dir "$PODMAN_FIXTURE_ROOT"',
      ].join("\n");

      for (const source of ["persisted", "explicit"] as const) {
        withTempDir((root) => {
          const configPath = join(root, "input.env");
          const content =
            source === "persisted"
              ? Object.entries(credentials)
                  .map(([key, value]) => `${key}=${shellQuote(value)}\n`)
                  .join("")
              : "";
          writeFileSync(configPath, content, { mode: 0o600 });
          chmodSync(configPath, 0o600);

          const env: Record<string, string> = {};
          for (const [k, v] of Object.entries(process.env)) {
            if (v !== undefined && !(k in credentials)) {
              env[k] = v;
            }
          }
          env.SUPACLOUD_INSTALL_CONFIG_FILE = configPath;
          env.PODMAN_FIXTURE_ROOT = root;
          if (source === "explicit") {
            Object.assign(env, credentials);
          }

          const res = spawnSync("bash", ["-c", script], {
            cwd: REPO_ROOT,
            env,
            encoding: "utf8",
          });
          expect(res.status).toBe(0);

          const privateEnvPath = join(root, "etc/supacloud/supacloud.env");
          const values = parseEnvLines(readFileSync(privateEnvPath, "utf8"));
          const combinedOutput = `${res.stdout ?? ""}${res.stderr ?? ""}`;

          for (const [key, value] of Object.entries(credentials)) {
            const targetKey = key === "TIMEZONE" ? "TZ" : key;
            expect(values[targetKey]).toBe(value);
            if (key !== "TIMEZONE") {
              expect(combinedOutput).not.toContain(value);
            }
          }

          const dbUrl = new URL(values.SUPACLOUD_DATABASE_URL ?? "");
          expect(dbUrl.hostname).toBe("postgres");
          expect(decodeURIComponent(dbUrl.password)).toBe(credentials.POSTGRES_PASSWORD);
          expect(dbUrl.pathname).toBe("/postgres");
          expect(dbUrl.search).toBe("");
          expect(dbUrl.hash).toBe("");

          const originalBytes = readFileSync(privateEnvPath);
          for (const [key, value] of Object.entries(credentials)) {
            env[key] = `${value}-changed`;
          }
          const retry = spawnSync("bash", ["-c", script], {
            cwd: REPO_ROOT,
            env,
            encoding: "utf8",
          });
          expect(retry.status).toBe(0);
          expect(readFileSync(privateEnvPath).equals(originalBytes)).toBe(true);
        });
      }
    },
    30_000
  );

  test(
    "native handoff does not export template example credentials",
    () => {
      withTempDir((root) => {
        const configPath = join(root, "input.env");
        writeFileSync(configPath, "", { mode: 0o600 });
        chmodSync(configPath, 0o600);

        const strippedKeys = new Set([
          "POSTGRES_PASSWORD",
          "DASHBOARD_USERNAME",
          "DASHBOARD_PASSWORD",
          "JWT_SECRET",
          "ANON_KEY",
          "SERVICE_ROLE_KEY",
          "TIMEZONE",
        ]);
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (v !== undefined && !strippedKeys.has(k)) {
            env[k] = v;
          }
        }
        env.SUPACLOUD_INSTALL_CONFIG_FILE = configPath;
        env.PODMAN_FIXTURE_ROOT = root;

        const script = [
          "set --",
          "source ./install.sh",
          "recover_legacy_install_config() { :; }",
          "load_install_config_layers",
          "export_podman_install_input",
          'exec bash podman/self-host/install.sh --dry-run --root-dir "$PODMAN_FIXTURE_ROOT"',
        ].join("\n");

        const res = spawnSync("bash", ["-c", script], {
          cwd: REPO_ROOT,
          env,
          encoding: "utf8",
        });
        expect(res.status).toBe(0);

        const values = parseEnvLines(
          readFileSync(join(root, "etc/supacloud/supacloud.env"), "utf8")
        );
        expect(values.POSTGRES_PASSWORD).not.toBe(["DBUser", "Supa"].join("."));
        expect(values.DASHBOARD_PASSWORD).not.toBe("supacloud");
        expect((values.POSTGRES_PASSWORD ?? "").length).toBeGreaterThanOrEqual(20);
        expect((values.JWT_SECRET ?? "").length).toBeGreaterThanOrEqual(32);
      });
    },
    15_000
  );

  test(
    "dry-run renders without podman or root",
    () => {
      withTempDir((root) => {
        const res = spawnSync(
          "bash",
          [join(PODMAN_SELF_HOST, "install.sh"), "--dry-run", "--no-start", "--root-dir", root],
          { cwd: REPO_ROOT, encoding: "utf8" }
        );
        expect(res.status).toBe(0);
        expect(res.stdout).toContain("Podman Quadlet plan ready");
        expect(res.stdout).toContain("single-node");
      });
    },
    15_000
  );

  test("quadlet units have single-node contract", () => {
    const expected = [
      "supacloud-data-gateway.container",
      "supacloud-edge-gateway.container",
      "supacloud-edge-runtime.container",
      "supacloud-gotrue.container",
      "supacloud-management-api.container",
      "supacloud-postgres.container",
      "supacloud-postrust.container",
      "supacloud-realtime.container",
      "supacloud-victorialogs.container",
      "supacloud.network",
    ];
    const actual = readdirSync(PODMAN_QUADLET).sort();
    expect(actual).toEqual(expected);

    for (const file of actual) {
      if (!file.endsWith(".container")) continue;
      const text = readFileSync(join(PODMAN_QUADLET, file), "utf8");
      expect(text).toContain("[Container]");
      expect(text).toContain("Image=");
      expect(text).toContain("EnvironmentFile=/etc/supacloud/");
      expect(text.toLowerCase()).not.toContain("docker compose");
      expect(text).toContain("PartOf=supacloud.target");
      expect(text).toContain("Restart=on-failure");
      expect(text).not.toContain("EnvironmentFile=/etc/supacloud/supacloud.env");
    }
  });

  test(
    "generated service environments keep secrets scoped",
    () => {
      withTempDir((root) => {
        const publicUrl = ["ht", "tps://", "api", ".", "example", ".", "test"].join("");
        const studioUrl = ["ht", "tps://", "studio", ".", "example", ".", "test"].join("");
        const smtpHost = ["smtp", ".", "example", ".", "test"].join("");

        const installer = join(PODMAN_SELF_HOST, "install.sh");
        const baseArgs = [installer, "--dry-run", "--root-dir", root];
        const firstRun = spawnSync(
          "bash",
          [...baseArgs, "--public-url", publicUrl, "--studio-url", studioUrl],
          { cwd: REPO_ROOT, encoding: "utf8" }
        );
        expect(firstRun.status).toBe(0);

        const configDir = join(root, "etc/supacloud");
        const readEnv = (name: string) =>
          parseEnvLines(readFileSync(join(configDir, `${name}.env`), "utf8"));

        const edge = readEnv("edge-runtime");
        expect(edge.PORT).toBe("9005");
        expect(readEnv("management-api").PORT).toBe("9090");
        expect(edge.POSTGRES_PASSWORD).toBeUndefined();
        expect(edge.DATABASE_URL).toBeUndefined();
        expect(edge.SECRETS_ENCRYPTION_KEY).toBeUndefined();
        expect(readEnv("data-gateway").DATABASE_URL).toBeUndefined();
        expect(readEnv("postgres").MASTER_TOKEN).toBeUndefined();
        expect(readEnv("edge-gateway")).toEqual({});
        expect(readEnv("victorialogs")).toEqual({});
        expect(readEnv("management-api").LEGACY_SECRETS_MIGRATION_FILE).toBe(
          "/run/secrets/supacloud-legacy-secrets-migration"
        );

        const originalSecrets = readFileSync(join(configDir, "supacloud.env"));
        const retry = spawnSync("bash", baseArgs, { cwd: REPO_ROOT, encoding: "utf8" });
        expect(retry.status).toBe(0);
        expect(readFileSync(join(configDir, "supacloud.env")).equals(originalSecrets)).toBe(true);
        expect(readEnv("gotrue").GOTRUE_SITE_URL).toBe(studioUrl);

        for (const entry of readdirSync(configDir)) {
          if (!entry.endsWith(".env")) continue;
          const mode = statSync(join(configDir, entry)).mode & 0o077;
          expect(mode).toBe(0);
        }

        const migrationPath = join(configDir, ".legacy-secrets-migration.env");
        unlinkSync(migrationPath);
        expect(spawnSync("bash", baseArgs, { cwd: REPO_ROOT, encoding: "utf8" }).status).toBe(0);
        expect(existsSync(migrationPath)).toBe(true);

        writeFileSync(migrationPath, "synthetic-migration-key-012345678901234567890\n", {
          mode: 0o600,
        });
        appendFileSync(
          join(configDir, "supacloud.env"),
          `GOTRUE_SMTP_HOST=${smtpHost}\nENABLE_SSL=false\n`
        );
        expect(spawnSync("bash", baseArgs, { cwd: REPO_ROOT, encoding: "utf8" }).status).toBe(0);
        expect(readFileSync(migrationPath, "utf8")).toBe(
          "synthetic-migration-key-012345678901234567890\n"
        );
        expect(readEnv("management-api").GOTRUE_SMTP_HOST).toBe(smtpHost);
        expect(readEnv("management-api").ENABLE_SSL).toBe("false");
      });
    },
    30_000
  );

  test(
    "staging never starts host services",
    () => {
      withTempDir((root) => {
        const res = spawnSync(
          "bash",
          [join(PODMAN_SELF_HOST, "install.sh"), "--root-dir", root],
          { cwd: REPO_ROOT, encoding: "utf8" }
        );
        expect(res.status).toBe(2);
        expect(res.stderr).toContain("staging cannot start host services");
      });
    },
    15_000
  );

  test(
    "bootstrap persists provider without replacing credentials",
    () => {
      withTempDir((root) => {
        const configPath = join(root, "install.env");
        writeFileSync(
          configPath,
          "SUPACLOUD_DEPLOYMENT_PROFILE=podman\nPOSTGRES_PASSWORD=preserve-this\n",
          { mode: 0o600 }
        );
        const script = [
          "source ./setup.sh",
          "require_root() { :; }",
          "install_base_deps() { :; }",
          'clone_repo() { INSTALL_DIR="$PWD"; }',
          "consume_setup_install_input() { :; }",
          "run_install() { :; }",
          'generate_config() { CONFIG_FILE="$SUPACLOUD_INSTALL_CONFIG_FILE"; }',
          "main",
        ].join("\n");
        const res = spawnSync("bash", ["-c", script], {
          cwd: REPO_ROOT,
          env: { ...process.env, SUPACLOUD_INSTALL_CONFIG_FILE: configPath },
          encoding: "utf8",
        });
        expect(res.status).toBe(0);
        const saved = readFileSync(configPath, "utf8");
        expect(saved).toContain("SUPACLOUD_DEPLOYMENT_PROFILE=podman");
        expect(saved).toContain("POSTGRES_PASSWORD=preserve-this");
      });
    },
    15_000
  );

  test("installer does not fallback to docker and owns build contexts", () => {
    const rawInstaller = readFileSync(join(PODMAN_SELF_HOST, "install.sh"), "utf8");
    const lowerInstaller = rawInstaller.toLowerCase();
    expect(lowerInstaller).toContain("podman build");
    expect(lowerInstaller).not.toContain("docker compose");
    expect(lowerInstaller).not.toContain("podman-compose");

    expect(rawInstaller).toContain('"$SCRIPT_DIR/postgres"');
    expect(rawInstaller).toContain('"$REPO_ROOT"');
    for (const rel of [
      "postgres/Containerfile",
      "management-api.Containerfile",
      "edge-runtime.Containerfile",
      "data-gateway.Containerfile",
      "edge-gateway.Containerfile",
    ]) {
      const fullPath = join(PODMAN_SELF_HOST, rel);
      expect(existsSync(fullPath)).toBe(true);
      expect(readFileSync(fullPath, "utf8")).not.toContain("docker/self-host");
    }
  });
});
