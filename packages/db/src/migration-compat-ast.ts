import type { Node, RangeVar } from "libpg-query";

export interface HostedCompatStorageBucketSqlLimit {
  readonly bucketId: string;
  readonly fileSizeLimit: number;
}

export interface HostedCompatMigrationSqlAnalysis {
  readonly createdPublicTables: readonly string[];
  readonly droppedTables: readonly string[];
  readonly rlsEnabledTables: readonly string[];
  readonly rlsDisabledTables: readonly string[];
  readonly createdExtensions: readonly string[];
  readonly storageBucketLimits: readonly HostedCompatStorageBucketSqlLimit[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeRangeVarTableRef(relation: RangeVar | undefined): string | null {
  const relname = relation?.relname;
  if (!relname) return null;
  const schema = (relation.schemaname || "public").toLowerCase();
  return `${schema}.${relname.toLowerCase()}`;
}

function isStorageBucketsRelation(relation: RangeVar | undefined): boolean {
  if (!relation?.relname || relation.relname.toLowerCase() !== "buckets") return false;
  if (!relation.schemaname) return true;
  return relation.schemaname.toLowerCase() === "storage";
}

function extractStringNodeValue(node: unknown): string | null {
  if (!isRecord(node)) return null;
  const strNode = node["String"];
  if (isRecord(strNode) && typeof strNode["sval"] === "string") {
    return strNode["sval"];
  }
  return null;
}

function extractConstStringLiteral(node: unknown): string | null {
  let cur: unknown = node;
  while (isRecord(cur) && isRecord(cur["TypeCast"])) {
    cur = cur["TypeCast"]["arg"];
  }
  if (!isRecord(cur) || !isRecord(cur["A_Const"])) return null;
  const aConst = cur["A_Const"];
  if (aConst["isnull"] === true) return null;
  if (isRecord(aConst["sval"]) && typeof aConst["sval"]["sval"] === "string") {
    return aConst["sval"]["sval"];
  }
  return null;
}

function evaluateStorageByteSizeAstNode(
  node: unknown,
  parseByteSize?: (raw: string) => number | null,
): number | null {
  let cur: unknown = node;
  while (isRecord(cur) && isRecord(cur["TypeCast"])) {
    cur = cur["TypeCast"]["arg"];
  }
  if (!isRecord(cur)) return null;

  if (isRecord(cur["A_Const"])) {
    const aConst = cur["A_Const"];
    if (aConst["isnull"] === true) return null;
    if (isRecord(aConst["ival"])) {
      const val = typeof aConst["ival"]["ival"] === "number" ? aConst["ival"]["ival"] : 0;
      return Number.isSafeInteger(val) && val > 0 ? val : null;
    }
    if (isRecord(aConst["sval"]) && typeof aConst["sval"]["sval"] === "string") {
      return parseByteSize ? parseByteSize(aConst["sval"]["sval"]) : null;
    }
    return null;
  }

  if (isRecord(cur["A_Expr"])) {
    const expr = cur["A_Expr"];
    const nameList = Array.isArray(expr["name"]) ? expr["name"] : [];
    const op = nameList.length === 1 ? extractStringNodeValue(nameList[0]) : null;
    if (op === "*") {
      const left = evaluateStorageByteSizeAstNode(expr["lexpr"], parseByteSize);
      const right = evaluateStorageByteSizeAstNode(expr["rexpr"], parseByteSize);
      if (left !== null && right !== null) {
        const product = left * right;
        return Number.isSafeInteger(product) && product > 0 ? product : null;
      }
    }
  }

  return null;
}

function extractBucketIdFromWhereClause(whereNode: unknown): string | null {
  if (!isRecord(whereNode)) return null;
  if (isRecord(whereNode["A_Expr"])) {
    const expr = whereNode["A_Expr"];
    const nameList = Array.isArray(expr["name"]) ? expr["name"] : [];
    const op = nameList.length === 1 ? extractStringNodeValue(nameList[0]) : null;
    if (op === "=") {
      const matchColAndVal = (colCandidate: unknown, valCandidate: unknown): string | null => {
        if (!isRecord(colCandidate) || !isRecord(colCandidate["ColumnRef"])) return null;
        const fields = Array.isArray(colCandidate["ColumnRef"]["fields"])
          ? colCandidate["ColumnRef"]["fields"]
          : [];
        const lastField = fields.length > 0 ? extractStringNodeValue(fields[fields.length - 1]) : null;
        if (!lastField || (lastField.toLowerCase() !== "id" && lastField.toLowerCase() !== "name")) {
          return null;
        }
        return extractConstStringLiteral(valCandidate);
      };
      return (
        matchColAndVal(expr["lexpr"], expr["rexpr"])
        ?? matchColAndVal(expr["rexpr"], expr["lexpr"])
      );
    }
  }
  if (isRecord(whereNode["BoolExpr"])) {
    const boolExpr = whereNode["BoolExpr"];
    if (boolExpr["boolop"] === "AND_EXPR" && Array.isArray(boolExpr["args"])) {
      for (const arg of boolExpr["args"]) {
        const found = extractBucketIdFromWhereClause(arg);
        if (found) return found;
      }
    }
  }
  return null;
}

/**
 * Analyzes a PostgreSQL migration file via `libpg-query` AST (`CreateStmt`, `DropStmt`,
 * `AlterTableStmt`, `CreateExtensionStmt`, `InsertStmt`, `UpdateStmt`) so multi-action
 * `ALTER TABLE ... ADD COLUMN ..., ENABLE ROW LEVEL SECURITY;`, multi-table `DROP TABLE a, b;`,
 * comments, and `$tag$...$tag$` PL/pgSQL function bodies are handled without regex false positives.
 */
export async function analyzeHostedCompatMigrationSql(
  sql: string,
  options?: {
    readonly parseByteSize?: (raw: string) => number | null;
  },
): Promise<HostedCompatMigrationSqlAnalysis> {
  if (!sql.trim()) {
    return {
      createdPublicTables: [],
      droppedTables: [],
      rlsEnabledTables: [],
      rlsDisabledTables: [],
      createdExtensions: [],
      storageBucketLimits: [],
    };
  }

  const { parse } = await import("libpg-query");
  const parsed = await parse(sql);

  const createdPublicTables: string[] = [];
  const droppedTables: string[] = [];
  const rlsEnabledTables: string[] = [];
  const rlsDisabledTables: string[] = [];
  const createdExtensions: string[] = [];
  const storageBucketLimits: HostedCompatStorageBucketSqlLimit[] = [];

  for (const rawStmt of parsed.stmts ?? []) {
    const stmt: Node | undefined = rawStmt.stmt;
    if (!stmt || !isRecord(stmt)) continue;

    if ("CreateStmt" in stmt && stmt.CreateStmt) {
      const ref = normalizeRangeVarTableRef(stmt.CreateStmt.relation);
      if (ref && ref.startsWith("public.")) {
        createdPublicTables.push(ref);
      }
      continue;
    }

    if ("DropStmt" in stmt && stmt.DropStmt) {
      if (stmt.DropStmt.removeType === "OBJECT_TABLE") {
        for (const obj of stmt.DropStmt.objects ?? []) {
          if (!("List" in obj) || !obj.List) continue;
          const items = obj.List.items ?? [];
          const names = items
            .map((item) => extractStringNodeValue(item))
            .filter((s): s is string => s !== null);
          if (names.length === 1) {
            droppedTables.push(`public.${names[0]!.toLowerCase()}`);
          } else if (names.length >= 2) {
            droppedTables.push(
              `${names[names.length - 2]!.toLowerCase()}.${names[names.length - 1]!.toLowerCase()}`,
            );
          }
        }
      }
      continue;
    }

    if ("AlterTableStmt" in stmt && stmt.AlterTableStmt) {
      const ref = normalizeRangeVarTableRef(stmt.AlterTableStmt.relation);
      if (!ref) continue;
      for (const cmdNode of stmt.AlterTableStmt.cmds ?? []) {
        if (!("AlterTableCmd" in cmdNode) || !cmdNode.AlterTableCmd) continue;
        const subtype = cmdNode.AlterTableCmd.subtype;
        if (subtype === "AT_EnableRowSecurity") {
          rlsEnabledTables.push(ref);
        } else if (subtype === "AT_DisableRowSecurity") {
          rlsDisabledTables.push(ref);
        }
      }
      continue;
    }

    if ("CreateExtensionStmt" in stmt && stmt.CreateExtensionStmt) {
      const ext = stmt.CreateExtensionStmt.extname?.trim().toLowerCase();
      if (ext) createdExtensions.push(ext);
      continue;
    }

    if ("InsertStmt" in stmt && stmt.InsertStmt) {
      const ins = stmt.InsertStmt;
      if (!isStorageBucketsRelation(ins.relation)) continue;
      const colNames = (ins.cols ?? []).map((colNode) => {
        if ("ResTarget" in colNode && colNode.ResTarget?.name) {
          return colNode.ResTarget.name.toLowerCase();
        }
        return "";
      });
      const idIdx = colNames.indexOf("id") !== -1 ? colNames.indexOf("id") : colNames.indexOf("name");
      const limitIdx = colNames.indexOf("file_size_limit");
      if (idIdx === -1 || limitIdx === -1) continue;

      const selectNode = ins.selectStmt;
      if (!selectNode || !("SelectStmt" in selectNode) || !selectNode.SelectStmt) continue;
      const valuesLists = selectNode.SelectStmt.valuesLists ?? [];
      for (const tupleNode of valuesLists) {
        if (!("List" in tupleNode) || !tupleNode.List) continue;
        const items = tupleNode.List.items ?? [];
        const bucketId = extractConstStringLiteral(items[idIdx]);
        const fileSizeLimit = evaluateStorageByteSizeAstNode(items[limitIdx], options?.parseByteSize);
        if (bucketId && fileSizeLimit !== null) {
          storageBucketLimits.push({ bucketId, fileSizeLimit });
        }
      }
      continue;
    }

    if ("UpdateStmt" in stmt && stmt.UpdateStmt) {
      const upd = stmt.UpdateStmt;
      if (!isStorageBucketsRelation(upd.relation)) continue;
      let limitVal: number | null = null;
      for (const targetNode of upd.targetList ?? []) {
        if ("ResTarget" in targetNode && targetNode.ResTarget?.name?.toLowerCase() === "file_size_limit") {
          limitVal = evaluateStorageByteSizeAstNode(targetNode.ResTarget.val, options?.parseByteSize);
        }
      }
      const bucketId = extractBucketIdFromWhereClause(upd.whereClause);
      if (bucketId && limitVal !== null) {
        storageBucketLimits.push({ bucketId, fileSizeLimit: limitVal });
      }
    }
  }

  return {
    createdPublicTables,
    droppedTables,
    rlsEnabledTables,
    rlsDisabledTables,
    createdExtensions,
    storageBucketLimits,
  };
}
