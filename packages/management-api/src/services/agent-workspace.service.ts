import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadSandboxConfig } from "./agent-sandbox.service";

export interface AgentWorkspaceFileEdit {
  path: string;
  content: string;
}

export interface AgentWorkspaceFileEntry {
  path: string;
  size: number;
}

export interface ApplyWorkspaceEditsResult {
  projectRef: string;
  workspaceDir: string;
  filesWritten: string[];
  gitTreeSha: string;
  gitCommitSha?: string;
}

const MAX_LISTED_FILES = 250;
const MAX_FILE_BYTES = 256 * 1024;
const IGNORED_DIRS = new Set([".git", "node_modules", ".svelte-kit", "dist", "build", ".next", "coverage"]);

const SERVICE_ROLE_KEY_PATTERN =
  /\b(SUPABASE_SERVICE_ROLE_KEY|SERVICE_ROLE_KEY|VITE_SUPABASE_SERVICE_ROLE_KEY|NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY|PUBLIC_SUPABASE_SERVICE_ROLE_KEY|service_role)\b\s*[:=]\s*['"`]?[A-Za-z0-9._-]{16,}/i;

const SERVICE_ROLE_JWT_CLAIM_PATTERN = /"role"\s*:\s*"service_role"/i;

export function isValidProjectRef(ref: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{1,62}$/i.test(ref);
}

export function isSafeWorkspaceRelPath(relPath: string): boolean {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) {
    return false;
  }
  if (path.isAbsolute(relPath)) {
    return false;
  }
  const normalized = path.posix.normalize(relPath);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    return false;
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return false;
    if (seg === ".git" || seg === ".env" || seg.startsWith(".env.")) {
      return false;
    }
  }
  return true;
}

export function assertNoFrontendServiceRoleLeak(filePath: string, content: string): void {
  if (SERVICE_ROLE_KEY_PATTERN.test(content) || SERVICE_ROLE_JWT_CLAIM_PATTERN.test(content)) {
    throw new Error(
      `Refused write to ${filePath}: potential service_role secret exposure detected in workspace file`,
    );
  }
  const normalized = filePath.toLowerCase();
  const isClientFile =
    normalized.startsWith("src/") ||
    normalized.startsWith("app/") ||
    normalized.startsWith("pages/") ||
    normalized.startsWith("public/") ||
    normalized.includes("/client/");
  if (isClientFile && /(?:VITE_|NEXT_PUBLIC_|PUBLIC_)?(?:SUPABASE_)?SERVICE_ROLE_KEY\b/i.test(content)) {
    throw new Error(
      `Refused write to ${filePath}: client-side files must never reference service_role keys`,
    );
  }
}

export function resolveAgentWorkspaceDir(projectRef: string, workspacesRoot?: string): string {
  if (!isValidProjectRef(projectRef)) {
    throw new Error(`Invalid project ref for agent workspace: ${projectRef}`);
  }
  const root = path.resolve(workspacesRoot ?? loadSandboxConfig().workspacesRoot);
  const target = path.resolve(root, projectRef);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Workspace path escapes configured root: ${projectRef}`);
  }
  return target;
}

function runGit(workspaceDir: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd: workspaceDir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "SupaCloud Workbench",
      GIT_AUTHOR_EMAIL: "workbench@supacloud.local",
      GIT_COMMITTER_NAME: "SupaCloud Workbench",
      GIT_COMMITTER_EMAIL: "workbench@supacloud.local",
    },
  });
  if (res.error) {
    throw new Error(`git ${args.join(" ")} failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderr = (res.stderr || "").trim();
    throw new Error(`git ${args.join(" ")} exited with ${res.status}${stderr ? `: ${stderr}` : ""}`);
  }
  return (res.stdout || "").trim();
}

export async function ensureAgentWorkspace(
  projectRef: string,
  workspacesRoot?: string,
): Promise<string> {
  const workspaceDir = resolveAgentWorkspaceDir(projectRef, workspacesRoot);
  await mkdir(workspaceDir, { recursive: true });

  const gitDir = path.join(workspaceDir, ".git");
  let hasGit = false;
  try {
    const st = await stat(gitDir);
    hasGit = st.isDirectory();
  } catch {
    hasGit = false;
  }

  if (!hasGit) {
    runGit(workspaceDir, ["init", "-q"]);
    const readmePath = path.join(workspaceDir, "README.md");
    try {
      await stat(readmePath);
    } catch {
      await writeFile(
        readmePath,
        `# ${projectRef} Workbench Workspace\n\nManaged by SupaCloud AI Workbench.\n`,
        "utf8",
      );
    }
    runGit(workspaceDir, ["add", "-A"]);
    runGit(workspaceDir, ["commit", "--allow-empty", "-m", "chore: init workbench workspace"]);
  }

  return workspaceDir;
}

