//! Automated V1 production surface freeze & monitoring parity gate (`supacloud-doctor production-readiness`).

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

static ALERT_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*-\s*alert:\s*([A-Za-z0-9_]+)\s*$").expect("alert regex"));
static RUNBOOK_ANCHOR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*runbook:\s*docs/request-task-tracing\.md#([a-z0-9-]+)\s*$")
        .expect("runbook regex")
});
static METRIC_REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bsupacloud_[a-z0-9_]+\b").expect("metric regex"));
static TEST_ALERT_NAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)\balertname:\s*([A-Za-z0-9_]+)\b").expect("test alertname regex")
});
static HTML_ANCHOR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"<a\s+id="([a-z0-9-]+)"\s*>"#).expect("anchor regex"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductionReadinessReport {
    pub ok: bool,
    pub crates_classified: usize,
    pub packages_classified: usize,
    pub alerts_checked: usize,
    pub metrics_checked: usize,
    pub violations: Vec<String>,
}

fn discover_crates(crates_dir: &Path) -> BTreeSet<String> {
    let mut set = BTreeSet::new();
    let Ok(entries) = fs::read_dir(crates_dir) else {
        return set;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() && p.join("Cargo.toml").is_file() {
            if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                set.insert(name.to_owned());
            }
        }
    }
    set
}

fn discover_packages(packages_dir: &Path) -> BTreeSet<String> {
    let mut set = BTreeSet::new();
    let Ok(entries) = fs::read_dir(packages_dir) else {
        return set;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() && p.join("package.json").is_file() {
            if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                set.insert(name.to_owned());
            }
        }
    }
    set
}

fn collect_non_test_rs_sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or_default();
        if matches!(name, "target" | ".git" | "tests") {
            continue;
        }
        if p.is_dir() {
            collect_non_test_rs_sources(&p, out);
        } else if name.ends_with(".rs")
            && !name.ends_with("_tests.rs")
            && !name.starts_with("tests_")
        {
            out.push(p);
        }
    }
}

fn strip_cfg_test_mod_tail(src: &str) -> &str {
    let lines: Vec<&str> = src.lines().collect();
    let mut offset = 0usize;
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with("#[cfg(test)]") {
            let next_non_empty = lines[idx + 1..]
                .iter()
                .map(|l| l.trim())
                .find(|l| !l.is_empty());
            if next_non_empty.is_some_and(|l| l.starts_with("mod tests")) {
                return &src[..offset];
            }
        }
        offset += line.len() + 1;
        if offset > src.len() {
            break;
        }
    }
    src
}

fn check_tier_map(
    label: &str,
    actual: &BTreeSet<String>,
    raw_map: Option<&serde_json::Map<String, Value>>,
    allowed_tiers: &[&str],
    violations: &mut Vec<String>,
) -> usize {
    let Some(map) = raw_map else {
        violations.push(format!("matrix missing object '{label}'"));
        return 0;
    };
    let mut declared = BTreeMap::new();
    for (name, val) in map {
        let tier = val.as_str().unwrap_or("");
        if !allowed_tiers.contains(&tier) {
            violations.push(format!(
                "{label}.{name} has invalid tier '{tier}' (allowed: {allowed_tiers:?})"
            ));
        }
        declared.insert(name.clone(), tier.to_owned());
    }
    for name in actual {
        if !declared.contains_key(name) {
            violations.push(format!("unclassified {label} entry '{name}' in matrix"));
        }
    }
    for name in declared.keys() {
        if !actual.contains(name) {
            violations.push(format!(
                "stale {label} entry '{name}' does not exist on disk"
            ));
        }
    }
    declared.len()
}

fn base_metric_name(series: &str) -> &str {
    for suffix in ["_bucket", "_sum", "_count"] {
        if let Some(stripped) = series.strip_suffix(suffix) {
            return stripped;
        }
    }
    series
}

