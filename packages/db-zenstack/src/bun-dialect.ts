import type { AttributeApplication, SchemaDef } from "@zenstackhq/schema";
import {
  ColumnNode,
  ColumnUpdateNode,
  CompiledQuery,
  InsertQueryNode,
  OperationNodeTransformer,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  PrimitiveValueListNode,
  RawNode,
  TableNode,
  UpdateQueryNode,
  ValueListNode,
  ValueNode,
  ValuesNode,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type Kysely,
  type OnConflictNode,
  type OperationNode,
  type QueryId,
  type QueryResult,
  type RootOperationNode,
  type TransactionSettings,
} from "kysely";

/** The narrow native transport contract also permits deterministic driver tests. */
export interface BunSqlRows extends ReadonlyArray<unknown> {
  readonly command?: string;
  readonly count?: number;
}
export interface BunSqlConnection {
  unsafe(text: string, parameters: unknown[]): PromiseLike<BunSqlRows>;
  release(): void;
}
export interface BunSqlPool {
  reserve(): Promise<BunSqlConnection>;
  close(): Promise<void>;
}

export type PgJsonColumnKind = "jsonb" | "json";
export type JsonColumnTypeMap = ReadonlyMap<string, ReadonlyMap<string, PgJsonColumnKind>>;

export interface BunPostgresDialectOptions {
  readonly closePool?: boolean;
  readonly schema?: SchemaDef;
  readonly jsonColumns?: JsonColumnTypeMap;
}

/**
 * Explicit capability boundary of `BunPostgresDialect`.
 * Cursor streaming (`Kysely.stream()`) is intentionally unsupported because Bun's
 * native `SQL` connection interface buffers statement results per execute call.
 */
export const BUN_POSTGRES_DIALECT_CAPABILITIES = Object.freeze({
  transactions: true,
  savepoints: true,
  transactionalRlsSessionContext: true,
  jsonbParameters: true,
  arrayParameters: true,
  cursorStreaming: false,
} as const);

export type BunPostgresDialectCapabilities = typeof BUN_POSTGRES_DIALECT_CAPABILITIES;

export class BunSqlCursorStreamingUnsupportedError extends Error {
  readonly code = "BUN_SQL_CURSOR_STREAMING_UNSUPPORTED" as const;

  constructor() {
    super("Bun SQL cursor streaming is not supported by this dialect");
    this.name = "BunSqlCursorStreamingUnsupportedError";
  }
}

function extractMappedAttributeLiteral(
  attributes: readonly AttributeApplication[] | undefined,
  attrName: "@map" | "@@map",
): string | undefined {
  if (!attributes) return undefined;
  const attr = attributes.find((item) => item.name === attrName);
  const firstArg = attr?.args?.[0]?.value;
  if (
    firstArg
    && typeof firstArg === "object"
    && "kind" in firstArg
    && firstArg.kind === "literal"
    && typeof firstArg.value === "string"
    && firstArg.value.length > 0
  ) {
    return firstArg.value;
  }
  return undefined;
}

function isStructuredJsonTypeDef(schema: SchemaDef, typeName: string): boolean {
  const typeDef = schema.typeDefs?.[typeName];
  if (!typeDef || typeof typeDef !== "object") return false;
  return !("base" in typeDef && typeof (typeDef as { base?: unknown }).base === "string");
}

/**
 * Builds a schema-exact lookup table of scalar PostgreSQL `jsonb` / `json` columns
 * (including structured `@json` TypeDefs and `@map` / `@@map` physical names) so
 * `BunPostgresDialect` binds JSON write parameters as `($N::text)::jsonb` (OID 25 `text`),
 * preventing `Bun.SQL` (`prepare: true`, OID 3802 `jsonb`) from double-encoding strings
 * pre-serialized by `@zenstackhq/orm` (`PostgresCrudDialect.transformInput`).
 */
