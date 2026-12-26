//! Hardened Stage-2 node-local sandboxed Bun binary derivation (`l1-balanced`, `l2-strict`,
//! `l3-native-aot`), zero-eval & zero-Elysia bundle verification, `pureAot` fallback
//! compatibility gating, toolchain/ABI attestation, and content-addressed binary caching.

use crate::application_release::VerifiedExecutableObject;
use crate::frontend_release::{canonical_json, sha256_hex};
use crate::tar_zst::is_lower_hex_sha256;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub const APPLICATION_DERIVED_CACHE_ROOT: &str = "/var/supacloud/application-derived-cache";
pub const OPTIONAL_AOT_TS_ENTRYPOINT: &str = "bundle/index.aot.ts";
pub const STAGE2_COMPILE_TIMEOUT_MS: u64 = 60_000;
pub const STAGE2_TOOLCHAIN_PROBE_TIMEOUT_MS: u64 = 5_000;
pub const STAGE2_MAX_BINARY_BYTES: u64 = 256 * 1024 * 1024;
const CACHE_METADATA_MAX_BYTES: u64 = 16_384;
const STAGE2_MAX_LOG_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Default)]
pub enum ApplicationDeliveryTier {
    #[default]
    #[serde(rename = "js-bundle")]
    JsBundle,
    #[serde(rename = "l1-balanced")]
    L1Balanced,
    #[serde(rename = "l2-strict")]
    L2Strict,
    #[serde(rename = "l3-native-aot")]
    L3NativeAot,
}

impl ApplicationDeliveryTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::JsBundle => "js-bundle",
            Self::L1Balanced => "l1-balanced",
            Self::L2Strict => "l2-strict",
            Self::L3NativeAot => "l3-native-aot",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "js-bundle" => Some(Self::JsBundle),
            "l1-balanced" => Some(Self::L1Balanced),
            "l2-strict" => Some(Self::L2Strict),
            "l3-native-aot" => Some(Self::L3NativeAot),
            _ => None,
        }
    }

    pub fn is_default(self) -> bool {
        matches!(self, Self::JsBundle)
    }

    pub fn is_derived_binary(self) -> bool {
        !self.is_default()
    }

    pub fn compile_mode_flag(self) -> Option<&'static str> {
        match self {
            Self::JsBundle => None,
            Self::L1Balanced | Self::L2Strict => Some("--bytecode"),
            Self::L3NativeAot => Some("--aot"),
        }
    }

    pub fn pure_aot(self) -> bool {
        matches!(self, Self::L2Strict | Self::L3NativeAot)
    }
}

pub fn is_default_delivery_tier(tier: &ApplicationDeliveryTier) -> bool {
    tier.is_default()
}

#[derive(Debug, Clone)]
pub struct Stage2DeriveOptions {
    pub derived_cache_root: PathBuf,
    pub bun_executable_override: Option<PathBuf>,
    pub timeout_ms: u64,
    pub max_output_bytes: u64,
    pub pgo_order_override: Option<Vec<u8>>,
}

impl Default for Stage2DeriveOptions {
    fn default() -> Self {
        Self {
            derived_cache_root: PathBuf::from(APPLICATION_DERIVED_CACHE_ROOT),
            bun_executable_override: None,
            timeout_ms: STAGE2_COMPILE_TIMEOUT_MS,
            max_output_bytes: STAGE2_MAX_BINARY_BYTES,
            pgo_order_override: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BunToolchainAbi {
    pub bun_version: String,
    pub bun_revision: String,
    pub os: String,
    pub arch: String,
    pub libc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct CachedDerivedBinaryMeta {
    schema: String,
    cache_key: String,
    object_id: String,
    entrypoint: String,
    bundle_sha256: String,
    tier: ApplicationDeliveryTier,
    pure_aot: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pgo_order_sha256: Option<String>,
    binary_sha256: String,
    bytes: u64,
    toolchain: BunToolchainAbi,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stage2SelectedSource {
    pub source_entrypoint: String,
    pub source_sha256: String,
}

#[derive(Debug, Clone)]
pub struct Stage2DerivedArtifact {
    pub target: String,
    pub object_id: String,
    pub source_entrypoint: String,
    pub tier: ApplicationDeliveryTier,
    pub cache_key: String,
    pub cache_hit: bool,
    pub binary_sha256: String,
    pub bytes_len: u64,
    pub binary_bytes: Vec<u8>,
}

static ELYSIA_MARKER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bElysiaAdapter\b").expect("elysia marker regex"));
static DYNAMIC_FN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[^.\w$])(?:new\s+)?Function\s*\(").expect("dynamic fn regex")
});
static DIRECT_EVAL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|[^.\w$])eval\s*\(").expect("eval regex"));
static DYNAMIC_IMPORT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|[^.\w$])import\s*\(").expect("dynamic import regex"));
static DYNAMIC_REQUIRE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:^|[^.\w$])(?:__require|require)\s*\(\s*[^"'\s)]"#)
        .expect("dynamic require regex")
});
static IMPORT_META_REQUIRE_DYNAMIC_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\bimport\.meta\.require\s*\(\s*[^"'\s)]"#)
        .expect("import meta require dynamic regex")
});
static DLOPEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bdlopen\s*\(").expect("dlopen regex"));
static STATIC_SPECIFIER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?:\bfrom\s*|\bimport\s*|\b(?:__require|require)\s*\(\s*|\bimport\.meta\.require\s*\(\s*)(["'])([^"'\r\n]+)(["'])"#,
    )
    .expect("specifier regex")
});
static FALLBACK_BOUNDARY_PROP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?:^|[,{\s])(?:body|params|query|headers|cookie|response|ndjson|sse|input|output)\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)",
    )
    .expect("fallback prop regex")
});
static MAP_PROP_START_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[,{\s])(?:responses|sse)\s*:\s*\{").expect("map prop start regex")
});
static MAP_TOP_LEVEL_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9_$]+)\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)"#)
        .expect("map top level key regex")
});

const REGEX_PRECEDING_KEYWORDS: &[&str] = &[
    "return",
    "throw",
    "case",
    "delete",
    "void",
    "typeof",
    "instanceof",
    "in",
    "of",
    "new",
    "yield",
    "await",
    "else",
    "do",
];

fn try_mask_regex_literal(
    source: &str,
    slash_idx: usize,
    mask_literals: bool,
) -> Option<(usize, String)> {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut j = slash_idx + 1;
    let mut in_char_class = false;
    while j < len {
        let b = bytes[j];
        if b == b'\n' || b == b'\r' {
            return None;
        }
        if b == b'\\' {
            j += 1;
            if j >= len || bytes[j] == b'\n' || bytes[j] == b'\r' {
                return None;
            }
            let escaped = source[j..].chars().next()?;
            j += escaped.len_utf8();
            continue;
        }
        if b == b'[' {
            in_char_class = true;
            j += 1;
            continue;
        }
        if b == b']' {
            in_char_class = false;
            j += 1;
            continue;
        }
        if b == b'/' && !in_char_class {
            let mut end = j + 1;
            while end < len && bytes[end].is_ascii_alphabetic() {
                end += 1;
            }
            if !mask_literals {
                return Some((end, source[slash_idx..end].to_owned()));
            }
            let body_len = (j - slash_idx - 1).max(1);
            let flags = std::str::from_utf8(&bytes[j + 1..end]).unwrap_or("");
            return Some((end, format!("/{}/{flags}", " ".repeat(body_len))));
        }
        let ch = source[j..].chars().next()?;
        j += ch.len_utf8();
    }
    None
}

