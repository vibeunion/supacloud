//! AST-grade Stage-2 zero-eval, zero-Elysia, and `pureAot` fallback verifier powered by
//! `oxc_parser` + `oxc_ast_visit` (`#![forbid(unsafe_code)]`).
//!
//! Replaces hand-rolled regex/lexical masking with full ECMAScript + TypeScript AST traversal
//! so `bundle/index.js` and type-preserving `bundle/index.aot.ts` are verified fail-closed.

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    BindingPattern, CallExpression, ComputedMemberExpression, ExportAllDeclaration,
    ExportFromDeclaration, Expression, ImportDeclaration, ImportExpression, MemberExpression,
    NewExpression, ObjectPropertyKind, PropertyKey, VariableDeclarator,
};
use oxc_ast_visit::{walk, Visit};
use oxc_parser::Parser;
use oxc_span::SourceType;
use std::collections::BTreeSet;

const GLOBAL_RECEIVERS: &[&str] = &["globalThis", "global", "window", "self"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZeroEvalViolationCode {
    DynamicFunctionConstructor,
    DirectEvalCall,
    VmCodegenImport,
    DynamicImport,
    NativeAddonLoad,
    ExternalPackageImport,
    ElysiaRuntimeAdapter,
}

impl ZeroEvalViolationCode {
    #[allow(dead_code)]
    pub fn as_ts_code(self) -> &'static str {
        match self {
            Self::DynamicFunctionConstructor => "DYNAMIC_FUNCTION_CONSTRUCTOR",
            Self::DirectEvalCall => "DIRECT_EVAL_CALL",
            Self::VmCodegenImport => "VM_CODEGEN_IMPORT",
            Self::DynamicImport => "DYNAMIC_IMPORT",
            Self::NativeAddonLoad => "NATIVE_ADDON_LOAD",
            Self::ExternalPackageImport => "EXTERNAL_PACKAGE_IMPORT",
            Self::ElysiaRuntimeAdapter => "ELYSIA_RUNTIME_ADAPTER",
        }
    }

    pub fn stage2_error_code(self) -> &'static str {
        match self {
            Self::ElysiaRuntimeAdapter => "APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN",
            _ => "APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ZeroEvalVerifyOptions {
    pub disallow_eval: bool,
    pub disallow_dynamic_import: bool,
    pub disallow_native_addons: bool,
    pub require_self_contained: bool,
    pub disallow_elysia_adapter: bool,
}

impl Default for ZeroEvalVerifyOptions {
    fn default() -> Self {
        Self {
            disallow_eval: true,
            disallow_dynamic_import: true,
            disallow_native_addons: true,
            require_self_contained: true,
            disallow_elysia_adapter: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedZeroEvalBundleSummary {
    pub runtime_imports: Vec<String>,
}

pub fn is_allowed_runtime_builtin(specifier: &str) -> bool {
    if specifier == "bun" || specifier.starts_with("bun:") {
        return true;
    }
    let bare = specifier.strip_prefix("node:").unwrap_or(specifier);
    matches!(
        bare,
        "assert"
            | "assert/strict"
            | "async_hooks"
            | "buffer"
            | "child_process"
            | "cluster"
            | "console"
            | "constants"
            | "crypto"
            | "dgram"
            | "diagnostics_channel"
            | "dns"
            | "dns/promises"
            | "domain"
            | "events"
            | "fs"
            | "fs/promises"
            | "http"
            | "http2"
            | "https"
            | "inspector"
            | "inspector/promises"
            | "module"
            | "net"
            | "os"
            | "path"
            | "path/posix"
            | "path/win32"
            | "perf_hooks"
            | "process"
            | "punycode"
            | "querystring"
            | "readline"
            | "readline/promises"
            | "repl"
            | "stream"
            | "stream/consumers"
            | "stream/promises"
            | "stream/web"
            | "string_decoder"
            | "sys"
            | "test"
            | "timers"
            | "timers/promises"
            | "tls"
            | "trace_events"
            | "tty"
            | "url"
            | "util"
            | "util/types"
            | "v8"
            | "wasi"
            | "worker_threads"
            | "zlib"
    )
}

fn unwrap_expr<'a>(mut expr: &'a Expression<'a>) -> &'a Expression<'a> {
    loop {
        match expr {
            Expression::ParenthesizedExpression(p) => expr = &p.expression,
            Expression::TSAsExpression(a) => expr = &a.expression,
            Expression::TSSatisfiesExpression(s) => expr = &s.expression,
            Expression::TSNonNullExpression(n) => expr = &n.expression,
            Expression::ChainExpression(c) => match &c.expression {
                oxc_ast::ast::ChainElement::TSNonNullExpression(n) => expr = &n.expression,
                _ => return expr,
            },
            _ => return expr,
        }
    }
}

fn static_string_value<'a>(expr: &'a Expression<'a>) -> Option<&'a str> {
    match unwrap_expr(expr) {
        Expression::StringLiteral(s) => s.value.as_str(),
        Expression::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => {
            t.quasis[0].value.cooked.as_ref().and_then(|c| c.as_str())
        }
        _ => None,
    }
}

fn static_property_key_name<'a>(key: &'a PropertyKey<'a>) -> Option<&'a str> {
    match key {
        PropertyKey::StaticIdentifier(id) => Some(id.name.as_str()),
        PropertyKey::StringLiteral(s) => s.value.as_str(),
        PropertyKey::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => {
            t.quasis[0].value.cooked.as_ref().and_then(|c| c.as_str())
        }
        _ => None,
    }
}

fn is_vm_specifier(spec: &str) -> bool {
    let lower = spec.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "vm" | "node:vm" | "vm/promises" | "node:vm/promises"
    )
}

fn is_native_addon_specifier(spec: &str) -> bool {
    let lower = spec.to_ascii_lowercase();
    lower == "bun:ffi"
        || lower.ends_with(".node")
        || lower.contains(".node?")
        || lower.contains(".node#")
}

struct ZeroEvalVisitor {
    opts: ZeroEvalVerifyOptions,
    global_aliases: BTreeSet<String>,
    runtime_imports: BTreeSet<String>,
    first_non_elysia: Option<ZeroEvalViolationCode>,
    elysia_seen: bool,
}

impl ZeroEvalVisitor {
    fn new(opts: ZeroEvalVerifyOptions) -> Self {
        Self {
            opts,
            global_aliases: GLOBAL_RECEIVERS.iter().map(|s| (*s).to_owned()).collect(),
            runtime_imports: BTreeSet::new(),
            first_non_elysia: None,
            elysia_seen: false,
        }
    }

    fn record_violation(&mut self, code: ZeroEvalViolationCode) {
        if code == ZeroEvalViolationCode::ElysiaRuntimeAdapter {
            self.elysia_seen = true;
        } else if self.first_non_elysia.is_none() {
            self.first_non_elysia = Some(code);
        }
    }

    fn is_global_expr(&self, expr: &Expression<'_>) -> bool {
        matches!(
            unwrap_expr(expr),
            Expression::Identifier(id) if self.global_aliases.contains(id.name.as_str())
        )
    }

    fn is_function_ref(&self, expr: &Expression<'_>) -> bool {
        match unwrap_expr(expr) {
            Expression::Identifier(id) => id.name.as_str() == "Function",
            Expression::SequenceExpression(seq) => seq
                .expressions
                .last()
                .is_some_and(|e| self.is_function_ref(e)),
            Expression::StaticMemberExpression(m) => {
                self.is_global_expr(&m.object) && m.property.name.as_str() == "Function"
            }
            Expression::ComputedMemberExpression(m) => {
                self.is_global_expr(&m.object)
                    && static_string_value(&m.expression) == Some("Function")
            }
            Expression::ChainExpression(c) => match &c.expression {
                oxc_ast::ast::ChainElement::StaticMemberExpression(m) => {
                    self.is_global_expr(&m.object) && m.property.name.as_str() == "Function"
                }
                oxc_ast::ast::ChainElement::ComputedMemberExpression(m) => {
                    self.is_global_expr(&m.object)
                        && static_string_value(&m.expression) == Some("Function")
                }
                _ => false,
            },
            _ => false,
        }
    }

    fn is_eval_ref(&self, expr: &Expression<'_>) -> bool {
        match unwrap_expr(expr) {
            Expression::Identifier(id) => id.name.as_str() == "eval",
            Expression::SequenceExpression(seq) => {
                seq.expressions.last().is_some_and(|e| self.is_eval_ref(e))
            }
            Expression::StaticMemberExpression(m) => {
                self.is_global_expr(&m.object) && m.property.name.as_str() == "eval"
            }
            Expression::ComputedMemberExpression(m) => {
                self.is_global_expr(&m.object) && static_string_value(&m.expression) == Some("eval")
            }
            Expression::ChainExpression(c) => match &c.expression {
                oxc_ast::ast::ChainElement::StaticMemberExpression(m) => {
                    self.is_global_expr(&m.object) && m.property.name.as_str() == "eval"
                }
                oxc_ast::ast::ChainElement::ComputedMemberExpression(m) => {
                    self.is_global_expr(&m.object)
                        && static_string_value(&m.expression) == Some("eval")
                }
                _ => false,
            },
            _ => false,
        }
    }

    fn is_import_meta_require(&self, expr: &Expression<'_>) -> bool {
        match unwrap_expr(expr) {
            Expression::StaticMemberExpression(m) if m.property.name.as_str() == "require" => {
                matches!(unwrap_expr(&m.object), Expression::ImportMeta(_))
            }
            _ => false,
        }
    }

    fn is_reflect_construct(&self, expr: &Expression<'_>) -> bool {
        match unwrap_expr(expr) {
            Expression::StaticMemberExpression(m) => {
                m.property.name.as_str() == "construct"
                    && matches!(unwrap_expr(&m.object), Expression::Identifier(id) if id.name.as_str() == "Reflect")
            }
            Expression::ComputedMemberExpression(m) => {
                static_string_value(&m.expression) == Some("construct")
                    && matches!(unwrap_expr(&m.object), Expression::Identifier(id) if id.name.as_str() == "Reflect")
            }
            _ => false,
        }
    }

    fn inspect_specifier(&mut self, spec: &str) {
        if spec.is_empty() {
            return;
        }
        if self.opts.disallow_native_addons && is_native_addon_specifier(spec) {
            self.record_violation(ZeroEvalViolationCode::NativeAddonLoad);
            return;
        }
        if self.opts.disallow_eval && is_vm_specifier(spec) {
            self.record_violation(ZeroEvalViolationCode::VmCodegenImport);
            return;
        }
        if is_allowed_runtime_builtin(spec) {
            self.runtime_imports.insert(spec.to_owned());
            return;
        }
        if self.opts.require_self_contained {
            self.record_violation(ZeroEvalViolationCode::ExternalPackageImport);
        }
    }

    fn inspect_require_call(&mut self, args: &[oxc_ast::ast::Argument<'_>]) {
        if let Some(first) = args.first() {
            if let Some(expr) = first.as_expression() {
                if let Some(spec) = static_string_value(expr) {
                    self.inspect_specifier(spec);
                    return;
                }
            }
        }
        if self.opts.require_self_contained {
            self.record_violation(ZeroEvalViolationCode::ExternalPackageImport);
        }
    }

    fn finish(self) -> Result<VerifiedZeroEvalBundleSummary, ZeroEvalViolationCode> {
        if let Some(code) = self.first_non_elysia {
            return Err(code);
        }
        if self.elysia_seen && self.opts.disallow_elysia_adapter {
            return Err(ZeroEvalViolationCode::ElysiaRuntimeAdapter);
        }
        Ok(VerifiedZeroEvalBundleSummary {
            runtime_imports: self.runtime_imports.into_iter().collect(),
        })
    }
}

impl<'a> Visit<'a> for ZeroEvalVisitor {
    fn visit_import_declaration(&mut self, decl: &ImportDeclaration<'a>) {
        if !decl.import_kind.is_type() {
            if let Some(s) = decl.source.value.as_str() {
                self.inspect_specifier(s);
            } else if self.opts.require_self_contained {
                self.record_violation(ZeroEvalViolationCode::ExternalPackageImport);
            }
        }
        walk::walk_import_declaration(self, decl);
    }

    fn visit_export_from_declaration(&mut self, decl: &ExportFromDeclaration<'a>) {
        if !decl.export_kind.is_type() {
            if let Some(s) = decl.source.value.as_str() {
                self.inspect_specifier(s);
            } else if self.opts.require_self_contained {
                self.record_violation(ZeroEvalViolationCode::ExternalPackageImport);
            }
        }
        walk::walk_export_from_declaration(self, decl);
    }

    fn visit_export_all_declaration(&mut self, decl: &ExportAllDeclaration<'a>) {
        if !decl.export_kind.is_type() {
            if let Some(s) = decl.source.value.as_str() {
                self.inspect_specifier(s);
            } else if self.opts.require_self_contained {
                self.record_violation(ZeroEvalViolationCode::ExternalPackageImport);
            }
        }
        walk::walk_export_all_declaration(self, decl);
    }

    fn visit_import_expression(&mut self, expr: &ImportExpression<'a>) {
        if self.opts.disallow_dynamic_import {
            self.record_violation(ZeroEvalViolationCode::DynamicImport);
        }
        walk::walk_import_expression(self, expr);
    }

    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
        if let Some(ref init) = decl.init {
            if self.is_global_expr(init) {
                match &decl.id {
                    BindingPattern::BindingIdentifier(id) => {
                        self.global_aliases.insert(id.name.as_str().to_owned());
                    }
                    BindingPattern::ObjectPattern(obj) if self.opts.disallow_eval => {
                        for prop in &obj.properties {
                            match static_property_key_name(&prop.key) {
                                Some("eval") => {
                                    self.record_violation(ZeroEvalViolationCode::DirectEvalCall)
                                }
                                Some("Function") => self.record_violation(
                                    ZeroEvalViolationCode::DynamicFunctionConstructor,
                                ),
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        walk::walk_variable_declarator(self, decl);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let callee = unwrap_expr(&call.callee);
        if self.opts.disallow_eval {
            if self.is_function_ref(callee) {
                self.record_violation(ZeroEvalViolationCode::DynamicFunctionConstructor);
            } else if self.is_eval_ref(callee) {
                self.record_violation(ZeroEvalViolationCode::DirectEvalCall);
            } else if self.is_reflect_construct(callee)
                && call
                    .arguments
                    .first()
                    .and_then(|a| a.as_expression())
                    .is_some_and(|e| self.is_function_ref(e))
            {
                self.record_violation(ZeroEvalViolationCode::DynamicFunctionConstructor);
            }
        }

        if self.opts.disallow_native_addons {
            let is_dlopen = match callee {
                Expression::Identifier(id) => id.name.as_str() == "dlopen",
                Expression::StaticMemberExpression(m) => m.property.name.as_str() == "dlopen",
                Expression::ComputedMemberExpression(m) => {
                    static_string_value(&m.expression) == Some("dlopen")
                }
                _ => false,
            };
            if is_dlopen {
                self.record_violation(ZeroEvalViolationCode::NativeAddonLoad);
            }
        }

        let is_req = matches!(
            callee,
            Expression::Identifier(id) if matches!(id.name.as_str(), "require" | "__require")
        ) || self.is_import_meta_require(callee);
        if is_req {
            self.inspect_require_call(&call.arguments);
        }

        walk::walk_call_expression(self, call);
    }

    fn visit_new_expression(&mut self, expr: &NewExpression<'a>) {
        if self.opts.disallow_eval && self.is_function_ref(&expr.callee) {
            self.record_violation(ZeroEvalViolationCode::DynamicFunctionConstructor);
        }
        walk::walk_new_expression(self, expr);
    }

    fn visit_member_expression(&mut self, expr: &MemberExpression<'a>) {
        if self.opts.disallow_eval {
            match expr {
                MemberExpression::StaticMemberExpression(m) if self.is_global_expr(&m.object) => {
                    match m.property.name.as_str() {
                        "eval" => self.record_violation(ZeroEvalViolationCode::DirectEvalCall),
                        "Function" => {
                            self.record_violation(ZeroEvalViolationCode::DynamicFunctionConstructor)
                        }
                        _ => {}
                    }
                }
                MemberExpression::ComputedMemberExpression(m) => {
                    self.check_computed_global_member(m);
                }
                _ => {}
            }
        }
        walk::walk_member_expression(self, expr);
    }

    fn visit_identifier_reference(&mut self, ident: &oxc_ast::ast::IdentifierReference<'a>) {
        if self.opts.disallow_elysia_adapter && ident.name.as_str() == "ElysiaAdapter" {
            self.record_violation(ZeroEvalViolationCode::ElysiaRuntimeAdapter);
        }
        walk::walk_identifier_reference(self, ident);
    }

    fn visit_binding_identifier(&mut self, ident: &oxc_ast::ast::BindingIdentifier<'a>) {
        if self.opts.disallow_elysia_adapter && ident.name.as_str() == "ElysiaAdapter" {
            self.record_violation(ZeroEvalViolationCode::ElysiaRuntimeAdapter);
        }
        walk::walk_binding_identifier(self, ident);
    }
}

impl ZeroEvalVisitor {
    fn check_computed_global_member(&mut self, m: &ComputedMemberExpression<'_>) {
        if !self.is_global_expr(&m.object) {
            return;
        }
        match static_string_value(&m.expression) {
            Some("eval") => self.record_violation(ZeroEvalViolationCode::DirectEvalCall),
            Some("Function") => {
                self.record_violation(ZeroEvalViolationCode::DynamicFunctionConstructor)
            }
            _ => {}
        }
    }
}

pub fn verify_self_contained_zero_eval_bundle(
    source: &str,
    opts: &ZeroEvalVerifyOptions,
) -> Result<VerifiedZeroEvalBundleSummary, ZeroEvalViolationCode> {
    let allocator = Allocator::default();
    let source_type = SourceType::ts().with_module(true);
    let parsed = Parser::new(&allocator, source, source_type).parse();
    if parsed.fatal_error || !parsed.diagnostics.is_empty() {
        return Err(ZeroEvalViolationCode::DirectEvalCall);
    }
    let mut visitor = ZeroEvalVisitor::new(*opts);
    visitor.visit_program(&parsed.program);
    visitor.finish()
}

fn is_allowed_non_fallback_ident(ident: &str) -> bool {
    matches!(ident, "true" | "false" | "Record" | "unknown" | "undefined")
        || ident.starts_with("__aot")
}

struct FallbackCheckVisitor {
    found_fallback: bool,
}

impl<'a> Visit<'a> for FallbackCheckVisitor {
    fn visit_object_expression(&mut self, obj: &oxc_ast::ast::ObjectExpression<'a>) {
        if self.found_fallback {
            return;
        }
        for prop_kind in &obj.properties {
            let ObjectPropertyKind::ObjectProperty(prop) = prop_kind else {
                continue;
            };
            let Some(key_name) = static_property_key_name(&prop.key) else {
                continue;
            };
            if matches!(
                key_name,
                "body"
                    | "params"
                    | "query"
                    | "headers"
                    | "cookie"
                    | "response"
                    | "ndjson"
                    | "sse"
                    | "input"
                    | "output"
            ) {
                if let Expression::Identifier(id) = unwrap_expr(&prop.value) {
                    if !is_allowed_non_fallback_ident(id.name.as_str()) {
                        self.found_fallback = true;
                        return;
                    }
                }
            }
            if matches!(key_name, "responses" | "sse") {
                if let Expression::ObjectExpression(map_obj) = unwrap_expr(&prop.value) {
                    for inner in &map_obj.properties {
                        if let ObjectPropertyKind::ObjectProperty(ip) = inner {
                            if let Expression::Identifier(id) = unwrap_expr(&ip.value) {
                                if !is_allowed_non_fallback_ident(id.name.as_str()) {
                                    self.found_fallback = true;
                                    return;
                                }
                            }
                        }
                    }
                }
            }
        }
        walk::walk_object_expression(self, obj);
    }
}

pub(crate) fn generated_application_has_aot_fallbacks_ast(app_ts_source: &str) -> bool {
    let start_marker = "export function createCompiledModules()";
    let end_marker = "export async function initializeApplication";
    let slice = match app_ts_source.find(start_marker) {
        Some(start) => {
            let tail = &app_ts_source[start..];
            match tail.find(end_marker) {
                Some(end) => &tail[..end],
                None => tail,
            }
        }
        None => app_ts_source,
    };
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, slice, SourceType::ts().with_module(true)).parse();
    if parsed.fatal_error || !parsed.diagnostics.is_empty() {
        return true;
    }
    let mut visitor = FallbackCheckVisitor {
        found_fallback: false,
    };
    visitor.visit_program(&parsed.program);
    visitor.found_fallback
}

#[cfg(test)]
mod tests {
    use crate::stage2_derivation::verify_zero_eval_and_zero_elysia_js;
    use serde_json::Value;

    #[test]
    fn stage2_zero_eval_verifier_conforms_to_shared_golden_vectors() {
        let raw = include_str!("../../contracts/contracts/zero-eval-bundle.vectors.json");
        let doc: Value = serde_json::from_str(raw).expect("valid zero-eval-bundle.vectors.json");
        for case in doc["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let code = case["code"].as_str().expect("code string");
            let expected = case["expected"].as_str().expect("expected outcome");
            let actual = match verify_zero_eval_and_zero_elysia_js(code) {
                Ok(()) => "ok",
                Err(ref e) if e == "APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN" => "reject_elysia",
                Err(_) => "reject_zero_eval",
            };
            assert_eq!(actual, expected, "zero-eval vector '{name}' mismatch");
        }
    }
}
