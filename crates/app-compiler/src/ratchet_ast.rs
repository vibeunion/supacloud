//! Oxc AST extractors for `governance-ratchet.ts`:
//! 1. `parse_supacloud_config_tree` — parses `supacloud.config.ts` (`defineSupacloudConfig`,
//!    `export default`, top-level `const` indirection) into an ordered `ConfigAstValue` tree (`SC4230`).
//! 2. `count_test_assertions_and_skips` — counts runtime `expect` / `expectTypeOf` / `assert`
//!    and `test`/`it`/`describe` `.skip`/`.todo`/`.only` calls (`SC4236`), ignoring TS type nodes.

use crate::span_utils::{
    source_type_for_file, static_property_key_name, static_string_value, unwrap_expr, LineIndex,
};
use oxc_allocator::Allocator;
use oxc_ast::ast::{
    ArrayExpressionElement, BindingPattern, CallExpression, ChainElement, Declaration, Expression,
    ObjectPropertyKind, Program, PropertyKind, Statement, TSType, TSTypeAnnotation, UnaryOperator,
};
use oxc_ast_visit::{walk, Visit};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ConfigAstValue {
    Object {
        props: Vec<(String, ConfigAstValue)>,
    },
    Array {
        items: Vec<ConfigAstValue>,
    },
    String {
        value: String,
    },
    Boolean {
        value: bool,
    },
    Number {
        value: f64,
    },
    Other {
        raw: String,
    },
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestAssertionMetrics {
    pub assertions: usize,
    pub skips: usize,
}

fn extract_define_supacloud_config_arg<'a>(expr: &'a Expression<'a>) -> Option<&'a Expression<'a>> {
    let Expression::CallExpression(call) = unwrap_expr(expr) else {
        return None;
    };
    let callee = unwrap_expr(&call.callee);
    let is_define = match callee {
        Expression::Identifier(id) => id.name.as_str() == "defineSupacloudConfig",
        Expression::StaticMemberExpression(m) => {
            m.property.name.as_str() == "defineSupacloudConfig"
        }
        _ => false,
    };
    if !is_define {
        return None;
    }
    let first_expr = call.arguments.first()?.as_expression()?;
    let unwrapped = unwrap_expr(first_expr);
    matches!(unwrapped, Expression::ObjectExpression(_)).then_some(unwrapped)
}

fn convert_expr_to_config_node(expr_raw: &Expression<'_>, lines: &LineIndex<'_>) -> ConfigAstValue {
    let expr = unwrap_expr(expr_raw);
    match expr {
        Expression::ObjectExpression(obj) => {
            let mut idx_by_key: BTreeMap<String, usize> = BTreeMap::new();
            let mut props: Vec<(String, ConfigAstValue)> = Vec::with_capacity(obj.properties.len());
            for prop_kind in &obj.properties {
                let ObjectPropertyKind::ObjectProperty(prop) = prop_kind else {
                    continue;
                };
                if prop.kind != PropertyKind::Init || prop.method {
                    continue;
                }
                let Some(key) = static_property_key_name(&prop.key, prop.computed) else {
                    continue;
                };
                let val = convert_expr_to_config_node(&prop.value, lines);
                if let Some(&existing_idx) = idx_by_key.get(&key) {
                    props[existing_idx] = (key, val);
                } else {
                    idx_by_key.insert(key.clone(), props.len());
                    props.push((key, val));
                }
            }
            ConfigAstValue::Object { props }
        }
        Expression::ArrayExpression(arr) => {
            let mut items = Vec::with_capacity(arr.elements.len());
            for elem in &arr.elements {
                match elem {
                    ArrayExpressionElement::SpreadElement(_)
                    | ArrayExpressionElement::Elision(_) => continue,
                    other => {
                        if let Some(e) = other.as_expression() {
                            items.push(convert_expr_to_config_node(e, lines));
                        }
                    }
                }
            }
            ConfigAstValue::Array { items }
        }
        Expression::StringLiteral(s) => ConfigAstValue::String {
            value: s.value.as_str().unwrap_or_default().to_owned(),
        },
        Expression::TemplateLiteral(_) => {
            if let Some(s) = static_string_value(expr) {
                ConfigAstValue::String {
                    value: s.to_owned(),
                }
            } else {
                let sp = expr.span();
                ConfigAstValue::Other {
                    raw: lines.slice_span(sp.start, sp.end).trim().to_owned(),
                }
            }
        }
        Expression::BooleanLiteral(b) => ConfigAstValue::Boolean { value: b.value },
        Expression::NumericLiteral(n) if n.value.is_finite() => {
            ConfigAstValue::Number { value: n.value }
        }
        Expression::UnaryExpression(u)
            if matches!(
                u.operator,
                UnaryOperator::UnaryNegation | UnaryOperator::UnaryPlus
            ) =>
        {
            if let Expression::NumericLiteral(n) = unwrap_expr(&u.argument) {
                let val = if u.operator == UnaryOperator::UnaryNegation {
                    -n.value
                } else {
                    n.value
                };
                if val.is_finite() {
                    return ConfigAstValue::Number { value: val };
                }
            }
            let sp = expr.span();
            ConfigAstValue::Other {
                raw: lines.slice_span(sp.start, sp.end).trim().to_owned(),
            }
        }
        other => {
            let sp = other.span();
            ConfigAstValue::Other {
                raw: lines.slice_span(sp.start, sp.end).trim().to_owned(),
            }
        }
    }
}

