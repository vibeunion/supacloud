import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const commandPath = process.env["PATH"];
if (!commandPath) throw new Error("PATH is required for Caddy build tests");

const builder = readFileSync(
  new URL("../../../../scripts/build_supacloud_caddy.sh", import.meta.url),
  "utf8",
);
const workflow = readFileSync(
  new URL("../../../../.github/workflows/management-api.yml", import.meta.url),
  "utf8",
);
const releaseWorkflow = readFileSync(
  new URL("../../../../.github/workflows/release-please.yml", import.meta.url),
  "utf8",
);
const installer = readFileSync(
  new URL("../../../../install.sh", import.meta.url),
  "utf8",
);
const caddyDockerfile = readFileSync(
  new URL("../../../../docker/self-host/caddy/Dockerfile", import.meta.url),
  "utf8",
);
const caddyEntrypoint = readFileSync(
  new URL("../../../../docker/self-host/caddy/entrypoint.sh", import.meta.url),
  "utf8",
);
const caddySmoke = readFileSync(
  new URL("../../../../scripts/test_supacloud_caddy_edge_proxy.sh", import.meta.url),
  "utf8",
);
const devCompose = readFileSync(
  new URL("../../../../docker/dev/docker-compose.yml", import.meta.url),
  "utf8",
);
const devDockerfile = readFileSync(
  new URL("../../../../docker/dev/Dockerfile", import.meta.url),
  "utf8",
);
const selfHostCompose = readFileSync(
  new URL("../../../../docker/self-host/docker-compose.yml", import.meta.url),
  "utf8",
);

function composeService(source: string, service: string): string {
  const startMarker = `\n  ${service}:\n`;
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing Compose service: ${service}`);
  const body = source.slice(start + startMarker.length);
  const end = body.search(/\n(?:  [a-zA-Z0-9_-]+:|volumes:|networks:)\n/);
  return end < 0 ? body : body.slice(0, end);
}

function workflowJob(source: string, job: string): string {
  const startMarker = `\n  ${job}:\n`;
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing workflow job: ${job}`);
  const body = source.slice(start + startMarker.length);
  const end = body.search(/\n  [a-zA-Z0-9_-]+:\n/);
  return end < 0 ? body : body.slice(0, end);
}

