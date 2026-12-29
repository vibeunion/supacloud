import {
  parseFirst,
  type ColumnConstraint,
  type CreateColumnDef,
  type DataTypeDef,
  type Statement,
  type TableConstraint,
} from "pgsql-ast-parser";

export interface CodegenColumn {
  name: string;
  type: string;
  nullable: boolean;
  hasDefault: boolean;
  isPrimaryKey: boolean;
}

export interface CodegenTableSpec {
  schema: string;
  table: string;
  columns: CodegenColumn[];
}

function toPascalCase(value: string): string {
  return value
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("") || "Record";
}

function toCamelCase(value: string): string {
  const pascal = toPascalCase(value);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

function matchDollarQuoteTag(sql: string, index: number): string | null {
  if (sql[index] !== "$") return null;
  const match = /^\$(?:[A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*)?\$/u.exec(sql.slice(index));
  return match ? match[0] : null;
}

/**
 * Splits a multi-statement PostgreSQL script at top-level semicolons while preserving
 * `--` line comments, nested `/* ... *\/` block comments, `'...'` / `E'...'` strings,
 * `"..."` identifiers, `$tag$...$tag$` dollar-quoted blocks, and parenthesized groups.
 */
function splitPostgreSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  const len = sql.length;
  let start = 0;
  let i = 0;
  let parenDepth = 0;

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      let blockDepth = 1;
      i += 2;
      while (i < len && blockDepth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          blockDepth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          blockDepth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }

    if ((ch === "e" || ch === "E") && next === "'") {
      i += 2;
      while (i < len) {
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "$") {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const closeIdx = sql.indexOf(tag, i + tag.length);
        i = closeIdx === -1 ? len : closeIdx + tag.length;
        continue;
      }
    }

    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }

    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }

    if (ch === ";" && parenDepth === 0) {
      const chunk = sql.slice(start, i).trim();
      if (chunk.length > 0) statements.push(chunk);
      start = i + 1;
      i += 1;
      continue;
    }

    i += 1;
  }

  const tail = sql.slice(start).trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

/**
 * Normalizes `$tag$...$tag$` dollar-quoted string literals inside a `CREATE TABLE`
 * statement into standard SQL `'...'` literals so `pgsql-ast-parser` can parse
 * dollar-quoted `DEFAULT` and `CHECK` expressions without `codeblock` token errors.
 */
