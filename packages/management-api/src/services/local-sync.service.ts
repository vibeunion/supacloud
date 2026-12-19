import { createHmac } from "node:crypto";
import type { SQL } from "bun";
import { config } from "../config";
import { getProjectDb, resolveDbName, sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";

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

export interface RealtimeShapeSnapshotRow {
  key: string;
  record: Record<string, unknown>;
}

export interface RealtimeShapeSnapshotPayload {
  mode: "initial" | "refetch" | string;
  offset: number;
  lsn?: string;
  row_count: number;
  truncated: boolean;
  chunk_index?: number;
  has_more?: boolean;
  next_cursor?: string;
  snapshot_id?: string;
  rls_role?: string;
  rows: RealtimeShapeSnapshotRow[];
}

export interface RealtimeShapeChangeEvent {
  offset: number;
  op: "insert" | "update" | "upsert" | "delete" | string;
  key: string;
  record: Record<string, unknown>;
  ts_ms: number;
}

export type ShapeClientCacheAction = "replace" | "stage_chunk" | "append";

export interface RealtimeShapePullGatewayResponse {
  shape_key: string;
  next_offset: number;
  min_retained_offset?: number;
  must_refetch?: boolean;
  up_to_date: boolean;
  snapshot?: RealtimeShapeSnapshotPayload;
  changes: RealtimeShapeChangeEvent[];
}

export interface RealtimeShapePullResult extends RealtimeShapePullGatewayResponse {
  engine: "realtime";
  cache_action: ShapeClientCacheAction;
  recovered_via_snapshot: boolean;
}

export interface RealtimeShapeGatewayAdapter {
  registerShape(
    projectRef: string,
    payload: {
      shape_key: string;
      schema: string;
      table: string;
      where_eq: Record<string, unknown>;
      columns: string[];
      max_buffer: number;
    },
  ): Promise<void>;
  deleteShape?(projectRef: string, shapeKey: string): Promise<void>;
  pullShape(
    projectRef: string,
    shapeKey: string,
    query: {
      offset: number;
      limit: number;
      snapshot?: "auto" | "always" | "never";
      snapshot_limit?: number;
      snapshot_cursor?: string;
      snapshot_id?: string;
      subscriber_jwt?: string;
    },
  ): Promise<RealtimeShapePullGatewayResponse>;
  snapshotShape(
    projectRef: string,
    shapeKey: string,
    query: {
      limit?: number;
      cursor?: string;
      snapshot_id?: string;
      chunk_index?: number;
      subscriber_jwt?: string;
    },
  ): Promise<RealtimeShapePullGatewayResponse>;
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
  realtimeGateway?: RealtimeShapeGatewayAdapter;
  syncToRealtimeGateway?: boolean;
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

function signRealtimeAdminJwt(secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: "supabase",
      role: "supabase_admin",
      iat: nowSec,
      exp: nowSec + 600,
    }),
  ).toString("base64url");
  const sig = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

function computeCacheAction(resp: RealtimeShapePullGatewayResponse): {
  cache_action: ShapeClientCacheAction;
  recovered_via_snapshot: boolean;
} {
  if (resp.snapshot) {
    if (resp.snapshot.has_more) {
      return { cache_action: "stage_chunk", recovered_via_snapshot: false };
    }
    return {
      cache_action: "replace",
      recovered_via_snapshot: Boolean(resp.must_refetch || resp.snapshot.mode === "refetch"),
    };
  }
  return { cache_action: "append", recovered_via_snapshot: false };
}

class HttpRealtimeShapeGatewayAdapter implements RealtimeShapeGatewayAdapter {
  private controlHeaders(subscriberJwt?: string): Record<string, string> {
    const controlToken =
      process.env["REALTIME_CONTROL_TOKEN"]?.trim() || signRealtimeAdminJwt(config.jwtSecret);
    const headers: Record<string, string> = {
      authorization: `Bearer ${controlToken}`,
    };
    if (subscriberJwt?.trim()) {
      headers["x-subscriber-jwt"] = subscriberJwt.trim();
    }
    return headers;
  }

  private baseUrl(): string {
    return config.realtimeAdminUrl.replace(/\/+$/, "");
  }

