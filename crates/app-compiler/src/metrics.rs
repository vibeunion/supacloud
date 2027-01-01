//! Oxc AST code metrics (`SC4249`) & structural `$(meta)` syntax-pattern search engine.
//!
//! Replaces chatty per-file `await ts.createSourceFile(...)` RPC roundtrips in
//! `packages/compiler/src/code-metrics.ts` and `packages/compiler/src/syntax-pattern-search.ts`.

use crate::span_utils::{
    count_effective_lines_of_code, source_type_for_file, static_property_key_name, LineIndex,
};
use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, ArrayExpressionElement, ArrowFunctionBody, ArrowFunctionExpression,
    AssignmentExpression, AssignmentOperator, BindingPattern, CatchClause, Class, ClassElement,
    ClassType, ConditionalExpression, DoWhileStatement, Expression, ForInStatement, ForOfStatement,
    ForStatement, Function, FunctionBody, IfStatement, LogicalExpression, MethodDefinitionKind,
    ObjectPropertyKind, Program, PropertyKey, Statement, SwitchCase, VariableDeclarator,
    WhileStatement,
};
use oxc_ast_visit::{walk, Visit};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType};
use oxc_syntax::scope::ScopeFlags;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MethodMetricsDto {
    pub line: u32,
    pub lines_of_code: usize,
    pub statements: usize,
    pub cyclomatic_complexity: usize,
    pub parameters: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassMetricsDto {
    pub class_name: String,
    pub line: u32,
    pub lines_of_code: usize,
    pub constructor_param_count: usize,
    pub methods: BTreeMap<String, MethodMetricsDto>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileClassMetrics {
    pub effective_lines_of_code: usize,
    pub classes: Vec<ClassMetricsDto>,
}

struct BodyMetricsCounter {
    statements: usize,
    complexity: usize,
}

impl<'a> Visit<'a> for BodyMetricsCounter {
    fn visit_class(&mut self, _cls: &Class<'a>) {
        // Do not cross into nested class declarations/expressions (matches `code-metrics.ts`).
    }

    fn visit_statement(&mut self, stmt: &Statement<'a>) {
        if !matches!(
            stmt,
            Statement::BlockStatement(_) | Statement::EmptyStatement(_)
        ) {
            self.statements += 1;
        }
        walk::walk_statement(self, stmt);
    }

    fn visit_if_statement(&mut self, stmt: &IfStatement<'a>) {
        self.complexity += 1;
        walk::walk_if_statement(self, stmt);
    }

    fn visit_for_statement(&mut self, stmt: &ForStatement<'a>) {
        self.complexity += 1;
        walk::walk_for_statement(self, stmt);
    }

    fn visit_for_in_statement(&mut self, stmt: &ForInStatement<'a>) {
        self.complexity += 1;
        walk::walk_for_in_statement(self, stmt);
    }

    fn visit_for_of_statement(&mut self, stmt: &ForOfStatement<'a>) {
        self.complexity += 1;
        walk::walk_for_of_statement(self, stmt);
    }

    fn visit_while_statement(&mut self, stmt: &WhileStatement<'a>) {
        self.complexity += 1;
        walk::walk_while_statement(self, stmt);
    }

    fn visit_do_while_statement(&mut self, stmt: &DoWhileStatement<'a>) {
        self.complexity += 1;
        walk::walk_do_while_statement(self, stmt);
    }

    fn visit_conditional_expression(&mut self, expr: &ConditionalExpression<'a>) {
        self.complexity += 1;
        walk::walk_conditional_expression(self, expr);
    }

    fn visit_catch_clause(&mut self, clause: &CatchClause<'a>) {
        self.complexity += 1;
        walk::walk_catch_clause(self, clause);
    }

    fn visit_switch_case(&mut self, case: &SwitchCase<'a>) {
        if case.test.is_some() {
            self.complexity += 1;
        }
        walk::walk_switch_case(self, case);
    }

    fn visit_logical_expression(&mut self, expr: &LogicalExpression<'a>) {
        self.complexity += 1;
        walk::walk_logical_expression(self, expr);
    }

    fn visit_assignment_expression(&mut self, expr: &AssignmentExpression<'a>) {
        if matches!(
            expr.operator,
            AssignmentOperator::LogicalAnd
                | AssignmentOperator::LogicalOr
                | AssignmentOperator::LogicalNullish
        ) {
            self.complexity += 1;
        }
        walk::walk_assignment_expression(self, expr);
    }
}

fn measure_function_body(
    body: Option<&FunctionBody<'_>>,
    lines: &LineIndex<'_>,
) -> (usize, usize, usize) {
    let Some(fb) = body else {
        return (1, 0, 1);
    };
    let loc = count_effective_lines_of_code(lines.slice_span(fb.span.start, fb.span.end));
    let mut counter = BodyMetricsCounter {
        statements: 0,
        complexity: 1,
    };
    counter.visit_function_body(fb);
    (loc, counter.statements, counter.complexity)
}

fn measure_arrow_body(
    body: &ArrowFunctionBody<'_>,
    lines: &LineIndex<'_>,
) -> (usize, usize, usize) {
    match body {
        ArrowFunctionBody::FunctionBody(fb) => measure_function_body(Some(fb), lines),
        other => {
            let sp = other.span();
            let loc = count_effective_lines_of_code(lines.slice_span(sp.start, sp.end));
            let mut counter = BodyMetricsCounter {
                statements: 1,
                complexity: 1,
            };
            if let Some(expr) = other.as_expression() {
                counter.visit_expression(expr);
            }
            (loc, counter.statements, counter.complexity)
        }
    }
}

struct ClassMetricsVisitor<'src> {
    lines: &'src LineIndex<'src>,
    classes: Vec<ClassMetricsDto>,
}

impl<'src> ClassMetricsVisitor<'src> {
    fn key_label(&self, key: &PropertyKey<'_>, computed: bool) -> String {
        static_property_key_name(key, computed).unwrap_or_else(|| {
            let sp = key.span();
            self.lines.slice_span(sp.start, sp.end).to_owned()
        })
    }
}

impl<'a> Visit<'a> for ClassMetricsVisitor<'_> {
    fn visit_class(&mut self, cls: &Class<'a>) {
        if cls.r#type == ClassType::ClassDeclaration {
            if let Some(ref id) = cls.id {
                let cls_start = cls
                    .decorators
                    .first()
                    .map(|d| d.span.start.min(cls.span.start))
                    .unwrap_or(cls.span.start);
                let cls_loc =
                    count_effective_lines_of_code(self.lines.slice_span(cls_start, cls.span.end));
                let mut ctor_params = 0usize;
                let mut methods = BTreeMap::new();

                for member in &cls.body.body {
                    match member {
                        ClassElement::MethodDefinition(m) => {
                            let param_count = m.value.params.items.len()
                                + usize::from(m.value.params.rest.is_some());
                            if m.kind == MethodDefinitionKind::Constructor {
                                ctor_params = param_count;
                            } else {
                                let m_start = m
                                    .decorators
                                    .first()
                                    .map(|d| d.span.start.min(m.span.start))
                                    .unwrap_or(m.span.start);
                                let name = self.key_label(&m.key, m.computed);
                                let (loc, stmts, cc) =
                                    measure_function_body(m.value.body.as_deref(), self.lines);
                                methods.insert(
                                    name,
                                    MethodMetricsDto {
                                        line: self.lines.line_at(m_start),
                                        lines_of_code: loc,
                                        statements: stmts,
                                        cyclomatic_complexity: cc,
                                        parameters: param_count,
                                    },
                                );
                            }
                        }
                        ClassElement::PropertyDefinition(p) => {
                            let p_start = p
                                .decorators
                                .first()
                                .map(|d| d.span.start.min(p.span.start))
                                .unwrap_or(p.span.start);
                            match p.value.as_ref() {
                                Some(Expression::ArrowFunctionExpression(arrow)) => {
                                    let name = self.key_label(&p.key, p.computed);
                                    let (loc, stmts, cc) =
                                        measure_arrow_body(&arrow.body, self.lines);
                                    let param_count = arrow.params.items.len()
                                        + usize::from(arrow.params.rest.is_some());
                                    methods.insert(
                                        name,
                                        MethodMetricsDto {
                                            line: self.lines.line_at(p_start),
                                            lines_of_code: loc,
                                            statements: stmts,
                                            cyclomatic_complexity: cc,
                                            parameters: param_count,
                                        },
                                    );
                                }
                                Some(Expression::FunctionExpression(func)) => {
                                    let name = self.key_label(&p.key, p.computed);
                                    let (loc, stmts, cc) =
                                        measure_function_body(func.body.as_deref(), self.lines);
                                    let param_count = func.params.items.len()
                                        + usize::from(func.params.rest.is_some());
                                    methods.insert(
                                        name,
                                        MethodMetricsDto {
                                            line: self.lines.line_at(p_start),
                                            lines_of_code: loc,
                                            statements: stmts,
                                            cyclomatic_complexity: cc,
                                            parameters: param_count,
                                        },
                                    );
                                }
                                _ => {}
                            }
                        }
                        _ => {}
                    }
                }

                self.classes.push(ClassMetricsDto {
                    class_name: id.name.as_str().to_owned(),
                    line: self.lines.line_at(cls_start),
                    lines_of_code: cls_loc,
                    constructor_param_count: ctor_params,
                    methods,
                });
            }
        }
        walk::walk_class(self, cls);
    }
}

