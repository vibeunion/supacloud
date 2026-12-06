import { describe, expect, test } from "bun:test";
import {
  getBranchCloneCapabilities,
  planPullRequestBranchName,
  readAutoBranchingConfig,
  sanitizeAutoBranchingConfig,
  shouldAutoBranch,
} from "../../src/services/auto-branching.service";
import { computeBranchSchemaDiff } from "../../src/services/branch.service";

describe("Git PR auto-branching & schema diff", () => {
  test("reads defaults, redacts webhook secrets, and evaluates push/PR eligibility", () => {
    const defaults = readAutoBranchingConfig({});
    expect(defaults).toMatchObject({
      enabled: false,
      base_branch: "main",
      pr_previews_enabled: true,
      cleanup_on_pr_close: true,
      preview_data_mode: "schema_only",
      clone_strategy: "auto",
    });

    const configured = readAutoBranchingConfig({
      auto_branching: {
        enabled: true,
        git_url: "https://github.com/acme/app.git",
        base_branch: "main",
        branch_prefix: "preview-",
        exclude_patterns: ["dependabot/*"],
        pr_previews_enabled: true,
        cleanup_on_pr_close: true,
        preview_data_mode: "full_clone",
        clone_strategy: "zfs_clone",
        webhook_secret: "super-secret-hmac",
      },
    });

    const sanitized = sanitizeAutoBranchingConfig(configured);
    expect(sanitized.has_webhook_secret).toBe(true);
    expect("webhook_secret" in sanitized).toBe(false);

    expect(shouldAutoBranch(configured, "https://github.com/acme/app.git", "feat/login")).toBe(true);
    expect(shouldAutoBranch(configured, "https://github.com/acme/app.git", "main")).toBe(false);
    expect(shouldAutoBranch(configured, "https://github.com/acme/app.git", "dependabot/npm/vite")).toBe(false);
    expect(planPullRequestBranchName(configured, 42)).toBe("preview-pr-42");

    expect(getBranchCloneCapabilities().pg_dump).toBe(true);
  });

  test("computeBranchSchemaDiff detects added tables, column changes, and RLS policy diffs", () => {
    const diff = computeBranchSchemaDiff(
      "proj-main",
      "proj-pr42",
      [
        { table_name: "orders", column_name: "id", data_type: "uuid", is_nullable: "NO" },
        { table_name: "orders", column_name: "amount", data_type: "integer", is_nullable: "NO" },
        { table_name: "legacy_logs", column_name: "id", data_type: "bigint", is_nullable: "NO" },
      ],
      [
        { table_name: "orders", column_name: "id", data_type: "uuid", is_nullable: "NO" },
        { table_name: "orders", column_name: "amount", data_type: "bigint", is_nullable: "YES" },
        { table_name: "orders", column_name: "currency", data_type: "text", is_nullable: "NO" },
        { table_name: "invoices", column_name: "id", data_type: "uuid", is_nullable: "NO" },
      ],
      [
        { tablename: "orders", policyname: "orders_read", cmd: "SELECT", qual: "(user_id = auth.uid())", with_check: null },
      ],
      [
        { tablename: "orders", policyname: "orders_read", cmd: "SELECT", qual: "(org_id = auth.jwt()->>'org_id')", with_check: null },
        { tablename: "invoices", policyname: "invoices_read", cmd: "SELECT", qual: "true", with_check: null },
      ],
      { pending_migrations_count: 2, safe_to_apply: true },
    );

    expect(diff.added_tables).toEqual(["invoices"]);
    expect(diff.removed_tables).toEqual(["legacy_logs"]);
    expect(diff.column_changes).toEqual([
      { table: "orders", column: "amount", kind: "type_changed", parent_type: "integer", branch_type: "bigint?" },
      { table: "orders", column: "currency", kind: "added", branch_type: "text" },
    ]);
    expect(diff.policy_changes).toEqual([
      { table: "orders", policy: "orders_read", kind: "changed", parent_cmd: "SELECT", branch_cmd: "SELECT" },
      { table: "invoices", policy: "invoices_read", kind: "added", branch_cmd: "SELECT" },
    ]);
    expect(diff.pending_migrations_count).toBe(2);
    expect(diff.safe_to_apply).toBe(true);
  });
});
