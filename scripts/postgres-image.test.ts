import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const dockerfile = read("docker/self-host/postgres/Dockerfile");
const workflow = read(".github/workflows/publish-docker-postgres.yml");
const verifier = read("docker/self-host/postgres/verify-extensions.sh");
const publisher = read("scripts/publish-postgres-image.sh");

function withPublisher(run: (fixture: {
  publish: (args?: string[]) => { exitCode: number | null; stderr: string };
  git: (...args: string[]) => string;
  root: string;
  capture: string;
}) => void) {
  const temporary = mkdtempSync(join(tmpdir(), "postgres-image-"));
  const root = join(temporary, "repo");
  const bin = join(temporary, "bin");
  const capture = join(temporary, "docker-args");
  mkdirSync(root);
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE"\n');
  chmodSync(join(bin, "docker"), 0o755);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  try {
    git("init", "--initial-branch=main");
    git("config", "user.email", "image-test@example.invalid");
    git("config", "user.name", "Image Contract Test");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(root, "publish.sh"), publisher);
    git("add", "publish.sh");
    git("-c", "core.hooksPath=/dev/null", "commit", "-m", "fixture");
    git("remote", "add", "origin", root);
    run({
      root, capture, git,
      publish: (args = []) => {
        const result = Bun.spawnSync(["bash", "publish.sh", ...args], {
          cwd: root,
          env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}`, CAPTURE: capture,
            POSTGRES_IMAGE: "example.invalid/postgres" },
        });
        return { exitCode: result.exitCode ?? -1, stderr: result.stderr.toString() };
      },
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

describe("PostgreSQL image release contract", () => {
  test("allows Realtime wal2json decoding as a distinct output plugin", () => {
    const bootstrap = read("docker/self-host/postgres/initdb/00-configure-postgres.sh");
    expect(bootstrap).toContain(
      "ALTER SYSTEM SET output_plugin_libraries = 'pgoutput', 'test_decoding', 'wal2json';",
    );
    expect(bootstrap).not.toContain("output_plugin_libraries = 'pgoutput, test_decoding, wal2json'");
  });
  test("packages durable independently of runtime activation on both architectures", () => {
    expect(dockerfile).toContain("FROM postgres:19-bookworm");
    expect(dockerfile).not.toContain("ARG ENABLE_PG_DURABLE");
    expect(dockerfile).not.toContain("durable-builder");
    expect(dockerfile).toContain("postgresql-19-pg-durable");
    expect(dockerfile).toContain("repo.pigsty.io");
    expect(read("docker/self-host/postgres/initdb/02-durable.sh")).toContain("${ENABLE_PG_DURABLE:-false}");
    expect(read("docker/self-host/docker-compose.yml")).not.toContain("args:\n        ENABLE_PG_DURABLE");
  });

  test("reserves PostgreSQL connection headroom for GoTrue during connection bursts", () => {
    for (const profile of ["docker", "podman"]) {
      const configure = read(`${profile}/self-host/postgres/initdb/00-configure-postgres.sh`);
      const authBootstrap = read(`${profile}/self-host/postgres/initdb/04-bootstrap-auth.sql`);
      expect(configure).toContain("ALTER SYSTEM SET max_connections = '300';");
      expect(configure).toContain("ALTER SYSTEM SET reserved_connections = '10';");
      expect(authBootstrap).toContain("GRANT pg_use_reserved_connections TO supabase_auth_admin;");
    }
    expect(read("scripts/pre_start_recovery.sh")).toContain(
      "GRANT pg_use_reserved_connections TO supabase_auth_admin;",
    );
    expect(read("infra/postgres/pg_tune.sh")).toContain('alter_system "reserved_connections"');
    expect(read("crates/meta-db/sql/schemas/supabase.sql")).toContain(
      "GRANT pg_use_reserved_connections TO supabase_auth_admin;",
    );
  });

  test("does not package the retired PostgreSQL GraphQL extension", () => {
    expect(dockerfile).not.toContain("pg_graphql");
    expect(verifier).not.toContain("pg_graphql");
  });

  test("fails builds unless isolated PostgreSQL can install the exact versions", () => {
    expect(dockerfile).toContain("RUN gosu postgres bash /usr/local/bin/verify-postgres-extensions");
    expect(verifier).toContain("CREATE EXTENSION pg_durable VERSION '0.2.9'");
    expect(verifier).toContain("default_version FROM pg_available_extensions");
    expect(verifier).toContain("ON_ERROR_STOP=1");
    expect(verifier).toContain("trap cleanup EXIT");
    expect(verifier).toContain("listen_addresses=''");
  });

  test("publishes through the same guarded multi-architecture path locally and in CI", () => {
    expect(workflow).toContain('".github/workflows/publish-docker-postgres.yml"');
    expect(workflow).toContain('"scripts/publish-postgres-image.sh"');
    expect(workflow).toContain('test "$GITHUB_REF" = refs/heads/main');
    expect(workflow).toContain("docker/setup-qemu-action@");
    expect(workflow.indexOf("Set up QEMU")).toBeLessThan(workflow.indexOf("Set up Docker Buildx"));
    expect(workflow).toContain("bash scripts/publish-postgres-image.sh");
    expect(publisher).toContain("git status --porcelain");
    expect(publisher).toContain("git ls-remote --exit-code origin refs/heads/main");
    expect(publisher).toContain('--platform linux/amd64,linux/arm64');
    expect(publisher).toContain('"$image:sha-${revision:0:7}"');
  });

  test("rejects dirty checkouts before invoking Docker", () => {
    withPublisher(({ root, capture, publish }) => {
      writeFileSync(join(root, "uncommitted"), "dirty");
      const result = publish();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("clean checkout");
      expect(existsSync(capture)).toBe(false);
    });
  });

  test("rejects commits outside remote main before invoking Docker", () => {
    withPublisher(({ git, capture, publish }) => {
      git("checkout", "-b", "candidate");
      git("-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "not main");
      const result = publish();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("current origin/main");
      expect(existsSync(capture)).toBe(false);
    });
  });

  test("rejects overrides that could bypass the verified build target", () => {
    withPublisher(({ capture, publish }) => {
      expect(publish(["--target", "durable-builder"]).exitCode).toBe(1);
      expect(existsSync(capture)).toBe(false);
    });
  });

  test("publishes clean main with the mandatory platform and provenance arguments", () => {
    withPublisher(({ git, capture, publish }) => {
      expect(publish().exitCode).toBe(0);
      const revision = git("rev-parse", "HEAD");
      expect(readFileSync(capture, "utf8").trim().split("\n")).toEqual([
        "buildx", "build", "--platform", "linux/amd64,linux/arm64",
        "--label", `org.opencontainers.image.revision=${revision}`,
        "--tag", `example.invalid/postgres:sha-${revision.slice(0, 7)}`,
        "--tag", "example.invalid/postgres:latest", "--push", "docker/self-host/postgres",
      ]);
    });
  });
});
