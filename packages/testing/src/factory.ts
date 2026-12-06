/**
 * Deterministic model factories and transactional seed helpers for SupaCloud tests.
 *
 * Accepts either explicit schema/table/field definitions or a structural
 * `DataCatalogDocument` model entry, and persists inside caller-provided
 * `SqlExecutor` transactions (`withRollbackTransaction`).
 */
import type { SqlExecutor } from "./db";

const PG_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function assertIdentifier(value: string, label: string): string {
  if (!PG_IDENTIFIER.test(value)) {
    throw new TypeError(`Invalid PostgreSQL ${label}: ${JSON.stringify(value)}`);
  }
  return `"${value}"`;
}

export interface DataCatalogFieldLike {
  readonly name: string;
  readonly column: string;
  readonly typeName: string;
  readonly kind: "scalar" | "enum" | "relation" | "unsupported" | string;
  readonly optional: boolean;
  readonly array: boolean;
  readonly id: boolean;
  readonly unique: boolean;
  readonly ignored?: boolean;
}

export interface DataCatalogModelLike {
  readonly name?: string;
  readonly schema: string;
  readonly table: string;
  readonly fields: readonly DataCatalogFieldLike[];
}

export interface FactoryContext {
  readonly sequence: number;
}

export type FactoryFieldValue<T> = T | ((ctx: FactoryContext) => T);

export type FactoryDefaults<TRow extends Record<string, unknown>> = {
  [K in keyof TRow]?: FactoryFieldValue<TRow[K]>;
};

export interface ModelFactoryOptions<
  TRow extends Record<string, unknown>,
  TTrait extends string = string,
> {
  defaults?: FactoryDefaults<TRow>;
  traits?: Partial<Record<TTrait, FactoryDefaults<TRow>>>;
  /** Optional prefix used when generating deterministic UUID-like IDs or emails. */
  seedPrefix?: string;
  /** Columns to omit during INSERT unless explicitly overridden (e.g. DB-generated columns). */
  omitOnInsert?: ReadonlyArray<keyof TRow & string>;
}

export interface ModelFactory<
  TRow extends Record<string, unknown>,
  TTrait extends string = string,
> {
  readonly schema: string;
  readonly table: string;
  reset(): void;
  build(overrides?: Partial<TRow>, trait?: TTrait): TRow;
  buildMany(count: number, overrides?: Partial<TRow> | ((index: number) => Partial<TRow>), trait?: TTrait): TRow[];
  create(executor: SqlExecutor, overrides?: Partial<TRow>, trait?: TTrait): Promise<TRow>;
  createMany(
    executor: SqlExecutor,
    count: number,
    overrides?: Partial<TRow> | ((index: number) => Partial<TRow>),
    trait?: TTrait,
  ): Promise<TRow[]>;
}

function deterministicUuid(prefixHash: number, seq: number): string {
  const hi = (prefixHash >>> 0).toString(16).padStart(8, "0");
  const tail = (seq >>> 0).toString(16).padStart(12, "0");
  return `${hi}-0000-4000-8000-${tail}`;
}

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function synthesizeCatalogDefault(
  field: DataCatalogFieldLike,
  ctx: FactoryContext,
  seedPrefix: string,
  tableHash: number,
): unknown {
  if (field.array) return [];
  if (field.id && field.typeName === "String") {
    return deterministicUuid(tableHash, ctx.sequence);
  }
  const col = field.column.toLowerCase();
  switch (field.typeName) {
    case "String":
      if (col.includes("email")) return `${seedPrefix}.${ctx.sequence}@example.test`;
      if (col.includes("slug") || col.includes("key")) return `${seedPrefix}-${ctx.sequence}`;
      if (col.includes("uuid") || col.endsWith("_id")) return deterministicUuid(tableHash + 17, ctx.sequence);
      return `${seedPrefix}_${field.column}_${ctx.sequence}`;
    case "Int":
      return ctx.sequence;
    case "Float":
    case "Decimal":
      return ctx.sequence * 1.5;
    case "BigInt":
      return String(ctx.sequence);
    case "Boolean":
      return ctx.sequence % 2 === 1;
    case "DateTime":
      return new Date(Date.UTC(2026, 0, 1, 0, 0, ctx.sequence)).toISOString();
    case "Json":
      return {};
    case "Bytes":
      return "";
    default:
      return `${seedPrefix}_${ctx.sequence}`;
  }
}

export function defineModelFactory<
  TRow extends Record<string, unknown> = Record<string, unknown>,
  TTrait extends string = string,
