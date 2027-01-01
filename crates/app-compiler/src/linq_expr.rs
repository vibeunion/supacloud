//! Expression translation, aggregate lowering (`count`/`countDistinct`/`sum`/`min`/`max`),
//! `GROUP BY` / `HAVING` ungrouped-column safety (`4107`), Keyset Cursor predicate synthesis
//! (`.afterCursor` / `.beforeCursor`, `4108`), and B-tree access-path extraction for `.linq`.

use crate::linq_sql::{
    CatalogEnumDto, CatalogFieldDto, CatalogModelDto, ContentMapDiagnosticDto, LinqOrderByColumnDto,
};
use crate::span_utils::{unwrap_expr, LineIndex};
use oxc_ast::ast::{
    Argument, ArrowFunctionBody, ArrowFunctionExpression, BinaryOperator, BindingPattern,
    Expression, LogicalOperator, ObjectPropertyKind, PropertyKey, Statement, TSType, UnaryOperator,
};
use oxc_span::GetSpan;
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Debug, Clone)]
pub(crate) struct BoundLinqTable<'a> {
    pub model: &'a CatalogModelDto,
    pub sql_alias: String,
    pub left_joined: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct InferredLinqParam {
    pub name: String,
    pub ts_type: String,
    pub orig_byte_start: usize,
    pub explicit_type: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct ProjectedLinqColumn {
    pub alias: String,
    pub sql_expr: String,
    pub ts_type: String,
    pub orig_byte_start: Option<usize>,
    pub table_col: Option<(usize, String)>,
}

#[derive(Debug, Clone)]
pub(crate) struct GroupKeyBinding<'a> {
    pub key_prop: Option<String>,
    pub table_idx: usize,
    pub field: &'a CatalogFieldDto,
    pub sql_expr: String,
    pub ts_type: String,
}

#[derive(Debug, Clone)]
pub(crate) struct OrderKeyMeta<'a> {
    pub table_idx: Option<usize>,
    pub field: Option<&'a CatalogFieldDto>,
    pub sql_expr: String,
    pub is_desc: bool,
}

pub(crate) fn clamp_char_boundary(text: &str, mut idx: usize) -> usize {
    idx = idx.min(text.len());
    while idx > 0 && !text.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

pub(crate) fn byte_offset_to_encoded(text: &str, byte_offset: usize, encoding: &str) -> usize {
    let clamped = clamp_char_boundary(text, byte_offset);
    if encoding == "utf-8" {
        clamped
    } else {
        text[..clamped].chars().map(char::len_utf16).sum()
    }
}

pub(crate) fn make_diag(
    source: &str,
    byte_start: usize,
    byte_len: usize,
    code: u32,
    msg: impl Into<String>,
    encoding: &str,
) -> ContentMapDiagnosticDto {
    let safe_start = clamp_char_boundary(source, byte_start);
    let safe_end = clamp_char_boundary(source, safe_start.saturating_add(byte_len));
    let enc_start = byte_offset_to_encoded(source, safe_start, encoding);
    let enc_end = byte_offset_to_encoded(source, safe_end, encoding);
    ContentMapDiagnosticDto {
        message_text: msg.into(),
        start: enc_start,
        length: enc_end.saturating_sub(enc_start),
        code,
    }
}

pub(crate) fn zmodel_scalar_to_ts(type_name: &str) -> &'static str {
    match type_name {
        "String" | "Decimal" | "DateTime" => "string",
        "Int" | "Float" => "number",
        "BigInt" => "bigint",
        "Boolean" => "boolean",
        "Bytes" => "Uint8Array",
        _ => "unknown",
    }
}

pub(crate) fn catalog_field_to_ts(
    field: &CatalogFieldDto,
    enums: &[CatalogEnumDto],
    force_nullable: bool,
) -> String {
    let base = if field.kind == "enum" {
        enums
            .iter()
            .find(|e| e.name == field.type_name)
            .map(|e| {
                if e.values.is_empty() {
                    "string".to_owned()
                } else {
                    e.values
                        .iter()
                        .map(|v| serde_json::to_string(v).unwrap_or_else(|_| "\"\"".to_owned()))
                        .collect::<Vec<_>>()
                        .join(" | ")
                }
            })
            .unwrap_or_else(|| "string".to_owned())
    } else if field.kind == "scalar" {
        zmodel_scalar_to_ts(&field.type_name).to_owned()
    } else {
        "unknown".to_owned()
    };

    let list_adjusted = if field.array {
        format!("readonly ({base})[]")
    } else {
        base
    };

    if field.optional || force_nullable {
        format!("{list_adjusted} | null")
    } else {
        list_adjusted
    }
}

pub(crate) fn quote_pg_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

pub(crate) fn escape_pg_literal(val: &str) -> String {
    format!("'{}'", val.replace('\'', "''"))
}

pub(crate) fn resolve_catalog_model<'a>(
    models: &'a [CatalogModelDto],
    target: &str,
) -> Option<&'a CatalogModelDto> {
    let clean = target.trim().trim_matches('"');
    if let Some(m) = models.iter().find(|m| m.name == clean || m.table == clean) {
        return Some(m);
    }
    if let Some((schema, table)) = clean.split_once('.') {
        let s = schema.trim_matches('"');
        let t = table.trim_matches('"');
        return models.iter().find(|m| m.schema == s && m.table == t);
    }
    None
}

pub(crate) fn resolve_model_field<'a>(
    model: &'a CatalogModelDto,
    prop: &str,
) -> Option<&'a CatalogFieldDto> {
    model
        .fields
        .iter()
        .find(|f| !f.ignored && f.kind != "relation" && (f.name == prop || f.column == prop))
}

fn ts_type_annotation_to_str(ts_type: &TSType<'_>, source: &str) -> String {
    match ts_type {
        TSType::TSStringKeyword(_) => "string".to_owned(),
        TSType::TSNumberKeyword(_) => "number".to_owned(),
        TSType::TSBooleanKeyword(_) => "boolean".to_owned(),
        TSType::TSBigIntKeyword(_) => "bigint".to_owned(),
        TSType::TSArrayType(arr) => {
            let inner = ts_type_annotation_to_str(&arr.element_type, source);
            format!("readonly ({inner})[]")
        }
        _ => {
            let sp = ts_type.span();
            let s = (sp.start as usize).min(source.len());
            let e = (sp.end as usize).min(source.len()).max(s);
            let raw = source[s..e].trim();
            if raw.is_empty() {
                "unknown".to_owned()
            } else {
                raw.to_owned()
            }
        }
    }
}