fn scan_js_lexically(source: &str, mask_literals: bool) -> String {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut template_brace_depths: Vec<usize> = Vec::new();
    let mut brace_depth: usize = 0;
    let mut prev_token = String::new();
    let mut prev_word = String::new();
    let mut i = 0;

    let can_start_regex = |prev_tok: &str, prev_w: &str| -> bool {
        if prev_tok.is_empty() {
            return true;
        }
        if !prev_w.is_empty() {
            return REGEX_PRECEDING_KEYWORDS.contains(&prev_w);
        }
        if prev_tok == "++" || prev_tok == "--" {
            return false;
        }
        prev_tok.len() == 1 && "([{:;,=?!&|^~<>+-*%".contains(prev_tok)
    };

    let consume_template_body = |idx: &mut usize,
                                 out_buf: &mut String,
                                 prev_tok: &mut String,
                                 prev_w: &mut String,
                                 depths: &mut Vec<usize>,
                                 b_depth: &mut usize| {
        while *idx < len {
            let c = bytes[*idx];
            if c == b'\\' {
                *idx += 1;
                if *idx < len {
                    let escaped = source[*idx..].chars().next().unwrap_or(' ');
                    if mask_literals {
                        out_buf.push(' ');
                        out_buf.push(if escaped == '\n' { '\n' } else { ' ' });
                    } else {
                        out_buf.push('\\');
                        out_buf.push(escaped);
                    }
                    *idx += escaped.len_utf8();
                } else if mask_literals {
                    out_buf.push(' ');
                } else {
                    out_buf.push('\\');
                }
                continue;
            }
            if c == b'`' {
                out_buf.push('`');
                *prev_tok = "`".to_owned();
                prev_w.clear();
                *idx += 1;
                return;
            }
            if c == b'$' && bytes.get(*idx + 1) == Some(&b'{') {
                out_buf.push_str("${");
                *prev_tok = "{".to_owned();
                prev_w.clear();
                *idx += 2;
                depths.push(*b_depth);
                *b_depth += 1;
                return;
            }
            let ch = source[*idx..].chars().next().unwrap_or(' ');
            if mask_literals {
                out_buf.push(if ch == '\n' { '\n' } else { ' ' });
            } else {
                out_buf.push(ch);
            }
            *idx += ch.len_utf8();
        }
    };

    while i < len {
        let ch_b = bytes[i];
        let next_b = bytes.get(i + 1).copied();

        if ch_b == b'/' && next_b == Some(b'/') {
            out.push_str("  ");
            i += 2;
            while i < len && bytes[i] != b'\n' {
                let c = source[i..].chars().next().unwrap_or(' ');
                out.push(' ');
                i += c.len_utf8();
            }
            continue;
        }
        if ch_b == b'/' && next_b == Some(b'*') {
            out.push_str("  ");
            i += 2;
            while i < len && !(bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/')) {
                if bytes[i] == b'\n' {
                    out.push('\n');
                    i += 1;
                } else {
                    let c = source[i..].chars().next().unwrap_or(' ');
                    out.push(' ');
                    i += c.len_utf8();
                }
            }
            if i < len {
                out.push_str("  ");
                i += 2;
            }
            continue;
        }
        if ch_b == b'/'
            && next_b != Some(b'/')
            && next_b != Some(b'*')
            && can_start_regex(&prev_token, &prev_word)
        {
            if let Some((next_idx, scanned)) = try_mask_regex_literal(source, i, mask_literals) {
                out.push_str(&scanned);
                prev_token = "/".to_owned();
                prev_word.clear();
                i = next_idx;
                continue;
            }
        }
        if ch_b == b'"' || ch_b == b'\'' {
            let quote = ch_b as char;
            out.push(quote);
            i += 1;
            while i < len {
                let cur = bytes[i];
                if cur == b'\\' {
                    i += 1;
                    if i < len {
                        let escaped = source[i..].chars().next().unwrap_or(' ');
                        if mask_literals {
                            out.push(' ');
                            out.push(if escaped == '\n' { '\n' } else { ' ' });
                        } else {
                            out.push('\\');
                            out.push(escaped);
                        }
                        i += escaped.len_utf8();
                    } else if mask_literals {
                        out.push(' ');
                    } else {
                        out.push('\\');
                    }
                    continue;
                }
                if cur == ch_b {
                    out.push(quote);
                    i += 1;
                    break;
                }
                let c = source[i..].chars().next().unwrap_or(' ');
                if mask_literals {
                    out.push(if c == '\n' { '\n' } else { ' ' });
                } else {
                    out.push(c);
                }
                i += c.len_utf8();
            }
            prev_token = quote.to_string();
            prev_word.clear();
            continue;
        }
        if ch_b == b'`' {
            out.push('`');
            i += 1;
            consume_template_body(
                &mut i,
                &mut out,
                &mut prev_token,
                &mut prev_word,
                &mut template_brace_depths,
                &mut brace_depth,
            );
            continue;
        }
        if ch_b == b'{' {
            brace_depth += 1;
            out.push('{');
            prev_token = "{".to_owned();
            prev_word.clear();
            i += 1;
            continue;
        }
        if ch_b == b'}' {
            brace_depth = brace_depth.saturating_sub(1);
            if template_brace_depths.last().copied() == Some(brace_depth) {
                template_brace_depths.pop();
                out.push('}');
                i += 1;
                consume_template_body(
                    &mut i,
                    &mut out,
                    &mut prev_token,
                    &mut prev_word,
                    &mut template_brace_depths,
                    &mut brace_depth,
                );
                continue;
            }
            out.push('}');
            prev_token = "}".to_owned();
            prev_word.clear();
            i += 1;
            continue;
        }
        if ch_b.is_ascii_whitespace() {
            out.push(ch_b as char);
            i += 1;
            continue;
        }
        if ch_b.is_ascii_alphabetic() || ch_b == b'_' || ch_b == b'$' {
            let start = i;
            i += 1;
            while i < len
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$')
            {
                i += 1;
            }
            let word = &source[start..i];
            out.push_str(word);
            prev_token = "id".to_owned();
            prev_word = word.to_owned();
            continue;
        }
        if (ch_b == b'+' && next_b == Some(b'+')) || (ch_b == b'-' && next_b == Some(b'-')) {
            let op = &source[i..i + 2];
            out.push_str(op);
            prev_token = op.to_owned();
            prev_word.clear();
            i += 2;
            continue;
        }
        let ch = source[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        prev_token = ch.to_string();
        prev_word.clear();
        i += ch.len_utf8();
    }
    out
}

/// Strips JS comments without masking string literals so static import/require specifiers can be inspected.
fn strip_js_comments_preserving_strings(source: &str) -> String {
    scan_js_lexically(source, false)
}

/// Masks comments, regex literal bodies, and non-interpolated string characters with spaces
/// while keeping `${...}` template expression payloads unmasked.
pub fn strip_js_comments_and_string_payloads(source: &str) -> String {
    scan_js_lexically(source, true)
}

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

pub fn verify_zero_eval_and_zero_elysia_js(source: &str) -> Result<(), String> {
    let executable = strip_js_comments_and_string_payloads(source);
    if ELYSIA_MARKER_RE.is_match(&executable) {
        return Err("APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN".to_owned());
    }
    if DYNAMIC_FN_RE.is_match(&executable)
        || DIRECT_EVAL_RE.is_match(&executable)
        || DYNAMIC_IMPORT_RE.is_match(&executable)
        || DYNAMIC_REQUIRE_RE.is_match(&executable)
        || IMPORT_META_REQUIRE_DYNAMIC_RE.is_match(&executable)
        || DLOPEN_RE.is_match(&executable)
    {
        return Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned());
    }

    let comment_free = strip_js_comments_preserving_strings(source);
    for caps in STATIC_SPECIFIER_RE.captures_iter(&comment_free) {
        let open_q = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let spec = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let close_q = caps.get(3).map(|m| m.as_str()).unwrap_or("");
        if open_q != close_q || spec.is_empty() {
            continue;
        }
        let lower = spec.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "vm" | "node:vm" | "vm/promises" | "node:vm/promises" | "bun:ffi"
        ) || lower.ends_with(".node")
            || lower.contains(".node?")
            || lower.contains(".node#")
            || !is_allowed_runtime_builtin(spec)
        {
            return Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned());
        }
    }
    Ok(())
}

fn is_allowed_non_fallback_ident(ident: &str) -> bool {
    matches!(ident, "true" | "false" | "Record" | "unknown" | "undefined")
        || ident.starts_with("__aot")
}

fn has_fallback_in_map_blocks(masked: &str) -> bool {
    for mat in MAP_PROP_START_RE.find_iter(masked) {
        let open_brace_idx = mat.end() - 1;
        let bytes = masked.as_bytes();
        let mut depth: usize = 0;
        let mut close_brace_idx: Option<usize> = None;
        for (offset, &b) in bytes[open_brace_idx..].iter().enumerate() {
            if b == b'{' {
                depth += 1;
            } else if b == b'}' {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    close_brace_idx = Some(open_brace_idx + offset);
                    break;
                }
            }
        }
        let Some(end_idx) = close_brace_idx else {
            return true;
        };
        let body = &masked[open_brace_idx + 1..end_idx];
        let mut entry_depth: usize = 0;
        let mut entry_start: usize = 0;
        for (idx, b) in body.bytes().enumerate() {
            match b {
                b'{' | b'[' | b'(' => entry_depth += 1,
                b'}' | b']' | b')' => entry_depth = entry_depth.saturating_sub(1),
                b',' if entry_depth == 0 => {
                    let segment = &body[entry_start..idx];
                    if let Some(caps) = MAP_TOP_LEVEL_KEY_RE.captures(segment) {
                        let ident = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                        if !ident.is_empty() && !is_allowed_non_fallback_ident(ident) {
                            return true;
                        }
                    }
                    entry_start = idx + 1;
                }
                _ => {}
            }
        }
        let tail = &body[entry_start..];
        if let Some(caps) = MAP_TOP_LEVEL_KEY_RE.captures(tail) {
            let ident = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            if !ident.is_empty() && !is_allowed_non_fallback_ident(ident) {
                return true;
            }
        }
    }
    false
}

fn generated_application_has_aot_fallbacks(app_ts_source: &str) -> bool {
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
    let masked = strip_js_comments_and_string_payloads(slice);
    for caps in FALLBACK_BOUNDARY_PROP_RE.captures_iter(&masked) {
        let ident = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        if !ident.is_empty() && !is_allowed_non_fallback_ident(ident) {
            return true;
        }
    }
    has_fallback_in_map_blocks(&masked)
}

