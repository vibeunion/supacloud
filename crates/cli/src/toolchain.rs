//! Developer Toolchain for `supacloud-cli`: Vertical Slice & `pgmq` Job-Slice Scaffolder,
//! Hosted-Compatibility Preflight, Lite -> Production Graduation Planner, and Frontend Release Manifest Builder.
//!
//! Replaces `packages/cli/src/shared/tools/{app-tools,app-slice,app-job-slice,hosted-compat-preflight,graduation-tools,frontend-release-control}.ts`.

use crate::jsonc_context::audit_public_build_env;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedCompatReport {
    pub ready: bool,
    pub migrations_checked: usize,
    pub routes_discovered: usize,
    pub models_discovered: usize,
    pub blockers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraduationMigrationEntry {
    pub filename: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraduationPlan {
    pub schema: String,
    pub target_project_ref: String,
    pub ready_to_graduate: bool,
    pub aot_bundle_sha256: String,
    pub migrations: Vec<GraduationMigrationEntry>,
    pub edge_functions: Vec<String>,
    pub blockers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontendAssetDigest {
    pub relative_path: String,
    pub size_bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontendReleaseManifest {
    pub schema: String,
    pub release_id: String,
    pub bundle_sha256: String,
    pub assets: Vec<FrontendAssetDigest>,
}

fn validate_slice_slug(slug: &str) -> Result<String, String> {
    let trimmed = slug.trim();
    if trimmed.len() < 2
        || trimmed.len() > 40
        || !trimmed
            .chars()
            .next()
            .map(|c| c.is_ascii_lowercase())
            .unwrap_or(false)
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err(format!(
            "invalid slice name '{slug}'; expected lowercase kebab-case [a-z][a-z0-9-]*"
        ));
    }
    Ok(trimmed.to_owned())
}

fn to_pascal_case(slug: &str) -> String {
    slug.split('-')
        .filter(|s| !s.is_empty())
        .map(|part| {
            let mut ch = part.chars();
            match ch.next() {
                Some(f) => f.to_ascii_uppercase().to_string() + ch.as_str(),
                None => String::new(),
            }
        })
        .collect()
}

pub fn scaffold_vertical_slice(
    project_root: &Path,
    slice_name: &str,
) -> Result<Vec<String>, String> {
    let slug = validate_slice_slug(slice_name)?;
    let pascal = to_pascal_case(&slug);
    let perm_prefix = slug.replace('-', "_");
    let slice_dir = project_root.join("src").join("features").join(&slug);
    fs::create_dir_all(&slice_dir)
        .map_err(|e| format!("failed to create '{}': {e}", slice_dir.display()))?;

    let service_ts = format!(
        "export interface {pascal}Item {{\n  readonly id: string;\n  readonly createdAt: string;\n}}\n\n\
         export class {pascal}Service {{\n  async list(): Promise<readonly {pascal}Item[]> {{\n    return [];\n  }}\n}}\n"
    );
    let controller_ts = format!(
        "import {{ Controller, Get, Post, Permission }} from \"@supacloud/app\";\n\
         import {{ {pascal}Service }} from \"./service\";\n\n\
         @Controller(\"{slug}\")\n\
         export class {pascal}Controller {{\n  \
           private readonly service = new {pascal}Service();\n\n  \
           @Permission(\"{perm_prefix}:read\")\n  \
           @Get()\n  \
           list() {{\n    return this.service.list();\n  }}\n\n  \
           @Permission(\"{perm_prefix}:create\")\n  \
           @Post()\n  \
           create() {{\n    return {{ ok: true as const }};\n  }}\n\
         }}\n"
    );
    let index_ts = format!(
        "export {{ {pascal}Controller }} from \"./controller\";\n\
         export {{ {pascal}Service, type {pascal}Item }} from \"./service\";\n"
    );

    let mut written = Vec::new();
    for (file, body) in [
        ("service.ts", service_ts),
        ("controller.ts", controller_ts),
        ("index.ts", index_ts),
    ] {
        let p = slice_dir.join(file);
        fs::write(&p, body).map_err(|e| e.to_string())?;
        written.push(p.to_string_lossy().into_owned());
    }
    Ok(written)
}

pub fn scaffold_pgmq_job_slice(project_root: &Path, job_name: &str) -> Result<Vec<String>, String> {
    let slug = validate_slice_slug(job_name)?;
    let pascal = to_pascal_case(&slug);
    let queue_name = slug.replace('-', "_");
    let job_dir = project_root.join("src").join("jobs").join(&slug);
    fs::create_dir_all(&job_dir)
        .map_err(|e| format!("failed to create '{}': {e}", job_dir.display()))?;

    let handler_ts = format!(
        "export interface {pascal}JobPayload {{\n  readonly tenantId: string;\n  readonly correlationId: string;\n}}\n\n\
         export const {queue_name}_QUEUE = \"{queue_name}\" as const;\n\n\
         export async function handle{pascal}Job(payload: {pascal}JobPayload): Promise<{{ readonly processed: true }}> {{\n  \
           if (!payload.tenantId) throw new Error(\"Missing tenantId\");\n  \
           return {{ processed: true }};\n\
         }}\n"
    );
    let p = job_dir.join("handler.ts");
    fs::write(&p, handler_ts).map_err(|e| e.to_string())?;
    Ok(vec![p.to_string_lossy().into_owned()])
}

pub fn run_hosted_compat_preflight(project_root: &Path) -> HostedCompatReport {
    let mut blockers = Vec::new();
    let mut migrations_checked = 0usize;

    // 1. Audit .env for public build-env secret leaks
    let env_path = project_root.join(".env");
    if let Ok(raw) = fs::read_to_string(&env_path) {
        let mut map = BTreeMap::new();
        for line in raw.lines() {
            if let Some((k, v)) = line.trim().split_once('=') {
                if !k.trim().starts_with('#') {
                    map.insert(
                        k.trim().to_owned(),
                        v.trim().trim_matches('"').trim_matches('\'').to_owned(),
                    );
                }
            }
        }
        for leak in audit_public_build_env(&map) {
            blockers.push(format!("public env secret leak: {leak:?}"));
        }
    }

    // 2. Parse all PG18 SQL migrations via sqlparser 0.55
    let migrations_dir = project_root.join("supabase").join("migrations");
    if let Ok(entries) = fs::read_dir(&migrations_dir) {
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("sql"))
            .collect();
        files.sort();
        for file in files {
            migrations_checked += 1;
            if let Ok(sql) = fs::read_to_string(&file) {
                if let Err(err) = supacloud_db_governance::analyze_sql(&sql) {
                    blockers.push(format!(
                        "SQL syntax error in {}: {err}",
                        file.file_name().unwrap_or_default().to_string_lossy()
                    ));
                }
            }
        }
    }

    // 3. Run Rust semantic IR & diagnostic scan
    let graph = supacloud_app_compiler::scan_project_graph(project_root, None);
    let ir = supacloud_app_compiler::analyze_semantic_ir(&graph);
    for diag in &ir.diagnostics {
        if diag.severity == "error" {
            blockers.push(format!("[{}] {}: {}", diag.code, diag.file, diag.message));
        }
    }

    HostedCompatReport {
        ready: blockers.is_empty(),
        migrations_checked,
        routes_discovered: ir.routes.len(),
        models_discovered: ir.models.len(),
        blockers,
    }
}

pub fn build_graduation_plan(
    project_root: &Path,
    target_project_ref: &str,
) -> Result<GraduationPlan, String> {
    if target_project_ref.trim().is_empty() {
        return Err("target_project_ref cannot be empty".to_owned());
    }
    let compat = run_hosted_compat_preflight(project_root);
    let graph = supacloud_app_compiler::scan_project_graph(project_root, None);
    let ir = supacloud_app_compiler::analyze_semantic_ir(&graph);
    let aot_bundle = supacloud_app_compiler::emit_aot_bundle(&ir);

    let mut migrations = Vec::new();
    let migrations_dir = project_root.join("supabase").join("migrations");
    if let Ok(entries) = fs::read_dir(&migrations_dir) {
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("sql"))
            .collect();
        files.sort();
        for file in files {
            let bytes = fs::read(&file).map_err(|e| e.to_string())?;
            migrations.push(GraduationMigrationEntry {
                filename: file
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                sha256: hex::encode(Sha256::digest(&bytes)),
            });
        }
    }

    let mut edge_functions = Vec::new();
    let functions_dir = project_root.join("supabase").join("functions");
    if let Ok(entries) = fs::read_dir(&functions_dir) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !name.starts_with('_') {
                    edge_functions.push(name);
                }
            }
        }
        edge_functions.sort();
    }

    Ok(GraduationPlan {
        schema: "supacloud.graduation-plan.v1".to_owned(),
        target_project_ref: target_project_ref.to_owned(),
        ready_to_graduate: compat.ready,
        aot_bundle_sha256: aot_bundle.bundle_sha256,
        migrations,
        edge_functions,
        blockers: compat.blockers,
    })
}

