import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { auditRustRouteParity, axumPathToRegex } from "./check_rust_route_parity";

function withTempWorkspace(fn: (root: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "supacloud-route-parity-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("check_rust_route_parity", () => {
  test("axumPathToRegex matches single-segment and wildcard Axum 0.8 paths", () => {
    const item = axumPathToRegex("/v1/projects/{project_ref}/notebooks/{id}");
    expect(item.test("/v1/projects/PARAM/notebooks/PARAM")).toBe(true);
    expect(item.test("/v1/projects/PARAM/notebooks/PARAM/extra")).toBe(false);

    const wild = axumPathToRegex("/v1/storage/{project_ref}/transform/{*rest}");
    expect(wild.test("/v1/storage/PARAM/transform/pdf/page/1")).toBe(true);
  });

  test("detects 404 missing routes and 405 method mismatches against Axum routers", () => {
    withTempWorkspace((root) => {
      mkdirSync(join(root, "crates/control-bff/src"), { recursive: true });
      mkdirSync(join(root, "crates/studio-host/src"), { recursive: true });
      mkdirSync(join(root, "crates/data-gateway/src"), { recursive: true });
      mkdirSync(join(root, "packages/web-console/src"), { recursive: true });

      writeFileSync(
        join(root, "crates/control-bff/src/lib.rs"),
        `
        pub fn build_control_bff_router() -> Router {
          Router::new()
            .route("/v1/projects/{project_ref}", get(get_project))
            .route("/v1/projects/{project_ref}/settings", get(get_s).put(put_s))
        }
        `,
      );
      // Nested storage_plane.rs catch-all must NOT mask missing control routes
      writeFileSync(
        join(root, "crates/data-gateway/src/storage_plane.rs"),
        `Router::new().route("/{*rest}", any(handle))`,
      );
      writeFileSync(
        join(root, "packages/web-console/src/client.ts"),
        `
        await apiClient(\`/v1/projects/\${ref}/settings\`, { method: "PUT" });
        await apiClient(\`/v1/projects/\${ref}\`, { method: "DELETE" });
        await apiClient("/v1/system/info");
        `,
      );

      const report = auditRustRouteParity(root);
      expect(report.missing404).toHaveLength(1);
      expect(report.missing404[0]?.call.normalizedPath).toBe("/v1/system/info");
      expect(report.methodMismatch405).toHaveLength(1);
      expect(report.methodMismatch405[0]?.call.inferredMethod).toBe("DELETE");
      expect(report.methodMismatch405[0]?.call.normalizedPath).toBe("/v1/projects/PARAM");
    });
  });

  test("script contains no explicit any or @ts- suppressions", () => {
    const scriptPath = resolve(import.meta.dir, "check_rust_route_parity.ts");
    const source = readFileSync(scriptPath, "utf8");
    expect(/(?::\s*any\b|\bas\s+any\b|<any>)/u.test(source)).toBe(false);
    expect(/@ts-(?:ignore|nocheck|expect-error)\b/u.test(source)).toBe(false);
  });
});
