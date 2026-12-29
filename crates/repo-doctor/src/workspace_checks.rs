//! Native Rust monorepo governance checks: Workspace Package Boundary Rules, Rust `< 2,000`-line &
//! `#![forbid(unsafe_code)]` invariant gate, structural guardrails, and ESM `package.json` policy.
//!
//! All boundary rules, required tags, crate layer sets, and structural guardrails are loaded from
//! the single shared contract `crates/contracts/contracts/workspace-boundaries.json`.

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const MAX_RUST_SOURCE_FILE_LINES: usize = 2_000;

const BOUNDARIES_CONTRACT_JSON: &str =
    include_str!("../../contracts/contracts/workspace-boundaries.json");

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceBoundariesContract {
    package_tag_rules: Vec<PackageTagRule>,
    required_package_tags: BTreeMap<String, Vec<String>>,
    excluded_peer_dependency_edges: Vec<ExcludedEdge>,
    rust_crate_boundaries: RustCrateBoundariesSpec,
    structural_guardrails: StructuralGuardrailsSpec,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PackageTagRule {
    source_tag: String,
    #[serde(default)]
    banned_dependencies_with_tags: Vec<String>,
    #[serde(default)]
    only_depend_on_libs_with_tags: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct ExcludedEdge {
    from: String,
    to: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RustCrateBoundariesSpec {
    foundational_crates: Vec<String>,
    daemon_and_service_crates: Vec<String>,
    max_source_file_lines: usize,
    legacy_ffi_exempt_crate_dirs: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StructuralGuardrailsSpec {
    agents_md_max_bytes: usize,
    angular_free_app: ImportExportSpec,
    forbidden_interface_fields: Vec<ForbiddenInterfaceFieldSpec>,
    command_ledger_separation: CommandLedgerSpec,
    zenstack_isolated_db_files: ZenstackIsolationSpec,
    required_file_substrings: Vec<RequiredFileSubstringsSpec>,
    required_contract_files: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportExportSpec {
    entrypoints: Vec<String>,
    forbidden_import_prefixes: Vec<String>,
    forbidden_imports: Vec<String>,
    forbidden_value_exports: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForbiddenInterfaceFieldSpec {
    file: String,
    interface_name: String,
    field_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandLedgerSpec {
    bootstrap_sql_file: String,
    bootstrap_forbidden_identifiers: Vec<String>,
    app_schema_ts_file: String,
    app_forbidden_ddl_target: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ZenstackIsolationSpec {
    files: Vec<String>,
    forbidden_import_prefixes: Vec<String>,
    forbidden_imports: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequiredFileSubstringsSpec {
    tag: String,
    file: String,
    strip_ts_comments: bool,
    required_substrings: Vec<String>,
}

fn contract() -> &'static WorkspaceBoundariesContract {
    static CONTRACT: OnceLock<WorkspaceBoundariesContract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(BOUNDARIES_CONTRACT_JSON)
            .expect("workspace-boundaries.json must be valid JSON matching contract schema")
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageNode {
    pub dir_name: String,
    pub name: String,
    pub private: bool,
    pub version: String,
    pub tags: Vec<String>,
    pub internal_deps: Vec<String>,
    pub runtime_deps: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryReport {
    pub ok: bool,
    pub packages_checked: usize,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustLineCapReport {
    pub ok: bool,
    pub files_checked: usize,
    pub total_lines: usize,
    pub max_file_lines: usize,
    pub violations: Vec<String>,
}

pub fn load_workspace_packages(
    packages_dir: &Path,
) -> Result<(BTreeMap<String, WorkspacePackageNode>, Vec<String>), String> {
    let cfg = contract();
    let entries = fs::read_dir(packages_dir)
        .map_err(|e| format!("failed to read '{}': {e}", packages_dir.display()))?;
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_dir()
                && !p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with('.'))
        })
        .collect();
    dirs.sort();

    let mut raw_packages: Vec<(String, Value, Option<Value>)> = Vec::new();
    let mut known_names = BTreeSet::new();
    let mut errors = Vec::new();

    for dir in dirs {
        let dir_name = dir
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let pkg_json_path = dir.join("package.json");
        if !pkg_json_path.is_file() {
            errors.push(format!(
                "Directory \"packages/{dir_name}\" is missing package.json; remove stale/empty package directories or declare a valid workspace package."
            ));
            continue;
        }
        let pkg_raw = match fs::read_to_string(&pkg_json_path) {
            Ok(raw) => raw,
            Err(err) => {
                errors.push(format!(
                    "Package directory \"packages/{dir_name}\" failed to read package.json: {err}"
                ));
                continue;
            }
        };
        let Ok(pkg_val) = serde_json::from_str::<Value>(&pkg_raw) else {
            errors.push(format!("Invalid JSON in {}", pkg_json_path.display()));
            continue;
        };
        let pkg_name = pkg_val
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(&dir_name)
            .to_owned();
        known_names.insert(pkg_name);

        let proj_val = fs::read_to_string(dir.join("project.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());
        raw_packages.push((dir_name, pkg_val, proj_val));
    }

    let mut nodes = BTreeMap::new();
    for (dir_name, pkg_val, proj_val) in raw_packages {
        let name = pkg_val
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(&dir_name)
            .to_owned();
        let private = pkg_val
            .get("private")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let version = pkg_val
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or("0.0.0")
            .to_owned();

        let mut tags = Vec::new();
        match proj_val {
            None => errors.push(format!(
                "Package \"{name}\" is missing a valid project.json; every workspace package must declare scope and type tags."
            )),
            Some(proj) => {
                let proj_name = proj.get("name").and_then(Value::as_str).unwrap_or("");
                let alt_name = format!("@supacloud/{dir_name}");
                if proj_name != name && proj_name != alt_name {
                    errors.push(format!(
                        "Package \"{name}\" project.json name must be \"{name}\"."
                    ));
                }
                if let Some(arr) = proj.get("tags").and_then(Value::as_array) {
                    let mut seen = BTreeSet::new();
                    let mut duplicates = BTreeSet::new();
                    for item in arr {
                        let Some(t) = item.as_str() else {
                            errors.push(format!(
                                "Package \"{name}\" project.json tags must be a string array."
                            ));
                            tags.clear();
                            break;
                        };
                        if !seen.insert(t.to_owned()) {
                            duplicates.insert(t.to_owned());
                        }
                        tags.push(t.to_owned());
                    }
                    if !duplicates.is_empty() {
                        let list: Vec<String> = duplicates.into_iter().collect();
                        errors.push(format!(
                            "Package \"{name}\" has duplicate tags: {}.",
                            list.join(", ")
                        ));
                    }
                    let scope_count = tags.iter().filter(|t| t.starts_with("scope:")).count();
                    let type_count = tags.iter().filter(|t| t.starts_with("type:")).count();
                    if scope_count != 1 {
                        errors.push(format!(
                            "Package \"{name}\" must declare exactly one scope:* tag."
                        ));
                    }
                    if type_count != 1 {
                        errors.push(format!(
                            "Package \"{name}\" must declare exactly one type:* tag."
                        ));
                    }
                } else {
                    errors.push(format!(
                        "Package \"{name}\" project.json tags must be a string array."
                    ));
                }
            }
        }

        let optional_peers: BTreeSet<String> = pkg_val
            .get("peerDependenciesMeta")
            .and_then(Value::as_object)
            .map(|meta_map| {
                meta_map
                    .iter()
                    .filter(|(_, m)| m.get("optional").and_then(Value::as_bool) == Some(true))
                    .map(|(k, _)| k.clone())
                    .collect()
            })
            .unwrap_or_default();

        let mut internal_deps = BTreeSet::new();
        let mut runtime_deps = BTreeSet::new();
        for section in [
            "dependencies",
            "devDependencies",
            "peerDependencies",
            "optionalDependencies",
        ] {
            if let Some(obj) = pkg_val.get(section).and_then(Value::as_object) {
                for dep_name in obj.keys() {
                    if !known_names.contains(dep_name) || dep_name == &name {
                        continue;
                    }
                    if section == "dependencies" {
                        runtime_deps.insert(dep_name.clone());
                    }
                    if section == "peerDependencies" && optional_peers.contains(dep_name) {
                        continue;
                    }
                    let excluded = cfg
                        .excluded_peer_dependency_edges
                        .iter()
                        .any(|edge| edge.from == name && edge.to == *dep_name);
                    if excluded {
                        continue;
                    }
                    internal_deps.insert(dep_name.clone());
                }
            }
        }

        nodes.insert(
            name.clone(),
            WorkspacePackageNode {
                dir_name,
                name,
                private,
                version,
                tags,
                internal_deps: internal_deps.into_iter().collect(),
                runtime_deps: runtime_deps.into_iter().collect(),
            },
        );
    }

    Ok((nodes, errors))
}

fn check_rust_crate_boundaries(crates_dir: &Path, errors: &mut Vec<String>) {
    let cfg = &contract().rust_crate_boundaries;
    let Ok(entries) = fs::read_dir(crates_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let cargo_path = entry.path().join("Cargo.toml");
        let Ok(raw) = fs::read_to_string(&cargo_path) else {
            continue;
        };
        // 用 toml 真正解析 Cargo.toml：旧实现逐行匹配，会把任意表（如 [features]、[lib]）里的
        // `name = "..."` / `xxx = ...` 误当作包名或依赖，既漏报也误报。
        let Ok(manifest) = raw.parse::<toml::Table>() else {
            continue;
        };
        let Some(crate_name) = manifest
            .get("package")
            .and_then(|package| package.get("name"))
            .and_then(toml::Value::as_str)
        else {
            continue;
        };
        if !cfg.foundational_crates.iter().any(|c| c == crate_name) {
            continue;
        };
        let mut dependency_names: Vec<&str> = Vec::new();
        let dependency_tables = ["dependencies", "dev-dependencies", "build-dependencies"];
        for table in dependency_tables {
            if let Some(deps) = manifest.get(table).and_then(toml::Value::as_table) {
                dependency_names.extend(deps.keys().map(String::as_str));
            }
        }
        if let Some(targets) = manifest.get("target").and_then(toml::Value::as_table) {
            for target in targets.values() {
                for table in dependency_tables {
                    if let Some(deps) = target.get(table).and_then(toml::Value::as_table) {
                        dependency_names.extend(deps.keys().map(String::as_str));
                    }
                }
            }
        }
        for dep_crate in dependency_names {
            if cfg.daemon_and_service_crates.iter().any(|c| c == dep_crate) {
                errors.push(format!(
                    "[Rust Boundary Violation] Foundational crate \"{crate_name}\" must not depend upward on service/daemon crate \"{dep_crate}\"."
                ));
            }
        }
    }
}

fn strip_js_comments(source: &str) -> String {
    let block_re = Regex::new(r"/\*[\s\S]*?\*/").expect("valid block comment regex");
    let line_re = Regex::new(r"(?m)(?:^|[^:])//[^\n]*").expect("valid line comment regex");
    let without_blocks = block_re.replace_all(source, " ");
    line_re.replace_all(&without_blocks, "").into_owned()
}

fn strip_sql_comments(source: &str) -> String {
    let block_re = Regex::new(r"/\*[\s\S]*?\*/").expect("valid block comment regex");
    let line_re = Regex::new(r"(?m)--[^\n]*").expect("valid sql line comment regex");
    let without_blocks = block_re.replace_all(source, " ");
    line_re.replace_all(&without_blocks, "").into_owned()
}

fn extract_ts_specifiers(source: &str) -> BTreeSet<String> {
    let stripped = strip_js_comments(source);
    let mut specs = BTreeSet::new();
    let import_re = Regex::new(r#"(?s)(?:import|export)\s+(?:.*?\s+from\s+)?["']([^"']+)["']"#)
        .expect("valid import regex");
    for cap in import_re.captures_iter(&stripped) {
        if let Some(m) = cap.get(1) {
            specs.insert(m.as_str().to_owned());
        }
    }
    let dyn_re =
        Regex::new(r#"\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)"#).expect("valid dyn re");
    for cap in dyn_re.captures_iter(&stripped) {
        if let Some(m) = cap.get(1) {
            specs.insert(m.as_str().to_owned());
        }
    }
    specs
}

fn extract_ts_named_exports(source: &str) -> BTreeSet<String> {
    let stripped = strip_js_comments(source);
    let mut out = BTreeSet::new();
    let exp_re = Regex::new(r"\bexport\s+\{([^}]+)\}").expect("valid export regex");
    for cap in exp_re.captures_iter(&stripped) {
        let Some(list) = cap.get(1).map(|m| m.as_str()) else {
            continue;
        };
        for raw in list.split(',') {
            let trimmed = raw.trim();
            if trimmed.starts_with("type ") || trimmed.is_empty() {
                continue;
            }
            let alias = trimmed
                .split_whitespace()
                .collect::<Vec<_>>()
                .windows(2)
                .find(|w| w[0] == "as")
                .map(|w| w[1])
                .unwrap_or_else(|| trimmed.split_whitespace().next().unwrap_or(""));
            if !alias.is_empty() {
                out.insert(alias.to_owned());
            }
        }
    }
    out
}

fn extract_interface_body(source: &str, interface_name: &str) -> Option<String> {
    let stripped = strip_js_comments(source);
    let pattern = format!(
        r"\binterface\s+{}\b[^{{]*\{{",
        regex::escape(interface_name)
    );
    let header = Regex::new(&pattern).ok()?.find(&stripped)?;
    let bytes = stripped.as_bytes();
    let open = header.end() - 1;
    let mut depth = 0usize;
    for (idx, &b) in bytes.iter().enumerate().skip(open) {
        if b == b'{' {
            depth += 1;
        } else if b == b'}' {
            depth -= 1;
            if depth == 0 {
                return Some(stripped[open + 1..idx].to_owned());
            }
        }
    }
    None
}

fn extract_markdown_relative_links(markdown: &str) -> Vec<String> {
    let fence_re = Regex::new(r"(?s)```.*?```").expect("valid fence regex");
    let link_re = Regex::new(r"!?\[[^\]]*\]\(([^)]+)\)").expect("valid link regex");
    let scheme_re = Regex::new(r"^[a-zA-Z][a-zA-Z0-9+.-]*:").expect("valid scheme regex");
    let stripped = fence_re.replace_all(markdown, "");
    let mut targets = Vec::new();
    for cap in link_re.captures_iter(&stripped) {
        let raw = cap.get(1).map(|m| m.as_str().trim()).unwrap_or("");
        if raw.is_empty() || raw.starts_with('#') || scheme_re.is_match(raw) {
            continue;
        }
        let path_part = raw.split('#').next().unwrap_or("").trim();
        if !path_part.is_empty() {
            targets.push(path_part.to_owned());
        }
    }
    targets
}

pub fn check_structural_guardrails(
    repo_root: &Path,
    max_agents_md_bytes: Option<usize>,
) -> Vec<String> {
    let spec = &contract().structural_guardrails;
    let mut errors = Vec::new();
    let max_bytes = max_agents_md_bytes.unwrap_or(spec.agents_md_max_bytes);

    for rel in &spec.angular_free_app.entrypoints {
        let full = repo_root.join(rel);
        let Ok(src) = fs::read_to_string(&full) else {
            continue;
        };
        for imp in extract_ts_specifiers(&src) {
            let banned_prefix = spec
                .angular_free_app
                .forbidden_import_prefixes
                .iter()
                .any(|p| imp.starts_with(p));
            let banned_exact = spec
                .angular_free_app
                .forbidden_imports
                .iter()
                .any(|item| item == &imp);
            if banned_prefix || banned_exact {
                errors.push(format!(
                    "[App Entrypoint Boundary] \"{rel}\" imports \"{imp}\". Put Angular injector adapters in @supacloud/app/runtime instead."
                ));
            }
        }
        let exports = extract_ts_named_exports(&src);
        for banned in &spec.angular_free_app.forbidden_value_exports {
            if exports.contains(banned) {
                errors.push(format!(
                    "[App Entrypoint Boundary] \"{rel}\" exports \"{banned}\". Export runtime-only APIs from @supacloud/app/runtime instead."
                ));
            }
        }
    }

    for field_rule in &spec.forbidden_interface_fields {
        let full = repo_root.join(&field_rule.file);
        let Ok(src) = fs::read_to_string(&full) else {
            continue;
        };
        if let Some(body) = extract_interface_body(&src, &field_rule.interface_name) {
            let field_re = Regex::new(&format!(
                r"(?m)(?:^|[;\n])\s*(?:readonly\s+)?{}\s*[?:]",
                regex::escape(&field_rule.field_name)
            ))
            .expect("valid field regex");
            if field_re.is_match(&body) {
                errors.push(format!(
                    "[Static DI Freeze] \"{}\" ({}) declares forbidden field \"{}\".",
                    field_rule.file, field_rule.interface_name, field_rule.field_name
                ));
            }
        }
    }

    let ledger = &spec.command_ledger_separation;
    if let Ok(sql_raw) = fs::read_to_string(repo_root.join(&ledger.bootstrap_sql_file)) {
        let sql = strip_sql_comments(&sql_raw).to_ascii_lowercase();
        for ident in &ledger.bootstrap_forbidden_identifiers {
            if sql.contains(&ident.to_ascii_lowercase()) {
                errors.push(format!(
                    "[Command Ledger Boundary] \"{}\" references application ledger table \"{ident}\".",
                    ledger.bootstrap_sql_file
                ));
            }
        }
    }
    if let Ok(ts_raw) = fs::read_to_string(repo_root.join(&ledger.app_schema_ts_file)) {
        let ts = strip_js_comments(&ts_raw);
        let ddl_re = Regex::new(&format!(
            r"(?i)\b(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?{}\b",
            regex::escape(&ledger.app_forbidden_ddl_target)
        ))
        .expect("valid ddl regex");
        if ddl_re.is_match(&ts) {
            errors.push(format!(
                "[Command Ledger Boundary] \"{}\" mutates tenant bootstrap table \"{}\".",
                ledger.app_schema_ts_file, ledger.app_forbidden_ddl_target
            ));
        }
    }

    for rel in &spec.zenstack_isolated_db_files.files {
        let full = repo_root.join(rel);
        let Ok(src) = fs::read_to_string(&full) else {
            continue;
        };
        for imp in extract_ts_specifiers(&src) {
            let banned_prefix = spec
                .zenstack_isolated_db_files
                .forbidden_import_prefixes
                .iter()
                .any(|p| imp.starts_with(p));
            let banned_exact = spec
                .zenstack_isolated_db_files
                .forbidden_imports
                .iter()
                .any(|item| item == &imp);
            if banned_prefix || banned_exact {
                errors.push(format!(
                    "[Database Adapter Boundary] \"{rel}\" imports \"{imp}\". Keep catalog/RLS/SQL governance independent of ZenStack/Kysely."
                ));
            }
        }
    }

    let agents_path = repo_root.join("AGENTS.md");
    if let Ok(content) = fs::read_to_string(&agents_path) {
        if content.len() > max_bytes {
            errors.push(format!(
                "[Agent Prose Budget] \"AGENTS.md\" is {} bytes (max {max_bytes} bytes).",
                content.len()
            ));
        }
        for rel_target in extract_markdown_relative_links(&content) {
            if !repo_root.join(&rel_target).exists() {
                errors.push(format!(
                    "[Agent Doc Drift] \"AGENTS.md\" links to missing path \"{rel_target}\"."
                ));
            }
        }
    }

    for req in &spec.required_file_substrings {
        let full = repo_root.join(&req.file);
        let Ok(raw) = fs::read_to_string(&full) else {
            continue;
        };
        let text = if req.strip_ts_comments {
            strip_js_comments(&raw)
        } else {
            raw
        };
        for needle in &req.required_substrings {
            if !text.contains(needle) {
                errors.push(format!(
                    "[{}] \"{}\" is missing required guardrail token \"{needle}\".",
                    req.tag, req.file
                ));
            }
        }
    }

    if repo_root.join("crates/contracts/contracts").is_dir() {
        for rel in &spec.required_contract_files {
            if !repo_root.join(rel).is_file() {
                errors.push(format!(
                    "[Cross-Language Contract Parity] Missing required Rust/TS contract file \"{rel}\"."
                ));
            }
        }
    }

    errors
}

fn detect_package_cycles(nodes: &BTreeMap<String, WorkspacePackageNode>, errors: &mut Vec<String>) {
    fn dfs(
        current: &str,
        nodes: &BTreeMap<String, WorkspacePackageNode>,
        visited: &mut BTreeSet<String>,
        rec_stack: &mut BTreeSet<String>,
        path: &mut Vec<String>,
        errors: &mut Vec<String>,
    ) {
        visited.insert(current.to_owned());
        rec_stack.insert(current.to_owned());
        path.push(current.to_owned());
        if let Some(proj) = nodes.get(current) {
            for dep in &proj.internal_deps {
                if !nodes.contains_key(dep) {
                    continue;
                }
                if !visited.contains(dep) {
                    dfs(dep, nodes, visited, rec_stack, path, errors);
                } else if rec_stack.contains(dep) {
                    let mut chain = path.clone();
                    chain.push(dep.clone());
                    errors.push(format!(
                        "[Circular Dependency] Cycle detected: {}",
                        chain.join(" -> ")
                    ));
                }
            }
        }
        path.pop();
        rec_stack.remove(current);
    }

    let mut visited = BTreeSet::new();
    let mut rec_stack = BTreeSet::new();
    let mut path = Vec::new();
    for name in nodes.keys() {
        if !visited.contains(name) {
            dfs(name, nodes, &mut visited, &mut rec_stack, &mut path, errors);
        }
    }
}

pub fn check_workspace_boundaries(packages_dir: &Path) -> Result<WorkspaceBoundaryReport, String> {
    let cfg = contract();
    let (nodes, mut errors) = load_workspace_packages(packages_dir)?;

    for (pkg_name, req) in &cfg.required_package_tags {
        match nodes.get(pkg_name) {
            None => errors.push(format!(
                "[Boundary Metadata] Required workspace package \"{pkg_name}\" is not present."
            )),
            Some(node) => {
                for tag in req {
                    if !node.tags.iter().any(|t| t == tag) {
                        errors.push(format!(
                            "[Boundary Metadata] Package \"{pkg_name}\" must declare tag \"{tag}\"."
                        ));
                    }
                }
            }
        }
    }

    for node in nodes.values() {
        for rule in &cfg.package_tag_rules {
            if !node.tags.iter().any(|t| t == &rule.source_tag) {
                continue;
            }
            for dep_name in &node.internal_deps {
                let Some(dep_node) = nodes.get(dep_name) else {
                    continue;
                };
                for banned in &rule.banned_dependencies_with_tags {
                    if dep_node.tags.iter().any(|t| t == banned) {
                        errors.push(format!(
                            "[Boundary Violation] Package \"{}\" ({}) must not depend on \"{dep_name}\" ({banned}).",
                            node.name, rule.source_tag
                        ));
                    }
                }
                if !rule.only_depend_on_libs_with_tags.is_empty() {
                    let allowed = dep_node
                        .tags
                        .iter()
                        .any(|t| rule.only_depend_on_libs_with_tags.contains(t));
                    if !allowed && !dep_node.tags.is_empty() {
                        errors.push(format!(
                            "[Boundary Violation] Package \"{}\" ({}) may only depend on {:?} (found \"{dep_name}\").",
                            node.name, rule.source_tag, rule.only_depend_on_libs_with_tags
                        ));
                    }
                }
            }
        }
    }

    detect_package_cycles(&nodes, &mut errors);

    if let Some(repo_root) = packages_dir.parent() {
        let crates_dir = repo_root.join("crates");
        if crates_dir.is_dir() {
            check_rust_crate_boundaries(&crates_dir, &mut errors);
        }
        if repo_root.join("AGENTS.md").is_file() || repo_root.join("crates/contracts").is_dir() {
            errors.extend(check_structural_guardrails(repo_root, None));
        }
    }

    Ok(WorkspaceBoundaryReport {
        ok: errors.is_empty(),
        packages_checked: nodes.len(),
        errors,
    })
}

fn walk_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or_default();
        if name == "target" || name == ".git" {
            continue;
        }
        if p.is_dir() {
            walk_rs_files(&p, out);
        } else if p.extension().and_then(|s| s.to_str()) == Some("rs") {
            out.push(p);
        }
    }
}

pub fn check_rust_file_line_caps(crates_dir: &Path) -> RustLineCapReport {
    let cfg = &contract().rust_crate_boundaries;
    let max_lines = cfg.max_source_file_lines;
    let mut files = Vec::new();
    walk_rs_files(crates_dir, &mut files);

    let mut total_lines = 0usize;
    let mut max_file_lines = 0usize;
    let mut violations = Vec::new();

    for file in &files {
        let Ok(content) = fs::read_to_string(file) else {
            continue;
        };
        let line_count = content.lines().count();
        total_lines += line_count;
        if line_count > max_file_lines {
            max_file_lines = line_count;
        }
        let rel = file
            .strip_prefix(crates_dir)
            .unwrap_or(file)
            .to_string_lossy()
            .replace('\\', "/");

        if line_count >= max_lines {
            violations.push(format!(
                "{rel}: {line_count} lines exceeds hard < {max_lines}-line ceiling"
            ));
        }

        let crate_dir = rel.split('/').next().unwrap_or("");
        let legacy_ffi_exempt = cfg
            .legacy_ffi_exempt_crate_dirs
            .iter()
            .any(|dir| dir == crate_dir);
        let is_crate_root = rel.ends_with("/src/lib.rs") || rel.ends_with("/src/main.rs");
        if is_crate_root && !legacy_ffi_exempt && !content.contains("#![forbid(unsafe_code)]") {
            violations.push(format!(
                "{rel}: crate root missing mandatory #![forbid(unsafe_code)]"
            ));
        }
    }

    RustLineCapReport {
        ok: violations.is_empty(),
        files_checked: files.len(),
        total_lines,
        max_file_lines,
        violations,
    }
}

pub fn check_esm_package_policies(packages_dir: &Path) -> Result<Vec<String>, String> {
    let entries = fs::read_dir(packages_dir)
        .map_err(|e| format!("failed to read '{}': {e}", packages_dir.display()))?;
    let mut violations = Vec::new();
    for entry in entries.flatten() {
        let pkg_path = entry.path().join("package.json");
        let Ok(raw) = fs::read_to_string(&pkg_path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            violations.push(format!("Invalid JSON in {}", pkg_path.display()));
            continue;
        };
        let private = val.get("private").and_then(Value::as_bool).unwrap_or(false);
        if private {
            continue;
        }
        let name = val
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("<unnamed>");
        if val.get("version").and_then(Value::as_str).is_none() {
            violations.push(format!("Publishable package '{name}' missing version"));
        }
        let has_entry = val.get("exports").is_some()
            || val.get("bin").is_some()
            || val.get("main").is_some()
            || val.get("svelte").is_some();
        if !has_entry {
            violations.push(format!(
                "Publishable package '{name}' missing exports/bin/main entrypoint"
            ));
        }
    }
    Ok(violations)
}