export function extractZenStackJsonColumns(schema: SchemaDef): JsonColumnTypeMap {
  const byTable = new Map<string, Map<string, PgJsonColumnKind>>();
  for (const [modelKey, modelDef] of Object.entries(schema.models)) {
    const colMap = new Map<string, PgJsonColumnKind>();
    for (const [fieldKey, fieldDef] of Object.entries(modelDef.fields)) {
      const isScalarJson = fieldDef.type === "Json" && !fieldDef.array;
      const isJsonTypeDef = isStructuredJsonTypeDef(schema, fieldDef.type);
      if (!isScalarJson && !isJsonTypeDef) continue;

      const hasDbJson = fieldDef.attributes?.some((attr) => attr.name === "@db.Json") === true;
      const kind: PgJsonColumnKind = hasDbJson ? "json" : "jsonb";
      const explicitDbCol =
        "dbName" in fieldDef && typeof (fieldDef as { dbName?: unknown }).dbName === "string"
          ? (fieldDef as { dbName: string }).dbName
          : undefined;
      const mappedCol = extractMappedAttributeLiteral(fieldDef.attributes, "@map");

      colMap.set(fieldKey, kind);
      colMap.set(fieldDef.name, kind);
      if (explicitDbCol) colMap.set(explicitDbCol, kind);
      if (mappedCol) colMap.set(mappedCol, kind);
    }

    if (colMap.size === 0) continue;

    const explicitDbTable =
      "dbName" in modelDef && typeof (modelDef as { dbName?: unknown }).dbName === "string"
        ? (modelDef as { dbName: string }).dbName
        : undefined;
    const mappedTable = extractMappedAttributeLiteral(modelDef.attributes, "@@map");

    for (const tableName of [modelKey, modelDef.name, explicitDbTable, mappedTable]) {
      if (!tableName) continue;
      const existing = byTable.get(tableName);
      if (!existing) {
        byTable.set(tableName, new Map(colMap));
      } else {
        for (const [col, kind] of colMap) existing.set(col, kind);
      }
    }
  }
  return byTable;
}

function normalizeJsonWriteParameter(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw === "string") return raw;
  return JSON.stringify(raw);
}

function createTypedJsonCastNode(raw: unknown, kind: PgJsonColumnKind): OperationNode {
  const normalized = normalizeJsonWriteParameter(raw);
  return RawNode.create(["(", `::text)::${kind}`], [ValueNode.create(normalized)]);
}

class ZenStackJsonParameterTransformer extends OperationNodeTransformer {
  private readonly tableScopes: Array<ReadonlyMap<string, PgJsonColumnKind> | undefined> = [];

  constructor(private readonly jsonColumns: JsonColumnTypeMap) {
    super();
  }

  private resolveTableColumns(node: OperationNode | undefined): ReadonlyMap<string, PgJsonColumnKind> | undefined {
    if (!node || !TableNode.is(node)) return undefined;
    return this.jsonColumns.get(node.table.identifier.name);
  }

  protected override transformInsertQuery(node: InsertQueryNode): InsertQueryNode {
    const tableCols = this.resolveTableColumns(node.into);
    this.tableScopes.push(tableCols);
    try {
      const base = super.transformInsertQuery(node);
      if (!tableCols || !base.columns || !base.values || !ValuesNode.is(base.values)) {
        return base;
      }
      const columnKinds = base.columns.map((col) =>
        ColumnNode.is(col) ? tableCols.get(col.column.name) : undefined,
      );
      if (!columnKinds.some((kind) => kind !== undefined)) {
        return base;
      }
      const rewrittenRows = base.values.values.map((row) => {
        if (PrimitiveValueListNode.is(row)) {
          return ValueListNode.create(
            row.values.map((val, idx) => {
              const kind = columnKinds[idx];
              if (!kind || val === undefined) return ValueNode.create(val);
              return createTypedJsonCastNode(val, kind);
            }),
          );
        }
        if (ValueListNode.is(row)) {
          return ValueListNode.create(
            row.values.map((itemNode, idx) => {
              const kind = columnKinds[idx];
              if (!kind || !ValueNode.is(itemNode) || itemNode.immediate || itemNode.value === undefined) {
                return itemNode;
              }
              return createTypedJsonCastNode(itemNode.value, kind);
            }),
          );
        }
        return row;
      });
      return {
        ...base,
        values: ValuesNode.create(rewrittenRows),
      };
    } finally {
      this.tableScopes.pop();
    }
  }

  protected override transformUpdateQuery(node: UpdateQueryNode): UpdateQueryNode {
    const tableCols = this.resolveTableColumns(node.table);
    this.tableScopes.push(tableCols);
    try {
      return super.transformUpdateQuery(node);
    } finally {
      this.tableScopes.pop();
    }
  }

  protected override transformOnConflict(node: OnConflictNode): OnConflictNode {
    return super.transformOnConflict(node);
  }

  protected override transformColumnUpdate(node: ColumnUpdateNode): ColumnUpdateNode {
    const currentCols = this.tableScopes[this.tableScopes.length - 1];
    if (
      currentCols
      && ColumnNode.is(node.column)
      && ValueNode.is(node.value)
      && !node.value.immediate
      && node.value.value !== undefined
    ) {
      const kind = currentCols.get(node.column.column.name);
      if (kind) {
        return ColumnUpdateNode.create(
          node.column,
          createTypedJsonCastNode(node.value.value, kind),
        );
      }
    }
    return super.transformColumnUpdate(node);
  }
}

class ZenStackPostgresQueryCompiler extends PostgresQueryCompiler {
  private readonly transformer: ZenStackJsonParameterTransformer | undefined;

  constructor(jsonColumns: JsonColumnTypeMap | undefined) {
    super();
    this.transformer =
      jsonColumns && jsonColumns.size > 0
        ? new ZenStackJsonParameterTransformer(jsonColumns)
        : undefined;
  }

