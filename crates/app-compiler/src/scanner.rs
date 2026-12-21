//! Fast native Rust ZModel `@@meta("supacloud:*")` & `@supacloud/app` TypeScript graph scanner.

use crate::governance::{check_module_boundaries, diff_openapi_documents, BoundaryPreset};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

static MODEL_HEADER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{").expect("regex"));
static ZMODEL_META_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"@@meta\(\s*"supacloud:([A-Za-z0-9_]+)"\s*,\s*"([^"]*)"\s*\)"#).expect("regex")
});
static CONTROLLER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"@Controller\(\s*["'`]([^"'`]*)["'`]"#).expect("regex"));
static ROUTE_DEC_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"@(Get|Post|Put|Patch|Delete)\(\s*(?:["'`]([^"'`]*)["'`])?\s*\)"#).expect("regex")
});
static PERMISSION_DEC_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"@(?:Permission|RequirePermission)\(\s*["'`]([^"'`]+)["'`]\s*\)"#).expect("regex")
});
static IMPORT_FROM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)(?:import|export)\s+(?:type\s+)?(?:[^"']*?\s+from\s+)?["']([^"']+)["']"#)
        .expect("regex")
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ZModelDirective {
    pub model: String,
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveredRoute {
    pub file: String,
    pub method: String,
    pub path: String,
    pub permissions: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompilerDiagnostic {
    pub code: String,
    pub severity: String,
    pub file: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApplicationGraph {
    pub models: Vec<String>,
    pub zmodel_directives: Vec<ZModelDirective>,
    pub routes: Vec<DiscoveredRoute>,
    pub permissions: Vec<String>,
    pub imports: Vec<(String, String)>,
    pub diagnostics: Vec<CompilerDiagnostic>,
}

/// Validates SupaCloud permission identifier syntax (`<resource>:<action>` or `<domain>.<resource>:<action>`).
pub fn is_valid_permission_syntax(perm: &str) -> bool {
    let Some((resource, action)) = perm.split_once(':') else {
        return false;
    };
    if resource.is_empty() || action.is_empty() || action.contains(':') {
        return false;
    }
    let valid_part = |s: &str| {
        !s.starts_with('.')
            && !s.ends_with('.')
            && s.bytes().all(|b| {
                b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-' || b == b'.'
            })
    };
    valid_part(resource) && valid_part(action)
}

pub fn scan_zmodel_source(file_label: &str, content: &str, graph: &mut ApplicationGraph) {
    let mut model_spans: Vec<(usize, String)> = MODEL_HEADER_RE
        .captures_iter(content)
        .filter_map(|cap| {
            let m = cap.get(0)?;
            let name = cap.get(1)?.as_str().to_owned();
            if !graph.models.contains(&name) {
                graph.models.push(name.clone());
            }
            Some((m.start(), name))
        })
        .collect();
    model_spans.sort_by_key(|(pos, _)| *pos);

    for cap in ZMODEL_META_RE.captures_iter(content) {
        let pos = cap.get(0).map(|m| m.start()).unwrap_or(0);
        let key = cap[1].to_owned();
        let value = cap[2].to_owned();
        let owner_model = model_spans
            .iter()
            .rev()
            .find(|(start, _)| *start <= pos)
            .map(|(_, name)| name.clone())
            .unwrap_or_else(|| "Global".to_owned());

        validate_zmodel_directive(
            file_label,
            &owner_model,
            &key,
            &value,
            &mut graph.diagnostics,
        );
        graph.zmodel_directives.push(ZModelDirective {
            model: owner_model,
            key,
            value,
        });
    }
}

fn validate_zmodel_directive(
    file_label: &str,
    model: &str,
    key: &str,
    value: &str,
    diagnostics: &mut Vec<CompilerDiagnostic>,
) {
    match key {
        "transitions" => {
            if !value.contains(':') || !value.contains("->") {
                diagnostics.push(CompilerDiagnostic {
                    code: "SC_ZMODEL_INVALID_TRANSITIONS".to_owned(),
                    severity: "error".to_owned(),
                    file: file_label.to_owned(),
                    message: format!(
                        "Model '{model}' @@meta(\"supacloud:transitions\") must match '<field>: <from>-><to>'"
                    ),
                });
            }
        }
        "hybridSearch" => {
            let has_valid_dim = value.split(';').any(|part| {
                part.trim()
                    .strip_prefix("dim=")
                    .and_then(|d| d.parse::<u32>().ok())
                    .filter(|&d| d > 0)
                    .is_some()
            });
            if !value.contains("fields=") || !has_valid_dim {
                diagnostics.push(CompilerDiagnostic {
                    code: "SC_ZMODEL_INVALID_HYBRID_SEARCH".to_owned(),
                    severity: "error".to_owned(),
                    file: file_label.to_owned(),
                    message: format!(
                        "Model '{model}' @@meta(\"supacloud:hybridSearch\") requires 'fields=...;dim=<positive_int>'"
                    ),
                });
            }
        }
        "outbox" | "softDelete" | "approval" | "optimisticLock" | "audit" | "realtime"
        | "realtimeChannel" | "rls" => {}
        unknown => {
            diagnostics.push(CompilerDiagnostic {
                code: "SC_ZMODEL_UNKNOWN_META".to_owned(),
                severity: "warning".to_owned(),
                file: file_label.to_owned(),
                message: format!("Unknown SupaCloud ZModel directive 'supacloud:{unknown}'"),
            });
        }
    }
}

pub fn scan_typescript_source(file_label: &str, content: &str, graph: &mut ApplicationGraph) {
    for cap in IMPORT_FROM_RE.captures_iter(content) {
        graph
            .imports
            .push((file_label.to_owned(), cap[1].to_owned()));
    }

    let mut file_perms = Vec::new();
    for cap in PERMISSION_DEC_RE.captures_iter(content) {
        let perm = cap[1].to_owned();
        if !is_valid_permission_syntax(&perm) {
            graph.diagnostics.push(CompilerDiagnostic {
                code: "SC_INVALID_PERMISSION_SYNTAX".to_owned(),
                severity: "error".to_owned(),
                file: file_label.to_owned(),
                message: format!(
                    "Invalid permission identifier '{perm}': expected '<resource>:<action>' lowercase syntax"
                ),
            });
        }
        if !graph.permissions.contains(&perm) {
            graph.permissions.push(perm.clone());
        }
        file_perms.push(perm);
    }

    let base_prefix = CONTROLLER_RE
        .captures(content)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().trim_matches('/').to_owned());

    if let Some(prefix) = base_prefix {
        for cap in ROUTE_DEC_RE.captures_iter(content) {
            let method = cap[1].to_ascii_uppercase();
            let sub = cap
                .get(2)
                .map(|m| m.as_str().trim_matches('/'))
                .unwrap_or("");
            let full_path = match (prefix.is_empty(), sub.is_empty()) {
                (true, true) => "/".to_owned(),
                (false, true) => format!("/{prefix}"),
                (true, false) => format!("/{sub}"),
                (false, false) => format!("/{prefix}/{sub}"),
            };
            graph.routes.push(DiscoveredRoute {
                file: file_label.to_owned(),
                method,
                path: full_path,
                permissions: file_perms.clone(),
            });
        }
    }
}

fn walk_project_files(root: &Path, current: &Path, graph: &mut ApplicationGraph) {
    let Ok(entries) = fs::read_dir(current) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for path in paths {
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if matches!(
            name,
            "node_modules" | "dist" | "build" | "target" | ".git" | ".svelte-kit"
        ) {
            continue;
        }
        if path.is_dir() {
            walk_project_files(root, &path, graph);
            continue;
        }
        let rel = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        if name.ends_with(".zmodel") {
            if let Ok(raw) = fs::read_to_string(&path) {
                scan_zmodel_source(&rel, &raw, graph);
            }
        } else if (name.ends_with(".ts") || name.ends_with(".tsx")) && !name.ends_with(".d.ts") {
            if let Ok(raw) = fs::read_to_string(&path) {
                scan_typescript_source(&rel, &raw, graph);
            }
        }
    }
}

pub fn scan_project_graph(root: &Path, preset: Option<BoundaryPreset>) -> ApplicationGraph {
    let mut graph = ApplicationGraph::default();
    walk_project_files(root, root, &mut graph);
    if let Some(p) = preset {
        let violations = check_module_boundaries(&graph.imports, p);
        graph.diagnostics.extend(violations);
    }
    graph
}

pub fn run_app_compiler_cli(args: &[String]) -> i32 {
    if args.iter().any(|a| a == "--lsp" || a == "lsp") {
        return crate::lsp::run_compiler_lsp_stdio();
    }
    let cmd = args.first().map(String::as_str).unwrap_or("help");
    match cmd {
        "help" | "--help" | "-h" => {
            println!(
                "supacloud-compiler (pure Rust)\n\nUsage:\n  supacloud-compiler check [rootDir] [--preset <preset>] [--json]\n  supacloud-compiler graph [rootDir] [--json]\n  supacloud-compiler diagnostics [rootDir] [--json]\n  supacloud-compiler compile [rootDir] [--out-dir .supacloud/generated] [--preset <preset>]\n  supacloud-compiler openapi-diff <base.json> <current.json> [--json]\n  supacloud-compiler lsp"
            );
            0
        }
        "--version" | "-V" => {
            println!("supacloud-compiler 0.86.0-rust");
            0
        }
        "check" | "graph" | "diagnostics" => {
            let mut root = PathBuf::from(".");
            let mut preset: Option<BoundaryPreset> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--preset" => {
                        if let Some(v) = args.get(i + 1) {
                            match BoundaryPreset::parse(v) {
                                Some(p) => preset = Some(p),
                                None => {
                                    eprintln!("Unknown boundary preset '{v}'");
                                    return 2;
                                }
                            }
                            i += 2;
                            continue;
                        }
                    }
                    "--json" | "--offline" => {}
                    arg if !arg.starts_with('-') => root = PathBuf::from(arg),
                    _ => {}
                }
                i += 1;
            }
            let graph = scan_project_graph(&root, preset);
            let has_errors = graph.diagnostics.iter().any(|d| d.severity == "error");
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "ok": !has_errors,
                    "models": graph.models,
                    "zmodelDirectives": graph.zmodel_directives,
                    "routes": graph.routes,
                    "permissions": graph.permissions,
                    "diagnostics": graph.diagnostics,
                }))
                .unwrap_or_default()
            );
            if cmd == "check" && has_errors {
                1
            } else {
                0
            }
        }
        "compile" | "emit-aot" => {
            let mut root = PathBuf::from(".");
            let mut out_dir = PathBuf::from(".supacloud/generated");
            let mut preset: Option<BoundaryPreset> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--out-dir" => {
                        if let Some(v) = args.get(i + 1) {
                            out_dir = PathBuf::from(v);
                            i += 2;
                            continue;
                        }
                    }
                    "--preset" => {
                        if let Some(v) = args.get(i + 1) {
                            preset = BoundaryPreset::parse(v);
                            i += 2;
                            continue;
                        }
                    }
                    "--json" => {}
                    arg if !arg.starts_with('-') => root = PathBuf::from(arg),
                    _ => {}
                }
                i += 1;
            }
            let graph = scan_project_graph(&root, preset);
            let ir = crate::aot_codegen::analyze_semantic_ir(&graph);
            let has_errors = ir.diagnostics.iter().any(|d| d.severity == "error");
            if has_errors {
                println!(
                    "{}",
                    serde_json::to_string_pretty(
                        &json!({ "ok": false, "diagnostics": ir.diagnostics })
                    )
                    .unwrap_or_default()
                );
                return 1;
            }
            let bundle = crate::aot_codegen::emit_aot_bundle(&ir);
            match crate::aot_codegen::write_aot_bundle_to_dir(&bundle, &out_dir) {
                Ok(files) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({
                            "ok": true,
                            "bundleSha256": bundle.bundle_sha256,
                            "models": ir.models.len(),
                            "routes": ir.routes.len(),
                            "files": files,
                        }))
                        .unwrap_or_default()
                    );
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "openapi-diff" => {
            let (Some(base_p), Some(curr_p)) = (args.get(1), args.get(2)) else {
                eprintln!("Usage: supacloud-compiler openapi-diff <base.json> <current.json>");
                return 2;
            };
            let Ok(base_raw) = fs::read_to_string(base_p) else {
                eprintln!("failed to read {base_p}");
                return 1;
            };
            let Ok(curr_raw) = fs::read_to_string(curr_p) else {
                eprintln!("failed to read {curr_p}");
                return 1;
            };
            let Ok(base_doc) = serde_json::from_str::<Value>(&base_raw) else {
                eprintln!("invalid JSON in {base_p}");
                return 1;
            };
            let Ok(curr_doc) = serde_json::from_str::<Value>(&curr_raw) else {
                eprintln!("invalid JSON in {curr_p}");
                return 1;
            };
            let breaking = diff_openapi_documents(&base_doc, &curr_doc);
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "compatible": breaking.is_empty(),
                    "breakingChanges": breaking,
                }))
                .unwrap_or_default()
            );
            if breaking.is_empty() {
                0
            } else {
                1
            }
        }
        other => {
            eprintln!("Unknown supacloud-compiler subcommand '{other}'");
            2
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_zmodel_directives_routes_and_flags_bad_permissions() {
        let mut graph = ApplicationGraph::default();
        scan_zmodel_source(
            "schema.zmodel",
            r#"
model Order {
  id String @id
  @@meta("supacloud:transitions", "status: draft->submitted")
  @@meta("supacloud:hybridSearch", "fields=title,notes;dim=1536")
}
"#,
            &mut graph,
        );
        assert_eq!(graph.models, vec!["Order"]);
        assert_eq!(graph.zmodel_directives.len(), 2);
        assert!(graph.diagnostics.is_empty());

        scan_typescript_source(
            "src/features/orders/controller.ts",
            r#"
@Controller("orders")
export class OrdersController {
  @Permission("orders:create")
  @Post("submit")
  submit() {}

  @Permission("INVALID_PERM_NO_COLON")
  @Get()
  list() {}
}
"#,
            &mut graph,
        );
        assert_eq!(graph.routes.len(), 2);
        assert_eq!(graph.routes[0].path, "/orders/submit");
        assert_eq!(graph.diagnostics.len(), 1);
        assert_eq!(graph.diagnostics[0].code, "SC_INVALID_PERMISSION_SYNTAX");
    }
}
