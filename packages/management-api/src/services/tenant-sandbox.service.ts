import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import {
  executeInSandbox,
  inspectSandboxReadiness,
  type SandboxExecReceipt,
  type SandboxExecRequest,
  type SandboxReadinessReport,
} from "./agent-sandbox.service";
import { sanitizeStorageTarget } from "./document-render.service";
import { egressProxyService } from "./egress-proxy.service";
import type { ProjectEgressPolicy } from "../utils/egress-policy";
import { StorageService } from "./storage.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";

export const SANDBOX_LANGUAGES = ["python", "javascript", "typescript", "bash"] as const;
export type SandboxLanguage = (typeof SANDBOX_LANGUAGES)[number];

const DEFAULT_IMAGES: Record<SandboxLanguage, string> = {
  python: "python:3.12-alpine",
  javascript: "oven/bun:1-alpine",
  typescript: "oven/bun:1-alpine",
  bash: "alpine:3.20",
};

const ENTRYPOINT_FILENAMES: Record<SandboxLanguage, string> = {
  python: "main.py",
  javascript: "main.mjs",
  typescript: "main.ts",
  bash: "main.sh",
};

export interface SandboxInlineFile {
  path: string;
  content?: string;
  content_base64?: string;
}

export interface SandboxStorageInput {
  bucket: string;
  path: string;
  dest_path: string;
}

export interface SandboxStorageOutput {
  src_path: string;
  bucket: string;
  path: string;
  content_type?: string;
}

export interface TenantSandboxExecInput {
  language: SandboxLanguage;
  code: string;
  args?: string[];
  files?: SandboxInlineFile[];
  storage_inputs?: SandboxStorageInput[];
  storage_outputs?: SandboxStorageOutput[];
  env?: Record<string, string>;
  allow_egress?: boolean;
  cpu_limit?: number;
  memory_mb?: number;
  timeout_ms?: number;
  image?: string;
}

export interface TenantSandboxExecutionRecord {
  id: string;
  project_ref: string;
  language: SandboxLanguage;
  status: "succeeded" | "failed" | "timed_out";
  exit_code: number;
  timed_out: boolean;
  duration_ms: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  isolation_backend: string;
  isolation_level: string;
  network_mode: "none" | "egress";
  uploaded_outputs: Array<{ src_path: string; bucket: string; path: string; size_bytes: number }>;
  created_at: string;
}

export interface TenantSandboxDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  getEgressPolicy?: (ref: string) => Promise<ProjectEgressPolicy>;
  readinessInspector?: (options?: { env?: NodeJS.ProcessEnv }) => Promise<SandboxReadinessReport>;
  executor?: (
    request: SandboxExecRequest,
    options?: { env?: NodeJS.ProcessEnv },
  ) => Promise<SandboxExecReceipt>;
  downloadStorage?: (projectRef: string, bucket: string, path: string) => Promise<Uint8Array>;
  uploadStorage?: (
    projectRef: string,
    bucket: string,
    path: string,
    data: Uint8Array,
    contentType: string,
  ) => Promise<boolean>;
  now?: () => number;
}

function validateSafeRelativePath(rawPath: string, label: string): string {
  const cleaned = rawPath.trim().replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\0")) {
    throw new ValidationError(`Invalid ${label} path`);
  }
  const normalized = normalize(cleaned);
  if (
    isAbsolute(normalized)
    || normalized === ".."
    || normalized.startsWith("../")
    || normalized.startsWith("..\\")
    || normalized.includes("/../")
  ) {
    throw new ValidationError(`${label} path escapes sandbox workspace: '${rawPath}'`);
  }
  return normalized;
}

function buildLanguageArgv(
  language: SandboxLanguage,
  entrypoint: string,
  extraArgs: readonly string[],
): string[] {
  const safeArgs = extraArgs.slice(0, 16);
  switch (language) {
    case "python":
      return ["python3", entrypoint, ...safeArgs];
    case "javascript":
    case "typescript":
      return ["bun", "run", entrypoint, ...safeArgs];
    case "bash":
      return ["sh", entrypoint, ...safeArgs];
  }
}

