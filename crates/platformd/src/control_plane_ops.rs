//! Wave 14/16: in-process `PlatformOps` implementation backed directly by
//! `platformd::branch_clone` and `platformd::offline_bundle` (zero subprocesses).

#[cfg(feature = "role-ops-tooling")]
use std::path::PathBuf;
use supacloud_control_bff::platform_ops::{
    BranchCloneOutcome, BuildOfflineBundleRequest, PlatformOps,
};
use supacloud_meta_db::studio_session::BoxFuture;
#[cfg(feature = "role-ops-tooling")]
use supacloud_ops_tooling::{branch_clone, offline_bundle};

#[derive(Debug, Clone, Copy, Default)]
pub struct PlatformdOps;

impl PlatformdOps {
    pub fn new() -> Self {
        Self
    }
}

impl PlatformOps for PlatformdOps {
    fn clone_branch<'a>(
        &'a self,
        parent_project_ref: &'a str,
        branch_name: &'a str,
    ) -> BoxFuture<'a, Result<BranchCloneOutcome, String>> {
        Box::pin(async move {
            #[cfg(not(feature = "role-ops-tooling"))]
            {
                let _ = (parent_project_ref, branch_name);
                return Err(
                    "branch clone operations require Cargo feature role-ops-tooling".to_owned(),
                );
            }
            #[cfg(feature = "role-ops-tooling")]
            {
                let branch = branch_name.trim();
                if branch.is_empty() {
                    return Err("branch_name is required".to_owned());
                }
                let sanitized: String = branch
                    .chars()
                    .map(|c| {
                        if c.is_ascii_alphanumeric() {
                            c.to_ascii_lowercase()
                        } else {
                            '-'
                        }
                    })
                    .collect();
                let branch_ref = format!("{parent_project_ref}-{}", sanitized.trim_matches('-'))
                    .chars()
                    .take(20)
                    .collect::<String>();
                let parent_db = format!("supa_{parent_project_ref}");
                let template_db_name = branch_clone::snapshot_template_db_name(&parent_db)?;
                let target_db_name = format!("supa_{branch_ref}");
                let owner_role = format!("role_{branch_ref}");
                let caps = branch_clone::probe_branch_clone_capabilities().await;
                let strategy =
                    branch_clone::resolve_effective_branch_clone_strategy("auto", "full", &caps)?;
                let file_copy_sql = if strategy == "pg18_file_copy" {
                    branch_clone::build_pg18_file_copy_sql(
                        &target_db_name,
                        &template_db_name,
                        &owner_role,
                    )
                    .ok()
                } else {
                    None
                };
                Ok(BranchCloneOutcome {
                    parent_project_ref: parent_project_ref.to_owned(),
                    branch_name: branch.to_owned(),
                    target_db_name,
                    strategy,
                    template_db_name: Some(template_db_name),
                    file_copy_sql,
                    status: "CREATING_PROJECT".to_owned(),
                })
            }
        })
    }

    fn list_offline_bundles<'a>(
        &'a self,
        output_dir: &'a str,
    ) -> BoxFuture<'a, Vec<serde_json::Value>> {
        Box::pin(async move {
            let dir = PathBuf::from(output_dir);
            let Ok(entries) = std::fs::read_dir(&dir) else {
                return Vec::new();
            };
            let mut bundles = Vec::new();
            for entry in entries.flatten() {
                let path = entry.path();
                let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if !name.ends_with(".json") || name.ends_with(".sha256.json") {
                    continue;
                }
                if !name.contains("bundle") && !name.starts_with("SUPACLOUD-") {
                    continue;
                }
                let Ok(raw) = std::fs::read_to_string(&path) else {
                    continue;
                };
                let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
                    continue;
                };
                if value.get("schema").and_then(|s| s.as_str())
                    == Some("supacloud.offline-bundle-manifest.v1")
                {
                    bundles.push(value);
                }
                if bundles.len() >= 100 {
                    break;
                }
            }
            bundles
        })
    }

    fn build_offline_bundle<'a>(
        &'a self,
        request: BuildOfflineBundleRequest,
    ) -> BoxFuture<'a, Result<serde_json::Value, String>> {
        Box::pin(async move {
            #[cfg(not(feature = "role-ops-tooling"))]
            {
                let _ = request;
                return Err(
                    "offline bundle build requires Cargo feature role-ops-tooling".to_owned(),
                );
            }
            #[cfg(feature = "role-ops-tooling")]
            {
                if request.kind.trim().is_empty()
                    || request.release_version.trim().is_empty()
                    || request.architecture.trim().is_empty()
                    || request.output_dir.trim().is_empty()
                {
                    return Err(
                        "kind, releaseVersion, architecture and outputDir are required".to_owned(),
                    );
                }
                let options = offline_bundle::BuildOfflineBundleOptions {
                    kind: request.kind,
                    release_version: request.release_version,
                    architecture: request.architecture,
                    output_dir: PathBuf::from(request.output_dir),
                    target_component: request.target_component,
                    addon_id: request.addon_id,
                    compression: request.compression,
                    synthetic_smoke: request.synthetic_smoke,
                    ..Default::default()
                };
                let built = tokio::task::spawn_blocking(move || {
                    offline_bundle::build_offline_bundle(&options)
                })
                .await
                .map_err(|e| format!("offline bundle task join failed: {e}"))??;
                serde_json::to_value(built).map_err(|e| e.to_string())
            }
        })
    }
}

#[cfg(all(test, feature = "role-ops-tooling"))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn clone_branch_uses_platformd_branch_clone_and_lists_offline_bundles() {
        let ops = PlatformdOps::new();
        let outcome = ops
            .clone_branch("abcdefghijklmnopqrst", "feature-x")
            .await
            .unwrap();
        assert_eq!(outcome.branch_name, "feature-x");
        assert!(outcome.target_db_name.starts_with("supa_abcdefghijklmnop"));
        assert!(matches!(
            outcome.strategy.as_str(),
            "zfs_clone" | "juicefs_clone" | "pg18_file_copy" | "pg_dump"
        ));
        assert!(outcome.template_db_name.is_some());

        let dir = std::env::temp_dir().join(format!("supacloud-ops-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let manifest_path = dir.join("SUPACLOUD-OFFLINE-BUNDLE.json");
        std::fs::write(
            &manifest_path,
            r#"{"schema":"supacloud.offline-bundle-manifest.v1","bundle_id":"core-test"}"#,
        )
        .unwrap();
        let bundles = ops.list_offline_bundles(dir.to_str().unwrap()).await;
        assert_eq!(bundles.len(), 1);
        assert_eq!(bundles[0]["bundle_id"], "core-test");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