pub(crate) fn extract_arrow_params_and_types<'a>(
    arrow: &'a ArrowFunctionExpression<'a>,
    source: &str,
) -> (Vec<&'a str>, HashMap<String, (String, usize)>) {
    let mut names = Vec::new();
    let mut explicit_param_fields: HashMap<String, (String, usize)> = HashMap::new();

    for param in &arrow.params.items {
        if let BindingPattern::BindingIdentifier(id) = &param.pattern {
            names.push(id.name.as_str());
            if let Some(ann) = &param.type_annotation {
                if let TSType::TSTypeLiteral(lit) = &ann.type_annotation {
                    for member in &lit.members {
                        if let oxc_ast::ast::TSSignature::TSPropertySignature(prop) = member {
                            if let PropertyKey::StaticIdentifier(pk) = &prop.key {
                                let base_ty = prop
                                    .type_annotation
                                    .as_ref()
                                    .map(|ta| {
                                        ts_type_annotation_to_str(&ta.type_annotation, source)
                                    })
                                    .unwrap_or_else(|| "unknown".to_owned());
                                let full_ty = if prop.optional && !base_ty.contains("null") {
                                    format!("{base_ty} | null")
                                } else {
                                    base_ty
                                };
                                explicit_param_fields.insert(
                                    pk.name.as_str().to_owned(),
                                    (full_ty, pk.span().start as usize),
                                );
                            }
                        }
                    }
                }
            }
        } else {
            names.push("");
        }
    }
    (names, explicit_param_fields)
}

pub(crate) fn arrow_return_expr<'a>(
    arrow: &'a ArrowFunctionExpression<'a>,
) -> Option<&'a Expression<'a>> {
    match &arrow.body {
        ArrowFunctionBody::FunctionBody(fb) => {
            if fb.statements.len() == 1 {
                match &fb.statements[0] {
                    Statement::ReturnStatement(ret) => ret.argument.as_ref().map(unwrap_expr),
                    Statement::ExpressionStatement(es) => Some(unwrap_expr(&es.expression)),
                    _ => None,
                }
            } else {
                None
            }
        }
        other => other.as_expression().map(unwrap_expr),
    }
}

pub(crate) fn expr_uses_ident_as_group_helper(expr: &Expression<'_>, ident: &str) -> bool {
    if ident.is_empty() {
        return false;
    }
    match unwrap_expr(expr) {
        Expression::StaticMemberExpression(mem) => {
            if let Expression::Identifier(obj) = unwrap_expr(&mem.object) {
                if obj.name.as_str() == ident
                    && matches!(
                        mem.property.name.as_str(),
                        "key" | "count" | "countDistinct" | "sum" | "min" | "max"
                    )
                {
                    return true;
                }
            }
            expr_uses_ident_as_group_helper(&mem.object, ident)
        }
        Expression::CallExpression(call) => {
            expr_uses_ident_as_group_helper(&call.callee, ident)
                || call
                    .arguments
                    .iter()
                    .filter_map(Argument::as_expression)
                    .any(|a| expr_uses_ident_as_group_helper(a, ident))
        }
        Expression::BinaryExpression(bin) => {
            expr_uses_ident_as_group_helper(&bin.left, ident)
                || expr_uses_ident_as_group_helper(&bin.right, ident)
        }
        Expression::LogicalExpression(log) => {
            expr_uses_ident_as_group_helper(&log.left, ident)
                || expr_uses_ident_as_group_helper(&log.right, ident)
        }
        Expression::UnaryExpression(u) => expr_uses_ident_as_group_helper(&u.argument, ident),
        Expression::ObjectExpression(obj) => obj.properties.iter().any(|p| match p {
            ObjectPropertyKind::ObjectProperty(op) => {
                expr_uses_ident_as_group_helper(&op.value, ident)
            }
            ObjectPropertyKind::SpreadProperty(sp) => {
                expr_uses_ident_as_group_helper(&sp.argument, ident)
            }
        }),
        _ => false,
    }
}

pub(crate) struct SqlTranslateCtx<'a, 'b> {
    pub source: &'b str,
    pub encoding: &'b str,
    pub enums: &'a [CatalogEnumDto],
    pub table_params: HashMap<&'a str, usize>,
    pub bound_tables: &'b [BoundLinqTable<'a>],
    pub param_ident: Option<&'a str>,
    pub group_ident: Option<&'a str>,
    pub group_keys: &'b [GroupKeyBinding<'a>],
    pub grouped_cols: &'b HashSet<(usize, String)>,
    pub enforce_grouped_columns: bool,
    pub allow_aggregates: bool,
    pub inside_aggregate: bool,
    pub saw_aggregate: bool,
    pub explicit_param_types: HashMap<String, (String, usize)>,
    pub params: &'b mut BTreeMap<String, InferredLinqParam>,
    pub param_order: &'b mut Vec<String>,
    pub diagnostics: &'b mut Vec<ContentMapDiagnosticDto>,
}

impl<'a, 'b> SqlTranslateCtx<'a, 'b> {
    pub fn register_param(
        &mut self,
        name: &str,
        orig_start: usize,
        inferred_ts: Option<String>,
    ) -> usize {
        if !self.params.contains_key(name) {
            self.param_order.push(name.to_owned());
            let (ts_type, explicit, decl_start) =
                if let Some((ty, d_start)) = self.explicit_param_types.get(name) {
                    (ty.clone(), true, *d_start)
                } else {
                    (
                        inferred_ts
                            .clone()
                            .unwrap_or_else(|| "string | number | boolean | null".to_owned()),
                        false,
                        orig_start,
                    )
                };
            self.params.insert(
                name.to_owned(),
                InferredLinqParam {
                    name: name.to_owned(),
                    ts_type,
                    orig_byte_start: decl_start,
                    explicit_type: explicit,
                },
            );
        } else if let Some(inferred) = inferred_ts {
            if let Some(existing) = self.params.get_mut(name) {
                if !existing.explicit_type && existing.ts_type == "string | number | boolean | null"
                {
                    existing.ts_type = inferred;
                }
            }
        }
        self.param_order
            .iter()
            .position(|p| p == name)
            .map(|idx| idx + 1)
            .unwrap_or(1)
    }

