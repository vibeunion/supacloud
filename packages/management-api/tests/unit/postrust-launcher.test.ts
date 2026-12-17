import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const repoRoot = resolve(import.meta.dir, "../../../..");
const launcher = join(repoRoot, "scripts/lib/postrust_launcher.sh");
const projectRef = "abcdefghijklmnopqrst";
const generationDigest = "a".repeat(64);
const generationTarget = `${projectRef}_postrust.d/${generationDigest}.conf`;

type LauncherFixture = {
  root: string;
  configRoot: string;
  generationDirectory: string;
  generationPath: string;
  pointerPath: string;
  binaryPath: string;
};

function createLauncherFixture(): LauncherFixture {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "supacloud-postrust-launcher-")));
  const configRoot = join(root, "tenants");
  const generationDirectory = join(configRoot, `${projectRef}_postrust.d`);
  const generationPath = join(configRoot, generationTarget);
  const pointerPath = join(configRoot, `${projectRef}_postrust.current`);
  const binaryPath = join(root, "postrust");
  mkdirSync(generationDirectory, { recursive: true });
  chmodSync(configRoot, 0o711);
  chmodSync(generationDirectory, 0o750);
  writeFileSync(generationPath, "# Managed by SupaCloud Management API.\nserver-port = 3100\n");
  chmodSync(generationPath, 0o440);
  writeFileSync(pointerPath, `${generationTarget}\n`);
  chmodSync(pointerPath, 0o440);
  writeFileSync(binaryPath, '#!/bin/sh\nif [ "$#" -gt 0 ]; then printf "ARG=%s\\n" "$@"; fi\nenv | sort\n');
  chmodSync(binaryPath, 0o755);
  return { root, configRoot, generationDirectory, generationPath, pointerPath, binaryPath };
}

function invokeLauncher(fixture: LauncherFixture, extraEnv: Record<string, string> = {}) {
  return spawnSync("bash", [launcher, projectRef, "+RTS", "-N1", "-RTS"], {
    encoding: "utf8",
    env: {
      ...process.env,
      SUPACLOUD_POSTRUST_BIN: fixture.binaryPath,
      SUPACLOUD_POSTRUST_BINARY_TRUST_ROOT: fixture.root,
      SUPACLOUD_POSTRUST_CONFIG_DIR: fixture.configRoot,
      SUPACLOUD_POSTRUST_CONFIG_TRUST_ROOT: fixture.root,
      SUPACLOUD_POSTRUST_CONTROL_UID: String(process.getuid?.() ?? 0),
      PGRST_DB_URI: "must-not-reach-postrust",
      SUPABASE_SERVICE_ROLE_KEY: "must-not-reach-postrust",
      ...extraEnv,
    },
  });
}

function setFixtureMode(path: string, mode: number): void {
  const octalMode = mode.toString(8);
  const chmod = spawnSync("/bin/chmod", [octalMode, path]);
  if (chmod.status !== 0) {
    throw new Error(`Cannot set launcher fixture mode ${octalMode}`);
  }
}

