import { createHash } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { compileTraits, type TraitCompilation, type TraitRecord } from "./traits";

export interface IncrementalProgramSession extends AsyncDisposable {
  getProgram(): ts.Program;
  getTypeChecker(): ts.TypeChecker;
  update(
    rootNames: string[],
    changedPaths?: string[],
    virtualFiles?: ReadonlyMap<string, string>,
  ): Promise<ProgramUpdate>;
  getTraits(): readonly TraitRecord[];
  getDiagnostics(): Promise<readonly ts.Diagnostic[]>;
  emit(): Promise<ts.EmitOutput>;
  reset(): Promise<void>;
}
export interface ProgramUpdate { changedFiles: string[]; reusedFiles: string[]; program: ts.Program; }

interface IncrementalProgramSessionOptions {
  /** Server current directory. Defaults to the project root. */
  cwd?: string;
  /**
   * Compiler options used instead of tsconfig.json. The production type gate
   * passes the options it already merged so project settings cannot weaken it.
   */
  compilerOptions?: ts.CompilerOptions;
}

/** Retains native snapshots without Node-only synchronous transport or TS 6 objects. */
export function createIncrementalProgramSession(projectRoot: string): IncrementalProgramSession {
  return openIncrementalProgramSession(projectRoot);
}

function openIncrementalProgramSession(
  projectRoot: string,
  sessionOptions: IncrementalProgramSessionOptions = {},
): IncrementalProgramSession {
  const rootDir = resolve(projectRoot);
  const cwd = resolve(sessionOptions.cwd ?? rootDir);
  const fixedOptions = sessionOptions.compilerOptions
    ? canonicalizeOptions(sessionOptions.compilerOptions)
    : undefined;
  let api: ts.API | undefined;
  let diskSnapshot: ts.Snapshot | undefined;
  let overlaySnapshot: ts.Snapshot | undefined;
  let program: ts.Program | undefined;
  let syntheticProgramId: ts.SyntheticProjectId | undefined;
  let traits: TraitCompilation | undefined;
  let configuration = "";
  let diskRootSignature = "";
  let errors: readonly ts.Diagnostic[] = [];
  let diskVersions = new Map<string, string>();
  let versions = new Map<string, string>();
  let activeVirtualFiles = new Map<string, string>();
  const emitted = new Map<string, string>();
  let pending: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = pending.then(operation, operation);
    pending = result.catch(() => {});
    return result;
  };
  async function release(): Promise<void> {
    const oldOverlaySnapshot = overlaySnapshot;
    const oldDiskSnapshot = diskSnapshot;
    const oldApi = api;
    overlaySnapshot = undefined; diskSnapshot = undefined; api = undefined;
    program = undefined; syntheticProgramId = undefined; traits = undefined;
    diskVersions.clear(); versions.clear(); activeVirtualFiles.clear(); emitted.clear();
    configuration = ""; diskRootSignature = ""; errors = [];
    try { await oldOverlaySnapshot?.dispose(); }
    finally {
      try { await oldDiskSnapshot?.dispose(); }
      finally { await oldApi?.close(); }
    }
  }
  const session: IncrementalProgramSession = {
    getProgram() {
      if (!program) throw new Error("incremental TypeScript program has not been initialized");
      return program;
    },
    getTypeChecker() { return session.getProgram().getTypeChecker(); },
    // Omitted hints still notice edits: loaded files are hashed below.
    // Marking every root changed would drop the retained library ASTs.
    update(rootNames, changedPaths = [], virtualFiles) {
      return serialize(async () => {
        api ??= new ts.API({ cwd });
        const configPath = join(rootDir, "tsconfig.json");
        const config = fixedOptions
          ? { options: fixedOptions, errors: [], projectReferences: undefined }
          : existsSync(configPath) ? await api.parseConfigFile(configPath) : {
            options: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
              moduleResolution: ts.ModuleResolutionKind.Bundler, experimentalDecorators: true,
              allowJs: false, skipLibCheck: true }, errors: [], projectReferences: undefined,
          };
        const options = canonicalizeOptions(config.options);
        const nextVirtual = new Map<string, string>();
        if (virtualFiles) {
          for (const [rawPath, content] of virtualFiles.entries()) {
            nextVirtual.set(resolve(rootDir, rawPath), content);
          }
        }
        const roots = [...new Set(rootNames.map(path => resolve(rootDir, path)))].sort();
        const diskRoots = roots.filter(path => existsSync(path));
        const nextConfiguration = JSON.stringify([options, config.projectReferences, config.errors]);
        const nextDiskRootSignature = JSON.stringify(diskRoots);
        const configChanged = configuration !== nextConfiguration;
        const diskRootsChanged = diskRootSignature !== nextDiskRootSignature;

        const diskChanged = new Set(
          changedPaths
            .map(path => resolve(rootDir, path))
            .filter(path => existsSync(path) || diskVersions.has(path)),
        );
        for (const [path, previousDiskHash] of diskVersions) {
          if (version(path) !== previousDiskHash) diskChanged.add(path);
        }
        for (const path of diskRoots) {
          if (!diskVersions.has(path)) diskChanged.add(path);
        }

        const previousDiskSnapshot = diskSnapshot;
        const previousOverlaySnapshot = overlaySnapshot;
        let nextDiskSnapshot = diskSnapshot;
        let nextOverlaySnapshot: ts.Snapshot | undefined;
        let nextProgramId: ts.SyntheticProjectId | undefined = syntheticProgramId;
        try {
          if (!diskSnapshot || configChanged || !syntheticProgramId) {
            const created = await api.createSnapshot({
              createPrograms: [{ rootFiles: diskRoots, compilerOptions: options,
                options: { projectReferences: config.projectReferences, configFileParsingDiagnostics: config.errors } }],
            });
            nextDiskSnapshot = created;
            nextProgramId = created.operation.createdPrograms[0].id;
          } else if (diskChanged.size > 0 || diskRootsChanged) {
            const notifications: ts.FileNotifications = { changed: [], created: [], deleted: [] };
            for (const path of diskChanged) {
              if (!existsSync(path)) notifications.deleted!.push(path);
              else if (!diskVersions.has(path)) notifications.created!.push(path);
              else notifications.changed!.push(path);
            }
            nextDiskSnapshot = await diskSnapshot.update({
              fileNotifications: notifications,
              ...(diskRootsChanged
                ? {
                    reconfigurePrograms: [{
                      id: syntheticProgramId,
                      rootFiles: diskRoots,
                      compilerOptions: options,
                      options: { projectReferences: config.projectReferences, configFileParsingDiagnostics: config.errors },
                    }],
                  }
                : { ensurePrograms: [syntheticProgramId] }),
            });
          }

          if (!nextDiskSnapshot || !nextProgramId) {
            throw new Error("Updated TypeScript base snapshot is missing");
          }

          if (nextVirtual.size > 0) {
            const overlayRootsChanged = JSON.stringify(roots) !== nextDiskRootSignature;
            nextOverlaySnapshot = await nextDiskSnapshot.update({
              fileSystem: ts.createFileSystemLayer([...nextVirtual.entries()]),
              ...(overlayRootsChanged
                ? {
                    reconfigurePrograms: [{
                      id: nextProgramId,
                      rootFiles: roots,
                      compilerOptions: options,
                      options: { projectReferences: config.projectReferences, configFileParsingDiagnostics: config.errors },
                    }],
                  }
                : { ensurePrograms: [nextProgramId] }),
            });
          }

          const activeSnapshot = nextOverlaySnapshot ?? nextDiskSnapshot;
          const native = activeSnapshot.getProgram(nextProgramId);
          if (!native) throw new Error("Updated TypeScript program is missing");
          const loaded = await ts.Program.load(native, api);
          const changedFiles: string[] = [];
          const reusedFiles: string[] = [];
          const nextVersions = new Map<string, string>();
          const nextDiskVersions = new Map<string, string>();
          for (const source of loaded.getSourceFiles()) {
            const hash = digest(source.text);
            nextVersions.set(source.fileName, hash);
            if (!nextVirtual.has(source.fileName)) {
              nextDiskVersions.set(source.fileName, hash);
            } else if (existsSync(source.fileName)) {
              nextDiskVersions.set(source.fileName, version(source.fileName));
            }
            if (source.isDeclarationFile) continue;
            if (!configChanged && versions.get(source.fileName) === hash) reusedFiles.push(source.fileName);
            else changedFiles.push(source.fileName);
          }
          for (const source of program?.getSourceFiles() ?? []) {
            if (!source.isDeclarationFile && !nextVersions.has(source.fileName)) changedFiles.push(source.fileName);
          }
          const nextTraits = compileTraits(loaded, configChanged ? undefined : traits, new Set(changedFiles));
          diskSnapshot = nextDiskSnapshot;
          overlaySnapshot = nextOverlaySnapshot;
          program = loaded;
          syntheticProgramId = nextProgramId;
          diskVersions = nextDiskVersions;
          versions = nextVersions;
          traits = nextTraits;
          activeVirtualFiles = nextVirtual;
          configuration = nextConfiguration;
          diskRootSignature = nextDiskRootSignature;
          errors = ts.diagnostics(config.errors, nextVirtual);
          if (configChanged) emitted.clear();
          return { changedFiles, reusedFiles, program: loaded };
        } catch (error) {
          if (nextOverlaySnapshot && nextOverlaySnapshot !== previousOverlaySnapshot) {
            await nextOverlaySnapshot.dispose();
          }
          if (nextDiskSnapshot && nextDiskSnapshot !== previousDiskSnapshot) {
            await nextDiskSnapshot.dispose();
          }
          throw error;
        } finally {
          if (overlaySnapshot === nextOverlaySnapshot && previousOverlaySnapshot && previousOverlaySnapshot !== nextOverlaySnapshot) {
            await previousOverlaySnapshot.dispose();
          }
          if (diskSnapshot === nextDiskSnapshot && previousDiskSnapshot && previousDiskSnapshot !== nextDiskSnapshot) {
            await previousDiskSnapshot.dispose();
          }
        }
      });
    },
    getTraits() { return traits?.all ?? []; },
    getDiagnostics() {
      return serialize(async () => [
        ...errors,
        ...(program ? ts.diagnostics((await program.native.getSyntacticDiagnostics()), activeVirtualFiles) : []),
      ]);
    },
    emit() {
      return serialize(async () => {
        const result = await session.getProgram().native.emitToString();
        if (!result.emitSkipped) {
          for (const [fileName, file] of result.outputFiles) {
            const hash = digest(file.text);
            if (emitted.get(fileName) === hash) continue;
            mkdirSync(dirname(fileName), { recursive: true });
            writeFileSync(fileName, file.text);
            emitted.set(fileName, hash);
          }
        }
        return result;
      });
    },
    reset() { return serialize(release); },
    async [Symbol.asyncDispose]() { return (await session.reset()); },
  };
  return session;
}

