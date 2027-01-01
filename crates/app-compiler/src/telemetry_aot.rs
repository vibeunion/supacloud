//! `.NET` `[LoggerMessage]` (`Microsoft.Extensions.Logging.Generators`), `[LogProperties]`
//! (`Microsoft.Extensions.Compliance.Redaction`), and `IDisposable` (`using` / `Symbol.dispose`)
//! compile-time Source Generator & `.logdef` TypeScript 7.1 `contentMapper`.
//!
//! Pre-tokenizes `.NET`-style structured message templates (`"Order {orderId:uuid} paid ({totalCents:int})"`),
//! statically flattens `[LogProperties]` nested DTOs (`"customer.id"`, `"customer.email"`) while omitting
//! `@deny` fields and rejecting `LOGGEN035` (`4263`) complex-object template interpolation, automatically
//! applies zero-regex monomorphic PII masking (`email`, `phone`, `secret`, `token`, `ssn`), guards formatting
//! behind `logger.isLevelEnabled(...)`, and emits `Disposable` / `AsyncDisposable` telemetry scopes without
//! rewriting user `.ts` method bodies.

use crate::linq_sql::{
    build_ordered_verbatim_mappings, CandidateByteSpan, CompiledContentMapDto,
    ContentMapDiagnosticDto,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StructuredLogPiiValue {
    Kind(String),
    Flag(bool),
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StructuredLogPropertyFieldSpec {
    #[serde(rename = "type")]
    pub field_type: Option<String>,
    pub pii: Option<StructuredLogPiiValue>,
    pub deny: bool,
    pub optional: bool,
    pub fields: BTreeMap<String, StructuredLogFieldEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StructuredLogFieldEntry {
    Shorthand(String),
    Detailed(StructuredLogPropertyFieldSpec),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredLogPropertiesSpec {
    #[serde(default)]
    pub prefix: Option<String>,
    #[serde(default = "default_true")]
    pub transitive: bool,
    #[serde(default)]
    pub skip_null_properties: bool,
    #[serde(default)]
    pub fields: BTreeMap<String, StructuredLogFieldEntry>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StructuredLogEventSpec {
    pub name: String,
    pub event_id: u32,
    pub level: String,
    pub message: String,
    pub pii_fields: Vec<String>,
    pub log_properties: BTreeMap<String, StructuredLogPropertiesSpec>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StructuredMetricTagDetailSpec {
    #[serde(rename = "type")]
    pub field_type: Option<String>,
    #[serde(rename = "enum", default)]
    pub enum_values: Vec<serde_json::Value>,
    pub optional: bool,
    pub tag_name: Option<String>,
    pub allow_unbounded_cardinality: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StructuredMetricTagEntry {
    Shorthand(String),
    Detailed(StructuredMetricTagDetailSpec),
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StructuredMetricInstrumentSpec {
    pub name: String,
    pub kind: String,
    pub metric_name: Option<String>,
    pub unit: Option<String>,
    pub description: Option<String>,
    pub buckets: Option<Vec<f64>>,
    pub tags: BTreeMap<String, StructuredMetricTagEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StructuredLogManifest {
    pub namespace: Option<String>,
    pub events: Vec<StructuredLogEventSpec>,
    pub metrics: Vec<StructuredMetricInstrumentSpec>,
}

#[derive(Debug, Clone)]
struct ParsedTemplateField {
    name: String,
    ts_type: &'static str,
    pii_kind: Option<&'static str>,
}

#[derive(Debug, Clone)]
struct FlattenedLogPropertyLeaf {
    flat_key: String,
    access_expr: String,
    optional_chain: bool,
    skip_null: bool,
    pii_kind: Option<&'static str>,
}

#[derive(Debug, Clone)]
enum TemplatePart {
    Literal(String),
    Placeholder(String),
}

fn infer_auto_pii(field_name: &str, type_hint: Option<&str>) -> Option<&'static str> {
    match type_hint {
        Some("email") => return Some("email"),
        Some("phone") => return Some("phone"),
        Some("secret") | Some("pii") => return Some("secret"),
        _ => {}
    }
    let lower = field_name.to_ascii_lowercase();
    if lower.contains("email") {
        Some("email")
    } else if lower.contains("phone") || lower.contains("mobile") {
        Some("phone")
    } else if lower.contains("secret")
        || lower.contains("password")
        || lower.contains("token")
        || lower.contains("apikey")
        || lower.contains("api_key")
        || lower == "ssn"
        || lower.ends_with("_ssn")
        || lower.ends_with("ssn")
    {
        Some("secret")
    } else {
        None
    }
}

fn hint_to_ts_type(hint: Option<&str>) -> Result<&'static str, String> {
    match hint {
        None | Some("string") | Some("uuid") | Some("email") | Some("phone") | Some("secret")
        | Some("pii") => Ok("string"),
        Some("int") | Some("float") | Some("number") => Ok("number"),
        Some("bool") | Some("boolean") => Ok("boolean"),
        Some("bigint") => Ok("bigint"),
        Some("deny") => Ok("unknown"),
        Some(other) => Err(format!(
            "Unsupported `[LoggerMessage]` placeholder type hint \":{other}\" (expected string|uuid|int|number|bool|bigint|email|phone|secret)."
        )),
    }
}

fn is_valid_ts_ident(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_' || first == '$') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

fn pascal_case(ident: &str) -> String {
    let mut out = String::with_capacity(ident.len() + 2);
    let mut upper_next = true;
    for ch in ident.chars() {
        if ch == '_' || ch == '-' {
            upper_next = true;
            continue;
        }
        if upper_next {
            out.extend(ch.to_uppercase());
            upper_next = false;
        } else {
            out.push(ch);
        }
    }
    out
}

fn compile_log_properties_group(
    param_name: &str,
    spec: &StructuredLogPropertiesSpec,
    explicit_pii: &BTreeSet<&str>,
) -> Result<(String, Vec<FlattenedLogPropertyLeaf>), String> {
    if !is_valid_ts_ident(param_name) {
        return Err(format!(
            "Invalid `[LogProperties]` parameter identifier \"{param_name}\"."
        ));
    }
    let transitive = spec.transitive;
    let skip_null = spec.skip_null_properties;
    let root_prefix = spec
        .prefix
        .as_deref()
        .unwrap_or(param_name)
        .trim()
        .to_owned();
    let mut leaves = Vec::new();

    #[allow(clippy::too_many_arguments)]
    fn visit_map(
        param_name: &str,
        root_prefix: &str,
        transitive: bool,
        skip_null: bool,
        explicit_pii: &BTreeSet<&str>,
        fields_map: &BTreeMap<String, StructuredLogFieldEntry>,
        access_chain: &str,
        key_chain: &str,
        has_optional_ancestor: bool,
        depth: usize,
        leaves: &mut Vec<FlattenedLogPropertyLeaf>,
    ) -> Result<String, String> {
        if depth > 6 {
            return Err(format!(
                "`[LogProperties]` nesting depth exceeds maximum of 6 on \"{param_name}\"."
            ));
        }
        let mut prop_entries = Vec::new();
        for (sub_key, raw_entry) in fields_map {
            if !is_valid_ts_ident(sub_key) {
                return Err(format!(
                    "Invalid `[LogProperties]` field identifier \"{sub_key}\" in \"{param_name}\"."
                ));
            }
            let def = match raw_entry {
                StructuredLogFieldEntry::Shorthand(t) => StructuredLogPropertyFieldSpec {
                    field_type: Some(t.clone()),
                    pii: None,
                    deny: false,
                    optional: false,
                    fields: BTreeMap::new(),
                },
                StructuredLogFieldEntry::Detailed(d) => d.clone(),
            };
            let is_denied = def.deny || def.field_type.as_deref() == Some("deny");
            let is_opt = def.optional;
            let next_key_chain = if key_chain.is_empty() {
                sub_key.clone()
            } else {
                format!("{key_chain}.{sub_key}")
            };
            let next_access = if is_opt || has_optional_ancestor {
                format!("{access_chain}?.{sub_key}")
            } else {
                format!("{access_chain}.{sub_key}")
            };

            if !def.fields.is_empty() {
                if !transitive || is_denied {
                    prop_entries.push(format!("readonly {sub_key}?: unknown"));
                    continue;
                }
                let nested_ts = visit_map(
                    param_name,
                    root_prefix,
                    transitive,
                    skip_null,
                    explicit_pii,
                    &def.fields,
                    &next_access,
                    &next_key_chain,
                    has_optional_ancestor || is_opt,
                    depth + 1,
                    leaves,
                )?;
                let opt_mark = if is_opt { "?" } else { "" };
                prop_entries.push(format!("readonly {sub_key}{opt_mark}: {nested_ts}"));
                continue;
            }

            if is_denied {
                prop_entries.push(format!("readonly {sub_key}?: unknown"));
                continue;
            }

            let hint_str = def.field_type.as_deref();
            let leaf_ts = hint_to_ts_type(hint_str).map_err(|_| {
                format!(
                    "Unsupported `[LogProperties]` type hint \"{}\" on \"{param_name}.{next_key_chain}\".",
                    hint_str.unwrap_or("")
                )
            })?;
            let opt_mark = if is_opt { "?" } else { "" };
            prop_entries.push(format!("readonly {sub_key}{opt_mark}: {leaf_ts}"));

            let flat_key = if root_prefix.is_empty() {
                next_key_chain.clone()
            } else {
                format!("{root_prefix}.{next_key_chain}")
            };

            let pii_kind = match (&def.pii, hint_str) {
                (Some(StructuredLogPiiValue::Kind(k)), _) if k == "email" => Some("email"),
                (_, Some("email")) => Some("email"),
                (Some(StructuredLogPiiValue::Kind(k)), _) if k == "phone" => Some("phone"),
                (_, Some("phone")) => Some("phone"),
                (Some(StructuredLogPiiValue::Kind(k)), _) if k == "secret" => {
                    Some(infer_auto_pii(sub_key, hint_str).unwrap_or("secret"))
                }
                (Some(StructuredLogPiiValue::Flag(true)), _)
                | (_, Some("secret"))
                | (_, Some("pii")) => Some(infer_auto_pii(sub_key, hint_str).unwrap_or("secret")),
                _ => {
                    if explicit_pii.contains(next_key_chain.as_str())
                        || explicit_pii.contains(sub_key.as_str())
                        || explicit_pii.contains(flat_key.as_str())
                    {
                        Some(infer_auto_pii(sub_key, hint_str).unwrap_or("secret"))
                    } else {
                        infer_auto_pii(sub_key, hint_str)
                    }
                }
            };

            leaves.push(FlattenedLogPropertyLeaf {
                flat_key,
                access_expr: next_access,
                optional_chain: has_optional_ancestor || is_opt,
                skip_null,
                pii_kind,
            });
        }

        if prop_entries.is_empty() {
            Ok("Readonly<Record<string, never>>".to_owned())
        } else {
            Ok(format!("{{ {} }}", prop_entries.join("; ")))
        }
    }

    let ts_type = visit_map(
        param_name,
        &root_prefix,
        transitive,
        skip_null,
        explicit_pii,
        &spec.fields,
        &format!("fields.{param_name}"),
        "",
        false,
        0,
        &mut leaves,
    )?;
    Ok((ts_type, leaves))
}

fn parse_message_template(
    template: &str,
    explicit_pii: &BTreeSet<&str>,
) -> Result<(Vec<TemplatePart>, Vec<ParsedTemplateField>), String> {
    let mut parts = Vec::new();
    let mut fields: Vec<ParsedTemplateField> = Vec::new();
    let mut literal_buf = String::new();
    let bytes = template.as_bytes();
    let mut idx = 0usize;

    while idx < bytes.len() {
        if bytes[idx] == b'{' {
            if idx + 1 < bytes.len() && bytes[idx + 1] == b'{' {
                literal_buf.push('{');
                idx += 2;
                continue;
            }
            let Some(rel_end) = template[idx + 1..].find('}') else {
                return Err(format!(
                    "Unclosed '{{' placeholder in `[LoggerMessage]` template: \"{template}\"."
                ));
            };
            if !literal_buf.is_empty() {
                parts.push(TemplatePart::Literal(std::mem::take(&mut literal_buf)));
            }
            let raw_token = template[idx + 1..idx + 1 + rel_end].trim();
            let (raw_name, raw_hint) = match raw_token.split_once(':') {
                Some((n, h)) => (n.trim(), Some(h.trim())),
                None => (raw_token, None),
            };
            if !is_valid_ts_ident(raw_name) {
                return Err(format!(
                    "Invalid placeholder identifier \"{{{raw_token}}}\" in `[LoggerMessage]` template."
                ));
            }
            if raw_hint == Some("deny") {
                return Err(format!(
                    "@deny placeholder \"{{{raw_token}}}\" cannot be interpolated in `[LoggerMessage]` template."
                ));
            }
            let ts_type = hint_to_ts_type(raw_hint)?;
            let pii_kind = if explicit_pii.contains(raw_name) {
                Some(infer_auto_pii(raw_name, raw_hint).unwrap_or("secret"))
            } else {
                infer_auto_pii(raw_name, raw_hint)
            };

            if let Some(existing) = fields.iter().find(|f| f.name == raw_name) {
                if existing.ts_type != ts_type {
                    return Err(format!(
                        "Conflicting type hints for placeholder \"{{{raw_name}}}\" ({} vs {ts_type}).",
                        existing.ts_type
                    ));
                }
            } else {
                fields.push(ParsedTemplateField {
                    name: raw_name.to_owned(),
                    ts_type,
                    pii_kind,
                });
            }
            parts.push(TemplatePart::Placeholder(raw_name.to_owned()));
            idx += 1 + rel_end + 1;
        } else if bytes[idx] == b'}' {
            if idx + 1 < bytes.len() && bytes[idx + 1] == b'}' {
                literal_buf.push('}');
                idx += 2;
                continue;
            }
            return Err(format!(
                "Unmatched '}}' in `[LoggerMessage]` template: \"{template}\"."
            ));
        } else {
            let ch = template[idx..].chars().next().unwrap_or(' ');
            literal_buf.push(ch);
            idx += ch.len_utf8();
        }
    }

    if !literal_buf.is_empty() {
        parts.push(TemplatePart::Literal(literal_buf));
    }
    Ok((parts, fields))
}

fn find_json_string_key_offset(raw: &str, token: &str) -> Option<usize> {
    let quoted = format!("\"{token}\"");
    raw.find(&quoted).map(|pos| pos + 1)
}

/// Compiles a `.logdef` JSON structured telemetry manifest into paired TypeScript 7.1 virtual
/// declarations and zero-allocation, PII-masking, `[LogProperties]`-flattening, `Disposable`-enabled
/// runtime JavaScript.
pub fn compile_logdef_content_map(source: &str, position_encoding: &str) -> CompiledContentMapDto {
    let encoding = if position_encoding == "utf-8" {
        "utf-8"
    } else {
        "utf-16"
    };
    let mut diagnostics = Vec::new();

    let manifest: StructuredLogManifest = match serde_json::from_str(source) {
        Ok(m) => m,
        Err(e) => {
            diagnostics.push(ContentMapDiagnosticDto {
                message_text: format!("Invalid `.logdef` structured telemetry JSON: {e}"),
                start: 0,
                length: source.len().min(16),
                code: 4260,
            });
            return CompiledContentMapDto {
                kind: "logdef".to_owned(),
                virtual_type_script: "export {};\n".to_owned(),
                runtime_java_script: "export {};\n".to_owned(),
                mappings: Vec::new(),
                diagnostics,
                compiled_sql: None,
                sha256: None,
                query_access_plan: Vec::new(),
            };
        }
    };

    let ns = manifest
        .namespace
        .as_deref()
        .unwrap_or("app")
        .trim()
        .to_owned();
    let valid_levels = ["trace", "debug", "info", "warn", "error", "fatal"];
    let mut seen_ids = BTreeSet::new();
    let mut seen_names = BTreeSet::new();

    let mut ts_lines = vec![
        "// GENERATED IN-MEMORY BY supacloud-app-compiler (.NET [LoggerMessage] + Disposable AOT)".to_owned(),
        "export type TelemetryLogLevel = \"trace\" | \"debug\" | \"info\" | \"warn\" | \"error\" | \"fatal\";".to_owned(),
        "export interface StructuredTelemetryRecord<TFields> {".to_owned(),
        "  readonly namespace: string;".to_owned(),
        "  readonly eventId: number;".to_owned(),
        "  readonly eventName: string;".to_owned(),
        "  readonly level: TelemetryLogLevel;".to_owned(),
        "  readonly message: string;".to_owned(),
        "  readonly template: string;".to_owned(),
        "  readonly fields: TFields;".to_owned(),
        "}".to_owned(),
        "export interface StructuredTelemetrySink {".to_owned(),
        "  isLevelEnabled?(level: TelemetryLogLevel): boolean;".to_owned(),
        "  emit<TFields>(record: StructuredTelemetryRecord<TFields>): void;".to_owned(),
        "}".to_owned(),
        "export interface TelemetryDisposableScope extends Disposable, AsyncDisposable {".to_owned(),
        "  readonly eventId: number;".to_owned(),
        "  readonly startedAtMs: number;".to_owned(),
        "  end(): number;".to_owned(),
        "}".to_owned(),
    ];

    let mut js_lines = vec![
        "// GENERATED BY supacloud-app-compiler CONTENT LOADER (.logdef)".to_owned(),
        "function __maskEmail(v) { if (v == null) return v; const s = String(v); const at = s.indexOf(\"@\"); return at <= 1 ? \"***\" : s[0] + \"***\" + s.slice(at); }".to_owned(),
        "function __maskPhone(v) { if (v == null) return v; const s = String(v); return s.length <= 4 ? \"****\" : s.slice(0, 3) + \"****\" + s.slice(-2); }".to_owned(),
        "const __SYM_DISPOSE = typeof Symbol.dispose === \"symbol\" ? Symbol.dispose : Symbol.for(\"Symbol.dispose\");".to_owned(),
        "const __SYM_ASYNC_DISPOSE = typeof Symbol.asyncDispose === \"symbol\" ? Symbol.asyncDispose : Symbol.for(\"Symbol.asyncDispose\");".to_owned(),
    ];

    let mut virtual_cursor: usize = ts_lines.iter().map(|l| l.len() + 1).sum();
    let mut append_ts = |line: String| -> usize {
        let s = virtual_cursor;
        virtual_cursor += line.len() + 1;
        ts_lines.push(line);
        s
    };

    let mut verbatim_pairs: Vec<(usize, usize, usize)> = Vec::new();

    for ev in &manifest.events {
        if !is_valid_ts_ident(&ev.name) {
            diagnostics.push(ContentMapDiagnosticDto {
                message_text: format!("Invalid telemetry event identifier \"{}\".", ev.name),
                start: 0,
                length: source.len().min(16),
                code: 4261,
            });
            continue;
        }
        if !seen_names.insert(ev.name.clone()) {
            diagnostics.push(ContentMapDiagnosticDto {
                message_text: format!("Duplicate telemetry event name \"{}\".", ev.name),
                start: 0,
                length: source.len().min(16),
                code: 4260,
            });
            continue;
        }
        if !seen_ids.insert(ev.event_id) {
            diagnostics.push(ContentMapDiagnosticDto {
                message_text: format!(
                    "Duplicate `[LoggerMessage]` eventId {} on \"{}\".",
                    ev.event_id, ev.name
                ),
                start: 0,
                length: source.len().min(16),
                code: 4260,
            });
            continue;
        }
        let level = if ev.level.is_empty() {
            "info"
        } else {
            ev.level.as_str()
        };
        if !valid_levels.contains(&level) {
            diagnostics.push(ContentMapDiagnosticDto {
                message_text: format!("Unsupported log level \"{level}\" on \"{}\".", ev.name),
                start: 0,
                length: source.len().min(16),
                code: 4261,
            });
            continue;
        }

        let explicit_pii: BTreeSet<&str> = ev.pii_fields.iter().map(String::as_str).collect();
        let (parts, fields) = match parse_message_template(&ev.message, &explicit_pii) {
            Ok(res) => res,
            Err(msg) => {
                diagnostics.push(ContentMapDiagnosticDto {
                    message_text: msg,
                    start: 0,
                    length: source.len().min(16),
                    code: 4262,
                });
                continue;
            }
        };

        let mut log_prop_params: Vec<(String, String)> = Vec::new();
        let mut flattened_leaves: Vec<FlattenedLogPropertyLeaf> = Vec::new();
        let mut log_prop_failed = false;
        if !ev.log_properties.is_empty() {
            let tmpl_field_names: BTreeSet<&str> = fields.iter().map(|f| f.name.as_str()).collect();
            for (prop_param, prop_spec) in &ev.log_properties {
                if tmpl_field_names.contains(prop_param.as_str()) {
                    diagnostics.push(ContentMapDiagnosticDto {
                        message_text: format!(
                            "`[LogProperties]` complex parameter \"{prop_param}\" on \"{}\" cannot be interpolated directly in message template \"{}\" (LOGGEN035); expand its fields via logProperties structured context instead.",
                            ev.name, ev.message
                        ),
                        start: 0,
                        length: source.len().min(16),
                        code: 4263,
                    });
                    log_prop_failed = true;
                    break;
                }
                match compile_log_properties_group(prop_param, prop_spec, &explicit_pii) {
                    Ok((ts_type, group_leaves)) => {
                        log_prop_params.push((prop_param.clone(), ts_type));
                        flattened_leaves.extend(group_leaves);
                    }
                    Err(msg) => {
                        diagnostics.push(ContentMapDiagnosticDto {
                            message_text: msg,
                            start: 0,
                            length: source.len().min(16),
                            code: 4262,
                        });
                        log_prop_failed = true;
                        break;
                    }
                }
            }
        }
        if log_prop_failed {
            continue;
        }

        let pascal = pascal_case(&ev.name);
        let fields_iface = format!("{pascal}Fields");
        let fn_name = format!("log{pascal}");
        let scope_fn_name = format!("start{pascal}Scope");
        let meta_name = format!("{}_EVENT", ev.name.to_ascii_uppercase());
        let has_any_inputs = !fields.is_empty() || !log_prop_params.is_empty();

        if !has_any_inputs {
            append_ts(format!(
                "export type {fields_iface} = Readonly<Record<string, never>>;"
            ));
        } else {
            append_ts(format!("export interface {fields_iface} {{"));
            for f in &fields {
                append_ts(format!("  readonly {}: {};", f.name, f.ts_type));
            }
            for (lp_name, lp_ts) in &log_prop_params {
                append_ts(format!("  readonly {lp_name}: {lp_ts};"));
            }
            append_ts("}".to_owned());
        }

        let const_prefix = "export declare const ";
        let meta_ts_line = format!(
            "{const_prefix}{}: {{ readonly eventId: {}; readonly eventName: {}; readonly level: {}; readonly template: {} }};",
            ev.name,
            ev.event_id,
            serde_json::to_string(&ev.name).unwrap_or_default(),
            serde_json::to_string(level).unwrap_or_default(),
            serde_json::to_string(&ev.message).unwrap_or_default()
        );
        let meta_start = append_ts(meta_ts_line);
        if let Some(orig_pos) = find_json_string_key_offset(source, &ev.name) {
            verbatim_pairs.push((meta_start + const_prefix.len(), orig_pos, ev.name.len()));
        }

        if !has_any_inputs {
            append_ts(format!(
                "export declare function {fn_name}(sink: StructuredTelemetrySink): void;"
            ));
            append_ts(format!(
                "export declare function {scope_fn_name}(sink: StructuredTelemetrySink): TelemetryDisposableScope;"
            ));
        } else {
            append_ts(format!(
                "export declare function {fn_name}(sink: StructuredTelemetrySink, fields: {fields_iface}): void;"
            ));
            append_ts(format!(
                "export declare function {scope_fn_name}(sink: StructuredTelemetrySink, fields: {fields_iface}): TelemetryDisposableScope;"
            ));
        }

        let ns_lit = serde_json::to_string(&ns).unwrap_or_default();
        let name_lit = serde_json::to_string(&ev.name).unwrap_or_default();
        let level_lit = serde_json::to_string(level).unwrap_or_default();
        let tmpl_lit = serde_json::to_string(&ev.message).unwrap_or_default();

        js_lines.push(format!(
            "export const {meta_name} = Object.freeze({{ namespace: {ns_lit}, eventId: {}, eventName: {name_lit}, level: {level_lit}, template: {tmpl_lit} }});",
            ev.event_id
        ));
        js_lines.push(format!("export const {} = {meta_name};", ev.name));

        let mask_expr_for = |f: &ParsedTemplateField| -> String {
            match f.pii_kind {
                Some("email") => format!("__maskEmail(fields.{})", f.name),
                Some("phone") => format!("__maskPhone(fields.{})", f.name),
                Some(_) => "\"[REDACTED]\"".to_owned(),
                None => format!("fields.{}", f.name),
            }
        };

        let mask_expr_for_leaf = |leaf: &FlattenedLogPropertyLeaf| -> String {
            match leaf.pii_kind {
                Some("email") => format!("__maskEmail({})", leaf.access_expr),
                Some("phone") => format!("__maskPhone({})", leaf.access_expr),
                Some(_) => {
                    if leaf.optional_chain {
                        format!(
                            "({} == null ? {} : \"[REDACTED]\")",
                            leaf.access_expr, leaf.access_expr
                        )
                    } else {
                        "\"[REDACTED]\"".to_owned()
                    }
                }
                None => leaf.access_expr.clone(),
            }
        };

        let msg_expr = if parts.is_empty() {
            "\"\"".to_owned()
        } else {
            parts
                .iter()
                .map(|p| match p {
                    TemplatePart::Literal(lit) => serde_json::to_string(lit).unwrap_or_default(),
                    TemplatePart::Placeholder(p_name) => {
                        let f = fields.iter().find(|x| x.name == *p_name).unwrap();
                        format!("String({})", mask_expr_for(f))
                    }
                })
                .collect::<Vec<_>>()
                .join(" + ")
        };

        let mut safe_props: Vec<String> = fields
            .iter()
            .map(|f| format!("{}: {}", f.name, mask_expr_for(f)))
            .collect();
        for leaf in &flattened_leaves {
            let key_lit = serde_json::to_string(&leaf.flat_key).unwrap_or_default();
            let val_expr = mask_expr_for_leaf(leaf);
            if leaf.skip_null {
                safe_props.push(format!(
                    "...({} != null ? {{ {key_lit}: {val_expr} }} : {{}})",
                    leaf.access_expr
                ));
            } else {
                safe_props.push(format!("{key_lit}: {val_expr}"));
            }
        }

        let fields_obj_expr = if safe_props.is_empty() {
            "Object.freeze({})".to_owned()
        } else {
            format!("Object.freeze({{ {} }})", safe_props.join(", "))
        };

        let sig_args = if !has_any_inputs {
            "sink"
        } else {
            "sink, fields"
        };

        js_lines.push(format!(
            "export function {fn_name}({sig_args}) {{\n  \
               if (typeof sink.isLevelEnabled === \"function\" && !sink.isLevelEnabled({level_lit})) return;\n  \
               const safeFields = {fields_obj_expr};\n  \
               sink.emit(Object.freeze({{ namespace: {ns_lit}, eventId: {}, eventName: {name_lit}, level: {level_lit}, message: {msg_expr}, template: {tmpl_lit}, fields: safeFields }}));\n\
             }}",
            ev.event_id
        ));

        js_lines.push(format!(
            "export function {scope_fn_name}({sig_args}) {{\n  \
               const startedAtMs = Date.now();\n  \
               const safeFields = {fields_obj_expr};\n  \
               let ended = false;\n  \
               const finish = () => {{\n    \
                 if (ended) return 0;\n    \
                 ended = true;\n    \
                 const durationMs = Math.max(0, Date.now() - startedAtMs);\n    \
                 if (typeof sink.isLevelEnabled !== \"function\" || sink.isLevelEnabled({level_lit})) {{\n      \
                   sink.emit(Object.freeze({{ namespace: {ns_lit}, eventId: {}, eventName: {name_lit}, level: {level_lit}, message: ({msg_expr}) + \" (\" + String(durationMs) + \"ms)\", template: {tmpl_lit}, fields: Object.freeze({{ ...safeFields, durationMs }}) }}));\n    \
                 }}\n    \
                 return durationMs;\n  \
               }};\n  \
               return Object.freeze({{\n    \
                 eventId: {},\n    \
                 startedAtMs,\n    \
                 end: finish,\n    \
                 [__SYM_DISPOSE]: () => {{ finish(); }},\n    \
                 [__SYM_ASYNC_DISPOSE]: async () => {{ finish(); }},\n  \
               }});\n\
             }}",
            ev.event_id, ev.event_id
        ));
    }

    emit_structured_metrics_rust(
        source,
        &ns,
        &manifest.metrics,
        &mut seen_names,
        &mut append_ts,
        &mut js_lines,
        &mut verbatim_pairs,
        &mut diagnostics,
    );

    let virtual_type_script = format!("{}\n", ts_lines.join("\n"));
    let runtime_java_script = format!("{}\n", js_lines.join("\n"));

    let candidates: Vec<CandidateByteSpan> = verbatim_pairs
        .into_iter()
        .map(|(v_byte, o_byte, len)| CandidateByteSpan {
            virtual_byte_start: v_byte,
            original_byte_start: o_byte,
            byte_len: len,
        })
        .collect();
    let mappings =
        build_ordered_verbatim_mappings(&virtual_type_script, source, candidates, encoding);

    CompiledContentMapDto {
        kind: "logdef".to_owned(),
        virtual_type_script,
        runtime_java_script,
        mappings,
        diagnostics,
        compiled_sql: None,
        sha256: None,
        query_access_plan: Vec::new(),
    }
}

fn is_high_cardinality_metric_tag_key(raw_key: &str) -> bool {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() {
        return false;
    }
    let normalized: String = trimmed
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c == '.' || c == '-' { '_' } else { c })
        .collect();
    if matches!(
        normalized.as_str(),
        "id" | "uuid"
            | "email"
            | "phone"
            | "mobile"
            | "ssn"
            | "secret"
            | "password"
            | "token"
            | "apikey"
            | "api_key"
            | "ip"
            | "ipaddress"
            | "ip_address"
            | "clientip"
            | "client_ip"
            | "traceid"
            | "trace_id"
            | "spanid"
            | "span_id"
            | "requestid"
            | "request_id"
            | "sessionid"
            | "session_id"
            | "correlationid"
            | "correlation_id"
            | "userid"
            | "user_id"
            | "tenantid"
            | "tenant_id"
            | "customerid"
            | "customer_id"
            | "orderid"
            | "order_id"
            | "accountid"
            | "account_id"
            | "memberid"
            | "member_id"
            | "principalid"
            | "principal_id"
    ) {
        return true;
    }
    if normalized.ends_with("_id")
        || normalized.ends_with("_uuid")
        || normalized.ends_with("_email")
    {
        return true;
    }
    if normalized.contains("email")
        || normalized.contains("phone")
        || normalized.contains("password")
        || normalized.contains("secret")
        || normalized.contains("token")
        || normalized.contains("ssn")
    {
        return true;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 3 && trimmed.ends_with("Id") {
        let prev = bytes[bytes.len() - 3];
        if prev.is_ascii_lowercase() || prev.is_ascii_digit() {
            return true;
        }
    }
    if bytes.len() >= 5 && trimmed.ends_with("Uuid") {
        let prev = bytes[bytes.len() - 5];
        if prev.is_ascii_lowercase() || prev.is_ascii_digit() {
            return true;
        }
    }
    false
}

struct CompiledRustMetricTag {
    prop_name: String,
    wire_tag_name: String,
    ts_type: String,
    optional: bool,
}

#[allow(clippy::too_many_arguments)]
fn emit_structured_metrics_rust<F: FnMut(String) -> usize>(
    source: &str,
    ns: &str,
    metrics: &[StructuredMetricInstrumentSpec],
    seen_names: &mut BTreeSet<String>,
    append_ts: &mut F,
    js_lines: &mut Vec<String>,
    verbatim_pairs: &mut Vec<(usize, usize, usize)>,
    diagnostics: &mut Vec<ContentMapDiagnosticDto>,
) {
    if metrics.is_empty() {
        return;
    }
    let diag_len = source.len().min(16);
    append_ts(
        "export type TelemetryMetricKind = \"counter\" | \"upDownCounter\" | \"histogram\" | \"gauge\";"
            .to_owned(),
    );
    append_ts("export interface StructuredMetricSample<TTags> {".to_owned());
    append_ts("  readonly namespace: string;".to_owned());
    append_ts("  readonly name: string;".to_owned());
    append_ts("  readonly metricName: string;".to_owned());
    append_ts("  readonly kind: TelemetryMetricKind;".to_owned());
    append_ts("  readonly value: number;".to_owned());
    append_ts("  readonly unit?: string;".to_owned());
    append_ts("  readonly description?: string;".to_owned());
    append_ts("  readonly buckets?: readonly number[];".to_owned());
    append_ts("  readonly tags: TTags;".to_owned());
    append_ts("}".to_owned());
    append_ts("export interface StructuredMetricSink {".to_owned());
    append_ts(
        "  isMetricEnabled?(metricName: string, kind: TelemetryMetricKind): boolean;".to_owned(),
    );
    append_ts("  recordMetric<TTags>(sample: StructuredMetricSample<TTags>): void;".to_owned());
    append_ts("}".to_owned());

    for m in metrics {
        if !is_valid_ts_ident(&m.name) {
            diagnostics.push(ContentMapDiagnosticDto {
                message_text: format!("Invalid telemetry metric identifier \"{}\".", m.name),
                start: 0,
                length: diag_len,
                code: 4261,
            });
            continue;
        }
        if !seen_names.insert(m.name.clone()) {
            diagnostics.push(ContentMapDiagnosticDto {
                message_text: format!("Duplicate telemetry symbol name \"{}\".", m.name),
                start: 0,
                length: diag_len,
                code: 4260,
            });
            continue;
        }
        let kind = m.kind.as_str();
        if !matches!(kind, "counter" | "upDownCounter" | "histogram" | "gauge") {
            diagnostics.push(ContentMapDiagnosticDto {
                message_text: format!(
                    "Unsupported metric kind \"{kind}\" on \"{}\". Expected \"counter\" | \"upDownCounter\" | \"histogram\" | \"gauge\".",
                    m.name
                ),
                start: 0,
                length: diag_len,
                code: 4261,
            });
            continue;
        }
        if let Some(buckets) = &m.buckets {
            if kind != "histogram" {
                diagnostics.push(ContentMapDiagnosticDto {
                    message_text: format!(
                        "Metric \"{}\" ({kind}) cannot declare histogram \"buckets\"; only \"histogram\" instruments support bucket boundaries.",
                        m.name
                    ),
                    start: 0,
                    length: diag_len,
                    code: 4261,
                });
                continue;
            }
            let valid_buckets = !buckets.is_empty()
                && buckets.iter().all(|b| b.is_finite())
                && buckets.windows(2).all(|w| w[1] > w[0]);
            if !valid_buckets {
                diagnostics.push(ContentMapDiagnosticDto {
                    message_text: format!(
                        "Histogram metric \"{}\" requires non-empty strictly ascending finite numbers in \"buckets\".",
                        m.name
                    ),
                    start: 0,
                    length: diag_len,
                    code: 4261,
                });
                continue;
            }
        }

        let mut compiled_tags: Vec<CompiledRustMetricTag> = Vec::new();
        let mut tag_failed = false;
        for (prop_name, raw_entry) in &m.tags {
            if !is_valid_ts_ident(prop_name) {
                diagnostics.push(ContentMapDiagnosticDto {
                    message_text: format!(
                        "Invalid metric tag property identifier \"{prop_name}\" on \"{}\".",
                        m.name
                    ),
                    start: 0,
                    length: diag_len,
                    code: 4261,
                });
                tag_failed = true;
                break;
            }
            let detail = match raw_entry {
                StructuredMetricTagEntry::Shorthand(t) => StructuredMetricTagDetailSpec {
                    field_type: Some(t.clone()),
                    ..Default::default()
                },
                StructuredMetricTagEntry::Detailed(d) => d.clone(),
            };
            let wire_tag_name = detail
                .tag_name
                .as_deref()
                .unwrap_or(prop_name.as_str())
                .trim()
                .to_owned();
            if wire_tag_name.is_empty() {
                diagnostics.push(ContentMapDiagnosticDto {
                    message_text: format!(
                        "Metric \"{}\" tag \"{prop_name}\" has an empty tagName.",
                        m.name
                    ),
                    start: 0,
                    length: diag_len,
                    code: 4261,
                });
                tag_failed = true;
                break;
            }
            let has_bounded_enum = !detail.enum_values.is_empty();
            let type_hint = detail.field_type.as_deref().unwrap_or("string");
            if !detail.allow_unbounded_cardinality {
                if matches!(
                    type_hint,
                    "uuid" | "email" | "phone" | "secret" | "pii" | "bigint"
                ) {
                    diagnostics.push(ContentMapDiagnosticDto {
                        message_text: format!(
                            "Metric \"{}\" tag \"{prop_name}\" uses high-cardinality or PII type \"{type_hint}\"; metric dimensions must be bounded low-cardinality enums/categories (or set allowUnboundedCardinality: true only when intentionally budgeted).",
                            m.name
                        ),
                        start: 0,
                        length: diag_len,
                        code: 4264,
                    });
                    tag_failed = true;
                    break;
                }
                if !has_bounded_enum && matches!(type_hint, "int" | "float" | "number") {
                    diagnostics.push(ContentMapDiagnosticDto {
                        message_text: format!(
                            "Metric \"{}\" tag \"{prop_name}\" uses unbounded numeric type \"{type_hint}\" without \"enum\" literals, risking time-series cardinality explosion.",
                            m.name
                        ),
                        start: 0,
                        length: diag_len,
                        code: 4264,
                    });
                    tag_failed = true;
                    break;
                }
                if !has_bounded_enum
                    && (is_high_cardinality_metric_tag_key(prop_name)
                        || is_high_cardinality_metric_tag_key(&wire_tag_name))
                {
                    diagnostics.push(ContentMapDiagnosticDto {
                        message_text: format!(
                            "Metric \"{}\" tag \"{prop_name}\" (\"{wire_tag_name}\") appears to carry unbounded identifier or PII cardinality; restrict it with \"enum\" literals or remove it from metric dimensions.",
                            m.name
                        ),
                        start: 0,
                        length: diag_len,
                        code: 4264,
                    });
                    tag_failed = true;
                    break;
                }
            }

            let ts_type = if has_bounded_enum {
                let mut parts = Vec::with_capacity(detail.enum_values.len());
                let mut invalid_lit = false;
                for v in &detail.enum_values {
                    if !(v.is_string() || v.is_number() || v.is_boolean()) {
                        invalid_lit = true;
                        break;
                    }
                    parts.push(serde_json::to_string(v).unwrap_or_default());
                }
                if invalid_lit {
                    diagnostics.push(ContentMapDiagnosticDto {
                        message_text: format!(
                            "Metric \"{}\" tag \"{prop_name}\" enum values must be string, number, or boolean literals.",
                            m.name
                        ),
                        start: 0,
                        length: diag_len,
                        code: 4261,
                    });
                    tag_failed = true;
                    break;
                }
                parts.join(" | ")
            } else {
                match hint_to_ts_type(Some(type_hint)) {
                    Ok(mapped) => mapped.to_owned(),
                    Err(_) => {
                        diagnostics.push(ContentMapDiagnosticDto {
                            message_text: format!(
                                "Unsupported metric tag type \"{type_hint}\" on \"{}.{prop_name}\".",
                                m.name
                            ),
                            start: 0,
                            length: diag_len,
                            code: 4261,
                        });
                        tag_failed = true;
                        break;
                    }
                }
            };

            compiled_tags.push(CompiledRustMetricTag {
                prop_name: prop_name.clone(),
                wire_tag_name,
                ts_type,
                optional: detail.optional,
            });
        }
        if tag_failed {
            continue;
        }

        let pascal = pascal_case(&m.name);
        let tags_iface = format!("{pascal}Tags");
        let fn_prefix = if matches!(kind, "counter" | "upDownCounter") {
            "add"
        } else {
            "record"
        };
        let fn_name = format!("{fn_prefix}{pascal}");
        let meta_const = format!("{}_METRIC", m.name.to_ascii_uppercase());
        let metric_name = match m.metric_name.as_deref().map(str::trim) {
            Some(custom) if !custom.is_empty() => custom.to_owned(),
            _ => format!("{ns}.{}", m.name),
        };
        let has_tags = !compiled_tags.is_empty();
        let all_tags_optional = has_tags && compiled_tags.iter().all(|t| t.optional);

        if !has_tags {
            append_ts(format!(
                "export type {tags_iface} = Readonly<Record<string, never>>;"
            ));
        } else {
            append_ts(format!("export interface {tags_iface} {{"));
            for t in &compiled_tags {
                let opt_mark = if t.optional { "?" } else { "" };
                append_ts(format!(
                    "  readonly {}{opt_mark}: {};",
                    t.prop_name, t.ts_type
                ));
            }
            append_ts("}".to_owned());
        }

        let const_prefix = "export declare const ";
        let ns_lit = serde_json::to_string(ns).unwrap_or_default();
        let name_lit = serde_json::to_string(&m.name).unwrap_or_default();
        let metric_name_lit = serde_json::to_string(&metric_name).unwrap_or_default();
        let kind_lit = serde_json::to_string(kind).unwrap_or_default();
        let meta_ts_line = format!(
            "{const_prefix}{}: {{ readonly namespace: {ns_lit}; readonly name: {name_lit}; readonly metricName: {metric_name_lit}; readonly kind: {kind_lit} }};",
            m.name
        );
        let meta_start = append_ts(meta_ts_line);
        if let Some(orig_pos) = find_json_string_key_offset(source, &m.name) {
            verbatim_pairs.push((meta_start + const_prefix.len(), orig_pos, m.name.len()));
        }

        if !has_tags {
            if kind == "counter" {
                append_ts(format!(
                    "export declare function {fn_name}(sink: StructuredMetricSink, value?: number): void;"
                ));
            } else {
                append_ts(format!(
                    "export declare function {fn_name}(sink: StructuredMetricSink, value: number): void;"
                ));
            }
        } else if all_tags_optional {
            append_ts(format!(
                "export declare function {fn_name}(sink: StructuredMetricSink, value: number, tags?: {tags_iface}): void;"
            ));
        } else {
            append_ts(format!(
                "export declare function {fn_name}(sink: StructuredMetricSink, value: number, tags: {tags_iface}): void;"
            ));
        }

        let mut extra_props = Vec::new();
        if let Some(u) = &m.unit {
            extra_props.push(format!(
                "unit: {}",
                serde_json::to_string(u).unwrap_or_default()
            ));
        }
        if let Some(desc) = &m.description {
            extra_props.push(format!(
                "description: {}",
                serde_json::to_string(desc).unwrap_or_default()
            ));
        }
        if let Some(buckets) = &m.buckets {
            let b_str = buckets
                .iter()
                .map(|b| {
                    if b.fract() == 0.0 {
                        format!("{b:.0}")
                    } else {
                        b.to_string()
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            extra_props.push(format!("buckets: Object.freeze([{b_str}])"));
        }
        let extra_suffix = if extra_props.is_empty() {
            String::new()
        } else {
            format!(", {}", extra_props.join(", "))
        };

        let tag_obj_expr = if !has_tags {
            "Object.freeze({})".to_owned()
        } else {
            let entries = compiled_tags
                .iter()
                .map(|t| {
                    let k_lit = serde_json::to_string(&t.wire_tag_name).unwrap_or_default();
                    if t.optional {
                        format!(
                            "...(__tags.{} !== undefined ? {{ {k_lit}: __tags.{} }} : {{}})",
                            t.prop_name, t.prop_name
                        )
                    } else {
                        format!("{k_lit}: __tags.{}", t.prop_name)
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            format!("Object.freeze({{ {entries} }})")
        };

        let value_guard = if kind == "counter" {
            "if (!Number.isFinite(v) || v < 0) throw new RangeError(\"Counter metric requires a finite non-negative delta\");"
        } else {
            "if (!Number.isFinite(v)) throw new RangeError(\"Metric value must be a finite number\");"
        };
        let js_params = if !has_tags {
            if kind == "counter" {
                "sink, value = 1"
            } else {
                "sink, value"
            }
        } else {
            "sink, value, tags"
        };
        let tags_init = if !has_tags {
            ""
        } else if all_tags_optional {
            "  const __tags = tags ?? {};\n"
        } else {
            "  const __tags = tags;\n"
        };

        js_lines.push(format!(
            "export const {meta_const} = Object.freeze({{ namespace: {ns_lit}, name: {name_lit}, metricName: {metric_name_lit}, kind: {kind_lit}{extra_suffix} }});"
        ));
        js_lines.push(format!("export const {} = {meta_const};", m.name));
        js_lines.push(format!(
            "export function {fn_name}({js_params}) {{\n  const v = value;\n  {value_guard}\n  if (typeof sink.isMetricEnabled === \"function\" && !sink.isMetricEnabled({metric_name_lit}, {kind_lit})) return;\n{tags_init}  const safeTags = {tag_obj_expr};\n  sink.recordMetric(Object.freeze({{ namespace: {ns_lit}, name: {name_lit}, metricName: {metric_name_lit}, kind: {kind_lit}, value: v{extra_suffix}, tags: safeTags }}));\n}}"
        ));
    }
}
