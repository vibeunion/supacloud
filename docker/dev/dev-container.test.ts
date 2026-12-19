import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

test("development Compose runs one container and keeps self-host split", () => {
  const dev = Bun.YAML.parse(read("docker/dev/docker-compose.yml")) as {
    services: Record<string, { ports?: string[] }>;
  };
  const selfHost = Bun.YAML.parse(read("docker/self-host/docker-compose.yml")) as {
    services: Record<string, unknown>;
  };

  expect(Object.keys(dev.services)).toEqual(["dev"]);
  expect(dev.services.dev?.ports?.join("\n") ?? "").not.toContain("9010");
  expect(Object.keys(selfHost.services)).toContain("postgres");
  expect(Object.keys(selfHost.services)).toContain("gotrue");
  expect(Object.keys(selfHost.services).length).toBeGreaterThan(1);
});

test("development entrypoint starts the stack in one lifecycle", () => {
  const entrypoint = read("docker/dev/entrypoint.sh");

  expect(entrypoint.indexOf("wait_for_postgres")).toBeLessThan(entrypoint.indexOf("start_detached gotrue auth"));
  expect(entrypoint).toContain("unset SUPAOAUTH_BFF_SIGNING_SECRET");
  expect(entrypoint).toContain("start_detached postrust postrust");
  expect(entrypoint).toContain('PORT="${API_PORT:-9090}"');
  expect(entrypoint).toContain('PORT="${EDGE_RUNTIME_PORT:-9005}"');
  expect(entrypoint).toContain("/usr/local/bin/supacloud-edge-gateway -c /etc/supacloud/pingap/pingap.toml --admin 127.0.0.1:2019");
  expect(entrypoint).toContain('wait_for_http edge-gateway "http://127.0.0.1:2019/health"');
});

test("development image keeps the self-host Postgres extension package set", () => {
  const devDockerfile = read("docker/dev/Dockerfile");
  const postgresDockerfile = read("docker/self-host/postgres/Dockerfile");
  const packages = (source: string) => {
    const match = source.match(/postgresql-19-cron[\s\S]*?postgresql-19-wrappers;/);
    if (!match) throw new Error("missing PostgreSQL extension package list");
    return match[0];
  };

  expect(packages(devDockerfile)).toBe(packages(postgresDockerfile));
  expect(devDockerfile).toContain("COPY docker/self-host/postgres/initdb /docker-entrypoint-initdb.d");
  expect(devDockerfile).toContain("supabase/gotrue:v2.199.0");
  expect(devDockerfile).not.toContain("9010");
});