    pub fn resolve_group_key_ref(
        &mut self,
        expr: &'a Expression<'a>,
    ) -> Option<(String, String, (usize, String))> {
        let g_ident = self.group_ident?;
        let e = unwrap_expr(expr);
        // Case 1: `g.key` on a single-column `.groupBy((o) => o.status)`
        if let Expression::StaticMemberExpression(mem) = e {
            if let Expression::Identifier(obj) = unwrap_expr(&mem.object) {
                if obj.name.as_str() == g_ident && mem.property.name.as_str() == "key" {
                    if self.group_keys.len() == 1 && self.group_keys[0].key_prop.is_none() {
                        let gk = &self.group_keys[0];
                        return Some((
                            gk.sql_expr.clone(),
                            gk.ts_type.clone(),
                            (gk.table_idx, gk.field.column.clone()),
                        ));
                    }
                    let sp = mem.span();
                    self.diagnostics.push(make_diag(
                        self.source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4107,
                        "Multi-column `.groupBy(...)` requires property access `g.key.<fieldName>`.",
                        self.encoding,
                    ));
                    return Some(("NULL".to_owned(), "unknown".to_owned(), (0, String::new())));
                }
            }
            // Case 2: `g.key.status` on `.groupBy((o) => ({ status: o.status }))`
            if let Expression::StaticMemberExpression(inner_mem) = unwrap_expr(&mem.object) {
                if let Expression::Identifier(obj) = unwrap_expr(&inner_mem.object) {
                    if obj.name.as_str() == g_ident && inner_mem.property.name.as_str() == "key" {
                        let prop = mem.property.name.as_str();
                        if let Some(gk) = self
                            .group_keys
                            .iter()
                            .find(|k| k.key_prop.as_deref() == Some(prop))
                        {
                            return Some((
                                gk.sql_expr.clone(),
                                gk.ts_type.clone(),
                                (gk.table_idx, gk.field.column.clone()),
                            ));
                        }
                        let sp = mem.property.span();
                        self.diagnostics.push(make_diag(
                            self.source,
                            sp.start as usize,
                            (sp.end - sp.start) as usize,
                            4107,
                            format!("Group key \"{prop}\" is not declared in `.groupBy(...)`."),
                            self.encoding,
                        ));
                        return Some(("NULL".to_owned(), "unknown".to_owned(), (0, String::new())));
                    }
                }
            }
        }
        None
    }

    pub fn resolve_table_field_with_idx(
        &mut self,
        expr: &'a Expression<'a>,
    ) -> Option<(usize, String, &'a CatalogFieldDto, bool)> {
        let Expression::StaticMemberExpression(mem) = unwrap_expr(expr) else {
            return None;
        };
        let Expression::Identifier(obj_id) = unwrap_expr(&mem.object) else {
            return None;
        };
        let &tbl_idx = self.table_params.get(obj_id.name.as_str())?;
        let bound = &self.bound_tables[tbl_idx];
        let prop_name = mem.property.name.as_str();
        let sp = mem.property.span();
        match resolve_model_field(bound.model, prop_name) {
            Some(field) => {
                if self.enforce_grouped_columns
                    && !self.inside_aggregate
                    && !self.grouped_cols.contains(&(tbl_idx, field.column.clone()))
                {
                    self.diagnostics.push(make_diag(
                        self.source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4107,
                        format!(
                            "Column \"{}.{}\" must appear in `.groupBy(...)` or be wrapped in an aggregate function (`count`, `countDistinct`, `sum`, `min`, `max`).",
                            bound.model.name, field.name
                        ),
                        self.encoding,
                    ));
                }
                let sql_col = format!(
                    "{}.{}",
                    quote_pg_ident(&bound.sql_alias),
                    quote_pg_ident(&field.column)
                );
                Some((tbl_idx, sql_col, field, bound.left_joined))
            }
            None => {
                self.diagnostics.push(make_diag(
                    self.source,
                    sp.start as usize,
                    (sp.end - sp.start) as usize,
                    4103,
                    format!(
                        "Property \"{prop_name}\" does not exist on model \"{}\" ({}.{}).",
                        bound.model.name, bound.model.schema, bound.model.table
                    ),
                    self.encoding,
                ));
                None
            }
        }
    }

    pub fn is_param_access(&self, expr: &'a Expression<'a>) -> Option<(&'a str, usize)> {
        let param_root = self.param_ident?;
        let Expression::StaticMemberExpression(mem) = unwrap_expr(expr) else {
            return None;
        };
        let Expression::Identifier(obj_id) = unwrap_expr(&mem.object) else {
            return None;
        };
        if obj_id.name.as_str() == param_root {
            Some((
                mem.property.name.as_str(),
                mem.property.span().start as usize,
            ))
        } else {
            None
        }
    }

