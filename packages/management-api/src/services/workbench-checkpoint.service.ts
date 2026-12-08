export type WorkbenchCheckpointStatus = "active" | "superseded" | "rolled_back";

export interface WorkbenchCheckpointRecord {
  readonly id: string;
  readonly projectRef: string;
  readonly label: string;
  readonly turnId?: string;
  readonly gitTreeSha: string;
  readonly gitCommitSha?: string;
  readonly dbBranchRef: string | null;
  readonly dbCloneStrategy?: string;
  readonly previewUrl: string | null;
  readonly filesChanged: string[];
  readonly createdAt: string;
  readonly status: WorkbenchCheckpointStatus;
}

export interface CreateWorkbenchCheckpointInput {
  readonly projectRef: string;
  readonly label: string;
  readonly turnId?: string;
  readonly gitTreeSha: string;
  readonly gitCommitSha?: string;
  readonly filesChanged?: readonly string[];
  readonly previewUrl?: string | null;
  readonly captureDbBranch?: boolean;
}

export interface RollbackWorkbenchCheckpointResult {
  readonly ok: true;
  readonly projectRef: string;
  readonly rolledBackTo: WorkbenchCheckpointRecord;
  readonly safetyCheckpoint: WorkbenchCheckpointRecord | null;
  readonly activeDbBranchRef: string | null;
  readonly activePreviewUrl: string | null;
}

export interface WorkbenchCheckpointStore {
  list(projectRef: string): Promise<WorkbenchCheckpointRecord[]>;
  save(projectRef: string, records: WorkbenchCheckpointRecord[]): Promise<void>;
}

export class InMemoryWorkbenchCheckpointStore implements WorkbenchCheckpointStore {
  private readonly recordsByProject = new Map<string, WorkbenchCheckpointRecord[]>();

  async list(projectRef: string): Promise<WorkbenchCheckpointRecord[]> {
    return [...(this.recordsByProject.get(projectRef) ?? [])];
  }

  async save(projectRef: string, records: WorkbenchCheckpointRecord[]): Promise<void> {
    this.recordsByProject.set(projectRef, [...records]);
  }
}

export class ProjectConfigWorkbenchCheckpointStore implements WorkbenchCheckpointStore {
  async list(projectRef: string): Promise<WorkbenchCheckpointRecord[]> {
    const [{ projectRepository }, { normalizeProjectConfig }] = await Promise.all([
      import("../repositories"),
      import("../utils/project-config"),
    ]);
    const project = await projectRepository.findByRef(projectRef);
    if (!project) return [];
    const cfg = normalizeProjectConfig(project.config);
    const raw = cfg["workbench_checkpoints"];
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (item): item is WorkbenchCheckpointRecord =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as WorkbenchCheckpointRecord).id === "string" &&
        typeof (item as WorkbenchCheckpointRecord).gitTreeSha === "string",
    );
  }

  async save(projectRef: string, records: WorkbenchCheckpointRecord[]): Promise<void> {
    const [{ projectRepository }, { mergeProjectConfig }] = await Promise.all([
      import("../repositories"),
      import("../utils/project-config"),
    ]);
    const project = await projectRepository.findByRef(projectRef);
    if (!project) {
      throw new Error(`Project ${projectRef} not found while saving workbench checkpoints`);
    }
    const trimmed = records.slice(-50);
    await projectRepository.updateConfig(
      projectRef,
      mergeProjectConfig(project.config, {
        workbench_checkpoints: trimmed,
      }),
    );
  }
}

export type CreateCheckpointDbBranch = (input: {
  projectRef: string;
  checkpointId: string;
  label: string;
}) => Promise<{ branchRef: string; cloneStrategy?: string; previewUrl?: string | null }>;

export type RestoreCheckpointWorkspaceCode = (input: {
  projectRef: string;
  checkpoint: WorkbenchCheckpointRecord;
}) => Promise<void>;

const PROJECT_REF_RE = /^[A-Za-z0-9_-]{1,64}$/;
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/i;
const MAX_CHECKPOINTS_PER_PROJECT = 100;

export class WorkbenchCheckpointService {
  constructor(
    private readonly store: WorkbenchCheckpointStore = new InMemoryWorkbenchCheckpointStore(),
    private readonly deps: {
      createDbBranch?: CreateCheckpointDbBranch;
      restoreWorkspaceCode?: RestoreCheckpointWorkspaceCode;
    } = {},
  ) {}

  async list(projectRef: string): Promise<WorkbenchCheckpointRecord[]> {
    if (!PROJECT_REF_RE.test(projectRef)) {
      throw new Error("Invalid projectRef");
    }
    const items = await this.store.list(projectRef);
    return items.reverse();
  }