export async function captureAgentWorkspaceGitTree(
  projectRef: string,
  workspacesRoot?: string,
): Promise<{ workspaceDir: string; gitTreeSha: string; gitCommitSha: string }> {
  const workspaceDir = await ensureAgentWorkspace(projectRef, workspacesRoot);
  runGit(workspaceDir, ["add", "-A"]);
  const gitTreeSha = runGit(workspaceDir, ["write-tree"]);
  const statusOut = runGit(workspaceDir, ["status", "--porcelain"]);
  if (statusOut.length > 0) {
    runGit(workspaceDir, ["commit", "-m", "chore(workbench): snapshot workspace state"]);
  }
  const gitCommitSha = runGit(workspaceDir, ["rev-parse", "HEAD"]);
  return { workspaceDir, gitTreeSha, gitCommitSha };
}

export async function restoreAgentWorkspaceGitTree(
  projectRef: string,
  gitTreeSha: string,
  workspacesRoot?: string,
): Promise<{ workspaceDir: string; gitTreeSha: string }> {
  if (!/^[a-f0-9]{7,64}$/i.test(gitTreeSha)) {
    throw new Error(`Invalid git tree SHA: ${gitTreeSha}`);
  }
  const workspaceDir = await ensureAgentWorkspace(projectRef, workspacesRoot);
  runGit(workspaceDir, ["read-tree", "--reset", "-u", gitTreeSha]);
  runGit(workspaceDir, ["clean", "-fd", "-q"]);
  const restoredTreeSha = runGit(workspaceDir, ["write-tree"]);
  return { workspaceDir, gitTreeSha: restoredTreeSha };
}

export async function listAgentWorkspaceFiles(
  projectRef: string,
  workspacesRoot?: string,
): Promise<{ workspaceDir: string; files: AgentWorkspaceFileEntry[] }> {
  const workspaceDir = await ensureAgentWorkspace(projectRef, workspacesRoot);
  const files: AgentWorkspaceFileEntry[] = [];

  async function walk(relDir: string): Promise<void> {
    if (files.length >= MAX_LISTED_FILES) return;
    const absDir = relDir ? path.join(workspaceDir, relDir) : workspaceDir;
    const entries = await readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_LISTED_FILES) return;
      if (IGNORED_DIRS.has(entry.name) || entry.name === ".env" || entry.name.startsWith(".env.")) {
        continue;
      }
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(rel);
      } else if (entry.isFile()) {
        const st = await stat(path.join(workspaceDir, rel));
        files.push({ path: rel, size: st.size });
      }
    }
  }

  await walk("");
  return { workspaceDir, files };
}

export async function readAgentWorkspaceFile(
  projectRef: string,
  relPath: string,
  workspacesRoot?: string,
): Promise<{ path: string; content: string; size: number }> {
  if (!isSafeWorkspaceRelPath(relPath)) {
    throw new Error(`Unsafe workspace file path: ${relPath}`);
  }
  const workspaceDir = await ensureAgentWorkspace(projectRef, workspacesRoot);
  const normalized = path.posix.normalize(relPath);
  const absPath = path.resolve(workspaceDir, normalized);
  if (absPath !== workspaceDir && !absPath.startsWith(`${workspaceDir}${path.sep}`)) {
    throw new Error(`Path escapes workspace root: ${relPath}`);
  }
  const st = await stat(absPath);
  if (!st.isFile()) {
    throw new Error(`Not a file: ${normalized}`);
  }
  if (st.size > MAX_FILE_BYTES) {
    throw new Error(`File ${normalized} exceeds max readable size (${MAX_FILE_BYTES} bytes)`);
  }
  const content = await readFile(absPath, "utf8");
  return { path: normalized, content, size: st.size };
}

export async function applyAgentWorkspaceEdits(
  projectRef: string,
  edits: AgentWorkspaceFileEdit[],
  commitMessage = "chore(workbench): apply AI edits",
  workspacesRoot?: string,
): Promise<ApplyWorkspaceEditsResult> {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error("At least one file edit is required");
  }
  for (const edit of edits) {
    if (!isSafeWorkspaceRelPath(edit.path)) {
      throw new Error(`Unsafe workspace file path: ${edit.path}`);
    }
    assertNoFrontendServiceRoleLeak(edit.path, edit.content);
  }

  const workspaceDir = await ensureAgentWorkspace(projectRef, workspacesRoot);
  const filesWritten: string[] = [];

  for (const edit of edits) {
    const normalized = path.posix.normalize(edit.path);
    const absPath = path.resolve(workspaceDir, normalized);
    if (absPath !== workspaceDir && !absPath.startsWith(`${workspaceDir}${path.sep}`)) {
      throw new Error(`Path escapes workspace root: ${edit.path}`);
    }
    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, edit.content, "utf8");
    filesWritten.push(normalized);
  }

  runGit(workspaceDir, ["add", "-A"]);
  const gitTreeSha = runGit(workspaceDir, ["write-tree"]);
  const statusOut = runGit(workspaceDir, ["status", "--porcelain"]);
  if (statusOut.length > 0) {
    runGit(workspaceDir, ["commit", "-m", commitMessage]);
  }
  const gitCommitSha = runGit(workspaceDir, ["rev-parse", "HEAD"]);

  return {
    projectRef,
    workspaceDir,
    filesWritten,
    gitTreeSha,
    gitCommitSha,
  };
}