pub fn compute_class_metrics_from_program(
    program: &Program<'_>,
    lines: &LineIndex<'_>,
    raw_content: &str,
) -> FileClassMetrics {
    let mut visitor = ClassMetricsVisitor {
        lines,
        classes: Vec::new(),
    };
    visitor.visit_program(program);
    FileClassMetrics {
        effective_lines_of_code: count_effective_lines_of_code(raw_content),
        classes: visitor.classes,
    }
}

pub fn compute_file_class_metrics(file: &str, content: &str) -> FileClassMetrics {
    let lines = LineIndex::new(content);
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, content, source_type_for_file(file)).parse();
    compute_class_metrics_from_program(&parsed.program, &lines, content)
}

// --- Structural `$(meta)` Syntax-Pattern Search ---

const META_PREFIX: &str = "__sc_meta_";
const META_SUFFIX: &str = "__";

fn meta_token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\$\(([A-Za-z_][A-Za-z0-9_]*)(?::[A-Za-z_][A-Za-z0-9_]*)?\)")
            .expect("valid syntax pattern metavariable regex")
    })
}

fn metavariable_name_of(text: &str) -> Option<&str> {
    let rest = text.strip_prefix(META_PREFIX)?;
    let inner = rest.strip_suffix(META_SUFFIX)?;
    (!inner.is_empty()).then_some(inner)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxPatternMatch {
    pub file: String,
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub matched_text: String,
    pub bindings: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enclosing_class: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enclosing_function: Option<String>,
}

fn bind_meta(bindings: &mut BTreeMap<String, String>, name: &str, captured: &str) -> bool {
    if let Some(prev) = bindings.get(name) {
        return prev == captured;
    }
    bindings.insert(name.to_owned(), captured.to_owned());
    true
}

fn match_expr(
    pat: &Expression<'_>,
    target: &Expression<'_>,
    pat_lines: &LineIndex<'_>,
    target_lines: &LineIndex<'_>,
    bindings: &mut BTreeMap<String, String>,
) -> bool {
    if let Expression::Identifier(pid) = pat {
        if let Some(meta) = metavariable_name_of(pid.name.as_str()) {
            let sp = target.span();
            return bind_meta(bindings, meta, target_lines.slice_span(sp.start, sp.end));
        }
        return matches!(target, Expression::Identifier(tid) if pid.name == tid.name);
    }

    match (pat, target) {
        (Expression::StringLiteral(a), Expression::StringLiteral(b)) => a.value == b.value,
        (Expression::NumericLiteral(a), Expression::NumericLiteral(b)) => {
            (a.value - b.value).abs() <= f64::EPSILON
        }
        (Expression::BooleanLiteral(a), Expression::BooleanLiteral(b)) => a.value == b.value,
        (Expression::NullLiteral(_), Expression::NullLiteral(_)) => true,
        (Expression::ThisExpression(_), Expression::ThisExpression(_)) => true,
        (Expression::ParenthesizedExpression(a), Expression::ParenthesizedExpression(b)) => {
            match_expr(
                &a.expression,
                &b.expression,
                pat_lines,
                target_lines,
                bindings,
            )
        }
        (Expression::AwaitExpression(a), Expression::AwaitExpression(b)) => {
            match_expr(&a.argument, &b.argument, pat_lines, target_lines, bindings)
        }
        (Expression::StaticMemberExpression(a), Expression::StaticMemberExpression(b)) => {
            if a.optional != b.optional
                || !match_expr(&a.object, &b.object, pat_lines, target_lines, bindings)
            {
                return false;
            }
            if let Some(meta_prop) = metavariable_name_of(a.property.name.as_str()) {
                bind_meta(bindings, meta_prop, b.property.name.as_str())
            } else {
                a.property.name == b.property.name
            }
        }
        (Expression::ComputedMemberExpression(a), Expression::ComputedMemberExpression(b)) => {
            a.optional == b.optional
                && match_expr(&a.object, &b.object, pat_lines, target_lines, bindings)
                && match_expr(
                    &a.expression,
                    &b.expression,
                    pat_lines,
                    target_lines,
                    bindings,
                )
        }
        (Expression::CallExpression(a), Expression::CallExpression(b)) => {
            a.optional == b.optional
                && a.arguments.len() == b.arguments.len()
                && match_expr(&a.callee, &b.callee, pat_lines, target_lines, bindings)
                && a.arguments
                    .iter()
                    .zip(b.arguments.iter())
                    .all(|(pa, ta)| match_arg(pa, ta, pat_lines, target_lines, bindings))
        }
        (Expression::NewExpression(a), Expression::NewExpression(b)) => {
            a.arguments.len() == b.arguments.len()
                && match_expr(&a.callee, &b.callee, pat_lines, target_lines, bindings)
                && a.arguments
                    .iter()
                    .zip(b.arguments.iter())
                    .all(|(pa, ta)| match_arg(pa, ta, pat_lines, target_lines, bindings))
        }
        (Expression::BinaryExpression(a), Expression::BinaryExpression(b)) => {
            a.operator == b.operator
                && match_expr(&a.left, &b.left, pat_lines, target_lines, bindings)
                && match_expr(&a.right, &b.right, pat_lines, target_lines, bindings)
        }
        (Expression::LogicalExpression(a), Expression::LogicalExpression(b)) => {
            a.operator == b.operator
                && match_expr(&a.left, &b.left, pat_lines, target_lines, bindings)
                && match_expr(&a.right, &b.right, pat_lines, target_lines, bindings)
        }
        (Expression::UnaryExpression(a), Expression::UnaryExpression(b)) => {
            a.operator == b.operator
                && match_expr(&a.argument, &b.argument, pat_lines, target_lines, bindings)
        }
        (Expression::ConditionalExpression(a), Expression::ConditionalExpression(b)) => {
            match_expr(&a.test, &b.test, pat_lines, target_lines, bindings)
                && match_expr(
                    &a.consequent,
                    &b.consequent,
                    pat_lines,
                    target_lines,
                    bindings,
                )
                && match_expr(
                    &a.alternate,
                    &b.alternate,
                    pat_lines,
                    target_lines,
                    bindings,
                )
        }
        (Expression::ObjectExpression(a), Expression::ObjectExpression(b)) => {
            a.properties.len() == b.properties.len()
                && a.properties
                    .iter()
                    .zip(b.properties.iter())
                    .all(|(pa, pb)| match (pa, pb) {
                        (
                            ObjectPropertyKind::ObjectProperty(oa),
                            ObjectPropertyKind::ObjectProperty(ob),
                        ) => {
                            oa.computed == ob.computed
                                && oa.kind == ob.kind
                                && match_prop_key(
                                    &oa.key,
                                    &ob.key,
                                    pat_lines,
                                    target_lines,
                                    bindings,
                                )
                                && match_expr(
                                    &oa.value,
                                    &ob.value,
                                    pat_lines,
                                    target_lines,
                                    bindings,
                                )
                        }
                        (
                            ObjectPropertyKind::SpreadProperty(sa),
                            ObjectPropertyKind::SpreadProperty(sb),
                        ) => match_expr(
                            &sa.argument,
                            &sb.argument,
                            pat_lines,
                            target_lines,
                            bindings,
                        ),
                        _ => false,
                    })
        }
        (Expression::ArrayExpression(a), Expression::ArrayExpression(b)) => {
            a.elements.len() == b.elements.len()
                && a.elements
                    .iter()
                    .zip(b.elements.iter())
                    .all(|(ea, eb)| match (ea, eb) {
                        (
                            ArrayExpressionElement::SpreadElement(sa),
                            ArrayExpressionElement::SpreadElement(sb),
                        ) => match_expr(
                            &sa.argument,
                            &sb.argument,
                            pat_lines,
                            target_lines,
                            bindings,
                        ),
                        (
                            ArrayExpressionElement::Elision(_),
                            ArrayExpressionElement::Elision(_),
                        ) => true,
                        (oa, ob) => match (oa.as_expression(), ob.as_expression()) {
                            (Some(xa), Some(xb)) => {
                                match_expr(xa, xb, pat_lines, target_lines, bindings)
                            }
                            _ => false,
                        },
                    })
        }
        (Expression::TemplateLiteral(a), Expression::TemplateLiteral(b)) => {
            a.quasis.len() == b.quasis.len()
                && a.expressions.len() == b.expressions.len()
                && a.quasis
                    .iter()
                    .zip(b.quasis.iter())
                    .all(|(qa, qb)| qa.value.raw == qb.value.raw)
                && a.expressions
                    .iter()
                    .zip(b.expressions.iter())
                    .all(|(ea, eb)| match_expr(ea, eb, pat_lines, target_lines, bindings))
        }
        _ => {
            let sa = pat.span();
            let sb = target.span();
            std::mem::discriminant(pat) == std::mem::discriminant(target)
                && pat_lines.slice_span(sa.start, sa.end)
                    == target_lines.slice_span(sb.start, sb.end)
        }
    }
}

fn match_arg(
    pat: &Argument<'_>,
    target: &Argument<'_>,
    pat_lines: &LineIndex<'_>,
    target_lines: &LineIndex<'_>,
    bindings: &mut BTreeMap<String, String>,
) -> bool {
    match (pat, target) {
        (Argument::SpreadElement(a), Argument::SpreadElement(b)) => {
            match_expr(&a.argument, &b.argument, pat_lines, target_lines, bindings)
        }
        (oa, ob) => match (oa.as_expression(), ob.as_expression()) {
            (Some(ea), Some(eb)) => match_expr(ea, eb, pat_lines, target_lines, bindings),
            _ => false,
        },
    }
}

fn match_prop_key(
    pat: &PropertyKey<'_>,
    target: &PropertyKey<'_>,
    pat_lines: &LineIndex<'_>,
    target_lines: &LineIndex<'_>,
    bindings: &mut BTreeMap<String, String>,
) -> bool {
    match (pat, target) {
        (PropertyKey::StaticIdentifier(a), PropertyKey::StaticIdentifier(b)) => {
            if let Some(meta) = metavariable_name_of(a.name.as_str()) {
                bind_meta(bindings, meta, b.name.as_str())
            } else {
                a.name == b.name
            }
        }
        (oa, ob) => match (oa.as_expression(), ob.as_expression()) {
            (Some(ea), Some(eb)) => match_expr(ea, eb, pat_lines, target_lines, bindings),
            _ => false,
        },
    }
}

fn match_declarator(
    pat: &VariableDeclarator<'_>,
    target: &VariableDeclarator<'_>,
    pat_lines: &LineIndex<'_>,
    target_lines: &LineIndex<'_>,
    bindings: &mut BTreeMap<String, String>,
) -> bool {
    let id_ok = match (&pat.id, &target.id) {
        (BindingPattern::BindingIdentifier(pa), _) => {
            if let Some(meta) = metavariable_name_of(pa.name.as_str()) {
                let sp = target.id.span();
                bind_meta(bindings, meta, target_lines.slice_span(sp.start, sp.end))
            } else {
                matches!(&target.id, BindingPattern::BindingIdentifier(tb) if pa.name == tb.name)
            }
        }
        _ => {
            let sa = pat.id.span();
            let sb = target.id.span();
            pat_lines.slice_span(sa.start, sa.end) == target_lines.slice_span(sb.start, sb.end)
        }
    };
    if !id_ok {
        return false;
    }
    match (&pat.init, &target.init) {
        (None, None) => true,
        (Some(ea), Some(eb)) => match_expr(ea, eb, pat_lines, target_lines, bindings),
        _ => false,
    }
}

fn match_stmt(
    pat: &Statement<'_>,
    target: &Statement<'_>,
    pat_lines: &LineIndex<'_>,
    target_lines: &LineIndex<'_>,
    bindings: &mut BTreeMap<String, String>,
) -> bool {
    match (pat, target) {
        (Statement::ExpressionStatement(a), Statement::ExpressionStatement(b)) => match_expr(
            &a.expression,
            &b.expression,
            pat_lines,
            target_lines,
            bindings,
        ),
        (Statement::ReturnStatement(a), Statement::ReturnStatement(b)) => {
            match (&a.argument, &b.argument) {
                (None, None) => true,
                (Some(ea), Some(eb)) => match_expr(ea, eb, pat_lines, target_lines, bindings),
                _ => false,
            }
        }
        (Statement::ThrowStatement(a), Statement::ThrowStatement(b)) => {
            match_expr(&a.argument, &b.argument, pat_lines, target_lines, bindings)
        }
        (Statement::VariableDeclaration(a), Statement::VariableDeclaration(b)) => {
            a.kind == b.kind
                && a.declarations.len() == b.declarations.len()
                && a.declarations
                    .iter()
                    .zip(b.declarations.iter())
                    .all(|(da, db)| match_declarator(da, db, pat_lines, target_lines, bindings))
        }
        (Statement::IfStatement(a), Statement::IfStatement(b)) => {
            match_expr(&a.test, &b.test, pat_lines, target_lines, bindings)
                && match_stmt(
                    &a.consequent,
                    &b.consequent,
                    pat_lines,
                    target_lines,
                    bindings,
                )
                && match (&a.alternate, &b.alternate) {
                    (None, None) => true,
                    (Some(sa), Some(sb)) => match_stmt(sa, sb, pat_lines, target_lines, bindings),
                    _ => false,
                }
        }
        (Statement::BlockStatement(a), Statement::BlockStatement(b)) => {
            a.body.len() == b.body.len()
                && a.body
                    .iter()
                    .zip(b.body.iter())
                    .all(|(sa, sb)| match_stmt(sa, sb, pat_lines, target_lines, bindings))
        }
        _ => false,
    }
}

enum PatternRoot<'a> {
    Expr(&'a Expression<'a>),
    Stmt(&'a Statement<'a>),
}