export class TenantSandboxService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: TenantSandboxDependencies;

  constructor(deps: TenantSandboxDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_sandbox_executions (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        language text NOT NULL,
        status text NOT NULL,
        exit_code integer NOT NULL,
        timed_out boolean NOT NULL DEFAULT false,
        duration_ms integer NOT NULL,
        stdout text NOT NULL DEFAULT '',
        stderr text NOT NULL DEFAULT '',
        truncated boolean NOT NULL DEFAULT false,
        isolation_backend text NOT NULL,
        isolation_level text NOT NULL,
        network_mode text NOT NULL,
        uploaded_outputs jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS idx_project_sandbox_exec_lookup
        ON project_sandbox_executions (project_ref, created_at DESC);
    `).then(() => undefined).catch((err: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw err;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  async getStatus(projectRef: string): Promise<{
    project_ref: string;
    languages: readonly SandboxLanguage[];
    readiness: SandboxReadinessReport;
  }> {
    await this.getProjectOrThrow(projectRef);
    const inspector = this.deps.readinessInspector ?? inspectSandboxReadiness;
    const readiness = await inspector({ env: process.env });
    return {
      project_ref: projectRef,
      languages: SANDBOX_LANGUAGES,
      readiness,
    };
  }

  private async defaultDownloadStorage(
    projectRef: string,
    bucket: string,
    objectPath: string,
  ): Promise<Uint8Array> {
    const target = sanitizeStorageTarget(bucket, objectPath);
    const response = await StorageService.getDownloadResponse(projectRef, target.bucket, target.path);
    if (!response || !response.ok) {
      throw new NotFoundError("Storage object", `${target.bucket}/${target.path}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  private async defaultUploadStorage(
    projectRef: string,
    bucket: string,
    objectPath: string,
    data: Uint8Array,
    contentType: string,
  ): Promise<boolean> {
    const target = sanitizeStorageTarget(bucket, objectPath);
    return await StorageService.uploadFile(
      projectRef,
      target.bucket,
      target.path,
      Buffer.from(data),
      contentType,
    );
  }

  async execute(projectRef: string, input: TenantSandboxExecInput): Promise<TenantSandboxExecutionRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();

    if (!SANDBOX_LANGUAGES.includes(input.language)) {
      throw new ValidationError(`Unsupported sandbox language '${input.language}'`);
    }
    if (!input.code || typeof input.code !== "string") {
      throw new ValidationError("Sandbox execution requires non-empty code");
    }

    if (input.allow_egress) {
      const policy = this.deps.getEgressPolicy
        ? await this.deps.getEgressPolicy(projectRef)
        : await egressProxyService.getPolicy(projectRef);
      if (!policy.enabled || (policy.mode === "allowlist" && policy.allowed_domains.length === 0)) {
        throw new AppError(
          `Sandbox network egress blocked by project egress policy (mode=${policy.mode})`,
          403,
          "EGRESS_POLICY_DENIED",
        );
      }
    }

    const runRoot = await mkdtemp(join(tmpdir(), "supacloud-sandbox-"));
    const workspaceDir = join(runRoot, projectRef);
    await mkdir(workspaceDir, { recursive: true });

    try {
      // Stage inline files
      for (const file of input.files ?? []) {
        const rel = validateSafeRelativePath(file.path, "inline file");
        const dest = resolve(workspaceDir, rel);
        if (!dest.startsWith(`${workspaceDir}/`) && dest !== workspaceDir) {
          throw new ValidationError("Sandbox inline file escaped workspace");
        }
        await mkdir(dirname(dest), { recursive: true });
        if (file.content_base64 !== undefined) {
          await writeFile(dest, Buffer.from(file.content_base64, "base64"));
        } else {
          await writeFile(dest, file.content ?? "", "utf8");
        }
      }

      // Stage storage inputs
      const download = this.deps.downloadStorage ?? ((r, b, p) => this.defaultDownloadStorage(r, b, p));
      for (const item of input.storage_inputs ?? []) {
        const rel = validateSafeRelativePath(item.dest_path, "storage_inputs.dest_path");
        const dest = resolve(workspaceDir, rel);
        const bytes = await download(projectRef, item.bucket, item.path);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, bytes);
      }

      // Stage entrypoint code file last so it cannot be overwritten accidentally by data inputs
      const entrypoint = ENTRYPOINT_FILENAMES[input.language];
      await writeFile(join(workspaceDir, entrypoint), input.code, "utf8");

      const command = buildLanguageArgv(input.language, `/workspace/${entrypoint}`, input.args ?? []);
      const customImage = input.image?.trim() || DEFAULT_IMAGES[input.language];
      const execEnv: NodeJS.ProcessEnv = {
        ...process.env,
        SUPACLOUD_AGENT_WORKSPACES_ROOT: runRoot,
        SUPACLOUD_AGENT_SANDBOX_IMAGE: customImage,
        ...(input.allow_egress ? { SUPACLOUD_AGENT_SANDBOX_ALLOW_INSTALL_EGRESS: "1" } : {}),
      };

      const executor = this.deps.executor ?? executeInSandbox;
      const receipt = await executor(
        {
          projectRef,
          workspaceDir,
          command,
          allowEgress: Boolean(input.allow_egress),
          cpuLimit: input.cpu_limit,
          memoryMb: input.memory_mb,
          timeoutMs: input.timeout_ms,
          env: input.env,
        },
        { env: execEnv },
      );

      // Collect & upload declared storage outputs
      const uploadedOutputs: Array<{ src_path: string; bucket: string; path: string; size_bytes: number }> = [];
      const upload = this.deps.uploadStorage ?? ((r, b, p, d, ct) => this.defaultUploadStorage(r, b, p, d, ct));
      for (const out of input.storage_outputs ?? []) {
        const rel = validateSafeRelativePath(out.src_path, "storage_outputs.src_path");
        const abs = resolve(workspaceDir, rel);
        const stat = await lstat(abs).catch(() => null);
        if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
          throw new AppError(`Expected sandbox output file missing or unsafe: ${rel}`, 400, "SANDBOX_OUTPUT_MISSING");
        }
        const bytes = new Uint8Array(await readFile(abs));
        const ok = await upload(
          projectRef,
          out.bucket,
          out.path,
          bytes,
          out.content_type?.trim() || "application/octet-stream",
        );
        if (!ok) {
          throw new AppError(`Failed to persist sandbox output ${out.bucket}/${out.path}`, 502, "STORAGE_UPLOAD_FAILED");
        }
        uploadedOutputs.push({
          src_path: rel,
          bucket: out.bucket,
          path: out.path,
          size_bytes: bytes.byteLength,
        });
      }

      const id = randomUUID();
      const status: TenantSandboxExecutionRecord["status"] = receipt.timedOut
        ? "timed_out"
        : receipt.ok
          ? "succeeded"
          : "failed";
      const createdAt = new Date(this.deps.now ? this.deps.now() : Date.now()).toISOString();

      await this.db`
        INSERT INTO project_sandbox_executions (
          id, project_ref, language, status, exit_code, timed_out, duration_ms,
          stdout, stderr, truncated, isolation_backend, isolation_level, network_mode,
          uploaded_outputs, created_at
        )
        VALUES (
          ${id}, ${projectRef}, ${input.language}, ${status}, ${receipt.exitCode},
          ${receipt.timedOut}, ${receipt.durationMs}, ${receipt.stdout}, ${receipt.stderr},
          ${receipt.truncated}, ${receipt.isolationBackend}, ${receipt.isolationLevel},
          ${receipt.networkMode}, ${JSON.stringify(uploadedOutputs)}::text::jsonb, ${createdAt}::timestamptz
        )
      `;

      return {
        id,
        project_ref: projectRef,
        language: input.language,
        status,
        exit_code: receipt.exitCode,
        timed_out: receipt.timedOut,
        duration_ms: receipt.durationMs,
        stdout: receipt.stdout,
        stderr: receipt.stderr,
        truncated: receipt.truncated,
        isolation_backend: receipt.isolationBackend,
        isolation_level: receipt.isolationLevel,
        network_mode: receipt.networkMode,
        uploaded_outputs: uploadedOutputs,
        created_at: createdAt,
      };
    } finally {
      await rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async listExecutions(projectRef: string, limit = 30): Promise<TenantSandboxExecutionRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = await this.db`
      SELECT *
      FROM project_sandbox_executions
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      language: String(row["language"]) as SandboxLanguage,
      status: String(row["status"]) as TenantSandboxExecutionRecord["status"],
      exit_code: Number(row["exit_code"] ?? 0),
      timed_out: Boolean(row["timed_out"]),
      duration_ms: Number(row["duration_ms"] ?? 0),
      stdout: String(row["stdout"] ?? ""),
      stderr: String(row["stderr"] ?? ""),
      truncated: Boolean(row["truncated"]),
      isolation_backend: String(row["isolation_backend"] ?? "unknown"),
      isolation_level: String(row["isolation_level"] ?? "unknown"),
      network_mode: (row["network_mode"] === "egress" ? "egress" : "none"),
      uploaded_outputs: (row["uploaded_outputs"] as TenantSandboxExecutionRecord["uploaded_outputs"]) ?? [],
      created_at: new Date((row["created_at"] as string | number | Date) ?? Date.now()).toISOString(),
    }));
  }

  async getExecution(projectRef: string, executionId: string): Promise<TenantSandboxExecutionRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT *
      FROM project_sandbox_executions
      WHERE project_ref = ${projectRef} AND id = ${executionId}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("Sandbox execution", executionId);
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      language: String(row["language"]) as SandboxLanguage,
      status: String(row["status"]) as TenantSandboxExecutionRecord["status"],
      exit_code: Number(row["exit_code"] ?? 0),
      timed_out: Boolean(row["timed_out"]),
      duration_ms: Number(row["duration_ms"] ?? 0),
      stdout: String(row["stdout"] ?? ""),
      stderr: String(row["stderr"] ?? ""),
      truncated: Boolean(row["truncated"]),
      isolation_backend: String(row["isolation_backend"] ?? "unknown"),
      isolation_level: String(row["isolation_level"] ?? "unknown"),
      network_mode: (row["network_mode"] === "egress" ? "egress" : "none"),
      uploaded_outputs: (row["uploaded_outputs"] as TenantSandboxExecutionRecord["uploaded_outputs"]) ?? [],
      created_at: new Date((row["created_at"] as string | number | Date) ?? Date.now()).toISOString(),
    };
  }
}

export const tenantSandboxService = new TenantSandboxService();