function normalizeDollarQuotedStringsInCreateTable(stmtSql: string): string {
  if (!stmtSql.includes("$")) return stmtSql;
  let out = "";
  const len = stmtSql.length;
  let i = 0;

  while (i < len) {
    const ch = stmtSql[i]!;
    const next = stmtSql[i + 1];

    if (ch === "-" && next === "-") {
      const start = i;
      i += 2;
      while (i < len && stmtSql[i] !== "\n") i += 1;
      out += stmtSql.slice(start, i);
      continue;
    }

    if (ch === "/" && next === "*") {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (stmtSql[i] === "/" && stmtSql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (stmtSql[i] === "*" && stmtSql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += stmtSql.slice(start, i);
      continue;
    }

    if ((ch === "e" || ch === "E") && next === "'") {
      const start = i;
      i += 2;
      while (i < len) {
        if (stmtSql[i] === "\\") {
          i += 2;
          continue;
        }
        if (stmtSql[i] === "'" && stmtSql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (stmtSql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += stmtSql.slice(start, i);
      continue;
    }

    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < len) {
        if (stmtSql[i] === "'" && stmtSql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (stmtSql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += stmtSql.slice(start, i);
      continue;
    }

    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        if (stmtSql[i] === '"' && stmtSql[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (stmtSql[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      out += stmtSql.slice(start, i);
      continue;
    }

    if (ch === "$") {
      const tag = matchDollarQuoteTag(stmtSql, i);
      if (tag) {
        const closeIdx = stmtSql.indexOf(tag, i + tag.length);
        if (closeIdx !== -1) {
          const body = stmtSql.slice(i + tag.length, closeIdx);
          out += `'${body.replaceAll("'", "''")}'`;
          i = closeIdx + tag.length;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function formatPgDataType(dt: DataTypeDef): string {
  if (dt.kind === "array") {
    return `${formatPgDataType(dt.arrayOf)}[]`;
  }
  const base = dt.name || "text";
  if (dt.config && dt.config.length > 0) {
    const args = dt.config.join(", ");
    const spaceIdx = base.indexOf(" ");
    if (spaceIdx > 0 && base.toLowerCase().startsWith("timestamp")) {
      return `${base.slice(0, spaceIdx)}(${args})${base.slice(spaceIdx)}`;
    }
    return `${base}(${args})`;
  }
  return base;
}

const SERIAL_TYPE_RE = /\b(?:smallserial|bigserial|serial|serial2|serial4|serial8)\b/i;

function extractColumnSpecFromAst(col: CreateColumnDef, pkColumns: Set<string>): CodegenColumn {
  const colName = col.name.name;
  const rawType = formatPgDataType(col.dataType);
  const constraints: readonly ColumnConstraint[] = col.constraints ?? [];
  const isPrimaryKey = constraints.some((c) => c.type === "primary key");
  const hasNotNull = constraints.some((c) => c.type === "not null");
  const hasExplicitNull = constraints.some((c) => c.type === "null");
  const isSerial = SERIAL_TYPE_RE.test(rawType);
  const notNull = isPrimaryKey || isSerial || (hasNotNull && !hasExplicitNull);
  const hasDefault =
    isSerial
    || constraints.some((c) => c.type === "default" || c.type === "add generated");

  if (isPrimaryKey) {
    pkColumns.add(colName);
  }

  return {
    name: colName,
    type: rawType || "text",
    nullable: !notNull,
    hasDefault,
    isPrimaryKey,
  };
}

/**
 * Extracts table & column definitions from SQL `CREATE TABLE` DDL statements
 * using `pgsql-ast-parser` (100% synchronous and browser-safe).
 */
export function parseCreateTableSql(sql: string): CodegenTableSpec[] {
  if (!sql.trim()) return [];
  const specs: CodegenTableSpec[] = [];

  for (const rawStmt of splitPostgreSqlStatements(sql)) {
    const normalizedStmt = normalizeDollarQuotedStringsInCreateTable(rawStmt);
    let ast: Statement | undefined;
    try {
      ast = parseFirst(normalizedStmt);
    } catch {
      continue;
    }
    if (!ast || ast.type !== "create table") continue;

    const schema = ast.name.schema ?? "public";
    const table = ast.name.name;
    const pkColumns = new Set<string>();
    const columns: CodegenColumn[] = [];

    for (const item of ast.columns) {
      if (item.kind === "column") {
        columns.push(extractColumnSpecFromAst(item, pkColumns));
      }
    }

    const tableConstraints: readonly TableConstraint[] = ast.constraints ?? [];
    for (const tc of tableConstraints) {
      if (tc.type === "primary key") {
        for (const col of tc.columns) {
          pkColumns.add(col.name);
        }
      }
    }

    if (columns.length > 0) {
      specs.push({
        schema,
        table,
        columns: columns.map((col) => ({
          ...col,
          isPrimaryKey: col.isPrimaryKey || pkColumns.has(col.name),
          nullable: pkColumns.has(col.name) ? false : col.nullable,
        })),
      });
    }
  }

  return specs;
}

function mapPgTypeToTypeBox(pgType: string): { schemaExpr: string; tsType: string; sample: string } {
  const normalized = pgType.toLowerCase().replace(/\([^)]*\)/g, "").replace(/\[\]$/, "").trim();
  const isArray = /\[\]$/.test(pgType.trim());
  let base: { schemaExpr: string; tsType: string; sample: string };
  if (["int2", "int4", "integer", "smallint", "serial", "smallserial"].includes(normalized)) {
    base = { schemaExpr: "Type.Integer()", tsType: "number", sample: "1" };
  } else if (["float4", "float8", "real", "double precision", "numeric", "decimal"].includes(normalized)) {
    base = { schemaExpr: "Type.Number()", tsType: "number", sample: "0" };
  } else if (["bool", "boolean"].includes(normalized)) {
    base = { schemaExpr: "Type.Boolean()", tsType: "boolean", sample: "true" };
  } else if (["json", "jsonb"].includes(normalized)) {
    base = { schemaExpr: "Type.Record(Type.String(), Type.Unknown())", tsType: "Record<string, unknown>", sample: "{}" };
  } else if (normalized === "uuid") {
    base = { schemaExpr: 'Type.String({ format: "uuid" })', tsType: "string", sample: '"00000000-0000-4000-8000-000000000001"' };
  } else if (normalized.includes("timestamp") || normalized === "timestamptz" || normalized === "date") {
    base = { schemaExpr: 'Type.String({ format: "date-time" })', tsType: "string", sample: '"2026-01-01T00:00:00Z"' };
  } else {
    base = { schemaExpr: "Type.String()", tsType: "string", sample: '"example"' };
  }
  if (isArray) {
    return {
      schemaExpr: `Type.Array(${base.schemaExpr})`,
      tsType: `${base.tsType}[]`,
      sample: `[${base.sample}]`,
    };
  }
  return base;
}

/**
 * Generates strict closed TypeBox contracts (`RowSchema`, `CreateInputSchema`, `UpdateInputSchema`).
 */
export function generateTypeBoxContract(spec: CodegenTableSpec): string {
  const pascal = toPascalCase(spec.table);
  const rowFields = spec.columns.map((col) => {
    const mapped = mapPgTypeToTypeBox(col.type);
    const expr = col.nullable ? `Type.Union([${mapped.schemaExpr}, Type.Null()])` : mapped.schemaExpr;
    return `  ${col.name}: ${expr},`;
  });
  const createFields = spec.columns
    .filter((col) => !(col.isPrimaryKey && col.hasDefault))
    .map((col) => {
      const mapped = mapPgTypeToTypeBox(col.type);
      const expr = col.nullable ? `Type.Union([${mapped.schemaExpr}, Type.Null()])` : mapped.schemaExpr;
      const optional = col.nullable || col.hasDefault;
      return `  ${col.name}: ${optional ? `Type.Optional(${expr})` : expr},`;
    });
  const updateFields = spec.columns
    .filter((col) => !col.isPrimaryKey)
    .map((col) => {
      const mapped = mapPgTypeToTypeBox(col.type);
      const expr = col.nullable ? `Type.Union([${mapped.schemaExpr}, Type.Null()])` : mapped.schemaExpr;
      return `  ${col.name}: Type.Optional(${expr}),`;
    });

  return [
    'import { Type, type Static } from "typebox";',
    "",
    `export const ${pascal}RowSchema = Type.Object({`,
    ...rowFields,
    "}, { additionalProperties: false });",
    "",
    `export const Create${pascal}InputSchema = Type.Object({`,
    ...createFields,
    "}, { additionalProperties: false });",
    "",
    `export const Update${pascal}InputSchema = Type.Object({`,
    ...updateFields,
    "}, { additionalProperties: false });",
    "",
    `export type ${pascal}Row = Static<typeof ${pascal}RowSchema>;`,
    `export type Create${pascal}Input = Static<typeof Create${pascal}InputSchema>;`,
    `export type Update${pascal}Input = Static<typeof Update${pascal}InputSchema>;`,
  ].join("\n");
}

/**
 * Generates a compliant `@supacloud/commands` durable Command handler bound to
 * `transaction.db` and validated with the TypeBox input schema.
 */
export function generateDurableCommandSnippet(spec: CodegenTableSpec): string {
  const pascal = toPascalCase(spec.table);
  const camel = toCamelCase(spec.table);
  const editableCols = spec.columns.filter((col) => !(col.isPrimaryKey && col.hasDefault));
  const insertCols = editableCols.map((col) => col.name);
  const placeholders = insertCols.map((_, idx) => `$${idx + 1}`).join(", ");
  const values = insertCols.map((col) => `input.${col} ?? null`).join(", ");
  const qualified = `${spec.schema}.${spec.table}`;

  return [
    'import { defineCommand } from "@supacloud/app";',
    `import { Create${pascal}InputSchema, type Create${pascal}Input, type ${pascal}Row } from "./${spec.table}.contract";`,
    "",
    `export const create${pascal}Command = defineCommand({`,
    `  name: "${spec.table}.create",`,
    `  input: Create${pascal}InputSchema,`,
    `  async handle({ input, transaction }: { input: Create${pascal}Input; transaction: { db: { query: <T>(sql: string, params?: readonly unknown[]) => Promise<{ rows: T[] }> } } }) {`,
    "    const result = await transaction.db.query<" + pascal + "Row>(",
    `      "INSERT INTO ${qualified} (${insertCols.join(", ")}) VALUES (${placeholders}) RETURNING *",`,
    `      [${values}],`,
    "    );",
    `    const ${camel} = result.rows[0];`,
    `    if (!${camel}) throw new Error("Failed to insert ${spec.table}");`,
    `    return ${camel};`,
    "  },",
    "});",
  ].join("\n");
}

/**
 * Generates a typed `@supabase/supabase-js` client helper with Realtime
 * `postgres_changes` reactive subscription for the target table.
 */
export function generateTypedSdkSnippet(spec: CodegenTableSpec, apiUrl: string): string {
  const pascal = toPascalCase(spec.table);
  const camel = toCamelCase(spec.table);
  const sampleFields = spec.columns
    .filter((col) => !(col.isPrimaryKey && col.hasDefault))
    .slice(0, 3)
    .map((col) => `  ${col.name}: ${mapPgTypeToTypeBox(col.type).sample},`);

  return [
    'import { createClient } from "@supabase/supabase-js";',
    `import type { ${pascal}Row, Create${pascal}Input } from "./${spec.table}.contract";`,
    "",
    `const supabase = createClient("${apiUrl}", process.env.PUBLIC_SUPABASE_ANON_KEY ?? "");`,
    "",
    `export async function list${pascal}(): Promise<${pascal}Row[]> {`,
    `  const { data, error } = await supabase.from("${spec.table}").select("*").limit(50);`,
    "  if (error) throw error;",
    `  return (data ?? []) as ${pascal}Row[];`,
    "}",
    "",
    `export async function insert${pascal}(input: Create${pascal}Input): Promise<${pascal}Row> {`,
    `  const { data, error } = await supabase.from("${spec.table}").insert(input).select().single();`,
    "  if (error) throw error;",
    `  return data as ${pascal}Row;`,
    "}",
    "",
    `// Reactive Realtime subscription (auto-updates local state on INSERT/UPDATE/DELETE)`,
    `export function subscribe${pascal}(onChange: () => void): () => void {`,
    "  const channel = supabase",
    `    .channel("${spec.schema}:${spec.table}:changes")`,
    `    .on("postgres_changes", { event: "*", schema: "${spec.schema}", table: "${spec.table}" }, () => onChange())`,
    "    .subscribe();",
    "  return () => { void supabase.removeChannel(channel); };",
    "}",
    "",
    `// Example payload for ${camel}:`,
    "// {",
    ...sampleFields.map((line) => `// ${line}`),
    "// }",
  ].join("\n");
}

function mapPgTypeToPython(pgType: string): string {
  const norm = pgType.toLowerCase();
  if (/^(int|smallint|serial|int2|int4)/.test(norm)) return "int";
  if (/^(float|double|real|numeric|decimal)/.test(norm)) return "float";
  if (/^(bool)/.test(norm)) return "bool";
  if (/^(json)/.test(norm)) return "dict[str, Any]";
  return "str";
}

function mapPgTypeToGo(pgType: string): string {
  const norm = pgType.toLowerCase();
  if (/^(int|smallint|bigint|serial|bigserial|int2|int4|int8)/.test(norm)) return "int64";
  if (/^(float|double|real|numeric|decimal)/.test(norm)) return "float64";
  if (/^(bool)/.test(norm)) return "bool";
  if (/^(json)/.test(norm)) return "map[string]any";
  return "string";
}

function mapPgTypeToDart(pgType: string): string {
  const norm = pgType.toLowerCase();
  if (/^(int|smallint|bigint|serial|bigserial|int2|int4|int8)/.test(norm)) return "int";
  if (/^(float|double|real|numeric|decimal)/.test(norm)) return "double";
  if (/^(bool)/.test(norm)) return "bool";
  if (/^(json)/.test(norm)) return "Map<String, dynamic>";
  return "String";
}

export function generatePythonClientSnippet(spec: CodegenTableSpec, apiUrl: string): string {
  const pascal = toPascalCase(spec.table);
  const reqCols = spec.columns.filter((c) => !c.nullable);
  const optCols = spec.columns.filter((c) => c.nullable);
  const fields = [
    ...reqCols.map((c) => `    ${c.name}: ${mapPgTypeToPython(c.type)}`),
    ...optCols.map((c) => `    ${c.name}: Optional[${mapPgTypeToPython(c.type)}] = None`),
  ];

  return [
    "from dataclasses import dataclass",
    "import json",
    "from typing import Any, Optional",
    "from urllib.request import Request, urlopen",
    "",
    "@dataclass(frozen=True)",
    `class ${pascal}:`,
    ...(fields.length > 0 ? fields : ["    pass"]),
    "",
    `def list_${spec.table}(access_token: str, limit: int = 50) -> list[dict[str, Any]]:`,
    `    req = Request("${apiUrl}/rest/v1/${spec.table}?select=*&limit=" + str(limit), headers={`,
    '        "apikey": "<PUBLIC_ANON_KEY>",',
    '        "Authorization": f"Bearer {access_token}",',
    "    })",
    "    with urlopen(req) as resp:",
    "        return json.loads(resp.read().decode('utf-8'))",
  ].join("\n");
}

export function generateGoClientSnippet(spec: CodegenTableSpec, apiUrl: string): string {
  const pascal = toPascalCase(spec.table);
  const fields = spec.columns.map((c) => {
    const goTy = mapPgTypeToGo(c.type);
    const typeExpr = c.nullable && goTy !== "map[string]any" ? `*${goTy}` : goTy;
    const omit = c.nullable ? ",omitempty" : "";
    return `\t${toPascalCase(c.name)} ${typeExpr} \`json:"${c.name}${omit}"\``;
  });

  return [
    "package client",
    "",
    "import (",
    '\t"context"',
    '\t"encoding/json"',
    '\t"net/http"',
    ")",
    "",
    `type ${pascal} struct {`,
    ...fields,
    "}",
    "",
    `func List${pascal}(ctx context.Context, accessToken string) ([]${pascal}, error) {`,
    `\treq, err := http.NewRequestWithContext(ctx, http.MethodGet, "${apiUrl}/rest/v1/${spec.table}?select=*&limit=50", nil)`,
    "\tif err != nil { return nil, err }",
    '\treq.Header.Set("apikey", "<PUBLIC_ANON_KEY>")',
    '\treq.Header.Set("Authorization", "Bearer "+accessToken)',
    "\tresp, err := http.DefaultClient.Do(req)",
    "\tif err != nil { return nil, err }",
    "\tdefer resp.Body.Close()",
    `\tvar rows []${pascal}`,
    "\treturn rows, json.NewDecoder(resp.Body).Decode(&rows)",
    "}",
  ].join("\n");
}

export function generateFlutterClientSnippet(spec: CodegenTableSpec, apiUrl: string): string {
  const pascal = toPascalCase(spec.table);
  const fields = spec.columns.map(
    (c) => `  final ${mapPgTypeToDart(c.type)}${c.nullable ? "?" : ""} ${toCamelCase(c.name)};`,
  );
  const ctorParams = spec.columns.map(
    (c) => `    ${c.nullable ? "" : "required "}this.${toCamelCase(c.name)},`,
  );
  const fromJson = spec.columns.map((c) => {
    const dt = mapPgTypeToDart(c.type);
    return `    ${toCamelCase(c.name)}: json['${c.name}'] as ${dt}${c.nullable ? "?" : ""},`;
  });

  return [
    "import 'dart:convert';",
    "import 'package:http/http.dart' as http;",
    "",
    `class ${pascal} {`,
    ...fields,
    "",
    `  const ${pascal}({`,
    ...ctorParams,
    "  });",
    "",
    `  factory ${pascal}.fromJson(Map<String, dynamic> json) => ${pascal}(`,
    ...fromJson,
    "  );",
    "}",
    "",
    `Future<List<${pascal}>> list${pascal}(String accessToken) async {`,
    `  final res = await http.get(`,
    `    Uri.parse('${apiUrl}/rest/v1/${spec.table}?select=*&limit=50'),`,
    "    headers: {'apikey': '<PUBLIC_ANON_KEY>', 'Authorization': 'Bearer $accessToken'},",
    "  );",
    `  final list = jsonDecode(res.body) as List<dynamic>;`,
    `  return list.map((e) => ${pascal}.fromJson(e as Map<String, dynamic>)).toList();`,
    "}",
  ].join("\n");
}
