import type { TSchema } from "typebox";
import { Type } from "typebox";
import { Value } from "typebox/value";

function recordPayload(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

export function quoteIdentifier(value: unknown, label: string): string {
    return `"${validatedIdentifier(value, label)}"`;
}

export function validatedIdentifier(value: unknown, label: string): string {
    if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value)) {
        throw new Error(`Invalid ${label} identifier`);
    }
    return value;
}

export function validateColumnDefinitions(value: unknown): string {
    if (typeof value !== "string") throw new Error("Invalid column definitions");
    const columns = value.trim();
    if (!columns || columns.length > 16_384) throw new Error("Invalid column definitions");
    if (
        /[;\0]/.test(columns)
        || /--|\/\*|\*\//.test(columns)
        || /\b(?:ALTER|CREATE|DROP|GRANT|REVOKE|TRUNCATE|COPY|CALL|DO)\b/i.test(columns)
    ) {
        throw new Error("Unsafe column definitions");
    }
    return columns;
}

export function buildRlsPolicySql(
    qualifiedTable: string,
    policyMode: "deny_all" | "owner",
    ownerColumnValue: unknown,
): string {
    const policyNames = [
        "Enable ALL for authenticated",
        "SupaCloud owner select",
        "SupaCloud owner insert",
        "SupaCloud owner update",
        "SupaCloud owner delete",
    ];
    const dropPolicies = policyNames
        .map((name) => `DROP POLICY IF EXISTS "${name}" ON ${qualifiedTable};`)
        .join(" ");
    if (policyMode === "deny_all") return dropPolicies;

    const ownerColumn = quoteIdentifier(ownerColumnValue, "owner column");
    const predicate = `auth.uid() IS NOT NULL AND auth.uid() = ${ownerColumn}`;
    return `${dropPolicies}
      CREATE POLICY "SupaCloud owner select" ON ${qualifiedTable} FOR SELECT TO authenticated USING (${predicate});
      CREATE POLICY "SupaCloud owner insert" ON ${qualifiedTable} FOR INSERT TO authenticated WITH CHECK (${predicate});
      CREATE POLICY "SupaCloud owner update" ON ${qualifiedTable} FOR UPDATE TO authenticated USING (${predicate}) WITH CHECK (${predicate});
      CREATE POLICY "SupaCloud owner delete" ON ${qualifiedTable} FOR DELETE TO authenticated USING (${predicate});`;
}

// ── Format Helpers ──
export function formatDatabaseLintReport(data: unknown): string {
    if (!data || typeof data !== "object") return JSON.stringify(data, null, 2);
    const d = data as {
        schema?: string;
        total_issues?: number;
        danger_count?: number;
        warning_count?: number;
        info_count?: number;
        issues?: Array<{
            type: string;
            severity: string;
            category: string;
            schema_name: string;
            object_name: string;
            detail: string;
            recommendation: string;
            fix_sql: string;
        }>;
    };

    if (!d.issues || d.issues.length === 0) {
        return "✅ Database Lint: No issues found! Schema follows best practices for RLS, primary keys, and function security.";
    }

    const lines: string[] = [];
    const icon = (d.danger_count || 0) > 0 ? "🔴" : (d.warning_count || 0) > 0 ? "🟡" : "ℹ️";
    lines.push(`${icon} Database Lint (${d.schema || "public"}): ${d.total_issues} issue(s) detected [${d.danger_count || 0} Danger, ${d.warning_count || 0} Warning, ${d.info_count || 0} Info]`);
    lines.push("");

    for (const issue of d.issues) {
        const itemIcon = issue.severity === "danger" ? "🔴" : issue.severity === "warning" ? "🟡" : "ℹ️";
        lines.push(`  ${itemIcon} [${issue.severity.toUpperCase()}] ${issue.schema_name}.${issue.object_name} (${issue.type})`);
        lines.push(`     Detail: ${issue.detail}`);
        lines.push(`     Recommendation: ${issue.recommendation}`);
        if (issue.fix_sql) {
            lines.push(`     Fix SQL: ${issue.fix_sql}`);
        }
        lines.push("");
    }

    return lines.join("\n").trimEnd();
}