    fn match_aggregate_call(&self, call: &'a oxc_ast::ast::CallExpression<'a>) -> Option<&'a str> {
        match unwrap_expr(&call.callee) {
            Expression::Identifier(id) => {
                let name = id.name.as_str();
                if matches!(name, "count" | "countDistinct" | "sum" | "min" | "max") {
                    return Some(name);
                }
                None
            }
            Expression::StaticMemberExpression(mem) => {
                let Expression::Identifier(obj) = unwrap_expr(&mem.object) else {
                    return None;
                };
                if Some(obj.name.as_str()) == self.group_ident {
                    let name = mem.property.name.as_str();
                    if matches!(name, "count" | "countDistinct" | "sum" | "min" | "max") {
                        return Some(name);
                    }
                }
                None
            }
            _ => None,
        }
    }

    pub fn translate_aggregate_call(
        &mut self,
        call: &'a oxc_ast::ast::CallExpression<'a>,
    ) -> Option<(String, String)> {
        let agg_name = self.match_aggregate_call(call)?;
        let sp = call.span();
        if !self.allow_aggregates {
            self.diagnostics.push(make_diag(
                self.source,
                sp.start as usize,
                (sp.end - sp.start) as usize,
                4107,
                format!(
                    "Aggregate `{agg_name}(...)` is not allowed in `.where(...)` or `JOIN ON`; use `.having(...)` or `.select(...)`."
                ),
                self.encoding,
            ));
            return Some(("0".to_owned(), "number".to_owned()));
        }
        if self.inside_aggregate {
            self.diagnostics.push(make_diag(
                self.source,
                sp.start as usize,
                (sp.end - sp.start) as usize,
                4107,
                "Nested aggregate function calls are invalid in SQL.",
                self.encoding,
            ));
            return Some(("NULL".to_owned(), "unknown".to_owned()));
        }

        self.saw_aggregate = true;
        let arg0 = call.arguments.first().and_then(Argument::as_expression);

        match agg_name {
            "count" => {
                if let Some(target) = arg0 {
                    let prev = self.inside_aggregate;
                    self.inside_aggregate = true;
                    let inner_sql = self.translate_expr(target, None);
                    self.inside_aggregate = prev;
                    Some((format!("COUNT({inner_sql})::int"), "number".to_owned()))
                } else {
                    Some(("COUNT(*)::int".to_owned(), "number".to_owned()))
                }
            }
            "countDistinct" => {
                let Some(target) = arg0 else {
                    self.diagnostics.push(make_diag(
                        self.source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4104,
                        "`countDistinct(expr)` requires a column argument.",
                        self.encoding,
                    ));
                    return Some(("0".to_owned(), "number".to_owned()));
                };
                let prev = self.inside_aggregate;
                self.inside_aggregate = true;
                let inner_sql = self.translate_expr(target, None);
                self.inside_aggregate = prev;
                Some((
                    format!("COUNT(DISTINCT {inner_sql})::int"),
                    "number".to_owned(),
                ))
            }
            "sum" => {
                let Some(target) = arg0 else {
                    self.diagnostics.push(make_diag(
                        self.source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4104,
                        "`sum(expr)` requires a numeric column argument.",
                        self.encoding,
                    ));
                    return Some(("NULL".to_owned(), "number | null".to_owned()));
                };
                let prev = self.inside_aggregate;
                self.inside_aggregate = true;
                let peek_field = self.resolve_table_field_peek(target);
                let inner_sql = self.translate_expr(target, None);
                self.inside_aggregate = prev;

                if let Some(field) = peek_field {
                    if field.array
                        || !matches!(
                            field.type_name.as_str(),
                            "Int" | "Float" | "BigInt" | "Decimal"
                        )
                    {
                        self.diagnostics.push(make_diag(
                            self.source,
                            sp.start as usize,
                            (sp.end - sp.start) as usize,
                            4106,
                            format!(
                                "Aggregate `sum(...)` requires a numeric field (`Int`, `Float`, `BigInt`, `Decimal`), got `{}`.",
                                field.type_name
                            ),
                            self.encoding,
                        ));
                    }
                    if matches!(field.type_name.as_str(), "BigInt" | "Decimal") {
                        return Some((
                            format!("SUM({inner_sql})::text"),
                            "string | null".to_owned(),
                        ));
                    }
                }
                Some((
                    format!("SUM({inner_sql})::double precision"),
                    "number | null".to_owned(),
                ))
            }
            "min" | "max" => {
                let sql_fn = if agg_name == "min" { "MIN" } else { "MAX" };
                let Some(target) = arg0 else {
                    self.diagnostics.push(make_diag(
                        self.source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4104,
                        format!("`{agg_name}(expr)` requires a column argument."),
                        self.encoding,
                    ));
                    return Some(("NULL".to_owned(), "unknown".to_owned()));
                };
                let prev = self.inside_aggregate;
                self.inside_aggregate = true;
                let peek_field = self.resolve_table_field_peek(target);
                let inner_sql = self.translate_expr(target, None);
                self.inside_aggregate = prev;
                let ts_ty = peek_field
                    .map(|f| catalog_field_to_ts(f, self.enums, true))
                    .unwrap_or_else(|| "unknown".to_owned());
                Some((format!("{sql_fn}({inner_sql})"), ts_ty))
            }
            _ => None,
        }
    }

    pub fn infer_expr_ts_type(&self, expr: &'a Expression<'a>) -> Option<String> {
        let e = unwrap_expr(expr);
        if let Expression::CallExpression(call) = e {
            if let Some(agg) = self.match_aggregate_call(call) {
                return match agg {
                    "count" | "countDistinct" => Some("number".to_owned()),
                    "sum" => {
                        let arg0 = call.arguments.first().and_then(Argument::as_expression);
                        let is_big = arg0
                            .and_then(|a| self.resolve_table_field_peek(a))
                            .is_some_and(|f| matches!(f.type_name.as_str(), "BigInt" | "Decimal"));
                        Some(if is_big {
                            "string".to_owned()
                        } else {
                            "number".to_owned()
                        })
                    }
                    "min" | "max" => call
                        .arguments
                        .first()
                        .and_then(Argument::as_expression)
                        .and_then(|a| self.resolve_table_field_peek(a))
                        .map(|f| catalog_field_to_ts(f, self.enums, false)),
                    _ => None,
                };
            }
        }
        self.resolve_table_field_peek(e)
            .map(|f| catalog_field_to_ts(f, self.enums, false))
    }

    pub fn translate_projection_value(
        &mut self,
        expr: &'a Expression<'a>,
    ) -> (String, String, Option<(usize, String)>) {
        let e = unwrap_expr(expr);
        if let Some((sql, ty, tc)) = self.resolve_group_key_ref(e) {
            return (sql, ty, if tc.1.is_empty() { None } else { Some(tc) });
        }
        if let Expression::CallExpression(call) = e {
            if let Some((agg_sql, agg_ty)) = self.translate_aggregate_call(call) {
                return (agg_sql, agg_ty, None);
            }
        }
        if let Some((ti, sql_col, field, left_joined)) = self.resolve_table_field_with_idx(e) {
            let ts_ty = catalog_field_to_ts(field, self.enums, left_joined);
            return (sql_col, ts_ty, Some((ti, field.column.clone())));
        }
        let expr_sql = self.translate_expr(e, None);
        (expr_sql, "unknown".to_owned(), None)
    }

    pub fn translate_expr(
        &mut self,
        expr: &'a Expression<'a>,
        expected_ts_hint: Option<String>,
    ) -> String {
        let e = unwrap_expr(expr);
        if let Some((param_name, start)) = self.is_param_access(e) {
            let slot = self.register_param(param_name, start, expected_ts_hint);
            return format!("${slot}");
        }
        if let Some((gk_sql, _, _)) = self.resolve_group_key_ref(e) {
            return gk_sql;
        }
        if let Expression::CallExpression(call) = e {
            if let Some((agg_sql, _)) = self.translate_aggregate_call(call) {
                return agg_sql;
            }
        }
        if let Some((_, sql_col, _, _)) = self.resolve_table_field_with_idx(e) {
            return sql_col;
        }
        match e {
            Expression::NullLiteral(_) => "NULL".to_owned(),
            Expression::BooleanLiteral(b) => {
                if b.value {
                    "TRUE".to_owned()
                } else {
                    "FALSE".to_owned()
                }
            }
            Expression::NumericLiteral(n) => {
                n.raw.as_ref().map(|r| r.as_str()).unwrap_or("0").to_owned()
            }
            Expression::StringLiteral(s) => escape_pg_literal(s.value.as_str().unwrap_or("")),
            Expression::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => {
                escape_pg_literal(t.quasis[0].value.raw.as_str())
            }
            Expression::UnaryExpression(u) => match u.operator {
                UnaryOperator::LogicalNot => {
                    let inner = self.translate_expr(&u.argument, Some("boolean".to_owned()));
                    format!("(NOT {inner})")
                }
                UnaryOperator::UnaryNegation => {
                    let inner = self.translate_expr(&u.argument, Some("number".to_owned()));
                    format!("(-{inner})")
                }
                _ => "NULL".to_owned(),
            },
            Expression::LogicalExpression(log) => {
                let op = match log.operator {
                    LogicalOperator::And => "AND",
                    LogicalOperator::Or => "OR",
                    LogicalOperator::Coalesce => "COALESCE",
                };
                let left = self.translate_expr(&log.left, None);
                let right = self.translate_expr(&log.right, None);
                if op == "COALESCE" {
                    format!("COALESCE({left}, {right})")
                } else {
                    format!("({left} {op} {right})")
                }
            }
            Expression::BinaryExpression(bin) => {
                let left_unwrapped = unwrap_expr(&bin.left);
                let right_unwrapped = unwrap_expr(&bin.right);
                let left_is_null = matches!(left_unwrapped, Expression::NullLiteral(_));
                let right_is_null = matches!(right_unwrapped, Expression::NullLiteral(_));

                if left_is_null || right_is_null {
                    let target = if left_is_null { &bin.right } else { &bin.left };
                    let target_sql = self.translate_expr(target, None);
                    match bin.operator {
                        BinaryOperator::StrictEquality | BinaryOperator::Equality => {
                            return format!("({target_sql} IS NULL)");
                        }
                        BinaryOperator::StrictInequality | BinaryOperator::Inequality => {
                            return format!("({target_sql} IS NOT NULL)");
                        }
                        _ => {}
                    }
                }

                let left_hint = self.infer_expr_ts_type(&bin.left);
                let right_hint = self.infer_expr_ts_type(&bin.right);

                let left_sql = self.translate_expr(&bin.left, right_hint);
                let right_sql = self.translate_expr(&bin.right, left_hint);

                let sql_op = match bin.operator {
                    BinaryOperator::StrictEquality | BinaryOperator::Equality => "=",
                    BinaryOperator::StrictInequality | BinaryOperator::Inequality => "<>",
                    BinaryOperator::LessThan => "<",
                    BinaryOperator::LessEqualThan => "<=",
                    BinaryOperator::GreaterThan => ">",
                    BinaryOperator::GreaterEqualThan => ">=",
                    BinaryOperator::Addition => "+",
                    BinaryOperator::Subtraction => "-",
                    BinaryOperator::Multiplication => "*",
                    BinaryOperator::Division => "/",
                    _ => {
                        let sp = bin.span();
                        self.diagnostics.push(make_diag(
                            self.source,
                            sp.start as usize,
                            (sp.end - sp.start) as usize,
                            4106,
                            "Unsupported binary operator in `.linq` predicate.",
                            self.encoding,
                        ));
                        "="
                    }
                };
                format!("({left_sql} {sql_op} {right_sql})")
            }
            Expression::CallExpression(call) => {
                if let Expression::StaticMemberExpression(mem) = unwrap_expr(&call.callee) {
                    let m_name = mem.property.name.as_str();
                    if matches!(m_name, "startsWith" | "endsWith" | "includes") {
                        if let Some((_, col_sql, field, _)) =
                            self.resolve_table_field_with_idx(&mem.object)
                        {
                            if let Some(arg_expr) =
                                call.arguments.first().and_then(Argument::as_expression)
                            {
                                let arg_sql =
                                    self.translate_expr(arg_expr, Some("string".to_owned()));
                                if field.array && m_name == "includes" {
                                    return format!("({arg_sql} = ANY({col_sql}))");
                                }
                                return match m_name {
                                    "startsWith" => format!("({col_sql} LIKE ({arg_sql} || '%'))"),
                                    "endsWith" => format!("({col_sql} LIKE ('%' || {arg_sql}))"),
                                    _ => format!("({col_sql} LIKE ('%' || {arg_sql} || '%'))"),
                                };
                            }
                        }
                        if m_name == "includes" {
                            if let Some(arg_expr) =
                                call.arguments.first().and_then(Argument::as_expression)
                            {
                                let item_hint = self.resolve_table_field_peek(arg_expr).map(|f| {
                                    format!(
                                        "readonly ({})[]",
                                        catalog_field_to_ts(f, self.enums, false)
                                    )
                                });
                                let target_sql = self.translate_expr(arg_expr, None);
                                if let Some((param_name, start)) = self.is_param_access(&mem.object)
                                {
                                    let slot = self.register_param(param_name, start, item_hint);
                                    return format!("({target_sql} = ANY(${slot}))");
                                }
                                if let Expression::ArrayExpression(arr) = unwrap_expr(&mem.object) {
                                    let items: Vec<String> = arr
                                        .elements
                                        .iter()
                                        .filter_map(|el| el.as_expression())
                                        .map(|ex| self.translate_expr(ex, None))
                                        .collect();
                                    if !items.is_empty() {
                                        return format!("({target_sql} IN ({}))", items.join(", "));
                                    }
                                }
                            }
                        }
                    }
                }
                let sp = call.span();
                self.diagnostics.push(make_diag(
                    self.source,
                    sp.start as usize,
                    (sp.end - sp.start) as usize,
                    4106,
                    "Unsupported function call inside `.linq` SQL expression; only `.startsWith`, `.endsWith`, `.includes`, and aggregates (`count`, `countDistinct`, `sum`, `min`, `max`) translate to SQL.",
                    self.encoding,
                ));
                "FALSE".to_owned()
            }
            other => {
                let sp = other.span();
                self.diagnostics.push(make_diag(
                    self.source,
                    sp.start as usize,
                    (sp.end - sp.start).max(1) as usize,
                    4106,
                    "Unsupported expression construct in `.linq` query.",
                    self.encoding,
                ));
                "NULL".to_owned()
            }
        }
    }

    pub fn resolve_table_field_peek(
        &self,
        expr: &'a Expression<'a>,
    ) -> Option<&'a CatalogFieldDto> {
        let Expression::StaticMemberExpression(mem) = unwrap_expr(expr) else {
            return None;
        };
        let Expression::Identifier(obj_id) = unwrap_expr(&mem.object) else {
            return None;
        };
        let &tbl_idx = self.table_params.get(obj_id.name.as_str())?;
        let bound = &self.bound_tables[tbl_idx];
        resolve_model_field(bound.model, mem.property.name.as_str())
    }
}

