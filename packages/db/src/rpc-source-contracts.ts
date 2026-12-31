import type { Node, TypeName } from "libpg-query";
import type { FunctionDecl } from "./module";

export interface RpcParameter {
  name: string;
  sqlType: string;
  optional: boolean;
}

export interface RpcColumnContract {
  readonly name: string;
  readonly sqlType: string;
}

export interface RpcGovernanceMeta {
  readonly security?: "invoker" | "definer";
  readonly permission?: string;
  readonly transaction?: "required" | "none";
  readonly audit?: string;
  readonly idempotency?: string;
  readonly tests?: readonly string[];
}

export interface RpcSourceContract {
  name: string;
  identity: string;
  parameters: RpcParameter[];
  returnType: string;
  /** Populated when a function declares `RETURNS TABLE(...)`, `OUT`, or `INOUT` columns. */
  returnColumns?: RpcColumnContract[];
  /** True when the function returns a set of rows (`RETURNS TABLE` or `RETURNS SETOF`). */
  returnsSet?: boolean;
  /** Optional single-source governance metadata parsed from `-- @supacloud ...` headers or SQL security attributes. */
  governance?: RpcGovernanceMeta;
  callable: boolean;
}

function names(nodes: Node[] = []): string[] {
  return nodes.map(node => {
    if (!("String" in node) || typeof node.String.sval !== "string") throw new Error("Invalid SQL identifier");
    return node.String.sval;
  });
}

function typeName(type: TypeName | undefined): string {
  if (!type?.names?.length) throw new Error("Missing SQL type");
  const parts = names(type.names);
  if (parts[0] === "pg_catalog") parts.shift();
  const aliases: Record<string, string> = {
    int2: "smallint", int4: "integer", int8: "bigint", bool: "boolean",
    float4: "real", float8: "double precision", varchar: "character varying",
    timestamptz: "timestamp with time zone", timestamp: "timestamp without time zone",
    timetz: "time with time zone", time: "time without time zone",
  };
  const value = parts.join(".");
  return `${type.setof ? "SETOF " : ""}${aliases[value] ?? value}${type.arrayBounds?.length ? "[]" : ""}`;
}

function qualified(nodes: Node[] | undefined): string {
  const parts = names(nodes);
  // Fail closed rather than emitting ambiguous identities for quoted dotted names.
  if (parts.length !== 2 || parts.some(part => !/^[a-z_][a-z0-9_$]*$/.test(part))) {
    throw new Error("Use an explicit lowercase schema-qualified function name");
  }
  return parts.join(".");
}

/**
 * Parses single-source SQL governance header comments of the form:
 * `-- @supacloud security=invoker permission=case.create audit=case.created idempotency=required transaction=required test=db/tests/case_create.sql`
 */
export function parseRpcGovernanceHeader(sql: string): RpcGovernanceMeta | undefined {
  let security: "invoker" | "definer" | undefined;
  let permission: string | undefined;
  let transaction: "required" | "none" | undefined;
  let audit: string | undefined;
  let idempotency: string | undefined;
  const tests: string[] = [];
  let sawDirective = false;

  for (const rawLine of sql.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("--")) {
      if (trimmed.length > 0) break;
      continue;
    }
    const match = /^--\s*@supacloud\b([\s\S]*)$/.exec(trimmed);
    if (!match) continue;
    sawDirective = true;
    const body = match[1]!.trim();
    for (const token of body.split(/\s+/)) {
      if (!token) continue;
      const eq = token.indexOf("=");
      if (eq <= 0) continue;
      const key = token.slice(0, eq).trim().toLowerCase();
      const val = token.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (!val) continue;
      if (key === "security") {
        if (val !== "invoker" && val !== "definer") {
          throw new Error(`Invalid @supacloud security "${val}" (expected invoker or definer)`);
        }
        security = val;
      } else if (key === "permission") {
        permission = val;
      } else if (key === "transaction") {
        if (val !== "required" && val !== "none") {
          throw new Error(`Invalid @supacloud transaction "${val}" (expected required or none)`);
        }
        transaction = val;
      } else if (key === "audit") {
        audit = val;
      } else if (key === "idempotency") {
        idempotency = val;
      } else if (key === "test" || key === "tests") {
        for (const item of val.split(",").map(s => s.trim()).filter(Boolean)) {
          if (!tests.includes(item)) tests.push(item);
        }
      }
    }
  }

  if (!sawDirective) return undefined;
  return {
    ...(security !== undefined ? { security } : {}),
    ...(permission !== undefined ? { permission } : {}),
    ...(transaction !== undefined ? { transaction } : {}),
    ...(audit !== undefined ? { audit } : {}),
    ...(idempotency !== undefined ? { idempotency } : {}),
    ...(tests.length > 0 ? { tests } : {}),
  };
}