export function formatModuleCheckReport(data: unknown): string {
    const result = recordPayload(data);
    const reports = Array.isArray(result?.["reports"]) ? result["reports"] : [];
    const lines: string[] = [];
    for (const raw of reports) {
        const report = recordPayload(raw);
        if (!report) continue;
        const name = typeof report["module"] === "string" ? report["module"] : "unknown";
        const ok = report["ok"] === true;
        lines.push(`module: ${name} (${ok ? "ok" : "FAILED"})`);
        const issues = Array.isArray(report["issues"]) ? report["issues"] : [];
        if (issues.length === 0) lines.push("  no issues");
        for (const rawIssue of issues) {
            const issue = recordPayload(rawIssue);
            if (!issue) continue;
            const severity = typeof issue["severity"] === "string" ? issue["severity"] : "error";
            const code = typeof issue["code"] === "string" ? issue["code"] : "unknown";
            const object = typeof issue["object"] === "string" ? issue["object"] : "?";
            const message = typeof issue["message"] === "string" ? issue["message"] : "";
            lines.push(`  ${severity} ${code} ${object} ${message}`);
        }
    }
    return lines.length > 0 ? lines.join("\n") : JSON.stringify(data, null, 2);
}

export function formatRpcCatalog(data: unknown): string {
    if (!data || typeof data !== "object") return JSON.stringify(data, null, 2);
    const d = data as {
        schemas?: string[];
        total_rpcs?: number;
        commands?: number;
        queries?: number;
        internal?: number;
        rpcs?: Array<{
            schema_name: string;
            function_name: string;
            identity_args: string;
            arguments_display: string;
            return_type: string;
            volatility: string;
            security: string;
            search_path: string | null;
            inferred_kind: string;
            smart_tags: Record<string, unknown>;
        }>;
    };

    if (!d.rpcs || d.rpcs.length === 0) {
        return `No RPC functions found in schema(s): ${(d.schemas || []).join(", ")}`;
    }

    const lines: string[] = [];
    lines.push(`📋 RPC Catalog (${d.total_rpcs || d.rpcs.length} total: ${d.commands || 0} commands, ${d.queries || 0} queries, ${d.internal || 0} internal)`);
    lines.push("");

    for (const rpc of d.rpcs) {
        const kindBadge = rpc.inferred_kind === "command" ? "⚡ [COMMAND]" : rpc.inferred_kind === "query" ? "🔍 [QUERY]" : "🔒 [INTERNAL]";
        const secBadge = rpc.security === "DEFINER" ? "🛡️ DEFINER" : "👤 INVOKER";
        lines.push(`  ${kindBadge} ${rpc.schema_name}.${rpc.function_name}(${rpc.identity_args}) -> ${rpc.return_type}`);
        lines.push(`     Security: ${secBadge} | Volatility: ${rpc.volatility}${rpc.search_path ? ` | search_path: ${rpc.search_path}` : ""}`);
        const tagEntries = Object.entries(rpc.smart_tags || {});
        if (tagEntries.length > 0) {
            lines.push(`     Tags: ${tagEntries.map(([k, v]) => `@${k}${v === true ? "" : ` ${v}`}`).join(", ")}`);
        }
    }

    return lines.join("\n");
}

export function formatSqlResult(data: unknown): string {
    if (!data || typeof data !== "object") return JSON.stringify(data, null, 2);
    const r = data as { rows?: unknown[]; rowCount?: number };
    if (r.rows?.length) return `✅ ${r.rowCount || r.rows.length} row(s):\n\n${JSON.stringify(r.rows, null, 2)}`;
    if (r.rows && r.rows.length === 0) return "✅ Query OK. No rows returned.";
    return JSON.stringify(data, null, 2);
}

function responseRows<T extends TSchema>(data: unknown, rowSchema: T) {
    const rows = recordPayload(data)?.["rows"];
    const schema = Type.Array(rowSchema);
    if (!Value.Check(schema, rows)) throw new Error("Invalid database response: unexpected rows");
    return Value.Decode(schema, rows);
}

const authUserSchema = Type.Object({
    id: Type.String(),
    email: Type.Union([Type.String(), Type.Null()]),
    role: Type.Union([Type.String(), Type.Null()]),
    created_at: Type.String(),
    phone: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    email_confirmed_at: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    last_sign_in_at: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    is_sso_user: Type.Optional(Type.Boolean()),
    raw_user_meta_data: Type.Optional(Type.Unknown()),
});

