import { describe, expect, test } from "bun:test";
import {
  formatBranchPreviewPrComment,
  parseGitRepositoryTarget,
  postBranchPreviewPrComment,
} from "../../src/services/git-pr-comment.service";

describe("Git PR preview comment publisher", () => {
  test("parses GitHub and GitLab HTTP/SSH repository URLs", () => {
    expect(parseGitRepositoryTarget("https://github.com/supacloud/demo-app.git")).toEqual({
      provider: "github",
      apiOrigin: "https://api.github.com",
      owner: "supacloud",
      repo: "demo-app",
    });

    expect(parseGitRepositoryTarget("git@gitlab.internal:platform/core/demo-app.git")).toEqual({
      provider: "gitlab",
      apiOrigin: "https://gitlab.internal",
      projectPath: "platform/core/demo-app",
    });

    expect(parseGitRepositoryTarget("not-a-git-url")).toBeNull();
  });

  test("formats deterministic markdown summary and posts to GitHub Issues API", async () => {
    const requests: Array<{ url: string; method?: string; headers: Record<string, string>; body: unknown }> = [];
    const result = await postBranchPreviewPrComment({
      gitUrl: "https://github.com/supacloud/demo-app.git",
      token: "ghp_test_token",
      prNumber: 42,
      comment: {
        parentRef: "proj_main",
        branchRef: "br_42",
        branchName: "preview-pr-42",
        prNumber: 42,
        gitBranch: "feat/orders",
        gitCommit: "abcdef1234567890",
        dataMode: "schema_only",
        cloneStrategy: "zfs_clone",
        apiUrl: "https://br_42.api.supacloud.local",
        studioUrl: "https://studio.supacloud.local/project/br_42",
        schemaDiff: {
          parent_ref: "proj_main",
          branch_ref: "br_42",
          added_tables: ["orders"],
          removed_tables: [],
          column_changes: [{ table: "users", column: "org_id", kind: "added", branch_type: "uuid" }],
          policy_changes: [{ table: "orders", policy: "orders_read", kind: "added", branch_cmd: "SELECT" }],
          pending_migrations_count: 1,
          safe_to_apply: true,
        },
        promotionPlan: {
          mode: "migrations",
          parent_ref: "proj_main",
          branch_ref: "br_42",
          safe_to_apply: true,
          plan_checksum: "a".repeat(64),
          pending: [
            { version: "2026120601", name: "add_orders", checksum: "b".repeat(64), statement_count: 2, destructive: false },
          ],
          applied: [],
          blocked: [],
          warnings: [],
          requires_destructive_confirmation: false,
          ignored_branch_data: true,
        },
      },
      fetchImpl: (async (input, init) => {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          headers[k] = v;
        });
        requests.push({
          url: String(input),
          method: init?.method,
          headers,
          body: JSON.parse(String(init?.body)),
        });
        return Response.json({ html_url: "https://github.com/supacloud/demo-app/pull/42#issuecomment-1" });
      }) as typeof fetch,
    });

    expect(result.provider).toBe("github");
    expect(result.comment_url).toBe("https://github.com/supacloud/demo-app/pull/42#issuecomment-1");
    expect(result.body).toContain("<!-- supacloud-preview-comment:br_42 -->");
    expect(result.body).toContain("https://br_42.api.supacloud.local");
    expect(result.body).toContain("Added tables: 1");
    expect(requests[0]!.url).toBe("https://api.github.com/repos/supacloud/demo-app/issues/42/comments");
    expect(requests[0]!.headers.authorization).toBe("Bearer ghp_test_token");
  });

  test("posts GitLab MR note with private-token header", async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const formatted = formatBranchPreviewPrComment({
      parentRef: "proj_main",
      branchRef: "br_7",
      branchName: "preview-pr-7",
      apiUrl: "https://br_7.api.local",
      studioUrl: "https://studio.local/project/br_7",
    });
    expect(formatted).toContain("preview-pr-7");

    const res = await postBranchPreviewPrComment({
      gitUrl: "https://gitlab.example.com/team/sub/app.git",
      token: "glpat_secret",
      prNumber: 7,
      comment: {
        parentRef: "proj_main",
        branchRef: "br_7",
        branchName: "preview-pr-7",
        apiUrl: "https://br_7.api.local",
        studioUrl: "https://studio.local/project/br_7",
      },
      fetchImpl: (async (input, init) => {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          headers[k] = v;
        });
        requests.push({ url: String(input), headers });
        return Response.json({ url: "https://gitlab.example.com/team/sub/app/-/merge_requests/7#note_9" });
      }) as typeof fetch,
    });

    expect(res.provider).toBe("gitlab");
    expect(requests[0]!.url).toBe(
      "https://gitlab.example.com/api/v4/projects/team%2Fsub%2Fapp/merge_requests/7/notes",
    );
    expect(requests[0]!.headers["private-token"]).toBe("glpat_secret");
  });
});
