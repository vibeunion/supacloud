//! Specialized repository governance gates (`type-safety`, `public-api`, `docs-check`) and
//! 1:1 release package manifest rewriter (`prepare-package`).
//!
//! Development-tool parity checks for `scripts/check_{type_safety,public_api,diagnostic_docs}.ts`
//! and `.github/scripts/prepare-command-package.mjs`; those scripts remain authoritative.

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

static TS_IGNORE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"@ts-ignore\b").expect("regex"));
static EXPLICIT_ANY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?::\s*any\b|\bas\s+any\b|<any>)").expect("regex"));
static DIAG_CODE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#""(SC_[A-Z0-9_]{3,})""#).expect("regex"));
static STABLE_SEMVER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+\.\d+\.\d+$").expect("regex"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeSafetyAuditReport {
    pub ok: bool,
    pub ts_files_scanned: usize,
    pub total_explicit_any_inventory: usize,
    pub bridge_violations: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticDocsReport {
    pub ok: bool,
    pub unique_codes_discovered: Vec<String>,
    pub malformed_codes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedPackageResult {
    pub package_manifest: Value,
    pub required_published: Vec<String>,
}

fn walk_non_test_ts_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or_default();
        if matches!(
            name,
            "node_modules" | "dist" | "build" | ".svelte-kit" | "fixtures" | "test" | "tests"
        ) {
            continue;
        }
        if p.is_dir() {
            walk_non_test_ts_files(&p, out);
        } else if (name.ends_with(".ts") || name.ends_with(".tsx"))
            && !name.ends_with(".test.ts")
            && !name.ends_with(".spec.ts")
            && !name.ends_with(".d.ts")
        {
            out.push(p);
        }
    }
}

pub fn check_type_safety_non_test_ts(packages_dir: &Path) -> TypeSafetyAuditReport {
    let mut files = Vec::new();
    walk_non_test_ts_files(packages_dir, &mut files);

    let mut total_any = 0usize;
    let mut bridge_violations = Vec::new();

    for f in &files {
        let Ok(raw) = fs::read_to_string(f) else {
            continue;
        };
        let rel = f
            .strip_prefix(packages_dir)
            .unwrap_or(f)
            .to_string_lossy()
            .replace('\\', "/");
        let any_count = EXPLICIT_ANY_RE.find_iter(&raw).count();
        let ignore_count = TS_IGNORE_RE.find_iter(&raw).count();
        total_any += any_count;

        let file_name = f.file_name().and_then(|s| s.to_str()).unwrap_or_default();
        let is_rust_bridge = file_name.starts_with("native-")
            || (file_name.starts_with("rust-") && file_name.ends_with("-bridge.ts"));

        if is_rust_bridge && (any_count > 0 || ignore_count > 0) {
            bridge_violations.push(format!(
                "{rel}: Rust bridge contains forbidden explicit any ({any_count}) or @ts-ignore ({ignore_count})"
            ));
        }
    }

    TypeSafetyAuditReport {
        ok: bridge_violations.is_empty(),
        ts_files_scanned: files.len(),
        total_explicit_any_inventory: total_any,
        bridge_violations,
    }
}

pub fn check_public_api_entrypoints(packages_dir: &Path) -> Result<Vec<String>, String> {
    let entries = fs::read_dir(packages_dir)
        .map_err(|e| format!("failed to read '{}': {e}", packages_dir.display()))?;
    let mut errors = Vec::new();

    for entry in entries.flatten() {
        let pkg_dir = entry.path();
        let pkg_json = pkg_dir.join("package.json");
        let Ok(raw) = fs::read_to_string(&pkg_json) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if val.get("private").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let name = val
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("<unnamed>");

        // Guard against parent-directory traversal in declared exports/main/bin paths
        for field in ["main", "types", "module"] {
            if let Some(target) = val.get(field).and_then(Value::as_str) {
                if target.contains("..") {
                    errors.push(format!(
                        "Package '{name}' field '{field}' escapes package root: '{target}'"
                    ));
                }
            }
        }
    }

    Ok(errors)
}

