//! EF Core LINQ-inspired compile-time query lowering (`.linq`) onto PostgreSQL Prepared Statements
//! with offline `DataCatalog` ZModel `@map` resolution, `LEFT JOIN` nullability propagation,
//! `GROUP BY` / `HAVING` / aggregate lowering (`count`/`countDistinct`/`sum`/`min`/`max`),
//! `SELECT DISTINCT`, Keyset Cursor pagination (`.afterCursor` / `.beforeCursor`),
//! and TypeScript 7.1 `contentMapper` (`contentmapper.schema.json`) UTF-8 / UTF-16 `SpanMapSegment` output.

use crate::linq_expr::{
    arrow_return_expr, byte_offset_to_encoded, catalog_field_to_ts,
    collect_predicate_access_columns, expr_uses_ident_as_group_helper,
    extract_arrow_params_and_types, make_diag, quote_pg_ident, resolve_catalog_model,
    resolve_table_col_for_access, synthesize_keyset_cursor_predicate, BoundLinqTable,
    GroupKeyBinding, InferredLinqParam, OrderKeyMeta, ProjectedLinqColumn, SqlTranslateCtx,
    TableAccessAcc,
};
use crate::span_utils::{sha256_hex, static_string_value, unwrap_expr, LineIndex};
use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, CallExpression, Expression, ObjectPropertyKind, PropertyKey, Statement,
};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const SPAN_MAP_KIND_VERBATIM: u8 = 0;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CatalogEnumDto {
    pub name: String,
    pub values: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CatalogFieldDto {
    pub name: String,
    pub column: String,
    pub kind: String,
    pub type_name: String,
    pub array: bool,
    pub optional: bool,
    pub ignored: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CatalogModelDto {
    pub name: String,
    pub schema: String,
    pub table: String,
    pub fields: Vec<CatalogFieldDto>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LinqCompileRequest {
    pub position_encoding: String,
    pub catalog_error: Option<String>,
    pub enums: Vec<CatalogEnumDto>,
    pub models: Vec<CatalogModelDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentMapDiagnosticDto {
    pub message_text: String,
    pub start: usize,
    pub length: usize,
    pub code: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinqOrderByColumnDto {
    pub column: String,
    pub direction: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinqTableAccessPathDto {
    pub model_name: String,
    pub schema: String,
    pub table: String,
    pub sql_alias: String,
    pub is_joined: bool,
    pub join_eq_columns: Vec<String>,
    pub where_eq_columns: Vec<String>,
    pub where_range_columns: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub group_by_columns: Vec<String>,
    pub order_by_columns: Vec<LinqOrderByColumnDto>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keyset_cursor_columns: Vec<LinqOrderByColumnDto>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_distinct: bool,
    pub has_limit: bool,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledContentMapDto {
    pub kind: String,
    pub virtual_type_script: String,
    pub runtime_java_script: String,
    pub mappings: Vec<[usize; 5]>,
    pub diagnostics: Vec<ContentMapDiagnosticDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compiled_sql: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub query_access_plan: Vec<LinqTableAccessPathDto>,
}

#[derive(Debug, Clone)]
pub struct CandidateByteSpan {
    pub virtual_byte_start: usize,
    pub original_byte_start: usize,
    pub byte_len: usize,
}

pub fn build_ordered_verbatim_mappings(
    virtual_text: &str,
    original_text: &str,
    mut candidates: Vec<CandidateByteSpan>,
    encoding: &str,
) -> Vec<[usize; 5]> {
    candidates.retain(|seg| {
        if seg.byte_len == 0 {
            return false;
        }
        let v_end = seg.virtual_byte_start.saturating_add(seg.byte_len);
        let o_end = seg.original_byte_start.saturating_add(seg.byte_len);
        if v_end > virtual_text.len() || o_end > original_text.len() {
            return false;
        }
        if !virtual_text.is_char_boundary(seg.virtual_byte_start)
            || !virtual_text.is_char_boundary(v_end)
            || !original_text.is_char_boundary(seg.original_byte_start)
            || !original_text.is_char_boundary(o_end)
        {
            return false;
        }
        virtual_text[seg.virtual_byte_start..v_end] == original_text[seg.original_byte_start..o_end]
    });

    candidates.sort_by(|a, b| {
        a.virtual_byte_start
            .cmp(&b.virtual_byte_start)
            .then_with(|| a.original_byte_start.cmp(&b.original_byte_start))
    });

    let mut out = Vec::with_capacity(candidates.len());
    let mut cursor = 0usize;
    for seg in candidates {
        if seg.virtual_byte_start < cursor {
            continue;
        }
        cursor = seg.virtual_byte_start + seg.byte_len;
        let v_start = byte_offset_to_encoded(virtual_text, seg.virtual_byte_start, encoding);
        let v_end = byte_offset_to_encoded(
            virtual_text,
            seg.virtual_byte_start + seg.byte_len,
            encoding,
        );
        let o_start = byte_offset_to_encoded(original_text, seg.original_byte_start, encoding);
        let o_end = byte_offset_to_encoded(
            original_text,
            seg.original_byte_start + seg.byte_len,
            encoding,
        );
        let v_len = v_end.saturating_sub(v_start);
        let o_len = o_end.saturating_sub(o_start);
        if v_len > 0 && v_len == o_len {
            out.push([
                v_start,
                v_len,
                o_start,
                o_len,
                SPAN_MAP_KIND_VERBATIM as usize,
            ]);
        }
    }
    out
}

pub fn normalize_sql_for_prepare_hash(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[derive(Debug, Clone)]
struct ChainedCall<'a> {
    method: &'a str,
    method_span: (usize, usize),
    args: &'a [Argument<'a>],
}

struct DeferredCursorCall<'a> {
    is_before: bool,
    method_span: (usize, usize),
    args: &'a [Argument<'a>],
    line: u32,
}

fn unwind_linq_chain<'a>(
    expr: &'a Expression<'a>,
) -> Result<(&'a CallExpression<'a>, Vec<ChainedCall<'a>>), (usize, usize, &'static str)> {
    let mut stages = Vec::new();
    let mut cur = unwrap_expr(expr);
    loop {
        match cur {
            Expression::CallExpression(call) => {
                let callee = unwrap_expr(&call.callee);
                match callee {
                    Expression::Identifier(id) if id.name.as_str() == "from" => {
                        stages.reverse();
                        return Ok((call, stages));
                    }
                    Expression::Identifier(id) => {
                        let sp = id.span();
                        return Err((
                            sp.start as usize,
                            (sp.end - sp.start) as usize,
                            "LINQ query root must start with `from(\"ModelName\")`.",
                        ));
                    }
                    Expression::StaticMemberExpression(mem) => {
                        let method = mem.property.name.as_str();
                        let sp = mem.property.span();
                        stages.push(ChainedCall {
                            method,
                            method_span: (sp.start as usize, (sp.end - sp.start) as usize),
                            args: &call.arguments,
                        });
                        cur = unwrap_expr(&mem.object);
                    }
                    other => {
                        let sp = other.span();
                        return Err((
                            sp.start as usize,
                            (sp.end - sp.start).max(1) as usize,
                            "Unsupported callee in `.linq` pipeline; expected fluent method chain rooted at `from(\"Model\")`.",
                        ));
                    }
                }
            }
            other => {
                let sp = other.span();
                return Err((
                    sp.start as usize,
                    (sp.end - sp.start).max(1) as usize,
                    "Expected fluent `from(\"Model\")...` query expression in `.linq` module.",
                ));
            }
        }
    }
}

fn extract_root_query_expr<'a>(
    program: &'a oxc_ast::ast::Program<'a>,
) -> Result<&'a Expression<'a>, (usize, usize, &'static str)> {
    let mut candidate: Option<&'a Expression<'a>> = None;
    for stmt in &program.body {
        match stmt {
            Statement::ExpressionStatement(es) => {
                if candidate.is_some() {
                    let sp = es.span();
                    return Err((
                        sp.start as usize,
                        (sp.end - sp.start).max(1) as usize,
                        "`.linq` module must contain a single fluent `from(...)` query expression.",
                    ));
                }
                candidate = Some(&es.expression);
            }
            Statement::ExportDefaultDeclaration(ed) => {
                if let Some(expr) = ed.declaration.as_expression() {
                    if candidate.is_some() {
                        let sp = ed.span();
                        return Err((
                            sp.start as usize,
                            (sp.end - sp.start).max(1) as usize,
                            "`.linq` module must export at most one query expression.",
                        ));
                    }
                    candidate = Some(expr);
                } else {
                    let sp = ed.span();
                    return Err((
                        sp.start as usize,
                        (sp.end - sp.start).max(1) as usize,
                        "`export default` in `.linq` must wrap a `from(...)` query expression.",
                    ));
                }
            }
            Statement::EmptyStatement(_) => {}
            other => {
                let sp = other.span();
                return Err((
                    sp.start as usize,
                    (sp.end - sp.start).max(1) as usize,
                    "Arbitrary imperative statements are forbidden in declarative `.linq` query modules.",
                ));
            }
        }
    }
    candidate.ok_or((
        0,
        1,
        "Empty `.linq` query module; expected `from(\"Model\")...`.",
    ))
}

/// Compiles a `.linq` source file into paired TypeScript 7.1 `contentMapper` virtual declarations,
/// zero-eval runtime JavaScript, verbatim `SpanMapSegment` mappings, and diagnostics.
pub fn compile_linq_content_map(source: &str, req: &LinqCompileRequest) -> CompiledContentMapDto {
    let encoding = if req.position_encoding == "utf-8" {
        "utf-8"
    } else {
        "utf-16"
    };
    let line_index = LineIndex::new(source);
    let mut diagnostics = Vec::new();

    if let Some(cat_err) = &req.catalog_error {
        diagnostics.push(make_diag(
            source,
            0,
            source.len().min(24),
            4100,
            cat_err.clone(),
            encoding,
        ));
    }

    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::ts().with_module(true)).parse();
    if parsed.fatal_error || !parsed.diagnostics.is_empty() {
        for d in &parsed.diagnostics {
            let (start, len) = d
                .labels
                .first()
                .map(|sp| (sp.offset() as usize, sp.len() as usize))
                .unwrap_or((0, source.len().min(16)));
            diagnostics.push(make_diag(
                source,
                start,
                len.max(1),
                4104,
                format!("LINQ syntax error: {d}"),
                encoding,
            ));
        }
        return empty_linq_fallback(diagnostics);
    }

    let root_expr = match extract_root_query_expr(&parsed.program) {
        Ok(expr) => expr,
        Err((start, len, msg)) => {
            diagnostics.push(make_diag(source, start, len, 4104, msg, encoding));
            return empty_linq_fallback(diagnostics);
        }
    };

    let (from_call, stages) = match unwind_linq_chain(root_expr) {
        Ok(pair) => pair,
        Err((start, len, msg)) => {
            diagnostics.push(make_diag(source, start, len, 4104, msg, encoding));
            return empty_linq_fallback(diagnostics);
        }
    };

    if req.models.is_empty() {
        if diagnostics.is_empty() {
            diagnostics.push(make_diag(
                source,
                0,
                source.len().min(24),
                4100,
                "Offline DataCatalog contains no models for `.linq` query compilation.",
                encoding,
            ));
        }
        return empty_linq_fallback(diagnostics);
    }

    let Some(from_arg0) = from_call
        .arguments
        .first()
        .and_then(Argument::as_expression)
    else {
        let sp = from_call.span();
        diagnostics.push(make_diag(
            source,
            sp.start as usize,
            (sp.end - sp.start) as usize,
            4102,
            "`from(\"ModelName\")` requires a static model or table name string literal.",
            encoding,
        ));
        return empty_linq_fallback(diagnostics);
    };
    let Some(base_model_name) = static_string_value(from_arg0) else {
        let sp = from_arg0.span();
        diagnostics.push(make_diag(
            source,
            sp.start as usize,
            (sp.end - sp.start) as usize,
            4102,
            "`from(...)` argument must be a string literal naming a ZModel entity or table.",
            encoding,
        ));
        return empty_linq_fallback(diagnostics);
    };

    let Some(base_model) = resolve_catalog_model(&req.models, base_model_name) else {
        let sp = from_arg0.span();
        diagnostics.push(make_diag(
            source,
            sp.start as usize,
            (sp.end - sp.start) as usize,
            4102,
            format!("LINQ `from(\"{base_model_name}\")` references unknown model/table absent from offline DataCatalog."),
            encoding,
        ));
        return empty_linq_fallback(diagnostics);
    };

    let custom_base_alias = from_call
        .arguments
        .get(1)
        .and_then(Argument::as_expression)
        .and_then(static_string_value);

    let mut bound_tables = vec![BoundLinqTable {
        model: base_model,
        sql_alias: custom_base_alias
            .map(str::to_owned)
            .unwrap_or_else(|| "t0".to_owned()),
        left_joined: false,
    }];
    let mut access_accs = vec![TableAccessAcc::new(
        line_index.line_at(from_call.span().start),
        false,
    )];

    let mut join_clauses: Vec<String> = Vec::new();
    let mut where_clauses: Vec<String> = Vec::new();
    let mut group_clauses: Vec<String> = Vec::new();
    let mut group_keys: Vec<GroupKeyBinding<'_>> = Vec::new();
    let mut grouped_cols: HashSet<(usize, String)> = HashSet::new();
    let mut having_clauses: Vec<String> = Vec::new();
    let mut order_clauses: Vec<String> = Vec::new();
    let mut order_keys: Vec<OrderKeyMeta<'_>> = Vec::new();
    let mut deferred_cursors: Vec<DeferredCursorCall<'_>> = Vec::new();
    let mut has_cursor = false;
    let mut limit_sql: Option<String> = None;
    let mut offset_sql: Option<String> = None;
    let mut offset_span: Option<(usize, usize)> = None;
    let mut distinct = false;
    let mut projected_cols: Vec<ProjectedLinqColumn> = Vec::new();
    let mut has_explicit_select = false;
    let mut select_saw_aggregate = false;

    let mut params: BTreeMap<String, InferredLinqParam> = BTreeMap::new();
    let mut param_order: Vec<String> = Vec::new();

    for stage in stages {
        match stage.method {
            "delete" | "update" | "insert" | "upsert" | "drop" | "truncate" | "executeRaw" => {
                diagnostics.push(make_diag(
                    source,
                    stage.method_span.0,
                    stage.method_span.1,
                    4105,
                    format!(
                        "Mutating operation `.{}()` is forbidden in `.linq` read modules; keep writes in governed `@Command` handlers.",
                        stage.method
                    ),
                    encoding,
                ));
            }
            "distinct" => {
                distinct = true;
            }
            "join" | "innerJoin" | "leftJoin" => {
                let is_left = stage.method == "leftJoin";
                let Some(target_arg) = stage.args.first().and_then(Argument::as_expression) else {
                    diagnostics.push(make_diag(
                        source,
                        stage.method_span.0,
                        stage.method_span.1,
                        4102,
                        format!(
                            "`.{}()` requires a target model name and join predicate lambda.",
                            stage.method
                        ),
                        encoding,
                    ));
                    continue;
                };
                let Some(join_model_name) = static_string_value(target_arg) else {
                    let sp = target_arg.span();
                    diagnostics.push(make_diag(
                        source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4102,
                        "Join target model must be a static string literal.",
                        encoding,
                    ));
                    continue;
                };
                let Some(join_model) = resolve_catalog_model(&req.models, join_model_name) else {
                    let sp = target_arg.span();
                    diagnostics.push(make_diag(
                        source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4102,
                        format!("Join references unknown model/table \"{join_model_name}\" absent from offline DataCatalog."),
                        encoding,
                    ));
                    continue;
                };
                let joined_idx = bound_tables.len();
                let join_alias = format!("t{joined_idx}");
                bound_tables.push(BoundLinqTable {
                    model: join_model,
                    sql_alias: join_alias.clone(),
                    left_joined: is_left,
                });
                access_accs.push(TableAccessAcc::new(
                    line_index.line_at(stage.method_span.0 as u32),
                    true,
                ));

                let Some(pred_arg) = stage.args.get(1).and_then(Argument::as_expression) else {
                    diagnostics.push(make_diag(
                        source,
                        stage.method_span.0,
                        stage.method_span.1,
                        4104,
                        "Join requires an `ON` predicate arrow function, e.g. `(o, c) => o.customerId === c.id`.",
                        encoding,
                    ));
                    continue;
                };
                let Expression::ArrowFunctionExpression(arrow) = unwrap_expr(pred_arg) else {
                    let sp = pred_arg.span();
                    diagnostics.push(make_diag(
                        source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4104,
                        "Join predicate must be an arrow function.",
                        encoding,
                    ));
                    continue;
                };
                let (p_names, explicit_types) = extract_arrow_params_and_types(arrow, source);
                let mut tbl_map = HashMap::new();
                for (idx, name) in p_names.iter().enumerate() {
                    if idx < bound_tables.len() && !name.is_empty() {
                        tbl_map.insert(*name, idx);
                    }
                }
                let param_ident = if p_names.len() > bound_tables.len() {
                    p_names.last().copied()
                } else {
                    None
                };
                if let Some(body_expr) = arrow_return_expr(arrow) {
                    collect_predicate_access_columns(
                        body_expr,
                        &tbl_map,
                        &bound_tables,
                        param_ident,
                        &line_index,
                        Some(joined_idx),
                        &mut access_accs,
                    );
                    let mut ctx = SqlTranslateCtx {
                        source,
                        encoding,
                        enums: &req.enums,
                        table_params: tbl_map,
                        bound_tables: &bound_tables,
                        param_ident,
                        group_ident: None,
                        group_keys: &group_keys,
                        grouped_cols: &grouped_cols,
                        enforce_grouped_columns: false,
                        allow_aggregates: false,
                        inside_aggregate: false,
                        saw_aggregate: false,
                        explicit_param_types: explicit_types,
                        params: &mut params,
                        param_order: &mut param_order,
                        diagnostics: &mut diagnostics,
                    };
                    let on_sql = ctx.translate_expr(body_expr, None);
                    let kw = if is_left { "LEFT JOIN" } else { "INNER JOIN" };
                    join_clauses.push(format!(
                        "{kw} {}.{} AS {} ON {on_sql}",
                        quote_pg_ident(&join_model.schema),
                        quote_pg_ident(&join_model.table),
                        quote_pg_ident(&join_alias)
                    ));
                }
            }
            "where" => {
                let Some(pred_arg) = stage.args.first().and_then(Argument::as_expression) else {
                    diagnostics.push(make_diag(
                        source,
                        stage.method_span.0,
                        stage.method_span.1,
                        4104,
                        "`.where(...)` requires a predicate arrow function.",
                        encoding,
                    ));
                    continue;
                };
                let Expression::ArrowFunctionExpression(arrow) = unwrap_expr(pred_arg) else {
                    let sp = pred_arg.span();
                    diagnostics.push(make_diag(
                        source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4104,
                        "`.where(...)` argument must be an arrow function.",
                        encoding,
                    ));
                    continue;
                };
                let (p_names, explicit_types) = extract_arrow_params_and_types(arrow, source);
                let mut tbl_map = HashMap::new();
                let last_has_explicit_obj = !explicit_types.is_empty();
                let table_arity = if p_names.len() > bound_tables.len() {
                    bound_tables.len()
                } else if last_has_explicit_obj && p_names.len() >= 2 {
                    p_names.len() - 1
                } else {
                    p_names.len().min(bound_tables.len())
                };
                for (idx, name) in p_names.iter().take(table_arity).enumerate() {
                    if !name.is_empty() {
                        tbl_map.insert(*name, idx);
                    }
                }
                let param_ident = if p_names.len() > table_arity {
                    p_names.get(table_arity).copied()
                } else {
                    None
                };
                if let Some(body_expr) = arrow_return_expr(arrow) {
                    collect_predicate_access_columns(
                        body_expr,
                        &tbl_map,
                        &bound_tables,
                        param_ident,
                        &line_index,
                        None,
                        &mut access_accs,
                    );
                    let mut ctx = SqlTranslateCtx {
                        source,
                        encoding,
                        enums: &req.enums,
                        table_params: tbl_map,
                        bound_tables: &bound_tables,
                        param_ident,
                        group_ident: None,
                        group_keys: &group_keys,
                        grouped_cols: &grouped_cols,
                        enforce_grouped_columns: false,
                        allow_aggregates: false,
                        inside_aggregate: false,
                        saw_aggregate: false,
                        explicit_param_types: explicit_types,
                        params: &mut params,
                        param_order: &mut param_order,
                        diagnostics: &mut diagnostics,
                    };
                    let pred_sql = ctx.translate_expr(body_expr, None);
                    where_clauses.push(pred_sql);
                }
            }
            "groupBy" => {
                let stage_line = line_index.line_at(stage.method_span.0 as u32);
                let Some(gb_arg) = stage.args.first().and_then(Argument::as_expression) else {
                    diagnostics.push(make_diag(
                        source,
                        stage.method_span.0,
                        stage.method_span.1,
                        4104,
                        "`.groupBy(...)` requires a key selector arrow function `(o) => o.status` or `(o) => ({ status: o.status })`.",
                        encoding,
                    ));
                    continue;
                };
                let Expression::ArrowFunctionExpression(arrow) = unwrap_expr(gb_arg) else {
                    let sp = gb_arg.span();
                    diagnostics.push(make_diag(
                        source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4104,
                        "`.groupBy(...)` argument must be an arrow function.",
                        encoding,
                    ));
                    continue;
                };
                let (p_names, explicit_types) = extract_arrow_params_and_types(arrow, source);
                let mut tbl_map = HashMap::new();
                for (idx, name) in p_names.iter().take(bound_tables.len()).enumerate() {
                    if !name.is_empty() {
                        tbl_map.insert(*name, idx);
                    }
                }
                let Some(body_expr) = arrow_return_expr(arrow) else {
                    continue;
                };
                let mut ctx = SqlTranslateCtx {
                    source,
                    encoding,
                    enums: &req.enums,
                    table_params: tbl_map,
                    bound_tables: &bound_tables,
                    param_ident: None,
                    group_ident: None,
                    group_keys: &[],
                    grouped_cols: &HashSet::new(),
                    enforce_grouped_columns: false,
                    allow_aggregates: false,
                    inside_aggregate: false,
                    saw_aggregate: false,
                    explicit_param_types: explicit_types,
                    params: &mut params,
                    param_order: &mut param_order,
                    diagnostics: &mut diagnostics,
                };
                match unwrap_expr(body_expr) {
                    Expression::ObjectExpression(obj) => {
                        for pk in &obj.properties {
                            let ObjectPropertyKind::ObjectProperty(prop) = pk else {
                                continue;
                            };
                            let PropertyKey::StaticIdentifier(key_id) = &prop.key else {
                                let sp = prop.span();
                                ctx.diagnostics.push(make_diag(
                                    source,
                                    sp.start as usize,
                                    (sp.end - sp.start) as usize,
                                    4104,
                                    "`.groupBy(...)` key object properties must be static identifiers.",
                                    encoding,
                                ));
                                continue;
                            };
                            if let Some((ti, sql_col, field, left_joined)) =
                                ctx.resolve_table_field_with_idx(&prop.value)
                            {
                                if !field.array {
                                    access_accs[ti].push_group_by(&field.column, stage_line);
                                }
                                grouped_cols.insert((ti, field.column.clone()));
                                if !group_clauses.contains(&sql_col) {
                                    group_clauses.push(sql_col.clone());
                                }
                                group_keys.push(GroupKeyBinding {
                                    key_prop: Some(key_id.name.as_str().to_owned()),
                                    table_idx: ti,
                                    field,
                                    sql_expr: sql_col,
                                    ts_type: catalog_field_to_ts(field, &req.enums, left_joined),
                                });
                            }
                        }
                    }
                    single_expr => {
                        if let Some((ti, sql_col, field, left_joined)) =
                            ctx.resolve_table_field_with_idx(single_expr)
                        {
                            if !field.array {
                                access_accs[ti].push_group_by(&field.column, stage_line);
                            }
                            grouped_cols.insert((ti, field.column.clone()));
                            if !group_clauses.contains(&sql_col) {
                                group_clauses.push(sql_col.clone());
                            }
                            group_keys.push(GroupKeyBinding {
                                key_prop: None,
                                table_idx: ti,
                                field,
                                sql_expr: sql_col,
                                ts_type: catalog_field_to_ts(field, &req.enums, left_joined),
                            });
                        } else {
                            let sp = single_expr.span();
                            ctx.diagnostics.push(make_diag(
                                source,
                                sp.start as usize,
                                (sp.end - sp.start) as usize,
                                4104,
                                "`.groupBy(...)` must select model column(s), e.g. `(o) => o.status` or `(o) => ({ status: o.status })`.",
                                encoding,
                            ));
                        }
                    }
                }
            }
            "having" => {
                if group_clauses.is_empty() {
                    diagnostics.push(make_diag(
                        source,
                        stage.method_span.0,
                        stage.method_span.1,
                        4107,
                        "`.having(...)` requires a preceding `.groupBy(...)` clause.",
                        encoding,
                    ));
                    continue;
                }
                let Some(hav_arg) = stage.args.first().and_then(Argument::as_expression) else {
                    diagnostics.push(make_diag(
                        source,
                        stage.method_span.0,
                        stage.method_span.1,
                        4104,
                        "`.having(...)` requires a predicate arrow function.",
                        encoding,
                    ));
                    continue;
                };
                let Expression::ArrowFunctionExpression(arrow) = unwrap_expr(hav_arg) else {
                    let sp = hav_arg.span();
                    diagnostics.push(make_diag(
                        source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4104,
                        "`.having(...)` argument must be an arrow function.",
                        encoding,
                    ));
                    continue;
                };
                let Some(body_expr) = arrow_return_expr(arrow) else {
                    continue;
                };
                let (p_names, explicit_types) = extract_arrow_params_and_types(arrow, source);
                let mut tbl_map = HashMap::new();
                let t_len = bound_tables.len();
                for (idx, name) in p_names.iter().take(t_len).enumerate() {
                    if !name.is_empty() {
                        tbl_map.insert(*name, idx);
                    }
                }
                let (group_ident, param_ident) = if p_names.len() >= t_len + 2 {
                    (p_names.get(t_len).copied(), p_names.get(t_len + 1).copied())
                } else if p_names.len() == t_len + 1 {
                    let extra = p_names[t_len];
                    if expr_uses_ident_as_group_helper(body_expr, extra) {
                        (Some(extra), None)
                    } else {
                        (None, Some(extra))
                    }
                } else {
                    (None, None)
                };

                let mut ctx = SqlTranslateCtx {
                    source,
                    encoding,
                    enums: &req.enums,
                    table_params: tbl_map,
                    bound_tables: &bound_tables,
                    param_ident,
                    group_ident,
                    group_keys: &group_keys,
                    grouped_cols: &grouped_cols,
                    enforce_grouped_columns: true,
                    allow_aggregates: true,
                    inside_aggregate: false,
                    saw_aggregate: false,
                    explicit_param_types: explicit_types,
                    params: &mut params,
                    param_order: &mut param_order,
                    diagnostics: &mut diagnostics,
                };
                let hav_sql = ctx.translate_expr(body_expr, None);
                having_clauses.push(hav_sql);
            }
            "orderBy" | "orderByDesc" | "thenBy" | "thenByDesc" => {
                let default_desc = matches!(stage.method, "orderByDesc" | "thenByDesc");
                let explicit_dir = stage
                    .args
                    .get(1)
                    .and_then(Argument::as_expression)
                    .and_then(static_string_value)
                    .map(|s| s.eq_ignore_ascii_case("desc"));
                let is_desc = explicit_dir.unwrap_or(default_desc);
                let stage_line = line_index.line_at(stage.method_span.0 as u32);
                if let Some(sel_arg) = stage.args.first().and_then(Argument::as_expression) {
                    if let Expression::ArrowFunctionExpression(arrow) = unwrap_expr(sel_arg) {
                        let (p_names, explicit_types) =
                            extract_arrow_params_and_types(arrow, source);
                        let mut tbl_map = HashMap::new();
                        let t_len = bound_tables.len();
                        for (idx, name) in p_names.iter().take(t_len).enumerate() {
                            if !name.is_empty() {
                                tbl_map.insert(*name, idx);
                            }
                        }
                        let group_ident = if p_names.len() > t_len {
                            p_names.get(t_len).copied()
                        } else {
                            None
                        };
                        if let Some(body_expr) = arrow_return_expr(arrow) {
                            let dir = if is_desc { "DESC" } else { "ASC" };
                            let resolved_col = resolve_table_col_for_access(
                                body_expr,
                                &tbl_map,
                                &bound_tables,
                                &line_index,
                            );
                            if let Some((ti, tf, _)) = resolved_col {
                                if !tf.array {
                                    access_accs[ti].push_order_by(&tf.column, dir, stage_line);
                                }
                            }
                            let has_group = !group_clauses.is_empty();
                            let mut ctx = SqlTranslateCtx {
                                source,
                                encoding,
                                enums: &req.enums,
                                table_params: tbl_map,
                                bound_tables: &bound_tables,
                                param_ident: None,
                                group_ident,
                                group_keys: &group_keys,
                                grouped_cols: &grouped_cols,
                                enforce_grouped_columns: has_group,
                                allow_aggregates: true,
                                inside_aggregate: false,
                                saw_aggregate: false,
                                explicit_param_types: explicit_types,
                                params: &mut params,
                                param_order: &mut param_order,
                                diagnostics: &mut diagnostics,
                            };
                            // Also record `g.key.<prop>` sort column onto access_accs!
                            let group_key_col = ctx.resolve_group_key_ref(body_expr);
                            let col_sql =
                                if let Some((gk_sql, _, (g_ti, ref g_col))) = group_key_col {
                                    if !g_col.is_empty() {
                                        access_accs[g_ti].push_order_by(g_col, dir, stage_line);
                                    }
                                    gk_sql
                                } else {
                                    ctx.translate_expr(body_expr, None)
                                };
                            order_keys.push(OrderKeyMeta {
                                table_idx: resolved_col.map(|(ti, _, _)| ti),
                                field: resolved_col.map(|(_, tf, _)| tf),
                                sql_expr: col_sql.clone(),
                                is_desc,
                            });
                            order_clauses.push(format!("{col_sql} {dir}"));
                        }
                    }
                }
            }
            "afterCursor" | "beforeCursor" => {
                has_cursor = true;
                let is_before = stage.method == "beforeCursor";
                let cursor_line = line_index.line_at(stage.method_span.0 as u32);
                if order_keys.is_empty() {
                    deferred_cursors.push(DeferredCursorCall {
                        is_before,
                        method_span: stage.method_span,
                        args: stage.args,
                        line: cursor_line,
                    });
                } else if let Some(pred) = synthesize_keyset_cursor_predicate(
                    source,
                    encoding,
                    &req.enums,
                    is_before,
                    stage.method_span,
                    stage.args,
                    &order_keys,
                    cursor_line,
                    &mut access_accs,
                    &mut params,
                    &mut param_order,
                    &mut diagnostics,
                ) {
                    where_clauses.push(pred);
                }
            }
            "limit" | "take" | "offset" | "skip" => {
                let is_limit = matches!(stage.method, "limit" | "take");
                if !is_limit {
                    offset_span = Some(stage.method_span);
                }
                if let Some(arg) = stage.args.first().and_then(Argument::as_expression) {
                    match unwrap_expr(arg) {
                        Expression::NumericLiteral(n)
                            if n.value >= 0.0 && n.value.fract() == 0.0 =>
                        {
                            let val_sql = format!("{}", n.value as u64);
                            if is_limit {
                                limit_sql = Some(val_sql);
                            } else {
                                offset_sql = Some(val_sql);
                            }
                        }
                        Expression::ArrowFunctionExpression(arrow) => {
                            let (p_names, explicit_types) =
                                extract_arrow_params_and_types(arrow, source);
                            let param_ident = p_names.first().copied();
                            if let Some(body_expr) = arrow_return_expr(arrow) {
                                let mut ctx = SqlTranslateCtx {
                                    source,
                                    encoding,
                                    enums: &req.enums,
                                    table_params: HashMap::new(),
                                    bound_tables: &bound_tables,
                                    param_ident,
                                    group_ident: None,
                                    group_keys: &group_keys,
                                    grouped_cols: &grouped_cols,
                                    enforce_grouped_columns: false,
                                    allow_aggregates: false,
                                    inside_aggregate: false,
                                    saw_aggregate: false,
                                    explicit_param_types: explicit_types,
                                    params: &mut params,
                                    param_order: &mut param_order,
                                    diagnostics: &mut diagnostics,
                                };
                                let slot_sql =
                                    ctx.translate_expr(body_expr, Some("number".to_owned()));
                                if is_limit {
                                    limit_sql = Some(slot_sql);
                                } else {
                                    offset_sql = Some(slot_sql);
                                }
                            }
                        }
                        other => {
                            let sp = other.span();
                            diagnostics.push(make_diag(
                                source,
                                sp.start as usize,
                                (sp.end - sp.start) as usize,
                                4104,
                                format!("`.{}()` expects a non-negative integer literal or `(p) => p.limit` parameter selector.", stage.method),
                                encoding,
                            ));
                        }
                    }
                }
            }
            "select" => {
                has_explicit_select = true;
                let Some(sel_arg) = stage.args.first().and_then(Argument::as_expression) else {
                    diagnostics.push(make_diag(
                        source,
                        stage.method_span.0,
                        stage.method_span.1,
                        4104,
                        "`.select(...)` requires a projection arrow function `(o) => ({ ... })`.",
                        encoding,
                    ));
                    continue;
                };
                let Expression::ArrowFunctionExpression(arrow) = unwrap_expr(sel_arg) else {
                    let sp = sel_arg.span();
                    diagnostics.push(make_diag(
                        source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4104,
                        "`.select(...)` argument must be an arrow function.",
                        encoding,
                    ));
                    continue;
                };
                let (p_names, explicit_types) = extract_arrow_params_and_types(arrow, source);
                let mut tbl_map = HashMap::new();
                let t_len = bound_tables.len();
                for (idx, name) in p_names.iter().take(t_len).enumerate() {
                    if !name.is_empty() {
                        tbl_map.insert(*name, idx);
                    }
                }
                let group_ident = if p_names.len() > t_len {
                    p_names.get(t_len).copied()
                } else {
                    None
                };
                let Some(body_expr) = arrow_return_expr(arrow) else {
                    let sp = arrow.span();
                    diagnostics.push(make_diag(
                        source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4104,
                        "`.select(...)` lambda must return an object literal `{ alias: o.field }`.",
                        encoding,
                    ));
                    continue;
                };
                let Expression::ObjectExpression(obj) = unwrap_expr(body_expr) else {
                    let sp = body_expr.span();
                    diagnostics.push(make_diag(
                        source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4104,
                        "`.select(...)` must project a flat monomorphic object literal `{ key: o.field }`.",
                        encoding,
                    ));
                    continue;
                };

                let has_group = !group_clauses.is_empty();
                let mut ctx = SqlTranslateCtx {
                    source,
                    encoding,
                    enums: &req.enums,
                    table_params: tbl_map,
                    bound_tables: &bound_tables,
                    param_ident: None,
                    group_ident,
                    group_keys: &group_keys,
                    grouped_cols: &grouped_cols,
                    enforce_grouped_columns: has_group,
                    allow_aggregates: true,
                    inside_aggregate: false,
                    saw_aggregate: false,
                    explicit_param_types: explicit_types,
                    params: &mut params,
                    param_order: &mut param_order,
                    diagnostics: &mut diagnostics,
                };

                projected_cols.clear();
                for prop_kind in &obj.properties {
                    let ObjectPropertyKind::ObjectProperty(prop) = prop_kind else {
                        continue;
                    };
                    let PropertyKey::StaticIdentifier(key_id) = &prop.key else {
                        let sp = prop.span();
                        ctx.diagnostics.push(make_diag(
                            source,
                            sp.start as usize,
                            (sp.end - sp.start) as usize,
                            4104,
                            "`.select(...)` object keys must be static identifiers.",
                            encoding,
                        ));
                        continue;
                    };
                    let out_alias = key_id.name.as_str().to_owned();
                    let orig_key_start = key_id.span().start as usize;

                    let (val_sql, ts_ty, raw_table_col) =
                        ctx.translate_projection_value(&prop.value);
                    projected_cols.push(ProjectedLinqColumn {
                        sql_expr: format!("{val_sql} AS {}", quote_pg_ident(&out_alias)),
                        alias: out_alias,
                        ts_type: ts_ty,
                        orig_byte_start: Some(orig_key_start),
                        table_col: raw_table_col,
                    });
                }
                select_saw_aggregate = ctx.saw_aggregate;
            }
            other => {
                diagnostics.push(make_diag(
                    source,
                    stage.method_span.0,
                    stage.method_span.1,
                    4104,
                    format!("Unknown `.linq` query operator `.{other}()`; supported operators: join, leftJoin, where, groupBy, having, select, orderBy, orderByDesc, thenBy, thenByDesc, afterCursor, beforeCursor, distinct, limit/take, offset/skip."),
                    encoding,
                ));
            }
        }
    }

    for dc in deferred_cursors {
        if let Some(pred) = synthesize_keyset_cursor_predicate(
            source,
            encoding,
            &req.enums,
            dc.is_before,
            dc.method_span,
            dc.args,
            &order_keys,
            dc.line,
            &mut access_accs,
            &mut params,
            &mut param_order,
            &mut diagnostics,
        ) {
            where_clauses.push(pred);
        }
    }

    if has_cursor {
        if let Some((o_start, o_len)) = offset_span {
            diagnostics.push(make_diag(
                source,
                o_start,
                o_len,
                4108,
                "Keyset cursor pagination (`.afterCursor` / `.beforeCursor`) cannot be combined with `.offset()` / `.skip()`.",
                encoding,
            ));
        }
    }

    if select_saw_aggregate && group_clauses.is_empty() {
        for col in &projected_cols {
            if col.table_col.is_some() {
                let start = col.orig_byte_start.unwrap_or(0);
                diagnostics.push(make_diag(
                    source,
                    start,
                    col.alias.len().max(1),
                    4107,
                    format!(
                        "Projected column \"{}\" cannot be mixed with aggregate functions without `.groupBy(...)`.",
                        col.alias
                    ),
                    encoding,
                ));
            }
        }
    }

    if !has_explicit_select {
        if !group_keys.is_empty() {
            for gk in &group_keys {
                let alias = gk.key_prop.clone().unwrap_or_else(|| gk.field.name.clone());
                projected_cols.push(ProjectedLinqColumn {
                    sql_expr: format!("{} AS {}", gk.sql_expr, quote_pg_ident(&alias)),
                    alias,
                    ts_type: gk.ts_type.clone(),
                    orig_byte_start: None,
                    table_col: Some((gk.table_idx, gk.field.column.clone())),
                });
            }
        } else {
            let primary = &bound_tables[0];
            for f in &primary.model.fields {
                if f.ignored || f.kind == "relation" {
                    continue;
                }
                let col_sql = format!(
                    "{}.{} AS {}",
                    quote_pg_ident(&primary.sql_alias),
                    quote_pg_ident(&f.column),
                    quote_pg_ident(&f.name)
                );
                projected_cols.push(ProjectedLinqColumn {
                    alias: f.name.clone(),
                    sql_expr: col_sql,
                    ts_type: catalog_field_to_ts(f, &req.enums, primary.left_joined),
                    orig_byte_start: None,
                    table_col: Some((0, f.column.clone())),
                });
            }
        }
    }

    // When `SELECT DISTINCT` projects 1..=3 concrete scalar columns on a single table without `GROUP BY`,
    // record those distinct key columns in `group_by_columns` so B-tree E-G-S / index-only deduplication is checked.
    if distinct && group_clauses.is_empty() && has_explicit_select && !select_saw_aggregate {
        let distinct_tcs: Vec<(usize, String)> = projected_cols
            .iter()
            .filter_map(|c| c.table_col.clone())
            .collect();
        if !distinct_tcs.is_empty()
            && distinct_tcs.len() == projected_cols.len()
            && distinct_tcs.len() <= 3
        {
            let first_ti = distinct_tcs[0].0;
            if distinct_tcs.iter().all(|(ti, _)| *ti == first_ti) {
                let d_line = access_accs[first_ti].decl_line;
                for (_, col_name) in distinct_tcs {
                    access_accs[first_ti].push_group_by(&col_name, d_line);
                }
            }
        }
    }

    let select_kw = if distinct {
        "SELECT DISTINCT"
    } else {
        "SELECT"
    };
    let select_list = if projected_cols.is_empty() {
        "1".to_owned()
    } else {
        projected_cols
            .iter()
            .map(|c| c.sql_expr.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    };

    let base = &bound_tables[0];
    let mut sql_parts = vec![
        format!("{select_kw} {select_list}"),
        format!(
            "FROM {}.{} AS {}",
            quote_pg_ident(&base.model.schema),
            quote_pg_ident(&base.model.table),
            quote_pg_ident(&base.sql_alias)
        ),
    ];
    for jc in &join_clauses {
        sql_parts.push(jc.clone());
    }
    if !where_clauses.is_empty() {
        sql_parts.push(format!("WHERE {}", where_clauses.join(" AND ")));
    }
    if !group_clauses.is_empty() {
        sql_parts.push(format!("GROUP BY {}", group_clauses.join(", ")));
    }
    if !having_clauses.is_empty() {
        sql_parts.push(format!("HAVING {}", having_clauses.join(" AND ")));
    }
    if !order_clauses.is_empty() {
        sql_parts.push(format!("ORDER BY {}", order_clauses.join(", ")));
    }
    if let Some(lim) = &limit_sql {
        sql_parts.push(format!("LIMIT {lim}"));
    }
    if let Some(off) = &offset_sql {
        sql_parts.push(format!("OFFSET {off}"));
    }

    let compiled_sql = sql_parts.join("\n");
    let normalized_sql = normalize_sql_for_prepare_hash(&compiled_sql);
    let sql_hash = sha256_hex(normalized_sql.as_bytes());
    let column_names: Vec<String> = projected_cols.iter().map(|c| c.alias.clone()).collect();

    let mut ts_lines = vec![
        "// GENERATED IN-MEMORY BY supacloud-app-compiler (Rust Oxc .linq -> PostgreSQL)"
            .to_owned(),
        "export interface SupaCloudMappedReadSqlQuery<TParams, TRow> {".to_owned(),
        "  readonly kind: \"supacloud.sql.read\";".to_owned(),
        "  readonly sourceLanguage: \"linq\";".to_owned(),
        "  readonly sql: string;".to_owned(),
        "  readonly normalizedSql: string;".to_owned(),
        "  readonly sha256: string;".to_owned(),
        "  readonly paramNames: readonly string[];".to_owned(),
        "  readonly columns: readonly string[];".to_owned(),
        "  readonly __paramsType?: TParams;".to_owned(),
        "  readonly __rowType?: TRow;".to_owned(),
        "}".to_owned(),
    ];

    let mut virtual_byte_cursor: usize = ts_lines.iter().map(|l| l.len() + 1).sum();
    let mut append_line = |line: String| -> usize {
        let start = virtual_byte_cursor;
        virtual_byte_cursor += line.len() + 1;
        ts_lines.push(line);
        start
    };

    let mut candidates = Vec::new();

    if param_order.is_empty() {
        append_line("export type SqlParams = Readonly<Record<string, never>>;".to_owned());
    } else {
        append_line("export interface SqlParams {".to_owned());
        for p_name in &param_order {
            if let Some(p_meta) = params.get(p_name) {
                let prefix = "  readonly ";
                let line = format!("{prefix}{}: {};", p_meta.name, p_meta.ts_type);
                let line_start = append_line(line);
                candidates.push(CandidateByteSpan {
                    virtual_byte_start: line_start + prefix.len(),
                    original_byte_start: p_meta.orig_byte_start,
                    byte_len: p_meta.name.len(),
                });
            }
        }
        append_line("}".to_owned());
    }
    append_line("export type LinqParams = SqlParams;".to_owned());

    if projected_cols.is_empty() {
        append_line("export type SqlRow = Readonly<Record<string, unknown>>;".to_owned());
    } else {
        append_line("export interface SqlRow {".to_owned());
        for col in &projected_cols {
            let prefix = "  readonly ";
            let line = format!("{prefix}{}: {};", col.alias, col.ts_type);
            let line_start = append_line(line);
            if let Some(orig_start) = col.orig_byte_start {
                candidates.push(CandidateByteSpan {
                    virtual_byte_start: line_start + prefix.len(),
                    original_byte_start: orig_start,
                    byte_len: col.alias.len(),
                });
            }
        }
        append_line("}".to_owned());
    }
    append_line("export type LinqRow = SqlRow;".to_owned());

    let runtime_payload = serde_json::json!({
        "kind": "supacloud.sql.read",
        "sourceLanguage": "linq",
        "sql": compiled_sql,
        "normalizedSql": normalized_sql,
        "sha256": sql_hash,
        "paramNames": param_order,
        "columns": column_names,
    });
    let payload_json = serde_json::to_string(&runtime_payload).unwrap_or_else(|_| "{}".to_owned());

    append_line(format!(
        "export const query: SupaCloudMappedReadSqlQuery<SqlParams, SqlRow> = Object.freeze({payload_json});"
    ));
    append_line("export default query;".to_owned());

    let virtual_type_script = format!("{}\n", ts_lines.join("\n"));
    let runtime_java_script = format!(
        "// GENERATED BY supacloud-app-compiler CONTENT LOADER (.linq)\nexport const query = Object.freeze({payload_json});\nexport default query;\n"
    );

    let mappings =
        build_ordered_verbatim_mappings(&virtual_type_script, source, candidates, encoding);

    let has_limit = limit_sql.is_some();
    let query_access_plan: Vec<LinqTableAccessPathDto> = bound_tables
        .iter()
        .zip(access_accs)
        .map(|(bound, acc)| LinqTableAccessPathDto {
            model_name: bound.model.name.clone(),
            schema: bound.model.schema.clone(),
            table: bound.model.table.clone(),
            sql_alias: bound.sql_alias.clone(),
            is_joined: acc.is_joined,
            join_eq_columns: acc.join_eq_columns,
            where_eq_columns: acc.where_eq_columns,
            where_range_columns: acc.where_range_columns,
            group_by_columns: acc.group_by_columns,
            order_by_columns: acc.order_by_columns,
            keyset_cursor_columns: acc.keyset_cursor_columns,
            has_distinct: distinct && !acc.is_joined,
            has_limit,
            line: acc
                .cursor_line
                .or(acc.group_line)
                .or(acc.predicate_line)
                .or(acc.sort_line)
                .or(acc.join_line)
                .unwrap_or(acc.decl_line),
        })
        .collect();

    CompiledContentMapDto {
        kind: "linq".to_owned(),
        virtual_type_script,
        runtime_java_script,
        mappings,
        diagnostics,
        compiled_sql: Some(compiled_sql),
        sha256: Some(sql_hash),
        query_access_plan,
    }
}

fn empty_linq_fallback(diagnostics: Vec<ContentMapDiagnosticDto>) -> CompiledContentMapDto {
    CompiledContentMapDto {
        kind: "linq".to_owned(),
        virtual_type_script: "export {};\n".to_owned(),
        runtime_java_script: "export {};\n".to_owned(),
        mappings: Vec::new(),
        diagnostics,
        compiled_sql: None,
        sha256: None,
        query_access_plan: Vec::new(),
    }
}