struct SyntaxPatternVisitor<'pat, 'src> {
    file: &'src str,
    pat: PatternRoot<'pat>,
    pat_lines: &'pat LineIndex<'pat>,
    target_lines: &'src LineIndex<'src>,
    class_stack: Vec<String>,
    fn_stack: Vec<String>,
    matches: Vec<SyntaxPatternMatch>,
}

impl<'pat, 'src> SyntaxPatternVisitor<'pat, 'src> {
    fn push_match(&mut self, start: u32, end: u32, bindings: BTreeMap<String, String>) {
        let (line, column) = self.target_lines.line_col_at(start);
        let end_line = self.target_lines.line_at(end);
        self.matches.push(SyntaxPatternMatch {
            file: self.file.to_owned(),
            line,
            column,
            end_line,
            matched_text: self.target_lines.slice_span(start, end).to_owned(),
            bindings,
            enclosing_class: self.class_stack.last().cloned(),
            enclosing_function: self.fn_stack.last().cloned(),
        });
    }
}

impl<'a> Visit<'a> for SyntaxPatternVisitor<'_, '_> {
    fn visit_class(&mut self, cls: &Class<'a>) {
        let pushed = if cls.r#type == ClassType::ClassDeclaration {
            cls.id.as_ref().map(|id| id.name.as_str().to_owned())
        } else {
            None
        };
        if let Some(name) = pushed.clone() {
            self.class_stack.push(name);
        }
        walk::walk_class(self, cls);
        if pushed.is_some() {
            self.class_stack.pop();
        }
    }

    fn visit_method_definition(&mut self, m: &oxc_ast::ast::MethodDefinition<'a>) {
        let m_name = match &m.key {
            PropertyKey::StaticIdentifier(id) if !m.computed => id.name.as_str().to_owned(),
            _ => "<anonymous>".to_owned(),
        };
        self.fn_stack.push(m_name);
        walk::walk_method_definition(self, m);
        self.fn_stack.pop();
    }

    fn visit_function(&mut self, func: &Function<'a>, flags: ScopeFlags) {
        let pushed = if func.r#type == oxc_ast::ast::FunctionType::FunctionDeclaration {
            Some(
                func.id
                    .as_ref()
                    .map(|id| id.name.as_str().to_owned())
                    .unwrap_or_else(|| "<anonymous>".to_owned()),
            )
        } else {
            None
        };
        if let Some(name) = pushed.clone() {
            self.fn_stack.push(name);
        }
        walk::walk_function(self, func, flags);
        if pushed.is_some() {
            self.fn_stack.pop();
        }
    }

    fn visit_arrow_function_expression(&mut self, arrow: &ArrowFunctionExpression<'a>) {
        walk::walk_arrow_function_expression(self, arrow);
    }

    fn visit_statement(&mut self, stmt: &Statement<'a>) {
        if let PatternRoot::Stmt(pat_stmt) = self.pat {
            let mut bindings = BTreeMap::new();
            if match_stmt(
                pat_stmt,
                stmt,
                self.pat_lines,
                self.target_lines,
                &mut bindings,
            ) {
                let sp = stmt.span();
                self.push_match(sp.start, sp.end, bindings);
            }
        }
        walk::walk_statement(self, stmt);
    }

    fn visit_expression(&mut self, expr: &Expression<'a>) {
        if let PatternRoot::Expr(pat_expr) = self.pat {
            let mut bindings = BTreeMap::new();
            if match_expr(
                pat_expr,
                expr,
                self.pat_lines,
                self.target_lines,
                &mut bindings,
            ) {
                let sp = expr.span();
                self.push_match(sp.start, sp.end, bindings);
            }
        }
        walk::walk_expression(self, expr);
    }
}