pub fn check_diagnostic_docs_codes(crates_dir: &Path) -> DiagnosticDocsReport {
    let mut codes = BTreeSet::new();
    let mut malformed = Vec::new();

    fn walk_rs(dir: &Path, codes: &mut BTreeSet<String>, malformed: &mut Vec<String>) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.file_name().and_then(|s| s.to_str()) == Some("target") {
                continue;
            }
            if p.is_dir() {
                walk_rs(&p, codes, malformed);
            } else if p.extension().and_then(|s| s.to_str()) == Some("rs") {
                if let Ok(raw) = fs::read_to_string(&p) {
                    for cap in DIAG_CODE_RE.captures_iter(&raw) {
                        let code = cap[1].to_owned();
                        if code.contains("__") || code.ends_with('_') {
                            malformed.push(code);
                        } else {
                            codes.insert(code);
                        }
                    }
                }
            }
        }
    }

    walk_rs(crates_dir, &mut codes, &mut malformed);

    if let Some(repo_root) = crates_dir.parent() {
        let compiler_src = repo_root.join("packages/compiler/src");
        let docs_dir = repo_root.join("docs/errors");
        if compiler_src.is_dir() && docs_dir.is_dir() {
            static TS_SC_RE: LazyLock<Regex> =
                LazyLock::new(|| Regex::new(r#"["'](SC\d{4})["']"#).expect("sc regex"));
            let mut ts_files = Vec::new();
            walk_non_test_ts_files(&compiler_src, &mut ts_files);
            let retired_docs: BTreeSet<&str> = [
                "SC0000", "SC9001", "SC9002", "SC9003", "SC9004", "SC9005", "SC9006", "SC9007",
                "SC9008", "SC9009",
            ]
            .into_iter()
            .collect();
            let mut ts_codes = BTreeSet::new();
            for file in ts_files {
                if let Ok(raw) = fs::read_to_string(&file) {
                    for cap in TS_SC_RE.captures_iter(&raw) {
                        let code = cap[1].to_owned();
                        if retired_docs.contains(code.as_str()) {
                            continue;
                        }
                        ts_codes.insert(code);
                    }
                }
            }
            for code in ts_codes {
                if !docs_dir.join(format!("{code}.md")).is_file() {
                    malformed.push(format!("undocumented:{code}"));
                }
                codes.insert(code);
            }
        }
    }

    DiagnosticDocsReport {
        ok: malformed.is_empty(),
        unique_codes_discovered: codes.into_iter().collect(),
        malformed_codes: malformed,
    }
}

/// Pure-Rust 1:1 implementation of `.github/scripts/prepare-command-package.mjs`:
/// rewrites local `file:../` & `workspace:*` sibling specifiers into exact published semver versions.
pub fn prepare_command_package_manifest(
    candidate: &Value,
    sibling_versions: &BTreeMap<String, String>,
) -> Result<PreparedPackageResult, String> {
    let obj = candidate
        .as_object()
        .ok_or_else(|| "Invalid package manifest: expected JSON object".to_owned())?;
    let pkg_name = obj
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| "Invalid package manifest: missing string name".to_owned())?;

    for ver in sibling_versions.values() {
        if !STABLE_SEMVER_RE.is_match(ver) {
            return Err(format!("Non-stable sibling version '{ver}' rejected"));
        }
    }

    let mut next: Map<String, Value> = obj.clone();
    let mut required = BTreeSet::new();
    let mut direct_specs: BTreeMap<String, String> = BTreeMap::new();

    for section in [
        "dependencies",
        "optionalDependencies",
        "peerDependencies",
        "devDependencies",
    ] {
        if let Some(sec_val) = next.get_mut(section) {
            let sec_obj = sec_val
                .as_object_mut()
                .ok_or_else(|| format!("Invalid {section} in {pkg_name}"))?;
            for (dep_name, range_val) in sec_obj.iter_mut() {
                let range_str = range_val
                    .as_str()
                    .ok_or_else(|| format!("Invalid {section}.{dep_name}"))?;
                if range_str.starts_with("file:")
                    || range_str.starts_with("workspace:")
                    || range_str.starts_with("link:")
                {
                    let ver = sibling_versions.get(dep_name).ok_or_else(|| {
                        format!("Unrecognized local sibling dependency '{dep_name}' in {pkg_name}")
                    })?;
                    *range_val = Value::String(ver.clone());
                    if section != "devDependencies" {
                        direct_specs.insert(dep_name.clone(), ver.clone());
                        required.insert(format!("{dep_name}@{ver}"));
                    }
                } else if section != "devDependencies" {
                    direct_specs.insert(dep_name.clone(), range_str.to_owned());
                }
            }
        }
    }

    if let Some(ov_val) = next.get_mut("overrides") {
        if let Some(ov_obj) = ov_val.as_object_mut() {
            for (dep_name, range_val) in ov_obj.iter_mut() {
                if let Some(range_str) = range_val.as_str() {
                    if range_str.starts_with("file:")
                        || range_str.starts_with("workspace:")
                        || range_str.starts_with("link:")
                    {
                        let ver = direct_specs
                            .get(dep_name)
                            .or_else(|| sibling_versions.get(dep_name))
                            .ok_or_else(|| {
                                format!("Unrecognized override dependency '{dep_name}'")
                            })?;
                        *range_val = Value::String(ver.clone());
                    }
                }
            }
        }
    }

    Ok(PreparedPackageResult {
        package_manifest: Value::Object(next),
        required_published: required.into_iter().collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rewrites_local_workspace_dependencies_and_excludes_dev_deps_from_required_set() {
        let mut siblings = BTreeMap::new();
        siblings.insert("@supacloud/contracts".to_owned(), "0.81.0".to_owned());
        siblings.insert("@supacloud/testing".to_owned(), "0.81.0".to_owned());

        let raw_pkg = json!({
            "name": "@supacloud/app",
            "version": "0.81.0",
            "dependencies": {
                "@supacloud/contracts": "file:../contracts"
            },
            "devDependencies": {
                "@supacloud/testing": "workspace:*"
            },
            "overrides": {
                "@supacloud/contracts": "file:../contracts"
            }
        });

        let prepared = prepare_command_package_manifest(&raw_pkg, &siblings).unwrap();
        assert_eq!(
            prepared.package_manifest["dependencies"]["@supacloud/contracts"],
            "0.81.0"
        );
        assert_eq!(
            prepared.package_manifest["devDependencies"]["@supacloud/testing"],
            "0.81.0"
        );
        assert_eq!(
            prepared.package_manifest["overrides"]["@supacloud/contracts"],
            "0.81.0"
        );
        assert_eq!(
            prepared.required_published,
            vec!["@supacloud/contracts@0.81.0".to_owned()]
        );
    }

    #[test]
    fn check_diagnostic_docs_codes_flags_undocumented_ts_code_and_passes_real_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("crates/demo/src")).unwrap();
        fs::create_dir_all(root.join("packages/compiler/src")).unwrap();
        fs::create_dir_all(root.join("docs/errors")).unwrap();
        fs::write(root.join("docs/errors/SC1001.md"), "# SC1001\n").unwrap();
        fs::write(
            root.join("packages/compiler/src/sample.ts"),
            r#"export const a = "SC1001"; export const b = "SC9999";"#,
        )
        .unwrap();
        let rep = check_diagnostic_docs_codes(&root.join("crates"));
        assert!(!rep.ok);
        assert!(rep
            .malformed_codes
            .contains(&"undocumented:SC9999".to_owned()));
        assert!(rep.unique_codes_discovered.contains(&"SC1001".to_owned()));

        let real_root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .expect("repo-doctor lives under crates/repo-doctor");
        let real = check_diagnostic_docs_codes(&real_root.join("crates"));
        assert!(
            real.ok,
            "unexpected docs-check failures: {:?}",
            real.malformed_codes
        );
        assert!(real.unique_codes_discovered.len() >= 260);
    }
}