  async create(input: CreateWorkbenchCheckpointInput): Promise<WorkbenchCheckpointRecord> {
    if (!PROJECT_REF_RE.test(input.projectRef)) {
      throw new Error("Invalid projectRef");
    }
    if (!GIT_SHA_RE.test(input.gitTreeSha)) {
      throw new Error("git_tree_sha must be a 40-64 character hex SHA");
    }
    if (input.gitCommitSha !== undefined && !GIT_SHA_RE.test(input.gitCommitSha)) {
      throw new Error("git_commit_sha must be a 40-64 character hex SHA");
    }

    const id = `wcp_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
    const label = input.label.trim().slice(0, 120) || `Checkpoint ${id}`;

    let dbBranchRef: string | null = null;
    let dbCloneStrategy: string | undefined;
    let previewUrl: string | null = input.previewUrl ?? null;

    if (input.captureDbBranch && this.deps.createDbBranch) {
      const branch = await this.deps.createDbBranch({
        projectRef: input.projectRef,
        checkpointId: id,
        label,
      });
      dbBranchRef = branch.branchRef;
      dbCloneStrategy = branch.cloneStrategy;
      if (branch.previewUrl !== undefined && previewUrl === null) {
        previewUrl = branch.previewUrl;
      }
    }

    const existing = await this.store.list(input.projectRef);
    const updatedExisting = existing.map((item) =>
      item.status === "active" ? { ...item, status: "superseded" as const } : item,
    );

    const record: WorkbenchCheckpointRecord = {
      id,
      projectRef: input.projectRef,
      label,
      ...(input.turnId ? { turnId: input.turnId.trim().slice(0, 80) } : {}),
      gitTreeSha: input.gitTreeSha.toLowerCase(),
      ...(input.gitCommitSha ? { gitCommitSha: input.gitCommitSha.toLowerCase() } : {}),
      dbBranchRef,
      ...(dbCloneStrategy ? { dbCloneStrategy } : {}),
      previewUrl,
      filesChanged: (input.filesChanged ?? []).slice(0, 200),
      createdAt: new Date().toISOString(),
      status: "active",
    };

    const next = [...updatedExisting, record].slice(-MAX_CHECKPOINTS_PER_PROJECT);
    await this.store.save(input.projectRef, next);
    return record;
  }

  async rollback(input: {
    projectRef: string;
    checkpointId: string;
    createSafetyCheckpoint?: boolean;
  }): Promise<RollbackWorkbenchCheckpointResult> {
    if (!PROJECT_REF_RE.test(input.projectRef)) {
      throw new Error("Invalid projectRef");
    }
    const existing = await this.store.list(input.projectRef);
    const target = existing.find((item) => item.id === input.checkpointId && item.projectRef === input.projectRef);
    if (!target) {
      throw new Error(`Checkpoint not found: ${input.checkpointId}`);
    }

    let safetyCheckpoint: WorkbenchCheckpointRecord | null = null;
    const currentActive = existing.find((item) => item.status === "active");
    if (input.createSafetyCheckpoint !== false && currentActive && currentActive.id !== target.id) {
      safetyCheckpoint = {
        id: `wcp_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
        projectRef: input.projectRef,
        label: `pre-rollback:${target.id}`,
        gitTreeSha: currentActive.gitTreeSha,
        ...(currentActive.gitCommitSha ? { gitCommitSha: currentActive.gitCommitSha } : {}),
        dbBranchRef: currentActive.dbBranchRef,
        ...(currentActive.dbCloneStrategy ? { dbCloneStrategy: currentActive.dbCloneStrategy } : {}),
        previewUrl: currentActive.previewUrl,
        filesChanged: [],
        createdAt: new Date().toISOString(),
        status: "superseded",
      };
    }

    if (this.deps.restoreWorkspaceCode) {
      await this.deps.restoreWorkspaceCode({
        projectRef: input.projectRef,
        checkpoint: target,
      });
    }

    const updated = existing.map((item) => {
      if (item.id === target.id) return { ...item, status: "active" as const };
      if (item.status === "active") return { ...item, status: "rolled_back" as const };
      return item;
    });
    if (safetyCheckpoint) {
      updated.push(safetyCheckpoint);
    }

    await this.store.save(input.projectRef, updated.slice(-MAX_CHECKPOINTS_PER_PROJECT));
    const refreshedTarget = updated.find((item) => item.id === target.id)!;

    return {
      ok: true,
      projectRef: input.projectRef,
      rolledBackTo: refreshedTarget,
      safetyCheckpoint,
      activeDbBranchRef: refreshedTarget.dbBranchRef,
      activePreviewUrl: refreshedTarget.previewUrl,
    };
  }
}
