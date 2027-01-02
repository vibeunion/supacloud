export function quoteSqlIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function formatSqlLiteral(raw: string, dataType = "text"): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.toUpperCase() === "NULL") return "NULL";
  const lowerType = dataType.toLowerCase();
  if (
    (lowerType.includes("int") ||
      lowerType.includes("numeric") ||
      lowerType.includes("decimal") ||
      lowerType.includes("float") ||
      lowerType.includes("double") ||
      lowerType.includes("real")) &&
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    return trimmed;
  }
  if (lowerType.includes("bool")) {
    const lower = trimmed.toLowerCase();
    if (lower === "true" || lower === "false") return lower;
  }
  return `'${raw.replaceAll("'", "''")}'`;
}

export interface TableColumnSqlMeta {
  column_name: string;
  data_type?: string;
  udt_name?: string;
  is_primary_key?: boolean;
}

export function buildInsertRowSql(
  schema: string,
  tableName: string,
  values: Record<string, string>,
  columns: readonly TableColumnSqlMeta[],
): string {
  const typeMap = new Map(columns.map((c) => [c.column_name, c.data_type || c.udt_name || "text"]));
  const entries = Object.entries(values).filter(([, val]) => val !== "");
  const fqTable = `${quoteSqlIdentifier(schema)}.${quoteSqlIdentifier(tableName)}`;
  if (entries.length === 0) {
    return `INSERT INTO ${fqTable} DEFAULT VALUES RETURNING *;`;
  }
  const cols = entries.map(([col]) => quoteSqlIdentifier(col)).join(", ");
  const vals = entries.map(([col, val]) => formatSqlLiteral(val, typeMap.get(col))).join(", ");
  return `INSERT INTO ${fqTable} (${cols}) VALUES (${vals}) RETURNING *;`;
}

export function buildUpdateRowSql(
  schema: string,
  tableName: string,
  pkColumn: string,
  pkValue: string,
  updates: Record<string, string>,
  columns: readonly TableColumnSqlMeta[],
): string {
  const typeMap = new Map(columns.map((c) => [c.column_name, c.data_type || c.udt_name || "text"]));
  const fqTable = `${quoteSqlIdentifier(schema)}.${quoteSqlIdentifier(tableName)}`;
  const entries = Object.entries(updates).filter(([col]) => col !== pkColumn);
  if (entries.length === 0) {
    throw new Error("No columns specified for update");
  }
  const sets = entries
    .map(([col, val]) => `${quoteSqlIdentifier(col)} = ${formatSqlLiteral(val, typeMap.get(col))}`)
    .join(", ");
  return `UPDATE ${fqTable} SET ${sets} WHERE ${quoteSqlIdentifier(pkColumn)} = ${formatSqlLiteral(pkValue, typeMap.get(pkColumn))} RETURNING *;`;
}

export function buildDeleteRowSql(
  schema: string,
  tableName: string,
  pkColumn: string,
  pkValue: string,
  columns: readonly TableColumnSqlMeta[],
): string {
  const typeMap = new Map(columns.map((c) => [c.column_name, c.data_type || c.udt_name || "text"]));
  const fqTable = `${quoteSqlIdentifier(schema)}.${quoteSqlIdentifier(tableName)}`;
  return `DELETE FROM ${fqTable} WHERE ${quoteSqlIdentifier(pkColumn)} = ${formatSqlLiteral(pkValue, typeMap.get(pkColumn))} RETURNING *;`;
}
