//! Unified AST-grade Stage-1 / Stage-2 zero-eval, zero-Elysia, bundle portability,
//! and `pureAot` fallback verifier powered by `oxc_parser` + `oxc_ast_visit`.
//!
//! Single source of truth shared across:
//! - `crates/opsd` (`stage2_derivation_scanner`)
//! - `crates/standalone` (`app_bundle`)
//! - `packages/compiler` (`zero-eval-bundle.ts`)

use crate::span_utils::{static_folded_string, static_property_key_name, unwrap_expr};
use oxc_allocator::Allocator;
use oxc_ast::ast::{
    BindingPattern, CallExpression, ChainElement, ComputedMemberExpression, ExportAllDeclaration,
    ExportFromDeclaration, Expression, ImportDeclaration, ImportDeclarationSpecifier,
    ImportExpression, MemberExpression, NewExpression, ObjectPropertyKind, StringLiteral,
    TemplateLiteral, VariableDeclarator,
};
use oxc_ast_visit::{walk, Visit};
use oxc_parser::Parser;
use oxc_span::SourceType;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::BTreeSet;
use std::sync::OnceLock;

const GLOBAL_RECEIVERS: &[&str] = &["globalThis", "global", "window", "self"];
const DYNAMIC_FUNCTION_CTORS: &[&str] = &[
    "Function",
    "AsyncFunction",
    "GeneratorFunction",
    "AsyncGeneratorFunction",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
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

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedZeroEvalBundleSummary {
    pub runtime_imports: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZeroEvalCheckOutcome {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub violation: Option<ZeroEvalViolationCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage2_code: Option<String>,
    pub runtime_imports: Vec<String>,
}

pub fn is_allowed_runtime_builtin(specifier: &str) -> bool {
    if specifier == "bun" || specifier.starts_with("bun:") {
        return true;
    }
    let has_node_prefix = specifier.starts_with("node:");
    let bare = specifier.strip_prefix("node:").unwrap_or(specifier);
    if has_node_prefix && matches!(bare, "sea" | "sqlite" | "test" | "test/reporters") {
        return true;
    }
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

fn is_dynamic_fn_ctor_name(name: &str) -> bool {
    DYNAMIC_FUNCTION_CTORS.contains(&name)
}

struct ZeroEvalVisitor {
    opts: ZeroEvalVerifyOptions,
    global_aliases: BTreeSet<String>,
    eval_aliases: BTreeSet<String>,
    fn_ctor_aliases: BTreeSet<String>,
    runtime_imports: BTreeSet<String>,
    first_non_elysia: Option<ZeroEvalViolationCode>,
    elysia_seen: bool,
}

impl ZeroEvalVisitor {
    fn new(opts: ZeroEvalVerifyOptions) -> Self {
        Self {
            opts,
            global_aliases: GLOBAL_RECEIVERS.iter().map(|s| (*s).to_owned()).collect(),
            eval_aliases: BTreeSet::new(),
            fn_ctor_aliases: BTreeSet::new(),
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

    fn member_prop_name<'a>(
        expr: &'a Expression<'a>,
    ) -> Option<(&'a Expression<'a>, Cow<'a, str>)> {
        match unwrap_expr(expr) {
            Expression::StaticMemberExpression(m) => {
                Some((&m.object, Cow::Borrowed(m.property.name.as_str())))
            }
            Expression::ComputedMemberExpression(m) => {
                static_folded_string(&m.expression).map(|name| (&m.object, name))
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::StaticMemberExpression(m) => {
                    Some((&m.object, Cow::Borrowed(m.property.name.as_str())))
                }
                ChainElement::ComputedMemberExpression(m) => {
                    static_folded_string(&m.expression).map(|name| (&m.object, name))
                }
                _ => None,
            },
            _ => None,
        }
    }

    fn is_function_ref(&self, expr: &Expression<'_>) -> bool {
        match unwrap_expr(expr) {
            Expression::Identifier(id) => {
                is_dynamic_fn_ctor_name(id.name.as_str())
                    || self.fn_ctor_aliases.contains(id.name.as_str())
            }
            Expression::SequenceExpression(seq) => seq
                .expressions
                .last()
                .is_some_and(|e| self.is_function_ref(e)),
            other => {
                if let Some((obj, prop)) = Self::member_prop_name(other) {
                    if self.is_global_expr(obj) && is_dynamic_fn_ctor_name(prop.as_ref()) {
                        return true;
                    }
                    // Prototype constructor bypass: `(() => {}).constructor("...")`
                    if prop.as_ref() == "constructor"
                        && matches!(
                            unwrap_expr(obj),
                            Expression::ArrowFunctionExpression(_)
                                | Expression::FunctionExpression(_)
                        )
                    {
                        return true;
                    }
                }
                false
            }
        }
    }

    fn is_eval_ref(&self, expr: &Expression<'_>) -> bool {
        match unwrap_expr(expr) {
            Expression::Identifier(id) => {
                id.name.as_str() == "eval" || self.eval_aliases.contains(id.name.as_str())
            }
            Expression::SequenceExpression(seq) => {
                seq.expressions.last().is_some_and(|e| self.is_eval_ref(e))
            }
            other => Self::member_prop_name(other)
                .is_some_and(|(obj, prop)| self.is_global_expr(obj) && prop.as_ref() == "eval"),
        }
    }

    fn is_import_meta_require(&self, expr: &Expression<'_>) -> bool {
        Self::member_prop_name(expr).is_some_and(|(obj, prop)| {
            prop.as_ref() == "require" && matches!(unwrap_expr(obj), Expression::ImportMeta(_))
        })
    }

    fn is_reflect_method(&self, expr: &Expression<'_>, method: &str) -> bool {
        Self::member_prop_name(expr).is_some_and(|(obj, prop)| {
            prop.as_ref() == method
                && (matches!(unwrap_expr(obj), Expression::Identifier(id) if id.name.as_str() == "Reflect")
                    || Self::member_prop_name(obj).is_some_and(|(g, r)| {
                        self.is_global_expr(g) && r.as_ref() == "Reflect"
                    }))
        })
    }

    fn is_timer_string_eval_call(
        &self,
        callee: &Expression<'_>,
        call: &CallExpression<'_>,
    ) -> bool {
        let is_timer = match unwrap_expr(callee) {
            Expression::Identifier(id) => {
                matches!(id.name.as_str(), "setTimeout" | "setInterval")
            }
            other => Self::member_prop_name(other).is_some_and(|(obj, prop)| {
                self.is_global_expr(obj) && matches!(prop.as_ref(), "setTimeout" | "setInterval")
            }),
        };
        if !is_timer {
            return false;
        }
        call.arguments
            .first()
            .and_then(|a| a.as_expression())
            .is_some_and(|arg| {
                static_folded_string(arg).is_some()
                    || matches!(
                        unwrap_expr(arg),
                        Expression::StringLiteral(_) | Expression::TemplateLiteral(_)
                    )
            })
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
        if let Some(first) = args.first().and_then(|a| a.as_expression()) {
            if let Some(spec) = static_folded_string(first) {
                self.inspect_specifier(spec.as_ref());
                return;
            }
        }
        if self.opts.require_self_contained {
            self.record_violation(ZeroEvalViolationCode::ExternalPackageImport);
        }
    }

    fn check_computed_global_member(&mut self, m: &ComputedMemberExpression<'_>) {
        if !self.is_global_expr(&m.object) {
            return;
        }
        match static_folded_string(&m.expression).as_deref() {
            Some("eval") => self.record_violation(ZeroEvalViolationCode::DirectEvalCall),
            Some(name) if is_dynamic_fn_ctor_name(name) => {
                self.record_violation(ZeroEvalViolationCode::DynamicFunctionConstructor)
            }
            _ => {}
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
        let all_specs_type_only = decl.specifiers.as_ref().is_some_and(|specs| {
            !specs.is_empty()
                && specs.iter().all(|s| {
                    matches!(
                        s,
                        ImportDeclarationSpecifier::ImportSpecifier(is) if is.import_kind.is_type()
                    )
                })
        });
        if !decl.import_kind.is_type() && !all_specs_type_only {
            if let Some(s) = decl.source.value.as_str() {
                self.inspect_specifier(s);
            } else if self.opts.require_self_contained {
                self.record_violation(ZeroEvalViolationCode::ExternalPackageImport);
            }
        }
        walk::walk_import_declaration(self, decl);
    }

    fn visit_export_from_declaration(&mut self, decl: &ExportFromDeclaration<'a>) {
        let all_specs_type_only =
            !decl.specifiers.is_empty() && decl.specifiers.iter().all(|s| s.export_kind.is_type());
        if !decl.export_kind.is_type() && !all_specs_type_only {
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
                            let key = static_property_key_name(&prop.key, prop.computed);
                            match key.as_deref() {
                                Some("eval") => {
                                    if let BindingPattern::BindingIdentifier(local) = &prop.value {
                                        self.eval_aliases.insert(local.name.as_str().to_owned());
                                    }
                                    self.record_violation(ZeroEvalViolationCode::DirectEvalCall);
                                }
                                Some(name) if is_dynamic_fn_ctor_name(name) => {
                                    if let BindingPattern::BindingIdentifier(local) = &prop.value {
                                        self.fn_ctor_aliases.insert(local.name.as_str().to_owned());
                                    }
                                    self.record_violation(
                                        ZeroEvalViolationCode::DynamicFunctionConstructor,
                                    );
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
            } else if self.opts.disallow_eval {
                if let BindingPattern::BindingIdentifier(id) = &decl.id {
                    if self.is_eval_ref(init) {
                        self.eval_aliases.insert(id.name.as_str().to_owned());
                        self.record_violation(ZeroEvalViolationCode::DirectEvalCall);
                    } else if self.is_function_ref(init) {
                        self.fn_ctor_aliases.insert(id.name.as_str().to_owned());
                        self.record_violation(ZeroEvalViolationCode::DynamicFunctionConstructor);
                    }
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
            } else if self.is_eval_ref(callee) || self.is_timer_string_eval_call(callee, call) {
                self.record_violation(ZeroEvalViolationCode::DirectEvalCall);
            } else if self.is_reflect_method(callee, "construct")
                && call
                    .arguments
                    .first()
                    .and_then(|a| a.as_expression())
                    .is_some_and(|e| self.is_function_ref(e))
            {
                self.record_violation(ZeroEvalViolationCode::DynamicFunctionConstructor);
            } else if self.is_reflect_method(callee, "apply")
                && call
                    .arguments
                    .first()
                    .and_then(|a| a.as_expression())
                    .is_some_and(|e| self.is_eval_ref(e))
            {
                self.record_violation(ZeroEvalViolationCode::DirectEvalCall);
            }
        }

        if self.opts.disallow_native_addons {
            let is_dlopen = match callee {
                Expression::Identifier(id) => id.name.as_str() == "dlopen",
                other => {
                    Self::member_prop_name(other).is_some_and(|(_, prop)| prop.as_ref() == "dlopen")
                }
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
                        name if is_dynamic_fn_ctor_name(name) => {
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

pub fn verify_self_contained_zero_eval_program(
    program: &oxc_ast::ast::Program<'_>,
    opts: &ZeroEvalVerifyOptions,
) -> Result<VerifiedZeroEvalBundleSummary, ZeroEvalViolationCode> {
    let mut visitor = ZeroEvalVisitor::new(*opts);
    visitor.visit_program(program);
    visitor.finish()
}

pub fn verify_self_contained_zero_eval_bundle(
    source: &str,
    opts: &ZeroEvalVerifyOptions,
) -> Result<VerifiedZeroEvalBundleSummary, ZeroEvalViolationCode> {
    let allocator = Allocator::default();
    let source_type = SourceType::tsx().with_module(true);
    let parsed = Parser::new(&allocator, source, source_type).parse();
    if parsed.fatal_error || !parsed.diagnostics.is_empty() {
        let ts_only = Parser::new(&allocator, source, SourceType::ts().with_module(true)).parse();
        if ts_only.fatal_error || !ts_only.diagnostics.is_empty() {
            return Err(ZeroEvalViolationCode::DirectEvalCall);
        }
        return verify_self_contained_zero_eval_program(&ts_only.program, opts);
    }
    verify_self_contained_zero_eval_program(&parsed.program, opts)
}

pub fn verify_zero_eval_and_zero_elysia_bundle_source(source: &str) -> Result<(), &'static str> {
    verify_self_contained_zero_eval_bundle(source, &ZeroEvalVerifyOptions::default())
        .map(|_| ())
        .map_err(ZeroEvalViolationCode::stage2_error_code)
}

pub fn evaluate_zero_eval_dto(source: &str, opts: &ZeroEvalVerifyOptions) -> ZeroEvalCheckOutcome {
    match verify_self_contained_zero_eval_bundle(source, opts) {
        Ok(summary) => ZeroEvalCheckOutcome {
            ok: true,
            violation: None,
            stage2_code: None,
            runtime_imports: summary.runtime_imports,
        },
        Err(code) => ZeroEvalCheckOutcome {
            ok: false,
            violation: Some(code),
            stage2_code: Some(code.stage2_error_code().to_owned()),
            runtime_imports: Vec::new(),
        },
    }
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
            let Some(key_name) = static_property_key_name(&prop.key, prop.computed) else {
                continue;
            };
            if matches!(
                key_name.as_str(),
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
            if matches!(key_name.as_str(), "responses" | "sse") {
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

/// Checks whether a generated `application.ts` artifact retains non-AOT schema fallbacks.
pub fn generated_application_has_aot_fallbacks_ast(app_ts_source: &str) -> bool {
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

fn non_portable_parser_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?:libpg-query[\\/]wasm(?:[\\/]|$)|libpg-query\.wasm)")
            .expect("valid parser portability regex")
    })
}

fn non_portable_host_nm_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^(?:\/(?:Users|home|private\/tmp|tmp|var\/folders|opt|srv|root)\/|[A-Za-z]:\\)[^\n]*[\\/]node_modules[\\/]",
        )
        .expect("valid host node_modules regex")
    })
}

struct PortabilityVisitor<'b> {
    host_prefixes: &'b [String],
    error: Option<String>,
    label: &'b str,
}

impl<'b> PortabilityVisitor<'b> {
    fn check_literal(&mut self, text: &str) {
        if self.error.is_some() {
            return;
        }
        if let Some(m) = non_portable_parser_re().find(text) {
            self.error = Some(format!(
                "Bundle '{}' embeds non-portable SQL parser asset reference '{}'.",
                self.label,
                m.as_str()
            ));
            return;
        }
        for prefix in self.host_prefixes {
            if text.contains(prefix.as_str()) {
                self.error = Some(format!(
                    "Bundle '{}' embeds non-portable build-host node_modules path '{prefix}'.",
                    self.label
                ));
                return;
            }
        }
        if text.starts_with("/home/runner/work/") {
            self.error = Some(format!(
                "Bundle '{}' embeds non-portable CI build path '/home/runner/work/'.",
                self.label
            ));
            return;
        }
        if non_portable_host_nm_re().is_match(text) {
            self.error = Some(format!(
                "Bundle '{}' embeds non-portable build-host node_modules path.",
                self.label
            ));
        }
    }
}

impl<'a> Visit<'a> for PortabilityVisitor<'_> {
    fn visit_string_literal(&mut self, lit: &StringLiteral<'a>) {
        if let Some(s) = lit.value.as_str() {
            self.check_literal(s);
        }
    }

    fn visit_template_literal(&mut self, tmpl: &TemplateLiteral<'a>) {
        for q in &tmpl.quasis {
            let s = q
                .value
                .cooked
                .as_ref()
                .and_then(|c| c.as_str())
                .unwrap_or_else(|| q.value.raw.as_str());
            self.check_literal(s);
        }
        walk::walk_template_literal(self, tmpl);
    }
}

/// AST-grade bundle portability check inspecting emitted string/template literals while ignoring comments.
pub fn check_portable_bundle_ast(
    source: &str,
    label: &str,
    host_prefixes: &[String],
) -> Result<(), String> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::ts().with_module(true)).parse();
    let mut visitor = PortabilityVisitor {
        host_prefixes,
        error: None,
        label,
    };
    visitor.visit_program(&parsed.program);
    match visitor.error {
        Some(err) => Err(err),
        None => Ok(()),
    }
}
