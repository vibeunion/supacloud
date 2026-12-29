//! Verified `@supacloud/host` Application Bundle (`.tar.zst` or `delivery.manifest.json`)
//! loader, AST-grade zero-eval / zero-Elysia gate, Bun process supervisor, and streaming
//! HTTP reverse proxy for `supacloud-standalone` (`supacloud lite`).

use crate::embedded_runtime::sha256_hex;
use crate::pg_engine::parse_pg_dsn_endpoint;
use crate::project_state::{
    extract_raw_token_from_headers_or_query, resolve_standalone_credential, ProjectSecrets,
};
use crate::worker_host::BunWorkerExecutable;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Json, Router};
use deadpool_postgres::Pool;
use oxc_allocator::Allocator;
use oxc_ast::ast::{
    BindingPattern, CallExpression, ComputedMemberExpression, ExportAllDeclaration,
    ExportFromDeclaration, Expression, ImportDeclaration, ImportExpression, MemberExpression,
    NewExpression, PropertyKey, VariableDeclarator,
};
use oxc_ast_visit::{walk, Visit};
use oxc_parser::Parser;
use oxc_span::SourceType;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use supacloud_dataplane_core::auth_kernel::is_opaque_api_key;
use supacloud_runtime_core::proxy_stream::{
    append_upstream_response_headers, sanitize_proxy_request_headers,
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

const MAX_COMPRESSED_TAR_ZST_BYTES: u64 = 500 * 1024 * 1024;
const MAX_UNCOMPRESSED_TAR_BYTES: u64 = 520 * 1024 * 1024;
const MAX_ARCHIVE_FILES: usize = 32 * 1024 + 4;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_SINGLE_FILE_BYTES: u64 = 500 * 1024 * 1024;
const GLOBAL_RECEIVERS: &[&str] = &["globalThis", "global", "window", "self"];

#[derive(Debug, Clone)]
pub struct VerifiedAppMigration {
    pub version: String,
    pub name: String,
    pub sql: String,
    pub sha256: String,
}

#[derive(Debug, Clone)]
pub struct VerifiedStandaloneAppBundle {
    pub manifest_sha256: String,
    pub target_name: String,
    pub object_id: String,
    pub object_dir: PathBuf,
    pub entrypoint_path: PathBuf,
    pub project_migrations: Vec<VerifiedAppMigration>,
    _staging_guard: Option<Arc<tempfile::TempDir>>,
}

pub struct ManagedAppHostChild {
    pub target_name: String,
    pub object_id: String,
    pub manifest_sha256: String,
    pub route_prefix: String,
    pub strip_prefix: bool,
    pub upstream_url: String,
    child: Child,
    _staging_guard: Option<Arc<tempfile::TempDir>>,
}

impl Drop for ManagedAppHostChild {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct AppProxyState {
    pub upstream_url: String,
    pub route_prefix: String,
    pub strip_prefix: bool,
    pub secrets: ProjectSecrets,
    pub http: reqwest::Client,
}

fn canonical_json(value: &Value) -> String {
    serde_json_canonicalizer::to_string(value).unwrap_or_else(|_| value.to_string())
}

fn is_lower_hex_sha256(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_valid_target_name(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_valid_delivery_rel_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.starts_with('/')
        && !path.contains('\\')
        && !path.bytes().any(|b| b <= 0x1f || b == 0x7f)
        && path
            .split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

fn delivery_object_digest(input_digest: &str, entry_kind: &str, files: &Value) -> String {
    let payload = if entry_kind == "compiled-module-factory" {
        json!({
            "files": files,
            "inputDigest": input_digest,
        })
    } else {
        json!({
            "entryKind": entry_kind,
            "files": files,
            "inputDigest": input_digest,
        })
    };
    sha256_hex(canonical_json(&payload).as_bytes())
}

pub fn normalize_route_prefix(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return Err("--app-route-prefix must be a non-root path prefix such as '/api'".to_owned());
    }
    let with_slash = if trimmed.starts_with('/') {
        trimmed.trim_end_matches('/').to_owned()
    } else {
        format!("/{}", trimmed.trim_end_matches('/'))
    };
    if with_slash.is_empty() || with_slash == "/" {
        return Err("--app-route-prefix must be a non-root path prefix such as '/api'".to_owned());
    }
    for reserved in [
        "/rest",
        "/auth",
        "/storage",
        "/realtime",
        "/functions",
        "/graphql",
        "/_studio",
        "/studio",
        "/_supacloud",
        "/health",
    ] {
        if with_slash == reserved || with_slash.starts_with(&format!("{reserved}/")) {
            return Err(format!(
                "--app-route-prefix '{with_slash}' conflicts with reserved SupaCloud plane '{reserved}'"
            ));
        }
    }
    Ok(with_slash)
}

// --- AST-grade Zero-Eval & Zero-Elysia Bundle Verifier ---

fn is_allowed_runtime_builtin(specifier: &str) -> bool {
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

struct ZeroEvalAstVisitor {
    global_aliases: BTreeSet<String>,
    first_non_elysia: Option<&'static str>,
    elysia_seen: bool,
}

impl ZeroEvalAstVisitor {
    fn new() -> Self {
        Self {
            global_aliases: GLOBAL_RECEIVERS.iter().map(|s| (*s).to_owned()).collect(),
            first_non_elysia: None,
            elysia_seen: false,
        }
    }

    fn record_violation(&mut self, code: &'static str) {
        if code == "APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN" {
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
        let lower = spec.to_ascii_lowercase();
        if lower == "bun:ffi"
            || lower.ends_with(".node")
            || lower.contains(".node?")
            || lower.contains(".node#")
        {
            self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED");
            return;
        }
        if matches!(
            lower.as_str(),
            "vm" | "node:vm" | "vm/promises" | "node:vm/promises"
        ) {
            self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED");
            return;
        }
        if !is_allowed_runtime_builtin(spec) {
            self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED");
        }
    }

    fn inspect_require_call(&mut self, args: &[oxc_ast::ast::Argument<'_>]) {
        if let Some(first) = args.first().and_then(|a| a.as_expression()) {
            if let Some(spec) = static_string_value(first) {
                self.inspect_specifier(spec);
                return;
            }
        }
        self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED");
    }

    fn check_computed_global_member(&mut self, m: &ComputedMemberExpression<'_>) {
        if !self.is_global_expr(&m.object) {
            return;
        }
        if matches!(
            static_string_value(&m.expression),
            Some("eval" | "Function")
        ) {
            self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED");
        }
    }
}

impl<'a> Visit<'a> for ZeroEvalAstVisitor {
    fn visit_import_declaration(&mut self, decl: &ImportDeclaration<'a>) {
        if !decl.import_kind.is_type() {
            match decl.source.value.as_str() {
                Some(s) => self.inspect_specifier(s),
                None => self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED"),
            }
        }
        walk::walk_import_declaration(self, decl);
    }

    fn visit_export_from_declaration(&mut self, decl: &ExportFromDeclaration<'a>) {
        if !decl.export_kind.is_type() {
            match decl.source.value.as_str() {
                Some(s) => self.inspect_specifier(s),
                None => self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED"),
            }
        }
        walk::walk_export_from_declaration(self, decl);
    }

    fn visit_export_all_declaration(&mut self, decl: &ExportAllDeclaration<'a>) {
        if !decl.export_kind.is_type() {
            match decl.source.value.as_str() {
                Some(s) => self.inspect_specifier(s),
                None => self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED"),
            }
        }
        walk::walk_export_all_declaration(self, decl);
    }

    fn visit_import_expression(&mut self, expr: &ImportExpression<'a>) {
        self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED");
        walk::walk_import_expression(self, expr);
    }

    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
        if let Some(ref init) = decl.init {
            if self.is_global_expr(init) {
                match &decl.id {
                    BindingPattern::BindingIdentifier(id) => {
                        self.global_aliases.insert(id.name.as_str().to_owned());
                    }
                    BindingPattern::ObjectPattern(obj) => {
                        for prop in &obj.properties {
                            if matches!(
                                static_property_key_name(&prop.key),
                                Some("eval" | "Function")
                            ) {
                                self.record_violation(
                                    "APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED",
                                );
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
        if self.is_function_ref(callee)
            || self.is_eval_ref(callee)
            || (self.is_reflect_construct(callee)
                && call
                    .arguments
                    .first()
                    .and_then(|a| a.as_expression())
                    .is_some_and(|e| self.is_function_ref(e)))
        {
            self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED");
        }

        let is_dlopen = match callee {
            Expression::Identifier(id) => id.name.as_str() == "dlopen",
            Expression::StaticMemberExpression(m) => m.property.name.as_str() == "dlopen",
            Expression::ComputedMemberExpression(m) => {
                static_string_value(&m.expression) == Some("dlopen")
            }
            _ => false,
        };
        if is_dlopen {
            self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED");
        }

        let is_import_meta_req = matches!(
            callee,
            Expression::StaticMemberExpression(m)
                if m.property.name.as_str() == "require"
                    && matches!(unwrap_expr(&m.object), Expression::ImportMeta(_))
        );
        let is_req = matches!(
            callee,
            Expression::Identifier(id) if matches!(id.name.as_str(), "require" | "__require")
        ) || is_import_meta_req;
        if is_req {
            self.inspect_require_call(&call.arguments);
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_new_expression(&mut self, expr: &NewExpression<'a>) {
        if self.is_function_ref(&expr.callee) {
            self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED");
        }
        walk::walk_new_expression(self, expr);
    }

    fn visit_member_expression(&mut self, expr: &MemberExpression<'a>) {
        match expr {
            MemberExpression::StaticMemberExpression(m)
                if self.is_global_expr(&m.object)
                    && matches!(m.property.name.as_str(), "eval" | "Function") =>
            {
                self.record_violation("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED");
            }
            MemberExpression::ComputedMemberExpression(m) => self.check_computed_global_member(m),
            _ => {}
        }
        walk::walk_member_expression(self, expr);
    }

    fn visit_identifier_reference(&mut self, ident: &oxc_ast::ast::IdentifierReference<'a>) {
        if ident.name.as_str() == "ElysiaAdapter" {
            self.record_violation("APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN");
        }
        walk::walk_identifier_reference(self, ident);
    }

    fn visit_binding_identifier(&mut self, ident: &oxc_ast::ast::BindingIdentifier<'a>) {
        if ident.name.as_str() == "ElysiaAdapter" {
            self.record_violation("APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN");
        }
        walk::walk_binding_identifier(self, ident);
    }
}

pub fn verify_zero_eval_and_zero_elysia_bundle_source(source: &str) -> Result<(), &'static str> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::ts().with_module(true)).parse();
    if parsed.fatal_error || !parsed.diagnostics.is_empty() {
        return Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED");
    }
    let mut visitor = ZeroEvalAstVisitor::new();
    visitor.visit_program(&parsed.program);
    if let Some(code) = visitor.first_non_elysia {
        return Err(code);
    }
    if visitor.elysia_seen {
        return Err("APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN");
    }
    Ok(())
}

// --- Hardened `.tar.zst` Extractor & Delivery Manifest Verifier ---

struct BoundedReader<R> {
    inner: R,
    remaining: u64,
}

impl<R: Read> BoundedReader<R> {
    fn new(inner: R, limit: u64) -> Self {
        Self {
            inner,
            remaining: limit,
        }
    }
}

impl<R: Read> Read for BoundedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.remaining == 0 {
            let mut probe = [0u8; 1];
            if self.inner.read(&mut probe)? > 0 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "application tar.zst stream exceeds size limit",
                ));
            }
            return Ok(0);
        }
        let cap = (buf.len() as u64).min(self.remaining) as usize;
        let n = self.inner.read(&mut buf[..cap])?;
        self.remaining -= n as u64;
        Ok(n)
    }
}

fn parse_octal(field: &[u8]) -> Result<u64, String> {
    if !field.is_empty() && (field[0] & 0x80) != 0 {
        if (field[0] & 0x40) != 0 {
            return Err("invalid base-256 tar size field".to_owned());
        }
        let mut val = u64::from(field[0] & 0x7f);
        for &b in &field[1..] {
            val = val
                .checked_shl(8)
                .and_then(|v| v.checked_add(u64::from(b)))
                .ok_or_else(|| "tar size overflow".to_owned())?;
        }
        return Ok(val);
    }
    let trimmed: Vec<u8> = field.iter().copied().take_while(|&b| b != 0).collect();
    let s = std::str::from_utf8(&trimmed)
        .map_err(|_| "non-UTF-8 tar octal field".to_owned())?
        .trim();
    if s.is_empty() {
        return Ok(0);
    }
    u64::from_str_radix(s, 8).map_err(|_| format!("invalid tar octal '{s}'"))
}

fn verify_tar_checksum(block: &[u8; 512]) -> Result<(), String> {
    let expected = parse_octal(&block[148..156])?;
    let mut unsigned_sum = 0u64;
    let mut signed_sum = 0i64;
    for (idx, &b) in block.iter().enumerate() {
        let byte = if (148..156).contains(&idx) { b' ' } else { b };
        unsigned_sum += u64::from(byte);
        signed_sum += i64::from(byte as i8);
    }
    if unsigned_sum == expected || (signed_sum >= 0 && (signed_sum as u64) == expected) {
        Ok(())
    } else {
        Err("tar header checksum mismatch".to_owned())
    }
}

fn cstr_field(bytes: &[u8]) -> Result<String, String> {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    std::str::from_utf8(&bytes[..end])
        .map(str::to_owned)
        .map_err(|_| "invalid UTF-8 in tar header".to_owned())
}

#[derive(Default)]
struct PaxHeaderOverrides {
    path: Option<String>,
    size: Option<u64>,
    linkpath: Option<String>,
}

fn parse_pax_records(data: &[u8]) -> Result<PaxHeaderOverrides, String> {
    let mut pos = 0usize;
    let mut out = PaxHeaderOverrides::default();
    while pos < data.len() {
        let rest = &data[pos..];
        let space_idx = rest
            .iter()
            .position(|&b| b == b' ')
            .ok_or_else(|| "malformed PAX record".to_owned())?;
        let rec_len: usize = std::str::from_utf8(&rest[..space_idx])
            .map_err(|_| "invalid PAX length".to_owned())?
            .parse()
            .map_err(|_| "invalid PAX length".to_owned())?;
        if rec_len <= space_idx + 1 || pos + rec_len > data.len() {
            return Err("truncated PAX record".to_owned());
        }
        let record = rest[space_idx + 1..rec_len]
            .strip_suffix(b"\n")
            .unwrap_or(&rest[space_idx + 1..rec_len]);
        let eq_idx = record
            .iter()
            .position(|&b| b == b'=')
            .ok_or_else(|| "PAX record missing '='".to_owned())?;
        let key = std::str::from_utf8(&record[..eq_idx]).map_err(|_| "invalid PAX key")?;
        let val = std::str::from_utf8(&record[eq_idx + 1..]).map_err(|_| "invalid PAX value")?;
        match key {
            "path" => out.path = Some(val.to_owned()),
            "linkpath" => out.linkpath = Some(val.to_owned()),
            "size" => out.size = Some(val.parse::<u64>().map_err(|_| "invalid PAX size")?),
            _ => {}
        }
        pos += rec_len;
    }
    Ok(out)
}

fn read_exact_or_eof<R: Read>(reader: &mut R, buf: &mut [u8]) -> Result<bool, String> {
    let mut offset = 0;
    while offset < buf.len() {
        match reader.read(&mut buf[offset..]) {
            Ok(0) if offset == 0 => return Ok(false),
            Ok(0) => return Err("unexpected EOF in tar archive".to_owned()),
            Ok(n) => offset += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("tar read error: {e}")),
        }
    }
    Ok(true)
}

fn discard_padding<R: Read>(reader: &mut R, size: u64) -> Result<(), String> {
    let rem = (size % 512) as usize;
    if rem != 0 {
        let mut pad = [0u8; 512];
        if !read_exact_or_eof(reader, &mut pad[..512 - rem])? {
            return Err("truncated tar block padding".to_owned());
        }
    }
    Ok(())
}

fn is_valid_archive_entry_path(path: &str) -> bool {
    if path == "delivery.manifest.json" || path == "expected_objects.json" {
        return true;
    }
    let Some(rest) = path.strip_prefix("objects/") else {
        return false;
    };
    let Some((object_id, rel_path)) = rest.split_once('/') else {
        return false;
    };
    is_lower_hex_sha256(object_id) && is_valid_delivery_rel_path(rel_path)
}

fn unpack_application_tar_zst_to_dir(
    archive_file: &Path,
    staging_dir: &Path,
) -> Result<Option<BTreeMap<String, String>>, String> {
    let f = File::open(archive_file)
        .map_err(|e| format!("failed to open '{}': {e}", archive_file.display()))?;
    let bounded_comp = BoundedReader::new(f, MAX_COMPRESSED_TAR_ZST_BYTES);
    let mut decoder = zstd::stream::read::Decoder::new(bounded_comp)
        .map_err(|e| format!("invalid zstd stream: {e}"))?;
    let _ = decoder.window_log_max(27);
    let mut tar_reader = BoundedReader::new(decoder, MAX_UNCOMPRESSED_TAR_BYTES);

    let mut seen_paths = BTreeSet::new();
    let mut expected_objects: Option<BTreeMap<String, String>> = None;
    let mut pax_path = None;
    let mut pax_size = None;
    let mut pax_link = None;

    let mut header = [0u8; 512];
    while read_exact_or_eof(&mut tar_reader, &mut header)? {
        if header.iter().all(|&b| b == 0) {
            break;
        }
        verify_tar_checksum(&header)?;
        let typeflag = header[156];
        let raw_size = parse_octal(&header[124..136])?;

        if typeflag == b'x' {
            if raw_size > 64 * 1024 {
                return Err("oversized PAX header".to_owned());
            }
            let mut pax_buf = vec![0u8; raw_size as usize];
            if !read_exact_or_eof(&mut tar_reader, &mut pax_buf)? {
                return Err("truncated PAX payload".to_owned());
            }
            discard_padding(&mut tar_reader, raw_size)?;
            let parsed = parse_pax_records(&pax_buf)?;
            pax_path = parsed.path;
            pax_size = parsed.size;
            pax_link = parsed.linkpath;
            continue;
        }

        let name = if let Some(p) = pax_path.take() {
            p
        } else {
            let base = cstr_field(&header[0..100])?;
            let prefix = if &header[257..262] == b"ustar" {
                cstr_field(&header[345..500])?
            } else {
                String::new()
            };
            if prefix.is_empty() {
                base
            } else {
                format!("{prefix}/{base}")
            }
        };
        let size = pax_size.take().unwrap_or(raw_size);
        let linkname = pax_link
            .take()
            .unwrap_or_else(|| cstr_field(&header[157..257]).unwrap_or_default());

        if !(typeflag == 0 || typeflag == b'0')
            || !linkname.is_empty()
            || !is_valid_archive_entry_path(&name)
            || !seen_paths.insert(name.clone())
            || seen_paths.len() > MAX_ARCHIVE_FILES
            || size > MAX_SINGLE_FILE_BYTES
        {
            return Err(format!("rejected archive entry '{name}'"));
        }

        let mut buf = vec![0u8; size as usize];
        if !read_exact_or_eof(&mut tar_reader, &mut buf)? {
            return Err(format!("truncated archive entry '{name}'"));
        }
        discard_padding(&mut tar_reader, size)?;

        if name == "expected_objects.json" {
            let parsed: BTreeMap<String, String> = serde_json::from_slice(&buf)
                .map_err(|_| "malformed expected_objects.json".to_owned())?;
            expected_objects = Some(parsed);
        }

        let dest = staging_dir.join(&name);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&dest, &buf).map_err(|e| e.to_string())?;
    }

    Ok(expected_objects)
}

fn verify_object_migrations(
    object_root: &Path,
    file_map: &BTreeMap<String, u64>,
) -> Result<Vec<VerifiedAppMigration>, String> {
    if !file_map.contains_key("bundle/migrations.json") {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(object_root.join("bundle/migrations.json"))
        .map_err(|e| format!("failed to read bundle/migrations.json: {e}"))?;
    let val: Value =
        serde_json::from_str(&raw).map_err(|e| format!("invalid bundle/migrations.json: {e}"))?;
    let arr = val
        .get("migrations")
        .and_then(Value::as_array)
        .ok_or_else(|| "bundle/migrations.json missing migrations array".to_owned())?;
    let mut out = Vec::new();
    for item in arr {
        let version = item
            .get("version")
            .and_then(Value::as_str)
            .ok_or_else(|| "migration missing version".to_owned())?;
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "migration missing name".to_owned())?;
        let executor = item
            .get("executor")
            .and_then(Value::as_str)
            .unwrap_or("project-migration");
        let rel_path = item
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| "migration missing path".to_owned())?;
        let exp_sha = item
            .get("sha256")
            .and_then(Value::as_str)
            .ok_or_else(|| "migration missing sha256".to_owned())?;
        let exp_bytes = item.get("bytes").and_then(Value::as_u64).unwrap_or(0);
        let sql_bytes = fs::read(object_root.join("bundle").join(rel_path))
            .map_err(|e| format!("missing bundled migration '{rel_path}': {e}"))?;
        if sql_bytes.len() as u64 != exp_bytes || sha256_hex(&sql_bytes) != exp_sha {
            return Err(format!(
                "bundled migration '{rel_path}' failed SHA-256 verification"
            ));
        }
        if executor == "project-migration" {
            let sql = String::from_utf8(sql_bytes)
                .map_err(|_| format!("bundled migration '{rel_path}' is not UTF-8"))?;
            out.push(VerifiedAppMigration {
                version: version.to_owned(),
                name: name.to_owned(),
                sql,
                sha256: exp_sha.to_owned(),
            });
        }
    }
    Ok(out)
}

/// Loads, extracts (if `.tar.zst`), SHA-256-verifies, and zero-eval-verifies an
/// application release bundle (`@supacloud/compiler/delivery-build-v1`).
pub fn load_verified_application_bundle(
    bundle_input: &Path,
    requested_target: Option<&str>,
    cache_dir: &Path,
) -> Result<VerifiedStandaloneAppBundle, String> {
    let meta = fs::symlink_metadata(bundle_input).map_err(|e| {
        format!(
            "cannot access --app-bundle '{}': {e}",
            bundle_input.display()
        )
    })?;
    if meta.file_type().is_symlink() {
        return Err("--app-bundle must not be a symbolic link".to_owned());
    }

    let mut staging_guard = None;
    let mut expected_objects_override = None;

    let manifest_path = if meta.is_dir() {
        bundle_input.join("delivery.manifest.json")
    } else if bundle_input
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|n| n == "delivery.manifest.json")
    {
        bundle_input.to_path_buf()
    } else {
        fs::create_dir_all(cache_dir).map_err(|e| e.to_string())?;
        let tmp = tempfile::Builder::new()
            .prefix("lite-app-bundle-")
            .tempdir_in(cache_dir)
            .map_err(|e| format!("failed to create app bundle staging dir: {e}"))?;
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o700));
        }
        expected_objects_override = unpack_application_tar_zst_to_dir(bundle_input, tmp.path())?;
        let mp = tmp.path().join("delivery.manifest.json");
        staging_guard = Some(Arc::new(tmp));
        mp
    };

    let manifest_bytes = fs::read(&manifest_path).map_err(|e| {
        format!(
            "failed to read delivery.manifest.json at '{}': {e}",
            manifest_path.display()
        )
    })?;
    if manifest_bytes.is_empty() || manifest_bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("delivery.manifest.json is empty or exceeds 1 MiB".to_owned());
    }
    let manifest: Value = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| format!("invalid delivery.manifest.json: {e}"))?;
    if manifest.get("schemaVersion").and_then(Value::as_i64) != Some(1)
        || manifest.get("producer").and_then(Value::as_str)
            != Some("@supacloud/compiler/delivery-build-v1")
    {
        return Err(
            "unsupported delivery.manifest.json producer (expected @supacloud/compiler/delivery-build-v1)"
                .to_owned(),
        );
    }

    let manifest_sha256 = sha256_hex(canonical_json(&manifest).as_bytes());
    let root_dir = manifest_path
        .parent()
        .ok_or_else(|| "invalid manifest parent directory".to_owned())?;

    let objects = manifest
        .get("objects")
        .and_then(Value::as_array)
        .ok_or_else(|| "delivery.manifest.json missing objects array".to_owned())?;
    let plan_targets = manifest
        .pointer("/plan/targets")
        .and_then(Value::as_array)
        .ok_or_else(|| "delivery.manifest.json missing plan.targets".to_owned())?;

    if let Some(ref exp_map) = expected_objects_override {
        for obj in objects {
            let name = obj.get("name").and_then(Value::as_str).unwrap_or("");
            let oid = obj.get("objectId").and_then(Value::as_str).unwrap_or("");
            if exp_map.get(name).map(String::as_str) != Some(oid) {
                return Err(format!(
                    "expected_objects.json digest mismatch for target '{name}'"
                ));
            }
        }
    }

    let http_objects: Vec<&Value> = objects
        .iter()
        .filter(|o| o.get("entryKind").and_then(Value::as_str) == Some("bun-http-application"))
        .collect();
    if http_objects.is_empty() {
        return Err(
            "application bundle contains no runnable 'bun-http-application' target".to_owned(),
        );
    }

    let selected = match requested_target {
        Some(req_name) => http_objects
            .into_iter()
            .find(|o| o.get("name").and_then(Value::as_str) == Some(req_name))
            .ok_or_else(|| format!("HTTP target '{req_name}' not found in application bundle"))?,
        None if http_objects.len() == 1 => http_objects[0],
        None => http_objects
            .iter()
            .copied()
            .find(|o| o.get("name").and_then(Value::as_str) == Some("api"))
            .ok_or_else(|| {
                "multiple HTTP targets present in bundle; pass --app-target <name>".to_owned()
            })?,
    };

    let target_name = selected
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| is_valid_target_name(s))
        .ok_or_else(|| "invalid target name in delivery manifest".to_owned())?
        .to_owned();
    let object_id = selected
        .get("objectId")
        .and_then(Value::as_str)
        .filter(|s| is_lower_hex_sha256(s))
        .ok_or_else(|| "invalid objectId in delivery manifest".to_owned())?
        .to_owned();
    let input_digest = selected
        .get("inputDigest")
        .and_then(Value::as_str)
        .filter(|s| is_lower_hex_sha256(s))
        .ok_or_else(|| "invalid inputDigest in delivery manifest".to_owned())?;
    let entrypoint_rel = selected
        .get("entrypoint")
        .and_then(Value::as_str)
        .filter(|&s| s == "bundle/index.js")
        .ok_or_else(|| "HTTP target entrypoint must be 'bundle/index.js'".to_owned())?;
    let files_val = selected
        .get("files")
        .ok_or_else(|| "target missing files inventory".to_owned())?;
    let files_arr = files_val
        .as_array()
        .ok_or_else(|| "target files must be an array".to_owned())?;

    if delivery_object_digest(input_digest, "bun-http-application", files_val) != object_id {
        return Err(format!(
            "target '{target_name}' objectId does not match canonical delivery_object_digest"
        ));
    }

    let planned_target = plan_targets
        .iter()
        .find(|t| t.get("name").and_then(Value::as_str) == Some(target_name.as_str()))
        .ok_or_else(|| format!("plan.targets missing '{target_name}'"))?;

    let object_dir = root_dir.join("objects").join(&object_id);
    let mut verified_sizes = BTreeMap::new();
    for item in files_arr {
        let rel = item
            .get("path")
            .and_then(Value::as_str)
            .filter(|p| is_valid_delivery_rel_path(p))
            .ok_or_else(|| "invalid file path in delivery manifest".to_owned())?;
        let exp_sha = item
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|s| is_lower_hex_sha256(s))
            .ok_or_else(|| format!("invalid sha256 for '{rel}'"))?;
        let exp_len = item
            .get("bytes")
            .and_then(Value::as_u64)
            .ok_or_else(|| format!("missing byte count for '{rel}'"))?;

        let full = object_dir.join(rel);
        let fmeta =
            fs::symlink_metadata(&full).map_err(|e| format!("missing object file '{rel}': {e}"))?;
        if fmeta.file_type().is_symlink() || !fmeta.is_file() {
            return Err(format!("object file '{rel}' must be a regular file"));
        }
        let bytes = fs::read(&full).map_err(|e| e.to_string())?;
        if bytes.len() as u64 != exp_len || sha256_hex(&bytes) != exp_sha {
            return Err(format!("SHA-256 verification failed for '{rel}'"));
        }
        if rel == "bundle/target.json" {
            let actual_meta: Value = serde_json::from_slice(&bytes)
                .map_err(|_| "invalid bundle/target.json".to_owned())?;
            let expected_meta = json!({
                "deploymentReady": false,
                "entryKind": "bun-http-application",
                "target": planned_target,
            });
            if canonical_json(&actual_meta) != canonical_json(&expected_meta) {
                return Err("bundle/target.json does not match planned target".to_owned());
            }
        }
        if rel == "bundle/index.js" || rel == "bundle/index.aot.ts" {
            let src = std::str::from_utf8(&bytes)
                .map_err(|_| format!("'{rel}' is not valid UTF-8 source"))?;
            verify_zero_eval_and_zero_elysia_bundle_source(src)
                .map_err(|code| format!("zero-eval verification rejected '{rel}': {code}"))?;
        }
        verified_sizes.insert(rel.to_owned(), exp_len);
    }

    let entrypoint_path = object_dir.join(entrypoint_rel);
    if !entrypoint_path.is_file() {
        return Err("verified bundle/index.js is missing".to_owned());
    }
    let project_migrations = verify_object_migrations(&object_dir, &verified_sizes)?;

    Ok(VerifiedStandaloneAppBundle {
        manifest_sha256,
        target_name,
        object_id,
        object_dir,
        entrypoint_path,
        project_migrations,
        _staging_guard: staging_guard,
    })
}

