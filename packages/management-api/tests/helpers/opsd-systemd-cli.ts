import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const OPSD_BIN = resolve(import.meta.dir, "../../../../crates/target/debug/supacloud-opsd");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

export function activatePostrustGenerationViaOpsd(input: {
  tenantDirectory: string;
  projectRef: string;
  content: string;
  controlOwnerUid: number;
  runtimeGroupGid: number;
}): {
  revision: string;
  layout: {
    generationDirectory: string;
    generationPath: string;
    pointerPath: string;
    pointerTarget: string;
  };
} {
  const dir = mkdtempSync(join(tmpdir(), "opsd-postrust-gen-"));
  try {
    const contentFile = join(dir, "postrust.conf");
    writeFileSync(contentFile, input.content, "utf8");
    const proc = Bun.spawnSync({
      cmd: [
        OPSD_BIN,
        "postrust-generation",
        "activate",
        input.tenantDirectory,
        input.projectRef,
        contentFile,
        String(input.controlOwnerUid),
        String(input.runtimeGroupGid),
      ],
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(
        new TextDecoder().decode(proc.stderr).trim() || "opsd postrust-generation activate failed",
      );
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(proc.stdout));
    const rec = isRecord(parsed) ? parsed : {};
    const layoutRec = isRecord(rec["layout"]) ? rec["layout"] : {};
    return {
      revision: typeof rec["revision"] === "string" ? rec["revision"] : "",
      layout: {
        generationDirectory: typeof layoutRec["generationDirectory"] === "string" ? layoutRec["generationDirectory"] : "",
        generationPath: typeof layoutRec["generationPath"] === "string" ? layoutRec["generationPath"] : "",
        pointerPath: typeof layoutRec["pointerPath"] === "string" ? layoutRec["pointerPath"] : "",
        pointerTarget: typeof layoutRec["pointerTarget"] === "string" ? layoutRec["pointerTarget"] : "",
      },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function computePostrustBinarySha256ViaOpsd(binaryPath: string): string {
  const proc = Bun.spawnSync({
    cmd: [OPSD_BIN, "postrust-generation", "binary-sha256", binaryPath],
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      new TextDecoder().decode(proc.stderr).trim() || "opsd postrust-generation binary-sha256 failed",
    );
  }
  return new TextDecoder().decode(proc.stdout).trim();
}