/// Validates that a Stage-1 `VerifiedExecutableObject` satisfies all zero-eval, zero-Elysia,
/// and (for `l2-strict` / `l3-native-aot`) 100% static `pureAot` invariants before Stage-2 derivation,
/// and selects the optimal verified Stage-1 compilation source (`bundle/index.aot.ts` when
/// `tier == L3NativeAot` and present, falling back to `obj.entrypoint` = `bundle/index.js`).
pub fn select_stage2_bundle_source_for_tier(
    obj: &VerifiedExecutableObject,
    tier: ApplicationDeliveryTier,
) -> Result<Stage2SelectedSource, String> {
    if !tier.is_derived_binary() {
        return Ok(Stage2SelectedSource {
            source_entrypoint: String::new(),
            source_sha256: String::new(),
        });
    }
    if !matches!(
        obj.entry_kind.as_str(),
        "bun-http-application" | "bun-worker-application"
    ) {
        return Err("APPLICATION_DELIVERY_TIER_UNSUPPORTED_TARGET".to_owned());
    }

    let Some(bundle_bytes) = obj.files.get(&obj.entrypoint) else {
        return Err("APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned());
    };
    let bundle_source = std::str::from_utf8(bundle_bytes)
        .map_err(|_| "APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())?;
    let bundle_sha256 = sha256_hex(bundle_bytes);

    if let Some(app_manifest_bytes) = obj.files.get("bundle/app.manifest.json") {
        let manifest_val: Value = serde_json::from_slice(app_manifest_bytes)
            .map_err(|_| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned())?;
        if let Some(adapter) = manifest_val
            .pointer("/executionPlan/host/adapter")
            .and_then(Value::as_str)
        {
            if adapter != "bun-native" {
                return Err("APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN".to_owned());
            }
        }
    }

    verify_zero_eval_and_zero_elysia_js(bundle_source)?;

    if tier.pure_aot() {
        let mut saw_pure_aot_evidence = false;
        if let Some(trust_bytes) = obj.files.get("bundle/trust-axioms.manifest.json") {
            saw_pure_aot_evidence = true;
            let trust_val: Value = serde_json::from_slice(trust_bytes)
                .map_err(|_| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned())?;
            let fb_count = trust_val
                .pointer("/summary/aotFallbackCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let fb_arr_non_empty = trust_val
                .get("aotFallbacks")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty());
            if fb_count > 0 || fb_arr_non_empty {
                return Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE".to_owned());
            }
        }
        if let Some(aot_meta_bytes) = obj.files.get("bundle/aot.json") {
            saw_pure_aot_evidence = true;
            let aot_val: Value = serde_json::from_slice(aot_meta_bytes)
                .map_err(|_| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned())?;
            if aot_val.get("pureAotCompatible").and_then(Value::as_bool) == Some(false)
                || aot_val
                    .get("aotFallbackCount")
                    .and_then(Value::as_u64)
                    .is_some_and(|n| n > 0)
            {
                return Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE".to_owned());
            }
        }
        if let Some(app_ts_bytes) = obj.files.get("generated/application.ts") {
            saw_pure_aot_evidence = true;
            let app_ts = std::str::from_utf8(app_ts_bytes)
                .map_err(|_| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned())?;
            if generated_application_has_aot_fallbacks(app_ts) {
                return Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE".to_owned());
            }
        }
        if !saw_pure_aot_evidence {
            return Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE".to_owned());
        }
    }

    if matches!(tier, ApplicationDeliveryTier::L3NativeAot) {
        if let Some(aot_ts_bytes) = obj.files.get(OPTIONAL_AOT_TS_ENTRYPOINT) {
            let aot_ts_source = std::str::from_utf8(aot_ts_bytes)
                .map_err(|_| "APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())?;
            verify_zero_eval_and_zero_elysia_js(aot_ts_source)?;
            return Ok(Stage2SelectedSource {
                source_entrypoint: OPTIONAL_AOT_TS_ENTRYPOINT.to_owned(),
                source_sha256: sha256_hex(aot_ts_bytes),
            });
        }
    }

    Ok(Stage2SelectedSource {
        source_entrypoint: obj.entrypoint.clone(),
        source_sha256: bundle_sha256,
    })
}

/// Validates that a Stage-1 `VerifiedExecutableObject` satisfies all zero-eval, zero-Elysia,
/// and (for `l2-strict` / `l3-native-aot`) 100% static `pureAot` invariants before Stage-2 derivation.
/// Returns the verified selected Stage-1 source SHA-256 hex digest.
pub fn verify_stage2_bundle_for_tier(
    obj: &VerifiedExecutableObject,
    tier: ApplicationDeliveryTier,
) -> Result<String, String> {
    select_stage2_bundle_source_for_tier(obj, tier).map(|s| s.source_sha256)
}

pub fn detect_host_libc() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        "linux" => {
            for dir in ["/lib", "/lib64", "/usr/lib"] {
                if let Ok(entries) = fs::read_dir(dir) {
                    let mut saw_glibc = false;
                    for ent in entries.flatten() {
                        let name = ent.file_name().to_string_lossy().into_owned();
                        if name.starts_with("ld-musl-") {
                            return "musl";
                        }
                        if name.starts_with("ld-linux") || name.starts_with("libc.so.") {
                            saw_glibc = true;
                        }
                    }
                    if saw_glibc {
                        return "glibc";
                    }
                }
            }
            "glibc"
        }
        _ => "unknown",
    }
}

fn is_clean_absolute_path(path: &Path) -> bool {
    path.is_absolute()
        && path.components().all(|c| {
            matches!(
                c,
                Component::RootDir | Component::Normal(_) | Component::Prefix(_)
            )
        })
}

fn resolve_controlled_stage2_paths(
    expected_bun_version: &str,
    options: &Stage2DeriveOptions,
) -> Result<(PathBuf, PathBuf), String> {
    let canonical_bun = PathBuf::from(format!("/opt/supacloud/bun/{expected_bun_version}/bun"));
    let canonical_cache = PathBuf::from(APPLICATION_DERIVED_CACHE_ROOT);
    let euid = rustix::process::geteuid().as_raw();

    if euid == 0 {
        // Root daemons never trust custom executable or cache directory overrides.
        return Ok((canonical_bun, canonical_cache));
    }

    let env_bun = std::env::var("SUPACLOUD_BUN_EXECUTABLE")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let chosen_bun = options
        .bun_executable_override
        .clone()
        .or(env_bun)
        .unwrap_or(canonical_bun);
    if !is_clean_absolute_path(&chosen_bun) {
        return Err("APPLICATION_STAGE2_TOOLCHAIN_UNTRUSTED".to_owned());
    }
    if !is_clean_absolute_path(&options.derived_cache_root) {
        return Err("APPLICATION_STAGE2_CACHE_INVALID".to_owned());
    }
    Ok((chosen_bun, options.derived_cache_root.clone()))
}

fn drain_pipe_bounded<R: Read>(mut reader: R, limit: usize) -> Vec<u8> {
    let mut captured = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if captured.len() < limit {
                    let take = (limit - captured.len()).min(n);
                    captured.extend_from_slice(&buf[..take]);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    captured
}

fn wait_child_bounded(
    mut child: std::process::Child,
    timeout_ms: u64,
) -> Result<std::process::Output, String> {
    let stdout_handle = child
        .stdout
        .take()
        .map(|s| std::thread::spawn(move || drain_pipe_bounded(s, STAGE2_MAX_LOG_BYTES)));
    let stderr_handle = child
        .stderr
        .take()
        .map(|s| std::thread::spawn(move || drain_pipe_bounded(s, STAGE2_MAX_LOG_BYTES)));

    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(100));
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(h) = stdout_handle {
                        let _ = h.join();
                    }
                    if let Some(h) = stderr_handle {
                        let _ = h.join();
                    }
                    return Err("TIMEOUT".to_owned());
                }
                let sleep_for = (deadline - now).min(Duration::from_millis(20));
                std::thread::sleep(sleep_for);
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(h) = stdout_handle {
                    let _ = h.join();
                }
                if let Some(h) = stderr_handle {
                    let _ = h.join();
                }
                return Err(e.to_string());
            }
        }
    };
    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

pub fn probe_bun_toolchain_abi(
    bun_executable: &Path,
    expected_bun_version: &str,
) -> Result<BunToolchainAbi, String> {
    let child = Command::new(bun_executable)
        .arg("--revision")
        .env_clear()
        .env(
            "PATH",
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        )
        .env("LANG", "C")
        .env("LC_ALL", "C")
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "APPLICATION_STAGE2_TOOLCHAIN_UNAVAILABLE".to_owned())?;

    let output = wait_child_bounded(child, STAGE2_TOOLCHAIN_PROBE_TIMEOUT_MS)
        .map_err(|_| "APPLICATION_STAGE2_TOOLCHAIN_UNAVAILABLE".to_owned())?;
    if !output.status.success() {
        return Err("APPLICATION_STAGE2_TOOLCHAIN_UNAVAILABLE".to_owned());
    }
    let raw = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if raw.is_empty() {
        return Err("APPLICATION_STAGE2_TOOLCHAIN_UNAVAILABLE".to_owned());
    }

    // Formats: `1.5.0+9749a871a`, `1.5.0 (9749a871a)`, or `1.5.0`
    let (bun_version, bun_revision) = if let Some((ver, rev)) = raw.split_once('+') {
        (ver.trim().to_owned(), rev.trim().to_owned())
    } else if let Some((ver, rest)) = raw.split_once(' ') {
        let rev = rest
            .trim()
            .trim_start_matches('(')
            .trim_end_matches(')')
            .trim();
        (
            ver.trim().to_owned(),
            if rev.is_empty() {
                "unknown".to_owned()
            } else {
                rev.to_owned()
            },
        )
    } else {
        (raw, "unknown".to_owned())
    };

    if bun_version != expected_bun_version {
        return Err("APPLICATION_STAGE2_TOOLCHAIN_MISMATCH".to_owned());
    }

    Ok(BunToolchainAbi {
        bun_version,
        bun_revision,
        os: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        libc: detect_host_libc().to_owned(),
    })
}

