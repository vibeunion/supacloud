//! Oxc AST AOT compatibility & JSC monomorphic shape scanners:
//! - `SC4108`: external value-import extractor (`extract_value_import_refs`)
//! - `SC4253`: legacy non-AOT package & CommonJS syntax scanner (`scan_legacy_aot_and_cjs_ast`)
//! - `SC4254`: JSC Hidden-Class / Structure-ID monomorphic shape scanner (`scan_monomorphic_shapes_ast`)

use crate::span_utils::{
    source_type_for_file, static_string_value, unwrap_expr, LineIndex,
};
use oxc_allocator::Allocator;
use oxc_ast::ast::{
    ArrowFunctionExpression, AssignmentExpression, AssignmentTarget, CallExpression, ChainElement,
    ExportAllDeclaration, ExportFromDeclaration, Expression, Function, ImportDeclaration,
    ImportDeclarationSpecifier, MemberExpression, ModuleExportName, ObjectExpression,
    ObjectPropertyKind, Program, PropertyKey, PropertyKind, ReturnStatement, UnaryExpression,
    UnaryOperator,
};
use oxc_ast_visit::{walk, Visit};
use oxc_parser::Parser;
use oxc_syntax::scope::ScopeFlags;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValueImportRef {
    pub specifier: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyAotPackageAutofix {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_identifier: Option<String>,
    pub specifier: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyAotViolation {
    pub file: String,
    pub line: u32,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub specifier: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replacement: Option<String>,
    pub message: String,
    pub suggestion: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub autofix: Option<LegacyAotPackageAutofix>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LegacyAotScanOptions {
    pub allow_packages: Vec<String>,
    pub extra_packages: BTreeMap<String, String>,
    pub forbid_cjs_syntax: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonomorphicShapeViolation {
    pub file: String,
    pub line: u32,
    pub kind: String,
    pub message: String,
    pub suggestion: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canonical_keys: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_keys: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pure_values: Option<bool>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MonomorphicShapeScanOptions {
    pub check_delete_operator: bool,
    pub check_return_field_order: bool,
}

impl Default for MonomorphicShapeScanOptions {
    fn default() -> Self {
        Self {
            check_delete_operator: true,
            check_return_field_order: true,
        }
    }
}

struct BuiltinLegacySpec {
    package_name: &'static str,
    replacement: &'static str,
    suggestion: &'static str,
    autofix_kind: Option<&'static str>,
}

const BUILTIN_LEGACY_AOT_PACKAGES: &[BuiltinLegacySpec] = &[
    BuiltinLegacySpec {
        package_name: "bcrypt",
        replacement: "Bun.password",
        suggestion: "Replace native C++ addon `bcrypt` with built-in `Bun.password.hash()` / `Bun.password.verify()`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "bcryptjs",
        replacement: "Bun.password",
        suggestion: "Replace slow CJS `bcryptjs` with built-in `Bun.password.hash()` / `Bun.password.verify()`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "argon2",
        replacement: "Bun.password",
        suggestion: "Replace native C++ addon `argon2` with built-in `Bun.password.hash(pw, { algorithm: 'argon2id' })`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "jsonwebtoken",
        replacement: "jose",
        suggestion: "Replace legacy CJS `jsonwebtoken` with Pure-ESM WebCrypto `jose` (`SignJWT` / `jwtVerify`).",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "uuid",
        replacement: "crypto.randomUUID() / Bun.randomUUIDv7()",
        suggestion: "Replace `uuid` with native `crypto.randomUUID()` or `Bun.randomUUIDv7()`.",
        autofix_kind: Some("uuid-v4-to-webcrypto"),
    },
    BuiltinLegacySpec {
        package_name: "cuid",
        replacement: "crypto.randomUUID() / Bun.randomUUIDv7()",
        suggestion: "Replace legacy `cuid` with native `crypto.randomUUID()` or `Bun.randomUUIDv7()`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "axios",
        replacement: "fetch",
        suggestion: "Replace CJS-heavy `axios` with native `fetch` wrapped in governed Effect timeout/retry policies.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "got",
        replacement: "fetch",
        suggestion: "Replace `got` with native `fetch` wrapped in governed Effect timeout/retry policies.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "superagent",
        replacement: "fetch",
        suggestion: "Replace legacy CJS `superagent` with native `fetch` wrapped in governed Effect timeout/retry policies.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "node-fetch",
        replacement: "globalThis.fetch",
        suggestion: "Remove `node-fetch` polyfill and use built-in `globalThis.fetch`.",
        autofix_kind: Some("fetch-polyfill-to-globalthis"),
    },
    BuiltinLegacySpec {
        package_name: "cross-fetch",
        replacement: "globalThis.fetch",
        suggestion: "Remove `cross-fetch` polyfill and use built-in `globalThis.fetch`.",
        autofix_kind: Some("fetch-polyfill-to-globalthis"),
    },
    BuiltinLegacySpec {
        package_name: "isomorphic-fetch",
        replacement: "globalThis.fetch",
        suggestion: "Remove `isomorphic-fetch` polyfill and use built-in `globalThis.fetch`.",
        autofix_kind: Some("fetch-polyfill-to-globalthis"),
    },
    BuiltinLegacySpec {
        package_name: "dotenv",
        replacement: "envSchema / supacloud.environments.json",
        suggestion: "Remove runtime `dotenv` file loading; declare variables via `envSchema` and static environment bindings.",
        autofix_kind: Some("strip-dotenv-config"),
    },
    BuiltinLegacySpec {
        package_name: "ajv",
        replacement: "typebox",
        suggestion: "Replace `new Function`-based `ajv` with `typebox` static schemas compiled via `typebox-aot`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "joi",
        replacement: "typebox",
        suggestion: "Replace polymorphic `joi` validators with `typebox` static schemas compiled via `typebox-aot`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "yup",
        replacement: "typebox",
        suggestion: "Replace polymorphic `yup` validators with `typebox` static schemas compiled via `typebox-aot`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "lodash",
        replacement: "ES2022+ builtins / lodash-es",
        suggestion: "Replace CJS `lodash` with native ES2022+ methods or Pure-ESM `lodash-es`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "moment",
        replacement: "Intl.DateTimeFormat / date-fns",
        suggestion: "Replace legacy CJS `moment` with `Intl.DateTimeFormat`, `Temporal`, or Pure-ESM `date-fns`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "ioredis",
        replacement: "READ_CACHE_STORE_PORT / RATE_LIMIT_STORE_PORT",
        suggestion: "Use platform-governed `READ_CACHE_STORE_PORT` / `RATE_LIMIT_STORE_PORT` (`pgredis`) instead of `ioredis`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "bull",
        replacement: "@Job (PGMQ)",
        suggestion: "Use governed `@Job` handlers backed by PGMQ instead of `bull`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "bullmq",
        replacement: "@Job (PGMQ)",
        suggestion: "Use governed `@Job` handlers backed by PGMQ instead of `bullmq`.",
        autofix_kind: None,
    },
    BuiltinLegacySpec {
        package_name: "depd",
        replacement: "native console.warn / compiler @Deprecated metadata",
        suggestion: "Replace `eval`/`new Function`-based `depd` with native `console.warn` or compiler `@Deprecated` metadata.",
        autofix_kind: None,
    },
];

fn match_package_root(specifier: &str, pkg: &str) -> bool {
    specifier == pkg
        || (specifier.starts_with(pkg)
            && specifier.as_bytes().get(pkg.len()) == Some(&b'/'))
}

// --- SC4108 Value-Import Extractor ---

struct ValueImportVisitor<'src> {
    lines: &'src LineIndex<'src>,
    refs: Vec<ValueImportRef>,
}

impl<'a> Visit<'a> for ValueImportVisitor<'_> {
    fn visit_import_declaration(&mut self, decl: &ImportDeclaration<'a>) {
        if !decl.import_kind.is_type() {
            let has_value = match &decl.specifiers {
                None => true,
                Some(specs) => specs.iter().any(|s| match s {
                    ImportDeclarationSpecifier::ImportDefaultSpecifier(_)
                    | ImportDeclarationSpecifier::ImportNamespaceSpecifier(_) => true,
                    ImportDeclarationSpecifier::ImportSpecifier(is) => !is.import_kind.is_type(),
                }),
            };
            if has_value {
                if let Some(spec) = decl.source.value.as_str() {
                    self.refs.push(ValueImportRef {
                        specifier: spec.to_owned(),
                        line: self.lines.line_at(decl.span.start),
                    });
                }
            }
        }
    }

    fn visit_export_from_declaration(&mut self, decl: &ExportFromDeclaration<'a>) {
        if !decl.export_kind.is_type() {
            let has_value = decl.specifiers.is_empty()
                || decl.specifiers.iter().any(|s| !s.export_kind.is_type());
            if has_value {
                if let Some(spec) = decl.source.value.as_str() {
                    self.refs.push(ValueImportRef {
                        specifier: spec.to_owned(),
                        line: self.lines.line_at(decl.span.start),
                    });
                }
            }
        }
    }

    fn visit_export_all_declaration(&mut self, decl: &ExportAllDeclaration<'a>) {
        if !decl.export_kind.is_type() {
            if let Some(spec) = decl.source.value.as_str() {
                self.refs.push(ValueImportRef {
                    specifier: spec.to_owned(),
                    line: self.lines.line_at(decl.span.start),
                });
            }
        }
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if matches!(&call.callee, Expression::Identifier(id) if id.name.as_str() == "require")
            && call.arguments.len() == 1
        {
            if let Some(Expression::StringLiteral(s)) = call.arguments[0].as_expression() {
                if let Some(spec) = s.value.as_str() {
                    self.refs.push(ValueImportRef {
                        specifier: spec.to_owned(),
                        line: self.lines.line_at(call.span.start),
                    });
                }
            }
        }
        walk::walk_call_expression(self, call);
    }
}

pub fn extract_value_imports_from_program(
    program: &Program<'_>,
    lines: &LineIndex<'_>,
) -> Vec<ValueImportRef> {
    let mut visitor = ValueImportVisitor {
        lines,
        refs: Vec::new(),
    };
    visitor.visit_program(program);
    visitor.refs
}

pub fn extract_value_import_refs(file: &str, content: &str) -> Vec<ValueImportRef> {
    let lines = LineIndex::new(content);
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, content, source_type_for_file(file)).parse();
    extract_value_imports_from_program(&parsed.program, &lines)
}

// --- SC4253 Legacy AOT Package & CommonJS Syntax Scanner ---

#[derive(Clone)]
struct ResolvedLegacyCatalogEntry {
    package_name: String,
    replacement: String,
    suggestion: String,
    autofix_kind: Option<&'static str>,
}

struct LegacyAotVisitor<'src> {
    file: &'src str,
    lines: &'src LineIndex<'src>,
    allow_set: BTreeSet<String>,
    catalog: Vec<ResolvedLegacyCatalogEntry>,
    forbid_cjs_syntax: bool,
    module_exports_lines: BTreeSet<u32>,
    violations: Vec<LegacyAotViolation>,
}

impl<'src> LegacyAotVisitor<'src> {
    fn find_spec(&self, specifier: &str) -> Option<&ResolvedLegacyCatalogEntry> {
        for entry in &self.catalog {
            if self.allow_set.contains(&entry.package_name) || self.allow_set.contains(specifier) {
                continue;
            }
            if match_package_root(specifier, &entry.package_name) {
                return Some(entry);
            }
        }
        None
    }

    fn derive_import_autofix(
        decl: &ImportDeclaration<'_>,
        specifier: &str,
        autofix_kind: Option<&'static str>,
    ) -> Option<LegacyAotPackageAutofix> {
        let kind = autofix_kind?;
        match kind {
            "strip-dotenv-config" => {
                if decl.specifiers.is_none() && specifier == "dotenv/config" {
                    return Some(LegacyAotPackageAutofix {
                        kind: kind.to_owned(),
                        local_identifier: None,
                        specifier: specifier.to_owned(),
                    });
                }
                None
            }
            "uuid-v4-to-webcrypto" => {
                if specifier != "uuid" {
                    return None;
                }
                let specs = decl.specifiers.as_ref()?;
                if specs.len() != 1 {
                    return None;
                }
                let ImportDeclarationSpecifier::ImportSpecifier(is) = &specs[0] else {
                    return None;
                };
                if is.import_kind.is_type() {
                    return None;
                }
                let imported_name = match &is.imported {
                    ModuleExportName::IdentifierName(id) => Some(id.name.as_str()),
                    ModuleExportName::IdentifierReference(id) => Some(id.name.as_str()),
                    ModuleExportName::StringLiteral(s) => s.value.as_str(),
                };
                if imported_name != Some("v4") {
                    return None;
                }
                Some(LegacyAotPackageAutofix {
                    kind: kind.to_owned(),
                    local_identifier: Some(is.local.name.as_str().to_owned()),
                    specifier: specifier.to_owned(),
                })
            }
            "fetch-polyfill-to-globalthis" => {
                if !matches!(
                    specifier,
                    "node-fetch" | "cross-fetch" | "isomorphic-fetch"
                ) {
                    return None;
                }
                let specs = decl.specifiers.as_ref()?;
                if specs.len() != 1 {
                    return None;
                }
                let ImportDeclarationSpecifier::ImportDefaultSpecifier(def) = &specs[0] else {
                    return None;
                };
                Some(LegacyAotPackageAutofix {
                    kind: kind.to_owned(),
                    local_identifier: Some(def.local.name.as_str().to_owned()),
                    specifier: specifier.to_owned(),
                })
            }
            _ => None,
        }
    }
}

impl<'a> Visit<'a> for LegacyAotVisitor<'_> {
    fn visit_import_declaration(&mut self, decl: &ImportDeclaration<'a>) {
        if decl.import_kind.is_type() {
            return;
        }
        let Some(specifier) = decl.source.value.as_str() else {
            return;
        };
        let line = self.lines.line_at(decl.span.start);
        match &decl.specifiers {
            None => {
                if let Some(spec) = self.find_spec(specifier).cloned() {
                    let autofix =
                        Self::derive_import_autofix(decl, specifier, spec.autofix_kind);
                    self.violations.push(LegacyAotViolation {
                        file: self.file.to_owned(),
                        line,
                        kind: "legacy-package".to_owned(),
                        specifier: Some(specifier.to_owned()),
                        package_name: Some(spec.package_name),
                        replacement: Some(spec.replacement.clone()),
                        message: format!(
                            "Legacy non-AOT side-effect import \"{specifier}\" is forbidden; replace with {}.",
                            spec.replacement
                        ),
                        suggestion: spec.suggestion,
                        autofix,
                    });
                }
            }
            Some(specs) => {
                let all_type_only = !specs.is_empty()
                    && specs.iter().all(|s| {
                        matches!(
                            s,
                            ImportDeclarationSpecifier::ImportSpecifier(is) if is.import_kind.is_type()
                        )
                    });
                if all_type_only {
                    return;
                }
                if let Some(spec) = self.find_spec(specifier).cloned() {
                    let autofix =
                        Self::derive_import_autofix(decl, specifier, spec.autofix_kind);
                    self.violations.push(LegacyAotViolation {
                        file: self.file.to_owned(),
                        line,
                        kind: "legacy-package".to_owned(),
                        specifier: Some(specifier.to_owned()),
                        package_name: Some(spec.package_name),
                        replacement: Some(spec.replacement.clone()),
                        message: format!(
                            "Legacy non-AOT package \"{specifier}\" is forbidden; replace with {}.",
                            spec.replacement
                        ),
                        suggestion: spec.suggestion,
                        autofix,
                    });
                }
            }
        }
    }

    fn visit_export_from_declaration(&mut self, decl: &ExportFromDeclaration<'a>) {
        if decl.export_kind.is_type() {
            return;
        }
        if !decl.specifiers.is_empty() && decl.specifiers.iter().all(|s| s.export_kind.is_type()) {
            return;
        }
        if let Some(specifier) = decl.source.value.as_str() {
            if let Some(spec) = self.find_spec(specifier).cloned() {
                self.violations.push(LegacyAotViolation {
                    file: self.file.to_owned(),
                    line: self.lines.line_at(decl.span.start),
                    kind: "legacy-package".to_owned(),
                    specifier: Some(specifier.to_owned()),
                    package_name: Some(spec.package_name),
                    replacement: Some(spec.replacement.clone()),
                    message: format!(
                        "Legacy non-AOT re-export \"{specifier}\" is forbidden; replace with {}.",
                        spec.replacement
                    ),
                    suggestion: spec.suggestion,
                    autofix: None,
                });
            }
        }
    }

    fn visit_export_all_declaration(&mut self, decl: &ExportAllDeclaration<'a>) {
        if decl.export_kind.is_type() {
            return;
        }
        if let Some(specifier) = decl.source.value.as_str() {
            if let Some(spec) = self.find_spec(specifier).cloned() {
                self.violations.push(LegacyAotViolation {
                    file: self.file.to_owned(),
                    line: self.lines.line_at(decl.span.start),
                    kind: "legacy-package".to_owned(),
                    specifier: Some(specifier.to_owned()),
                    package_name: Some(spec.package_name),
                    replacement: Some(spec.replacement.clone()),
                    message: format!(
                        "Legacy non-AOT re-export \"{specifier}\" is forbidden; replace with {}.",
                        spec.replacement
                    ),
                    suggestion: spec.suggestion,
                    autofix: None,
                });
            }
        }
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if matches!(unwrap_expr(&call.callee), Expression::Identifier(id) if id.name.as_str() == "require")
        {
            let line = self.lines.line_at(call.span.start);
            if let Some(specifier) = call
                .arguments
                .first()
                .and_then(|a| a.as_expression())
                .and_then(static_string_value)
            {
                if let Some(spec) = self.find_spec(specifier).cloned() {
                    self.violations.push(LegacyAotViolation {
                        file: self.file.to_owned(),
                        line,
                        kind: "legacy-package".to_owned(),
                        specifier: Some(specifier.to_owned()),
                        package_name: Some(spec.package_name),
                        replacement: Some(spec.replacement.clone()),
                        message: format!(
                            "Legacy non-AOT CommonJS dependency \"{specifier}\" is forbidden; replace with {}.",
                            spec.replacement
                        ),
                        suggestion: spec.suggestion,
                        autofix: None,
                    });
                }
            }
            if self.forbid_cjs_syntax {
                self.violations.push(LegacyAotViolation {
                    file: self.file.to_owned(),
                    line,
                    kind: "cjs-syntax".to_owned(),
                    specifier: None,
                    package_name: None,
                    replacement: None,
                    message:
                        "CommonJS `require(...)` syntax is forbidden in Pure-ESM AOT backend sources."
                            .to_owned(),
                    suggestion: "Replace `require(...)` with static ESM `import` declarations."
                        .to_owned(),
                    autofix: None,
                });
            }
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_member_expression(&mut self, expr: &MemberExpression<'a>) {
        if self.forbid_cjs_syntax {
            if let MemberExpression::StaticMemberExpression(m) = expr {
                if m.property.name.as_str() == "exports"
                    && matches!(unwrap_expr(&m.object), Expression::Identifier(id) if id.name.as_str() == "module")
                {
                    let line = self.lines.line_at(m.span.start);
                    if self.module_exports_lines.insert(line) {
                        self.violations.push(LegacyAotViolation {
                            file: self.file.to_owned(),
                            line,
                            kind: "cjs-syntax".to_owned(),
                            specifier: None,
                            package_name: None,
                            replacement: None,
                            message: "CommonJS `module.exports` assignment is forbidden in Pure-ESM AOT backend sources.".to_owned(),
                            suggestion: "Replace `module.exports` with ESM `export` / `export default` declarations.".to_owned(),
                            autofix: None,
                        });
                    }
                }
            }
        }
        walk::walk_member_expression(self, expr);
    }

    fn visit_assignment_expression(&mut self, expr: &AssignmentExpression<'a>) {
        if self.forbid_cjs_syntax {
            if let AssignmentTarget::StaticMemberExpression(m) = &expr.left {
                if matches!(unwrap_expr(&m.object), Expression::Identifier(id) if id.name.as_str() == "exports")
                {
                    let line = self.lines.line_at(expr.span.start);
                    self.violations.push(LegacyAotViolation {
                        file: self.file.to_owned(),
                        line,
                        kind: "cjs-syntax".to_owned(),
                        specifier: None,
                        package_name: None,
                        replacement: None,
                        message: "CommonJS `exports.<name> = ...` assignment is forbidden in Pure-ESM AOT backend sources.".to_owned(),
                        suggestion: "Replace `exports.<name> = ...` with named ESM `export const` / `export function` declarations.".to_owned(),
                        autofix: None,
                    });
                }
            }
        }
        walk::walk_assignment_expression(self, expr);
    }
}

pub fn scan_legacy_aot_from_program(
    file: &str,
    program: &Program<'_>,
    lines: &LineIndex<'_>,
    opts: &LegacyAotScanOptions,
) -> Vec<LegacyAotViolation> {
    let mut by_pkg: BTreeMap<String, ResolvedLegacyCatalogEntry> = BTreeMap::new();
    for b in BUILTIN_LEGACY_AOT_PACKAGES {
        by_pkg.insert(
            b.package_name.to_owned(),
            ResolvedLegacyCatalogEntry {
                package_name: b.package_name.to_owned(),
                replacement: b.replacement.to_owned(),
                suggestion: b.suggestion.to_owned(),
                autofix_kind: b.autofix_kind,
            },
        );
    }
    for (pkg, rep) in &opts.extra_packages {
        by_pkg.insert(
            pkg.clone(),
            ResolvedLegacyCatalogEntry {
                package_name: pkg.clone(),
                replacement: rep.clone(),
                suggestion: format!("Replace forbidden package `{pkg}` with `{rep}`."),
                autofix_kind: None,
            },
        );
    }

    let mut visitor = LegacyAotVisitor {
        file,
        lines,
        allow_set: opts.allow_packages.iter().cloned().collect(),
        catalog: by_pkg.into_values().collect(),
        forbid_cjs_syntax: opts.forbid_cjs_syntax.unwrap_or(true),
        module_exports_lines: BTreeSet::new(),
        violations: Vec::new(),
    };
    visitor.visit_program(program);
    visitor
        .violations
        .sort_by(|a, b| a.line.cmp(&b.line).then_with(|| a.kind.cmp(&b.kind)));
    visitor.violations
}

pub fn scan_legacy_aot_and_cjs_ast(
    file: &str,
    content: &str,
    opts: &LegacyAotScanOptions,
) -> Vec<LegacyAotViolation> {
    let lines = LineIndex::new(content);
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, content, source_type_for_file(file)).parse();
    scan_legacy_aot_from_program(file, &parsed.program, &lines, opts)
}

// --- SC4254 Monomorphic JSC Shape Scanner ---

fn is_pure_property_value<'a>(mut expr: &'a Expression<'a>) -> bool {
    loop {
        expr = unwrap_expr(expr);
        match expr {
            Expression::UnaryExpression(u)
                if matches!(
                    u.operator,
                    UnaryOperator::UnaryPlus
                        | UnaryOperator::UnaryNegation
                        | UnaryOperator::LogicalNot
                ) =>
            {
                expr = &u.argument;
            }
            _ => break,
        }
    }
    match expr {
        Expression::NumericLiteral(_)
        | Expression::StringLiteral(_)
        | Expression::BooleanLiteral(_)
        | Expression::NullLiteral(_)
        | Expression::RegExpLiteral(_)
        | Expression::Identifier(_) => true,
        other => is_static_ident_member_chain(other),
    }
}

