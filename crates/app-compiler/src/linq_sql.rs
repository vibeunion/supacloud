//! EF Core LINQ-inspired compile-time query lowering (`.linq`) onto PostgreSQL Prepared Statements
//! with offline `DataCatalog` ZModel `@map` resolution, `LEFT JOIN` nullability propagation,
//! and TypeScript 7.1 `contentMapper` (`contentmapper.schema.json`) UTF-8 / UTF-16 `SpanMapSegment` output.
//!
//! Honors SupaCloud's 5 frozen architectural ceilings (`docs/architecture/metalama-alignment.zh-CN.md`):
//! zero silent mutation of user `.ts` business method bodies, zero runtime `eval`, and zero
//! compile-time vs. runtime module drift.

use crate::span_utils::{sha256_hex, static_string_value, unwrap_expr, LineIndex};
use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, ArrowFunctionBody, ArrowFunctionExpression, BinaryOperator, BindingPattern,
    CallExpression, Expression, LogicalOperator, ObjectPropertyKind, PropertyKey, Statement,
    TSType, UnaryOperator,
};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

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
    pub order_by_columns: Vec<LinqOrderByColumnDto>,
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

#[derive(Debug, Clone)]
struct BoundLinqTable<'a> {
    model: &'a CatalogModelDto,
    sql_alias: String,
    left_joined: bool,
}

#[derive(Debug, Clone)]
struct InferredLinqParam {
    name: String,
    ts_type: String,
    orig_byte_start: usize,
    explicit_type: bool,
}

#[derive(Debug, Clone)]
struct ProjectedLinqColumn {
    alias: String,
    sql_expr: String,
    ts_type: String,
    orig_byte_start: Option<usize>,
}

fn byte_offset_to_encoded(text: &str, byte_offset: usize, encoding: &str) -> usize {
    let clamped = clamp_char_boundary(text, byte_offset);
    if encoding == "utf-8" {
        clamped
    } else {
        text[..clamped].chars().map(char::len_utf16).sum()
    }
}

fn clamp_char_boundary(text: &str, mut idx: usize) -> usize {
    idx = idx.min(text.len());
    while idx > 0 && !text.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn make_diag(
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
            out.push([v_start, v_len, o_start, o_len, SPAN_MAP_KIND_VERBATIM as usize]);
        }
    }
    out
}

pub fn normalize_sql_for_prepare_hash(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn zmodel_scalar_to_ts(type_name: &str) -> &'static str {
    match type_name {
        "String" | "Decimal" | "DateTime" => "string",
        "Int" | "Float" => "number",
        "BigInt" => "bigint",
        "Boolean" => "boolean",
        "Bytes" => "Uint8Array",
        _ => "unknown",
    }
}

fn catalog_field_to_ts(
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

fn quote_pg_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

fn escape_pg_literal(val: &str) -> String {
    format!("'{}'", val.replace('\'', "''"))
}

fn resolve_catalog_model<'a>(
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

fn resolve_model_field<'a>(model: &'a CatalogModelDto, prop: &str) -> Option<&'a CatalogFieldDto> {
    model
        .fields
        .iter()
        .find(|f| !f.ignored && f.kind != "relation" && (f.name == prop || f.column == prop))
}

#[derive(Debug, Clone)]
struct ChainedCall<'a> {
    method: &'a str,
    method_span: (usize, usize),
    args: &'a [Argument<'a>],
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
    candidate.ok_or((0, 1, "Empty `.linq` query module; expected `from(\"Model\")...`."))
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

fn extract_arrow_params_and_types<'a>(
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
                                    .map(|ta| ts_type_annotation_to_str(&ta.type_annotation, source))
                                    .unwrap_or_else(|| "unknown".to_owned());
                                let full_ty = if prop.optional && !base_ty.contains("null") {
                                    format!("{base_ty} | null")
                                } else {
                                    base_ty
                                };
                                explicit_param_fields
                                    .insert(pk.name.as_str().to_owned(), (full_ty, pk.span().start as usize));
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

