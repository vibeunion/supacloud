import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  canonicalPostrustConfig,
  interimPostrustConfigRevision,
  postrustConfigRevision,
  revisionHex,
} from "./runtime-revision";

const PROJECT_REF_PATTERN = /^[a-z0-9-]{1,64}$/;
const GENERATION_TARGET_PATTERN = /^([a-z0-9-]{1,64})_postrust\.d\/([a-f0-9]{64})\.conf$/;
const MANAGED_POSTRUST_CONFIG_PREFIX = "# Managed by SupaCloud Management API.";

export interface PostrustGenerationLayout {
  generationDirectory: string;
  generationPath: string;
  pointerPath: string;
  pointerTarget: string;
}

export interface ActivatePostrustGenerationRequest {
  tenantDirectory: string;
  projectRef: string;
  content: string;
  expectedPreviousPointerTarget?: string | null;
  controlOwnerUid: number;
  runtimeGroupGid: number;
  setControlOwnership: (path: string) => Promise<void>;
}

export interface ActivatedPostrustGeneration {
  revision: string;
  layout: PostrustGenerationLayout;
  previousPointerTarget: string | null;
  ownership: PostrustControlOwnership;
}

export interface PostrustControlOwnership {
  controlOwnerUid: number;
  runtimeGroupGid: number;
}

export interface RemovePostrustPointerRequest {
  layout: PostrustGenerationLayout;
  projectRef: string;
  expectedPointerTarget: string;
  ownership: PostrustControlOwnership;
}

export interface ReadCurrentPostrustGenerationRequest {
  tenantDirectory: string;
  projectRef: string;
  controlOwnerUid: number;
  runtimeOwnerUid: number;
  runtimeGroupGid: number;
  setControlOwnership: (path: string) => Promise<void>;
}

function assertProjectRef(projectRef: string): void {
  if (!PROJECT_REF_PATTERN.test(projectRef)) {
    throw new Error("Invalid Postrust project reference");
  }
}