#[derive(Debug, Clone)]
pub(crate) struct TableAccessAcc {
    pub decl_line: u32,
    pub predicate_line: Option<u32>,
    pub group_line: Option<u32>,
    pub sort_line: Option<u32>,
    pub cursor_line: Option<u32>,
    pub join_line: Option<u32>,
    pub is_joined: bool,
    pub join_eq_columns: Vec<String>,
    pub where_eq_columns: Vec<String>,
    pub where_range_columns: Vec<String>,
    pub group_by_columns: Vec<String>,
    pub order_by_columns: Vec<LinqOrderByColumnDto>,
    pub keyset_cursor_columns: Vec<LinqOrderByColumnDto>,
}

impl TableAccessAcc {
    pub fn new(decl_line: u32, is_joined: bool) -> Self {
        Self {
            decl_line,
            predicate_line: None,
            group_line: None,
            sort_line: None,
            cursor_line: None,
            join_line: None,
            is_joined,
            join_eq_columns: Vec::new(),
            where_eq_columns: Vec::new(),
            where_range_columns: Vec::new(),
            group_by_columns: Vec::new(),
            order_by_columns: Vec::new(),
            keyset_cursor_columns: Vec::new(),
        }
    }

    pub fn push_join_eq(&mut self, col: &str, line: u32) {
        self.join_line.get_or_insert(line);
        if !self.join_eq_columns.iter().any(|c| c == col) {
            self.join_eq_columns.push(col.to_owned());
        }
    }