/**
 * Analysis and the production type gate each need their own program, because the
 * gate forces strict options. A new server for every compile copies lib.dom.d.ts
 * again. Keep those two servers across back-to-back compiles, then shut them
 * down. A live server holds the process open, so a CLI child never exits and
 * the test's kill timer reports SIGTERM (143).
 */
interface RetainedSessionEntry {
  readonly key: string;
  readonly session: IncrementalProgramSession;
  readonly wrapper: IncrementalProgramSession;
  activeUses: number;
}

const retainedSessions = new Map<string, RetainedSessionEntry>();
const RETAINED_SESSION_LIMIT = 2;
const RETAINED_SESSION_IDLE_MS = 200;
let typeServerUsers = 0;
let closeGeneration = 0;
let idleClose: ReturnType<typeof setTimeout> | undefined;

async function trimIdleRetainedSessions(): Promise<void> {
  if (typeServerUsers > 0 || retainedSessions.size <= RETAINED_SESSION_LIMIT) return;
  for (const [key, entry] of [...retainedSessions.entries()]) {
    if (retainedSessions.size <= RETAINED_SESSION_LIMIT) break;
    if (entry.activeUses > 0) continue;
    retainedSessions.delete(key);
    await entry.session.reset();
  }
}

/** Holds retained servers for the whole compile, including work after the snapshot update. */
export async function retainTypeServers<T>(run: () => Promise<T>): Promise<T> {
  beginTypeServerUse();
  try {
    return await run();
  } finally {
    endTypeServerUse();
  }
}