pub fn bun_semver_at_least(version: &str, min: (u64, u64, u64)) -> bool {
    let core = version.split(['-', '+']).next().unwrap_or(version);
    let mut it = core.split('.');
    let (Some(maj_s), Some(min_s), Some(pat_s)) = (it.next(), it.next(), it.next()) else {
        return false;
    };
    let (Ok(maj), Ok(minor), Ok(pat)) = (
        maj_s.parse::<u64>(),
        min_s.parse::<u64>(),
        pat_s.parse::<u64>(),
    ) else {
        return false;
    };
    (maj, minor, pat) >= min
}

fn stage2_minify_mode(tier: ApplicationDeliveryTier) -> &'static str {
    match tier {
        ApplicationDeliveryTier::L3NativeAot => "aot-full",
        _ => "bytecode-preserve-identifiers",
    }
}

pub const OPTIONAL_PGO_AOT_ORDER_PATH: &str = "bundle/pgo.aot.order";
pub const OPTIONAL_PGO_BYTECODE_ORDER_PATH: &str = "bundle/pgo.bytecode.order";
const MAX_PGO_ORDER_BYTES: usize = 16 * 1024 * 1024;

/// Normalizes a Bun 1.5 `aot-order` or `bytecode-order` profile so absolute sandbox
/// entry paths become portable relative references valid across Stage-2 hosts.
pub fn normalize_pgo_order_for_sandbox_entry(
    raw: &[u8],
    sandbox_entry_name: &str,
) -> Result<Vec<u8>, String> {
    if raw.is_empty() || raw.len() > MAX_PGO_ORDER_BYTES || raw.contains(&0) {
        return Err("APPLICATION_STAGE2_PGO_ORDER_INVALID".to_owned());
    }
    let clean_entry = sandbox_entry_name.trim();
    if clean_entry.is_empty()
        || clean_entry.contains('/')
        || clean_entry.contains('\\')
        || clean_entry.contains("..")
    {
        return Err("APPLICATION_STAGE2_PGO_ORDER_INVALID".to_owned());
    }
    let text =
        std::str::from_utf8(raw).map_err(|_| "APPLICATION_STAGE2_PGO_ORDER_INVALID".to_owned())?;
    let mut saw_content = false;
    let mut out_lines: Vec<String> = Vec::new();
    for line in text.replace("\r\n", "\n").split('\n') {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out_lines.push(String::new());
            continue;
        }
        saw_content = true;
        if let Some(rest) = trimmed.strip_prefix("E ") {
            if !rest.trim().is_empty() && !rest.trim().contains(char::is_whitespace) {
                out_lines.push(format!("E {clean_entry}"));
                continue;
            }
        }
        if let Some(after_m) = trimmed.strip_prefix("M ") {
            let mut parts = after_m.splitn(2, char::is_whitespace);
            if let (Some(idx_str), Some(path_and_rest)) = (parts.next(), parts.next()) {
                if !idx_str.is_empty() && idx_str.chars().all(|c| c.is_ascii_digit()) {
                    let trimmed_rest = path_and_rest.trim_start();
                    let path_end = trimmed_rest
                        .find(char::is_whitespace)
                        .unwrap_or(trimmed_rest.len());
                    let raw_path = &trimmed_rest[..path_end];
                    let suffix = &trimmed_rest[path_end..];
                    let norm_path = raw_path.replace('\\', "/");
                    let base = norm_path.rsplit('/').next().unwrap_or(norm_path.as_str());
                    if idx_str == "0"
                        || base == clean_entry
                        || base == "index.aot.ts"
                        || base == "index.ts"
                        || base == "index.js"
                    {
                        out_lines.push(format!("M {idx_str} {clean_entry}{suffix}"));
                        continue;
                    }
                }
            }
        }
        out_lines.push(line.to_owned());
    }
    if !saw_content {
        return Err("APPLICATION_STAGE2_PGO_ORDER_INVALID".to_owned());
    }
    let mut joined = out_lines.join("\n");
    if !joined.ends_with('\n') {
        joined.push('\n');
    }
    Ok(joined.into_bytes())
}

pub fn stage2_derived_cache_key_with_pgo(
    object_id: &str,
    entrypoint: &str,
    bundle_sha256: &str,
    tier: ApplicationDeliveryTier,
    toolchain: &BunToolchainAbi,
    pgo_order_sha256: Option<&str>,
) -> String {
    let supports_bun_1_5 = bun_semver_at_least(&toolchain.bun_version, (1, 5, 0));
    let mut payload = serde_json::Map::new();
    payload.insert("arch".to_owned(), json!(toolchain.arch));
    payload.insert("bunRevision".to_owned(), json!(toolchain.bun_revision));
    payload.insert("bunVersion".to_owned(), json!(toolchain.bun_version));
    payload.insert("bundleSha256".to_owned(), json!(bundle_sha256));
    payload.insert("entrypoint".to_owned(), json!(entrypoint));
    payload.insert("libc".to_owned(), json!(toolchain.libc));
    payload.insert("minifyMode".to_owned(), json!(stage2_minify_mode(tier)));
    payload.insert(
        "mode".to_owned(),
        json!(tier.compile_mode_flag().unwrap_or("")),
    );
    payload.insert("objectId".to_owned(), json!(object_id));
    payload.insert("os".to_owned(), json!(toolchain.os));
    if let Some(pgo_sha) = pgo_order_sha256 {
        payload.insert("pgoOrderSha256".to_owned(), json!(pgo_sha));
    }
    payload.insert("pureAot".to_owned(), json!(tier.pure_aot()));
    payload.insert(
        "schema".to_owned(),
        json!("supacloud.stage2-derived-binary.v1"),
    );
    payload.insert("tier".to_owned(), json!(tier.as_str()));
    payload.insert("trim".to_owned(), json!(supports_bun_1_5));
    sha256_hex(canonical_json(&serde_json::Value::Object(payload)).as_bytes())
}

pub fn stage2_derived_cache_key(
    object_id: &str,
    entrypoint: &str,
    bundle_sha256: &str,
    tier: ApplicationDeliveryTier,
    toolchain: &BunToolchainAbi,
) -> String {
    stage2_derived_cache_key_with_pgo(object_id, entrypoint, bundle_sha256, tier, toolchain, None)
}

fn sync_dir(path: &Path) {
    if let Ok(f) = File::open(path) {
        let _ = f.sync_all();
    }
}

fn read_nofollow_bounded(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > max_bytes {
        return Err("CACHE_ENTRY_INVALID".to_owned());
    }
    let mut f = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|e| e.to_string())?;
    let mut buf = Vec::with_capacity(meta.len() as usize);
    f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    if buf.len() as u64 != meta.len() {
        return Err("CACHE_ENTRY_INVALID".to_owned());
    }
    Ok(buf)
}

fn write_atomic_cache_file(
    dir: &Path,
    final_name: &str,
    bytes: &[u8],
    mode: u32,
) -> Result<(), String> {
    let tmp_path = dir.join(format!(".tmp-{final_name}-{}", Uuid::new_v4()));
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&tmp_path)
        .map_err(|e| e.to_string())?;
    if let Err(e) = f
        .write_all(bytes)
        .and_then(|_| f.set_permissions(fs::Permissions::from_mode(mode)))
        .and_then(|_| f.sync_all())
    {
        let _ = fs::remove_file(&tmp_path);
        return Err(e.to_string());
    }
    drop(f);
    fs::rename(&tmp_path, dir.join(final_name)).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        e.to_string()
    })
}

#[allow(clippy::too_many_arguments)]
fn try_load_cached_binary(
    cache_dir: &Path,
    cache_key: &str,
    object_id: &str,
    expected_entrypoint: &str,
    bundle_sha256: &str,
    tier: ApplicationDeliveryTier,
    expected_pgo_order_sha256: Option<&str>,
    max_output_bytes: u64,
) -> Option<(Vec<u8>, String)> {
    let dir_meta = fs::symlink_metadata(cache_dir).ok()?;
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return None;
    }
    let meta_path = cache_dir.join(format!("{cache_key}.json"));
    let bin_path = cache_dir.join(format!("{cache_key}.bin"));
    let meta_bytes = read_nofollow_bounded(&meta_path, CACHE_METADATA_MAX_BYTES).ok()?;
    let meta: CachedDerivedBinaryMeta = serde_json::from_slice(&meta_bytes).ok()?;
    if meta.schema != "supacloud.stage2-derived-binary.v1"
        || meta.cache_key != cache_key
        || meta.object_id != object_id
        || meta.entrypoint != expected_entrypoint
        || meta.bundle_sha256 != bundle_sha256
        || meta.tier != tier
        || meta.pure_aot != tier.pure_aot()
        || meta.pgo_order_sha256.as_deref() != expected_pgo_order_sha256
        || meta.bytes == 0
        || meta.bytes > max_output_bytes
        || !is_lower_hex_sha256(&meta.binary_sha256)
    {
        return None;
    }
    let bin_bytes = read_nofollow_bounded(&bin_path, max_output_bytes).ok()?;
    if bin_bytes.len() as u64 != meta.bytes || sha256_hex(&bin_bytes) != meta.binary_sha256 {
        return None;
    }
    Some((bin_bytes, meta.binary_sha256))
}