    pub fn push_where_eq(&mut self, col: &str, line: u32) {
        self.predicate_line.get_or_insert(line);
        if !self.where_eq_columns.iter().any(|c| c == col) {
            self.where_eq_columns.push(col.to_owned());
        }
    }

    pub fn push_where_range(&mut self, col: &str, line: u32) {
        self.predicate_line.get_or_insert(line);
        if !self.where_range_columns.iter().any(|c| c == col) {
            self.where_range_columns.push(col.to_owned());
        }
    }

    pub fn push_group_by(&mut self, col: &str, line: u32) {
        self.group_line.get_or_insert(line);
        if !self.group_by_columns.iter().any(|c| c == col) {
            self.group_by_columns.push(col.to_owned());
        }
    }

    pub fn push_order_by(&mut self, col: &str, direction: &str, line: u32) {
        self.sort_line.get_or_insert(line);
        if !self.order_by_columns.iter().any(|o| o.column == col) {
            self.order_by_columns.push(LinqOrderByColumnDto {
                column: col.to_owned(),
                direction: direction.to_owned(),
                line,
            });
        }
    }

    pub fn push_keyset_cursor(&mut self, col: &str, direction: &str, line: u32) {
        self.cursor_line.get_or_insert(line);
        if !self.keyset_cursor_columns.iter().any(|o| o.column == col) {
            self.keyset_cursor_columns.push(LinqOrderByColumnDto {
                column: col.to_owned(),
                direction: direction.to_owned(),
                line,
            });
        }
    }
}

pub(crate) fn resolve_table_col_for_access<'a>(
    expr: &'a Expression<'a>,
    tbl_map: &HashMap<&'a str, usize>,
    bound_tables: &[BoundLinqTable<'a>],
    line_index: &LineIndex<'_>,
) -> Option<(usize, &'a CatalogFieldDto, u32)> {
    let Expression::StaticMemberExpression(mem) = unwrap_expr(expr) else {
        return None;
    };
    let Expression::Identifier(obj_id) = unwrap_expr(&mem.object) else {
        return None;
    };
    let &tbl_idx = tbl_map.get(obj_id.name.as_str())?;
    let bound = bound_tables.get(tbl_idx)?;
    let field = resolve_model_field(bound.model, mem.property.name.as_str())?;
    let line = line_index.line_at(mem.span().start);
    Some((tbl_idx, field, line))
}

fn is_scalar_value_operand(expr: &Expression<'_>, param_ident: Option<&str>) -> bool {
    let e = unwrap_expr(expr);
    if let Some(p_root) = param_ident {
        if let Expression::StaticMemberExpression(mem) = e {
            if let Expression::Identifier(obj_id) = unwrap_expr(&mem.object) {
                if obj_id.name.as_str() == p_root {
                    return true;
                }
            }
        }
    }
    match e {
        Expression::StringLiteral(_)
        | Expression::NumericLiteral(_)
        | Expression::BooleanLiteral(_) => true,
        Expression::TemplateLiteral(t) => t.expressions.is_empty() && t.quasis.len() == 1,
        Expression::UnaryExpression(u) => {
            u.operator == UnaryOperator::UnaryNegation
                && matches!(unwrap_expr(&u.argument), Expression::NumericLiteral(_))
        }
        _ => false,
    }
}

