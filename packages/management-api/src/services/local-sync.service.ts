import type { SQL } from "bun";
import { getProjectDb, resolveDbName, sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { NotFoundError, ValidationError } from "../utils/errors";

const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const SHAPE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface SyncShapeDefinition {
  project_ref: string;
  shape_key: string;
  schema_name: string;
  table_name: string;
  columns: string[];
  cursor_column: string;
  deleted_column: string | null;
  filter_column: string | null;
  max_batch_size: number;
  updated_at: string;
}

export interface UpsertSyncShapeInput {
  schema_name?: string;
  table_name: string;
  columns?: string[];
  cursor_column: string;
  deleted_column?: string | null;
  filter_column?: string | null;
  max_batch_size?: number;
}

export interface LocalSyncDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  queryTenantRows?: (input: {
    projectRef: string;
    schemaName: string;
    tableName: string;
    columns: string[];
    cursorColumn: string;
    sinceCursor: string | null;
    filterColumn: string | null;
    filterValue: string | null;
    limit: number;
  }) => Promise<Array<Record<string, unknown>>>;
  now?: () => number;
}

function assertIdentifier(raw: string, label: string): string {
  const clean = raw?.trim();
  if (!clean || !IDENTIFIER_RE.test(clean)) {
    throw new ValidationError(`Invalid SQL identifier for ${label}: '${raw}'`);
  }
  return clean;
}

function validateShapeKey(raw: string): string {
  const clean = raw?.trim();
  if (!clean || !SHAPE_KEY_RE.test(clean)) {
    throw new ValidationError("shape_key must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$");
  }
  return clean;
}

