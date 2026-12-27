//! Native Rust monorepo governance checks: Workspace Package Boundary Rules, Rust `< 2,000`-line &
//! `#![forbid(unsafe_code)]` invariant gate, and ESM `package.json` policy verifier.
//!
//! Development-tool parity checks for `scripts/check_workspace_boundaries.ts` and
//! `.github/scripts/esm-package-policy.mjs`; those scripts remain authoritative
//! repository gates.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

pub const MAX_RUST_SOURCE_FILE_LINES: usize = 2_000;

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
    let entries = fs::read_dir(packages_dir)
        .map_err(|e| format!("failed to read '{}': {e}", packages_dir.display()))?;
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();

    let mut raw_packages: Vec<(String, Value, Option<Value>)> = Vec::new();
    let mut known_names = BTreeSet::new();
    let mut errors = Vec::new();

    for dir in dirs {
        let pkg_json_path = dir.join("package.json");
        let Ok(pkg_raw) = fs::read_to_string(&pkg_json_path) else {
            continue;
        };
        let Ok(pkg_val) = serde_json::from_str::<Value>(&pkg_raw) else {
            errors.push(format!("Invalid JSON in {}", pkg_json_path.display()));
            continue;
        };
        let dir_name = dir
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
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
                    for item in arr {
                        if let Some(t) = item.as_str() {
                            tags.push(t.to_owned());
                        }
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
                    if name == "@supacloud/db" && dep_name == "@supacloud/db-zenstack" {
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

const FOUNDATIONAL_RUST_CRATES: &[&str] = &[
    "supacloud-contracts",
    "supacloud-runtime-core",
    "supacloud-dataplane-core",
    "supacloud-fs-authority",
    "supacloud-realtime-core",
    "supacloud-image-core",
];

const DAEMON_AND_SERVICE_RUST_CRATES: &[&str] = &[
    "supacloud-data-gateway",
    "supacloud-realtime-gateway",
    "supacloud-control-bff",
    "supacloud-studio-host",
    "supacloud-worker-supervisor",
    "supacloud-edge-supervisor",
    "supacloud-opsd",
    "supacloud-standalone",
    "supacloud-pingap-edge",
    "supacloud-platformd",
    "supacloud-ai-gateway",
    "supacloud-image-gateway",
];

fn check_rust_crate_boundaries(crates_dir: &Path, errors: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(crates_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let cargo_path = entry.path().join("Cargo.toml");
        let Ok(raw) = fs::read_to_string(&cargo_path) else {
            continue;
        };
        let crate_name = raw.lines().find_map(|line| {
            let trimmed = line.trim();
            let rest = trimmed.strip_prefix("name")?;
            let eq = rest.trim_start().strip_prefix('=')?;
            let val = eq.trim();
            val.strip_prefix('"')?.strip_suffix('"')
        });
        let Some(crate_name) = crate_name else {
            continue;
        };
        if !FOUNDATIONAL_RUST_CRATES.contains(&crate_name) {
            continue;
        };
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('[') {
                continue;
            }
            if let Some((lhs, _)) = trimmed.split_once('=') {
                let dep_crate = lhs
                    .trim()
                    .strip_suffix(".workspace")
                    .unwrap_or(lhs.trim())
                    .trim();
                if DAEMON_AND_SERVICE_RUST_CRATES.contains(&dep_crate) {
                    errors.push(format!(
                        "[Rust Boundary Violation] Foundational crate \"{crate_name}\" must not depend upward on service/daemon crate \"{dep_crate}\"."
                    ));
                }
            }
        }
    }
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
    let (nodes, mut errors) = load_workspace_packages(packages_dir)?;

    let required_tags: &[(&str, &[&str])] = &[
        (
            "@supacloud/edge-runtime",
            &["scope:runtime", "type:runtime"],
        ),
        ("web-console", &["scope:cloud", "type:app"]),
        ("@supacloud/db", &["scope:core", "type:database"]),
    ];
    for (pkg_name, req) in required_tags {
        if let Some(node) = nodes.get(*pkg_name) {
            for tag in *req {
                if !node.tags.iter().any(|t| t == tag) {
                    errors.push(format!(
                        "Package \"{pkg_name}\" is missing required boundary tag \"{tag}\"."
                    ));
                }
            }
        }
    }

    let banned_rules: &[(&str, &[&str])] = &[
        (
            "type:compiler",
            &[
                "type:runtime",
                "type:api",
                "type:app",
                "type:cli",
                "type:framework",
            ],
        ),
        (
            "type:framework",
            &[
                "type:runtime",
                "type:api",
                "type:app",
                "type:cli",
                "type:compiler",
            ],
        ),
        (
            "type:database",
            &[
                "type:runtime",
                "type:api",
                "type:app",
                "type:cli",
                "type:compiler",
            ],
        ),
        (
            "type:client",
            &[
                "type:runtime",
                "type:api",
                "type:app",
                "type:cli",
                "type:admin",
            ],
        ),
        (
            "type:runtime",
            &[
                "type:cli",
                "type:app",
                "type:admin",
                "type:api",
                "type:compiler",
            ],
        ),
        (
            "type:api",
            &[
                "type:app",
                "type:cli",
                "type:admin",
                "type:distribution",
                "type:compiler",
            ],
        ),
        (
            "type:app",
            &[
                "type:api",
                "type:runtime",
                "type:database",
                "type:admin",
                "type:cli",
                "type:distribution",
                "type:compiler",
            ],
        ),
    ];

    for node in nodes.values() {
        for (src_tag, banned_list) in banned_rules {
            if node.tags.iter().any(|t| t == src_tag) {
                for dep_name in &node.internal_deps {
                    if let Some(dep_node) = nodes.get(dep_name) {
                        for banned in *banned_list {
                            if dep_node.tags.iter().any(|t| t == banned) {
                                errors.push(format!(
                                    "Boundary violation: \"{}\" ({src_tag}) cannot depend on \"{dep_name}\" ({banned}).",
                                    node.name
                                ));
                            }
                        }
                    }
                }
            }
        }

        if node.tags.iter().any(|t| t == "type:distribution") {
            for dep_name in &node.internal_deps {
                if let Some(dep_node) = nodes.get(dep_name) {
                    let allowed = dep_node
                        .tags
                        .iter()
                        .any(|t| t == "type:admin" || t == "type:cli");
                    if !allowed && !dep_node.tags.is_empty() {
                        errors.push(format!(
                            "Boundary violation: distribution package \"{}\" may only depend on type:admin or type:cli (found \"{dep_name}\").",
                            node.name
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

        if line_count >= MAX_RUST_SOURCE_FILE_LINES {
            violations.push(format!(
                "{rel}: {line_count} lines exceeds hard < {MAX_RUST_SOURCE_FILE_LINES}-line ceiling"
            ));
        }

        let crate_dir = rel.split('/').next().unwrap_or("");
        let legacy_ffi_exempt = matches!(
            crate_dir,
            "image-core" | "image-gateway" | "office-converter" | "pdf-helper" | "realtime-gateway"
        );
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
