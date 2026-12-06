export interface SchemaColumnNode {
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  isForeignKey: boolean;
  referencesSchema?: string;
  referencesTable?: string;
  referencesColumn?: string;
}

export interface SchemaTableNode {
  schema: string;
  name: string;
  columns: SchemaColumnNode[];
}

export interface SchemaForeignKeyEdge {
  id: string;
  sourceSchema: string;
  sourceTable: string;
  sourceColumn: string;
  targetSchema: string;
  targetTable: string;
  targetColumn: string;
}

export interface PositionedSchemaTable extends SchemaTableNode {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PositionedSchemaEdge extends SchemaForeignKeyEdge {
  path: string;
  isSelfReferential: boolean;
}

export interface PositionedSchemaGraph {
  tables: PositionedSchemaTable[];
  edges: PositionedSchemaEdge[];
  width: number;
  height: number;
}

export const SCHEMA_GRAPH_SQL = `
SELECT
  t.table_schema,
  t.table_name,
  c.column_name,
  c.udt_name AS data_type,
  (c.is_nullable = 'YES') AS is_nullable,
  EXISTS (
    SELECT 1
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name
      AND tc.table_schema = kcu.table_schema
    WHERE tc.constraint_type = 'PRIMARY KEY'
      AND tc.table_schema = t.table_schema
      AND tc.table_name = t.table_name
      AND kcu.column_name = c.column_name
  ) AS is_primary_key,
  fk.target_schema,
  fk.target_table,
  fk.target_column
FROM information_schema.tables t
JOIN information_schema.columns c
  ON c.table_schema = t.table_schema
  AND c.table_name = t.table_name
LEFT JOIN LATERAL (
  SELECT
    nf.nspname AS target_schema,
    clf.relname AS target_table,
    af.attname AS target_column
  FROM pg_constraint con
  JOIN pg_class cl ON cl.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = cl.relnamespace
  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
  JOIN pg_class clf ON clf.oid = con.confrelid
  JOIN pg_namespace nf ON nf.oid = clf.relnamespace
  JOIN pg_attribute af ON af.attrelid = con.confrelid AND af.attnum = ANY(con.confkey)
  WHERE con.contype = 'f'
    AND n.nspname = t.table_schema
    AND cl.relname = t.table_name
    AND a.attname = c.column_name
  LIMIT 1
) fk ON true
WHERE t.table_type = 'BASE TABLE'
  AND t.table_schema NOT LIKE 'pg_%'
  AND t.table_schema <> 'information_schema'
ORDER BY t.table_schema, t.table_name, c.ordinal_position;
`;

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asBool(value: unknown): boolean {
  return value === true || value === "t" || value === "true" || value === "YES";
}

export function parseSchemaGraph(rows: unknown[]): {
  tables: SchemaTableNode[];
  edges: SchemaForeignKeyEdge[];
} {
  const tableMap = new Map<string, SchemaTableNode>();
  const edgeMap = new Map<string, SchemaForeignKeyEdge>();

  for (const item of rows) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const schema = asText(row.table_schema).trim();
    const tableName = asText(row.table_name).trim();
    const columnName = asText(row.column_name).trim();
    if (!schema || !tableName || !columnName) continue;

    const key = `${schema}.${tableName}`;
    let table = tableMap.get(key);
    if (!table) {
      table = { schema, name: tableName, columns: [] };
      tableMap.set(key, table);
    }

    const targetSchema = asText(row.target_schema).trim();
    const targetTable = asText(row.target_table).trim();
    const targetColumn = asText(row.target_column).trim();
    const hasFk = Boolean(targetSchema && targetTable && targetColumn);

    if (!table.columns.some((col) => col.name === columnName)) {
      table.columns.push({
        name: columnName,
        dataType: asText(row.data_type) || "text",
        nullable: asBool(row.is_nullable),
        isPrimaryKey: asBool(row.is_primary_key),
        isForeignKey: hasFk,
        ...(hasFk
          ? {
              referencesSchema: targetSchema,
              referencesTable: targetTable,
              referencesColumn: targetColumn,
            }
          : {}),
      });
    }

    if (hasFk) {
      const edgeId = `${schema}.${tableName}.${columnName}->${targetSchema}.${targetTable}.${targetColumn}`;
      if (!edgeMap.has(edgeId)) {
        edgeMap.set(edgeId, {
          id: edgeId,
          sourceSchema: schema,
          sourceTable: tableName,
          sourceColumn: columnName,
          targetSchema,
          targetTable,
          targetColumn,
        });
      }
    }
  }