pub(crate) fn collect_predicate_access_columns<'a>(
    expr: &'a Expression<'a>,
    tbl_map: &HashMap<&'a str, usize>,
    bound_tables: &[BoundLinqTable<'a>],
    param_ident: Option<&'a str>,
    line_index: &LineIndex<'_>,
    join_target_idx: Option<usize>,
    acc: &mut [TableAccessAcc],
) {
    let e = unwrap_expr(expr);
    match e {
        Expression::LogicalExpression(log) if log.operator == LogicalOperator::And => {
            collect_predicate_access_columns(
                &log.left,
                tbl_map,
                bound_tables,
                param_ident,
                line_index,
                join_target_idx,
                acc,
            );
            collect_predicate_access_columns(
                &log.right,
                tbl_map,
                bound_tables,
                param_ident,
                line_index,
                join_target_idx,
                acc,
            );
        }
        Expression::BinaryExpression(bin) => {
            if matches!(unwrap_expr(&bin.left), Expression::NullLiteral(_))
                || matches!(unwrap_expr(&bin.right), Expression::NullLiteral(_))
            {
                return;
            }
            let left_col =
                resolve_table_col_for_access(&bin.left, tbl_map, bound_tables, line_index);
            let right_col =
                resolve_table_col_for_access(&bin.right, tbl_map, bound_tables, line_index);

            match bin.operator {
                BinaryOperator::StrictEquality | BinaryOperator::Equality => {
                    if let Some(j_idx) = join_target_idx {
                        if let Some((li, lf, lln)) = left_col {
                            if li == j_idx
                                && !lf.array
                                && right_col.map(|(ri, _, _)| ri) != Some(j_idx)
                            {
                                acc[j_idx].push_join_eq(&lf.column, lln);
                                return;
                            }
                        }
                        if let Some((ri, rf, rln)) = right_col {
                            if ri == j_idx
                                && !rf.array
                                && left_col.map(|(li, _, _)| li) != Some(j_idx)
                            {
                                acc[j_idx].push_join_eq(&rf.column, rln);
                            }
                        }
                    } else if left_col.is_some_and(|(_, lf, _)| {
                        !lf.array && is_scalar_value_operand(&bin.right, param_ident)
                    }) {
                        if let Some((li, lf, lln)) = left_col {
                            acc[li].push_where_eq(&lf.column, lln);
                        }
                    } else if right_col.is_some_and(|(_, rf, _)| {
                        !rf.array && is_scalar_value_operand(&bin.left, param_ident)
                    }) {
                        if let Some((ri, rf, rln)) = right_col {
                            acc[ri].push_where_eq(&rf.column, rln);
                        }
                    } else if let (Some((li, lf, lln)), Some((ri, rf, rln))) = (left_col, right_col)
                    {
                        if li != ri {
                            if ri > li && !rf.array {
                                acc[ri].push_join_eq(&rf.column, rln);
                            } else if li > ri && !lf.array {
                                acc[li].push_join_eq(&lf.column, lln);
                            }
                        }
                    }
                }
                BinaryOperator::LessThan
                | BinaryOperator::LessEqualThan
                | BinaryOperator::GreaterThan
                | BinaryOperator::GreaterEqualThan
                    if join_target_idx.is_none() =>
                {
                    if left_col.is_some_and(|(_, lf, _)| {
                        !lf.array && is_scalar_value_operand(&bin.right, param_ident)
                    }) {
                        if let Some((li, lf, lln)) = left_col {
                            acc[li].push_where_range(&lf.column, lln);
                        }
                    } else if right_col.is_some_and(|(_, rf, _)| {
                        !rf.array && is_scalar_value_operand(&bin.left, param_ident)
                    }) {
                        if let Some((ri, rf, rln)) = right_col {
                            acc[ri].push_where_range(&rf.column, rln);
                        }
                    }
                }
                _ => {}
            }
        }
        Expression::CallExpression(call) if join_target_idx.is_none() => {
            let Expression::StaticMemberExpression(mem) = unwrap_expr(&call.callee) else {
                return;
            };
            match mem.property.name.as_str() {
                "startsWith" => {
                    if let Some((ti, tf, tln)) =
                        resolve_table_col_for_access(&mem.object, tbl_map, bound_tables, line_index)
                    {
                        if !tf.array {
                            acc[ti].push_where_range(&tf.column, tln);
                        }
                    }
                }
                "includes" => {
                    if let Some(arg_expr) = call.arguments.first().and_then(Argument::as_expression)
                    {
                        if let Some((ti, tf, tln)) = resolve_table_col_for_access(
                            arg_expr,
                            tbl_map,
                            bound_tables,
                            line_index,
                        ) {
                            if !tf.array {
                                let obj_e = unwrap_expr(&mem.object);
                                let is_param_arr = param_ident.is_some_and(|p_root| {
                                    matches!(
                                        obj_e,
                                        Expression::StaticMemberExpression(pm)
                                            if matches!(
                                                unwrap_expr(&pm.object),
                                                Expression::Identifier(pid) if pid.name.as_str() == p_root
                                            )
                                    )
                                });
                                let is_lit_arr = matches!(obj_e, Expression::ArrayExpression(_));
                                if is_param_arr || is_lit_arr {
                                    acc[ti].push_where_eq(&tf.column, tln);
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        _ => {}
    }
}

fn pascal_case_ident(raw: &str) -> String {
    let mut chars = raw.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

/// Synthesizes a PostgreSQL keyset cursor predicate from active `ORDER BY` sort keys:
/// - Uniform sort directions (`all ASC` or `all DESC`): native row-value tuple comparison
///   `(("t0"."total_cents", "t0"."id") < ($2, $3))`
/// - Mixed sort directions (`created_at DESC, id ASC`): exact lexicographic disjunction
///   `(("t0"."created_at" < $2) OR (("t0"."created_at" = $2) AND ("t0"."id" > $3)))`
#[allow(clippy::too_many_arguments)]
pub(crate) fn synthesize_keyset_cursor_predicate<'a>(
    source: &str,
    encoding: &str,
    enums: &'a [CatalogEnumDto],
    is_before: bool,
    method_span: (usize, usize),
    stage_args: &'a [Argument<'a>],
    order_keys: &[OrderKeyMeta<'a>],
    cursor_line: u32,
    access_accs: &mut [TableAccessAcc],
    params: &mut BTreeMap<String, InferredLinqParam>,
    param_order: &mut Vec<String>,
    diagnostics: &mut Vec<ContentMapDiagnosticDto>,
) -> Option<String> {
    if order_keys.is_empty() {
        diagnostics.push(make_diag(
            source,
            method_span.0,
            method_span.1,
            4108,
            format!(
                "Keyset cursor `.{}()` requires at least one preceding `.orderBy(...)` / `.thenBy(...)` sort key.",
                if is_before { "beforeCursor" } else { "afterCursor" }
            ),
            encoding,
        ));
        return None;
    }

    let mut concrete_keys = Vec::with_capacity(order_keys.len());
    for ok in order_keys {
        let (Some(ti), Some(field)) = (ok.table_idx, ok.field) else {
            diagnostics.push(make_diag(
                source,
                method_span.0,
                method_span.1,
                4108,
                "Keyset cursor pagination requires concrete model column sort keys in `.orderBy(...)` / `.thenBy(...)`.",
                encoding,
            ));
            return None;
        };
        concrete_keys.push((ti, field, ok.sql_expr.as_str(), ok.is_desc));
    }

    for &(ti, field, _, is_desc) in &concrete_keys {
        access_accs[ti].push_keyset_cursor(
            &field.column,
            if is_desc { "DESC" } else { "ASC" },
            cursor_line,
        );
    }

    let mut slot_exprs: Vec<String> = Vec::with_capacity(concrete_keys.len());
    let empty_group_keys: [GroupKeyBinding<'a>; 0] = [];
    let empty_grouped_set: HashSet<(usize, String)> = HashSet::new();
    let empty_bound: [BoundLinqTable<'a>; 0] = [];

    if let Some(arg0) = stage_args.first().and_then(Argument::as_expression) {
        let Expression::ArrowFunctionExpression(arrow) = unwrap_expr(arg0) else {
            let sp = arg0.span();
            diagnostics.push(make_diag(
                source,
                sp.start as usize,
                (sp.end - sp.start) as usize,
                4108,
                "Cursor argument must be a parameter selector arrow function, e.g. `(p) => ({ id: p.afterId })`.",
                encoding,
            ));
            return None;
        };
        let (p_names, explicit_types) = extract_arrow_params_and_types(arrow, source);
        let param_ident = p_names.first().copied();
        let Some(body) = arrow_return_expr(arrow) else {
            let sp = arrow.span();
            diagnostics.push(make_diag(
                source,
                sp.start as usize,
                (sp.end - sp.start) as usize,
                4108,
                "Cursor selector must return an object, tuple, or parameter expression.",
                encoding,
            ));
            return None;
        };
        let mut ctx = SqlTranslateCtx {
            source,
            encoding,
            enums,
            table_params: HashMap::new(),
            bound_tables: &empty_bound,
            param_ident,
            group_ident: None,
            group_keys: &empty_group_keys,
            grouped_cols: &empty_grouped_set,
            enforce_grouped_columns: false,
            allow_aggregates: false,
            inside_aggregate: false,
            saw_aggregate: false,
            explicit_param_types: explicit_types,
            params,
            param_order,
            diagnostics,
        };

        match unwrap_expr(body) {
            Expression::ObjectExpression(obj) => {
                let mut by_key: HashMap<&str, &'a Expression<'a>> = HashMap::new();
                for pk in &obj.properties {
                    if let ObjectPropertyKind::ObjectProperty(prop) = pk {
                        if let PropertyKey::StaticIdentifier(id) = &prop.key {
                            by_key.insert(id.name.as_str(), &prop.value);
                        }
                    }
                }
                for &(_, field, _, _) in &concrete_keys {
                    let val_expr = by_key
                        .get(field.name.as_str())
                        .or_else(|| by_key.get(field.column.as_str()))
                        .copied();
                    let Some(val_e) = val_expr else {
                        let sp = obj.span();
                        ctx.diagnostics.push(make_diag(
                            source,
                            sp.start as usize,
                            (sp.end - sp.start) as usize,
                            4108,
                            format!(
                                "Keyset cursor object is missing sort key \"{}\" required by `.orderBy` / `.thenBy`.",
                                field.name
                            ),
                            encoding,
                        ));
                        return None;
                    };
                    let hint = catalog_field_to_ts(field, enums, false);
                    slot_exprs.push(ctx.translate_expr(val_e, Some(hint)));
                }
            }
            Expression::ArrayExpression(arr) => {
                let elems: Vec<&'a Expression<'a>> = arr
                    .elements
                    .iter()
                    .filter_map(|el| el.as_expression())
                    .collect();
                if elems.len() != concrete_keys.len() {
                    let sp = arr.span();
                    ctx.diagnostics.push(make_diag(
                        source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4108,
                        format!(
                            "Keyset cursor tuple has {} element(s), expected {} matching `.orderBy` / `.thenBy` keys.",
                            elems.len(),
                            concrete_keys.len()
                        ),
                        encoding,
                    ));
                    return None;
                }
                for (el, &(_, field, _, _)) in elems.into_iter().zip(&concrete_keys) {
                    let hint = catalog_field_to_ts(field, enums, false);
                    slot_exprs.push(ctx.translate_expr(el, Some(hint)));
                }
            }
            scalar_expr => {
                if concrete_keys.len() != 1 {
                    let sp = scalar_expr.span();
                    ctx.diagnostics.push(make_diag(
                        source,
                        sp.start as usize,
                        (sp.end - sp.start) as usize,
                        4108,
                        format!(
                            "Multi-column `.orderBy` ({} keys) requires an object `(p) => ({{ ... }})` or tuple `(p) => [...]` cursor selector.",
                            concrete_keys.len()
                        ),
                        encoding,
                    ));
                    return None;
                }
                let hint = catalog_field_to_ts(concrete_keys[0].1, enums, false);
                slot_exprs.push(ctx.translate_expr(scalar_expr, Some(hint)));
            }
        }
    } else {
        // Zero-arg shorthand `.afterCursor()` / `.beforeCursor()`
        let prefix = if is_before { "before" } else { "after" };
        let mut ctx = SqlTranslateCtx {
            source,
            encoding,
            enums,
            table_params: HashMap::new(),
            bound_tables: &empty_bound,
            param_ident: None,
            group_ident: None,
            group_keys: &empty_group_keys,
            grouped_cols: &empty_grouped_set,
            enforce_grouped_columns: false,
            allow_aggregates: false,
            inside_aggregate: false,
            saw_aggregate: false,
            explicit_param_types: HashMap::new(),
            params,
            param_order,
            diagnostics,
        };
        for &(_, field, _, _) in &concrete_keys {
            let p_name = format!("{prefix}{}", pascal_case_ident(&field.name));
            let hint = catalog_field_to_ts(field, enums, false);
            let slot = ctx.register_param(&p_name, method_span.0, Some(hint));
            slot_exprs.push(format!("${slot}"));
        }
    }

    let ops: Vec<&str> = concrete_keys
        .iter()
        .map(|&(_, _, _, is_desc)| match (is_desc, is_before) {
            (false, false) | (true, true) => ">",
            (true, false) | (false, true) => "<",
        })
        .collect();

    if concrete_keys.len() == 1 {
        return Some(format!(
            "({} {} {})",
            concrete_keys[0].2, ops[0], slot_exprs[0]
        ));
    }

    let first_op = ops[0];
    if ops.iter().all(|&op| op == first_op) {
        let lhs = concrete_keys
            .iter()
            .map(|k| k.2)
            .collect::<Vec<_>>()
            .join(", ");
        let rhs = slot_exprs.join(", ");
        return Some(format!("(({lhs}) {first_op} ({rhs}))"));
    }

    // Mixed sort directions: lexicographic disjunction
    let mut disjuncts = Vec::with_capacity(concrete_keys.len());
    for i in 0..concrete_keys.len() {
        let mut conjuncts = Vec::with_capacity(i + 1);
        for j in 0..i {
            conjuncts.push(format!("({} = {})", concrete_keys[j].2, slot_exprs[j]));
        }
        conjuncts.push(format!(
            "({} {} {})",
            concrete_keys[i].2, ops[i], slot_exprs[i]
        ));
        if conjuncts.len() == 1 {
            disjuncts.push(conjuncts.remove(0));
        } else {
            disjuncts.push(format!("({})", conjuncts.join(" AND ")));
        }
    }
    Some(format!("({})", disjuncts.join(" OR ")))
}
