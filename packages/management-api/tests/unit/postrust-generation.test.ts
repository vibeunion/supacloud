import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config";
import {
  activatePostrustGeneration,
  readCurrentPostrustGeneration,
  validatePostrustGenerationTarget,
} from "../../src/services/postrust-generation";
import {
  interimPostrustConfigRevision,
  postrustConfigRevision,
  revisionHex,
} from "../../src/services/runtime-revision";

const PROJECT_REF = "afemibrarjkvzuuawjfi";
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

function currentGid(): number {
  return typeof process.getgid === "function" ? process.getgid() : 0;
}

async function tenantDirectory(): Promise<string> {
  const createdDirectory = await mkdtemp(join(tmpdir(), "supacloud-postrust-generation-"));
  const canonicalDirectory = await realpath(createdDirectory);
  temporaryDirectories.push(canonicalDirectory);
  return canonicalDirectory;
}

describe("readCurrentPostrustGeneration", () => {
  test("keeps the persisted revision domain stable across the rename", () => {
    const content = "db-pool = 10\n";
    const expected = `hmac-sha256:${createHmac("sha256", config.secretsEncryptionKey)
      .update("supacloud:postgrest-config:v1\0", "utf8")
      .update(PROJECT_REF, "utf8")
      .update("\0", "utf8")
      .update(`${content.replace(/\n*$/, "")}\n`, "utf8")
      .digest("hex")}`;

    expect(postrustConfigRevision(PROJECT_REF, content)).toBe(expected);
  });

  test("promotes a managed legacy config into the canonical generation layout", async () => {
    const directory = await tenantDirectory();
    const legacyPath = join(directory, `${PROJECT_REF}.conf`);
    const legacyContent = [
      "# Managed by SupaCloud Management API.",
      "server-port = 3100",
      "",
    ].join("\n");
    await writeFile(legacyPath, legacyContent, { mode: 0o600 });
    await chmod(legacyPath, 0o600);

    const generation = await readCurrentPostrustGeneration({
      tenantDirectory: directory,
      projectRef: PROJECT_REF,
      controlOwnerUid: currentUid(),
      runtimeOwnerUid: currentUid(),
      runtimeGroupGid: currentGid(),
      setControlOwnership: async () => {},
    });

    const expectedRevision = postrustConfigRevision(PROJECT_REF, legacyContent);
    const pointerPath = join(directory, `${PROJECT_REF}_postrust.current`);
    const generationPath = join(directory, generation.pointerTarget);

    expect(generation.revision).toBe(expectedRevision);
    expect(generation.content).toBe(legacyContent);
    expect(generation.pointerTarget).toMatch(
      new RegExp(`^${PROJECT_REF}_postrust\\.d/[a-f0-9]{64}\\.conf$`),
    );
    expect(await readFile(pointerPath, "utf8")).toBe(`${generation.pointerTarget}\n`);
    expect(await readFile(generationPath, "utf8")).toBe(legacyContent);
    expect((await lstat(generationPath)).mode & 0o7777).toBe(0o440);
  });

  test("migrates an interim revision generation to the canonical digest", async () => {
    const directory = await tenantDirectory();
    const content = "db-pool = 10\n";
    const interimDigest = revisionHex(interimPostrustConfigRevision(PROJECT_REF, content));
    const generationDirectory = join(directory, `${PROJECT_REF}_postrust.d`);
    await mkdir(generationDirectory, { mode: 0o750 });
    await chmod(generationDirectory, 0o750);
    const generationPath = join(generationDirectory, `${interimDigest}.conf`);
    await writeFile(generationPath, content, { mode: 0o440 });
    await chmod(generationPath, 0o440);
    const pointerPath = join(directory, `${PROJECT_REF}_postrust.current`);
    const interimPointerTarget = `${PROJECT_REF}_postrust.d/${interimDigest}.conf`;
    await writeFile(pointerPath, `${interimPointerTarget}\n`, { mode: 0o440 });
    await chmod(pointerPath, 0o440);

    const generation = await readCurrentPostrustGeneration({
      tenantDirectory: directory,
      projectRef: PROJECT_REF,
      controlOwnerUid: currentUid(),
      runtimeOwnerUid: currentUid(),
      runtimeGroupGid: currentGid(),
      setControlOwnership: async () => {},
    });

    const canonicalRevision = postrustConfigRevision(PROJECT_REF, content);
    expect(generation.revision).toBe(canonicalRevision);
    expect(generation.pointerTarget).toBe(
      `${PROJECT_REF}_postrust.d/${revisionHex(canonicalRevision)}.conf`,
    );
    expect(generation.content).toBe(content);
    expect(await readFile(pointerPath, "utf8")).toBe(`${generation.pointerTarget}\n`);
    expect(await readFile(join(directory, generation.pointerTarget), "utf8")).toBe(content);
    expect((await lstat(join(directory, generation.pointerTarget))).mode & 0o7777).toBe(0o440);
  });

  test("rejects a generation whose content matches neither revision domain", async () => {
    const directory = await tenantDirectory();
    const activated = await activatePostrustGeneration({
      tenantDirectory: directory,
      projectRef: PROJECT_REF,
      content: "db-pool = 10\n",
      controlOwnerUid: currentUid(),
      runtimeGroupGid: currentGid(),
      setControlOwnership: async () => {},
    });
    await chmod(activated.layout.generationPath, 0o640);
    await writeFile(activated.layout.generationPath, "db-pool = 20\n");
    await chmod(activated.layout.generationPath, 0o440);

    await expect(validatePostrustGenerationTarget(
      directory,
      PROJECT_REF,
      activated.layout.pointerTarget,
      activated.ownership,
    )).rejects.toThrow("Postrust generation content does not match its filename");
  });
});