pub async fn apply_verified_app_migrations(
    pool: &Pool,
    migrations: &[VerifiedAppMigration],
) -> Result<usize, String> {
    if migrations.is_empty() {
        return Ok(0);
    }
    let mut client = pool.get().await.map_err(|e| e.to_string())?;
    let rows = client
        .query(
            "SELECT version, sha256 FROM _supacloud.schema_migrations ORDER BY version",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut recorded: BTreeMap<String, String> = BTreeMap::new();
    for r in rows {
        recorded.insert(r.get(0), r.get(1));
    }
    let mut applied = 0usize;
    for mig in migrations {
        if let Some(existing_sha) = recorded.get(&mig.version) {
            if !existing_sha.eq_ignore_ascii_case(&mig.sha256) {
                return Err(format!(
                    "bundled app migration '{}_{}' checksum mismatch against _supacloud.schema_migrations",
                    mig.version, mig.name
                ));
            }
            continue;
        }
        let tx = client.transaction().await.map_err(|e| e.to_string())?;
        tx.batch_execute(&mig.sql).await.map_err(|e| {
            format!(
                "bundled app migration '{}_{}' failed: {e}",
                mig.version, mig.name
            )
        })?;
        tx.execute(
            "INSERT INTO _supacloud.schema_migrations (version, name, sha256) VALUES ($1, $2, $3)",
            &[&mig.version, &mig.name, &mig.sha256],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        applied += 1;
    }
    Ok(applied)
}

#[allow(clippy::too_many_arguments)]
pub async fn spawn_verified_app_bundle(
    mut bundle: VerifiedStandaloneAppBundle,
    worker_exec: Option<&BunWorkerExecutable>,
    pg_dsn: &str,
    pg_sqlx_uri: &str,
    public_api_url: &str,
    project_ref: &str,
    anon_key: &str,
    service_role_key: &str,
    secrets: &ProjectSecrets,
    project_dir: &Path,
    route_prefix: &str,
    strip_prefix: bool,
) -> Result<ManagedAppHostChild, String> {
    let clean_prefix = normalize_route_prefix(route_prefix)?;
    let port = TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .map_err(|e| format!("failed to allocate loopback port for app host: {e}"))?;

    let mut cmd = match worker_exec {
        Some(BunWorkerExecutable::SystemBunWithScript { bun_bin, .. }) => {
            let mut c = Command::new(bun_bin);
            c.arg("--no-env-file").arg(&bundle.entrypoint_path);
            c
        }
        Some(BunWorkerExecutable::CompiledBinary(worker_bin)) => {
            let mut c = Command::new(worker_bin);
            c.env("BUN_BE_BUN", "1")
                .arg("--no-env-file")
                .arg(&bundle.entrypoint_path);
            c
        }
        None => {
            return Err(
                "no embedded Bun runtime or system 'bun' binary available to execute --app-bundle"
                    .to_owned(),
            );
        }
    };

    let activation_id = uuid::Uuid::new_v4().to_string();
    let release_id =
        sha256_hex(format!("{project_ref}:standalone:{}", bundle.manifest_sha256).as_bytes());
    let base_url = public_api_url.trim_end_matches('/');

    cmd.current_dir(&bundle.object_dir)
        .env("NODE_ENV", "production")
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("SHUTDOWN_TIMEOUT_MS", "10000")
        .env("SUPACLOUD_PROJECT_REF", project_ref)
        .env("SUPACLOUD_APPLICATION_ID", "standalone-app")
        .env("SUPACLOUD_RELEASE_ID", &release_id)
        .env("SUPACLOUD_ACTIVATION_ID", &activation_id)
        .env("SUPACLOUD_ENVIRONMENT_ID", "standalone")
        .env("SUPACLOUD_TARGET", &bundle.target_name)
        .env("SUPACLOUD_OBJECT_ID", &bundle.object_id)
        .env("SUPABASE_URL", base_url)
        .env("SUPABASE_ANON_KEY", anon_key)
        .env("SUPABASE_SERVICE_ROLE_KEY", service_role_key)
        .env("SUPABASE_PUBLISHABLE_KEY", &secrets.publishable_key)
        .env("SUPABASE_SECRET_KEY", &secrets.secret_key);

    // Wire zero-TCP Unix Domain Socket settings when embedded PG is active, or clean TCP URL otherwise.
    let pg_ep = parse_pg_dsn_endpoint(pg_dsn);
    if pg_ep.host.starts_with('/') {
        let sock_file = format!(
            "{}/.s.PGSQL.{}",
            pg_ep.host.trim_end_matches('/'),
            pg_ep.port
        );
        cmd.env_remove("DATABASE_URL")
            .env("DATABASE_SOCKET_PATH", sock_file)
            .env("DATABASE_NAME", &pg_ep.dbname)
            .env("DATABASE_USER", &pg_ep.user);
    } else {
        cmd.env_remove("DATABASE_SOCKET_PATH")
            .env("DATABASE_URL", pg_sqlx_uri);
    }

    // Forward non-reserved application env variables from project `.env` if present.
    let env_file = project_dir.join(".env");
    if let Ok(content) = fs::read_to_string(&env_file) {
        for line in content.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = trimmed.split_once('=') {
                let key = k.trim();
                if !key.is_empty()
                    && !matches!(
                        key,
                        "HOST"
                            | "PORT"
                            | "DATABASE_URL"
                            | "DATABASE_SOCKET_PATH"
                            | "DATABASE_NAME"
                            | "DATABASE_USER"
                            | "BUN_BE_BUN"
                    )
                    && !key.starts_with("SUPABASE_")
                    && !key.starts_with("SUPACLOUD_")
                {
                    cmd.env(key, v.trim().trim_matches('"').trim_matches('\''));
                }
            }
        }
    }

    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("failed to launch application host: {e}"))?;

    let upstream_url = format!("http://127.0.0.1:{port}");
    let probe_url = format!("{upstream_url}/.well-known/supacloud/runtime");
    let probe_client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(500))
        .build()
        .map_err(|e| e.to_string())?;

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(Some(st)) = child.try_wait() {
            return Err(format!("application bundle exited during startup ({st})"));
        }
        if let Ok(resp) = probe_client.get(&probe_url).send().await {
            if resp.status().is_success() || resp.status().as_u16() == 404 {
                break;
            }
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("timed out waiting for application HTTP listener readiness".to_owned());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    Ok(ManagedAppHostChild {
        target_name: bundle.target_name,
        object_id: bundle.object_id,
        manifest_sha256: bundle.manifest_sha256,
        route_prefix: clean_prefix,
        strip_prefix,
        upstream_url,
        child,
        _staging_guard: bundle._staging_guard.take(),
    })
}