fn is_static_ident_member_chain(expr: &Expression<'_>) -> bool {
    let mut cur = unwrap_expr(expr);
    let mut depth = 0usize;
    loop {
        match cur {
            Expression::StaticMemberExpression(m) => {
                depth += 1;
                cur = unwrap_expr(&m.object);
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::StaticMemberExpression(m) => {
                    depth += 1;
                    cur = unwrap_expr(&m.object);
                }
                _ => return false,
            },
            Expression::Identifier(_) => return depth > 0,
            _ => return false,
        }
    }
}

fn parse_returned_object_literal(obj: &ObjectExpression<'_>) -> Option<(Vec<String>, bool)> {
    if obj.properties.len() < 2 {
        return None;
    }
    let mut keys = Vec::with_capacity(obj.properties.len());
    let mut seen = BTreeSet::new();
    let mut pure_values = true;

    for prop_kind in &obj.properties {
        let ObjectPropertyKind::ObjectProperty(prop) = prop_kind else {
            return None;
        };
        if prop.kind != PropertyKind::Init || prop.method || prop.computed {
            return None;
        }
        let key_name = match &prop.key {
            PropertyKey::StaticIdentifier(id) => id.name.as_str(),
            PropertyKey::StringLiteral(s) => s.value.as_str()?,
            _ => return None,
        };
        if key_name.is_empty() || !seen.insert(key_name.to_owned()) {
            return None;
        }
        keys.push(key_name.to_owned());
        if !prop.shorthand && !is_pure_property_value(&prop.value) {
            pure_values = false;
        }
    }
    Some((keys, pure_values))
}