export function formatTableList(data: unknown, schemas: string[]): string {
    const rows = responseRows(data, Type.Object({ schema: Type.String(), table: Type.String() }));
    if (!rows.length) return `No tables in: ${schemas.join(", ")}`;
    const grouped: Record<string, string[]> = {};
    for (const r of rows) { (grouped[r.schema] ??= []).push(r.table); }
    let out: string = "📋 Tables:\n\n";
    for (const [s, ts] of Object.entries(grouped)) { out += `Schema: ${s}\n${ts.map(t => `  - ${t}`).join("\n")}\n\n`; }
    return out;
}

export function formatColumnsList(data: unknown, schema: string, table: string): string {
    const rows = responseRows(data, Type.Object({
        column_name: Type.String(), data_type: Type.String(), is_nullable: Type.String(),
        character_maximum_length: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
        column_default: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }));
    if (!rows.length) return `No columns for ${schema}.${table}`;
    let out = `📋 Columns for ${schema}.${table}:\n\n`;
    for (const c of rows) {
        const type = c.character_maximum_length ? `${c.data_type}(${c.character_maximum_length})` : c.data_type;
        out += `  - ${c.column_name}: ${type} ${c.is_nullable === "YES" ? "NULL" : "NOT NULL"}${c.column_default ? ` DEFAULT ${c.column_default}` : ""}\n`;
    }
    return out;
}

export function formatIndexList(data: unknown): string {
    const rows = responseRows(data, Type.Object({ indexname: Type.String(), indexdef: Type.String() }));
    if (!rows.length) return "No indexes.";
    return "📇 Indexes:\n\n" + rows.map((i) => `  - ${i.indexname}\n    ${i.indexdef}\n`).join("\n");
}

export function formatConstraintList(data: unknown): string {
    const rows = responseRows(data, Type.Object({ name: Type.String(), type: Type.String(), definition: Type.String() }));
    if (!rows.length) return "No constraints.";
    const types: Record<string, string> = { p: "PK", f: "FK", u: "UNIQUE", c: "CHECK" };
    return "🔗 Constraints:\n\n" + rows.map((c) => `  - ${c.name} (${types[c.type] || c.type})\n    ${c.definition}\n`).join("\n");
}

export interface SvadminColumnMeta {
    name: string;
    type: string;
    nullable: boolean;
    isPrimary: boolean;
    defaultValue?: string | null;
    isForeignKey: boolean;
    referencesResource?: string;
}