export class LocalSyncService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: LocalSyncDependencies;

  constructor(deps: LocalSyncDependencies = {}) {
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
      CREATE TABLE IF NOT EXISTS project_sync_shapes (
        project_ref text NOT NULL,
        shape_key text NOT NULL,
        schema_name text NOT NULL DEFAULT 'public',
        table_name text NOT NULL,
        columns jsonb NOT NULL DEFAULT '["*"]'::jsonb,
        cursor_column text NOT NULL,
        deleted_column text,
        filter_column text,
        max_batch_size integer NOT NULL DEFAULT 500,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, shape_key)
      );

      CREATE TABLE IF NOT EXISTS project_sync_checkpoints (
        project_ref text NOT NULL,
        client_id text NOT NULL,
        shape_key text NOT NULL,
        last_cursor text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, client_id, shape_key)
      );
    `).then(() => undefined).catch((err: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw err;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private mapShapeRow(row: Record<string, unknown>): SyncShapeDefinition {
    return {
      project_ref: String(row["project_ref"]),
      shape_key: String(row["shape_key"]),
      schema_name: String(row["schema_name"] ?? "public"),
      table_name: String(row["table_name"]),
      columns: Array.isArray(row["columns"]) ? (row["columns"] as string[]) : [],
      cursor_column: String(row["cursor_column"]),
      deleted_column: typeof row["deleted_column"] === "string" ? row["deleted_column"] : null,
      filter_column: typeof row["filter_column"] === "string" ? row["filter_column"] : null,
      max_batch_size: Number(row["max_batch_size"] ?? 500),
      updated_at: new Date((row["updated_at"] as string | number | Date) ?? Date.now()).toISOString(),
    };
  }

  async listShapes(projectRef: string): Promise<SyncShapeDefinition[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_sync_shapes
      WHERE project_ref = ${projectRef}
      ORDER BY shape_key ASC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapShapeRow(r));
  }

  async upsertShape(
    projectRef: string,
    rawKey: string,
    input: UpsertSyncShapeInput,
  ): Promise<SyncShapeDefinition> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const shapeKey = validateShapeKey(rawKey);
    const schemaName = assertIdentifier(input.schema_name ?? "public", "schema_name");
    const tableName = assertIdentifier(input.table_name, "table_name");
    const cursorColumn = assertIdentifier(input.cursor_column, "cursor_column");
    const deletedColumn = input.deleted_column ? assertIdentifier(input.deleted_column, "deleted_column") : null;
    const filterColumn = input.filter_column ? assertIdentifier(input.filter_column, "filter_column") : null;
    const columns = (input.columns ?? [])
      .filter((c) => c !== "*")
      .map((c) => assertIdentifier(c, "column"));
    if (!columns.includes(cursorColumn)) {
      columns.push(cursorColumn);
    }
    if (deletedColumn && !columns.includes(deletedColumn)) {
      columns.push(deletedColumn);
    }
    const maxBatch = Math.max(10, Math.min(2000, Math.trunc(input.max_batch_size ?? 500)));

    const rows = await this.db`
      INSERT INTO project_sync_shapes (
        project_ref, shape_key, schema_name, table_name, columns,
        cursor_column, deleted_column, filter_column, max_batch_size, updated_at
      )
      VALUES (
        ${projectRef}, ${shapeKey}, ${schemaName}, ${tableName}, ${JSON.stringify(columns)}::text::jsonb,
        ${cursorColumn}, ${deletedColumn}, ${filterColumn}, ${maxBatch}, NOW()
      )
      ON CONFLICT (project_ref, shape_key)
      DO UPDATE SET
        schema_name = EXCLUDED.schema_name,
        table_name = EXCLUDED.table_name,
        columns = EXCLUDED.columns,
        cursor_column = EXCLUDED.cursor_column,
        deleted_column = EXCLUDED.deleted_column,
        filter_column = EXCLUDED.filter_column,
        max_batch_size = EXCLUDED.max_batch_size,
        updated_at = NOW()
      RETURNING *
    `;
    return this.mapShapeRow((rows[0] as Record<string, unknown>) ?? {});
  }

  async deleteShape(projectRef: string, rawKey: string): Promise<{ deleted: boolean; shape_key: string }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const shapeKey = validateShapeKey(rawKey);
    const rows = await this.db`
      DELETE FROM project_sync_shapes
      WHERE project_ref = ${projectRef} AND shape_key = ${shapeKey}
      RETURNING shape_key
    `;
    if (rows.length === 0) throw new NotFoundError("Sync shape", shapeKey);
    return { deleted: true, shape_key: shapeKey };
  }

  private async defaultQueryTenantRows(input: {
    projectRef: string;
    schemaName: string;
    tableName: string;
    columns: string[];
    cursorColumn: string;
    sinceCursor: string | null;
    filterColumn: string | null;
    filterValue: string | null;
    limit: number;
  }): Promise<Array<Record<string, unknown>>> {
    const dbName = await resolveDbName(input.projectRef);
    const tenantDb = getProjectDb(dbName);
    const colList = input.columns.map((c) => `"${c}"`).join(", ");
    const tableRef = `"${input.schemaName}"."${input.tableName}"`;
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (input.sinceCursor !== null) {
      params.push(input.sinceCursor);
      conditions.push(`"${input.cursorColumn}"::text > $${params.length}`);
    }
    if (input.filterColumn && input.filterValue !== null) {
      params.push(input.filterValue);
      conditions.push(`"${input.filterColumn}"::text = $${params.length}`);
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    params.push(input.limit);
    const sqlText = `SELECT ${colList} FROM ${tableRef} ${whereSql} ORDER BY "${input.cursorColumn}" ASC LIMIT $${params.length}`;
    const rows = await tenantDb.unsafe(sqlText, params);
    return rows as unknown as Array<Record<string, unknown>>;
  }

  async pullShape(
    projectRef: string,
    rawKey: string,
    input: { since_cursor?: string | null; filter_value?: string | null; limit?: number } = {},
  ): Promise<{
    shape_key: string;
    mode: "snapshot" | "delta";
    rows: Array<Record<string, unknown>>;
    upserts: Array<Record<string, unknown>>;
    deletes: Array<Record<string, unknown>>;
    next_cursor: string | null;
    has_more: boolean;
  }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const shapeKey = validateShapeKey(rawKey);

    const shapeRows = await this.db`
      SELECT * FROM project_sync_shapes
      WHERE project_ref = ${projectRef} AND shape_key = ${shapeKey}
      LIMIT 1
    `;
    const shapeRow = shapeRows[0] as Record<string, unknown> | undefined;
    if (!shapeRow) throw new NotFoundError("Sync shape", shapeKey);
    const shape = this.mapShapeRow(shapeRow);

    if (input.filter_value && !shape.filter_column) {
      throw new ValidationError(`Shape '${shapeKey}' does not declare a filter_column`);
    }

    const reqLimit = Math.max(1, Math.min(shape.max_batch_size, Math.trunc(input.limit ?? shape.max_batch_size)));
    const sinceCursor = input.since_cursor?.trim() ? input.since_cursor.trim() : null;

    const queryFn = this.deps.queryTenantRows ?? ((q) => this.defaultQueryTenantRows(q));
    const fetched = await queryFn({
      projectRef,
      schemaName: shape.schema_name,
      tableName: shape.table_name,
      columns: shape.columns,
      cursorColumn: shape.cursor_column,
      sinceCursor,
      filterColumn: shape.filter_column,
      filterValue: input.filter_value ?? null,
      limit: reqLimit + 1,
    });

    const hasMore = fetched.length > reqLimit;
    const rows = hasMore ? fetched.slice(0, reqLimit) : fetched;
    const upserts: Array<Record<string, unknown>> = [];
    const deletes: Array<Record<string, unknown>> = [];

    for (const r of rows) {
      if (shape.deleted_column && r[shape.deleted_column] !== null && r[shape.deleted_column] !== undefined && r[shape.deleted_column] !== false) {
        deletes.push(r);
      } else {
        upserts.push(r);
      }
    }

    const lastRow = rows[rows.length - 1];
    const nextCursorRaw = lastRow?.[shape.cursor_column];
    const nextCursor = nextCursorRaw !== undefined && nextCursorRaw !== null
      ? nextCursorRaw instanceof Date
        ? nextCursorRaw.toISOString()
        : String(nextCursorRaw)
      : sinceCursor;

    return {
      shape_key: shapeKey,
      mode: sinceCursor ? "delta" : "snapshot",
      rows,
      upserts,
      deletes,
      next_cursor: nextCursor,
      has_more: hasMore,
    };
  }

  async ackCheckpoint(
    projectRef: string,
    input: { client_id: string; shape_key: string; last_cursor: string },
  ): Promise<{ project_ref: string; client_id: string; shape_key: string; last_cursor: string; updated_at: string }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const clientId = input.client_id?.trim();
    const shapeKey = validateShapeKey(input.shape_key);
    if (!clientId) throw new ValidationError("client_id is required");

    const rows = await this.db`
      INSERT INTO project_sync_checkpoints (project_ref, client_id, shape_key, last_cursor, updated_at)
      VALUES (${projectRef}, ${clientId}, ${shapeKey}, ${input.last_cursor}, NOW())
      ON CONFLICT (project_ref, client_id, shape_key)
      DO UPDATE SET last_cursor = EXCLUDED.last_cursor, updated_at = NOW()
      RETURNING *
    `;
    const row = (rows[0] as Record<string, unknown>) ?? {};
    return {
      project_ref: projectRef,
      client_id: clientId,
      shape_key: shapeKey,
      last_cursor: String(row["last_cursor"] ?? input.last_cursor),
      updated_at: new Date((row["updated_at"] as string | number | Date) ?? Date.now()).toISOString(),
    };
  }
}

export const localSyncService = new LocalSyncService();