pub fn search_syntax_pattern_in_source(
    file_path: &str,
    source_text: &str,
    pattern: &str,
) -> Vec<SyntaxPatternMatch> {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let rewritten = meta_token_re()
        .replace_all(trimmed, |caps: &regex::Captures<'_>| {
            format!("{META_PREFIX}{}{META_SUFFIX}", &caps[1])
        })
        .into_owned();
    let pat_lines = LineIndex::new(&rewritten);
    let pat_alloc = Allocator::default();
    let pat_parsed =
        Parser::new(&pat_alloc, &rewritten, SourceType::ts().with_module(true)).parse();
    if pat_parsed.fatal_error || pat_parsed.program.body.len() != 1 {
        return Vec::new();
    }
    let first_stmt = &pat_parsed.program.body[0];
    let pat_root = match first_stmt {
        Statement::ExpressionStatement(es) => PatternRoot::Expr(&es.expression),
        other => PatternRoot::Stmt(other),
    };

    let target_lines = LineIndex::new(source_text);
    let target_alloc = Allocator::default();
    let target_parsed =
        Parser::new(&target_alloc, source_text, source_type_for_file(file_path)).parse();

    let mut visitor = SyntaxPatternVisitor {
        file: file_path,
        pat: pat_root,
        pat_lines: &pat_lines,
        target_lines: &target_lines,
        class_stack: Vec::new(),
        fn_stack: Vec::new(),
        matches: Vec::new(),
    };
    visitor.visit_program(&target_parsed.program);
    visitor.matches
}
