//! Zero-Middleware Cluster Edge Function Bundle Sync for `supacloud-worker-supervisor`.
//!
//! Coordinates remote `worker-supervisor` nodes with `control-bff` over [`PeerMeshNode`]
//! and PostgreSQL 19 [`LocalCasMaterializer`] (`SCBA` v1 archives):
//! 1. **Push Wake (`MeshChannel::ArtifactWake`)**: When `control-bff` deploys, patches,
//!    deletes, or releases an Edge Function, `WorkerClusterSync` immediately pulls the
//!    verified `SCBA` v1 archive from the nearest PostgreSQL read replica (falling back
//!    to primary on replica lag) and unpacks it atomically into `EDGE_FUNCTIONS_DIR`.
//! 2. **Lazy Autoscaled Pull**: On `/dispatch/{project_ref}/{slug}` or `/internal/preheat-batch`,
//!    if a newly autoscaled worker node has not yet materialized `(project_ref, slug)` (or
//!    an announced wake generation is newer than local disk), `ensure_function_materialized`
//!    pulls and unpacks it on-demand while caching verified generations in `DashMap` so
//!    steady-state hot requests pay zero database queries (`O(1)` in-memory check).

use dashmap::DashMap;
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use supacloud_runtime_core::cluster_bundle::{
    function_pointer_key, parse_function_pointer_key, project_release_pointer_key,
};
use supacloud_runtime_core::cluster_cas::LocalCasMaterializer;
use supacloud_runtime_core::cluster_mesh::{MeshChannel, PeerMeshNode};
use supacloud_runtime_core::security::system_time_to_ms;
use tokio::sync::Mutex;

/// Default lazy pointer recheck interval when no `PeerMeshNode` wake has arrived (5 seconds).
pub const DEFAULT_LAZY_CAS_CHECK_TTL_MS: u64 = 5_000;

#[derive(Debug, Deserialize)]
struct ArtifactWakeWire {
    pointer_key: String,
    #[serde(default)]
    generation: Option<u64>,
}

#[derive(Debug, Clone, Copy)]
struct MaterializedSlot {
    generation: u64,
    last_verified_ms: u64,
}

pub struct WorkerClusterSync {
    functions_root: PathBuf,
    mesh: Option<Arc<PeerMeshNode>>,
    cas: Arc<LocalCasMaterializer>,
    lazy_ttl_ms: u64,
    materialized: DashMap<String, MaterializedSlot>,
    announced_generations: DashMap<String, u64>,
    inflight_locks: DashMap<String, Arc<Mutex<()>>>,
    pull_count: AtomicU64,
    wake_events: AtomicU64,
}

impl WorkerClusterSync {
    pub fn new(
        functions_root: impl Into<PathBuf>,
        mesh: Option<Arc<PeerMeshNode>>,
        cas: Arc<LocalCasMaterializer>,
    ) -> Arc<Self> {
        Self::with_ttl(functions_root, mesh, cas, DEFAULT_LAZY_CAS_CHECK_TTL_MS)
    }

    pub fn with_ttl(
        functions_root: impl Into<PathBuf>,
        mesh: Option<Arc<PeerMeshNode>>,
        cas: Arc<LocalCasMaterializer>,
        lazy_ttl_ms: u64,
    ) -> Arc<Self> {
        let sync = Arc::new(Self {
            functions_root: functions_root.into(),
            mesh: mesh.clone(),
            cas,
            lazy_ttl_ms,
            materialized: DashMap::new(),
            announced_generations: DashMap::new(),
            inflight_locks: DashMap::new(),
            pull_count: AtomicU64::new(0),
            wake_events: AtomicU64::new(0),
        });

        if let Some(ref mesh_node) = mesh {
            let weak = Arc::downgrade(&sync);
            mesh_node.on_receive(move |env| {
                if env.channel != MeshChannel::ArtifactWake {
                    return;
                }
                let Some(this) = weak.upgrade() else {
                    return;
                };
                let parsed = serde_json::from_slice::<ArtifactWakeWire>(&env.payload).ok();
                let pointer_key = parsed
                    .as_ref()
                    .map(|p| p.pointer_key.clone())
                    .filter(|k| !k.is_empty())
                    .unwrap_or_else(|| env.topic.clone());
                if parse_function_pointer_key(&pointer_key).is_none() {
                    return;
                }
                let min_gen = parsed.and_then(|p| p.generation);
                if let Some(g) = min_gen {
                    this.announced_generations
                        .entry(pointer_key.clone())
                        .and_modify(|cur| *cur = (*cur).max(g))
                        .or_insert(g);
                }
                this.wake_events.fetch_add(1, Ordering::Relaxed);
                tokio::spawn(async move {
                    if let Err(err) = this.pull_pointer_locked(&pointer_key, min_gen).await {
                        tracing::warn!(
                            pointer_key = %pointer_key,
                            %err,
                            "worker-supervisor CAS wake materialization failed"
                        );
                    }
                });
            });
        }

        sync
    }

