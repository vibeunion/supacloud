//! Full ReBAC v1.2 recursive graph codegen, Data-Plane TypeScript contract emitter,
//! `sqlparser 0.55` PG18 DDL -> ZModel reverse converter, and Catalog drift reconciler.
//!
//! Replaces `packages/db/src/{rebac-codegen,data-plane-codegen,sql-to-zmodel,reconcile}.ts`.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlparser::ast::{ColumnOption, DataType, Statement};
use sqlparser::dialect::PostgreSqlDialect;
use sqlparser::parser::Parser;
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogColumnSpec {
    pub name: String,
    pub pg_type: String,
    pub nullable: bool,
    pub is_primary_key: bool,
    pub is_unique: bool,
    pub has_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogTableSpec {
    pub schema: String,
    pub table: String,
    pub columns: Vec<CatalogColumnSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RebacPermissionRule {
    Direct {
        relation: String,
    },
    Union {
        relations: Vec<String>,
    },
    TupleToUserset {
        tupleset_relation: String,
        computed_permission: String,
        target_namespace: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebacNamespaceSpec {
    pub namespace: String,
    pub relations: Vec<String>,
    pub permissions: BTreeMap<String, RebacPermissionRule>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebacCodegenBundle {
    pub digest_sha256: String,
    pub pg18_sql: String,
    pub typescript_contracts: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogDriftItem {
    pub kind: String,
    pub target: String,
    pub destructive: bool,
    pub suggested_sql: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogReconcileReport {
    pub in_sync: bool,
    pub additive_sql: Vec<String>,
    pub drifts: Vec<CatalogDriftItem>,
}

fn to_pascal_case(snake: &str) -> String {
    snake
        .split(['_', '-'])
        .filter(|seg| !seg.is_empty())
        .map(|seg| {
            let mut chars = seg.chars();
            match chars.next() {
                Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect()
}

fn normalize_pg_type_and_ts_zmodel(dt: &DataType) -> (String, &'static str, &'static str) {
    let raw = dt.to_string().to_ascii_lowercase();
    if raw.contains("uuid") {
        ("uuid".to_owned(), "string", "String")
    } else if raw.contains("bool") {
        ("boolean".to_owned(), "boolean", "Boolean")
    } else if raw.contains("bigint") || raw.contains("int8") {
        ("bigint".to_owned(), "number", "BigInt")
    } else if raw.contains("int") || raw.contains("serial") {
        ("integer".to_owned(), "number", "Int")
    } else if raw.contains("numeric")
        || raw.contains("decimal")
        || raw.contains("double")
        || raw.contains("real")
        || raw.contains("float")
    {
        ("numeric".to_owned(), "number", "Float")
    } else if raw.contains("json") {
        ("jsonb".to_owned(), "Record<string, unknown>", "Json")
    } else if raw.contains("timestamp") || raw.contains("date") {
        ("timestamptz".to_owned(), "string", "DateTime")
    } else {
        ("text".to_owned(), "string", "String")
    }
}

fn ts_type_for_pg(pg_type: &str) -> &'static str {
    match pg_type {
        "boolean" => "boolean",
        "bigint" | "integer" | "numeric" => "number",
        "jsonb" => "Record<string, unknown>",
        _ => "string",
    }
}

fn zmodel_type_for_pg(pg_type: &str) -> &'static str {
    match pg_type {
        "boolean" => "Boolean",
        "bigint" => "BigInt",
        "integer" => "Int",
        "numeric" => "Float",
        "jsonb" => "Json",
        "timestamptz" => "DateTime",
        _ => "String",
    }
}

pub fn parse_pg_tables_from_sql(sql: &str) -> Result<Vec<CatalogTableSpec>, String> {
    let dialect = PostgreSqlDialect {};
    let statements =
        Parser::parse_sql(&dialect, sql).map_err(|e| format!("PostgreSQL AST parse error: {e}"))?;
    let mut tables = Vec::new();

    for stmt in statements {
        if let Statement::CreateTable(ct) = stmt {
            let idents: Vec<String> = ct
                .name
                .0
                .iter()
                .map(|part| part.to_string().trim_matches('"').to_owned())
                .collect();
            let (schema, table) = match idents.as_slice() {
                [only] => ("public".to_owned(), only.clone()),
                [sch, tbl, ..] => (sch.clone(), tbl.clone()),
                [] => continue,
            };

            let mut table_pk_cols: Vec<String> = Vec::new();
            for constraint in &ct.constraints {
                if let sqlparser::ast::TableConstraint::PrimaryKey { columns, .. } = constraint {
                    for col in columns {
                        table_pk_cols.push(col.value.clone());
                    }
                }
            }

            let mut columns = Vec::new();
            for col in &ct.columns {
                let col_name = col.name.value.clone();
                let (pg_type, _, _) = normalize_pg_type_and_ts_zmodel(&col.data_type);
                let mut is_pk = table_pk_cols.contains(&col_name);
                let mut is_unique = false;
                let mut not_null = false;
                let mut has_default = col
                    .data_type
                    .to_string()
                    .to_ascii_lowercase()
                    .contains("serial");

                for opt_def in &col.options {
                    match &opt_def.option {
                        ColumnOption::NotNull => not_null = true,
                        ColumnOption::Unique { is_primary, .. } => {
                            if *is_primary {
                                is_pk = true;
                                not_null = true;
                            } else {
                                is_unique = true;
                            }
                        }
                        ColumnOption::Default(_) => has_default = true,
                        _ => {}
                    }
                }
                if is_pk {
                    not_null = true;
                }
                columns.push(CatalogColumnSpec {
                    name: col_name,
                    pg_type,
                    nullable: !not_null,
                    is_primary_key: is_pk,
                    is_unique,
                    has_default,
                });
            }

            tables.push(CatalogTableSpec {
                schema,
                table,
                columns,
            });
        }
    }

    Ok(tables)
}

pub fn convert_pg_sql_to_zmodel(sql: &str) -> Result<String, String> {
    let tables = parse_pg_tables_from_sql(sql)?;
    let mut out =
        String::from("// Auto-generated ZModel from PostgreSQL 18+ DDL by supacloud-db\n");
    for tbl in tables {
        let model_name = to_pascal_case(&tbl.table);
        out.push_str(&format!("\nmodel {model_name} {{\n"));
        for col in &tbl.columns {
            let zt = zmodel_type_for_pg(&col.pg_type);
            let opt = if col.nullable { "?" } else { "" };
            let mut attrs = Vec::new();
            if col.is_primary_key {
                attrs.push("@id");
            }
            if col.is_unique && !col.is_primary_key {
                attrs.push("@unique");
            }
            if col.pg_type == "uuid" && col.has_default {
                attrs.push("@default(uuid())");
            } else if col.pg_type == "timestamptz" && col.has_default {
                attrs.push("@default(now())");
            }
            let suffix = if attrs.is_empty() {
                String::new()
            } else {
                format!(" {}", attrs.join(" "))
            };
            out.push_str(&format!("  {} {zt}{opt}{suffix}\n", col.name));
        }
        out.push_str(&format!("  @@map(\"{}\")\n", tbl.table));
        if tbl.columns.iter().any(|c| c.name == "tenant_id") {
            out.push_str("  @@meta(\"supacloud:tenantKey\", \"tenant_id\")\n");
        }
        out.push_str("}\n");
    }
    Ok(out)
}

pub fn emit_data_plane_ts_contracts(tables: &[CatalogTableSpec]) -> String {
    let mut out = String::from(
        "// Auto-generated zero-any Data-Plane TypeScript contracts by supacloud-db\n\nexport interface DatabaseTables {\n",
    );
    for tbl in tables {
        out.push_str(&format!(
            "  readonly \"{}\": {{\n    readonly Row: {{\n",
            tbl.table
        ));
        for col in &tbl.columns {
            let ts = ts_type_for_pg(&col.pg_type);
            let null_union = if col.nullable { " | null" } else { "" };
            out.push_str(&format!("      readonly {}: {ts}{null_union};\n", col.name));
        }
        out.push_str("    };\n    readonly Insert: {\n");
        for col in &tbl.columns {
            let ts = ts_type_for_pg(&col.pg_type);
            let optional = if col.nullable || col.has_default {
                "?"
            } else {
                ""
            };
            let null_union = if col.nullable { " | null" } else { "" };
            out.push_str(&format!(
                "      readonly {}{optional}: {ts}{null_union};\n",
                col.name
            ));
        }
        out.push_str("    };\n    readonly Update: {\n");
        for col in &tbl.columns {
            let ts = ts_type_for_pg(&col.pg_type);
            let null_union = if col.nullable { " | null" } else { "" };
            out.push_str(&format!(
                "      readonly {}?: {ts}{null_union};\n",
                col.name
            ));
        }
        out.push_str("    };\n  };\n");
    }
    out.push_str("}\n");
    out
}

pub fn emit_rebac_v12_graph_bundle(
    namespaces: &[RebacNamespaceSpec],
) -> Result<RebacCodegenBundle, String> {
    let mut sql = String::from(
        r#"-- Generated by supacloud-db ReBAC v1.2 recursive graph compiler (PG18+)
CREATE SCHEMA IF NOT EXISTS app_rebac;

CREATE TABLE IF NOT EXISTS app_rebac.relation_tuples (
    namespace text NOT NULL,
    object_id text NOT NULL,
    relation text NOT NULL,
    subject_namespace text NOT NULL,
    subject_id text NOT NULL,
    subject_relation text NOT NULL DEFAULT '',
    expires_at timestamptz,
    PRIMARY KEY (namespace, object_id, relation, subject_namespace, subject_id, subject_relation)
);

CREATE OR REPLACE FUNCTION app_rebac.check_graph_permission(
    p_namespace text,
    p_object_id text,
    p_relations text[],
    p_subject_id text,
    p_max_depth integer DEFAULT 12
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
    WITH RECURSIVE reach(ns, obj_id, rel, subj_ns, subj_id, subj_rel, depth) AS (
        SELECT t.namespace, t.object_id, t.relation, t.subject_namespace, t.subject_id, t.subject_relation, 1
        FROM app_rebac.relation_tuples t
        WHERE t.namespace = p_namespace
          AND t.object_id = p_object_id
          AND t.relation = ANY(p_relations)
          AND (t.expires_at IS NULL OR t.expires_at > now())
        UNION
        SELECT t.namespace, t.object_id, t.relation, t.subject_namespace, t.subject_id, t.subject_relation, r.depth + 1
        FROM reach r
        JOIN app_rebac.relation_tuples t
          ON t.namespace = r.subj_ns
         AND t.object_id = r.subj_id
         AND (r.subj_rel = '' OR t.relation = r.subj_rel)
        WHERE r.depth < LEAST(GREATEST(p_max_depth, 1), 16)
          AND (t.expires_at IS NULL OR t.expires_at > now())
    )
    SELECT EXISTS (
        SELECT 1 FROM reach WHERE subj_id = p_subject_id AND subj_rel = ''
    );
$$;
"#,
    );

    let mut ts = String::from(
        "// Auto-generated ReBAC v1.2 TypeScript namespace contracts\n\nexport interface RebacNamespacePermissions {\n",
    );

    for ns in namespaces {
        if ns.namespace.trim().is_empty() {
            return Err("ReBAC namespace name cannot be empty".to_owned());
        }
        let rel_union: Vec<String> = ns
            .relations
            .iter()
            .map(|r| format!("\"{}\"", r.replace('"', "")))
            .collect();
        let perm_union: Vec<String> = ns
            .permissions
            .keys()
            .map(|p| format!("\"{}\"", p.replace('"', "")))
            .collect();
        ts.push_str(&format!(
            "  readonly \"{}\": {{\n    readonly relation: {};\n    readonly permission: {};\n  }};\n",
            ns.namespace,
            if rel_union.is_empty() {
                "never".to_owned()
            } else {
                rel_union.join(" | ")
            },
            if perm_union.is_empty() {
                "never".to_owned()
            } else {
                perm_union.join(" | ")
            }
        ));

        for (perm_name, rule) in &ns.permissions {
            let fn_ident = format!(
                "check_{}_{}",
                ns.namespace.replace('-', "_"),
                perm_name.replace('-', "_")
            );
            let esc_ns = ns.namespace.replace('\'', "''");
            let body_expr = match rule {
                RebacPermissionRule::Direct { relation } => format!(
                    "app_rebac.check_graph_permission('{esc_ns}', p_object_id, ARRAY['{}'], p_subject_id)",
                    relation.replace('\'', "''")
                ),
                RebacPermissionRule::Union { relations } => {
                    let arr: Vec<String> = relations
                        .iter()
                        .map(|r| format!("'{}'", r.replace('\'', "''")))
                        .collect();
                    format!(
                        "app_rebac.check_graph_permission('{esc_ns}', p_object_id, ARRAY[{}], p_subject_id)",
                        arr.join(", ")
                    )
                }
                RebacPermissionRule::TupleToUserset {
                    tupleset_relation,
                    computed_permission,
                    target_namespace,
                } => format!(
                    "EXISTS (SELECT 1 FROM app_rebac.relation_tuples p WHERE p.namespace = '{esc_ns}' AND p.object_id = p_object_id AND p.relation = '{}' AND app_rebac.check_graph_permission('{}', p.subject_id, ARRAY['{}'], p_subject_id))",
                    tupleset_relation.replace('\'', "''"),
                    target_namespace.replace('\'', "''"),
                    computed_permission.replace('\'', "''")
                ),
            };

            sql.push_str(&format!(
                "\nCREATE OR REPLACE FUNCTION app_rebac.{fn_ident}(p_object_id text, p_subject_id text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT {body_expr}; $$;\n"
            ));
        }
    }

    ts.push_str("}\n");
    let mut hasher = Sha256::new();
    hasher.update(sql.as_bytes());
    hasher.update(ts.as_bytes());

    Ok(RebacCodegenBundle {
        digest_sha256: hex::encode(hasher.finalize()),
        pg18_sql: sql,
        typescript_contracts: ts,
    })
}

pub fn reconcile_table_catalogs(
    desired: &[CatalogTableSpec],
    observed: &[CatalogTableSpec],
) -> CatalogReconcileReport {
    let desired_map: BTreeMap<(&str, &str), &CatalogTableSpec> = desired
        .iter()
        .map(|t| ((t.schema.as_str(), t.table.as_str()), t))
        .collect();
    let observed_map: BTreeMap<(&str, &str), &CatalogTableSpec> = observed
        .iter()
        .map(|t| ((t.schema.as_str(), t.table.as_str()), t))
        .collect();

    let mut additive_sql = Vec::new();
    let mut drifts = Vec::new();

    for (&(schema, table), d_tbl) in &desired_map {
        match observed_map.get(&(schema, table)) {
            None => {
                let cols_ddl: Vec<String> = d_tbl
                    .columns
                    .iter()
                    .map(|c| {
                        format!(
                            "\"{}\" {}{}{}",
                            c.name,
                            c.pg_type,
                            if c.nullable { "" } else { " NOT NULL" },
                            if c.is_primary_key { " PRIMARY KEY" } else { "" }
                        )
                    })
                    .collect();
                let ddl = format!(
                    "CREATE TABLE IF NOT EXISTS \"{}\".\"{}\" ({});",
                    schema,
                    table,
                    cols_ddl.join(", ")
                );
                additive_sql.push(ddl.clone());
                drifts.push(CatalogDriftItem {
                    kind: "missing_table".to_owned(),
                    target: format!("{schema}.{table}"),
                    destructive: false,
                    suggested_sql: Some(ddl),
                });
            }
            Some(o_tbl) => {
                let obs_cols: BTreeMap<&str, &CatalogColumnSpec> =
                    o_tbl.columns.iter().map(|c| (c.name.as_str(), c)).collect();
                let des_cols: BTreeMap<&str, &CatalogColumnSpec> =
                    d_tbl.columns.iter().map(|c| (c.name.as_str(), c)).collect();

                for (&col_name, d_col) in &des_cols {
                    match obs_cols.get(col_name) {
                        None => {
                            let ddl = format!(
                                "ALTER TABLE \"{}\".\"{}\" ADD COLUMN IF NOT EXISTS \"{}\" {}{};",
                                schema,
                                table,
                                col_name,
                                d_col.pg_type,
                                if d_col.nullable { "" } else { " NOT NULL" }
                            );
                            additive_sql.push(ddl.clone());
                            drifts.push(CatalogDriftItem {
                                kind: "missing_column".to_owned(),
                                target: format!("{schema}.{table}.{col_name}"),
                                destructive: false,
                                suggested_sql: Some(ddl),
                            });
                        }
                        Some(o_col) if o_col.pg_type != d_col.pg_type => {
                            drifts.push(CatalogDriftItem {
                                kind: "column_type_mismatch".to_owned(),
                                target: format!("{schema}.{table}.{col_name}"),
                                destructive: true,
                                suggested_sql: None,
                            });
                        }
                        _ => {}
                    }
                }

                for &col_name in obs_cols.keys() {
                    if !des_cols.contains_key(col_name) {
                        drifts.push(CatalogDriftItem {
                            kind: "unmanaged_extra_column".to_owned(),
                            target: format!("{schema}.{table}.{col_name}"),
                            destructive: true,
                            suggested_sql: None,
                        });
                    }
                }
            }
        }
    }

    for &(schema, table) in observed_map.keys() {
        if !desired_map.contains_key(&(schema, table)) {
            drifts.push(CatalogDriftItem {
                kind: "unmanaged_extra_table".to_owned(),
                target: format!("{schema}.{table}"),
                destructive: true,
                suggested_sql: None,
            });
        }
    }

    CatalogReconcileReport {
        in_sync: drifts.is_empty(),
        additive_sql,
        drifts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_pg18_sql_to_zmodel_emits_ts_contracts_rebac_graph_and_reconciles_drift() {
        let ddl = r#"
            CREATE TABLE public.project_tasks (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                tenant_id uuid NOT NULL,
                title text NOT NULL,
                payload jsonb,
                created_at timestamptz NOT NULL DEFAULT now()
            );
        "#;
        let zmodel = convert_pg_sql_to_zmodel(ddl).unwrap();
        assert!(zmodel.contains("model ProjectTasks"));
        assert!(zmodel.contains("id String @id @default(uuid())"));
        assert!(zmodel.contains("@@meta(\"supacloud:tenantKey\", \"tenant_id\")"));

        let parsed = parse_pg_tables_from_sql(ddl).unwrap();
        let ts = emit_data_plane_ts_contracts(&parsed);
        assert!(ts.contains("readonly \"project_tasks\":"));
        assert!(!ts.contains(": any"));

        let mut perms = BTreeMap::new();
        perms.insert(
            "read".to_owned(),
            RebacPermissionRule::Union {
                relations: vec!["owner".to_owned(), "viewer".to_owned()],
            },
        );
        let rebac = emit_rebac_v12_graph_bundle(&[RebacNamespaceSpec {
            namespace: "task".to_owned(),
            relations: vec!["owner".to_owned(), "viewer".to_owned()],
            permissions: perms,
        }])
        .unwrap();
        assert!(rebac.pg18_sql.contains("WITH RECURSIVE reach"));
        assert!(rebac.pg18_sql.contains("app_rebac.check_task_read"));
        assert!(rebac.typescript_contracts.contains("readonly \"task\":"));

        let drift = reconcile_table_catalogs(&parsed, &[]);
        assert!(!drift.in_sync);
        assert_eq!(drift.additive_sql.len(), 1);
    }
}
