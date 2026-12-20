import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const OPSD_BIN = resolve(import.meta.dir, "../../../../crates/target/debug/supacloud-opsd");

export function assertManagedSystemdUnitContent(unitName: string, content: string): void {
  const dir = mkdtempSync(join(tmpdir(), "opsd-unit-check-"));
  try {
    const unitFile = join(dir, "candidate.unit");
    writeFileSync(unitFile, content, "utf8");
    const proc = Bun.spawnSync({
      cmd: [OPSD_BIN, "systemd", "validate-unit", unitName, unitFile],
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      const msg = new TextDecoder().decode(proc.stderr).trim() || `opsd validate-unit exited ${proc.exitCode}`;
      throw new Error(msg);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function renderPostrustSystemdTemplateViaOpsd(options: {
  postrustRts: string;
  postrustBinary: string;
  tenantConfigDir: string;
  memoryMax: string;
  cpuWeight: number;
}): string {
  const proc = Bun.spawnSync({
    cmd: [
      OPSD_BIN,
      "systemd",
      "render-postrust-template",
      options.postrustBinary,
      options.tenantConfigDir,
      options.memoryMax,
      String(options.cpuWeight),
      options.postrustRts,
    ],
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(new TextDecoder().decode(proc.stderr).trim() || "opsd render-postrust-template failed");
  }
  return new TextDecoder().decode(proc.stdout);
}

export function extractPostrustSystemdTemplateSha256(unitContent: string): string | null {
  const match = unitContent.match(/Environment="SUPACLOUD_POSTRUST_UNIT_SHA256=([a-f0-9]{64})"/);
  return match?.[1] ?? null;
}

export function computePostrustSystemdTemplateSha256(options: {
  postrustRts: string;
  postrustBinary: string;
  tenantConfigDir: string;
  memoryMax: string;
  cpuWeight: number;
}): string {
  const rendered = renderPostrustSystemdTemplateViaOpsd(options);
  const sha = extractPostrustSystemdTemplateSha256(rendered);
  if (!sha) throw new Error("Missing SUPACLOUD_POSTRUST_UNIT_SHA256 in rendered Postrust unit");
  return sha;
}