    pub fn functions_root(&self) -> &Path {
        &self.functions_root
    }

    pub fn mesh(&self) -> Option<&Arc<PeerMeshNode>> {
        self.mesh.as_ref()
    }

    pub fn stats(&self) -> (u64, u64) {
        (
            self.pull_count.load(Ordering::Acquire),
            self.wake_events.load(Ordering::Relaxed),
        )
    }

    fn lock_for_pointer(&self, pointer_key: &str) -> Arc<Mutex<()>> {
        self.inflight_locks
            .entry(pointer_key.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .value()
            .clone()
    }

    async fn pull_pointer_locked(
        &self,
        pointer_key: &str,
        min_expected_gen: Option<u64>,
    ) -> Result<Option<u64>, String> {
        let lock = self.lock_for_pointer(pointer_key);
        let _guard = lock.lock().await;

        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        if let Some(min_g) = min_expected_gen {
            if let Some(cur) = self.materialized.get(pointer_key) {
                if cur.generation >= min_g && cur.generation > 0 {
                    return Ok(Some(cur.generation));
                }
            }
        }

        let _ = self.cas.store().ensure_schema().await;
        match self
            .cas
            .materialize_archive_pointer_to_dir(pointer_key, &self.functions_root, min_expected_gen)
            .await
        {
            Ok(Some((gen, written))) => {
                self.materialized.insert(
                    pointer_key.to_owned(),
                    MaterializedSlot {
                        generation: gen,
                        last_verified_ms: now_ms,
                    },
                );
                self.pull_count.fetch_add(1, Ordering::Release);
                if written > 0 {
                    tracing::info!(
                        pointer_key = %pointer_key,
                        generation = gen,
                        files_written = written,
                        "worker-supervisor materialized Edge Function bundle from cluster CAS"
                    );
                }
                Ok(Some(gen))
            }
            Ok(None) => {
                self.materialized.insert(
                    pointer_key.to_owned(),
                    MaterializedSlot {
                        generation: 0,
                        last_verified_ms: now_ms,
                    },
                );
                Ok(None)
            }
            Err(err) => Err(err.to_string()),
        }
    }

    fn pointer_needs_refresh(&self, pointer_key: &str, now_ms: u64) -> Option<Option<u64>> {
        let announced = self
            .announced_generations
            .get(pointer_key)
            .map(|g| *g.value());
        match self.materialized.get(pointer_key) {
            Some(slot) => {
                if let Some(target_gen) = announced {
                    if target_gen > slot.generation {
                        return Some(Some(target_gen));
                    }
                }
                if self.lazy_ttl_ms > 0
                    && now_ms.saturating_sub(slot.last_verified_ms) >= self.lazy_ttl_ms
                {
                    return Some(announced);
                }
                None
            }
            None => Some(announced),
        }
    }

    /// Ensures both project-level atomic release (`fn_release:<project_ref>`) and slug-level
    /// bundle (`fn:<project_ref>:<slug>`) are up to date on local disk before dispatch/preheat.
    /// Steady-state hot path returns in `O(1)` via lock-free `DashMap` generation check.
    pub async fn ensure_function_materialized(
        &self,
        project_ref: &str,
        slug: &str,
    ) -> Result<(), String> {
        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        let rel_key = project_release_pointer_key(project_ref);
        if let Some(min_gen) = self.pointer_needs_refresh(&rel_key, now_ms) {
            let _ = self.pull_pointer_locked(&rel_key, min_gen).await?;
        }
        let fn_key = function_pointer_key(project_ref, slug);
        if let Some(min_gen) = self.pointer_needs_refresh(&fn_key, now_ms) {
            let _ = self.pull_pointer_locked(&fn_key, min_gen).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use supacloud_runtime_core::cluster_cas::InMemoryClusterCasStore;

    #[tokio::test]
    async fn worker_cluster_sync_materializes_on_mesh_wake_and_lazy_cold_start_with_o1_cache_hits()
    {
        let secret = b"worker-cluster-sync-secret-32b!!";
        let ctrl_mesh = PeerMeshNode::new("ctrl-1", "control-bff", "10.0.0.1:9490", secret);
        let worker_a_mesh =
            PeerMeshNode::new("worker-a", "worker-supervisor", "10.0.0.2:9490", secret);
        PeerMeshNode::connect_duplex_pair(&ctrl_mesh, &worker_a_mesh);

        let cas_store = Arc::new(InMemoryClusterCasStore::new());
        let ctrl_cas = LocalCasMaterializer::new(cas_store.clone());
        let worker_a_cas = LocalCasMaterializer::new(cas_store.clone());
        let worker_b_cas = LocalCasMaterializer::new(cas_store.clone());

        let ctrl_fn_dir = tempfile::tempdir().unwrap();
        let worker_a_dir = tempfile::tempdir().unwrap();
        let worker_b_dir = tempfile::tempdir().unwrap();

        let worker_a_sync = WorkerClusterSync::with_ttl(
            worker_a_dir.path(),
            Some(worker_a_mesh),
            worker_a_cas,
            60_000,
        );

        // 1. Control-plane deploys `proj_z/billing@1` and publishes over PeerMesh + CAS
        let ver1 = ctrl_fn_dir.path().join("proj_z/.versions/billing/1/src");
        std::fs::create_dir_all(&ver1).unwrap();
        std::fs::write(
            ctrl_fn_dir.path().join("proj_z/billing.config.json"),
            br#"{"version":"1","verify_jwt":true,"compat_epoch":2}"#,
        )
        .unwrap();
        std::fs::write(
            ver1.join(".supacloud-entry.js"),
            b"export default { fetch() { return new Response('billing-v1'); } };",
        )
        .unwrap();

        let notified = ctrl_cas
            .publish_function_slug_bundle(
                ctrl_fn_dir.path(),
                "proj_z",
                "billing",
                Some("1"),
                1,
                Some(&ctrl_mesh),
            )
            .await
            .unwrap();
        assert_eq!(notified, 1);

        // Worker A wakes over PeerMesh and materializes v1 onto local disk automatically
        let entry_a = worker_a_dir
            .path()
            .join("proj_z/.versions/billing/1/src/.supacloud-entry.js");
        for _ in 0..40 {
            if entry_a.is_file() && worker_a_sync.stats().0 >= 1 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(
            std::fs::read_to_string(&entry_a).unwrap(),
            "export default { fetch() { return new Response('billing-v1'); } };"
        );
        let (pulls_before, wakes_a) = worker_a_sync.stats();
        assert_eq!(pulls_before, 1);
        assert_eq!(wakes_a, 1);

        // Hot dispatch check on Worker A hits DashMap in O(1) without querying CAS again!
        worker_a_sync
            .ensure_function_materialized("proj_z", "billing")
            .await
            .unwrap();
        assert_eq!(worker_a_sync.stats().0, pulls_before);

        // 2. Newly autoscaled Worker B starts later (missed the wake) -> lazy on-demand pull on first dispatch!
        let worker_b_sync =
            WorkerClusterSync::with_ttl(worker_b_dir.path(), None, worker_b_cas, 60_000);
        worker_b_sync
            .ensure_function_materialized("proj_z", "billing")
            .await
            .unwrap();
        let entry_b = worker_b_dir
            .path()
            .join("proj_z/.versions/billing/1/src/.supacloud-entry.js");
        assert_eq!(
            std::fs::read_to_string(&entry_b).unwrap(),
            "export default { fetch() { return new Response('billing-v1'); } };"
        );
    }
}
