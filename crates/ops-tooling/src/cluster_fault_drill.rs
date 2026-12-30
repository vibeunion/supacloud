//! Wave 11 Multi-Node Zero-Middleware Cluster Resilience & Failover Drill.
//!
//! Exercises:
//! 1. 3-Node authenticated `PeerMeshNode` (`control-bff`, `worker-supervisor`, `realtime-gateway`)
//!    with `SCBA` v1 Edge Function directory archive publication into `ClusterCasStore` under
//!    simulated PG19 read-replica lag and verified remote worker materialization.
//! 2. Reference-counted `ClusterCasStore::gc_unreferenced_artifacts` reclaiming obsolete
//!    historical blobs while strictly protecting active pointer generations and grace-window
//!    staged artifacts.
//! 3. Sub-100ms `MeshChannel::RealtimeSlotHandoff` rolling-upgrade drain wake across peer
//!    `realtime-gateway` nodes without waiting for lease TTL expiration.

use bytes::Bytes;
use serde_json::json;
use std::sync::Arc;
use std::time::{Duration, Instant};
use supacloud_runtime_core::cluster_bundle::{
    function_pointer_key, pack_function_slug_archive, unpack_cas_directory_archive,
};
use supacloud_runtime_core::cluster_cas::{
    CasArtifactKind, CasGcPolicy, ClusterCasStore, InMemoryClusterCasStore, LocalCasMaterializer,
};
use supacloud_runtime_core::cluster_mesh::{MeshChannel, PeerMeshNode};
use tokio::sync::Notify;