fn walk_assets(
    root: &Path,
    current: &Path,
    out: &mut Vec<FrontendAssetDigest>,
) -> Result<(), String> {
    let mut entries: Vec<_> = fs::read_dir(current)
        .map_err(|e| format!("failed to read '{}': {e}", current.display()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let p = entry.path();
        let meta = fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            walk_assets(root, &p, out)?;
        } else if meta.is_file() {
            let rel = p
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            let bytes = fs::read(&p).map_err(|e| e.to_string())?;
            out.push(FrontendAssetDigest {
                relative_path: rel,
                size_bytes: bytes.len() as u64,
                sha256: hex::encode(Sha256::digest(&bytes)),
            });
        }
    }
    Ok(())
}

pub fn build_frontend_release_manifest(
    dist_dir: &Path,
    release_id: &str,
) -> Result<FrontendReleaseManifest, String> {
    if !dist_dir.is_dir() {
        return Err(format!(
            "frontend build directory '{}' does not exist",
            dist_dir.display()
        ));
    }
    let mut assets = Vec::new();
    walk_assets(dist_dir, dist_dir, &mut assets)?;
    let mut hasher = Sha256::new();
    for a in &assets {
        hasher.update(a.relative_path.as_bytes());
        hasher.update(a.sha256.as_bytes());
    }
    Ok(FrontendReleaseManifest {
        schema: "supacloud.frontend-release.v1".to_owned(),
        release_id: release_id.to_owned(),
        bundle_sha256: hex::encode(hasher.finalize()),
        assets,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scaffolds_vertical_slice_verifies_hosted_compat_and_builds_graduation_plan() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();

        let files = scaffold_vertical_slice(root, "billing-orders").unwrap();
        assert_eq!(files.len(), 3);
        let jobs = scaffold_pgmq_job_slice(root, "sync-invoices").unwrap();
        assert_eq!(jobs.len(), 1);

        let mig_dir = root.join("supabase").join("migrations");
        fs::create_dir_all(&mig_dir).unwrap();
        fs::write(
            mig_dir.join("202612210001_init.sql"),
            "CREATE TABLE public.orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        )
        .unwrap();

        let compat = run_hosted_compat_preflight(root);
        assert!(compat.ready, "blockers: {:?}", compat.blockers);
        assert_eq!(compat.routes_discovered, 2);
        assert_eq!(compat.migrations_checked, 1);

        let grad = build_graduation_plan(root, "prod_billing").unwrap();
        assert!(grad.ready_to_graduate);
        assert_eq!(grad.migrations.len(), 1);
    }
}
