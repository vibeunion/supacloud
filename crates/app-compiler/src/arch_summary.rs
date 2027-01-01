//! Oxc AST architecture-governance & env-contract source summary analyzer.
//!
//! Replaces synchronous `@babel/parser` traversal in `packages/compiler/src/architecture-governance.ts`
//! with a single zero-copy Oxc AST pass over `.ts`, `.tsx`, `.js`, `.jsx`, `.svelte`, and `.vue` files.

use crate::span_utils::{
    extract_sfc_script_preserving_lines, source_type_for_file, static_property_key_name,
    static_string_value, unwrap_expr, LineIndex,
};
use oxc_allocator::Allocator;
use oxc_ast::ast::{
    BinaryExpression, BinaryOperator, BindingIdentifier, CallExpression, ChainElement, Class,
    ClassElement, Declaration, Decorator, ExportAllDeclaration, ExportFromDeclaration, Expression,
    IdentifierName, IdentifierReference, ImportDeclaration, ImportDeclarationSpecifier,
    ImportExpression, MemberExpression, ObjectProperty, Program, Statement, StringLiteral,
    TSImportEqualsDeclaration, TSModuleReference, TemplateLiteral,
};
use oxc_ast_visit::{walk, Visit};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const DB_MUTATION_METHODS: &[&str] = &[
    "create",
    "createMany",
    "update",
    "updateMany",
    "upsert",
    "delete",
    "deleteMany",
];