pub async fn execute_cluster_resilience_stage() -> Result<(), String> {
    let secret = b"supacloud-wave11-cluster-drill!!";
    let ctrl_mesh = PeerMeshNode::new("ctrl-a", "control-bff", "10.0.0.1:9440", secret);
    let worker_mesh = PeerMeshNode::new("worker-b", "worker-supervisor", "10.0.0.2:9443", secret);
    let rt_leader = PeerMeshNode::new("rt-a", "realtime-gateway", "10.0.0.1:9442", secret);
    let rt_follower = PeerMeshNode::new("rt-b", "realtime-gateway", "10.0.0.2:9442", secret);

    PeerMeshNode::connect_duplex_pair(&ctrl_mesh, &worker_mesh);
    PeerMeshNode::connect_duplex_pair(&rt_leader, &rt_follower);

    // 1. Publish v1 and v2 SCBA function bundles under simulated read-replica lag
    let cas = Arc::new(InMemoryClusterCasStore::new());
    cas.set_simulate_replica_lag(true);
    let ctrl_materializer = LocalCasMaterializer::new(cas.clone());
    let worker_materializer = LocalCasMaterializer::new(cas.clone());

    let src_dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let dst_dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let proj_ref = "vxmnblbzsxzutzrjntyu";
    let proj_dir = src_dir.path().join(proj_ref);
    let v1_entry = proj_dir.join(".versions/orders/1");
    std::fs::create_dir_all(&v1_entry).map_err(|e| e.to_string())?;
    std::fs::write(v1_entry.join("index.js"), b"// orders v1").map_err(|e| e.to_string())?;
    std::fs::write(
        proj_dir.join("orders.config.json"),
        br#"{"slug":"orders","version":"1"}"#,
    )
    .map_err(|e| e.to_string())?;

    let archive_v1 = pack_function_slug_archive(src_dir.path(), proj_ref, "orders", Some("1"))
        .map_err(|e| e.to_string())?;
    let ptr_key = function_pointer_key(proj_ref, "orders");

    let (rec_v1, _) = ctrl_materializer
        .publish_and_broadcast(
            CasArtifactKind::FunctionBundle,
            Some(proj_ref),
            &ptr_key,
            1,
            archive_v1.clone(),
            json!({ "version": 1 }),
            Some(&ctrl_mesh),
        )
        .await
        .map_err(|e| e.to_string())?;

    let v2_entry = proj_dir.join(".versions/orders/2");
    std::fs::create_dir_all(&v2_entry).map_err(|e| e.to_string())?;
    std::fs::write(v2_entry.join("index.js"), b"// orders v2").map_err(|e| e.to_string())?;
    std::fs::write(
        proj_dir.join("orders.config.json"),
        br#"{"slug":"orders","version":"2"}"#,
    )
    .map_err(|e| e.to_string())?;

    let archive_v2 = pack_function_slug_archive(src_dir.path(), proj_ref, "orders", Some("2"))
        .map_err(|e| e.to_string())?;

    let (rec_v2, notified_v2) = ctrl_materializer
        .publish_and_broadcast(
            CasArtifactKind::FunctionBundle,
            Some(proj_ref),
            &ptr_key,
            2,
            archive_v2,
            json!({ "version": 2 }),
            Some(&ctrl_mesh),
        )
        .await
        .map_err(|e| e.to_string())?;
    if notified_v2 != 1 {
        return Err(format!("expected 1 worker notified, got {notified_v2}"));
    }

    // Remote worker pulls generation 2 cleanly despite replica lag (primary fallback)
    let fetched = worker_materializer
        .store()
        .get_verified_artifact(&rec_v2.artifact_sha256)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "worker CAS artifact v2 missing".to_owned())?;
    unpack_cas_directory_archive(&fetched, dst_dir.path())
        .await
        .map_err(|e| e.to_string())?;
    if !dst_dir
        .path()
        .join(proj_ref)
        .join(".versions/orders/2/index.js")
        .is_file()
    {
        return Err("remote worker failed to unpack SCBA v2 bundle".to_owned());
    }

    // 2. Reference-counted CAS GC sweeps obsolete v1 while preserving active v2 and grace-window v3
    let staged_sha = cas
        .put_artifact(
            CasArtifactKind::FunctionBundle,
            Some(proj_ref),
            Bytes::from_static(b"staged-v3-within-grace"),
        )
        .await
        .map_err(|e| e.to_string())?;
    let now_ms = 200_000_000u64;
    cas.backdate_artifact_for_test(&rec_v1.artifact_sha256, 1_000);
    cas.backdate_artifact_for_test(&rec_v2.artifact_sha256, 1_000);
    cas.backdate_artifact_for_test(&staged_sha, now_ms - 30_000);

    let gc = cas
        .gc_unreferenced_artifacts(
            CasGcPolicy {
                min_age_ms: 3_600_000,
                stale_node_ttl_ms: 300_000,
            },
            now_ms,
        )
        .await
        .map_err(|e| e.to_string())?;
    if gc.deleted_artifacts != 1 || gc.reclaimed_bytes != archive_v1.len() as u64 {
        return Err(format!(
            "unexpected CAS GC report: deleted={}, bytes={}",
            gc.deleted_artifacts, gc.reclaimed_bytes
        ));
    }

    // 3. Sub-100ms RealtimeSlotHandoff wake on rolling-upgrade graceful drain
    let handoff_notify = Arc::new(Notify::new());
    let notify_rx = Arc::clone(&handoff_notify);
    rt_follower.on_receive(move |env| {
        if env.channel == MeshChannel::RealtimeSlotHandoff
            && env.tenant_id.as_deref() == Some("vxmnblbzsxzutzrjntyu")
        {
            notify_rx.notify_one();
        }
    });

    let started = Instant::now();
    let notified = rt_leader.broadcast(
        MeshChannel::RealtimeSlotHandoff,
        Some(proj_ref),
        "slot:handoff",
        Bytes::from_static(b"drain"),
    );
    if notified != 1 {
        return Err("expected 1 realtime peer notified during slot handoff".to_owned());
    }
    tokio::time::timeout(Duration::from_millis(100), handoff_notify.notified())
        .await
        .map_err(|_| "slot handoff exceeded 100ms rolling-upgrade budget".to_owned())?;
    if started.elapsed() >= Duration::from_millis(100) {
        return Err("slot handoff latency exceeded 100ms".to_owned());
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cluster_resilience_stage_passes_under_100ms() {
        execute_cluster_resilience_stage().await.unwrap();
    }
}