describe("Caddy release build reproducibility", () => {
  test.each([
    { source: workflow, job: "build-binaries" },
    { source: releaseWorkflow, job: "publish-management-api-binaries" },
  ])("$job installs delivery dependencies before the consumer and binary builds", ({ source, job }) => {
    const parsed = Bun.YAML.parse(source) as {
      jobs: Record<string, {
        steps: { "working-directory"?: string; run?: string }[];
      }>;
    };
    const steps = parsed.jobs[job]?.steps ?? [];
    const deliveryInstall = steps.findIndex((step) =>
      step["working-directory"] === "packages/delivery"
      && step.run?.trim() === "bun install --frozen-lockfile",
    );
    const consumerInstall = steps.findIndex((step) =>
      step["working-directory"] === "packages/management-api"
      && step.run?.trim() === "bun install --frozen-lockfile",
    );
    const binaryBuilds = steps
      .map((step, index) => ({ step, index }))
      .filter(({ step }) => /bun run build:(linux|macos)/.test(step.run ?? "")
        && step["working-directory"] === "packages/management-api");
    expect(deliveryInstall).toBeGreaterThanOrEqual(0);
    expect(consumerInstall).toBeGreaterThan(deliveryInstall);
    expect(binaryBuilds.length).toBeGreaterThan(0);
    for (const { index } of binaryBuilds) expect(index).toBeGreaterThan(consumerInstall);
  });

  test("Go setup disables module caching for temporary xcaddy modules", () => {
    for (const source of [workflow, releaseWorkflow]) {
      const parsed = Bun.YAML.parse(source) as {
        jobs: Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }>;
      };
      const setups = Object.values(parsed.jobs)
        .flatMap((job) => job.steps ?? [])
        .filter((step) => step.uses?.startsWith("actions/setup-go@"));
      expect(setups.length).toBeGreaterThan(0);
      for (const step of setups) expect(step.with?.["cache"]).toBe(false);
    }
  });

  test("management CI pins Linux runners without changing the Windows lane", () => {
    const parsed = Bun.YAML.parse(workflow) as {
      jobs: Record<string, { "runs-on"?: string; uses?: string }>;
    };
    for (const [id, job] of Object.entries(parsed.jobs)) {
      // A reusable-workflow call has no runner of its own; the called workflow
      // pins its own, which is asserted below.
      if (job.uses) continue;
      expect(job["runs-on"]).toBe(
        id === "supacloud-lite-windows" ? "windows-latest" : "ubuntu-24.04",
      );
    }
    const delegated = readFileSync(
      new URL("../../../../.github/workflows/app-generation.yml", import.meta.url),
      "utf8",
    );
    const delegatedJobs = Bun.YAML.parse(delegated) as {
      jobs: Record<string, { "runs-on"?: string; uses?: string }>;
    };
    for (const job of Object.values(delegatedJobs.jobs)) {
      if (job.uses) continue;
      expect(job["runs-on"]).toBe("ubuntu-24.04");
    }
  });

  test("source, installer, Docker, and release builds pin the same Go and xcaddy versions", () => {
    for (const source of [builder, installer]) {
      expect(source).toContain('GO_VERSION="${GO_VERSION:-1.27.1}"');
      expect(source).toContain('XCADDY_VERSION="${XCADDY_VERSION:-v0.4.7}"');
    }
    expect(installer).toContain('GOTOOLCHAIN="go${GO_VERSION}" GOBIN=/usr/local/bin go install');
    expect(installer).toContain('PATH="/usr/local/bin:$PATH" GO_VERSION="$GO_VERSION" XCADDY_VERSION="$XCADDY_VERSION"');
    expect(installer).not.toContain("if ! command -v xcaddy");
    expect(caddyDockerfile).toContain("ENV GOTOOLCHAIN=go1.27.1");
    for (const source of [workflow, releaseWorkflow]) {
      expect(source).toContain('GO_VERSION: "1.27.1"');
      expect(source).toContain('XCADDY_VERSION: "v0.4.7"');
      const versions = source.match(/^\s+go-version: .+$/gm) ?? [];
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) {
        expect(version.trim()).toBe("go-version: ${{ env.GO_VERSION }}");
      }
    }
  });

  test.each([
    { goVersion: "", expected: "go1.27.1", xcaddyVersion: "v0.4.7", succeeds: true },
    { goVersion: "1.26.8", expected: "go1.26.8", xcaddyVersion: "v0.4.7", succeeds: true },
    { goVersion: "", expected: "go1.27.1", xcaddyVersion: "v0.4.5", succeeds: false },
  ])("selects $expected with xcaddy $xcaddyVersion", ({ goVersion, expected, xcaddyVersion, succeeds }) => {
    const dir = mkdtempSync(join(tmpdir(), "supacloud-caddy-build-"));
    try {
      const calls = join(dir, "calls");
      writeFileSync(join(dir, "go"), `#!/bin/sh
printf 'go %s %s\\n' "$GOTOOLCHAIN" "$*" >> "$BUILD_CALLS"
`, { mode: 0o755 });
      writeFileSync(join(dir, "xcaddy"), `#!/bin/sh
if [ "$1" = "version" ]; then
  printf '%s h1:test\\n' "$TEST_XCADDY_VERSION"
  exit 0
fi
printf 'xcaddy %s %s %s %s\\n' "$GOTOOLCHAIN" "$GOOS" "$GOARCH" "$CGO_ENABLED" >> "$BUILD_CALLS"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then
    shift
    printf 'test binary\\n' > "$1"
    exit 0
  fi
  shift
done
exit 1
`, { mode: 0o755 });
      const result = Bun.spawnSync(
        ["bash", fileURLToPath(new URL("../../../../scripts/build_supacloud_caddy.sh", import.meta.url))],
        {
          env: {
            ...process.env,
            PATH: `${dir}:${commandPath}`,
            GO_VERSION: goVersion,
            GOTOOLCHAIN: "local",
            XCADDY_VERSION: "",
            TEST_XCADDY_VERSION: xcaddyVersion,
            BUILD_CALLS: calls,
            CADDY_BUILD_TARGETS: "linux-amd64 linux-arm64",
            OUT_DIR: join(dir, "dist"),
          },
        },
      );
      expect(result.exitCode).toBe(succeeds ? 0 : 1);
      if (!succeeds) {
        expect(result.stderr.toString()).toContain("xcaddy v0.4.7 is required; found v0.4.5");
        return;
      }
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
        `go ${expected} version`,
        `xcaddy ${expected} linux amd64 0`,
        `xcaddy ${expected} linux arm64 0`,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("pins the rate-limit plugin to an immutable upstream commit", () => {
    expect(builder).toContain("5625512f24f6f59d6f64fb3aafe5eecff0b286db");
    expect(builder).toContain("github.com/mholt/caddy-ratelimit@");
    expect(builder).not.toContain(
      'RATE_LIMIT_MODULE="${RATE_LIMIT_MODULE:-github.com/mholt/caddy-ratelimit}"',
    );
  });

  test("pins the HTTP cache handler and Badger storage modules", () => {
    expect(builder).toContain('CACHE_MODULE_VERSION="${CACHE_MODULE_VERSION:-07d7af2130699eb840e1f4ed49ef817da4201c2e}"');
    expect(builder).toContain('CACHE_STORAGE_MODULE_VERSION="${CACHE_STORAGE_MODULE_VERSION:-81250fe6fc63358ff9f12faa72b01f36e48ed60c}"');
    expect(builder).toContain('BADGER_STORAGE_MODULE_VERSION="${BADGER_STORAGE_MODULE_VERSION:-v0.0.23}"');
    expect(builder).toContain("github.com/caddyserver/cache-handler@");
    expect(builder).toContain("github.com/darkweak/storages/simplefs/caddy@");
    expect(builder).toContain("github.com/darkweak/storages/badger/caddy@");
    expect(caddyDockerfile).toContain("github.com/caddyserver/cache-handler@07d7af2130699eb840e1f4ed49ef817da4201c2e");
    expect(caddyDockerfile).toContain("github.com/darkweak/storages/simplefs/caddy@81250fe6fc63358ff9f12faa72b01f36e48ed60c");
    expect(caddyDockerfile).toContain("github.com/darkweak/storages/badger/caddy@v0.0.23");
  });

  test("Caddy smoke covers the Badger static cache miss and hit contract", () => {
    expect(caddySmoke).toContain('"handler": "cache"');
    expect(caddySmoke).toContain('"cache_name": "supacloud-static"');
    expect(caddySmoke).toContain('"found": true');
    expect(caddySmoke).toContain('^Cache-Status: .*fwd=uri-miss');
    expect(caddySmoke).toContain('^Cache-Status: .*hit');
    expect(caddySmoke).toContain('^Cache-Control: public, max-age=31536000, immutable');
  });

  test("pins the public image cache storage to an immutable upstream commit", () => {
    expect(builder).toContain("81250fe6fc63358ff9f12faa72b01f36e48ed60c");
    expect(builder).toContain("github.com/darkweak/storages/simplefs/caddy@");
  });

  test("self-host and development Compose build the pinned custom Caddy image", () => {
    expect(caddyDockerfile.match(/^FROM .+$/gm)).toEqual([
      "FROM caddy:2.11.9-builder@sha256:f9beaa5ddbe7df6f26ebbcf9cbf44e05a1917b9bba464f0c3229038d7e2e6e13 AS builder",
      "FROM caddy:2.11.9@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b",
    ]);
    expect(caddyDockerfile).toContain("xcaddy/cmd/xcaddy@v0.4.7");
    expect(caddyDockerfile).toContain(
      "github.com/mholt/caddy-ratelimit@5625512f24f6f59d6f64fb3aafe5eecff0b286db",
    );
    expect(caddyDockerfile).toContain(
      "github.com/caddyserver/cache-handler@07d7af2130699eb840e1f4ed49ef817da4201c2e",
    );
    expect(caddyDockerfile).toContain(
      "github.com/darkweak/storages/simplefs/caddy@81250fe6fc63358ff9f12faa72b01f36e48ed60c",
    );
    expect(caddyDockerfile).not.toContain("@latest");
    expect(caddyDockerfile).toContain('ENTRYPOINT ["/usr/local/bin/supacloud-caddy-entrypoint"]');

    const selfHostCaddy = composeService(selfHostCompose, "caddy");
    expect(selfHostCaddy).toContain("context: ./caddy");
    expect(selfHostCaddy).toContain("image: supacloud-caddy:2.11.9-ratelimit");
    expect(selfHostCaddy).toContain('entrypoint: ["/usr/local/bin/supacloud-caddy-entrypoint"]');
    expect(selfHostCaddy).not.toContain("image: caddy:2.11.9");
    expect(devDockerfile).toContain(
      "FROM caddy:2.11.9-builder@sha256:f9beaa5ddbe7df6f26ebbcf9cbf44e05a1917b9bba464f0c3229038d7e2e6e13 AS caddy-builder",
    );
    expect(devDockerfile).toContain("xcaddy/cmd/xcaddy@v0.4.7");
    expect(devDockerfile).toContain(
      "github.com/mholt/caddy-ratelimit@5625512f24f6f59d6f64fb3aafe5eecff0b286db",
    );
    expect(devDockerfile).not.toContain("@latest");
    expect(devCompose).toContain("./caddy/Caddyfile:/etc/caddy/Caddyfile:ro");
    expect(devCompose).not.toContain("image: caddy:2.11.9");
    expect(selfHostCaddy).not.toContain("entrypoint.sh:");
    expect(caddyEntrypoint).toContain('if [ -f "$managed_config" ]');
    expect(caddyEntrypoint).toContain('exec caddy run --config "$managed_config"');
    expect(caddyEntrypoint).toContain('exec caddy run --config "$bootstrap_config" --adapter caddyfile');
  });

  test("integration tests build and run the same supported Caddy image", () => {
    const integration = workflowJob(workflow, "integration-test");
    expect(integration).toContain(
      "uses: docker/build-push-action@v7",
    );
    expect(integration).toContain("context: docker/self-host/caddy");
    expect(integration).toContain("load: true");
    expect(integration).toContain("cache-from: type=gha,scope=caddy-integration");
    expect(integration).toContain(
      "cache-to: type=gha,scope=caddy-integration,mode=max,ignore-error=true",
    );
    expect(integration).toContain("supacloud-caddy:2.11.9-ratelimit list-modules");
    expect(integration).toContain("grep -Fx http.handlers.rate_limit");
    expect(integration).toContain("grep -Fx http.handlers.cache");
    expect(integration).toContain("grep -Fx storages.cache.simplefs");
    expect(integration).toContain("grep -Fx storages.cache.badger");
    expect(integration).toContain("grep -Fx http.matchers.query");
    expect(integration).toContain(
      '$RUNNER_TEMP/caddy-ci.json:/etc/supacloud/caddy/config.json:ro',
    );
    expect(integration).not.toContain("Setup Go");
    expect(integration).not.toContain("go install");
    expect(integration).not.toMatch(/(?:^|[\s"])(?:docker\.io\/library\/)?caddy:2\.11\.4(?:[\s"\\]|$)/);
    expect(integration).not.toContain("/usr/bin/supacloud-caddy");
  });
});