const ROUTE_DECORATOR_NAMES: &[&str] =
    &["Get", "Post", "Put", "Patch", "Delete", "Head", "Options"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchImportRef {
    pub specifier: String,
    pub line: u32,
    pub kind: String,
    pub type_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchTextChunk {
    pub text: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchIdentRef {
    pub name: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchDbModelWrite {
    pub model: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchEnvRead {
    pub name: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchClassHandlerRoute {
    pub class_name: String,
    pub handler_name: String,
    pub member_line: u32,
    pub decorator_lines: BTreeMap<String, u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchSourceSummary {
    pub parsed_ok: bool,
    pub imports: Vec<ArchImportRef>,
    pub string_chunks: Vec<ArchTextChunk>,
    pub non_exempt_service_role_lines: Vec<u32>,
    pub identifiers: Vec<ArchIdentRef>,
    pub db_model_writes: Vec<ArchDbModelWrite>,
    pub env_reads: Vec<ArchEnvRead>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exported_module_class_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_immediately_true_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub class_handlers: Vec<ArchClassHandlerRoute>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fallback_decorator_lines: BTreeMap<String, u32>,
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn has_word_service_role(text: &str) -> bool {
    let needle = "service_role";
    let bytes = text.as_bytes();
    let mut from = 0usize;
    while let Some(rel) = text[from..].find(needle) {
        let idx = from + rel;
        let end = idx + needle.len();
        let before_ok = idx == 0 || !is_word_byte(bytes[idx - 1]);
        let after_ok = end >= bytes.len() || !is_word_byte(bytes[end]);
        if before_ok && after_ok {
            return true;
        }
        from = idx + 1;
    }
    false
}

fn is_upper_env_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

fn is_ident_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn read_member_prop<'a>(expr: &'a Expression<'a>) -> Option<(&'a Expression<'a>, &'a str)> {
    match unwrap_expr(expr) {
        Expression::StaticMemberExpression(m) => Some((&m.object, m.property.name.as_str())),
        Expression::ComputedMemberExpression(m) => {
            static_string_value(&m.expression).map(|p| (&m.object, p))
        }
        Expression::ChainExpression(c) => match &c.expression {
            ChainElement::StaticMemberExpression(m) => Some((&m.object, m.property.name.as_str())),
            ChainElement::ComputedMemberExpression(m) => {
                static_string_value(&m.expression).map(|p| (&m.object, p))
            }
            _ => None,
        },
        _ => None,
    }
}

fn read_member_enum_prop<'a>(
    member: &'a MemberExpression<'a>,
) -> Option<(&'a Expression<'a>, &'a str)> {
    match member {
        MemberExpression::StaticMemberExpression(m) => Some((&m.object, m.property.name.as_str())),
        MemberExpression::ComputedMemberExpression(m) => {
            static_string_value(&m.expression).map(|p| (&m.object, p))
        }
        MemberExpression::PrivateFieldExpression(_) => None,
    }
}

fn is_claims_role_expr(expr: &Expression<'_>) -> bool {
    let Some((obj, prop)) = read_member_prop(expr) else {
        return false;
    };
    if prop != "role" {
        return false;
    }
    let inner = unwrap_expr(obj);
    if matches!(inner, Expression::Identifier(id) if id.name.as_str() == "claims") {
        return true;
    }
    read_member_prop(inner).is_some_and(|(_, p)| p == "claims")
}

fn is_env_host_object(expr: &Expression<'_>, host_name: &str) -> bool {
    let Some((host_expr, prop)) = read_member_prop(expr) else {
        return false;
    };
    if prop != "env" {
        return false;
    }
    let host = unwrap_expr(host_expr);
    if matches!(host, Expression::Identifier(id) if id.name.as_str() == host_name) {
        return true;
    }
    read_member_prop(host).is_some_and(|(g, p)| {
        p == host_name && matches!(unwrap_expr(g), Expression::Identifier(id) if id.name.as_str() == "globalThis")
    })
}

fn decorator_callee_ident_name<'a>(dec: &'a Decorator<'a>) -> Option<&'a str> {
    let expr = unwrap_expr(&dec.expression);
    let target = match expr {
        Expression::CallExpression(call) => unwrap_expr(&call.callee),
        other => other,
    };
    match target {
        Expression::Identifier(id) => Some(id.name.as_str()),
        _ => None,
    }
}

fn find_exported_module_class_name(program: &Program<'_>) -> Option<String> {
    for stmt in &program.body {
        let Statement::ExportDeclaration(exp) = stmt else {
            continue;
        };
        let Declaration::ClassDeclaration(cls) = &exp.declaration else {
            continue;
        };
        let Some(ref id) = cls.id else {
            continue;
        };
        let has_module_dec = cls.decorators.iter().any(|dec| {
            matches!(unwrap_expr(&dec.expression), Expression::CallExpression(call)
                if matches!(unwrap_expr(&call.callee), Expression::Identifier(cid) if cid.name.as_str() == "Module"))
        });
        if has_module_dec {
            return Some(id.name.as_str().to_owned());
        }
    }
    None
}

struct ExemptServiceRoleCollector {
    exempt_spans: BTreeSet<u32>,
}

impl ExemptServiceRoleCollector {
    fn mark_exempt_literal(&mut self, expr: &Expression<'_>) {
        let inner = unwrap_expr(expr);
        self.exempt_spans.insert(inner.span().start);
        if let Expression::TemplateLiteral(t) = inner {
            if let Some(q) = t.quasis.first() {
                self.exempt_spans.insert(q.span.start);
            }
        }
    }
}

impl<'a> Visit<'a> for ExemptServiceRoleCollector {
    fn visit_binary_expression(&mut self, expr: &BinaryExpression<'a>) {
        if matches!(
            expr.operator,
            BinaryOperator::StrictEquality
                | BinaryOperator::StrictInequality
                | BinaryOperator::Equality
                | BinaryOperator::Inequality
        ) {
            if is_claims_role_expr(&expr.left)
                && static_string_value(&expr.right) == Some("service_role")
            {
                self.mark_exempt_literal(&expr.right);
            } else if is_claims_role_expr(&expr.right)
                && static_string_value(&expr.left) == Some("service_role")
            {
                self.mark_exempt_literal(&expr.left);
            }
        }
        walk::walk_binary_expression(self, expr);
    }
}

struct ArchSummaryVisitor<'src> {
    lines: &'src LineIndex<'src>,
    exempt_spans: BTreeSet<u32>,
    seen_ident_names: BTreeSet<String>,
    summary: ArchSourceSummary,
}

impl<'src> ArchSummaryVisitor<'src> {
    fn record_ident(&mut self, name: &str, span_start: u32) {
        let line = self.lines.line_at(span_start);
        if name == "service_role" {
            self.summary.non_exempt_service_role_lines.push(line);
        }
        if !self.seen_ident_names.contains(name) {
            self.seen_ident_names.insert(name.to_owned());
            self.summary.identifiers.push(ArchIdentRef {
                name: name.to_owned(),
                line,
            });
        }
    }

    fn inspect_call_like(
        &mut self,
        callee_raw: &Expression<'_>,
        args: &[oxc_ast::ast::Argument<'_>],
        span_start: u32,
    ) {
        let line = self.lines.line_at(span_start);
        let callee = unwrap_expr(callee_raw);

        // require("...") or import.meta.require("...")
        let is_require = matches!(callee, Expression::Identifier(id) if id.name.as_str() == "require")
            || read_member_prop(callee).is_some_and(|(obj, prop)| {
                prop == "require" && matches!(unwrap_expr(obj), Expression::ImportMeta(_))
            });
        if is_require {
            if let Some(spec) = args
                .first()
                .and_then(|a| a.as_expression())
                .and_then(static_string_value)
            {
                self.summary.imports.push(ArchImportRef {
                    specifier: spec.to_owned(),
                    line,
                    kind: "require".to_owned(),
                    type_only: false,
                });
            }
            return;
        }

        // Deno.env.get("FOO")
        if let Some((obj, prop)) = read_member_prop(callee) {
            if prop == "get" && is_env_host_object(obj, "Deno") {
                if let Some(env_key) = args
                    .first()
                    .and_then(|a| a.as_expression())
                    .and_then(static_string_value)
                {
                    if is_upper_env_name(env_key) {
                        self.summary.env_reads.push(ArchEnvRead {
                            name: env_key.to_owned(),
                            line,
                        });
                    }
                }
                return;
            }

            // db.<model>.<mutation>(...) or tx.<model>.<mutation>(...)
            if DB_MUTATION_METHODS.contains(&prop) {
                if let Some((host_expr, model_name)) = read_member_prop(obj) {
                    let host = unwrap_expr(host_expr);
                    let is_db_or_tx = matches!(
                        host,
                        Expression::Identifier(id) if matches!(id.name.as_str(), "db" | "tx")
                    ) || read_member_prop(host)
                        .is_some_and(|(_, hp)| matches!(hp, "db" | "tx"));
                    if is_db_or_tx && is_ident_name(model_name) {
                        self.summary.db_model_writes.push(ArchDbModelWrite {
                            model: model_name.to_owned(),
                            line,
                        });
                    }
                }
            }
        }
    }
}

impl<'a> Visit<'a> for ArchSummaryVisitor<'_> {
    fn visit_identifier_reference(&mut self, ident: &IdentifierReference<'a>) {
        self.record_ident(ident.name.as_str(), ident.span.start);
    }

    fn visit_binding_identifier(&mut self, ident: &BindingIdentifier<'a>) {
        self.record_ident(ident.name.as_str(), ident.span.start);
    }

    fn visit_identifier_name(&mut self, ident: &IdentifierName<'a>) {
        self.record_ident(ident.name.as_str(), ident.span.start);
    }

    fn visit_string_literal(&mut self, lit: &StringLiteral<'a>) {
        let line = self.lines.line_at(lit.span.start);
        if let Some(text) = lit.value.as_str() {
            self.summary.string_chunks.push(ArchTextChunk {
                text: text.to_owned(),
                line,
            });
            if !self.exempt_spans.contains(&lit.span.start) && has_word_service_role(text) {
                self.summary.non_exempt_service_role_lines.push(line);
            }
        }
    }

    fn visit_template_literal(&mut self, tmpl: &TemplateLiteral<'a>) {
        let line = self.lines.line_at(tmpl.span.start);
        let exempt_whole = self.exempt_spans.contains(&tmpl.span.start);
        let mut parts = Vec::with_capacity(tmpl.quasis.len());
        for q in &tmpl.quasis {
            let text = q
                .value
                .cooked
                .as_ref()
                .and_then(|c| c.as_str())
                .unwrap_or_else(|| q.value.raw.as_str());
            parts.push(text);
            let q_line = self.lines.line_at(q.span.start);
            self.summary.string_chunks.push(ArchTextChunk {
                text: text.to_owned(),
                line: q_line,
            });
            if !exempt_whole
                && !self.exempt_spans.contains(&q.span.start)
                && has_word_service_role(text)
            {
                self.summary.non_exempt_service_role_lines.push(q_line);
            }
        }
        if parts.len() > 1 {
            self.summary.string_chunks.push(ArchTextChunk {
                text: parts.join(" __expr__ "),
                line,
            });
        }
        for expr in &tmpl.expressions {
            self.visit_expression(expr);
        }
    }

    fn visit_import_declaration(&mut self, decl: &ImportDeclaration<'a>) {
        let line = self.lines.line_at(decl.span.start);
        if let Some(specifier) = decl.source.value.as_str() {
            let all_specs_type = decl.specifiers.as_ref().is_some_and(|specs| {
                !specs.is_empty() && specs.iter().all(|s| {
                    matches!(
                        s,
                        ImportDeclarationSpecifier::ImportSpecifier(is) if is.import_kind.is_type()
                    )
                })
            });
            let type_only = decl.import_kind.is_type() || all_specs_type;
            self.summary.imports.push(ArchImportRef {
                specifier: specifier.to_owned(),
                line,
                kind: "import".to_owned(),
                type_only,
            });
        }
        // Walk specifiers only (do not treat module specifier string as a user string literal chunk).
        if let Some(ref specs) = decl.specifiers {
            for s in specs {
                self.visit_import_declaration_specifier(s);
            }
        }
    }

    fn visit_export_from_declaration(&mut self, decl: &ExportFromDeclaration<'a>) {
        let line = self.lines.line_at(decl.span.start);
        if let Some(specifier) = decl.source.value.as_str() {
            let all_specs_type = !decl.specifiers.is_empty()
                && decl.specifiers.iter().all(|s| s.export_kind.is_type());
            let type_only = decl.export_kind.is_type() || all_specs_type;
            self.summary.imports.push(ArchImportRef {
                specifier: specifier.to_owned(),
                line,
                kind: "export".to_owned(),
                type_only,
            });
        }
        for s in &decl.specifiers {
            self.visit_export_specifier(s);
        }
    }

    fn visit_export_all_declaration(&mut self, decl: &ExportAllDeclaration<'a>) {
        let line = self.lines.line_at(decl.span.start);
        if let Some(specifier) = decl.source.value.as_str() {
            self.summary.imports.push(ArchImportRef {
                specifier: specifier.to_owned(),
                line,
                kind: "export".to_owned(),
                type_only: decl.export_kind.is_type(),
            });
        }
        if let Some(ref exp) = decl.exported {
            self.visit_module_export_name(exp);
        }
    }

    fn visit_ts_import_equals_declaration(&mut self, decl: &TSImportEqualsDeclaration<'a>) {
        let line = self.lines.line_at(decl.span.start);
        self.visit_binding_identifier(&decl.id);
        match &decl.module_reference {
            TSModuleReference::ExternalModuleReference(ext) => {
                if let Some(spec) = ext.expression.value.as_str() {
                    self.summary.imports.push(ArchImportRef {
                        specifier: spec.to_owned(),
                        line,
                        kind: "require".to_owned(),
                        type_only: decl.import_kind.is_type(),
                    });
                }
            }
            other => self.visit_ts_module_reference(other),
        }
    }

    fn visit_import_expression(&mut self, expr: &ImportExpression<'a>) {
        let line = self.lines.line_at(expr.span.start);
        if let Some(spec) = static_string_value(&expr.source) {
            self.summary.imports.push(ArchImportRef {
                specifier: spec.to_owned(),
                line,
                kind: "dynamic-import".to_owned(),
                type_only: false,
            });
        }
        walk::walk_import_expression(self, expr);
    }

    fn visit_object_property(&mut self, prop: &ObjectProperty<'a>) {
        if self.summary.process_immediately_true_line.is_none()
            && static_property_key_name(&prop.key, prop.computed).as_deref()
                == Some("process_immediately")
            && matches!(unwrap_expr(&prop.value), Expression::BooleanLiteral(b) if b.value)
        {
            self.summary.process_immediately_true_line = Some(self.lines.line_at(prop.span.start));
        }
        walk::walk_object_property(self, prop);
    }

    fn visit_member_expression(&mut self, expr: &MemberExpression<'a>) {
        if let Some((obj, prop)) = read_member_enum_prop(expr) {
            if is_upper_env_name(prop)
                && (is_env_host_object(obj, "process") || is_env_host_object(obj, "Bun"))
            {
                self.summary.env_reads.push(ArchEnvRead {
                    name: prop.to_owned(),
                    line: self.lines.line_at(expr.span().start),
                });
            }
        }
        walk::walk_member_expression(self, expr);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        self.inspect_call_like(&call.callee, &call.arguments, call.span.start);
        walk::walk_call_expression(self, call);
    }
}

struct RouteDecoratorCollector<'src> {
    lines: &'src LineIndex<'src>,
    line_offset: i32,
    class_handlers: Vec<ArchClassHandlerRoute>,
    fallback_decorator_lines: BTreeMap<String, u32>,
}

impl<'src> RouteDecoratorCollector<'src> {
    fn shifted_line(&self, byte_offset: u32) -> u32 {
        let raw = self.lines.line_at(byte_offset) as i32 + self.line_offset;
        raw.max(1) as u32
    }

    fn inspect_decorators(&mut self, decorators: &[Decorator<'_>]) -> BTreeMap<String, u32> {
        let mut map = BTreeMap::new();
        for dec in decorators {
            let Some(name) = decorator_callee_ident_name(dec) else {
                continue;
            };
            if !ROUTE_DECORATOR_NAMES.contains(&name) {
                continue;
            }
            let d_line = self.shifted_line(dec.span.start);
            map.entry(name.to_owned()).or_insert(d_line);
            self.fallback_decorator_lines
                .entry(name.to_owned())
                .or_insert(d_line);
        }
        map
    }
}

impl<'a> Visit<'a> for RouteDecoratorCollector<'_> {
    fn visit_class(&mut self, cls: &Class<'a>) {
        let class_name = cls
            .id
            .as_ref()
            .map(|id| id.name.as_str().to_owned())
            .unwrap_or_default();
        for elem in &cls.body.body {
            match elem {
                ClassElement::MethodDefinition(m) => {
                    let decs = self.inspect_decorators(&m.decorators);
                    if let Some(member_name) = static_property_key_name(&m.key, m.computed) {
                        self.class_handlers.push(ArchClassHandlerRoute {
                            class_name: class_name.clone(),
                            handler_name: member_name,
                            member_line: self.shifted_line(m.span.start),
                            decorator_lines: decs,
                        });
                    }
                }
                ClassElement::PropertyDefinition(p) => {
                    let decs = self.inspect_decorators(&p.decorators);
                    if let Some(member_name) = static_property_key_name(&p.key, p.computed) {
                        self.class_handlers.push(ArchClassHandlerRoute {
                            class_name: class_name.clone(),
                            handler_name: member_name,
                            member_line: self.shifted_line(p.span.start),
                            decorator_lines: decs,
                        });
                    }
                }
                _ => {}
            }
        }
        walk::walk_class(self, cls);
    }
}

pub fn analyze_arch_source_from_program(
    program: &Program<'_>,
    lines: &LineIndex<'_>,
    raw_content: &str,
) -> ArchSourceSummary {
    let mut exempt = ExemptServiceRoleCollector {
        exempt_spans: BTreeSet::new(),
    };
    exempt.visit_program(program);

    let mut visitor = ArchSummaryVisitor {
        lines,
        exempt_spans: exempt.exempt_spans,
        seen_ident_names: BTreeSet::new(),
        summary: ArchSourceSummary {
            parsed_ok: true,
            exported_module_class_name: find_exported_module_class_name(program),
            ..ArchSourceSummary::default()
        },
    };
    visitor.visit_program(program);

    let mut route_collector = RouteDecoratorCollector {
        lines,
        line_offset: 0,
        class_handlers: Vec::new(),
        fallback_decorator_lines: BTreeMap::new(),
    };
    route_collector.visit_program(program);

    // Fallback for synthetic classless controller snippets in unit tests (`@Post(...) handler() {}`)
    if route_collector.class_handlers.is_empty() && raw_content.contains('@') {
        let wrapped = format!("class __Controller {{\n{raw_content}\n}}");
        let wrapped_lines = LineIndex::new(&wrapped);
        let alloc = Allocator::default();
        let parsed = Parser::new(&alloc, &wrapped, SourceType::ts().with_module(true)).parse();
        if !parsed.fatal_error {
            let mut wrapped_collector = RouteDecoratorCollector {
                lines: &wrapped_lines,
                line_offset: -1,
                class_handlers: Vec::new(),
                fallback_decorator_lines: BTreeMap::new(),
            };
            wrapped_collector.visit_program(&parsed.program);
            route_collector.class_handlers = wrapped_collector.class_handlers;
            route_collector.fallback_decorator_lines = wrapped_collector.fallback_decorator_lines;
        }
    }

    visitor.summary.class_handlers = route_collector.class_handlers;
    visitor.summary.fallback_decorator_lines = route_collector.fallback_decorator_lines;
    visitor.summary
}

pub fn analyze_arch_source_file(file: &str, raw_content: &str) -> ArchSourceSummary {
    let prepared = extract_sfc_script_preserving_lines(file, raw_content);
    if prepared.trim().is_empty() {
        return ArchSourceSummary::default();
    }
    let lines = LineIndex::new(&prepared);
    let alloc = Allocator::default();
    let preferred = source_type_for_file(file);
    let parsed = Parser::new(&alloc, &prepared, preferred).parse();
    if !parsed.fatal_error && (parsed.diagnostics.is_empty() || preferred.is_jsx()) {
        return analyze_arch_source_from_program(&parsed.program, &lines, &prepared);
    }

    let tsx_alloc = Allocator::default();
    let tsx_parsed =
        Parser::new(&tsx_alloc, &prepared, SourceType::tsx().with_module(true)).parse();
    if !tsx_parsed.fatal_error
        && (parsed.fatal_error || tsx_parsed.diagnostics.len() < parsed.diagnostics.len())
    {
        return analyze_arch_source_from_program(&tsx_parsed.program, &lines, &prepared);
    }

    if !parsed.fatal_error {
        return analyze_arch_source_from_program(&parsed.program, &lines, &prepared);
    }

    // Even when top-level parse failed (e.g. classless `@Post() create() {}` snippet), try wrapped class fallback.
    if prepared.contains('@') {
        let wrapped = format!("class __Controller {{\n{prepared}\n}}");
        let wrapped_lines = LineIndex::new(&wrapped);
        let wrap_alloc = Allocator::default();
        let wrap_parsed =
            Parser::new(&wrap_alloc, &wrapped, SourceType::ts().with_module(true)).parse();
        if !wrap_parsed.fatal_error {
            let mut wrapped_collector = RouteDecoratorCollector {
                lines: &wrapped_lines,
                line_offset: -1,
                class_handlers: Vec::new(),
                fallback_decorator_lines: BTreeMap::new(),
            };
            wrapped_collector.visit_program(&wrap_parsed.program);
            return ArchSourceSummary {
                parsed_ok: true,
                class_handlers: wrapped_collector.class_handlers,
                fallback_decorator_lines: wrapped_collector.fallback_decorator_lines,
                ..ArchSourceSummary::default()
            };
        }
    }

    ArchSourceSummary::default()
}