function beginTypeServerUse(): void {
  typeServerUsers++;
  closeGeneration++;
  if (idleClose) {
    clearTimeout(idleClose);
    idleClose = undefined;
  }
}

function endTypeServerUse(): void {
  typeServerUsers = Math.max(0, typeServerUsers - 1);
  if (typeServerUsers > 0) return;
  void trimIdleRetainedSessions();
  const generation = closeGeneration;
  idleClose = setTimeout(() => {
    idleClose = undefined;
    if (generation !== closeGeneration || typeServerUsers > 0) return;
    void closeRetainedSessions(generation);
  }, RETAINED_SESSION_IDLE_MS);
}

async function closeRetainedSessions(generation: number): Promise<void> {
  for (const entry of [...retainedSessions.values()]) {
    if (generation !== closeGeneration || typeServerUsers > 0) return;
    if (entry.activeUses > 0) continue;
    await entry.session.reset();
  }
}

function trackRetainedSession(
  rawSession: IncrementalProgramSession,
  getEntry: () => RetainedSessionEntry,
): IncrementalProgramSession {
  const runTracked = async <T>(op: () => Promise<T>): Promise<T> => {
    const entry = getEntry();
    entry.activeUses++;
    try {
      return await op();
    } finally {
      entry.activeUses = Math.max(0, entry.activeUses - 1);
      if (entry.activeUses === 0) {
        void trimIdleRetainedSessions();
      }
    }
  };
  return {
    getProgram: () => rawSession.getProgram(),
    getTypeChecker: () => rawSession.getTypeChecker(),
    getTraits: () => rawSession.getTraits(),
    update: (rootNames, changedPaths, virtualFiles) =>
      retainTypeServers(() => runTracked(() => rawSession.update(rootNames, changedPaths, virtualFiles))),
    getDiagnostics: () => retainTypeServers(() => runTracked(() => rawSession.getDiagnostics())),
    emit: () => retainTypeServers(() => runTracked(() => rawSession.emit())),
    reset: () => rawSession.reset(),
    async [Symbol.asyncDispose]() { await rawSession[Symbol.asyncDispose](); },
  };
}