  override compileQuery(node: RootOperationNode, queryId: QueryId): CompiledQuery {
    const effectiveNode = this.transformer ? this.transformer.transformNode(node) : node;
    const compiled = super.compileQuery(effectiveNode, queryId);
    return effectiveNode === node ? compiled : { ...compiled, query: node };
  }
}

class Connection implements DatabaseConnection {
  private active = true;
  constructor(private readonly native: BunSqlConnection) {}
  async executeQuery<Row>(query: CompiledQuery): Promise<QueryResult<Row>> {
    if (!this.active) throw new Error("Database connection is released");
    const result = await this.native.unsafe(query.sql, [...query.parameters]);
    // Kysely's driver boundary transports rows; application/ORM decoders own validation.
    const rows = Array.from(result) as Row[];
    const affected = /^(INSERT|UPDATE|DELETE|MERGE)$/.test(result.command ?? "") && result.count !== undefined;
    return { rows, ...(affected ? { numAffectedRows: BigInt(result.count!) } : {}) };
  }
  async *streamQuery<Row>(): AsyncIterableIterator<QueryResult<Row>> {
    throw new BunSqlCursorStreamingUnsupportedError();
  }
  release(): void {
    if (!this.active) return;
    this.active = false;
    this.native.release();
  }
}

const isolationLevels = new Set(["read uncommitted", "read committed", "repeatable read", "serializable"]);
function savepointName(name: string): string {
  if (!name || name.includes("\0")) throw new Error("Invalid savepoint name");
  return `"${name.replaceAll('"', '""')}"`;
}

/** One reserved connection per Kysely transaction; never calls pool.begin(). */
class BunSqlDriver implements Driver {
  constructor(private readonly pool: BunSqlPool, private readonly closePool: boolean) {}
  async init(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> { return new Connection(await this.pool.reserve()); }
  async beginTransaction(connection: DatabaseConnection, settings: TransactionSettings): Promise<void> {
    if (settings.isolationLevel && !isolationLevels.has(settings.isolationLevel)) throw new Error("Unsupported PostgreSQL isolation level");
    if (settings.accessMode && !["read only", "read write"].includes(settings.accessMode)) throw new Error("Invalid transaction access mode");
    const isolation = settings.isolationLevel ? ` ISOLATION LEVEL ${settings.isolationLevel}` : "";
    const access = settings.accessMode ? ` ${settings.accessMode}` : "";
    await connection.executeQuery(CompiledQuery.raw(`BEGIN${isolation}${access}`));
  }
  async commitTransaction(connection: DatabaseConnection): Promise<void> { await connection.executeQuery(CompiledQuery.raw("COMMIT")); }
  async rollbackTransaction(connection: DatabaseConnection): Promise<void> { await connection.executeQuery(CompiledQuery.raw("ROLLBACK")); }
  async savepoint(connection: DatabaseConnection, name: string): Promise<void> { await connection.executeQuery(CompiledQuery.raw(`SAVEPOINT ${savepointName(name)}`)); }
  async rollbackToSavepoint(connection: DatabaseConnection, name: string): Promise<void> { await connection.executeQuery(CompiledQuery.raw(`ROLLBACK TO SAVEPOINT ${savepointName(name)}`)); }
  async releaseSavepoint(connection: DatabaseConnection, name: string): Promise<void> { await connection.executeQuery(CompiledQuery.raw(`RELEASE SAVEPOINT ${savepointName(name)}`)); }
  async releaseConnection(connection: DatabaseConnection): Promise<void> {
    if (!(connection instanceof Connection)) throw new Error("Connection belongs to another dialect");
    connection.release();
  }
  async destroy(): Promise<void> { if (this.closePool) await this.pool.close(); }
}

/** PostgreSQL compiler/adapter are upstream Kysely; schema-bound JSON parameter casting prevents Bun.SQL OID-3802 double-serialization. */
export class BunPostgresDialect implements Dialect {
  readonly capabilities = BUN_POSTGRES_DIALECT_CAPABILITIES;
  private readonly jsonColumns: JsonColumnTypeMap | undefined;

  constructor(private readonly pool: BunSqlPool, private readonly options: BunPostgresDialectOptions = {}) {
    this.jsonColumns =
      options.jsonColumns ?? (options.schema ? extractZenStackJsonColumns(options.schema) : undefined);
  }
  createDriver(): Driver { return new BunSqlDriver(this.pool, this.options.closePool === true); }
  createAdapter(): PostgresAdapter { return new PostgresAdapter(); }
  createQueryCompiler(): PostgresQueryCompiler { return new ZenStackPostgresQueryCompiler(this.jsonColumns); }
  createIntrospector(db: Kysely<unknown>): PostgresIntrospector { return new PostgresIntrospector(db); }
}