struct BareDefineCallFinder<'src> {
    lines: &'src LineIndex<'src>,
    found: Option<ConfigAstValue>,
}

impl<'a> Visit<'a> for BareDefineCallFinder<'_> {
    fn visit_expression(&mut self, expr: &Expression<'a>) {
        if self.found.is_some() {
            return;
        }
        if let Some(obj) = extract_define_supacloud_config_arg(expr) {
            self.found = Some(convert_expr_to_config_node(obj, self.lines));
            return;
        }
        walk::walk_expression(self, expr);
    }
}

fn find_bare_define_in_program(
    program: &Program<'_>,
    lines: &LineIndex<'_>,
) -> Option<ConfigAstValue> {
    let mut finder = BareDefineCallFinder { lines, found: None };
    for stmt in &program.body {
        match stmt {
            Statement::ExpressionStatement(es) => finder.visit_expression(&es.expression),
            Statement::VariableDeclaration(vd) => {
                for decl in &vd.declarations {
                    if let Some(ref init) = decl.init {
                        finder.visit_expression(init);
                    }
                }
            }
            Statement::ExportDeclaration(ed) => {
                if let Declaration::VariableDeclaration(vd) = &ed.declaration {
                    for decl in &vd.declarations {
                        if let Some(ref init) = decl.init {
                            finder.visit_expression(init);
                        }
                    }
                }
            }
            _ => {}
        }
        if finder.found.is_some() {
            break;
        }
    }
    finder.found
}

pub fn parse_supacloud_config_from_program(
    program: &Program<'_>,
    lines: &LineIndex<'_>,
) -> Option<Vec<(String, ConfigAstValue)>> {
    let mut top_vars: BTreeMap<&str, &Expression<'_>> = BTreeMap::new();
    for stmt in &program.body {
        let var_decl = match stmt {
            Statement::VariableDeclaration(vd) => Some(vd.as_ref()),
            Statement::ExportDeclaration(ed) => match &ed.declaration {
                Declaration::VariableDeclaration(vd) => Some(vd.as_ref()),
                _ => None,
            },
            _ => None,
        };
        if let Some(vd) = var_decl {
            for decl in &vd.declarations {
                if let (BindingPattern::BindingIdentifier(id), Some(ref init)) =
                    (&decl.id, &decl.init)
                {
                    top_vars.insert(id.name.as_str(), init);
                }
            }
        }
    }

    let resolve_root_obj = |candidate: &Expression<'_>| -> Option<Vec<(String, ConfigAstValue)>> {
        let unwrapped = unwrap_expr(candidate);
        let target = if let Some(from_define) = extract_define_supacloud_config_arg(unwrapped) {
            Some(from_define)
        } else if matches!(unwrapped, Expression::ObjectExpression(_)) {
            Some(unwrapped)
        } else if let Expression::Identifier(id) = unwrapped {
            top_vars.get(id.name.as_str()).and_then(|bound| {
                let b = unwrap_expr(bound);
                extract_define_supacloud_config_arg(b)
                    .or_else(|| matches!(b, Expression::ObjectExpression(_)).then_some(b))
            })
        } else {
            None
        }?;
        match convert_expr_to_config_node(target, lines) {
            ConfigAstValue::Object { props } => Some(props),
            _ => None,
        }
    };

    for stmt in &program.body {
        if let Statement::ExportDefaultDeclaration(def) = stmt {
            if let Some(expr) = def.declaration.as_expression() {
                if let Some(props) = resolve_root_obj(expr) {
                    return Some(props);
                }
            }
        }
    }

    if let Some(ConfigAstValue::Object { props }) = find_bare_define_in_program(program, lines) {
        return Some(props);
    }

    None
}