  async registerShape(
    projectRef: string,
    payload: {
      shape_key: string;
      schema: string;
      table: string;
      where_eq: Record<string, unknown>;
      columns: string[];
      max_buffer: number;
    },
  ): Promise<void> {
    const res = await fetch(
      `${this.baseUrl()}/api/tenants/${encodeURIComponent(projectRef)}/shapes`,
      {
        method: "POST",
        headers: {
          ...this.controlHeaders(),
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new AppError(
        `Failed to register shape '${payload.shape_key}' in Realtime Gateway (${res.status}): ${body}`,
        res.status >= 400 && res.status < 600 ? res.status : 502,
        "REALTIME_SHAPE_REGISTER_FAILED",
      );
    }
  }

  async deleteShape(projectRef: string, shapeKey: string): Promise<void> {
    await fetch(
      `${this.baseUrl()}/api/tenants/${encodeURIComponent(projectRef)}/shapes/${encodeURIComponent(shapeKey)}`,
      {
        method: "DELETE",
        headers: this.controlHeaders(),
      },
    ).catch(() => undefined);
  }

  async pullShape(
    projectRef: string,
    shapeKey: string,
    query: {
      offset: number;
      limit: number;
      snapshot?: "auto" | "always" | "never";
      snapshot_limit?: number;
      snapshot_cursor?: string;
      snapshot_id?: string;
      subscriber_jwt?: string;
    },
  ): Promise<RealtimeShapePullGatewayResponse> {
    const params = new URLSearchParams();
    params.set("offset", String(Math.max(0, Math.trunc(query.offset))));
    params.set("limit", String(Math.max(1, Math.trunc(query.limit))));
    if (query.snapshot) params.set("snapshot", query.snapshot);
    if (query.snapshot_limit !== undefined) {
      params.set("snapshot_limit", String(Math.max(1, Math.trunc(query.snapshot_limit))));
    }
    if (query.snapshot_cursor) params.set("snapshot_cursor", query.snapshot_cursor);
    if (query.snapshot_id) params.set("snapshot_id", query.snapshot_id);

    const res = await fetch(
      `${this.baseUrl()}/api/tenants/${encodeURIComponent(projectRef)}/shapes/${encodeURIComponent(shapeKey)}/pull?${params.toString()}`,
      {
        method: "GET",
        headers: this.controlHeaders(query.subscriber_jwt),
      },
    );
    if (!res.ok) {
      const errJson = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const errMsg =
        typeof errJson?.["error"] === "string"
          ? errJson["error"]
          : `Realtime shape pull failed (${res.status})`;
      throw new AppError(errMsg, res.status, "REALTIME_SHAPE_PULL_FAILED");
    }
    return (await res.json()) as RealtimeShapePullGatewayResponse;
  }

  async snapshotShape(
    projectRef: string,
    shapeKey: string,
    query: {
      limit?: number;
      cursor?: string;
      snapshot_id?: string;
      chunk_index?: number;
      subscriber_jwt?: string;
    },
  ): Promise<RealtimeShapePullGatewayResponse> {
    const params = new URLSearchParams();
    if (query.limit !== undefined) {
      params.set("limit", String(Math.max(1, Math.trunc(query.limit))));
    }
    if (query.cursor) params.set("cursor", query.cursor);
    if (query.snapshot_id) params.set("snapshot_id", query.snapshot_id);
    if (query.chunk_index !== undefined) {
      params.set("chunk_index", String(Math.max(0, Math.trunc(query.chunk_index))));
    }
    const qs = params.toString();
    const res = await fetch(
      `${this.baseUrl()}/api/tenants/${encodeURIComponent(projectRef)}/shapes/${encodeURIComponent(shapeKey)}/snapshot${qs ? `?${qs}` : ""}`,
      {
        method: "GET",
        headers: this.controlHeaders(query.subscriber_jwt),
      },
    );
    if (!res.ok) {
      const errJson = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const errMsg =
        typeof errJson?.["error"] === "string"
          ? errJson["error"]
          : `Realtime shape snapshot failed (${res.status})`;
      throw new AppError(errMsg, res.status, "REALTIME_SHAPE_SNAPSHOT_FAILED");
    }
    return (await res.json()) as RealtimeShapePullGatewayResponse;
  }
}

export class LocalSyncService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: LocalSyncDependencies;
  private readonly defaultGateway = new HttpRealtimeShapeGatewayAdapter();

  constructor(deps: LocalSyncDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private get gateway(): RealtimeShapeGatewayAdapter {
    return this.deps.realtimeGateway ?? this.defaultGateway;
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
    const init = this.db
      .unsafe(`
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
    `)
      .then(() => undefined)
      .catch((err: unknown) => {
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
      updated_at: new Date(
        (row["updated_at"] as string | number | Date) ?? Date.now(),
      ).toISOString(),
    };
  }

  private async getShapeDefinitionOrThrow(
    projectRef: string,
    shapeKey: string,
  ): Promise<SyncShapeDefinition> {
    const shapeRows = await this.db`
      SELECT * FROM project_sync_shapes
      WHERE project_ref = ${projectRef} AND shape_key = ${shapeKey}
      LIMIT 1
    `;
    const shapeRow = shapeRows[0] as Record<string, unknown> | undefined;
    if (!shapeRow) throw new NotFoundError("Sync shape", shapeKey);
    return this.mapShapeRow(shapeRow);
  }

  private async syncShapeToGateway(
    projectRef: string,
    shape: SyncShapeDefinition,
    filterValue?: string | null,
  ): Promise<void> {
    const whereEq: Record<string, unknown> = {};
    if (shape.filter_column && filterValue !== undefined && filterValue !== null) {
      whereEq[shape.filter_column] = filterValue;
    }
    await this.gateway.registerShape(projectRef, {
      shape_key: shape.shape_key,
      schema: shape.schema_name,
      table: shape.table_name,
      where_eq: whereEq,
      columns: shape.columns,
      max_buffer: Math.max(256, shape.max_batch_size * 2),
    });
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
    const deletedColumn = input.deleted_column
      ? assertIdentifier(input.deleted_column, "deleted_column")
      : null;
    const filterColumn = input.filter_column
      ? assertIdentifier(input.filter_column, "filter_column")
      : null;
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
    const saved = this.mapShapeRow((rows[0] as Record<string, unknown>) ?? {});
    if (this.deps.syncToRealtimeGateway && this.deps.realtimeGateway) {
      await this.syncShapeToGateway(projectRef, saved);
    }
    return saved;
  }

  async deleteShape(
    projectRef: string,
    rawKey: string,
  ): Promise<{ deleted: boolean; shape_key: string }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const shapeKey = validateShapeKey(rawKey);
    const rows = await this.db`
      DELETE FROM project_sync_shapes
      WHERE project_ref = ${projectRef} AND shape_key = ${shapeKey}
      RETURNING shape_key
    `;
    if (rows.length === 0) throw new NotFoundError("Sync shape", shapeKey);
    if (this.deps.syncToRealtimeGateway && this.deps.realtimeGateway?.deleteShape) {
      await this.deps.realtimeGateway.deleteShape(projectRef, shapeKey);
    }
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
    const shape = await this.getShapeDefinitionOrThrow(projectRef, shapeKey);

    if (input.filter_value && !shape.filter_column) {
      throw new ValidationError(`Shape '${shapeKey}' does not declare a filter_column`);
    }

    const reqLimit = Math.max(
      1,
      Math.min(shape.max_batch_size, Math.trunc(input.limit ?? shape.max_batch_size)),
    );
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
      if (
        shape.deleted_column &&
        r[shape.deleted_column] !== null &&
        r[shape.deleted_column] !== undefined &&
        r[shape.deleted_column] !== false
      ) {
        deletes.push(r);
      } else {
        upserts.push(r);
      }
    }

    const lastRow = rows[rows.length - 1];
    const nextCursorRaw = lastRow?.[shape.cursor_column];
    const nextCursor =
      nextCursorRaw !== undefined && nextCursorRaw !== null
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

  /**
   * Pulls a WAL-LSN-aligned initial snapshot (`since_offset = 0`), `must_refetch`
   * recovery snapshot, or incremental delta batch from Rust `realtime-gateway`
   * `ShapeStreamHub`, forwarding optional subscriber JWT for PostgreSQL 18 RLS isolation
   * and exported-snapshot keyset continuation cursors (`snapshot_cursor` + `snapshot_id`).
   */
  async pullRealtimeShape(
    projectRef: string,
    rawKey: string,
    input: {
      since_offset?: number;
      filter_value?: string | null;
      limit?: number;
      snapshot?: "auto" | "always" | "never";
      snapshot_limit?: number;
      snapshot_cursor?: string | null;
      snapshot_id?: string | null;
      subscriber_jwt?: string | null;
    } = {},
  ): Promise<RealtimeShapePullResult> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const shapeKey = validateShapeKey(rawKey);
    const shape = await this.getShapeDefinitionOrThrow(projectRef, shapeKey);

    if (input.filter_value && !shape.filter_column) {
      throw new ValidationError(`Shape '${shapeKey}' does not declare a filter_column`);
    }

    const limit = Math.max(
      1,
      Math.min(2000, Math.trunc(input.limit ?? shape.max_batch_size)),
    );
    const offset = Math.max(0, Math.trunc(input.since_offset ?? 0));

    // Ensure the shape is registered in `realtime-gateway` when starting at offset 0 or if cold.
    if (offset === 0 && !input.snapshot_id) {
      await this.syncShapeToGateway(projectRef, shape, input.filter_value);
    }

    let raw: RealtimeShapePullGatewayResponse;
    try {
      raw = await this.gateway.pullShape(projectRef, shapeKey, {
        offset,
        limit,
        ...(input.snapshot ? { snapshot: input.snapshot } : {}),
        ...(input.snapshot_limit !== undefined ? { snapshot_limit: input.snapshot_limit } : {}),
        ...(input.snapshot_cursor ? { snapshot_cursor: input.snapshot_cursor } : {}),
        ...(input.snapshot_id ? { snapshot_id: input.snapshot_id } : {}),
        ...(input.subscriber_jwt ? { subscriber_jwt: input.subscriber_jwt } : {}),
      });
    } catch (err: unknown) {
      if (err instanceof AppError && err.statusCode === 404 && !input.snapshot_id) {
        await this.syncShapeToGateway(projectRef, shape, input.filter_value);
        raw = await this.gateway.pullShape(projectRef, shapeKey, {
          offset,
          limit,
          ...(input.snapshot ? { snapshot: input.snapshot } : {}),
          ...(input.snapshot_limit !== undefined ? { snapshot_limit: input.snapshot_limit } : {}),
          ...(input.subscriber_jwt ? { subscriber_jwt: input.subscriber_jwt } : {}),
        });
      } else {
        throw err;
      }
    }

    const directive = computeCacheAction(raw);
    return {
      ...raw,
      engine: "realtime",
      cache_action: directive.cache_action,
      recovered_via_snapshot: directive.recovered_via_snapshot,
    };
  }

  /**
   * Fetches one page of a PostgreSQL 18 `REPEATABLE READ` WAL-LSN-aligned table
   * snapshot from `realtime-gateway` (`/api/tenants/{ref}/shapes/{shape}/snapshot`),
   * auto-registering the shape definition on cold gateway restart.
   */
  async pullRealtimeSnapshot(
    projectRef: string,
    rawKey: string,
    input: {
      filter_value?: string | null;
      limit?: number;
      cursor?: string | null;
      snapshot_id?: string | null;
      chunk_index?: number;
      subscriber_jwt?: string | null;
    } = {},
  ): Promise<RealtimeShapePullResult> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const shapeKey = validateShapeKey(rawKey);
    const shape = await this.getShapeDefinitionOrThrow(projectRef, shapeKey);

    if (input.filter_value && !shape.filter_column) {
      throw new ValidationError(`Shape '${shapeKey}' does not declare a filter_column`);
    }

    let raw: RealtimeShapePullGatewayResponse;
    try {
      raw = await this.gateway.snapshotShape(projectRef, shapeKey, {
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursor ? { cursor: input.cursor } : {}),
        ...(input.snapshot_id ? { snapshot_id: input.snapshot_id } : {}),
        ...(input.chunk_index !== undefined ? { chunk_index: input.chunk_index } : {}),
        ...(input.subscriber_jwt ? { subscriber_jwt: input.subscriber_jwt } : {}),
      });
    } catch (err: unknown) {
      if (err instanceof AppError && err.statusCode === 404 && !input.snapshot_id) {
        await this.syncShapeToGateway(projectRef, shape, input.filter_value);
        raw = await this.gateway.snapshotShape(projectRef, shapeKey, {
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.chunk_index !== undefined ? { chunk_index: input.chunk_index } : {}),
          ...(input.subscriber_jwt ? { subscriber_jwt: input.subscriber_jwt } : {}),
        });
      } else {
        throw err;
      }
    }

    const directive = computeCacheAction(raw);
    return {
      ...raw,
      engine: "realtime",
      cache_action: directive.cache_action,
      recovered_via_snapshot: directive.recovered_via_snapshot,
    };
  }

  /**
   * Drains all keyset-paginated pages of a large-table exported `REPEATABLE READ`
   * snapshot (`cursor` + `snapshot_id`) until `has_more === false` and returns the
   * complete point-in-time row set + post-snapshot WAL changes.
   */
  async drainRealtimeSnapshot(
    projectRef: string,
    rawKey: string,
    input: {
      filter_value?: string | null;
      page_size?: number;
      max_pages?: number;
      subscriber_jwt?: string | null;
    } = {},
  ): Promise<{
    shape_key: string;
    offset: number;
    lsn?: string;
    rls_role?: string;
    chunks_fetched: number;
    rows: RealtimeShapeSnapshotRow[];
    changes: RealtimeShapeChangeEvent[];
    next_offset: number;
  }> {
    const pageSize = Math.max(1, Math.min(10_000, Math.trunc(input.page_size ?? 1000)));
    const maxPages = Math.max(1, Math.min(1000, Math.trunc(input.max_pages ?? 200)));
    const assembledRows: RealtimeShapeSnapshotRow[] = [];

    let cursor: string | undefined;
    let snapshotId: string | undefined;
    let chunkIndex = 0;
    let offset = 0;
    let lsn: string | undefined;
    let rlsRole: string | undefined;
    let finalChanges: RealtimeShapeChangeEvent[] = [];
    let nextOffset = 0;

    while (chunkIndex < maxPages) {
      const page = await this.pullRealtimeSnapshot(projectRef, rawKey, {
        filter_value: input.filter_value ?? null,
        limit: pageSize,
        cursor: cursor ?? null,
        snapshot_id: snapshotId ?? null,
        chunk_index: chunkIndex,
        subscriber_jwt: input.subscriber_jwt ?? null,
      });

      nextOffset = page.next_offset;
      const snap = page.snapshot;
      if (!snap) break;

      offset = snap.offset;
      if (snap.lsn) lsn = snap.lsn;
      if (snap.rls_role) rlsRole = snap.rls_role;
      assembledRows.push(...snap.rows);
      chunkIndex += 1;

      if (!snap.has_more || !snap.next_cursor || !snap.snapshot_id) {
        finalChanges = page.changes;
        break;
      }
      cursor = snap.next_cursor;
      snapshotId = snap.snapshot_id;
    }

    return {
      shape_key: validateShapeKey(rawKey),
      offset,
      ...(lsn ? { lsn } : {}),
      ...(rlsRole ? { rls_role: rlsRole } : {}),
      chunks_fetched: chunkIndex,
      rows: assembledRows,
      changes: finalChanges,
      next_offset: nextOffset,
    };
  }

  async ackCheckpoint(
    projectRef: string,
    input: { client_id: string; shape_key: string; last_cursor: string },
  ): Promise<{
    project_ref: string;
    client_id: string;
    shape_key: string;
    last_cursor: string;
    updated_at: string;
  }> {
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
      updated_at: new Date(
        (row["updated_at"] as string | number | Date) ?? Date.now(),
      ).toISOString(),
    };
  }
}

export const localSyncService = new LocalSyncService();