describe("Postrust launcher", () => {
  test("executes the immutable generation with a cleared environment", () => {
    const fixture = createLauncherFixture();
    try {
      const launched = invokeLauncher(fixture);

      expect(launched.status).toBe(0);
      expect(launched.stdout).toContain("PGRST_SERVER_PORT=3100");
      expect(launched.stdout).toContain("PGRST_COMPAT_MODE=true");
      expect(launched.stdout).not.toContain("ARG=");
      expect(launched.stdout).not.toContain("PGRST_DB_URI");
      expect(launched.stdout).not.toContain("SUPABASE_SERVICE_ROLE_KEY");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("forwards numeric allocator tuning while still clearing tenant secrets", () => {
    const fixture = createLauncherFixture();
    try {
      const launched = invokeLauncher(fixture, {
        MALLOC_ARENA_MAX: "2",
        MALLOC_MMAP_THRESHOLD_: "131072",
        MALLOC_TRIM_THRESHOLD_: "65536",
      });

      expect(launched.status).toBe(0);
      expect(launched.stdout).toContain("MALLOC_ARENA_MAX=2");
      expect(launched.stdout).toContain("MALLOC_MMAP_THRESHOLD_=131072");
      expect(launched.stdout).toContain("MALLOC_TRIM_THRESHOLD_=65536");
      expect(launched.stdout).not.toContain("PGRST_DB_URI");
      expect(launched.stdout).not.toContain("SUPABASE_SERVICE_ROLE_KEY");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("rejects a non-numeric allocator tuning value", () => {
    const fixture = createLauncherFixture();
    try {
      const launched = invokeLauncher(fixture, { MALLOC_ARENA_MAX: "2;env" });

      expect(launched.status).not.toBe(0);
      expect(launched.stdout).toBe("");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test.each([
    ["pointer with extra data", (fixture: LauncherFixture) => {
      chmodSync(fixture.pointerPath, 0o640);
      writeFileSync(fixture.pointerPath, `${generationTarget}\nextra\n`);
      chmodSync(fixture.pointerPath, 0o440);
    }],
    ["writable generation", (fixture: LauncherFixture) => chmodSync(fixture.generationPath, 0o640)],
    ["setuid generation", (fixture: LauncherFixture) => setFixtureMode(fixture.generationPath, 0o4440)],
    ["setgid generation", (fixture: LauncherFixture) => setFixtureMode(fixture.generationPath, 0o2440)],
    ["sticky generation", (fixture: LauncherFixture) => setFixtureMode(fixture.generationPath, 0o1440)],
    ["hard-linked generation", (fixture: LauncherFixture) => {
      linkSync(fixture.generationPath, `${fixture.generationPath}.hardlink`);
    }],
    ["symlink generation", (fixture: LauncherFixture) => {
      const replacement = `${fixture.generationPath}.replacement`;
      writeFileSync(replacement, "server-port = 3100\n");
      chmodSync(replacement, 0o440);
      rmSync(fixture.generationPath);
      symlinkSync(replacement, fixture.generationPath);
    }],
    ["setuid generation directory", (fixture: LauncherFixture) => {
      setFixtureMode(fixture.generationDirectory, 0o4750);
    }],
    ["setgid generation directory", (fixture: LauncherFixture) => {
      setFixtureMode(fixture.generationDirectory, 0o2750);
    }],
    ["sticky generation directory", (fixture: LauncherFixture) => {
      setFixtureMode(fixture.generationDirectory, 0o1750);
    }],
    ["setuid Postrust binary", (fixture: LauncherFixture) => {
      setFixtureMode(fixture.binaryPath, 0o4755);
    }],
    ["setgid Postrust binary", (fixture: LauncherFixture) => {
      setFixtureMode(fixture.binaryPath, 0o2755);
    }],
    ["sticky Postrust binary", (fixture: LauncherFixture) => {
      setFixtureMode(fixture.binaryPath, 0o1755);
    }],
    ["writable configuration root", (fixture: LauncherFixture) => chmodSync(fixture.configRoot, 0o733)],
  ])("rejects %s", (_label, mutate) => {
    const fixture = createLauncherFixture();
    try {
      mutate(fixture);
      const launched = invokeLauncher(fixture);

      expect(launched.status).not.toBe(0);
      expect(launched.stdout).toBe("");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("supports an explicitly unverified legacy file only when no pointer exists", () => {
    const fixture = createLauncherFixture();
    const legacyPath = join(fixture.configRoot, `${projectRef}.conf`);
    try {
      rmSync(fixture.pointerPath);
      writeFileSync(legacyPath, "server-port = 3100\n");
      chmodSync(legacyPath, 0o600);

      const launched = invokeLauncher(fixture);

      expect(launched.status).toBe(0);
      expect(launched.stdout).toContain("PGRST_SERVER_PORT=3100");
      expect(launched.stdout).toContain("PGRST_COMPAT_MODE=true");
      expect(launched.stdout).not.toContain(`ARG=${legacyPath}`);

      writeFileSync(fixture.pointerPath, "../legacy.conf\n");
      chmodSync(fixture.pointerPath, 0o440);
      expect(invokeLauncher(fixture).status).not.toBe(0);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("translates the tenant config into PostgREST compatibility mode", () => {
    const fixture = createLauncherFixture();
    try {
      chmodSync(fixture.generationPath, 0o640);
      writeFileSync(fixture.generationPath, [
        'db-uri = "postgres://authenticator:secret@db:5432/supa_demo"',
        'db-anon-role = "anon"',
        'db-pre-request = "public.set_request_context"',
        'jwt-secret = "secret \\"quoted\\""',
        'server-port = 3100',
        'db-channel = "pgrst_demo"',
        "",
      ].join("\n"));
      chmodSync(fixture.generationPath, 0o440);

      const launched = invokeLauncher(fixture);

      expect(launched.status).toBe(0);
      expect(launched.stdout).toContain("PGRST_COMPAT_MODE=true");
      expect(launched.stdout).toContain("PGRST_DB_ANON_ROLE=anon");
      expect(launched.stdout).toContain("PGRST_DB_PRE_REQUEST=public.set_request_context");
      expect(launched.stdout).toContain("PGRST_DB_CHANNEL=pgrst_demo");
      expect(launched.stdout).toContain("PGRST_DB_CHANNEL_ENABLED=true");
      expect(launched.stdout).toContain("PGRST_DB_URI=postgres://authenticator:secret@db:5432/supa_demo");
      expect(launched.stdout).toContain('PGRST_JWT_SECRET=secret "quoted"');
      expect(launched.stdout).not.toContain("ARG=");

      chmodSync(fixture.generationPath, 0o640);
      writeFileSync(fixture.generationPath, 'server-port = 3100\nnot-a-postrust-key = "x"\n');
      chmodSync(fixture.generationPath, 0o440);
      expect(invokeLauncher(fixture).status).not.toBe(0);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});

describe("Postrust launcher installation", () => {
  test("installs and rolls back the canonical launcher path", () => {
    const installer = readFileSync(join(repoRoot, "install.sh"), "utf8");
    const runtime = readFileSync(join(repoRoot, "scripts/lib/tenant_runtime.sh"), "utf8");
    const service = readFileSync(
      join(repoRoot, "packages/management-api/src/services/tenant-runtime.service.ts"),
      "utf8",
    );
    const template = readFileSync(
      join(repoRoot, "packages/management-api/src/services/postrust-systemd-template.ts"),
      "utf8",
    );
    const canonicalPath = "/usr/local/libexec/supacloud/postrust-launcher";

    expect(installer).toContain(`local launcher_target="${canonicalPath}"`);
    expect(installer).toContain(`supacloud_capture_file_snapshot ${canonicalPath}`);
    expect(installer).toContain(`supacloud_restore_file_snapshot ${canonicalPath}`);
    expect(installer).toContain("install_postrust_launcher || activation_status=$?");
    expect(runtime).toContain(`ExecStart=${canonicalPath} %i`);
    expect(template).toContain(`ExecStart=${canonicalPath} %i`);
    expect(service).toContain("renderPostrustSystemdTemplate({");
    expect(`${service}\n${template}`).not.toContain("/usr/local/libexec/supacloud-postrust-launcher");
  });
});