/// Derives a hardened Stage-2 standalone Bun executable for `obj` under `tier` (or loads a
/// cryptographically verified hit from the node-local content-addressed cache).
pub fn derive_or_load_cached_stage2_binary(
    obj: &VerifiedExecutableObject,
    target_name: &str,
    tier: ApplicationDeliveryTier,
    expected_bun_version: &str,
    options: &Stage2DeriveOptions,
) -> Result<Stage2DerivedArtifact, String> {
    let selected = select_stage2_bundle_source_for_tier(obj, tier)?;
    let (bun_executable, cache_root) =
        resolve_controlled_stage2_paths(expected_bun_version, options)?;
    let toolchain = probe_bun_toolchain_abi(&bun_executable, expected_bun_version)?;
    let supports_bun_1_5 = bun_semver_at_least(&toolchain.bun_version, (1, 5, 0));
    if matches!(tier, ApplicationDeliveryTier::L3NativeAot) && !supports_bun_1_5 {
        return Err("APPLICATION_DELIVERY_TIER_TOOLCHAIN_UNSUPPORTED".to_owned());
    }
    let sandbox_entry_name = if selected.source_entrypoint.ends_with(".aot.ts") {
        "index.aot.ts"
    } else if selected.source_entrypoint.ends_with(".ts") {
        "index.ts"
    } else {
        "index.js"
    };
    let normalized_pgo_order = if supports_bun_1_5 {
        let raw_pgo = options
            .pgo_order_override
            .as_deref()
            .or_else(|| match tier {
                ApplicationDeliveryTier::L3NativeAot => obj
                    .files
                    .get(OPTIONAL_PGO_AOT_ORDER_PATH)
                    .map(|v| v.as_slice()),
                ApplicationDeliveryTier::L1Balanced | ApplicationDeliveryTier::L2Strict => obj
                    .files
                    .get(OPTIONAL_PGO_BYTECODE_ORDER_PATH)
                    .map(|v| v.as_slice()),
                ApplicationDeliveryTier::JsBundle => None,
            });
        match raw_pgo {
            Some(bytes) => Some(normalize_pgo_order_for_sandbox_entry(
                bytes,
                sandbox_entry_name,
            )?),
            None => None,
        }
    } else {
        None
    };
    let pgo_order_sha256 = normalized_pgo_order.as_deref().map(sha256_hex);
    let cache_key = stage2_derived_cache_key_with_pgo(
        &obj.object_id,
        &selected.source_entrypoint,
        &selected.source_sha256,
        tier,
        &toolchain,
        pgo_order_sha256.as_deref(),
    );

    if let Some((cached_bytes, cached_sha)) = try_load_cached_binary(
        &cache_root,
        &cache_key,
        &obj.object_id,
        &selected.source_entrypoint,
        &selected.source_sha256,
        tier,
        pgo_order_sha256.as_deref(),
        options.max_output_bytes,
    ) {
        let len = cached_bytes.len() as u64;
        return Ok(Stage2DerivedArtifact {
            target: target_name.to_owned(),
            object_id: obj.object_id.clone(),
            source_entrypoint: selected.source_entrypoint,
            tier,
            cache_key,
            cache_hit: true,
            binary_sha256: cached_sha,
            bytes_len: len,
            binary_bytes: cached_bytes,
        });
    }

    fs::create_dir_all(&cache_root).map_err(|_| "APPLICATION_STAGE2_CACHE_INVALID".to_owned())?;
    let cache_meta = fs::symlink_metadata(&cache_root)
        .map_err(|_| "APPLICATION_STAGE2_CACHE_INVALID".to_owned())?;
    if cache_meta.file_type().is_symlink() || !cache_meta.is_dir() {
        return Err("APPLICATION_STAGE2_CACHE_INVALID".to_owned());
    }
    let _ = fs::set_permissions(&cache_root, fs::Permissions::from_mode(0o700));
    let real_cache_root =
        fs::canonicalize(&cache_root).map_err(|_| "APPLICATION_STAGE2_CACHE_INVALID".to_owned())?;

    let source_bytes = obj
        .files
        .get(&selected.source_entrypoint)
        .ok_or_else(|| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned())?;
    if sha256_hex(source_bytes) != selected.source_sha256 {
        return Err("APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned());
    }

    // Isolated empty sandbox directory with zero secrets, zero .env, zero node_modules
    let sandbox = tempfile::Builder::new()
        .prefix("supacloud-stage2-sandbox-")
        .tempdir()
        .map_err(|_| "APPLICATION_STAGE2_SANDBOX_UNAVAILABLE".to_owned())?;
    let work_dir = sandbox.path().join("work");
    let home_dir = sandbox.path().join("home");
    let tmp_dir = sandbox.path().join("tmp");
    let out_dir = sandbox.path().join("out");
    for d in [&work_dir, &home_dir, &tmp_dir, &out_dir] {
        fs::create_dir_all(d).map_err(|_| "APPLICATION_STAGE2_SANDBOX_UNAVAILABLE".to_owned())?;
        let _ = fs::set_permissions(d, fs::Permissions::from_mode(0o700));
    }

    let sandbox_entry = work_dir.join(sandbox_entry_name);
    fs::write(&sandbox_entry, source_bytes)
        .map_err(|_| "APPLICATION_STAGE2_SANDBOX_UNAVAILABLE".to_owned())?;
    if let Some(ref pgo_bytes) = normalized_pgo_order {
        fs::write(work_dir.join("pgo.order"), pgo_bytes)
            .map_err(|_| "APPLICATION_STAGE2_SANDBOX_UNAVAILABLE".to_owned())?;
    }
    let sandbox_out_bin = out_dir.join("derived-bin");

    let mut args = vec![
        "--no-env-file".to_owned(),
        "build".to_owned(),
        sandbox_entry_name.to_owned(),
        "--compile".to_owned(),
        "--no-compile-autoload-dotenv".to_owned(),
        "--no-compile-autoload-bunfig".to_owned(),
        "--no-compile-autoload-tsconfig".to_owned(),
        "--no-compile-autoload-package-json".to_owned(),
    ];
    match tier {
        ApplicationDeliveryTier::JsBundle => {
            return Err("APPLICATION_DELIVERY_TIER_INVALID".to_owned());
        }
        ApplicationDeliveryTier::L1Balanced => {
            args.push("--bytecode".to_owned());
            args.push("--format=esm".to_owned());
            if normalized_pgo_order.is_some() {
                args.push("--bytecode-order=pgo.order".to_owned());
            }
        }
        ApplicationDeliveryTier::L2Strict => {
            args.push("--bytecode".to_owned());
            args.push("--format=esm".to_owned());
            if normalized_pgo_order.is_some() {
                args.push("--bytecode-order=pgo.order".to_owned());
            }
            args.push("--define".to_owned());
            args.push("__SUPACLOUD_PURE_AOT__=true".to_owned());
        }
        ApplicationDeliveryTier::L3NativeAot => {
            args.push("--aot".to_owned());
            if normalized_pgo_order.is_some() {
                args.push("--aot-order=pgo.order".to_owned());
            }
            args.push("--define".to_owned());
            args.push("__SUPACLOUD_PURE_AOT__=true".to_owned());
        }
    }
    if supports_bun_1_5 {
        args.push("--trim".to_owned());
    }
    match tier {
        ApplicationDeliveryTier::L3NativeAot => {
            args.push("--minify".to_owned());
        }
        ApplicationDeliveryTier::L1Balanced | ApplicationDeliveryTier::L2Strict => {
            args.push("--minify-whitespace".to_owned());
            args.push("--minify-syntax".to_owned());
        }
        ApplicationDeliveryTier::JsBundle => {}
    }
    args.push("--outfile".to_owned());
    args.push(sandbox_out_bin.to_string_lossy().into_owned());

    let child = Command::new(&bun_executable)
        .args(&args)
        .current_dir(&work_dir)
        .env_clear()
        .env(
            "PATH",
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        )
        .env("HOME", &home_dir)
        .env("TMPDIR", &tmp_dir)
        .env("TMP", &tmp_dir)
        .env("TEMP", &tmp_dir)
        .env("LANG", "C")
        .env("LC_ALL", "C")
        .env("DO_NOT_TRACK", "1")
        .env("BUN_CONFIG_NO_CLEAR_TERMINAL", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "APPLICATION_STAGE2_COMPILE_FAILED".to_owned())?;

    let compile_out = match wait_child_bounded(child, options.timeout_ms) {
        Ok(o) => o,
        Err(ref code) if code == "TIMEOUT" => {
            return Err("APPLICATION_STAGE2_COMPILE_TIMEOUT".to_owned());
        }
        Err(_) => return Err("APPLICATION_STAGE2_COMPILE_FAILED".to_owned()),
    };
    if !compile_out.status.success() {
        return Err("APPLICATION_STAGE2_COMPILE_FAILED".to_owned());
    }

    let bin_meta = fs::symlink_metadata(&sandbox_out_bin)
        .map_err(|_| "APPLICATION_STAGE2_COMPILE_FAILED".to_owned())?;
    if bin_meta.file_type().is_symlink() || !bin_meta.is_file() || bin_meta.len() == 0 {
        return Err("APPLICATION_STAGE2_COMPILE_FAILED".to_owned());
    }
    if bin_meta.len() > options.max_output_bytes {
        return Err("APPLICATION_STAGE2_OUTPUT_TOO_LARGE".to_owned());
    }

    let binary_bytes = read_nofollow_bounded(&sandbox_out_bin, options.max_output_bytes)
        .map_err(|_| "APPLICATION_STAGE2_COMPILE_FAILED".to_owned())?;
    let bytes_len = binary_bytes.len() as u64;
    let binary_sha256 = sha256_hex(&binary_bytes);

    let cache_record = CachedDerivedBinaryMeta {
        schema: "supacloud.stage2-derived-binary.v1".to_owned(),
        cache_key: cache_key.clone(),
        object_id: obj.object_id.clone(),
        entrypoint: selected.source_entrypoint.clone(),
        bundle_sha256: selected.source_sha256,
        tier,
        pure_aot: tier.pure_aot(),
        pgo_order_sha256,
        binary_sha256: binary_sha256.clone(),
        bytes: bytes_len,
        toolchain,
    };
    let cache_record_val = serde_json::to_value(&cache_record)
        .map_err(|_| "APPLICATION_STAGE2_CACHE_INVALID".to_owned())?;
    let cache_record_canon = canonical_json(&cache_record_val);

    // Commit `.bin` BEFORE `.json` atomically via rename so readers never observe missing metadata/binary windows
    write_atomic_cache_file(
        &real_cache_root,
        &format!("{cache_key}.bin"),
        &binary_bytes,
        0o400,
    )
    .map_err(|_| "APPLICATION_STAGE2_CACHE_INVALID".to_owned())?;
    write_atomic_cache_file(
        &real_cache_root,
        &format!("{cache_key}.json"),
        cache_record_canon.as_bytes(),
        0o600,
    )
    .map_err(|_| "APPLICATION_STAGE2_CACHE_INVALID".to_owned())?;
    sync_dir(&real_cache_root);

    Ok(Stage2DerivedArtifact {
        target: target_name.to_owned(),
        object_id: obj.object_id.clone(),
        source_entrypoint: selected.source_entrypoint,
        tier,
        cache_key,
        cache_hit: false,
        binary_sha256,
        bytes_len,
        binary_bytes,
    })
}

/// Garbage-collects cached Stage-2 derived binaries whose `object_id` is not in `retain_object_ids`.
pub fn prune_stage2_derived_cache(
    cache_root: &Path,
    retain_object_ids: &BTreeSet<String>,
    dry_run: bool,
) -> Result<Vec<String>, String> {
    let meta = match fs::symlink_metadata(cache_root) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.to_string()),
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("APPLICATION_STAGE2_CACHE_INVALID".to_owned());
    }

    let mut pruned = Vec::new();
    let entries = fs::read_dir(cache_root).map_err(|e| e.to_string())?;
    for ent in entries.flatten() {
        let Ok(ft) = ent.file_type() else {
            continue;
        };
        if ft.is_symlink() || !ft.is_file() {
            continue;
        }
        let name = ent.file_name().to_string_lossy().into_owned();
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        if !is_lower_hex_sha256(stem) {
            continue;
        }
        let Ok(raw) = read_nofollow_bounded(&ent.path(), CACHE_METADATA_MAX_BYTES) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_slice::<CachedDerivedBinaryMeta>(&raw) else {
            continue;
        };
        if !retain_object_ids.contains(&parsed.object_id) {
            if !dry_run {
                let bin_path = cache_root.join(format!("{stem}.bin"));
                if let Ok(bm) = fs::symlink_metadata(&bin_path) {
                    if !bm.file_type().is_symlink() && bm.is_file() {
                        let _ = fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o600));
                        let _ = fs::remove_file(&bin_path);
                    }
                }
                let _ = fs::remove_file(ent.path());
            }
            pruned.push(stem.to_owned());
        }
    }
    if !dry_run {
        sync_dir(cache_root);
    }
    pruned.sort();
    Ok(pruned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn sample_object(
        index_js: &str,
        app_ts: Option<&str>,
        app_manifest: Option<Value>,
        trust_axioms: Option<Value>,
    ) -> VerifiedExecutableObject {
        let mut files = BTreeMap::new();
        files.insert("bundle/index.js".to_owned(), index_js.as_bytes().to_vec());
        if let Some(ts_code) = app_ts {
            files.insert(
                "generated/application.ts".to_owned(),
                ts_code.as_bytes().to_vec(),
            );
        }
        if let Some(am) = app_manifest {
            files.insert(
                "bundle/app.manifest.json".to_owned(),
                serde_json::to_vec(&am).expect("manifest json"),
            );
        }
        if let Some(ta) = trust_axioms {
            files.insert(
                "bundle/trust-axioms.manifest.json".to_owned(),
                serde_json::to_vec(&ta).expect("trust json"),
            );
        }
        VerifiedExecutableObject {
            name: "api".to_owned(),
            object_id: "c".repeat(64),
            entry_kind: "bun-http-application".to_owned(),
            entrypoint: "bundle/index.js".to_owned(),
            files,
        }
    }

    #[test]
    fn zero_eval_and_zero_elysia_scanner_ignores_comments_and_strings_but_blocks_executable_violations(
    ) {
        let clean = r#"
            // new Function("ignored") and eval("ignored") and ElysiaAdapter
            const msg = "Never use eval(x) or new Function(x) or ElysiaAdapter";
            const re = /"eval\(1\)"/u;
            export const ok = 42;
        "#;
        assert!(verify_zero_eval_and_zero_elysia_js(clean).is_ok());

        assert_eq!(
            verify_zero_eval_and_zero_elysia_js("const h = new ElysiaAdapter();"),
            Err("APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN".to_owned())
        );
        assert_eq!(
            verify_zero_eval_and_zero_elysia_js("const f = new Function('return 1');"),
            Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())
        );
        assert_eq!(
            verify_zero_eval_and_zero_elysia_js("const s = `${eval('1+1')}`;"),
            Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())
        );
        assert_eq!(
            verify_zero_eval_and_zero_elysia_js("import { dlopen } from 'bun:ffi';"),
            Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())
        );
        assert_eq!(
            verify_zero_eval_and_zero_elysia_js("import vm from 'node:vm';"),
            Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())
        );
    }

    #[test]
    fn pure_aot_tier_gate_allows_fully_static_bundles_and_rejects_l1_fallback_or_elysia_bundles() {
        let static_app_ts = r#"
export function createCompiledModules(): CompiledApplicationModule[] {
  return [{
    name: "orders" as const,
    createServices: createOrdersServices,
    controllers: [{
      path: "/orders",
      serviceKey: "ordersController",
      scope: "application",
      routes: [{
        method: "POST",
        path: "/:id",
        handler: "create",
        responses: { "200": true, "202": {} },
        invoker: (ctrl: unknown, req: { params?: Record<string, unknown>; body?: unknown }) => ctrl,
        directInvokerPositional: (ctrl: Record<string, unknown>, _h: (...args: unknown[]) => unknown, params: Record<string, unknown>, query: Record<string, unknown>, headers: Record<string, unknown>, cookie: Record<string, unknown>, body: unknown) => body,
        validators: { body: __aotValidate_CreateOrderBody, responses: { "200": __aotValidate_OrderSchema } },
        decoders: { params: __aotDecodeParams_OrderParams, query: __aotDecodeQuery_OrderQuery },
        serializers: { responses: { "200": __aotSerialize_OrderSchema } }
      }]
    }],
    commands: [],
    jobs: [{
      className: "SyncJob",
      name: "orders.sync",
      serviceKey: "syncJob",
      scope: "application",
      validators: { input: __aotValidate_SyncInput, output: __aotValidate_SyncOutput }
    }]
  }];
}
export async function initializeApplication() {}
"#;
        let clean_obj = sample_object(
            "console.log('pure bun-native');\n",
            Some(static_app_ts),
            Some(json!({ "executionPlan": { "host": { "adapter": "bun-native" } } })),
            Some(json!({ "summary": { "aotFallbackCount": 0 }, "aotFallbacks": [] })),
        );
        assert!(
            verify_stage2_bundle_for_tier(&clean_obj, ApplicationDeliveryTier::L1Balanced).is_ok()
        );
        assert!(
            verify_stage2_bundle_for_tier(&clean_obj, ApplicationDeliveryTier::L2Strict).is_ok()
        );
        assert!(
            verify_stage2_bundle_for_tier(&clean_obj, ApplicationDeliveryTier::L3NativeAot).is_ok()
        );

        // Fallback route schema retained in generated/application.ts -> allowed in L1Balanced, rejected in L2Strict / L3NativeAot!
        let fallback_app_ts = static_app_ts.replace(
            "handler: \"create\",",
            "handler: \"create\", query: DynamicFilterSchema,",
        );
        let fallback_obj = sample_object(
            "console.log('l1 balanced with fallback');\n",
            Some(&fallback_app_ts),
            Some(json!({ "executionPlan": { "host": { "adapter": "bun-native" } } })),
            None,
        );
        assert!(
            verify_stage2_bundle_for_tier(&fallback_obj, ApplicationDeliveryTier::L1Balanced)
                .is_ok(),
            "L1 balanced must permit zero-eval typebox/value fallback routes"
        );
        assert_eq!(
            verify_stage2_bundle_for_tier(&fallback_obj, ApplicationDeliveryTier::L2Strict),
            Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE".to_owned())
        );
        assert_eq!(
            verify_stage2_bundle_for_tier(&fallback_obj, ApplicationDeliveryTier::L3NativeAot),
            Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE".to_owned())
        );

        // Elysia host adapter in app.manifest.json -> unconditionally forbidden across ALL Stage-2 tiers
        let elysia_obj = sample_object(
            "console.log('legacy');\n",
            None,
            Some(json!({ "executionPlan": { "host": { "adapter": "elysia" } } })),
            None,
        );
        assert_eq!(
            verify_stage2_bundle_for_tier(&elysia_obj, ApplicationDeliveryTier::L1Balanced),
            Err("APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN".to_owned())
        );
    }

    #[test]
    fn l3_native_aot_prefers_verified_index_aot_ts_stages_typed_sandbox_entry_and_falls_back_to_index_js(
    ) {
        let typed_aot_ts = r#"
interface OrderDto {
  readonly id: string;
  readonly amountCents: number;
}
export function computeOrder(id: string, qty: number): OrderDto {
  return { id, amountCents: qty * 100 };
}
console.log(JSON.stringify(computeOrder("ord_1", 3)));
"#;
        let mut with_aot_ts = sample_object(
            "console.log(JSON.stringify({ id: 'ord_1', amountCents: 300 }));\n",
            None,
            Some(json!({ "executionPlan": { "host": { "adapter": "bun-native" } } })),
            Some(json!({ "summary": { "aotFallbackCount": 0 }, "aotFallbacks": [] })),
        );
        with_aot_ts.files.insert(
            OPTIONAL_AOT_TS_ENTRYPOINT.to_owned(),
            typed_aot_ts.as_bytes().to_vec(),
        );

        // L1 and L2 continue selecting canonical `bundle/index.js`, while L3 selects `bundle/index.aot.ts`
        let sel_l1 =
            select_stage2_bundle_source_for_tier(&with_aot_ts, ApplicationDeliveryTier::L1Balanced)
                .expect("l1 source");
        assert_eq!(sel_l1.source_entrypoint, "bundle/index.js");

        let sel_l2 =
            select_stage2_bundle_source_for_tier(&with_aot_ts, ApplicationDeliveryTier::L2Strict)
                .expect("l2 source");
        assert_eq!(sel_l2.source_entrypoint, "bundle/index.js");

        let sel_l3 = select_stage2_bundle_source_for_tier(
            &with_aot_ts,
            ApplicationDeliveryTier::L3NativeAot,
        )
        .expect("l3 source");
        assert_eq!(sel_l3.source_entrypoint, "bundle/index.aot.ts");
        assert_eq!(sel_l3.source_sha256, sha256_hex(typed_aot_ts.as_bytes()));

        // Unsafe `bundle/index.aot.ts` (eval / ElysiaAdapter) fails closed under L3 even if `bundle/index.js` is clean
        let mut unsafe_aot_ts = with_aot_ts.clone();
        unsafe_aot_ts.files.insert(
            OPTIONAL_AOT_TS_ENTRYPOINT.to_owned(),
            b"const bad = new Function('return 1');\n".to_vec(),
        );
        assert_eq!(
            select_stage2_bundle_source_for_tier(
                &unsafe_aot_ts,
                ApplicationDeliveryTier::L3NativeAot
            ),
            Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())
        );

        // Sandboxed Stage-2 compilation test using a deterministic Bun 1.5.0 compiler wrapper
        let tmp = tempfile::tempdir().expect("tempdir");
        let cache_root = tmp.path().join("derived-cache");
        let fake_bun = tmp.path().join("fake-bun-1.5.0");
        let wrapper_script = r#"#!/bin/sh