>(
  model: DataCatalogModelLike | { schema?: string; table: string; columns?: ReadonlyArray<keyof TRow & string> },
  options: ModelFactoryOptions<TRow, TTrait> = {},
): ModelFactory<TRow, TTrait> {
  const schema = model.schema ?? "public";
  const table = model.table;
  const quotedSchema = assertIdentifier(schema, "schema");
  const quotedTable = assertIdentifier(table, "table");
  const seedPrefix = options.seedPrefix ?? table;
  const tableHash = hashSeed(`${schema}.${table}.${seedPrefix}`);
  const omitOnInsert = new Set(options.omitOnInsert ?? []);
  const catalogFields: readonly DataCatalogFieldLike[] = "fields" in model
    ? model.fields.filter((field) => !field.ignored && field.kind !== "relation")
    : [];

  let sequence = 0;

  function resolveValue(
    spec: FactoryFieldValue<unknown> | undefined,
    ctx: FactoryContext,
  ): unknown {
    return typeof spec === "function" ? (spec as (ctx: FactoryContext) => unknown)(ctx) : spec;
  }

  function build(overrides: Partial<TRow> = {}, trait?: TTrait): TRow {
    sequence += 1;
    const ctx: FactoryContext = { sequence };
    const row: Record<string, unknown> = {};

    for (const field of catalogFields) {
      if (field.optional && !(field.column in (options.defaults ?? {}))) {
        continue;
      }
      row[field.column] = synthesizeCatalogDefault(field, ctx, seedPrefix, tableHash);
    }

    if (options.defaults) {
      for (const [key, spec] of Object.entries(options.defaults)) {
        if (spec !== undefined) {
          row[key] = resolveValue(spec, ctx);
        }
      }
    }

    if (trait && options.traits?.[trait]) {
      const traitSpec = options.traits[trait]!;
      for (const [key, spec] of Object.entries(traitSpec)) {
        if (spec !== undefined) {
          row[key] = resolveValue(spec, ctx);
        }
      }
    }

    for (const [key, val] of Object.entries(overrides)) {
      if (val !== undefined) {
        row[key] = val;
      }
    }

    return row as TRow;
  }

  function buildMany(
    count: number,
    overrides?: Partial<TRow> | ((index: number) => Partial<TRow>),
    trait?: TTrait,
  ): TRow[] {
    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError("buildMany count must be a non-negative integer");
    }
    const items: TRow[] = [];
    for (let index = 0; index < count; index += 1) {
      const nextOverrides = typeof overrides === "function" ? overrides(index) : overrides;
      items.push(build(nextOverrides, trait));
    }
    return items;
  }

  async function create(
    executor: SqlExecutor,
    overrides: Partial<TRow> = {},
    trait?: TTrait,
  ): Promise<TRow> {
    const built = build(overrides, trait);
    const entries = Object.entries(built).filter(
      ([column, value]) => value !== undefined && (!omitOnInsert.has(column as keyof TRow & string) || column in overrides),
    );
    if (entries.length === 0) {
      const rows = await executor.query<TRow>(
        `INSERT INTO ${quotedSchema}.${quotedTable} DEFAULT VALUES RETURNING *`,
      );
      return rows[0] ?? built;
    }
    const colsSql = entries.map(([col]) => assertIdentifier(col, "column")).join(", ");
    const placeholders = entries.map((_, idx) => `$${idx + 1}`).join(", ");
    const params = entries.map(([, value]) => value);
    const rows = await executor.query<TRow>(
      `INSERT INTO ${quotedSchema}.${quotedTable} (${colsSql}) VALUES (${placeholders}) RETURNING *`,
      params,
    );
    return rows[0] ?? built;
  }

  async function createMany(
    executor: SqlExecutor,
    count: number,
    overrides?: Partial<TRow> | ((index: number) => Partial<TRow>),
    trait?: TTrait,
  ): Promise<TRow[]> {
    const created: TRow[] = [];
    for (let index = 0; index < count; index += 1) {
      const nextOverrides = typeof overrides === "function" ? overrides(index) : overrides;
      created.push(await create(executor, nextOverrides, trait));
    }
    return created;
  }

  return {
    schema,
    table,
    reset() {
      sequence = 0;
    },
    build,
    buildMany,
    create,
    createMany,
  };
}

export interface SeedStep<TRow extends Record<string, unknown> = Record<string, unknown>> {
  readonly factory: ModelFactory<TRow>;
  readonly count?: number;
  readonly overrides?: Partial<TRow> | ((index: number) => Partial<TRow>);
}

/** Runs ordered factory seed steps against an executor (usually inside `withRollbackTransaction`). */
export async function seedModels(
  executor: SqlExecutor,
  steps: ReadonlyArray<SeedStep<Record<string, unknown>>>,
): Promise<Array<{ schema: string; table: string; rows: Record<string, unknown>[] }>> {
  const seeded: Array<{ schema: string; table: string; rows: Record<string, unknown>[] }> = [];
  for (const step of steps) {
    const rows = await step.factory.createMany(executor, step.count ?? 1, step.overrides);
    seeded.push({ schema: step.factory.schema, table: step.factory.table, rows });
  }
  return seeded;
}
