import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectTabularRoutes } from "../../src/routes/project-tabular";
import {
  TabularTransferService,
  tabularTransferInternals,
} from "../../src/services/tabular-transfer.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(): Project {
  return {
    id: "proj-tab-1",
    ref: "tenant-tab",
    organization_id: null,
    name: "Tabular Project",
    db_name: "supa_tenant_tab",
    db_user: "supa_tenant_tab",
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: {},
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("async tabular export and import engine", () => {
  test("serializes/parses RFC 4180 CSV with formula sanitization, JSONL, and builds valid OOXML XLSX", () => {
    const csv = tabularTransferInternals.serializeCsv(
      ["name", "formula", "note"],
      [{ name: 'Alice "A"', formula: "=CMD()", note: "line1\nline2, ok" }],
      { sanitizeFormulas: true },
    );
    expect(csv).toContain("'=CMD()");
    const parsed = tabularTransferInternals.parseCsv(`\uFEFF${csv}`);
    expect(parsed.headers).toEqual(["name", "formula", "note"]);
    expect(parsed.rows[0]?.name).toBe('Alice "A"');
    expect(parsed.rows[0]?.note).toBe("line1\nline2, ok");

    const xlsx = tabularTransferInternals.buildMinimalXlsx(
      "Orders",
      ["id", "amount", "paid"],
      [{ id: "ord_1", amount: 99.5, paid: true }],
    );
    expect(xlsx[0]).toBe(0x50); // P
    expect(xlsx[1]).toBe(0x4b); // K
    const ascii = Buffer.from(xlsx).toString("utf8");
    expect(ascii).toContain("xl/worksheets/sheet1.xml");
    expect(ascii).toContain("<v>99.5</v>");
    expect(ascii).toContain("ord_1");
  });

  test("exports tenant rows to storage and imports CSV cleanly with capability auth", async () => {
    const storage = new Map<string, { data: Uint8Array; contentType: string }>();
    const jobs = new Map<string, Record<string, unknown>>();
    const insertedRows: unknown[][] = [];

    const dbFn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
      const query = strings.join("?");
      if (query.includes("INSERT INTO project_tabular_jobs")) {
        const isExport = query.includes("'export'");
        const [
          id,
          project_ref,
          format,
          schema_name,
          table_name,
        ] = isExport
          ? [values[0], values[1], values[2], values[3], values[4]]
          : [values[0], values[1], values[2], values[3], values[4]];
        const row = isExport
          ? {
              id: String(id),
              project_ref: String(project_ref),
              direction: "export",
              format: String(format),
              schema_name: String(schema_name),
              table_name: String(table_name),
              status: "succeeded",
              storage_bucket: String(values[5]),
              storage_path: String(values[6]),
              row_count: Number(values[7]),
              error_count: 0,
              errors: [],
              options: JSON.parse(String(values[8])),
              error_message: null,
              created_at: "2026-01-01T00:00:00.000Z",
              updated_at: "2026-01-01T00:00:00.000Z",
              completed_at: "2026-01-01T00:00:01.000Z",
            }
          : {
              id: String(id),
              project_ref: String(project_ref),
              direction: "import",
              format: String(format),
              schema_name: String(schema_name),
              table_name: String(table_name),
              status: String(values[5]),
              storage_bucket: String(values[6]),
              storage_path: String(values[7]),
              row_count: Number(values[8]),
              error_count: Number(values[9]),
              errors: JSON.parse(String(values[10])),
              options: JSON.parse(String(values[11])),
              error_message: null,
              created_at: "2026-01-01T00:00:00.000Z",
              updated_at: "2026-01-01T00:00:00.000Z",
              completed_at: "2026-01-01T00:00:01.000Z",
            };
        jobs.set(String(id), row);
        return [row];
      }
      if (query.includes("FROM project_tabular_jobs")) {
        return [...jobs.values()];
      }
      return [];
    };

    const tenantDb = {
      unsafe: async (statement: string, params: unknown[] = []): Promise<unknown[]> => {
        if (statement.startsWith("SELECT")) {
          return [
            { id: "1", email: "a@example.com" },
            { id: "2", email: "b@example.com" },
          ];
        }
        if (statement.startsWith("INSERT INTO")) {
          insertedRows.push(params);
          return [];
        }
        return [];
      },
    } as unknown as SQL;

    const service = new TabularTransferService({
      db: Object.assign(dbFn, { unsafe: async () => [] }) as unknown as SQL,
      findProject: async () => makeProject(),
      getTenantDb: async () => tenantDb,
      uploadToStorage: async (_ref, bucket, path, data, contentType) => {
        storage.set(`${bucket}/${path}`, { data, contentType });
        return true;
      },
      downloadFromStorage: async (_ref, bucket, path) => {
        const hit = storage.get(`${bucket}/${path}`)!;
        return { bytes: hit.data, contentType: hit.contentType };
      },
    });

    const exp = await service.exportTable("tenant-tab", {
      table: "users",
      format: "csv",
      bucket: "exports",
      path: "users.csv",
    });
    expect(exp.row_count).toBe(2);
    expect(storage.has("exports/users.csv")).toBe(true);

    const dry = await service.importTable("tenant-tab", {
      table: "users_copy",
      format: "csv",
      bucket: "exports",
      path: "users.csv",
      dry_run: true,
    });
    expect(dry.row_count).toBe(2);
    expect(insertedRows.length).toBe(0);

    const routes = createProjectTabularRoutes({
      service,
      capabilitySecret: "tab-cap-secret",
      requireProject: async () => ({ status: 401, body: { error: "Unauthorized" } }),
    });
    const cap = createPlatformCapability("tab-cap-secret", {
      projectRef: "tenant-tab",
      subject: "fn-import",
      scopes: ["tabular"],
      ttlMs: 60_000,
    });
    const impRes = await routes.handle(new Request("http://localhost/v1/projects/tenant-tab/tabular/import", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supacloud-capability": cap },
      body: JSON.stringify({
        table: "users_copy",
        format: "csv",
        bucket: "exports",
        path: "users.csv",
      }),
    }));
    expect(impRes.status).toBe(200);
    expect(insertedRows.length).toBe(2);
  });
});
