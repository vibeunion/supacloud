import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../../../..");

function readRepoFile(path: string): string {
  return readFileSync(resolve(repoRoot, path), "utf8");
}

describe("Pigsty upgrade acceptance gate", () => {
  test("pins Pigsty v4.7.0 and defaults PostgreSQL major verification to 19 while supporting explicit 18", () => {
    const gate = readRepoFile("scripts/verify-pigsty-upgrade-acceptance.sh");

    expect(gate).toContain('EXPECTED_PIGSTY_VERSION="${EXPECTED_PIGSTY_VERSION:-v4.7.0}"');
    expect(gate).toContain('EXPECTED_PG_MAJOR="${EXPECTED_PG_MAJOR:-19}"');
    expect(gate).toContain("This gate only supports the pinned Pigsty v4.7.0 baseline");
    expect(gate).toContain('"postgres_major":%s');
  });

  test("fails closed when PGDATA holds a path the backup user cannot read", () => {
    const gate = readRepoFile("scripts/verify-pigsty-upgrade-acceptance.sh");

    expect(gate).toContain("show data_directory");
    expect(gate).toContain('find "$pgdata_real" ! -user postgres');
    expect(gate).toContain("PGDATA contains paths not owned by postgres");
  });

  test("keeps the backup manager executable for direct spawning", () => {
    const mode = statSync(resolve(repoRoot, "scripts/lib/backup_manager.sh")).mode;
    expect(mode & 0o111).not.toBe(0);

    // The Rust acceptance checker spawns the manager directly via std::process::Command, without a shell.
    expect(readRepoFile("crates/platformd/src/backup_acceptance.rs")).toContain(
      'Command::new(&manager)',
    );
    expect(readRepoFile("crates/platformd/src/backup_acceptance.rs")).toContain(
      '.arg("verify")',
    );
  });

  test("upgrade_pigsty.sh preserves existing PGDATA major, uses deploy.yml, and refuses mismatched explicit PG_VERSION", () => {
    const tempDir = mkdtempSync(resolve(tmpdir(), "pigsty-upgrade-pg-major-"));
    const pgdata = resolve(tempDir, "pgdata");
    const homeDir = resolve(tempDir, "home");
    const binDir = resolve(tempDir, "bin");
    const callsLog = resolve(tempDir, "calls.log");

    try {
      mkdirSync(pgdata, { recursive: true });
      mkdirSync(resolve(homeDir, "pigsty"), { recursive: true });
      mkdirSync(binDir, { recursive: true });
      writeFileSync(resolve(pgdata, "PG_VERSION"), "18\n");
      const stock47Inventory = [
        "all:",
        "  children:",
        "    pg-meta:",
        "      vars:",
        "        pg_databases:",
        "          - name: postgres",
        "            extensions:",
        "              - { name: supabase_vault }",
        "              - { name: timescaledb ,schema: extensions }",
        "        pg_extensions: [ pg18-main ]",
        "        pg_libs: 'timescaledb, supabase_vault, pg_cron'",
        "        pg_hba_rules:",
        "          - { user: all ,db: postgres ,addr: 172.16.0.0/12 ,auth: pwd ,title: 'allow access from local docker networks' ,order: 50 }",
        "  vars:",
        "    version: v4.7.0",
        "",
      ].join("\n");
      writeFileSync(resolve(homeDir, "pigsty/pigsty.yml"), stock47Inventory);
      writeFileSync(
        resolve(homeDir, "pigsty/configure"),
        `#!/usr/bin/env bash\nprintf 'configure %s\\n' "$*" >> "$FAKE_CALLS_LOG"\n`,
      );
      chmodSync(resolve(homeDir, "pigsty/configure"), 0o755);
      writeFileSync(resolve(homeDir, "pigsty/deploy.yml"), "---\n");

      for (const [cmd, body] of [
        [
          "curl",
          `#!/usr/bin/env bash\nprintf 'curl %s\\n' "$*" >> "$FAKE_CALLS_LOG"\ncat <<'EOS'\n#!/usr/bin/env bash\nprintf 'pigsty-get %s\\n' "$*" >> "$FAKE_CALLS_LOG"\nEOS\n`,
        ],
        [
          "ansible-playbook",
          `#!/usr/bin/env bash\nprintf 'ansible-playbook %s\\n' "$*" >> "$FAKE_CALLS_LOG"\n`,
        ],
        [
          "sudo",
          `#!/usr/bin/env bash\nexit 1\n`,
        ],
        [
          "psql",
          [
            "#!/usr/bin/env bash",
            'args="$*"',
            'if [[ "$args" == *"SHOW server_version_num"* ]]; then printf "180007\\n"; exit 0; fi',
            'if [[ "$args" == *"pg_roles"* && "$args" == *"supabase_admin"* ]]; then printf "1\\n"; exit 0; fi',
            'if [[ "$args" == *"pg_database"* ]]; then printf "1\\n"; exit 0; fi',
            'if [[ "$args" == *"pg_namespace"* ]]; then printf "0\\n"; exit 0; fi',
            'if [[ "$args" == *"pg_class"* ]]; then printf "0\\n"; exit 0; fi',
            'if [[ "$args" == *"to_regclass"* ]]; then printf "f\\n"; exit 0; fi',
            'if [[ "$args" == *"-v analytics_"* ]]; then cat >/dev/null; exit 0; fi',
            "exit 1",
            "",
          ].join("\n"),
        ],
      ] as const) {
        const target = resolve(binDir, cmd);
        writeFileSync(target, body);
        chmodSync(target, 0o755);
      }

      // 1. Mismatched explicit PG_VERSION=19 against existing PG18 PGDATA must fail closed BEFORE analytics/download/configure/ansible.
      writeFileSync(callsLog, "");
      const mismatch = Bun.spawnSync({
        cmd: ["bash", "-c", `printf 'y\\n' | bash "${resolve(repoRoot, "scripts/upgrade_pigsty.sh")}"`],
        cwd: repoRoot,
        env: {
          ...process.env,
          HOME: homeDir,
          PATH: `${binDir}:${process.env.PATH || ""}`,
          FAKE_CALLS_LOG: callsLog,
          SUPACLOUD_PGDATA_DIR: pgdata,
          PG_VERSION: "19",
          PSQL_BIN: resolve(binDir, "psql"),
          PG_DUMP_BIN: "/usr/bin/true",
          SUPACLOUD_MANAGEMENT_ENV_FILE: resolve(tempDir, "missing-management.env"),
          PIGSTY_SUPABASE_ENV: resolve(tempDir, "missing-pigsty.env"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(mismatch.exitCode).not.toBe(0);
      expect(mismatch.stderr.toString()).toContain(
        "Active PostgreSQL cluster is major 18, but PG_VERSION=19 was requested",
      );
      const mismatchCalls = readFileSync(callsLog, "utf8");
      expect(mismatchCalls).not.toContain("pigsty-get ");
      expect(mismatchCalls).not.toContain("configure ");
      expect(mismatchCalls).not.toContain("ansible-playbook ");

      // 2. Unset PG_VERSION on an existing PG18 host preserves -v 18, strips timescaledb, and dispatches deploy.yml.
      writeFileSync(callsLog, "");
      const cleanEnv: Record<string, string | undefined> = { ...process.env };
      delete cleanEnv.PG_VERSION;
      delete cleanEnv.PIGSTY_VERSION;
      Bun.spawnSync({
        cmd: ["bash", "-c", `printf 'y\\n' | bash "${resolve(repoRoot, "scripts/upgrade_pigsty.sh")}"`],
        cwd: repoRoot,
        env: {
          ...cleanEnv,
          HOME: homeDir,
          PATH: `${binDir}:${process.env.PATH || ""}`,
          FAKE_CALLS_LOG: callsLog,
          SUPACLOUD_PGDATA_DIR: pgdata,
          PSQL_BIN: resolve(binDir, "psql"),
          PG_DUMP_BIN: "/usr/bin/true",
          SUPACLOUD_MANAGEMENT_ENV_FILE: resolve(tempDir, "missing-management.env"),
          PIGSTY_SUPABASE_ENV: resolve(tempDir, "missing-pigsty.env"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const preservedCalls = readFileSync(callsLog, "utf8");
      expect(preservedCalls).toContain("pigsty-get v4.7.0");
      expect(preservedCalls).toContain("configure -c supabase -v 18");
      expect(preservedCalls).toContain("ansible-playbook -i pigsty.yml deploy.yml");
      const patchedYml = readFileSync(resolve(homeDir, "pigsty/pigsty.yml"), "utf8");
      expect(patchedYml).not.toContain("timescaledb");
      expect(patchedYml).toContain("172.17.0.0/16");

      // 3. Unsupported existing PG14 and unreadable/empty PG_VERSION must fail closed before mutations.
      writeFileSync(resolve(pgdata, "PG_VERSION"), "14\n");
      writeFileSync(callsLog, "");
      const unsupported = Bun.spawnSync({
        cmd: ["bash", "-c", `printf 'y\\n' | bash "${resolve(repoRoot, "scripts/upgrade_pigsty.sh")}"`],
        cwd: repoRoot,
        env: {
          ...cleanEnv,
          HOME: homeDir,
          PATH: `${binDir}:${process.env.PATH || ""}`,
          FAKE_CALLS_LOG: callsLog,
          SUPACLOUD_PGDATA_DIR: pgdata,
          PSQL_BIN: resolve(binDir, "psql"),
          PG_DUMP_BIN: "/usr/bin/true",
          SUPACLOUD_MANAGEMENT_ENV_FILE: resolve(tempDir, "missing-management.env"),
          PIGSTY_SUPABASE_ENV: resolve(tempDir, "missing-pigsty.env"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(unsupported.exitCode).not.toBe(0);
      expect(unsupported.stderr.toString()).toContain("Existing PostgreSQL cluster major '14' is unsupported");
      expect(readFileSync(callsLog, "utf8")).not.toContain("pigsty-get ");

      writeFileSync(resolve(pgdata, "PG_VERSION"), "\n");
      writeFileSync(callsLog, "");
      const unknown = Bun.spawnSync({
        cmd: ["bash", "-c", `printf 'y\\n' | bash "${resolve(repoRoot, "scripts/upgrade_pigsty.sh")}"`],
        cwd: repoRoot,
        env: {
          ...cleanEnv,
          HOME: homeDir,
          PATH: `${binDir}:${process.env.PATH || ""}`,
          FAKE_CALLS_LOG: callsLog,
          SUPACLOUD_PGDATA_DIR: pgdata,
          PSQL_BIN: resolve(binDir, "psql"),
          PG_DUMP_BIN: "/usr/bin/true",
          SUPACLOUD_MANAGEMENT_ENV_FILE: resolve(tempDir, "missing-management.env"),
          PIGSTY_SUPABASE_ENV: resolve(tempDir, "missing-pigsty.env"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(unknown.exitCode).not.toBe(0);
      expect(unknown.stderr.toString()).toContain("cannot be determined safely");
      expect(readFileSync(callsLog, "utf8")).not.toContain("pigsty-get ");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