function detectAstSecurityMode(options: Node[] | undefined): "invoker" | "definer" {
  for (const opt of options ?? []) {
    if (!("DefElem" in opt)) continue;
    if ((opt.DefElem.defname ?? "").toLowerCase() === "security") {
      const arg = opt.DefElem.arg;
      const isDefiner =
        (arg && "Boolean" in arg && arg.Boolean.boolval === true)
        || (arg && "Integer" in arg && arg.Integer.ival === 1);
      return isDefiner ? "definer" : "invoker";
    }
  }
  return "invoker";
}

/**
 * Converts a parsed `RpcSourceContract` directly into a `DatabaseModule` `FunctionDecl`,
 * eliminating duplicate manual function registration in `db/modules.ts`.
 */
export function rpcContractToFunctionDecl(
  contract: RpcSourceContract,
  sourcePath: string,
): FunctionDecl {
  const gov = contract.governance;
  return {
    name: contract.name,
    signature: contract.identity,
    source: sourcePath,
    security: gov?.security ?? "invoker",
    ...(gov?.permission !== undefined ? { permission: gov.permission } : {}),
    ...(gov?.transaction !== undefined ? { transaction: gov.transaction } : {}),
    ...(gov?.audit !== undefined ? { audit: gov.audit } : {}),
    ...(gov?.idempotency !== undefined ? { idempotency: gov.idempotency } : {}),
    ...(gov?.tests && gov.tests.length > 0 ? { tests: [...gov.tests] } : {}),
  };
}

/** Tracks explicit top-level DDL only; dynamic SQL and deployed parity need catalog verification. */
export async function migrationFunctionIdentities(sources: readonly string[]): Promise<Set<string>> {
  const identities = new Set<string>();
  const targetIdentity = (node: Node): string => {
    if (!("ObjectWithArgs" in node) || node.ObjectWithArgs.args_unspecified) throw new Error("Migration function changes require an explicit signature");
    const target = node.ObjectWithArgs;
    const types = (target.objargs ?? []).map(argument => {
      if (!("TypeName" in argument)) throw new Error("Invalid migration function type");
      return typeName(argument.TypeName);
    });
    return `${qualified(target.objname)}(${types.join(", ")})`;
  };
  if (sources.length === 0) return identities;
  const { parse } = await import("libpg-query");
  for (const source of sources) {
    for (const { stmt } of (await parse(source)).stmts ?? []) {
      if (!stmt) continue;
      if ("CreateFunctionStmt" in stmt && !stmt.CreateFunctionStmt.is_procedure) {
        const fn = stmt.CreateFunctionStmt;
        const types = (fn.parameters ?? []).flatMap(node => {
          if (!("FunctionParameter" in node)) throw new Error("Invalid migration parameter");
          return ["FUNC_PARAM_OUT", "FUNC_PARAM_TABLE"].includes(node.FunctionParameter.mode ?? "")
            ? [] : [typeName(node.FunctionParameter.argType)];
        });
        identities.add(`${qualified(fn.funcname)}(${types.join(", ")})`);
      } else if ("DropStmt" in stmt && stmt.DropStmt.removeType === "OBJECT_FUNCTION") {
        for (const target of stmt.DropStmt.objects ?? []) identities.delete(targetIdentity(target));
      } else if ("RenameStmt" in stmt && stmt.RenameStmt.renameType === "OBJECT_FUNCTION") {
        const rename = stmt.RenameStmt;
        if (!rename.object || !rename.newname || !/^[a-z_][a-z0-9_$]*$/.test(rename.newname)) throw new Error("Invalid function rename");
        const old = targetIdentity(rename.object);
        identities.delete(old);
        const schema = old.slice(0, old.indexOf("."));
        identities.add(`${schema}.${rename.newname}${old.slice(old.indexOf("("))}`);
      }
    }
  }
  return identities;
}