fn arrow_return_expr<'a>(arrow: &'a ArrowFunctionExpression<'a>) -> Option<&'a Expression<'a>> {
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

struct SqlTranslateCtx<'a, 'b> {
    source: &'b str,
    encoding: &'b str,
    enums: &'a [CatalogEnumDto],
    table_params: HashMap<&'a str, usize>,
    bound_tables: &'b [BoundLinqTable<'a>],
    param_ident: Option<&'a str>,
    explicit_param_types: HashMap<String, (String, usize)>,
    params: &'b mut BTreeMap<String, InferredLinqParam>,
    param_order: &'b mut Vec<String>,
    diagnostics: &'b mut Vec<ContentMapDiagnosticDto>,
}

impl<'a, 'b> SqlTranslateCtx<'a, 'b> {
    fn register_param(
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
                        inferred_ts.clone().unwrap_or_else(|| {
                            "string | number | boolean | null".to_owned()
                        }),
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
                if !existing.explicit_type
                    && existing.ts_type == "string | number | boolean | null"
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

    fn resolve_table_field(
        &mut self,
        expr: &'a Expression<'a>,
    ) -> Option<(String, &'a CatalogFieldDto, bool)> {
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
                let sql_col = format!(
                    "{}.{}",
                    quote_pg_ident(&bound.sql_alias),
                    quote_pg_ident(&field.column)
                );
                Some((sql_col, field, bound.left_joined))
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

    fn is_param_access(&self, expr: &'a Expression<'a>) -> Option<(&'a str, usize)> {
        let param_root = self.param_ident?;
        let Expression::StaticMemberExpression(mem) = unwrap_expr(expr) else {
            return None;
        };
        let Expression::Identifier(obj_id) = unwrap_expr(&mem.object) else {
            return None;
        };
        if obj_id.name.as_str() == param_root {
            Some((mem.property.name.as_str(), mem.property.span().start as usize))
        } else {
            None
        }
    }

    fn translate_expr(
        &mut self,
        expr: &'a Expression<'a>,
        expected_ts_hint: Option<String>,
    ) -> String {
        let e = unwrap_expr(expr);
        if let Some((param_name, start)) = self.is_param_access(e) {
            let slot = self.register_param(param_name, start, expected_ts_hint);
            return format!("${slot}");
        }
        if let Some((sql_col, _, _)) = self.resolve_table_field(e) {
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
            Expression::NumericLiteral(n) => n.raw.as_ref().map(|r| r.as_str()).unwrap_or("0").to_owned(),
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
                    let target = if left_is_null {
                        &bin.right
                    } else {
                        &bin.left
                    };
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

                // Infer parameter TypeScript type from compared model column!
                let left_hint = self
                    .resolve_table_field_peek(&bin.left)
                    .map(|f| catalog_field_to_ts(f, self.enums, false));
                let right_hint = self
                    .resolve_table_field_peek(&bin.right)
                    .map(|f| catalog_field_to_ts(f, self.enums, false));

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
                        // Case A: `o.title.startsWith(p.prefix)` -> LIKE
                        if let Some((col_sql, field, _)) = self.resolve_table_field(&mem.object) {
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
                        // Case B: `p.allowedIds.includes(o.id)` or `["paid", "draft"].includes(o.status)`
                        if m_name == "includes" {
                            if let Some(arg_expr) =
                                call.arguments.first().and_then(Argument::as_expression)
                            {
                                let item_hint = self
                                    .resolve_table_field_peek(arg_expr)
                                    .map(|f| format!("readonly ({})[]", catalog_field_to_ts(f, self.enums, false)));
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
                    "Unsupported function call inside `.linq` SQL expression; only `.startsWith`, `.endsWith`, and `.includes` translate to SQL.",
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

    fn resolve_table_field_peek(&self, expr: &'a Expression<'a>) -> Option<&'a CatalogFieldDto> {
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
struct TableAccessAcc {
    decl_line: u32,
    predicate_line: Option<u32>,
    sort_line: Option<u32>,
    join_line: Option<u32>,
    is_joined: bool,
    join_eq_columns: Vec<String>,
    where_eq_columns: Vec<String>,
    where_range_columns: Vec<String>,
    order_by_columns: Vec<LinqOrderByColumnDto>,
}

impl TableAccessAcc {
    fn new(decl_line: u32, is_joined: bool) -> Self {
        Self {
            decl_line,
            predicate_line: None,
            sort_line: None,
            join_line: None,
            is_joined,
            join_eq_columns: Vec::new(),
            where_eq_columns: Vec::new(),
            where_range_columns: Vec::new(),
            order_by_columns: Vec::new(),
        }
    }

    fn push_join_eq(&mut self, col: &str, line: u32) {
        self.join_line.get_or_insert(line);
        if !self.join_eq_columns.iter().any(|c| c == col) {
            self.join_eq_columns.push(col.to_owned());
        }
    }

    fn push_where_eq(&mut self, col: &str, line: u32) {
        self.predicate_line.get_or_insert(line);
        if !self.where_eq_columns.iter().any(|c| c == col) {
            self.where_eq_columns.push(col.to_owned());
        }
    }

    fn push_where_range(&mut self, col: &str, line: u32) {
        self.predicate_line.get_or_insert(line);
        if !self.where_range_columns.iter().any(|c| c == col) {
            self.where_range_columns.push(col.to_owned());
        }
    }

    fn push_order_by(&mut self, col: &str, direction: &str, line: u32) {
        self.sort_line.get_or_insert(line);
        if !self.order_by_columns.iter().any(|o| o.column == col) {
            self.order_by_columns.push(LinqOrderByColumnDto {
                column: col.to_owned(),
                direction: direction.to_owned(),
                line,
            });
        }
    }
}

fn resolve_table_col_for_access<'a>(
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

fn collect_predicate_access_columns<'a>(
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
                    } else if left_col
                        .is_some_and(|(_, lf, _)| !lf.array && is_scalar_value_operand(&bin.right, param_ident))
                    {
                        if let Some((li, lf, lln)) = left_col {
                            acc[li].push_where_eq(&lf.column, lln);
                        }
                    } else if right_col
                        .is_some_and(|(_, rf, _)| !rf.array && is_scalar_value_operand(&bin.left, param_ident))
                    {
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
                    if left_col
                        .is_some_and(|(_, lf, _)| !lf.array && is_scalar_value_operand(&bin.right, param_ident))
                    {
                        if let Some((li, lf, lln)) = left_col {
                            acc[li].push_where_range(&lf.column, lln);
                        }
                    } else if right_col
                        .is_some_and(|(_, rf, _)| !rf.array && is_scalar_value_operand(&bin.left, param_ident))
                    {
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
                        if let Some((ti, tf, tln)) =
                            resolve_table_col_for_access(arg_expr, tbl_map, bound_tables, line_index)
                        {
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

    let Some(from_arg0) = from_call.arguments.first().and_then(Argument::as_expression) else {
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
    let mut order_clauses: Vec<String> = Vec::new();
    let mut limit_sql: Option<String> = None;
    let mut offset_sql: Option<String> = None;
    let mut distinct = false;
    let mut projected_cols: Vec<ProjectedLinqColumn> = Vec::new();
    let mut has_explicit_select = false;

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
                        format!("`.{}()` requires a target model name and join predicate lambda.", stage.method),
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
                // If user writes `(o, p)` on a 1-table query, `o` is table 0 and `p` is params.
                // If user writes `(o, c, p)` on a 2-table query, `o` is table 0, `c` is table 1, `p` is params.
                // If user writes `(o, p: { ... })` even on a 2-table query where 2nd param has explicit object literal type, treat last as params!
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
                        explicit_param_types: explicit_types,
                        params: &mut params,
                        param_order: &mut param_order,
                        diagnostics: &mut diagnostics,
                    };
                    let pred_sql = ctx.translate_expr(body_expr, None);
                    where_clauses.push(pred_sql);
                }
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
                if let Some(sel_arg) = stage.args.first().and_then(Argument::as_expression) {
                    if let Expression::ArrowFunctionExpression(arrow) = unwrap_expr(sel_arg) {
                        let (p_names, explicit_types) = extract_arrow_params_and_types(arrow, source);
                        let mut tbl_map = HashMap::new();
                        for (idx, name) in p_names.iter().take(bound_tables.len()).enumerate() {
                            if !name.is_empty() {
                                tbl_map.insert(*name, idx);
                            }
                        }
                        if let Some(body_expr) = arrow_return_expr(arrow) {
                            let dir = if is_desc { "DESC" } else { "ASC" };
                            if let Some((ti, tf, _)) = resolve_table_col_for_access(
                                body_expr,
                                &tbl_map,
                                &bound_tables,
                                &line_index,
                            ) {
                                if !tf.array {
                                    access_accs[ti].push_order_by(
                                        &tf.column,
                                        dir,
                                        line_index.line_at(stage.method_span.0 as u32),
                                    );
                                }
                            }
                            let mut ctx = SqlTranslateCtx {
                                source,
                                encoding,
                                enums: &req.enums,
                                table_params: tbl_map,
                                bound_tables: &bound_tables,
                                param_ident: None,
                                explicit_param_types: explicit_types,
                                params: &mut params,
                                param_order: &mut param_order,
                                diagnostics: &mut diagnostics,
                            };
                            let col_sql = ctx.translate_expr(body_expr, None);
                            order_clauses.push(format!("{col_sql} {dir}"));
                        }
                    }
                }
            }
            "limit" | "take" | "offset" | "skip" => {
                let is_limit = matches!(stage.method, "limit" | "take");
                if let Some(arg) = stage.args.first().and_then(Argument::as_expression) {
                    match unwrap_expr(arg) {
                        Expression::NumericLiteral(n) if n.value >= 0.0 && n.value.fract() == 0.0 => {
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
                for (idx, name) in p_names.iter().take(bound_tables.len()).enumerate() {
                    if !name.is_empty() {
                        tbl_map.insert(*name, idx);
                    }
                }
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

                let mut ctx = SqlTranslateCtx {
                    source,
                    encoding,
                    enums: &req.enums,
                    table_params: tbl_map,
                    bound_tables: &bound_tables,
                    param_ident: None,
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

                    if let Some((sql_col, field, left_joined)) = ctx.resolve_table_field(&prop.value)
                    {
                        let ts_ty = catalog_field_to_ts(field, &req.enums, left_joined);
                        projected_cols.push(ProjectedLinqColumn {
                            sql_expr: format!("{sql_col} AS {}", quote_pg_ident(&out_alias)),
                            alias: out_alias,
                            ts_type: ts_ty,
                            orig_byte_start: Some(orig_key_start),
                        });
                    } else {
                        let expr_sql = ctx.translate_expr(&prop.value, None);
                        projected_cols.push(ProjectedLinqColumn {
                            sql_expr: format!("{expr_sql} AS {}", quote_pg_ident(&out_alias)),
                            alias: out_alias,
                            ts_type: "unknown".to_owned(),
                            orig_byte_start: Some(orig_key_start),
                        });
                    }
                }
            }
            other => {
                diagnostics.push(make_diag(
                    source,
                    stage.method_span.0,
                    stage.method_span.1,
                    4104,
                    format!("Unknown `.linq` query operator `.{other}()`; supported operators: join, leftJoin, where, select, orderBy, orderByDesc, distinct, limit/take, offset/skip."),
                    encoding,
                ));
            }
        }
    }

    if !has_explicit_select {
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
            });
        }
    }

    let select_kw = if distinct { "SELECT DISTINCT" } else { "SELECT" };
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
        "// GENERATED IN-MEMORY BY supacloud-app-compiler (Rust Oxc .linq -> PostgreSQL)".to_owned(),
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
            order_by_columns: acc.order_by_columns,
            has_limit,
            line: acc
                .predicate_line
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
