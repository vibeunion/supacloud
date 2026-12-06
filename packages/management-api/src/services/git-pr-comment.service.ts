import type { BranchSchemaDiffReport } from "./branch.service";
import type { BranchMigrationPromotionPlan } from "./migration-promotion";

export type GitCommentProvider = "github" | "gitlab";

export type GitRepositoryTarget =
  | { provider: "github"; apiOrigin: string; owner: string; repo: string }
  | { provider: "gitlab"; apiOrigin: string; projectPath: string };

export interface FormatPrCommentInput {
  parentRef: string;
  branchRef: string;
  branchName: string;
  prNumber?: number;
  gitBranch?: string;
  gitCommit?: string;
  dataMode?: string;
  cloneStrategy?: string;
  apiUrl: string;
  studioUrl: string;
  schemaDiff?: BranchSchemaDiffReport | null;
  promotionPlan?: BranchMigrationPromotionPlan | null;
}

export interface PostPrCommentResult {
  provider: GitCommentProvider;
  comment_url: string;
  body: string;
}

export function parseGitRepositoryTarget(gitUrl: string): GitRepositoryTarget | null {
  const raw = gitUrl.trim();
  if (!raw) return null;

  let url: URL;
  try {
    url = raw.startsWith("git@")
      ? (() => {
          const match = raw.match(/^git@([^:]+):(.+)$/);
          if (!match) throw new Error("invalid ssh git url");
          return new URL(`https://${match[1]}/${match[2]}`);
        })()
      : new URL(raw);
  } catch {
    return null;
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  const cleanPath = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  const parts = cleanPath.split("/").filter(Boolean);
  if (parts.length < 2) return null;

  if (host === "github.com") {
    return {
      provider: "github",
      apiOrigin: "https://api.github.com",
      owner: parts[0]!,
      repo: parts[1]!,
    };
  }

  return {
    provider: "gitlab",
    apiOrigin: `${url.protocol}//${url.host}`,
    projectPath: parts.join("/"),
  };
}

export function formatBranchPreviewPrComment(input: FormatPrCommentInput): string {
  const lines: string[] = [
    `<!-- supacloud-preview-comment:${input.branchRef} -->`,
    `### SupaCloud Preview Environment: \`${input.branchName}\``,
    "",
    `- **Branch Ref**: \`${input.branchRef}\` (parent: \`${input.parentRef}\`)`,
    `- **Clone Mode**: \`${input.dataMode || "schema_only"}\` · **Strategy**: \`${input.cloneStrategy || "auto"}\``,
    `- **API URL**: ${input.apiUrl}`,
    `- **Studio URL**: ${input.studioUrl}`,
  ];

  if (input.gitBranch || input.gitCommit) {
    lines.push(
      `- **Git**: \`${input.gitBranch || ""}\`${input.gitCommit ? ` @ \`${input.gitCommit.slice(0, 8)}\`` : ""}`,
    );
  }

  if (input.schemaDiff) {
    lines.push(
      "",
      "#### Schema & RLS Diff",
      `- Added tables: ${input.schemaDiff.added_tables.length} | Removed tables: ${input.schemaDiff.removed_tables.length}`,
      `- Column changes: ${input.schemaDiff.column_changes.length} | RLS policy changes: ${input.schemaDiff.policy_changes.length}`,
    );
  }

  if (input.promotionPlan) {
    lines.push(
      "",
      "#### Migration Promotion Readiness",
      `- Pending migrations: ${input.promotionPlan.pending.length} | Blocked: ${input.promotionPlan.blocked.length} | Safe to apply: ${input.promotionPlan.safe_to_apply ? "yes" : "no"}`,
    );
    if (input.promotionPlan.requires_destructive_confirmation) {
      lines.push("", "> **Warning**: Destructive SQL detected — manual confirmation required before promotion.");
    }
  }

  return lines.join("\n");
}

export async function postBranchPreviewPrComment(input: {
  gitUrl: string;
  token: string;
  prNumber: number;
  comment: FormatPrCommentInput;
  fetchImpl?: typeof fetch;
}): Promise<PostPrCommentResult> {
  const target = parseGitRepositoryTarget(input.gitUrl);
  if (!target) {
    throw new Error("Unsupported or invalid git_url for PR comment posting");
  }
  if (!input.token.trim()) {
    throw new Error("Git API token is required to post PR preview comments");
  }
  if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0) {
    throw new Error("A positive pr_number is required");
  }

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const body = formatBranchPreviewPrComment(input.comment);

  if (target.provider === "github") {
    const endpoint = `${target.apiOrigin}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/issues/${input.prNumber}/comments`;
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${input.token.trim()}`,
        "content-type": "application/json",
        "user-agent": "SupaCloud-Preview-Bot",
      },
      body: JSON.stringify({ body }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`GitHub PR comment failed (${res.status})`);
    }
    const payload = (await res.json().catch(() => ({}))) as { html_url?: string; url?: string };
    return {
      provider: "github",
      comment_url: payload.html_url || payload.url || endpoint,
      body,
    };
  }

  const encodedProject = encodeURIComponent(target.projectPath);
  const endpoint = `${target.apiOrigin}/api/v4/projects/${encodedProject}/merge_requests/${input.prNumber}/notes`;
  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      "private-token": input.token.trim(),
      "content-type": "application/json",
    },
    body: JSON.stringify({ body }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`GitLab MR comment failed (${res.status})`);
  }
  const payload = (await res.json().catch(() => ({}))) as { url?: string; id?: number };
  return {
    provider: "gitlab",
    comment_url: payload.url || endpoint,
    body,
  };
}