/** Source declarations, never an assertion about role inheritance or a deployed database. */
export async function rpcSourceContract(sql: string, role: string): Promise<RpcSourceContract> {
  const headerGovernance = parseRpcGovernanceHeader(sql);
  const { parse } = await import("libpg-query");
  const statements = (await parse(sql)).stmts ?? [];
  const functions = statements.flatMap(({ stmt }) => stmt && "CreateFunctionStmt" in stmt ? [stmt.CreateFunctionStmt] : []);
  const fn = functions[0];
  if (functions.length !== 1 || !fn || fn.is_procedure) throw new Error("Each source must declare exactly one function");
  const name = qualified(fn.funcname);
  const astSecurity = detectAstSecurityMode(fn.options);
  if (headerGovernance?.security !== undefined && headerGovernance.security !== astSecurity) {
    throw new Error(
      `RPC governance header security=${headerGovernance.security} contradicts SQL SECURITY ${astSecurity.toUpperCase()} on ${name}`,
    );
  }
  const parameters: RpcParameter[] = [];
  const returnColumns: RpcColumnContract[] = [];
  let tableResult = false;
  let hasTableParam = false;
  let unnamed = false;
  let unnamedReturnCol = false;
  for (const node of fn.parameters ?? []) {
    if (!("FunctionParameter" in node)) throw new Error("Invalid function parameter");
    const parameter = node.FunctionParameter;
    const mode = parameter.mode ?? "";
    const paramSqlType = typeName(parameter.argType);
    if (mode === "FUNC_PARAM_OUT" || mode === "FUNC_PARAM_TABLE") {
      tableResult = true;
      if (mode === "FUNC_PARAM_TABLE") hasTableParam = true;
      if (!parameter.name) unnamedReturnCol = true;
      else returnColumns.push({ name: parameter.name, sqlType: paramSqlType });
      continue;
    }
    if (mode === "FUNC_PARAM_VARIADIC") throw new Error("Variadic RPC contracts require a reviewed adapter");
    if (mode === "FUNC_PARAM_INOUT") {
      tableResult = true;
      if (!parameter.name) unnamedReturnCol = true;
      else returnColumns.push({ name: parameter.name, sqlType: paramSqlType });
    }
    unnamed ||= !parameter.name;
    parameters.push({ name: parameter.name ?? "", sqlType: paramSqlType, optional: parameter.defexpr !== undefined });
  }
  const identity = `${name}(${parameters.map(parameter => parameter.sqlType).join(", ")})`;
  let publicGrant: boolean | undefined;
  let directGrant = false;
  for (const { stmt } of statements) {
    if (!stmt) throw new Error("Missing SQL statement");
    if ("CreateFunctionStmt" in stmt) continue;
    if (!("GrantStmt" in stmt)) throw new Error("Function sources may contain only a function and its EXECUTE ACL");
    const grant = stmt.GrantStmt;
    if (grant.objtype !== "OBJECT_FUNCTION" || grant.targtype !== "ACL_TARGET_OBJECT") throw new Error("Foreign ACL target");
    if (grant.privileges?.some(privilege => !("AccessPriv" in privilege) || privilege.AccessPriv.priv_name !== "execute")) {
      throw new Error("Only EXECUTE function privileges are supported");
    }
    for (const target of grant.objects ?? []) {
      if (!("ObjectWithArgs" in target) || target.ObjectWithArgs.args_unspecified) throw new Error("Explicit ACL signature required");
      const object = target.ObjectWithArgs;
      const types = (object.objargs ?? []).map(argument => {
        if (!("TypeName" in argument)) throw new Error("Invalid ACL argument");
        return typeName(argument.TypeName);
      });
      if (`${qualified(object.objname)}(${types.join(", ")})` !== identity) throw new Error("ACL does not belong to this function");
    }
    if (!grant.is_grant && grant.grant_option) continue;
    for (const node of grant.grantees ?? []) {
      if (!("RoleSpec" in node)) throw new Error("Invalid ACL role");
      if (node.RoleSpec.roletype === "ROLESPEC_PUBLIC") publicGrant = grant.is_grant === true;
      if (node.RoleSpec.rolename === role) directGrant = grant.is_grant === true;
    }
  }
  const returns = tableResult ? "record" : typeName(fn.returnType);
  const returnsSet = Boolean(fn.returnType?.setof) || hasTableParam;
  const internal = unnamed || ["trigger", "event_trigger"].includes(returns);
  if (!internal && publicGrant === undefined) throw new Error(`Explicit PUBLIC EXECUTE grant/revocation required: ${identity}`);
  const effectiveGovernance: RpcGovernanceMeta | undefined = headerGovernance
    ? { ...headerGovernance, security: headerGovernance.security ?? astSecurity }
    : (astSecurity === "definer" ? { security: "definer" } : undefined);
  return {
    name,
    identity,
    parameters,
    returnType: returns,
    ...(tableResult && !unnamedReturnCol && returnColumns.length > 0 ? { returnColumns } : {}),
    ...(returnsSet ? { returnsSet: true } : {}),
    ...(effectiveGovernance !== undefined ? { governance: effectiveGovernance } : {}),
    callable: !internal && (publicGrant === true || directGrant),
  };
}