export function postrustGenerationLayout(
  tenantDirectory: string,
  projectRef: string,
  revision: string,
): PostrustGenerationLayout {
  assertProjectRef(projectRef);
  const digest = revisionHex(revision);
  const generationDirectory = join(tenantDirectory, `${projectRef}_postrust.d`);
  const pointerTarget = `${projectRef}_postrust.d/${digest}.conf`;
  return {
    generationDirectory,
    generationPath: join(generationDirectory, `${digest}.conf`),
    pointerPath: join(tenantDirectory, `${projectRef}_postrust.current`),
    pointerTarget,
  };
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

async function syncPath(path: string): Promise<void> {
  const file = await open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

function assertControlMetadata(
  metadata: Awaited<ReturnType<typeof lstat>>,
  mode: number,
  ownership: PostrustControlOwnership,
  label: string,
): void {
  if (!metadata.isFile() || metadata.isSymbolicLink()
    || metadata.nlink !== 1
    || metadata.uid !== ownership.controlOwnerUid
    || metadata.gid !== ownership.runtimeGroupGid
    || (Number(metadata.mode) & 0o7777) !== mode) {
    throw new Error(`${label} has unsafe metadata`);
  }
}

function assertControlDirectoryMetadata(
  metadata: Awaited<ReturnType<typeof lstat>>,
  ownership: PostrustControlOwnership,
): void {
  if (!metadata.isDirectory() || metadata.isSymbolicLink()
    || metadata.uid !== ownership.controlOwnerUid
    || metadata.gid !== ownership.runtimeGroupGid
    || (Number(metadata.mode) & 0o7777) !== 0o750) {
    throw new Error("Postrust generation directory has unsafe metadata");
  }
}

async function assertImmutableGeneration(
  path: string,
  expectedContent: string,
  ownership: PostrustControlOwnership,
): Promise<void> {
  const [metadata, content] = await Promise.all([lstat(path), readFile(path, "utf8")]);
  assertControlMetadata(metadata, 0o440, ownership, "Existing Postrust generation");
  if (content !== expectedContent) {
    throw new Error("Existing Postrust generation does not match its revision");
  }
}

function assertLegacyGenerationMetadata(
  metadata: Awaited<ReturnType<typeof lstat>>,
  runtimeOwnerUid: number,
  runtimeGroupGid: number,
): void {
  if (!metadata.isFile() || metadata.isSymbolicLink()
    || metadata.nlink !== 1
    || metadata.uid !== runtimeOwnerUid
    || metadata.gid !== runtimeGroupGid
    || (Number(metadata.mode) & 0o7777) !== 0o600) {
    throw new Error("Legacy Postrust generation has unsafe metadata");
  }
}

async function createImmutableGeneration(
  layout: PostrustGenerationLayout,
  content: string,
  ownership: PostrustControlOwnership,
  setControlOwnership: (path: string) => Promise<void>,
): Promise<void> {
  const temporaryPath = join(
    layout.generationDirectory,
    `.${basename(layout.generationPath)}.${randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporaryPath, content, { encoding: "utf8", mode: 0o440, flag: "wx" });
    await chmod(temporaryPath, 0o440);
    await setControlOwnership(temporaryPath);
    await syncPath(temporaryPath);
    try {
      await link(temporaryPath, layout.generationPath);
      await syncPath(layout.generationDirectory);
    } catch (error: unknown) {
      if (!isAlreadyExists(error)) throw error;
      await assertImmutableGeneration(layout.generationPath, content, ownership);
    }
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

export function validatedPostrustPointerTarget(
  projectRef: string,
  pointerContent: string,
): string | null {
  if (!pointerContent.endsWith("\n") || pointerContent.endsWith("\n\n")) return null;
  const target = pointerContent.slice(0, -1);
  const match = target.match(GENERATION_TARGET_PATTERN);
  return match && match[1] === projectRef ? target : null;
}

function validRawPointerTarget(projectRef: string, pointerTarget: string): boolean {
  return validatedPostrustPointerTarget(projectRef, `${pointerTarget}\n`) === pointerTarget;
}

function generationRevision(
  projectRef: string,
  content: string,
  digest: string,
): string {
  const revision = postrustConfigRevision(projectRef, content);
  if (revision === `hmac-sha256:${digest}`) return revision;
  // Builds from the rename window wrote this domain before it was frozen.
  const interimRevision = interimPostrustConfigRevision(projectRef, content);
  if (interimRevision === `hmac-sha256:${digest}`) return interimRevision;
  throw new Error("Postrust generation content does not match its filename");
}

export async function validatePostrustGenerationTarget(
  tenantDirectory: string,
  projectRef: string,
  pointerTarget: string,
  ownership: PostrustControlOwnership,
): Promise<{ path: string; revision: string; modifiedAtMs: number }> {
  if (!validRawPointerTarget(projectRef, pointerTarget)) {
    throw new Error("Invalid Postrust generation pointer target");
  }
  const generationDirectory = resolve(tenantDirectory, `${projectRef}_postrust.d`);
  const generationPath = resolve(tenantDirectory, pointerTarget);
  const [directoryMetadata, generationMetadata, resolvedDirectory, resolvedPath] = await Promise.all([
    lstat(generationDirectory),
    lstat(generationPath),
    realpath(generationDirectory),
    realpath(generationPath),
  ]);
  assertControlDirectoryMetadata(directoryMetadata, ownership);
  assertControlMetadata(generationMetadata, 0o440, ownership, "Postrust generation");
  if (resolvedDirectory !== generationDirectory
    || resolvedPath !== generationPath
    || dirname(resolvedPath) !== resolvedDirectory) {
    throw new Error("Postrust generation escapes its trusted directory");
  }
  const digest = basename(resolvedPath).match(/^([a-f0-9]{64})\.conf$/)?.[1];
  if (!digest) throw new Error("Postrust generation filename is invalid");
  const revision = generationRevision(
    projectRef,
    await readFile(resolvedPath, "utf8"),
    digest,
  );
  return { path: resolvedPath, revision, modifiedAtMs: generationMetadata.mtimeMs };
}

export async function readPostrustPointerTarget(
  pointerPath: string,
  projectRef: string,
  ownership: PostrustControlOwnership,
): Promise<string | null> {
  try {
    const metadata = await lstat(pointerPath);
    assertControlMetadata(metadata, 0o440, ownership, "Postrust generation pointer");
    const target = validatedPostrustPointerTarget(projectRef, await readFile(pointerPath, "utf8"));
    if (!target) throw new Error("Postrust generation pointer has invalid content");
    return target;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function replacePostrustPointer(
  layout: PostrustGenerationLayout,
  pointerTarget: string,
  ownership: PostrustControlOwnership,
  setControlOwnership: (path: string) => Promise<void>,
): Promise<void> {
  if (!validRawPointerTarget(
    basename(layout.pointerPath).replace(/_postrust\.current$/, ""),
    pointerTarget,
  )) {
    throw new Error("Invalid Postrust generation pointer target");
  }
  const temporaryPath = `${layout.pointerPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${pointerTarget}\n`, {
      encoding: "utf8",
      mode: 0o440,
      flag: "wx",
    });
    await chmod(temporaryPath, 0o440);
    await setControlOwnership(temporaryPath);
    assertControlMetadata(
      await lstat(temporaryPath),
      0o440,
      ownership,
      "Postrust generation pointer",
    );
    await syncPath(temporaryPath);
    await rename(temporaryPath, layout.pointerPath);
    await syncPath(dirname(layout.pointerPath));
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

export async function removePostrustPointerIfCurrent(
  request: RemovePostrustPointerRequest,
): Promise<void> {
  const before = await lstat(request.layout.pointerPath);
  assertControlMetadata(before, 0o440, request.ownership, "Postrust generation pointer");
  const pointerTarget = validatedPostrustPointerTarget(
    request.projectRef,
    await readFile(request.layout.pointerPath, "utf8"),
  );
  if (pointerTarget !== request.expectedPointerTarget) {
    throw new Error("Postrust generation pointer changed before cleanup");
  }
  const after = await lstat(request.layout.pointerPath);
  assertControlMetadata(after, 0o440, request.ownership, "Postrust generation pointer");
  if (before.dev !== after.dev || before.ino !== after.ino) {
    throw new Error("Postrust generation pointer identity changed before cleanup");
  }
  await rm(request.layout.pointerPath);
  await syncPath(dirname(request.layout.pointerPath));
  try {
    await lstat(request.layout.pointerPath);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("Postrust generation pointer reappeared during cleanup");
}

async function migrateInterimGeneration(
  request: ReadCurrentPostrustGenerationRequest,
  pointerTarget: string,
  content: string,
  ownership: PostrustControlOwnership,
): Promise<{ content: string; pointerTarget: string; revision: string }> {
  await activatePostrustGeneration({
    tenantDirectory: request.tenantDirectory,
    projectRef: request.projectRef,
    content,
    expectedPreviousPointerTarget: pointerTarget,
    controlOwnerUid: request.controlOwnerUid,
    runtimeGroupGid: request.runtimeGroupGid,
    setControlOwnership: request.setControlOwnership,
  });
  const migratedPointerTarget = await readPostrustPointerTarget(
    join(request.tenantDirectory, `${request.projectRef}_postrust.current`),
    request.projectRef,
    ownership,
  );
  if (!migratedPointerTarget) {
    throw new Error(`Postrust generation is unavailable for ${request.projectRef}`);
  }
  const validated = await validatePostrustGenerationTarget(
    request.tenantDirectory,
    request.projectRef,
    migratedPointerTarget,
    ownership,
  );
  return {
    content: await readFile(validated.path, "utf8"),
    pointerTarget: migratedPointerTarget,
    revision: validated.revision,
  };
}

export async function readCurrentPostrustGeneration(
  request: ReadCurrentPostrustGenerationRequest,
): Promise<{ content: string; pointerTarget: string; revision: string }> {
  const pointerPath = join(request.tenantDirectory, `${request.projectRef}_postrust.current`);
  const ownership = {
    controlOwnerUid: request.controlOwnerUid,
    runtimeGroupGid: request.runtimeGroupGid,
  };
  const pointerTarget = await readPostrustPointerTarget(
    pointerPath,
    request.projectRef,
    ownership,
  );
  if (pointerTarget) {
    const validated = await validatePostrustGenerationTarget(
      request.tenantDirectory,
      request.projectRef,
      pointerTarget,
      ownership,
    );
    const content = await readFile(validated.path, "utf8");
    if (validated.revision !== postrustConfigRevision(request.projectRef, content)) {
      return migrateInterimGeneration(request, pointerTarget, content, ownership);
    }
    return {
      content,
      pointerTarget,
      revision: validated.revision,
    };
  }
  const legacyPath = join(request.tenantDirectory, `${request.projectRef}.conf`);
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(legacyPath);
  } catch (legacyError: unknown) {
    if (legacyError instanceof Error && "code" in legacyError && legacyError.code === "ENOENT") {
      throw new Error(`Postrust generation is unavailable for ${request.projectRef}`);
    }
    throw legacyError;
  }
  assertLegacyGenerationMetadata(metadata, request.runtimeOwnerUid, request.runtimeGroupGid);
  const legacyContent = await readFile(legacyPath, "utf8");
  if (!legacyContent.startsWith(MANAGED_POSTRUST_CONFIG_PREFIX)) {
    throw new Error(`Postrust generation is unavailable for ${request.projectRef}`);
  }
  await activatePostrustGeneration({
    tenantDirectory: request.tenantDirectory,
    projectRef: request.projectRef,
    content: legacyContent,
    controlOwnerUid: request.controlOwnerUid,
    runtimeGroupGid: request.runtimeGroupGid,
    setControlOwnership: request.setControlOwnership,
  });
  const activatedPointerTarget = await readPostrustPointerTarget(
    join(request.tenantDirectory, `${request.projectRef}_postrust.current`),
    request.projectRef,
    {
      controlOwnerUid: request.controlOwnerUid,
      runtimeGroupGid: request.runtimeGroupGid,
    },
  );
  if (!activatedPointerTarget) {
    throw new Error(`Postrust generation is unavailable for ${request.projectRef}`);
  }
  const validated = await validatePostrustGenerationTarget(
    request.tenantDirectory,
    request.projectRef,
    activatedPointerTarget,
    {
      controlOwnerUid: request.controlOwnerUid,
      runtimeGroupGid: request.runtimeGroupGid,
    },
  );
  return {
    content: await readFile(validated.path, "utf8"),
    pointerTarget: activatedPointerTarget,
    revision: validated.revision,
  };
}

async function restorePointerAfterActivationFailure(
  layout: PostrustGenerationLayout,
  previousPointerTarget: string | null,
  ownership: PostrustControlOwnership,
  setControlOwnership: (path: string) => Promise<void>,
): Promise<void> {
  if (previousPointerTarget) {
    await validatePostrustGenerationTarget(
      dirname(layout.pointerPath),
      basename(layout.pointerPath).replace(/_postrust\.current$/, ""),
      previousPointerTarget,
      ownership,
    );
    await replacePostrustPointer(
      layout,
      previousPointerTarget,
      ownership,
      setControlOwnership,
    );
    return;
  }
  await rm(layout.pointerPath, { force: true });
  await syncPath(dirname(layout.pointerPath));
}

export async function activatePostrustGeneration(
  request: ActivatePostrustGenerationRequest,
): Promise<ActivatedPostrustGeneration> {
  const canonicalContent = canonicalPostrustConfig(request.content);
  const revision = postrustConfigRevision(request.projectRef, canonicalContent);
  const layout = postrustGenerationLayout(
    request.tenantDirectory,
    request.projectRef,
    revision,
  );
  let directoryMetadata: Awaited<ReturnType<typeof lstat>>;
  try {
    directoryMetadata = await lstat(layout.generationDirectory);
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    await mkdir(layout.generationDirectory, { mode: 0o750 });
    await chmod(layout.generationDirectory, 0o750);
    await request.setControlOwnership(layout.generationDirectory);
    await syncPath(dirname(layout.generationDirectory));
    directoryMetadata = await lstat(layout.generationDirectory);
  }
  const ownership = {
    controlOwnerUid: request.controlOwnerUid,
    runtimeGroupGid: request.runtimeGroupGid,
  };
  assertControlDirectoryMetadata(directoryMetadata, ownership);
  const previousPointerTarget = await readPostrustPointerTarget(
    layout.pointerPath,
    request.projectRef,
    ownership,
  );
  if (request.expectedPreviousPointerTarget !== undefined
    && previousPointerTarget !== request.expectedPreviousPointerTarget) {
    throw new Error("Postrust generation changed before activation");
  }
  await createImmutableGeneration(
    layout,
    canonicalContent,
    ownership,
    request.setControlOwnership,
  );
  await assertImmutableGeneration(layout.generationPath, canonicalContent, ownership);
  try {
    await replacePostrustPointer(
      layout,
      layout.pointerTarget,
      ownership,
      request.setControlOwnership,
    );
  } catch (activationError: unknown) {
    try {
      await restorePointerAfterActivationFailure(
        layout,
        previousPointerTarget,
        ownership,
        request.setControlOwnership,
      );
    } catch (rollbackError: unknown) {
      throw new AggregateError(
        [activationError, rollbackError],
        "Postrust generation pointer activation and rollback both failed",
      );
    }
    throw activationError;
  }
  return { revision, layout, previousPointerTarget, ownership };
}