export async function acquireIncrementalProgramSession(
  projectRoot: string,
  identity: string,
  options?: IncrementalProgramSessionOptions,
): Promise<IncrementalProgramSession> {
  const root = resolve(projectRoot);
  const cwd = resolve(options?.cwd ?? root);
  const optionKey = options?.compilerOptions ? stableOptionsKey(options.compilerOptions) : "";
  const key = `${root}\0${cwd}\0${identity}\0${optionKey}`;
  const retained = retainedSessions.get(key);
  if (retained) {
    retainedSessions.delete(key);
    retainedSessions.set(key, retained);
    return retained.wrapper;
  }
  await trimIdleRetainedSessions();
  const rawSession = openIncrementalProgramSession(root, { ...options, cwd });
  const entry: RetainedSessionEntry = {
    key,
    session: rawSession,
    wrapper: trackRetainedSession(rawSession, () => entry),
    activeUses: 0,
  };
  retainedSessions.set(key, entry);
  return entry.wrapper;
}

function stableOptionsKey(options: ts.CompilerOptions): string {
  return JSON.stringify(canonicalizeOptions(options));
}
function canonicalizeOptions(options: ts.CompilerOptions): ts.CompilerOptions {
  return canonicalize(options) as ts.CompilerOptions;
}
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    if (source[key] !== undefined) result[key] = canonicalize(source[key]);
  }
  return result;
}
function digest(text: string): string { return createHash("sha256").update(text).digest("hex"); }
function version(path: string): string {
  try { return digest(readFileSync(path, "utf8")); } catch { return "missing"; }
}
