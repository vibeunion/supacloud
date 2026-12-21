//! Wave 14/16: in-process control-plane operations delegated directly to
//! `supacloud-platformd` (`platformd::branch_clone` and `platformd::offline_bundle`).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use supacloud_meta_db::studio_session::BoxFuture;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BranchCloneOutcome {
    pub parent_project_ref: String,
    pub branch_name: String,
    pub target_db_name: String,
    pub strategy: String,
    pub template_db_name: Option<String>,
    pub file_copy_sql: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BuildOfflineBundleRequest {
    pub kind: String,
    pub release_version: String,
    pub architecture: String,
    pub output_dir: String,
    pub target_component: Option<String>,
    pub addon_id: Option<String>,
    pub compression: Option<String>,
    pub synthetic_smoke: bool,
}

/// In-process capabilities implemented by `supacloud-platformd` and injected into
/// `supacloud-control-bff` / `supacloud-studio-host`.
pub trait PlatformOps: Send + Sync {
    fn clone_branch<'a>(
        &'a self,
        parent_project_ref: &'a str,
        branch_name: &'a str,
    ) -> BoxFuture<'a, Result<BranchCloneOutcome, String>>;

    fn list_offline_bundles<'a>(&'a self, output_dir: &'a str) -> BoxFuture<'a, Vec<Value>>;

    fn build_offline_bundle<'a>(
        &'a self,
        request: BuildOfflineBundleRequest,
    ) -> BoxFuture<'a, Result<Value, String>>;
}

/// Fallback used by unit tests and library consumers that do not link `platformd`.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoopPlatformOps;

impl PlatformOps for NoopPlatformOps {
    fn clone_branch<'a>(
        &'a self,
        parent_project_ref: &'a str,
        branch_name: &'a str,
    ) -> BoxFuture<'a, Result<BranchCloneOutcome, String>> {
        Box::pin(async move {
            Ok(BranchCloneOutcome {
                parent_project_ref: parent_project_ref.to_owned(),
                branch_name: branch_name.to_owned(),
                target_db_name: format!("branch_{branch_name}"),
                strategy: "logical_template".to_owned(),
                template_db_name: None,
                file_copy_sql: None,
                status: "CREATING_PROJECT".to_owned(),
            })
        })
    }

    fn list_offline_bundles<'a>(&'a self, _output_dir: &'a str) -> BoxFuture<'a, Vec<Value>> {
        Box::pin(async move { Vec::new() })
    }

    fn build_offline_bundle<'a>(
        &'a self,
        request: BuildOfflineBundleRequest,
    ) -> BoxFuture<'a, Result<Value, String>> {
        Box::pin(async move {
            Err(format!(
                "offline bundle build requires the supacloud-platformd runtime (kind={})",
                request.kind
            ))
        })
    }
}