function classifyPgVectorSqlType(sqlType: string): "vector" | "sparsevec" | null {
  const normalized = sqlType.trim();
  if (/^(?:[a-z_][a-z0-9_$]*\.)?(?:vector|halfvec)(?:\(\s*\d+\s*\))?$/i.test(normalized)) {
    return "vector";
  }
  if (/^(?:[a-z_][a-z0-9_$]*\.)?sparsevec(?:\(\s*\d+\s*\))?$/i.test(normalized)) {
    return "sparsevec";
  }
  return null;
}

export function rpcSqlTypeToTs(sqlType: string): string {
  if (sqlType.startsWith("SETOF ")) return `Array<${rpcSqlTypeToTs(sqlType.slice(6))} | null>`;
  if (sqlType.endsWith("[]")) return `Array<${rpcSqlTypeToTs(sqlType.slice(0, -2))} | null>`;
  const vectorKind = classifyPgVectorSqlType(sqlType);
  if (vectorKind === "vector") return "number[] | string";
  if (vectorKind === "sparsevec") return "string";
  if (["bigint", "numeric", "decimal"].includes(sqlType)) return "number | string";
  if (["smallint", "integer", "real", "double precision"].includes(sqlType)) return "number";
  if (sqlType === "boolean") return "boolean";
  if (sqlType === "void") return "void";
  if (["text", "uuid", "character varying", "character", "date", "interval",
    "timestamp with time zone", "timestamp without time zone", "time with time zone", "time without time zone"].includes(sqlType)) return "string";
  return "unknown";
}