fn is_member_delete_target(expr: &Expression<'_>) -> bool {
    match unwrap_expr(expr) {
        Expression::StaticMemberExpression(_)
        | Expression::ComputedMemberExpression(_)
        | Expression::PrivateFieldExpression(_) => true,
        Expression::ChainExpression(c) => matches!(
            &c.expression,
            ChainElement::StaticMemberExpression(_)
                | ChainElement::ComputedMemberExpression(_)
                | ChainElement::PrivateFieldExpression(_)
        ),
        _ => false,
    }
}

struct SeenShape {
    keys: Vec<String>,
    line: u32,
}

struct MonomorphicShapeVisitor<'src> {
    file: &'src str,
    lines: &'src LineIndex<'src>,
    opts: MonomorphicShapeScanOptions,
    fn_scopes: Vec<BTreeMap<String, SeenShape>>,
    violations: Vec<MonomorphicShapeViolation>,
}

impl<'a> Visit<'a> for MonomorphicShapeVisitor<'_> {
    fn visit_function(&mut self, func: &Function<'a>, flags: ScopeFlags) {
        self.fn_scopes.push(BTreeMap::new());
        walk::walk_function(self, func, flags);
        self.fn_scopes.pop();
    }

    fn visit_arrow_function_expression(&mut self, arrow: &ArrowFunctionExpression<'a>) {
        self.fn_scopes.push(BTreeMap::new());
        walk::walk_arrow_function_expression(self, arrow);
        self.fn_scopes.pop();
    }

    fn visit_unary_expression(&mut self, unary: &UnaryExpression<'a>) {
        if self.opts.check_delete_operator
            && unary.operator == UnaryOperator::Delete
            && is_member_delete_target(&unary.argument)
        {
            self.violations.push(MonomorphicShapeViolation {
                file: self.file.to_owned(),
                line: self.lines.line_at(unary.span.start),
                kind: "delete-property".to_owned(),
                message: "Dynamic `delete` operator deoptimizes JSC object Hidden Class / Structure ID into dictionary mode.".to_owned(),
                suggestion: "Construct a fresh fixed-shape object literal (setting optional fields to `undefined` or omitting via a canonical materializer) instead of mutating with `delete`.".to_owned(),
                canonical_keys: None,
                actual_keys: None,
                first_line: None,
                pure_values: None,
            });
        }
        walk::walk_unary_expression(self, unary);
    }

    fn visit_return_statement(&mut self, ret: &ReturnStatement<'a>) {
        if self.opts.check_return_field_order {
            if let Some(Expression::ObjectExpression(obj)) = ret.argument.as_ref() {
                let ret_line = self.lines.line_at(ret.span.start);
                let obj_line = self.lines.line_at(obj.span.start);
                if ret_line == obj_line {
                    if let Some((keys, pure_values)) = parse_returned_object_literal(obj) {
                        if let Some(scope) = self.fn_scopes.last_mut() {
                            let mut sorted = keys.clone();
                            sorted.sort();
                            let signature = sorted.join("\0");
                            if let Some(existing) = scope.get(&signature) {
                                if existing.keys != keys {
                                    let canon_str = existing.keys.join(", ");
                                    let actual_str = keys.join(", ");
                                    self.violations.push(MonomorphicShapeViolation {
                                        file: self.file.to_owned(),
                                        line: ret_line,
                                        kind: "divergent-return-shape".to_owned(),
                                        message: format!(
                                            "Returned object literal keys {{ {actual_str} }} diverge from canonical branch order {{ {canon_str} }} (line {}), causing polymorphic JSC Structure IDs.",
                                            existing.line
                                        ),
                                        suggestion: format!(
                                            "Return object properties in the canonical order {{ {canon_str} }} or use compileCanonicalObjectMaterializer."
                                        ),
                                        canonical_keys: Some(existing.keys.clone()),
                                        actual_keys: Some(keys),
                                        first_line: Some(existing.line),
                                        pure_values: Some(pure_values),
                                    });
                                }
                            } else {
                                scope.insert(
                                    signature,
                                    SeenShape {
                                        keys,
                                        line: ret_line,
                                    },
                                );
                            }
                        }
                    }
                }
            }
        }
        walk::walk_return_statement(self, ret);
    }
}

pub fn scan_monomorphic_shapes_from_program(
    file: &str,
    program: &Program<'_>,
    lines: &LineIndex<'_>,
    opts: MonomorphicShapeScanOptions,
) -> Vec<MonomorphicShapeViolation> {
    let mut visitor = MonomorphicShapeVisitor {
        file,
        lines,
        opts,
        fn_scopes: vec![BTreeMap::new()],
        violations: Vec::new(),
    };
    visitor.visit_program(program);
    visitor
        .violations
        .sort_by(|a, b| a.line.cmp(&b.line).then_with(|| a.kind.cmp(&b.kind)));
    visitor.violations
}

pub fn scan_monomorphic_shapes_ast(
    file: &str,
    content: &str,
    opts: MonomorphicShapeScanOptions,
) -> Vec<MonomorphicShapeViolation> {
    let lines = LineIndex::new(content);
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, content, source_type_for_file(file)).parse();
    scan_monomorphic_shapes_from_program(file, &parsed.program, &lines, opts)
}