async fn proxy_app_request(State(state): State<Arc<AppProxyState>>, req: Request) -> Response {
    let (mut parts, body) = req.into_parts();
    if parts.method == Method::OPTIONS {
        return with_app_cors(StatusCode::NO_CONTENT.into_response());
    }

    let raw_tok = extract_raw_token_from_headers_or_query(&parts.headers, parts.uri.query());
    if let Some(ref tok) = raw_tok {
        if is_opaque_api_key(tok) {
            match resolve_standalone_credential(Some(tok), &state.secrets) {
                Ok(cred) => {
                    if let Ok(hv) = HeaderValue::from_str(&cred.translated_jwt) {
                        parts.headers.insert(HeaderName::from_static("apikey"), hv);
                    }
                    if let Ok(hv) =
                        HeaderValue::from_str(&format!("Bearer {}", cred.translated_jwt))
                    {
                        parts.headers.insert(axum::http::header::AUTHORIZATION, hv);
                    }
                }
                Err(msg) => {
                    return with_app_cors(
                        (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "error": "unauthorized", "message": msg })),
                        )
                            .into_response(),
                    );
                }
            }
        }
    }

    let orig_path = parts.uri.path();
    let forward_path = if state.strip_prefix {
        let stripped = orig_path
            .strip_prefix(&state.route_prefix)
            .unwrap_or(orig_path);
        if stripped.is_empty() {
            "/"
        } else {
            stripped
        }
    } else {
        orig_path
    };
    let target = match parts.uri.query().filter(|q| !q.is_empty()) {
        Some(q) => format!("{}{forward_path}?{q}", state.upstream_url),
        None => format!("{}{forward_path}", state.upstream_url),
    };

    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut builder = state.http.request(method, &target);
    let mut fwd = HeaderMap::new();
    sanitize_proxy_request_headers(&parts.headers, &mut fwd);
    for (k, v) in &fwd {
        builder = builder.header(k, v);
    }
    builder = builder.body(reqwest::Body::wrap_stream(body.into_data_stream()));

    match builder.send().await {
        Ok(up) => {
            let status =
                StatusCode::from_u16(up.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let hdrs = up.headers().clone();
            let mut out = Response::new(Body::from_stream(up.bytes_stream()));
            *out.status_mut() = status;
            append_upstream_response_headers(&hdrs, out.headers_mut());
            with_app_cors(out)
        }
        Err(e) => with_app_cors(
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "APP_UPSTREAM_ERROR", "message": e.to_string() })),
            )
                .into_response(),
        ),
    }
}