pub fn parse_supacloud_config_tree(source: &str) -> Option<Vec<(String, ConfigAstValue)>> {
    if source.trim().is_empty() {
        return None;
    }
    let lines = LineIndex::new(source);
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, source, SourceType::ts().with_module(true)).parse();
    if parsed.fatal_error {
        return None;
    }
    parse_supacloud_config_from_program(&parsed.program, &lines)
}

struct TestAssertionVisitor {
    metrics: TestAssertionMetrics,
}

impl<'a> Visit<'a> for TestAssertionVisitor {
    fn visit_ts_type(&mut self, _it: &TSType<'a>) {
        // Ignore type-level expressions so `typeof expect` in type annotations never increments counts.
    }

    fn visit_ts_type_annotation(&mut self, _it: &TSTypeAnnotation<'a>) {
        // Ignore TypeScript type annotations.
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let callee = unwrap_expr(&call.callee);
        match callee {
            Expression::Identifier(id)
                if matches!(id.name.as_str(), "expect" | "expectTypeOf" | "assert") =>
            {
                self.metrics.assertions += 1;
            }
            Expression::StaticMemberExpression(m) => {
                if matches!(unwrap_expr(&m.object), Expression::Identifier(id) if matches!(id.name.as_str(), "test" | "it" | "describe"))
                    && matches!(m.property.name.as_str(), "skip" | "todo" | "only")
                {
                    self.metrics.skips += 1;
                }
            }
            Expression::ComputedMemberExpression(m) => {
                if matches!(unwrap_expr(&m.object), Expression::Identifier(id) if matches!(id.name.as_str(), "test" | "it" | "describe"))
                    && matches!(
                        static_string_value(&m.expression),
                        Some("skip" | "todo" | "only")
                    )
                {
                    self.metrics.skips += 1;
                }
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::StaticMemberExpression(m)
                    if matches!(unwrap_expr(&m.object), Expression::Identifier(id) if matches!(id.name.as_str(), "test" | "it" | "describe"))
                        && matches!(m.property.name.as_str(), "skip" | "todo" | "only") =>
                {
                    self.metrics.skips += 1;
                }
                ChainElement::ComputedMemberExpression(m)
                    if matches!(unwrap_expr(&m.object), Expression::Identifier(id) if matches!(id.name.as_str(), "test" | "it" | "describe"))
                        && matches!(
                            static_string_value(&m.expression),
                            Some("skip" | "todo" | "only")
                        ) =>
                {
                    self.metrics.skips += 1;
                }
                _ => {}
            },
            _ => {}
        }
        walk::walk_call_expression(self, call);
    }
}

pub fn count_test_assertions_from_program(program: &Program<'_>) -> TestAssertionMetrics {
    let mut visitor = TestAssertionVisitor {
        metrics: TestAssertionMetrics::default(),
    };
    visitor.visit_program(program);
    visitor.metrics
}

pub fn count_test_assertions_and_skips(file: &str, source: &str) -> TestAssertionMetrics {
    if source.trim().is_empty() {
        return TestAssertionMetrics::default();
    }
    let alloc = Allocator::default();
    let st = source_type_for_file(file);
    let parsed = Parser::new(&alloc, source, st).parse();
    if !parsed.fatal_error && (parsed.diagnostics.is_empty() || st.is_jsx()) {
        return count_test_assertions_from_program(&parsed.program);
    }
    let tsx_alloc = Allocator::default();
    let tsx_parsed = Parser::new(&tsx_alloc, source, SourceType::tsx().with_module(true)).parse();
    if !tsx_parsed.fatal_error {
        return count_test_assertions_from_program(&tsx_parsed.program);
    }
    TestAssertionMetrics::default()
}