function renderOverloadResultTs(overload: RpcSourceContract): string {
  if (overload.returnColumns && overload.returnColumns.length > 0) {
    if (overload.returnColumns.length === 1 && !overload.returnsSet) {
      const single = overload.returnColumns[0]!;
      return `{ ${JSON.stringify(single.name)}: ${rpcSqlTypeToTs(single.sqlType)} | null } | null`;
    }
    const rowShape = `{ ${overload.returnColumns.map(col => `${JSON.stringify(col.name)}: ${rpcSqlTypeToTs(col.sqlType)} | null`).join("; ")} }`;
    return overload.returnsSet ? `Array<${rowShape}>` : `${rowShape} | null`;
  }
  const base = rpcSqlTypeToTs(overload.returnType);
  if (base === "void") return "void | null";
  return `${base} | null`;
}

export function renderRpcSourceTypes(contracts: readonly RpcSourceContract[]): string {
  const groups = new Map<string, RpcSourceContract[]>();
  for (const contract of contracts.filter(item => item.callable)) {
    groups.set(contract.name, [...(groups.get(contract.name) ?? []), contract]);
  }
  const lines = [
    "// Generated by supacloud-db. Source contracts only; decode untrusted responses.",
    "export interface RpcDefinitions {",
  ];
  for (const [name, overloads] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const shapes = overloads.map(overload => {
      const args = overload.parameters.length
        ? `{ ${overload.parameters.map(parameter => `${JSON.stringify(parameter.name)}${parameter.optional ? "?" : ""}: ${rpcSqlTypeToTs(parameter.sqlType)} | null`).join("; ")} }`
        : "Record<string, never>";
      return `{ args: ${args}; result: ${renderOverloadResultTs(overload)} }`;
    });
    lines.push(`  ${JSON.stringify(name)}: ${shapes.join(" | ")};`);
  }
  lines.push("}", "export type RpcName = keyof RpcDefinitions;",
    'export type RpcArgs<Name extends RpcName> = RpcDefinitions[Name]["args"];',
    'export type RpcResult<Name extends RpcName> = RpcDefinitions[Name]["result"];', "");
  return lines.join("\n");
}

function renderScalarCheckExpr(sqlType: string, valueExpr: string): string {
  if (sqlType.startsWith("SETOF ")) {
    const inner = sqlType.slice(6);
    return `(Array.isArray(${valueExpr}) && ${valueExpr}.every((__el) => __el === null || ${renderScalarCheckExpr(inner, "__el")}))`;
  }
  if (sqlType.endsWith("[]")) {
    const inner = sqlType.slice(0, -2);
    return `(Array.isArray(${valueExpr}) && ${valueExpr}.every((__el) => __el === null || ${renderScalarCheckExpr(inner, "__el")}))`;
  }
  const vectorKind = classifyPgVectorSqlType(sqlType);
  if (vectorKind === "vector") {
    return `((typeof ${valueExpr} === "string") || (Array.isArray(${valueExpr}) && ${valueExpr}.every((__el) => typeof __el === "number" && Number.isFinite(__el))))`;
  }
  if (vectorKind === "sparsevec") {
    return `(typeof ${valueExpr} === "string")`;
  }
  if (["bigint", "numeric", "decimal"].includes(sqlType)) {
    return `((typeof ${valueExpr} === "number" && Number.isFinite(${valueExpr})) || (typeof ${valueExpr} === "string" && /^-?\\d+(?:\\.\\d+)?$/.test(${valueExpr})))`;
  }
  if (["smallint", "integer"].includes(sqlType)) {
    return `(typeof ${valueExpr} === "number" && Number.isInteger(${valueExpr}))`;
  }
  if (["real", "double precision"].includes(sqlType)) {
    return `(typeof ${valueExpr} === "number" && Number.isFinite(${valueExpr}))`;
  }
  if (sqlType === "boolean") {
    return `(typeof ${valueExpr} === "boolean")`;
  }
  if (sqlType === "void") {
    return `(${valueExpr} === undefined || ${valueExpr} === null || ${valueExpr} === "")`;
  }
  if (sqlType === "uuid") {
    return `(typeof ${valueExpr} === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(${valueExpr}))`;
  }
  if (["text", "character varying", "character", "date", "interval",
    "timestamp with time zone", "timestamp without time zone", "time with time zone", "time without time zone"].includes(sqlType)) {
    return `(typeof ${valueExpr} === "string")`;
  }
  return "true";
}