export function buildSvadminColumns(colData: unknown, conData: unknown): SvadminColumnMeta[] {
    const colRows = responseRows(colData, Type.Object({
        column_name: Type.String(),
        data_type: Type.String(),
        is_nullable: Type.String(),
        character_maximum_length: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
        column_default: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }));

    const conRows = responseRows(conData, Type.Object({
        name: Type.String(),
        type: Type.String(),
        definition: Type.String(),
    }));

    const pkConstraint = conRows.find((c) => c.type === "p");
    const pkCols = new Set<string>();
    if (pkConstraint) {
        const match = pkConstraint.definition.match(/\(([^)]+)\)/);
        if (match?.[1]) {
            match[1].split(",").map((s) => s.trim().replace(/"/g, "")).forEach((c) => pkCols.add(c));
        }
    }

    const fkMap = new Map<string, string>();
    for (const c of conRows) {
        if (c.type === "f") {
            const match = c.definition.match(/FOREIGN KEY\s*\(([^)]+)\)\s*REFERENCES\s*([^(]+)/i);
            if (match?.[1] && match?.[2]) {
                const colName = match[1].trim().replace(/"/g, "");
                const refTable = match[2].trim().split(".").pop()?.replace(/"/g, "") ?? "";
                fkMap.set(colName, refTable);
            }
        }
    }

    return colRows.map((c) => {
        const isPrimary = pkCols.has(c.column_name) || c.column_name === "id";
        const ref = fkMap.get(c.column_name);
        return {
            name: c.column_name,
            type: c.data_type,
            nullable: c.is_nullable === "YES",
            isPrimary,
            ...(c.column_default ? { defaultValue: c.column_default } : {}),
            isForeignKey: Boolean(ref || c.column_name.endsWith("_id")),
            ...(ref ? { referencesResource: ref } : {}),
        };
    });
}

export function formatSvadminSchemaExport(table: string, columns: SvadminColumnMeta[]): string {
    const payload = {
        resource: table,
        sourceType: "databaseColumns",
        columns,
    };
    return `SVAdmin schema for '${table}'\n\n` +
        `Pass this object to svadmin_generateResource. The CLI does not generate the resource.\n` +
        `${JSON.stringify(payload, null, 2)}\n\n` +
        `Column metadata (${columns.length}):\n` +
        columns.map((c) => `  - ${c.name}: ${c.type}${c.isPrimary ? " [PK]" : ""}${c.isForeignKey ? ` [FK -> ${c.referencesResource ?? "inferred"}]` : ""}${c.nullable ? " (nullable)" : " (required)"}`).join("\n");
}

export function formatExtensionList(data: unknown): string {
    const rows = responseRows(data, Type.Object({ name: Type.String(), version: Type.String(), schema: Type.String() }));
    if (!rows.length) return "No extensions.";
    return "🔌 Extensions:\n\n" + rows.map((e) => `  - ${e.name} v${e.version} (${e.schema})`).join("\n");
}

export function formatRlsStatus(data: unknown): string {
    const rows = responseRows(data, Type.Object({ tablename: Type.String(), rls_enabled: Type.Boolean() }));
    if (!rows.length) return "No tables.";
    return "🔒 RLS Status:\n\n" + rows.map((t) => `  - ${t.tablename}: ${t.rls_enabled ? "✅ ON" : "❌ OFF"}`).join("\n");
}

export function formatRlsPolicies(data: unknown, schema: string, table: string): string {
    const rows = responseRows(data, Type.Object({
        policyname: Type.String(), cmd: Type.String(), permissive: Type.String(),
        roles: Type.Optional(Type.Array(Type.String())),
        qual: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        with_check: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }));
    if (!rows.length) return `No RLS policies on ${schema}.${table}.`;
    let out = `🛡️ RLS Policies on ${schema}.${table}:\n\n`;
    for (const p of rows) {
        out += `  - ${p.policyname} (${p.cmd}, ${p.permissive})\n    Roles: ${p.roles?.join(", ") || "PUBLIC"}\n`;
        if (p.qual) out += `    USING: ${p.qual}\n`;
        if (p.with_check) out += `    WITH CHECK: ${p.with_check}\n`;
        out += "\n";
    }
    return out;
}

export function formatAuthUsers(data: unknown): string {
    const rows = responseRows(data, authUserSchema);
    if (!rows.length) return "No users.";
    let out: string = "👥 Auth Users:\n\n";
    for (const u of rows) {
        out += `  ${u.email_confirmed_at ? "✅" : "⏳"} ${u.email} (${u.role})\n      ID: ${u.id}\n      Created: ${u.created_at}\n`;
        if (u.last_sign_in_at) out += `      Last login: ${u.last_sign_in_at}\n`;
        out += "\n";
    }
    return out;
}

export function formatSingleUser(data: unknown): string {
    const user = responseRows(data, authUserSchema)[0];
    if (!user) return "User not found.";
    let out = `👤 ${user.email}\n  ID: ${user.id}\n  Role: ${user.role}\n  Phone: ${user.phone || "N/A"}\n`;
    out += `  Confirmed: ${user.email_confirmed_at || "Pending"}\n  Created: ${user.created_at}\n`;
    out += `  Last login: ${user.last_sign_in_at || "Never"}\n  SSO: ${user.is_sso_user ? "Yes" : "No"}\n`;
    if (user.raw_user_meta_data) out += `  Meta: ${JSON.stringify(user.raw_user_meta_data, null, 2)}\n`;
    return out;
}

export function formatConnections(data: unknown): string {
    const rows = responseRows(data, Type.Object({
        pid: Type.Union([Type.String(), Type.Number()]),
        usename: Type.Union([Type.String(), Type.Null()]),
        client_addr: Type.Union([Type.String(), Type.Null()]),
        state: Type.Union([Type.String(), Type.Null()]),
        query: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }));
    if (!rows.length) return "No active connections.";
    let out = `🔗 Connections (${rows.length}):\n\n`;
    for (const c of rows) {
        out += `  [${c.pid}] ${c.usename}@${c.client_addr} | ${c.state}\n`;
        if (c.query && c.state === "active") out += `      ${c.query.substring(0, 100)}${c.query.length > 100 ? "..." : ""}\n`;
    }
    return out;
}

export function formatDbStats(data: unknown): string {
    const rows = responseRows(data, Type.Object({
        schemaname: Type.String(), table_name: Type.String(),
        row_count: Type.Union([Type.Number(), Type.String()]),
        total_size: Type.String(), table_size: Type.String(), index_size: Type.String(),
    }));
    if (!rows.length) return "No stats.";
    let out: string = "📊 Stats:\n\n  Table                          | Rows      | Total      | Table      | Index\n  -------------------------------|-----------|------------|------------|----------\n";
    for (const t of rows) {
        out += `  ${`${t.schemaname}.${t.table_name}`.padEnd(30)} | ${String(t.row_count || 0).padStart(9)} | ${t.total_size.padStart(10)} | ${t.table_size.padStart(10)} | ${t.index_size.padStart(10)}\n`;
    }
    return out;
}

export function formatMigrations(data: unknown): string {
    const rows = recordPayload(data)?.["rows"];
    if (!Array.isArray(rows)) return "No migrations.";
    if (!rows.length) return "No migrations.";
    return "📝 Migrations:\n\n" + rows.map((raw) => {
        const row = recordPayload(raw);
        return `  - ${String(row?.["version"] ?? "unknown")} (${String(row?.["applied_at"] ?? "unknown")})`;
    }).join("\n");
}

export function generateTypeScriptTypes(data: unknown, schemas: string[]): string {
    const rawRows = recordPayload(data)?.["rows"];
    const rows = Array.isArray(rawRows) ? rawRows : [];
    const tables: Record<string, Record<string, { type: string; nullable: boolean }>> = {};
    for (const rawColumn of rows) {
        const column = recordPayload(rawColumn);
        if (typeof column?.["table_schema"] !== "string"
            || typeof column["table_name"] !== "string"
            || typeof column["column_name"] !== "string"
            || typeof column["data_type"] !== "string") continue;
        const udtName = typeof column["udt_name"] === "string" ? column["udt_name"] : undefined;
        const key = `${column["table_schema"]}.${column["table_name"]}`;
        (tables[key] ??= {})[column["column_name"]] = {
            type: pgToTs(column["data_type"], udtName),
            nullable: column["is_nullable"] === "YES",
        };
    }
    let out = `// Types from ${schemas.join(", ")} (information_schema)\n`;
    out += "// Compatibility snapshot, not a canonical database contract.\n";
    out += "// Use supacloud-db generate/check for source contracts and runtime decoders for trust boundaries.\n\n";
    for (const [key, cols] of Object.entries(tables)) {
        const tableName = key.split(".")[1];
        if (tableName === undefined) continue;
        const name = tableName.split(/[-_]+/).map((word) => {
            const first = word[0];
            return first === undefined ? "" : first.toUpperCase() + word.slice(1);
        }).join("");
        out += `export interface ${name} {\n`;
        for (const [col, info] of Object.entries(cols)) out += `  ${col}: ${info.type}${info.nullable ? " | null" : ""};\n`;
        out += "}\n\n";
    }
    return out;
}

function pgToTs(t: string, udtName?: string): string {
    const lower = t.toLowerCase();
    const udt = udtName?.toLowerCase();
    if (/^(?:vector|halfvec)\s*(?:\(\s*\d+\s*\))?$/.test(lower) || udt === "vector" || udt === "halfvec") {
        return "number[] | string";
    }
    if (/^sparsevec\s*(?:\(\s*\d+\s*\))?$/.test(lower) || udt === "sparsevec") {
        return "string";
    }
    if (lower === "array" && (udt === "_vector" || udt === "_halfvec")) {
        return "(number[] | string)[]";
    }
    const m: Record<string, string> = {
        smallint: "number", integer: "number", real: "number", "double precision": "number",
        bigint: "bigint | string",
        numeric: "string", money: "string",
        boolean: "boolean",
        text: "string", "character varying": "string", character: "string", "character varying[]": "string[]",
        uuid: "string", name: "string", citext: "string",
        date: "string", time: "string", "time with time zone": "string",
        timestamp: "string", "timestamp with time zone": "string", timestamptz: "string",
        bytea: "Uint8Array",
        json: "unknown", jsonb: "unknown",
    };
    return m[lower] || "unknown";
}