set -eu
if [ "${1:-}" = "--revision" ]; then
  echo "1.5.0+9749a871a"
  exit 0
fi
entry=""
outfile=""
saw_aot="false"
saw_trim="false"
prev=""
for arg in "$@"; do
  if [ "$prev" = "build" ] && [ -z "$entry" ]; then
    entry="$arg"
  fi
  if [ "$prev" = "--outfile" ]; then
    outfile="$arg"
  fi
  if [ "$arg" = "--aot" ]; then
    saw_aot="true"
  fi
  if [ "$arg" = "--trim" ]; then
    saw_trim="true"
  fi
  prev="$arg"
done
entry_base=$(basename "$entry")
has_ts_interface="false"
if grep -q "interface OrderDto" "$entry"; then
  has_ts_interface="true"
fi
cat > "$outfile" <<EOF
#!/bin/sh
echo "{\"entry\":\"$entry_base\",\"aot\":$saw_aot,\"trim\":$saw_trim,\"typed\":$has_ts_interface}"
EOF
chmod 755 "$outfile"
"#;
        fs::write(&fake_bun, wrapper_script).expect("write fake bun");
        fs::set_permissions(&fake_bun, fs::Permissions::from_mode(0o755)).expect("chmod fake bun");

        let opts = Stage2DeriveOptions {
            derived_cache_root: cache_root,
            bun_executable_override: Some(fake_bun),
            timeout_ms: 10_000,
            max_output_bytes: 16 * 1024 * 1024,
            ..Stage2DeriveOptions::default()
        };

        // 1. Derive L3 from object with `bundle/index.aot.ts` -> stages `work/index.aot.ts` preserving `interface OrderDto`
        let derived_typed = derive_or_load_cached_stage2_binary(
            &with_aot_ts,
            "api",
            ApplicationDeliveryTier::L3NativeAot,
            "1.5.0",
            &opts,
        )
        .expect("derive l3 with index.aot.ts");
        assert!(!derived_typed.cache_hit);
        assert_eq!(derived_typed.source_entrypoint, "bundle/index.aot.ts");
        let bin_text = String::from_utf8(derived_typed.binary_bytes.clone()).expect("utf8 script");
        assert!(bin_text.contains("\\\"entry\\\":\\\"index.aot.ts\\\""));
        assert!(bin_text.contains("\\\"aot\\\":true"));
        assert!(bin_text.contains("\\\"trim\\\":true"));
        assert!(bin_text.contains("\\\"typed\\\":true"));

        // 2. Second L3 derivation hits cache (`cache_hit == true`) and preserves `source_entrypoint`
        let cached_typed = derive_or_load_cached_stage2_binary(
            &with_aot_ts,
            "api",
            ApplicationDeliveryTier::L3NativeAot,
            "1.5.0",
            &opts,
        )
        .expect("cached l3 with index.aot.ts");
        assert!(cached_typed.cache_hit);
        assert_eq!(cached_typed.source_entrypoint, "bundle/index.aot.ts");
        assert_eq!(cached_typed.cache_key, derived_typed.cache_key);

        // 3. Object without `bundle/index.aot.ts` gracefully falls back to `bundle/index.js` (`work/index.js`) with a distinct cache key
        let mut without_aot_ts = with_aot_ts;
        without_aot_ts.files.remove(OPTIONAL_AOT_TS_ENTRYPOINT);
        let derived_fallback_js = derive_or_load_cached_stage2_binary(
            &without_aot_ts,
            "api",
            ApplicationDeliveryTier::L3NativeAot,
            "1.5.0",
            &opts,
        )
        .expect("derive l3 fallback to index.js");
        assert!(!derived_fallback_js.cache_hit);
        assert_eq!(derived_fallback_js.source_entrypoint, "bundle/index.js");
        assert_ne!(derived_fallback_js.cache_key, derived_typed.cache_key);
        let fb_text = String::from_utf8(derived_fallback_js.binary_bytes).expect("utf8 script");
        assert!(fb_text.contains("\\\"entry\\\":\\\"index.js\\\""));
        assert!(fb_text.contains("\\\"typed\\\":false"));
    }

    #[test]
    fn lexical_scanner_handles_multibyte_utf8_escapes_and_template_interpolations() {
        let src = "const s = \"\\中\"; const t = `prefix ${/* comment */ eval(x)} suffix`;";
        let masked = strip_js_comments_and_string_payloads(src);
        assert!(masked.contains("eval(x)"));
        assert_eq!(
            verify_zero_eval_and_zero_elysia_js(src),
            Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())
        );
        let safe_utf8 =
            "const s = \"\\中\"; const r = /\\中/u; const t = `\\中${/* eval(x) */ 1 + 1}`;";
        assert!(verify_zero_eval_and_zero_elysia_js(safe_utf8).is_ok());
    }

    #[test]
    fn zero_eval_enforces_self_contained_builtins_and_blocks_dynamic_require() {
        assert!(
            verify_zero_eval_and_zero_elysia_js("import { createHash } from 'node:crypto';")
                .is_ok()
        );
        assert!(
            verify_zero_eval_and_zero_elysia_js("import { Database } from 'bun:sqlite';").is_ok()
        );
        assert!(verify_zero_eval_and_zero_elysia_js("import { join } from 'path';").is_ok());
        assert_eq!(
            verify_zero_eval_and_zero_elysia_js("import '/etc/passwd';"),
            Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())
        );
        assert_eq!(
            verify_zero_eval_and_zero_elysia_js("export { x } from 'left-pad';"),
            Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())
        );
        assert_eq!(
            verify_zero_eval_and_zero_elysia_js("const mod = require(dynamicName);"),
            Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())
        );
        assert_eq!(
            verify_zero_eval_and_zero_elysia_js("const mod = import.meta.require(dynamicName);"),
            Err("APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED".to_owned())
        );
    }

    #[test]
    fn fallback_scanner_detects_nested_opaque_siblings_and_pure_aot_fails_closed_without_evidence()
    {
        let nested_fallback = r#"
export function createCompiledModules() {
  return [{
    controllers: [{
      routes: [{
        method: "POST",
        path: "/x",
        responses: { "204": {}, "200": DynamicSchema }
      }]
    }]
  }];
}
export async function initializeApplication() {}
"#;
        let obj = sample_object(
            "export const ok = 1;\n",
            Some(nested_fallback),
            Some(json!({ "executionPlan": { "host": { "adapter": "bun-native" } } })),
            None,
        );
        assert_eq!(
            verify_stage2_bundle_for_tier(&obj, ApplicationDeliveryTier::L2Strict),
            Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE".to_owned())
        );

        let no_evidence = sample_object(
            "export const ok = 1;\n",
            None,
            Some(json!({ "executionPlan": { "host": { "adapter": "bun-native" } } })),
            None,
        );
        assert!(
            verify_stage2_bundle_for_tier(&no_evidence, ApplicationDeliveryTier::L1Balanced)
                .is_ok()
        );
        assert_eq!(
            verify_stage2_bundle_for_tier(&no_evidence, ApplicationDeliveryTier::L2Strict),
            Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE".to_owned())
        );
        assert_eq!(
            verify_stage2_bundle_for_tier(&no_evidence, ApplicationDeliveryTier::L3NativeAot),
            Err("APPLICATION_DELIVERY_TIER_INCOMPATIBLE".to_owned())
        );
    }

    #[test]
    fn wait_child_bounded_drains_large_stdout_and_stderr_without_deadlock() {
        let child = Command::new("sh")
            .arg("-c")
            .arg("head -c 131072 /dev/zero | tr '\\0' 'a'; head -c 131072 /dev/zero | tr '\\0' 'b' >&2")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn loud child");
        let out = wait_child_bounded(child, 5_000).expect("wait child without deadlock");
        assert!(out.status.success());
        assert_eq!(out.stdout.len(), 131_072);
        assert_eq!(out.stderr.len(), 131_072);
    }

    #[test]
    fn bytecode_tiers_preserve_identifiers_and_differentiate_cache_key_from_l3_aot() {
        let abi = BunToolchainAbi {
            bun_version: "1.5.0".to_owned(),
            bun_revision: "9749a871a".to_owned(),
            os: "linux".to_owned(),
            arch: "x86_64".to_owned(),
            libc: "glibc".to_owned(),
        };
        assert_eq!(
            stage2_minify_mode(ApplicationDeliveryTier::L1Balanced),
            "bytecode-preserve-identifiers"
        );
        assert_eq!(
            stage2_minify_mode(ApplicationDeliveryTier::L2Strict),
            "bytecode-preserve-identifiers"
        );
        assert_eq!(
            stage2_minify_mode(ApplicationDeliveryTier::L3NativeAot),
            "aot-full"
        );

        let obj_id = "d".repeat(64);
        let bundle_sha = "e".repeat(64);
        let k_l2 = stage2_derived_cache_key(
            &obj_id,
            "bundle/index.js",
            &bundle_sha,
            ApplicationDeliveryTier::L2Strict,
            &abi,
        );
        let k_l3 = stage2_derived_cache_key(
            &obj_id,
            "bundle/index.js",
            &bundle_sha,
            ApplicationDeliveryTier::L3NativeAot,
            &abi,
        );
        assert_ne!(k_l2, k_l3);

        // Verify actual CLI args emitted for L2Strict use --minify-whitespace --minify-syntax (not --minify)
        let tmp = tempfile::tempdir().expect("tempdir");
        let fake_bun = tmp.path().join("fake-bun-args");
        fs::write(
            &fake_bun,
            r#"#!/bin/sh
set -eu
if [ "${1:-}" = "--revision" ]; then
  echo "1.5.0+9749a871a"
  exit 0
fi
outfile=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--outfile" ]; then outfile="$arg"; fi
  prev="$arg"
done
printf "%s\n" "$@" > "$outfile"
"#,
        )
        .expect("write fake bun");
        fs::set_permissions(&fake_bun, fs::Permissions::from_mode(0o755)).expect("chmod fake bun");
        let obj = sample_object(
            "export const ok = 1;\n",
            None,
            Some(json!({ "executionPlan": { "host": { "adapter": "bun-native" } } })),
            Some(json!({ "summary": { "aotFallbackCount": 0 }, "aotFallbacks": [] })),
        );
        let opts = Stage2DeriveOptions {
            derived_cache_root: tmp.path().join("cache"),
            bun_executable_override: Some(fake_bun),
            timeout_ms: 10_000,
            max_output_bytes: 16 * 1024 * 1024,
            ..Stage2DeriveOptions::default()
        };
        let l2 = derive_or_load_cached_stage2_binary(
            &obj,
            "api",
            ApplicationDeliveryTier::L2Strict,
            "1.5.0",
            &opts,
        )
        .expect("l2 derive");
        let l2_args = String::from_utf8(l2.binary_bytes).expect("utf8 args");
        assert!(l2_args.lines().any(|l| l == "--minify-whitespace"));
        assert!(l2_args.lines().any(|l| l == "--minify-syntax"));
        assert!(!l2_args.lines().any(|l| l == "--minify"));
        assert!(l2_args.lines().any(|l| l == "index.js"));

        let l3 = derive_or_load_cached_stage2_binary(
            &obj,
            "api",
            ApplicationDeliveryTier::L3NativeAot,
            "1.5.0",
            &opts,
        )
        .expect("l3 derive");
        let l3_args = String::from_utf8(l3.binary_bytes).expect("utf8 args");
        assert!(l3_args.lines().any(|l| l == "--minify"));
        assert!(!l3_args.lines().any(|l| l == "--minify-whitespace"));
        assert!(l3_args.lines().any(|l| l == "index.js"));
    }

    #[test]
    fn stage2_pgo_order_normalization_cache_key_and_staging() {
        let raw = b"aot-order v1\nE /tmp/supacloud-stage2-sandbox-xyz/work/index.aot.ts\nM 0 /tmp/supacloud-stage2-sandbox-xyz/work/index.aot.ts\nF 0 0 b0 26396947 1:1\n";
        let normalized = normalize_pgo_order_for_sandbox_entry(raw, "index.aot.ts")
            .expect("normalize pgo order");
        let normalized_str = String::from_utf8(normalized.clone()).expect("utf8");
        assert_eq!(
            normalized_str,
            "aot-order v1\nE index.aot.ts\nM 0 index.aot.ts\nF 0 0 b0 26396947 1:1\n"
        );
        assert!(normalize_pgo_order_for_sandbox_entry(b"", "index.aot.ts").is_err());
        assert!(
            normalize_pgo_order_for_sandbox_entry(b"aot-order v1\0bad", "index.aot.ts").is_err()
        );

        let abi = BunToolchainAbi {
            bun_version: "1.5.0".to_owned(),
            bun_revision: "9749a871a".to_owned(),
            os: "linux".to_owned(),
            arch: "x86_64".to_owned(),
            libc: "glibc".to_owned(),
        };
        let obj_id = "f".repeat(64);
        let bundle_sha = "1".repeat(64);
        let pgo_sha = sha256_hex(&normalized);
        let k_plain = stage2_derived_cache_key(
            &obj_id,
            "bundle/index.aot.ts",
            &bundle_sha,
            ApplicationDeliveryTier::L3NativeAot,
            &abi,
        );
        let k_pgo = stage2_derived_cache_key_with_pgo(
            &obj_id,
            "bundle/index.aot.ts",
            &bundle_sha,
            ApplicationDeliveryTier::L3NativeAot,
            &abi,
            Some(&pgo_sha),
        );
        assert_ne!(k_plain, k_pgo);

        let mut obj = sample_object(
            "export const ok = 1;\n",
            Some(
                "export interface OrderDto { readonly id: string }\nexport const ok: number = 1;\n",
            ),
            Some(json!({ "executionPlan": { "host": { "adapter": "bun-native" } } })),
            Some(json!({ "summary": { "aotFallbackCount": 0 }, "aotFallbacks": [] })),
        );
        obj.files.insert(
            OPTIONAL_AOT_TS_ENTRYPOINT.to_owned(),
            b"export interface OrderDto { readonly id: string }\nexport const ok: number = 1;\n"
                .to_vec(),
        );
        obj.files
            .insert(OPTIONAL_PGO_AOT_ORDER_PATH.to_owned(), raw.to_vec());

        let tmp = tempfile::tempdir().expect("tempdir");
        let fake_bun = tmp.path().join("fake-bun-pgo");
        fs::write(
            &fake_bun,
            r#"#!/bin/sh
set -eu
if [ "${1:-}" = "--revision" ]; then
  echo "1.5.0+9749a871a"
  exit 0
fi
outfile=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--outfile" ]; then outfile="$arg"; fi
  prev="$arg"
done
{
  printf "%s\n" "$@"
  echo "---ORDER---"
  cat pgo.order
} > "$outfile"
"#,
        )
        .expect("write fake bun pgo");
        fs::set_permissions(&fake_bun, fs::Permissions::from_mode(0o755)).expect("chmod fake bun");
        let opts = Stage2DeriveOptions {
            derived_cache_root: tmp.path().join("cache"),
            bun_executable_override: Some(fake_bun),
            timeout_ms: 10_000,
            max_output_bytes: 16 * 1024 * 1024,
            ..Stage2DeriveOptions::default()
        };
        let derived = derive_or_load_cached_stage2_binary(
            &obj,
            "api",
            ApplicationDeliveryTier::L3NativeAot,
            "1.5.0",
            &opts,
        )
        .expect("derive with bundle/pgo.aot.order");
        let out_text = String::from_utf8(derived.binary_bytes).expect("utf8 out");
        assert!(out_text.lines().any(|l| l == "index.aot.ts"));
        assert!(out_text.lines().any(|l| l == "--aot-order=pgo.order"));
        assert!(out_text.contains("E index.aot.ts\nM 0 index.aot.ts\n"));
    }
}