function sanitizeIdent(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, "_");
}

/**
 * Generates a 100% zero-eval, monomorphic static TypeScript validator module
 * for governed RPC inputs and `RETURNS TABLE` / scalar results (AOT & FTL JIT friendly).
 */
export function renderRpcValidatorsModule(contracts: readonly RpcSourceContract[]): string {
  const groups = new Map<string, RpcSourceContract[]>();
  for (const contract of contracts.filter(item => item.callable)) {
    groups.set(contract.name, [...(groups.get(contract.name) ?? []), contract]);
  }
  const lines: string[] = [
    "// Generated by supacloud-db — zero-eval monomorphic RPC validators for AOT and JSC FTL JIT.",
    "",
    "function __isPlainObject(v: unknown): v is Record<string, unknown> {",
    '  return typeof v === "object" && v !== null && !Array.isArray(v);',
    "}",
    "",
  ];

  const registryEntries: string[] = [];

  for (const [name, overloads] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const slug = sanitizeIdent(name);
    const argFnName = `isRpcArgs_${slug}`;
    const resFnName = `isRpcResult_${slug}`;

    const argBranches = overloads.map(overload => {
      if (overload.parameters.length === 0) {
        return "(__isPlainObject(v) && Object.keys(v).length === 0)";
      }
      const allowedKeys = new Set(overload.parameters.map(p => p.name));
      const keyFilter = `Object.keys(v).every((k) => ${JSON.stringify([...allowedKeys])}.includes(k))`;
      const checks = overload.parameters.map(param => {
        const prop = `v[${JSON.stringify(param.name)}]`;
        const typeGuard = renderScalarCheckExpr(param.sqlType, prop);
        return param.optional
          ? `(${prop} === undefined || ${prop} === null || ${typeGuard})`
          : `(Object.prototype.hasOwnProperty.call(v, ${JSON.stringify(param.name)}) && (${prop} === null || ${typeGuard}))`;
      });
      return `(__isPlainObject(v) && ${keyFilter} && ${checks.join(" && ")})`;
    });

    const resBranches = overloads.map(overload => {
      if (overload.returnColumns && overload.returnColumns.length > 0) {
        const rowChecks = overload.returnColumns.map(col => {
          const prop = `__row[${JSON.stringify(col.name)}]`;
          return `(Object.prototype.hasOwnProperty.call(__row, ${JSON.stringify(col.name)}) && (${prop} === null || ${renderScalarCheckExpr(col.sqlType, prop)}))`;
        });
        const rowPred = `(__isPlainObject(__row) && ${rowChecks.join(" && ")})`;
        if (overload.returnsSet) {
          return `(Array.isArray(v) && v.every((__row) => ${rowPred}))`;
        }
        return `(v === null || ((__row): boolean => ${rowPred})(v))`;
      }
      return `(v === null || ${renderScalarCheckExpr(overload.returnType, "v")})`;
    });

    lines.push(
      `export function ${argFnName}(v: unknown): boolean {`,
      `  return ${argBranches.join(" || ")};`,
      `}`,
      "",
      `export function ${resFnName}(v: unknown): boolean {`,
      `  return ${resBranches.join(" || ")};`,
      `}`,
      "",
    );
    registryEntries.push(`  ${JSON.stringify(name)}: { validateArgs: ${argFnName}, validateResult: ${resFnName} },`);
  }

  lines.push(
    "export const RPC_STATIC_VALIDATORS: Readonly<Record<string, { readonly validateArgs: (v: unknown) => boolean; readonly validateResult: (v: unknown) => boolean }>> = Object.freeze({",
    ...registryEntries,
    "});",
    "",
  );
  return lines.join("\n");
}