  return {
    tables: [...tableMap.values()],
    edges: [...edgeMap.values()],
  };
}

const CARD_WIDTH = 264;
const HEADER_HEIGHT = 44;
const ROW_HEIGHT = 28;
const FOOTER_HEIGHT = 34;
const COL_GAP = 72;
const ROW_GAP = 40;
const PADDING = 24;

export function layoutSchemaGraph(
  tables: SchemaTableNode[],
  edges: SchemaForeignKeyEdge[],
): PositionedSchemaGraph {
  if (tables.length === 0) {
    return { tables: [], edges: [], width: 640, height: 320 };
  }

  const colCount = tables.length <= 2 ? tables.length : tables.length <= 6 ? 3 : 4;
  const colHeights = Array.from({ length: colCount }, () => PADDING);
  const positionedByKey = new Map<string, PositionedSchemaTable>();
  const positionedTables: PositionedSchemaTable[] = [];

  for (const table of tables) {
    let shortestCol = 0;
    for (let i = 1; i < colCount; i += 1) {
      if (colHeights[i]! < colHeights[shortestCol]!) shortestCol = i;
    }
    const cardHeight = HEADER_HEIGHT + Math.max(1, table.columns.length) * ROW_HEIGHT + FOOTER_HEIGHT;
    const x = PADDING + shortestCol * (CARD_WIDTH + COL_GAP);
    const y = colHeights[shortestCol]!;
    colHeights[shortestCol] = y + cardHeight + ROW_GAP;

    const placed: PositionedSchemaTable = {
      ...table,
      x,
      y,
      width: CARD_WIDTH,
      height: cardHeight,
    };
    positionedTables.push(placed);
    positionedByKey.set(`${table.schema}.${table.name}`, placed);
  }

  const positionedEdges: PositionedSchemaEdge[] = [];
  for (const edge of edges) {
    const source = positionedByKey.get(`${edge.sourceSchema}.${edge.sourceTable}`);
    const target = positionedByKey.get(`${edge.targetSchema}.${edge.targetTable}`);
    if (!source || !target) continue;

    const sourceIdx = Math.max(0, source.columns.findIndex((c) => c.name === edge.sourceColumn));
    const targetIdx = Math.max(0, target.columns.findIndex((c) => c.name === edge.targetColumn));
    const y1 = source.y + HEADER_HEIGHT + sourceIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
    const y2 = target.y + HEADER_HEIGHT + targetIdx * ROW_HEIGHT + ROW_HEIGHT / 2;

    const isSelf = source === target;
    let path: string;
    if (isSelf) {
      const startX = source.x + source.width;
      path = `M ${startX} ${y1} C ${startX + 48} ${y1}, ${startX + 48} ${y2}, ${startX} ${y2}`;
    } else if (source.x <= target.x) {
      const startX = source.x + source.width;
      const endX = target.x;
      const midX = (startX + endX) / 2;
      path = `M ${startX} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${endX} ${y2}`;
    } else {
      const startX = source.x;
      const endX = target.x + target.width;
      const midX = (startX + endX) / 2;
      path = `M ${startX} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${endX} ${y2}`;
    }

    positionedEdges.push({
      ...edge,
      path,
      isSelfReferential: isSelf,
    });
  }

  const width = Math.max(720, PADDING * 2 + colCount * CARD_WIDTH + (colCount - 1) * COL_GAP);
  const height = Math.max(360, Math.max(...colHeights) + PADDING);

  return { tables: positionedTables, edges: positionedEdges, width, height };
}