fn with_app_cors(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.entry("access-control-allow-origin")
        .or_insert_with(|| HeaderValue::from_static("*"));
    h.entry("access-control-allow-methods").or_insert_with(|| {
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD")
    });
    h.entry("access-control-allow-headers").or_insert_with(|| {
        HeaderValue::from_static(
            "authorization, apikey, content-type, x-client-info, idempotency-key, x-supacloud-idempotency-key",
        )
    });
    resp
}

pub fn build_app_bundle_proxy_router(state: Arc<AppProxyState>) -> Router {
    let prefix = state.route_prefix.clone();
    let wildcard = format!("{prefix}/{{*rest}}");
    let slash = format!("{prefix}/");
    Router::new()
        .route(&prefix, any(proxy_app_request))
        .route(&slash, any(proxy_app_request))
        .route(&wildcard, any(proxy_app_request))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    fn write_test_tar_zst(entries: &BTreeMap<String, Vec<u8>>) -> Vec<u8> {
        let mut enc = zstd::stream::write::Encoder::new(Vec::new(), 1).unwrap();
        for (path, content) in entries {
            let size = content.len() as u64;
            if path.len() > 100 {
                let body = format!(" path={path}\n");
                let mut total = body.len() + 1;
                while total.to_string().len() + body.len() != total {
                    total = total.to_string().len() + body.len();
                }
                let pax = format!("{total}{body}").into_bytes();
                let pax_hdr = make_ustar_hdr("PaxHeaders/entry", b'x', pax.len() as u64);
                enc.write_all(&pax_hdr).unwrap();
                enc.write_all(&pax).unwrap();
                let rem = pax.len() % 512;
                if rem != 0 {
                    enc.write_all(&vec![0u8; 512 - rem]).unwrap();
                }
            }
            let hdr = make_ustar_hdr(path, b'0', size);
            enc.write_all(&hdr).unwrap();
            enc.write_all(content).unwrap();
            let rem = (size % 512) as usize;
            if rem != 0 {
                enc.write_all(&vec![0u8; 512 - rem]).unwrap();
            }
        }
        enc.write_all(&[0u8; 1024]).unwrap();
        enc.finish().unwrap()
    }

    fn make_ustar_hdr(name: &str, typeflag: u8, size: u64) -> [u8; 512] {
        let mut h = [0u8; 512];
        let nb = name.as_bytes();
        let cl = nb.len().min(100);
        h[..cl].copy_from_slice(&nb[..cl]);
        h[100..107].copy_from_slice(b"0000644");
        h[108..115].copy_from_slice(b"0000000");
        h[116..123].copy_from_slice(b"0000000");
        let sz = format!("{size:011o}");
        h[124..135].copy_from_slice(sz.as_bytes());
        h[136..147].copy_from_slice(b"00000000000");
        h[148..156].fill(b' ');
        h[156] = typeflag;
        h[257..263].copy_from_slice(b"ustar\0");
        h[263..265].copy_from_slice(b"00");
        let sum: u64 = h.iter().map(|&b| u64::from(b)).sum();
        let chk = format!("{sum:06o}\0 ");
        h[148..156].copy_from_slice(chk.as_bytes());
        h
    }

    fn build_sample_app_tar_zst(index_js: &str) -> Vec<u8> {
        let planned_target = json!({
            "entrypoint": "bundle/index.js",
            "kind": "http",
            "name": "api"
        });
        let target_meta = canonical_json(&json!({
            "deploymentReady": false,
            "entryKind": "bun-http-application",
            "target": planned_target,
        }))
        .into_bytes();
        let idx_bytes = index_js.as_bytes().to_vec();
        let files_meta = json!([
            {
                "bytes": idx_bytes.len(),
                "path": "bundle/index.js",
                "sha256": sha256_hex(&idx_bytes),
            },
            {
                "bytes": target_meta.len(),
                "path": "bundle/target.json",
                "sha256": sha256_hex(&target_meta),
            }
        ]);
        let input_digest = "b".repeat(64);
        let object_id = delivery_object_digest(&input_digest, "bun-http-application", &files_meta);
        let manifest = json!({
            "deploymentReady": false,
            "objects": [{
                "entryKind": "bun-http-application",
                "entrypoint": "bundle/index.js",
                "files": files_meta,
                "inputDigest": input_digest,
                "name": "api",
                "objectId": object_id,
            }],
            "plan": { "targets": [planned_target] },
            "producer": "@supacloud/compiler/delivery-build-v1",
            "schemaVersion": 1
        });
        let mut entries = BTreeMap::new();
        entries.insert(
            "delivery.manifest.json".to_owned(),
            canonical_json(&manifest).into_bytes(),
        );
        entries.insert(
            "expected_objects.json".to_owned(),
            canonical_json(&json!({ "api": object_id })).into_bytes(),
        );
        entries.insert(format!("objects/{object_id}/bundle/index.js"), idx_bytes);
        entries.insert(
            format!("objects/{object_id}/bundle/target.json"),
            target_meta,
        );
        write_test_tar_zst(&entries)
    }

    #[test]
    fn zero_eval_verifier_conforms_to_shared_golden_vectors() {
        let raw = include_str!("../../contracts/contracts/zero-eval-bundle.vectors.json");
        let doc: Value = serde_json::from_str(raw).expect("valid vectors");
        for case in doc["cases"].as_array().expect("cases") {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let code = case["code"].as_str().expect("code");
            let expected = case["expected"].as_str().expect("expected");
            let actual = match verify_zero_eval_and_zero_elysia_bundle_source(code) {
                Ok(()) => "ok",
                Err("APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN") => "reject_elysia",
                Err(_) => "reject_zero_eval",
            };
            assert_eq!(actual, expected, "vector '{name}' mismatch");
        }
    }

    #[test]
    fn loads_valid_tar_zst_bundle_and_rejects_eval_poisoned_bundle() {
        let tmp = tempfile::tempdir().unwrap();
        let clean_tar = build_sample_app_tar_zst(
            "import { serve } from 'bun';\nserve({ port: 0, fetch() { return new Response('ok'); } });\n",
        );
        let clean_path = tmp.path().join("clean-app.tar.zst");
        fs::write(&clean_path, clean_tar).unwrap();

        let loaded =
            load_verified_application_bundle(&clean_path, None, &tmp.path().join("cache")).unwrap();
        assert_eq!(loaded.target_name, "api");
        assert!(loaded.entrypoint_path.is_file());

        let poisoned_tar = build_sample_app_tar_zst("export const bad = eval('1 + 1');\n");
        let poisoned_path = tmp.path().join("poisoned-app.tar.zst");
        fs::write(&poisoned_path, poisoned_tar).unwrap();
        let err = load_verified_application_bundle(&poisoned_path, None, &tmp.path().join("cache"))
            .expect_err("eval bundle must be rejected");
        assert!(err.contains("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED"));
    }

    #[test]
    fn route_prefix_rejects_reserved_supacloud_planes() {
        assert_eq!(normalize_route_prefix("api").unwrap(), "/api");
        assert_eq!(normalize_route_prefix("/v1/orders/").unwrap(), "/v1/orders");
        assert!(normalize_route_prefix("/").is_err());
        assert!(normalize_route_prefix("/rest/v1").is_err());
        assert!(normalize_route_prefix("/auth").is_err());
    }
}
