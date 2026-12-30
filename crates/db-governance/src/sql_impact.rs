//! Pure-Rust `sqlparser 0.55` PostgreSQL 18 SQL AST Impact Analyzer (`supacloud-sql-impact`).
//!
//! Candidate replacement for the `libpg-query` WASM/C bindings in
//! `packages/db/src/sql-analysis.ts` and `packages/db/src/sql-impact-cli.ts`.
//! Those TypeScript modules remain authoritative until parity tests exist.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlparser::ast::{
    CreateFunctionBody, Expr, FromTable, ObjectName, ObjectType, Query, SelectItem, SetExpr,
    Statement, TableFactor, TableObject, TableWithJoins,
};
use sqlparser::dialect::PostgreSqlDialect;
use sqlparser::parser::Parser;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlAnalysis {
    pub fingerprint: String,
    pub defines: Vec<String>,
    pub touches: Vec<String>,
    pub references: Vec<String>,
    pub review: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlMigrationSource {
    pub id: String,
    pub owner: String,
    pub sql: String,
    #[serde(default)]
    pub dependencies: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlBaselineEntry {
    pub id: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlDependencyEdge {
    pub dependent: String,
    pub dependency: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImpactMigrationReport {
    pub id: String,
    pub owner: String,
    pub sha256: String,
    pub analysis: SqlAnalysis,
    pub impacted_dependents: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImpactPlan {
    pub migrations: Vec<SqlImpactMigrationReport>,
    pub errors: Vec<String>,
    pub review: Vec<String>,
}

fn object_name_parts(name: &ObjectName) -> Vec<String> {
    name.0
        .iter()
        .map(|part| part.to_string().trim_matches('"').to_owned())
        .collect()
}

fn format_qualified_object(
    kind: &str,
    parts: &[String],
    review: &mut BTreeSet<String>,
) -> Option<String> {
    if parts.len() != 2 {
        review.insert(format!(
            "Resolve unqualified or unsupported {kind} name: {}",
            parts.join(".")
        ));
        return None;
    }
    Some(format!(
        "{kind}:{}.{}",
        serde_json::to_string(&parts[0]).unwrap_or_default(),
        serde_json::to_string(&parts[1]).unwrap_or_default()
    ))
}

fn walk_expr(expr: &Expr, references: &mut BTreeSet<String>, review: &mut BTreeSet<String>) {
    match expr {
        Expr::Function(func) => {
            let parts = object_name_parts(&func.name);
            if parts.len() >= 2 {
                if let Some(id) = format_qualified_object("function", &parts, review) {
                    references.insert(id);
                }
            }
        }
        Expr::BinaryOp { left, right, .. } => {
            walk_expr(left, references, review);
            walk_expr(right, references, review);
        }
        Expr::UnaryOp { expr: inner, .. }
        | Expr::Nested(inner)
        | Expr::Cast { expr: inner, .. } => {
            walk_expr(inner, references, review);
        }
        Expr::Subquery(q) | Expr::Exists { subquery: q, .. } => {
            walk_query(q, references, review);
        }
        Expr::InSubquery {
            expr: inner,
            subquery,
            ..
        } => {
            walk_expr(inner, references, review);
            walk_query(subquery, references, review);
        }
        _ => {}
    }
}

fn walk_table_factor(
    tf: &TableFactor,
    references: &mut BTreeSet<String>,
    review: &mut BTreeSet<String>,
) {
    match tf {
        TableFactor::Table { name, .. } => {
            let parts = object_name_parts(name);
            if let Some(id) = format_qualified_object("relation", &parts, review) {
                references.insert(id);
            }
        }
        TableFactor::Derived { subquery, .. } => {
            walk_query(subquery, references, review);
        }
        TableFactor::NestedJoin {
            table_with_joins, ..
        } => {
            walk_table_with_joins(table_with_joins, references, review);
        }
        _ => {}
    }
}

fn walk_table_with_joins(
    twj: &TableWithJoins,
    references: &mut BTreeSet<String>,
    review: &mut BTreeSet<String>,
) {
    walk_table_factor(&twj.relation, references, review);
    for join in &twj.joins {
        walk_table_factor(&join.relation, references, review);
    }
}

fn walk_set_expr(se: &SetExpr, references: &mut BTreeSet<String>, review: &mut BTreeSet<String>) {
    match se {
        SetExpr::Select(sel) => {
            for item in &sel.projection {
                match item {
                    SelectItem::UnnamedExpr(e) | SelectItem::ExprWithAlias { expr: e, .. } => {
                        walk_expr(e, references, review);
                    }
                    _ => {}
                }
            }
            for twj in &sel.from {
                walk_table_with_joins(twj, references, review);
            }
            if let Some(sel_where) = &sel.selection {
                walk_expr(sel_where, references, review);
            }
        }
        SetExpr::Query(q) => walk_query(q, references, review),
        SetExpr::SetOperation { left, right, .. } => {
            walk_set_expr(left, references, review);
            walk_set_expr(right, references, review);
        }
        _ => {}
    }
}

fn walk_query(q: &Query, references: &mut BTreeSet<String>, review: &mut BTreeSet<String>) {
    if let Some(with) = &q.with {
        for cte in &with.cte_tables {
            walk_query(&cte.query, references, review);
        }
    }
    walk_set_expr(&q.body, references, review);
}

pub fn analyze_sql(sql: &str) -> Result<SqlAnalysis, String> {
    let dialect = PostgreSqlDialect {};
    let statements =
        Parser::parse_sql(&dialect, sql).map_err(|e| format!("PostgreSQL SQL parse error: {e}"))?;

    let mut defines = BTreeSet::new();
    let mut touches = BTreeSet::new();
    let mut references = BTreeSet::new();
    let mut review = BTreeSet::new();
    let mut canonical_ast_repr = String::new();

    for stmt in &statements {
        canonical_ast_repr.push_str(&stmt.to_string());
        canonical_ast_repr.push(';');

        match stmt {
            Statement::CreateTable(ct) => {
                let parts = object_name_parts(&ct.name);
                if let Some(id) = format_qualified_object("relation", &parts, &mut review) {
                    defines.insert(id.clone());
                    touches.insert(id.clone());
                    references.insert(id);
                }
                if let Some(q) = &ct.query {
                    walk_query(q, &mut references, &mut review);
                }
            }
            Statement::CreateView { name, query, .. } => {
                let parts = object_name_parts(name);
                if let Some(id) = format_qualified_object("relation", &parts, &mut review) {
                    defines.insert(id.clone());
                    touches.insert(id.clone());
                    references.insert(id);
                }
                walk_query(query, &mut references, &mut review);
            }
            Statement::AlterTable { name, .. } => {
                let parts = object_name_parts(name);
                if let Some(id) = format_qualified_object("relation", &parts, &mut review) {
                    touches.insert(id.clone());
                    references.insert(id);
                }
            }
            Statement::CreateIndex(ci) => {
                let parts = object_name_parts(&ci.table_name);
                if let Some(id) = format_qualified_object("relation", &parts, &mut review) {
                    touches.insert(id.clone());
                    references.insert(id);
                }
            }
            Statement::Query(q) => {
                walk_query(q, &mut references, &mut review);
            }
            Statement::Insert(ins) => {
                if let TableObject::TableName(name) = &ins.table {
                    let parts = object_name_parts(name);
                    if let Some(id) = format_qualified_object("relation", &parts, &mut review) {
                        touches.insert(id.clone());
                        references.insert(id);
                    }
                }
                if let Some(src) = &ins.source {
                    walk_query(src, &mut references, &mut review);
                }
            }
            Statement::Update {
                table, selection, ..
            } => {
                walk_table_with_joins(table, &mut references, &mut review);
                if let TableFactor::Table { name, .. } = &table.relation {
                    let parts = object_name_parts(name);
                    if let Some(id) = format_qualified_object("relation", &parts, &mut review) {
                        touches.insert(id);
                    }
                }
                if let Some(w) = selection {
                    walk_expr(w, &mut references, &mut review);
                }
            }
            Statement::Delete(del) => {
                let from_tables = match &del.from {
                    FromTable::WithFromKeyword(tables) | FromTable::WithoutKeyword(tables) => {
                        tables
                    }
                };
                for twj in from_tables {
                    walk_table_with_joins(twj, &mut references, &mut review);
                    if let TableFactor::Table { name, .. } = &twj.relation {
                        let parts = object_name_parts(name);
                        if let Some(id) = format_qualified_object("relation", &parts, &mut review) {
                            touches.insert(id.clone());
                            references.insert(id);
                        }
                    }
                }
                for name in &del.tables {
                    let parts = object_name_parts(name);
                    if let Some(id) = format_qualified_object("relation", &parts, &mut review) {
                        touches.insert(id.clone());
                        references.insert(id);
                    }
                }
                if let Some(using) = &del.using {
                    for twj in using {
                        walk_table_with_joins(twj, &mut references, &mut review);
                    }
                }
                if let Some(sel) = &del.selection {
                    walk_expr(sel, &mut references, &mut review);
                }
            }
            Statement::Drop {
                object_type, names, ..
            } => {
                let kind = match object_type {
                    ObjectType::Table | ObjectType::View => "relation",
                    _ => "object",
                };
                for n in names {
                    let parts = object_name_parts(n);
                    if let Some(id) = format_qualified_object(kind, &parts, &mut review) {
                        touches.insert(id);
                    } else {
                        review.insert("Review dropped object identity and dependencies".to_owned());
                    }
                }
                review.insert("Destructive DROP requires review".to_owned());
            }
            Statement::CreateFunction(cf) => {
                let parts = object_name_parts(&cf.name);
                if let Some(id) = format_qualified_object("function", &parts, &mut review) {
                    defines.insert(id.clone());
                    touches.insert(id);
                }
                let is_sql_lang = cf
                    .language
                    .as_ref()
                    .map(|ident| ident.value.eq_ignore_ascii_case("sql"))
                    .unwrap_or(false);
                let body_sql = match &cf.function_body {
                    Some(CreateFunctionBody::AsBeforeOptions(expr))
                    | Some(CreateFunctionBody::AsAfterOptions(expr)) => Some(expr.to_string()),
                    _ => None,
                };
                if is_sql_lang {
                    if let Some(raw_expr) = body_sql {
                        let unquoted = raw_expr
                            .trim()
                            .trim_start_matches("$$")
                            .trim_end_matches("$$")
                            .trim_matches('\'');
                        if let Ok(nested) = analyze_sql(unquoted) {
                            references.extend(nested.references);
                            references.extend(nested.touches);
                            review.extend(nested.review);
                        }
                    }
                } else {
                    review.insert(
                        "Function body dependencies require catalog verification or explicit reviewed dependencies"
                            .to_owned(),
                    );
                }
                review.insert("Review function security, grants and overloads".to_owned());
            }
            Statement::CreatePolicy { table_name, .. }
            | Statement::AlterPolicy { table_name, .. } => {
                let parts = object_name_parts(table_name);
                if let Some(id) = format_qualified_object("relation", &parts, &mut review) {
                    touches.insert(id.clone());
                    references.insert(id);
                }
            }
            Statement::Grant { .. } | Statement::Revoke { .. } => {}
            _ => {
                review.insert("Statement requires manual database impact verification".to_owned());
            }
        }
    }

    let fingerprint = hex::encode(Sha256::digest(canonical_ast_repr.as_bytes()));
    Ok(SqlAnalysis {
        fingerprint,
        defines: defines.into_iter().collect(),
        touches: touches.into_iter().collect(),
        references: references.into_iter().collect(),
        review: review.into_iter().collect(),
    })
}

pub fn plan_sql_impact(
    sources: &[SqlMigrationSource],
    baseline: &[SqlBaselineEntry],
    catalog_edges: &[SqlDependencyEdge],
) -> Result<SqlImpactPlan, String> {
    let mut errors = Vec::new();
    let mut review_set = BTreeSet::new();
    let mut reverse_deps: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for edge in catalog_edges {
        reverse_deps
            .entry(edge.dependency.as_str())
            .or_default()
            .push(edge.dependent.as_str());
    }

    let mut seen_ids = BTreeSet::new();
    let baseline_map: BTreeMap<&str, &str> = baseline
        .iter()
        .map(|b| (b.id.as_str(), b.sha256.as_str()))
        .collect();

    let mut reports = Vec::with_capacity(sources.len());
    for src in sources {
        for dep in &src.dependencies {
            if !seen_ids.contains(dep.as_str()) {
                errors.push(format!(
                    "Migration '{}' depends on '{}' which has not been applied earlier in sequence",
                    src.id, dep
                ));
            }
        }
        if !seen_ids.insert(src.id.as_str()) {
            errors.push(format!("Duplicate migration id '{}'", src.id));
        }

        let sha256 = hex::encode(Sha256::digest(src.sql.as_bytes()));
        if let Some(expected_sha) = baseline_map.get(src.id.as_str()) {
            if !expected_sha.eq_ignore_ascii_case(&sha256) {
                errors.push(format!(
                    "Baseline immutability violation for migration '{}': expected {}, got {}",
                    src.id, expected_sha, sha256
                ));
            }
        }

        let analysis = analyze_sql(&src.sql)?;
        for item in &analysis.review {
            review_set.insert(format!("{}: {}", src.id, item));
        }

        let mut impacted = BTreeSet::new();
        let mut queue: VecDeque<&str> = analysis.touches.iter().map(String::as_str).collect();
        while let Some(obj) = queue.pop_front() {
            if let Some(dependents) = reverse_deps.get(obj) {
                for &dep_obj in dependents {
                    if impacted.insert(dep_obj.to_owned()) {
                        queue.push_back(dep_obj);
                    }
                }
            }
        }

        reports.push(SqlImpactMigrationReport {
            id: src.id.clone(),
            owner: src.owner.clone(),
            sha256,
            analysis,
            impacted_dependents: impacted.into_iter().collect(),
        });
    }

    for base in baseline {
        if !seen_ids.contains(base.id.as_str()) {
            errors.push(format!(
                "Baseline migration '{}' was deleted from ordered sources",
                base.id
            ));
        }
    }

    Ok(SqlImpactPlan {
        migrations: reports,
        errors,
        review: review_set.into_iter().collect(),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SqlImpactConfigFile {
    migrations: Vec<SqlImpactMigrationEntry>,
    #[serde(default)]
    baseline: Vec<SqlBaselineEntry>,
    catalog_edges: Option<Vec<SqlDependencyEdge>>,
    #[serde(default)]
    catalog_review: Vec<String>,
    approved_digest: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SqlImpactMigrationEntry {
    id: String,
    owner: String,
    path: String,
    #[serde(default)]
    dependencies: Vec<String>,
}

pub fn run_sql_impact_file(config_path: &Path) -> Result<serde_json::Value, String> {
    let abs = std::fs::canonicalize(config_path).unwrap_or_else(|_| config_path.to_path_buf());
    let base_dir = abs.parent().unwrap_or_else(|| Path::new("."));
    let raw = std::fs::read_to_string(&abs)
        .map_err(|e| format!("failed to read {}: {e}", abs.display()))?;
    let cfg: SqlImpactConfigFile =
        serde_json::from_str(&raw).map_err(|e| format!("invalid SQL impact config JSON: {e}"))?;

    let mut sources = Vec::with_capacity(cfg.migrations.len());
    for entry in &cfg.migrations {
        let sql_path = base_dir.join(&entry.path);
        let sql = std::fs::read_to_string(&sql_path)
            .map_err(|e| format!("failed to read migration {}: {e}", sql_path.display()))?;
        sources.push(SqlMigrationSource {
            id: entry.id.clone(),
            owner: entry.owner.clone(),
            sql,
            dependencies: entry.dependencies.clone(),
        });
    }

    let edges = cfg.catalog_edges.clone().unwrap_or_default();
    let mut plan = plan_sql_impact(&sources, &cfg.baseline, &edges)?;
    plan.review.extend(cfg.catalog_review);
    if cfg.catalog_edges.is_none() {
        plan.review.push(
            "No live catalog snapshot supplied; verify deployed dependencies before applying"
                .to_owned(),
        );
    }

    let plan_bytes = serde_json::to_vec(&plan).map_err(|e| e.to_string())?;
    let digest = hex::encode(Sha256::digest(&plan_bytes));
    let approved = cfg.approved_digest.as_deref() == Some(digest.as_str());
    let ok = plan.errors.is_empty() && (plan.review.is_empty() || approved);

    Ok(serde_json::json!({
        "migrations": plan.migrations,
        "errors": plan.errors,
        "review": plan.review,
        "digest": digest,
        "approved": approved,
        "ok": ok,
    }))
}

pub fn run_sql_impact_cli(raw_args: &[String]) -> i32 {
    let args = crate::ts_bridge::strip_offline_rust_flag(raw_args);
    let Some(first) = args.first() else {
        eprintln!("Usage: supacloud-sql-impact <config.json> [--check] [--offline-rust]");
        return 1;
    };
    if first == "--help" || first == "-h" {
        println!("Usage: supacloud-sql-impact <config.json> [--check] [--offline-rust]");
        return 0;
    }
    if first.starts_with('-') || args[1..].iter().any(|a| a != "--check") {
        eprintln!("Usage: supacloud-sql-impact <config.json> [--check] [--offline-rust]");
        return 1;
    }
    let cfg_path = Path::new(first);
    let search_root = cfg_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if !crate::ts_bridge::should_force_rust_db_engine(raw_args) {
        if let Some(code) = crate::ts_bridge::try_delegate_to_ts_db_cli(
            search_root,
            &[
                "node_modules/@supacloud/db/dist/sql-impact-cli.js",
                "packages/db/dist/sql-impact-cli.js",
                "packages/db/src/sql-impact-cli.ts",
            ],
            &args,
        ) {
            return code;
        }
    }
    let check_mode = args.iter().any(|a| a == "--check");
    match run_sql_impact_file(cfg_path) {
        Ok(report) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&report).unwrap_or_default()
            );
            let ok = report.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            if check_mode && !ok {
                1
            } else {
                0
            }
        }
        Err(err) => {
            eprintln!("{err}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn analyzes_qualified_relations_recursive_sql_functions_and_reverse_catalog_impact() {
        let m1 = SqlMigrationSource {
            id: "001_init".to_owned(),
            owner: "billing".to_owned(),
            sql: "CREATE TABLE public.invoices (id uuid PRIMARY KEY, amount bigint NOT NULL);"
                .to_owned(),
            dependencies: vec![],
        };
        let m2 = SqlMigrationSource {
            id: "002_alter".to_owned(),
            owner: "billing".to_owned(),
            sql: "ALTER TABLE public.invoices ADD COLUMN currency text DEFAULT 'USD';".to_owned(),
            dependencies: vec!["001_init".to_owned()],
        };
        let edges = vec![
            SqlDependencyEdge {
                dependent: "relation:\"public\".\"invoice_summary_v\"".to_owned(),
                dependency: "relation:\"public\".\"invoices\"".to_owned(),
            },
            SqlDependencyEdge {
                dependent: "function:\"public\".\"compute_mrr\"".to_owned(),
                dependency: "relation:\"public\".\"invoice_summary_v\"".to_owned(),
            },
        ];

        let plan = plan_sql_impact(&[m1, m2], &[], &edges).unwrap();
        assert!(plan.errors.is_empty());
        assert_eq!(
            plan.migrations[0].analysis.defines,
            vec!["relation:\"public\".\"invoices\""]
        );
        assert_eq!(
            plan.migrations[1].impacted_dependents,
            vec![
                "function:\"public\".\"compute_mrr\"".to_owned(),
                "relation:\"public\".\"invoice_summary_v\"".to_owned(),
            ]
        );
    }

    #[test]
    fn analyzes_delete_from_target_relation() {
        let analysis = analyze_sql("DELETE FROM public.orders WHERE id = 1;").unwrap();
        assert_eq!(analysis.touches, vec!["relation:\"public\".\"orders\""]);
        assert_eq!(analysis.references, vec!["relation:\"public\".\"orders\""]);
    }

    #[test]
    fn catalog_deprecated_gucs_scanner_detects_prosrc_and_policy_offenders() {
        let rows = vec![
            CatalogSqlObjectRow {
                object_kind: "function".to_owned(),
                schema_name: "public".to_owned(),
                object_name: "legacy_uid".to_owned(),
                definition_sql:
                    "BEGIN RETURN current_setting('request.jwt.claim.sub', true)::uuid; END;"
                        .to_owned(),
            },
            CatalogSqlObjectRow {
                object_kind: "policy".to_owned(),
                schema_name: "public".to_owned(),
                object_name: "orders.safe_policy".to_owned(),
                definition_sql:
                    "(current_setting('request.jwt.claims', true)::jsonb ->> 'sub') <> ''"
                        .to_owned(),
            },
        ];
        let offenders = inspect_catalog_deprecated_gucs(&rows);
        assert_eq!(offenders.len(), 1);
        assert_eq!(offenders[0].object_name, "legacy_uid");
        assert_eq!(offenders[0].claim_field, "sub");
    }
}

/// Read-only PostgreSQL 18 catalog query enumerating non-system `pg_proc.prosrc` and
/// `pg_policies.{qual,with_check}` expressions that may reference retired PostgREST v9 GUCs.
pub const CATALOG_DEPRECATED_GUCS_SQL: &str = r#"
SELECT
    'function'::text AS object_kind,
    n.nspname::text AS schema_name,
    p.proname::text AS object_name,
    COALESCE(p.prosrc, '')::text AS definition_sql
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND p.prosrc ILIKE '%request.jwt.claim.%'
UNION ALL
SELECT
    'policy'::text AS object_kind,
    schemaname::text AS schema_name,
    (tablename || '.' || policyname)::text AS object_name,
    (COALESCE(qual, '') || E'\n' || COALESCE(with_check, ''))::text AS definition_sql
FROM pg_catalog.pg_policies
WHERE schemaname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND (COALESCE(qual, '') ILIKE '%request.jwt.claim.%'
       OR COALESCE(with_check, '') ILIKE '%request.jwt.claim.%')
ORDER BY 1, 2, 3
"#;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSqlObjectRow {
    pub object_kind: String,
    pub schema_name: String,
    pub object_name: String,
    pub definition_sql: String,
}

/// Evaluates catalog SQL definitions (function bodies and RLS policy quals) through
/// `supacloud_contracts::classify_sql_runtime_compat` so comments inside `prosrc` never false-positive.
pub fn inspect_catalog_deprecated_gucs(
    rows: &[CatalogSqlObjectRow],
) -> Vec<supacloud_contracts::CatalogDeprecatedGucOffender> {
    let mut offenders = Vec::new();
    for row in rows {
        let classification = supacloud_contracts::classify_sql_runtime_compat(
            std::slice::from_ref(&row.definition_sql),
        );
        for finding in classification.findings {
            offenders.push(supacloud_contracts::CatalogDeprecatedGucOffender {
                object_kind: row.object_kind.clone(),
                schema_name: row.schema_name.clone(),
                object_name: row.object_name.clone(),
                claim_field: finding.claim_field,
                rule_code: finding.rule_code,
            });
        }
    }
    offenders
}