pub fn check_production_readiness(repo_root: &Path) -> ProductionReadinessReport {
    let mut violations = Vec::new();
    let matrix_path = repo_root.join("docs/production-readiness-matrix.json");
    let matrix_val: Option<Value> = fs::read_to_string(&matrix_path)
        .map_err(|e| violations.push(format!("missing matrix {}: {e}", matrix_path.display())))
        .ok()
        .and_then(|raw| {
            serde_json::from_str::<Value>(&raw)
                .map_err(|e| violations.push(format!("invalid matrix JSON: {e}")))
                .ok()
        });

    let actual_crates = discover_crates(&repo_root.join("crates"));
    let actual_packages = discover_packages(&repo_root.join("packages"));

    let mut crates_classified = 0usize;
    let mut packages_classified = 0usize;
    if let Some(ref matrix) = matrix_val {
        if matrix.get("schema").and_then(Value::as_str)
            != Some("supacloud.production-readiness-matrix.v1")
        {
            violations
                .push("matrix schema must be supacloud.production-readiness-matrix.v1".to_owned());
        }
        crates_classified = check_tier_map(
            "crateTiers",
            &actual_crates,
            matrix.get("crateTiers").and_then(Value::as_object),
            &["ga_core", "ga_bounded", "optional_layer"],
            &mut violations,
        );
        packages_classified = check_tier_map(
            "packageTiers",
            &actual_packages,
            matrix.get("packageTiers").and_then(Value::as_object),
            &["ga_core", "optional_layer"],
            &mut violations,
        );

        let pg_major = matrix
            .pointer("/primaryBaseline/postgresMajor")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let pigsty_ver = matrix
            .pointer("/primaryBaseline/pigstyVersion")
            .and_then(Value::as_str)
            .unwrap_or("");
        let postrust_ver = matrix
            .pointer("/primaryBaseline/postrustVersion")
            .and_then(Value::as_str)
            .unwrap_or("");
        let ferriskey_ver = matrix
            .pointer("/primaryBaseline/ferriskeyVersion")
            .and_then(Value::as_str)
            .unwrap_or("");
        let legacy_gotrue_ver = matrix
            .pointer("/primaryBaseline/legacyGotrueMigrationSourceVersion")
            .and_then(Value::as_str)
            .unwrap_or("");
        let rt_default = matrix
            .pointer("/primaryBaseline/realtimeEngineDefault")
            .and_then(Value::as_str)
            .unwrap_or("");
        let rt_rollback = matrix
            .pointer("/primaryBaseline/realtimeRollbackEngine")
            .and_then(Value::as_str)
            .unwrap_or("");
        if rt_default != "rust" {
            violations.push(format!(
                "primaryBaseline.realtimeEngineDefault must be 'rust' (got '{rt_default}')"
            ));
        }
        if rt_rollback != "retired" {
            violations.push(format!(
                "primaryBaseline.realtimeRollbackEngine must be 'retired' (got '{rt_rollback}')"
            ));
        }

        // Version pin parity across config.env, install.sh, studio-host probes.rs, and baseline docs
        let pin_checks: &[(&str, Vec<String>)] = &[
            (
                "config.env",
                vec![
                    format!("PG_VERSION={pg_major}"),
                    format!("PIGSTY_VERSION=\"{pigsty_ver}\""),
                ],
            ),
            (
                "install.sh",
                vec![
                    format!("PG_VERSION:-{pg_major}"),
                    format!("PIGSTY_VERSION:-{pigsty_ver}"),
                ],
            ),
            (
                "crates/studio-host/src/probes.rs",
                vec![format!("\"postgres_baseline\": \"{pg_major}\"")],
            ),
            (
                "docs/self-hosted-stable-baseline.md",
                vec![
                    pigsty_ver.to_owned(),
                    format!("PG_VERSION={pg_major}"),
                    postrust_ver.to_owned(),
                    ferriskey_ver.to_owned(),
                    legacy_gotrue_ver.to_owned(),
                ],
            ),
            (
                "docs/self-hosted-stable-baseline.zh-CN.md",
                vec![
                    pigsty_ver.to_owned(),
                    format!("PG_VERSION={pg_major}"),
                    postrust_ver.to_owned(),
                    ferriskey_ver.to_owned(),
                    legacy_gotrue_ver.to_owned(),
                ],
            ),
        ];

        for (rel, needles) in pin_checks {
            match fs::read_to_string(repo_root.join(rel)) {
                Ok(content) => {
                    for needle in needles {
                        if !content.contains(needle.as_str()) {
                            violations
                                .push(format!("version pin drift in {rel}: missing '{needle}'"));
                        }
                    }
                }
                Err(e) => violations.push(format!("missing baseline file {rel}: {e}")),
            }
        }
    }

    // Monitoring rules, runbook anchors, promtool tests, and Rust emission parity
    let rules_path = repo_root.join("infrastructure/monitoring/supacloud-slo.rules.yml");
    let rules_test_path = repo_root.join("infrastructure/monitoring/supacloud-slo.rules.test.yml");
    let runbook_path = repo_root.join("docs/request-task-tracing.md");

    let mut alerts_checked = 0usize;
    let mut metrics_checked = 0usize;

    match (
        fs::read_to_string(&rules_path),
        fs::read_to_string(&rules_test_path),
        fs::read_to_string(&runbook_path),
    ) {
        (Ok(rules_raw), Ok(rules_test_raw), Ok(runbook_raw)) => {
            let tested_alerts: BTreeSet<String> = TEST_ALERT_NAME_RE
                .captures_iter(&rules_test_raw)
                .map(|c| c[1].to_owned())
                .collect();
            let runbook_anchors: BTreeSet<String> = HTML_ANCHOR_RE
                .captures_iter(&runbook_raw)
                .map(|c| c[1].to_owned())
                .collect();

            for cap in ALERT_NAME_RE.captures_iter(&rules_raw) {
                let alert = &cap[1];
                alerts_checked += 1;
                if !tested_alerts.contains(alert) {
                    violations.push(format!(
                        "SLO alert '{alert}' is missing alert_rule_test coverage in supacloud-slo.rules.test.yml"
                    ));
                }
            }
            for cap in RUNBOOK_ANCHOR_RE.captures_iter(&rules_raw) {
                let anchor = &cap[1];
                if !runbook_anchors.contains(anchor) {
                    violations.push(format!(
                        "SLO runbook anchor '#{anchor}' missing in docs/request-task-tracing.md"
                    ));
                }
            }

            let mut rs_files = Vec::new();
            collect_non_test_rs_sources(&repo_root.join("crates"), &mut rs_files);
            let mut corpus = String::new();
            for f in rs_files {
                if let Ok(raw) = fs::read_to_string(&f) {
                    corpus.push_str(strip_cfg_test_mod_tail(&raw));
                    corpus.push('\n');
                }
            }

            let referenced_metrics: BTreeSet<String> = METRIC_REF_RE
                .find_iter(&rules_raw)
                .map(|m| m.as_str().to_owned())
                .collect();
            metrics_checked = referenced_metrics.len();
            for metric in referenced_metrics {
                let base = base_metric_name(&metric);
                if !corpus.contains(&metric) && !corpus.contains(base) {
                    violations.push(format!(
                        "SLO alert metric '{metric}' (base '{base}') is not emitted in non-test crates/*.rs"
                    ));
                }
            }
        }
        _ => {
            violations.push(
                "missing monitoring files (supacloud-slo.rules.yml, supacloud-slo.rules.test.yml, or docs/request-task-tracing.md)".to_owned(),
            );
        }
    }

    ProductionReadinessReport {
        ok: violations.is_empty(),
        crates_classified,
        packages_classified,
        alerts_checked,
        metrics_checked,
        violations,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn real_repo_passes_production_readiness_parity_gate() {
        let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .expect("repo-doctor lives under crates/repo-doctor");
        let report = check_production_readiness(repo_root);
        assert!(
            report.ok && report.violations.is_empty(),
            "production readiness violations: {:?}",
            report.violations
        );
        assert_eq!(report.crates_classified, 30);
        assert_eq!(report.packages_classified, 22);
        assert!(report.alerts_checked >= 10);
        assert!(report.metrics_checked >= 10);
    }

    #[test]
    fn detects_unclassified_crate_version_drift_and_blind_alert_metric() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::create_dir_all(root.join("crates/alpha/src")).unwrap();
        fs::create_dir_all(root.join("crates/beta/src")).unwrap();
        fs::create_dir_all(root.join("packages/ui")).unwrap();
        fs::create_dir_all(root.join("crates/studio-host/src")).unwrap();
        fs::create_dir_all(root.join("infrastructure/monitoring")).unwrap();

        fs::write(
            root.join("crates/alpha/Cargo.toml"),
            "[package]\nname=\"alpha\"\n",
        )
        .unwrap();
        fs::write(
            root.join("crates/beta/Cargo.toml"),
            "[package]\nname=\"beta\"\n",
        )
        .unwrap();
        fs::write(
            root.join("crates/studio-host/Cargo.toml"),
            "[package]\nname=\"studio-host\"\n",
        )
        .unwrap();
        fs::write(
            root.join("crates/studio-host/src/probes.rs"),
            "\"postgres_baseline\": \"18+\"",
        )
        .unwrap();
        fs::write(root.join("packages/ui/package.json"), "{}").unwrap();
        fs::write(
            root.join("config.env"),
            "PG_VERSION=18\nPIGSTY_VERSION=\"v4.6.0\"\n",
        )
        .unwrap();
        fs::write(
            root.join("install.sh"),
            "PG_VERSION:-19\nPIGSTY_VERSION:-v4.7.0\n",
        )
        .unwrap();
        fs::write(
            root.join("docs/self-hosted-stable-baseline.md"),
            "v4.7.0 PG_VERSION=19 v6.0.0 v0.10.2 v2.200.0",
        )
        .unwrap();
        fs::write(
            root.join("docs/self-hosted-stable-baseline.zh-CN.md"),
            "v4.7.0 PG_VERSION=19 v6.0.0 v0.10.2 v2.200.0",
        )
        .unwrap();
        fs::write(root.join("docs/request-task-tracing.md"), "# Runbooks\n").unwrap();
        fs::write(
            root.join("infrastructure/monitoring/supacloud-slo.rules.yml"),
            "groups:\n  - name: t\n    rules:\n      - alert: MissingMetricAlert\n        expr: supacloud_ghost_metric_total > 0\n        annotations:\n          runbook: docs/request-task-tracing.md#missing-anchor\n",
        )
        .unwrap();
        fs::write(
            root.join("infrastructure/monitoring/supacloud-slo.rules.test.yml"),
            "tests: []\n",
        )
        .unwrap();
        fs::write(
            root.join("docs/production-readiness-matrix.json"),
            r#"{"schema":"supacloud.production-readiness-matrix.v1","primaryBaseline":{"postgresMajor":19,"pigstyVersion":"v4.7.0","postrustVersion":"v6.0.0","ferriskeyVersion":"v0.10.2","legacyGotrueMigrationSourceVersion":"v2.200.0","realtimeEngineDefault":"rust","realtimeRollbackEngine":"retired"},"crateTiers":{"alpha":"ga_core","studio-host":"ga_core"},"packageTiers":{"ui":"ga_core"}}"#,
        )
        .unwrap();

        let report = check_production_readiness(root);
        assert!(!report.ok);
        assert!(report
            .violations
            .iter()
            .any(|v| v.contains("unclassified crateTiers entry 'beta'")));
        assert!(report
            .violations
            .iter()
            .any(|v| v.contains("version pin drift in config.env")));
        assert!(report
            .violations
            .iter()
            .any(|v| v.contains("version pin drift in crates/studio-host/src/probes.rs")));
        assert!(report
            .violations
            .iter()
            .any(|v| v.contains("missing-anchor")));
        assert!(report
            .violations
            .iter()
            .any(|v| v.contains("supacloud_ghost_metric_total")));
    }
}
