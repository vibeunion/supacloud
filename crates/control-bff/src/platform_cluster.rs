//! Platform Cluster Topology, On-Demand CAS Garbage Collection, and Graceful
//! WAL Replication Slot Drain APIs (`/v1/platform/cluster/{topology,gc,drain}`).
//!
//! Powers the Web Console Day-2 Cluster Observability panel while remaining 100%
//! zero-overhead in single-node mode (`mode: "standalone"`).

use crate::state::{authorize_admin, json_error, now_utc_iso, ControlBffState};
use axum::{
    extract::State,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;
use supacloud_runtime_core::cluster_bundle::{
    APPLICATION_RELEASE_POINTER_PREFIX, EDGE_FRONTEND_POINTER_PREFIX, EDGE_TLS_POINTER_PREFIX,
};
use supacloud_runtime_core::cluster_cas::{
    compute_sha256_hex, CasGcPolicy, CasGcReport, ClusterCasStore, PostgresClusterCasStore,
    DEFAULT_CAS_GC_MIN_AGE_MS, DEFAULT_STALE_NODE_GC_TTL_MS, SNAPSHOT_POINTER_KEY,
};
use supacloud_runtime_core::cluster_lease::{
    ACME_ORDER_LEASE_PREFIX, LEASE_CONTROL_RECONCILERS, LEASE_PLATFORM_MAINTENANCE,
};
use supacloud_runtime_core::cluster_lsn::lsn_lag_bytes;
use supacloud_runtime_core::cluster_mesh::MeshChannel;
use supacloud_runtime_core::security::system_time_to_ms;

const NODE_HEALTHY_TTL_MS: u64 = 30_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMeshNodeSummary {
    pub node_id: String,
    pub role: String,
    pub advertise_addr: String,
    pub region: Option<String>,
    pub active_peers: usize,
    pub same_region_peers: usize,
    pub single_node_short_circuit: bool,
    pub frames_sent: u64,
    pub frames_received: u64,
    pub frames_dropped: u64,
    pub auth_failures: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterNodeSummary {
    pub node_id: String,
    pub role: String,
    pub mesh_addr: String,
    pub region: Option<String>,
    pub generation: u64,
    pub updated_at_ms: u64,
    pub age_ms: u64,
    pub healthy: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionalReadReplicaSummary {
    pub region: String,
    pub reachable: bool,
    pub primary_lsn: Option<String>,
    pub replay_lsn: Option<String>,
    pub lag_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeSlotLeaseSummary {
    pub tenant_id: String,
    pub holder_node_id: String,
    pub epoch: u64,
    pub lease_until_ms: u64,
    pub remaining_ms: u64,
    pub expired: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadReplicaSummary {
    pub configured: bool,
    pub reachable: bool,
    pub primary_lsn: Option<String>,
    pub replay_lsn: Option<String>,
    pub lag_bytes: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterCasSummary {
    pub pointer_count: u64,
    pub artifact_count: u64,
    pub total_bytes: u64,
    pub unreferenced_artifacts: u64,
    pub unreferenced_bytes: u64,
    pub latest_snapshot_generation: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskQueueAffinitySummary {
    pub pending_tasks: u64,
    pub running_tasks: u64,
    pub regional_pending_by_region: BTreeMap<String, u64>,
    pub worker_regions: Vec<String>,
    pub unserved_strict_regions: Vec<String>,
    pub completed_same_region_24h: u64,
    pub completed_cross_region_24h: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeMeshTopologySummary {
    pub active_edge_nodes: u64,
    pub edge_regions: Vec<String>,
    pub data_gateway_regions: Vec<String>,
    pub uncovered_gateway_regions: Vec<String>,
    #[serde(default)]
    pub realtime_gateway_regions: Vec<String>,
    #[serde(default)]
    pub uncovered_realtime_regions: Vec<String>,
    pub synced_tls_bundles: u64,
    pub synced_frontend_bundles: u64,
    #[serde(default)]
    pub synced_application_bundles: u64,
    #[serde(default)]
    pub edge_security_sync_enabled: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiGatewayClusterSummary {
    pub synced_data_gateways: u64,
    pub gossip_channel_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SingletonLeaseEntrySummary {
    pub lease_key: String,
    pub holder_node_id: String,
    pub holder_role: String,
    pub holder_region: Option<String>,
    pub fencing_epoch: u64,
    pub expires_at_ms: u64,
    pub remaining_ms: u64,
    pub expired: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SingletonLeaseTopologySummary {
    pub active_leases: u64,
    pub maintenance_leader_node_id: Option<String>,
    pub reconciler_leader_node_id: Option<String>,
    pub active_acme_order_leases: u64,
    pub leases: Vec<SingletonLeaseEntrySummary>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JitWakeClusterSummary {
    pub active_jit_gateways: u64,
    pub singleflight_channel_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformClusterTopologyResponse {
    pub schema: &'static str,
    pub generated_at: String,
    pub mode: &'static str,
    pub mesh_secret_fingerprint: Option<String>,
    pub clock_skew_ms: Option<i64>,
    pub local_node: Option<LocalMeshNodeSummary>,
    pub read_replica: ReadReplicaSummary,
    pub regional_replicas: Vec<RegionalReadReplicaSummary>,
    pub nodes: Vec<ClusterNodeSummary>,
    pub slot_leases: Vec<RealtimeSlotLeaseSummary>,
    pub cas: ClusterCasSummary,
    pub task_affinity: TaskQueueAffinitySummary,
    pub edge_mesh: EdgeMeshTopologySummary,
    pub ai_gateway_cluster: AiGatewayClusterSummary,
    pub singleton_leases: SingletonLeaseTopologySummary,
    pub jit_wake_cluster: JitWakeClusterSummary,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerClusterGcInput {
    pub min_age_secs: Option<u64>,
    pub stale_node_ttl_secs: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerClusterDrainInput {
    pub node_id: Option<String>,
    pub tenant_id: Option<String>,
    pub lease_key: Option<String>,
}

fn resolve_mesh_secret_fingerprint() -> Option<String> {
    let raw = std::env::var("SUPACLOUD_CLUSTER_MESH_SECRET")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())?;
    let sha = compute_sha256_hex(raw.as_bytes());
    Some(format!("sha256:{}", &sha[..12]))
}

fn is_ai_gossip_env_enabled() -> bool {
    std::env::var("SUPACLOUD_AI_CLUSTER_GOSSIP")
        .ok()
        .map(|v| {
            !matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "off" | "no"
            )
        })
        .unwrap_or(true)
}

fn is_edge_security_sync_env_enabled() -> bool {
    std::env::var("SUPACLOUD_EDGE_SECURITY_SYNC")
        .ok()
        .map(|v| {
            !matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "off" | "no"
            )
        })
        .unwrap_or(true)
}

fn summarize_singleton_leases(
    entries: Vec<SingletonLeaseEntrySummary>,
) -> SingletonLeaseTopologySummary {
    let mut active_leases = 0u64;
    let mut maintenance_leader_node_id = None;
    let mut reconciler_leader_node_id = None;
    let mut active_acme_order_leases = 0u64;
    for item in &entries {
        if !item.expired {
            active_leases += 1;
            if item.lease_key == LEASE_PLATFORM_MAINTENANCE {
                maintenance_leader_node_id = Some(item.holder_node_id.clone());
            } else if item.lease_key == LEASE_CONTROL_RECONCILERS {
                reconciler_leader_node_id = Some(item.holder_node_id.clone());
            } else if item.lease_key.starts_with(ACME_ORDER_LEASE_PREFIX) {
                active_acme_order_leases += 1;
            }
        }
    }
    SingletonLeaseTopologySummary {
        active_leases,
        maintenance_leader_node_id,
        reconciler_leader_node_id,
        active_acme_order_leases,
        leases: entries,
    }
}

fn resolve_cluster_primary_pool(state: &ControlBffState) -> Option<deadpool_postgres::Pool> {
    std::env::var("SUPACLOUD_CLUSTER_DATABASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(&u, 2).ok())
        .or_else(|| state.meta_pool.as_ref().map(|p| p.inner().clone()))
        .or_else(|| {
            state
                .database_url
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(u, 2).ok())
        })
}

pub async fn get_platform_cluster_topology(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }

    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let local_node = state.cluster_mesh.as_ref().map(|mesh| {
        let stats = mesh.stats();
        LocalMeshNodeSummary {
            node_id: mesh.node_id().to_owned(),
            role: mesh.role().to_owned(),
            advertise_addr: mesh.advertise_addr().to_owned(),
            region: mesh.region().map(ToOwned::to_owned),
            active_peers: stats.active_peers,
            same_region_peers: stats.same_region_peers,
            single_node_short_circuit: stats.single_node_short_circuit,
            frames_sent: stats.frames_sent,
            frames_received: stats.frames_received,
            frames_dropped: stats.frames_dropped,
            auth_failures: stats.auth_failures,
        }
    });

    let mut clock_skew_ms: Option<i64> = None;
    let mut primary_lsn: Option<String> = None;
    let mut nodes = Vec::new();
    let mut slot_leases = Vec::new();
    let mut cas = ClusterCasSummary::default();
    let mut task_affinity = TaskQueueAffinitySummary::default();
    let mut edge_mesh = EdgeMeshTopologySummary::default();
    let mut worker_region_set: BTreeSet<String> = BTreeSet::new();
    let mut edge_node_ids: BTreeSet<String> = BTreeSet::new();
    let mut edge_region_set: BTreeSet<String> = BTreeSet::new();
    let mut dg_node_ids: BTreeSet<String> = BTreeSet::new();
    let mut dg_region_set: BTreeSet<String> = BTreeSet::new();
    let mut rt_region_set: BTreeSet<String> = BTreeSet::new();
    let mut jit_node_ids: BTreeSet<String> = BTreeSet::new();
    let mut singleton_entries: Vec<SingletonLeaseEntrySummary> = Vec::new();

    if let Some(ref mesh) = state.cluster_mesh {
        match mesh.role() {
            "worker-supervisor" => {
                if let Some(r) = mesh.region().filter(|r| *r != "local") {
                    worker_region_set.insert(r.to_owned());
                }
            }
            "pingap-edge" => {
                edge_node_ids.insert(mesh.node_id().to_owned());
                if let Some(r) = mesh.region().filter(|r| *r != "local") {
                    edge_region_set.insert(r.to_owned());
                }
            }
            "data-gateway" => {
                dg_node_ids.insert(mesh.node_id().to_owned());
                if let Some(r) = mesh.region().filter(|r| *r != "local") {
                    dg_region_set.insert(r.to_owned());
                }
            }
            "realtime-gateway" => {
                if let Some(r) = mesh.region().filter(|r| *r != "local") {
                    rt_region_set.insert(r.to_owned());
                }
            }
            "jit-gateway" => {
                jit_node_ids.insert(mesh.node_id().to_owned());
            }
            _ => {}
        }
        for r in mesh.active_regions_for_role("worker-supervisor") {
            if r != "local" {
                worker_region_set.insert(r);
            }
        }
        for peer in mesh.connected_peers_for_role("pingap-edge") {
            edge_node_ids.insert(peer.node_id);
            if let Some(reg) = peer
                .region
                .as_deref()
                .and_then(supacloud_runtime_core::cluster_mesh::normalize_region_tag)
                .filter(|r| r != "local")
            {
                edge_region_set.insert(reg);
            }
        }
        for peer in mesh.connected_peers_for_role("data-gateway") {
            dg_node_ids.insert(peer.node_id);
            if let Some(reg) = peer
                .region
                .as_deref()
                .and_then(supacloud_runtime_core::cluster_mesh::normalize_region_tag)
                .filter(|r| r != "local")
            {
                dg_region_set.insert(reg);
            }
        }
        for peer in mesh.connected_peers_for_role("realtime-gateway") {
            if let Some(reg) = peer
                .region
                .as_deref()
                .and_then(supacloud_runtime_core::cluster_mesh::normalize_region_tag)
                .filter(|r| r != "local")
            {
                rt_region_set.insert(reg);
            }
        }
        for peer in mesh.connected_peers_for_role("jit-gateway") {
            jit_node_ids.insert(peer.node_id);
        }
    }

    if let Some(ref lease_store) = state.cluster_leases {
        if let Ok(records) = lease_store.list_leases(None).await {
            for rec in records {
                let expired = rec.expires_at_ms <= now_ms;
                let remaining_ms = if expired {
                    0
                } else {
                    rec.expires_at_ms - now_ms
                };
                singleton_entries.push(SingletonLeaseEntrySummary {
                    lease_key: rec.lease_key,
                    holder_node_id: rec.holder_node_id,
                    holder_role: rec.holder_role,
                    holder_region: rec.holder_region,
                    fencing_epoch: rec.fencing_epoch,
                    expires_at_ms: rec.expires_at_ms,
                    remaining_ms,
                    expired,
                });
            }
        }
    }

    if let Some(ref materializer) = state.cluster_cas {
        if let Ok(Some(ptr)) = materializer
            .store()
            .get_pointer(SNAPSHOT_POINTER_KEY, None)
            .await
        {
            cas.latest_snapshot_generation = Some(ptr.generation);
        }
        if let Ok(ptrs) = materializer
            .store()
            .list_pointers_by_prefix(EDGE_TLS_POINTER_PREFIX)
            .await
        {
            edge_mesh.synced_tls_bundles = ptrs.len() as u64;
        }
        if let Ok(ptrs) = materializer
            .store()
            .list_pointers_by_prefix(EDGE_FRONTEND_POINTER_PREFIX)
            .await
        {
            edge_mesh.synced_frontend_bundles = ptrs.len() as u64;
        }
        if let Ok(ptrs) = materializer
            .store()
            .list_pointers_by_prefix(APPLICATION_RELEASE_POINTER_PREFIX)
            .await
        {
            edge_mesh.synced_application_bundles = ptrs
                .iter()
                .filter(|p| {
                    !p.metadata
                        .get("retired")
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(false)
                })
                .count() as u64;
        }
    }

    if let Some(pool) = resolve_cluster_primary_pool(&state) {
        if let Ok(Ok(client)) = tokio::time::timeout(Duration::from_secs(3), pool.get()).await {
            if let Ok(row) = client
                .query_one(
                    "SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint,
                            CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text
                                 ELSE pg_current_wal_lsn()::text END",
                    &[],
                )
                .await
            {
                let db_ms: i64 = row.get(0);
                primary_lsn = row.get(1);
                clock_skew_ms = Some(i64::try_from(now_ms).unwrap_or(db_ms) - db_ms);
            }

            if client
                .query_one(
                    "SELECT to_regclass('public.supacloud_cluster_nodes') IS NOT NULL",
                    &[],
                )
                .await
                .map(|r| r.get::<_, bool>(0))
                .unwrap_or(false)
            {
                let has_region_col = client
                    .query_one(
                        "SELECT EXISTS (
                            SELECT 1 FROM information_schema.columns
                            WHERE table_schema = 'public'
                              AND table_name = 'supacloud_cluster_nodes'
                              AND column_name = 'region'
                        )",
                        &[],
                    )
                    .await
                    .map(|r| r.get::<_, bool>(0))
                    .unwrap_or(false);
                let node_sql = if has_region_col {
                    "SELECT node_id, role, mesh_addr, region, generation, updated_at_ms
                     FROM public.supacloud_cluster_nodes
                     ORDER BY role ASC, node_id ASC
                     LIMIT 200"
                } else {
                    "SELECT node_id, role, mesh_addr, NULL::text AS region, generation, updated_at_ms
                     FROM public.supacloud_cluster_nodes
                     ORDER BY role ASC, node_id ASC
                     LIMIT 200"
                };
                if let Ok(rows) = client.query(node_sql, &[]).await {
                    for row in rows {
                        let node_id_str: String = row.get(0);
                        let raw_reg: Option<String> = row.get(3);
                        let gen_i64: i64 = row.get(4);
                        let upd_i64: i64 = row.get(5);
                        let upd_ms = u64::try_from(upd_i64.max(0)).unwrap_or(0);
                        let age_ms = now_ms.saturating_sub(upd_ms);
                        let norm_reg = raw_reg
                            .as_deref()
                            .and_then(supacloud_runtime_core::cluster_mesh::normalize_region_tag);
                        let healthy = age_ms <= NODE_HEALTHY_TTL_MS;
                        let role_str: String = row.get(1);
                        if healthy {
                            match role_str.as_str() {
                                "worker-supervisor" => {
                                    if let Some(ref r) = norm_reg {
                                        if r != "local" {
                                            worker_region_set.insert(r.clone());
                                        }
                                    }
                                }
                                "pingap-edge" => {
                                    edge_node_ids.insert(node_id_str.clone());
                                    if let Some(ref r) = norm_reg {
                                        if r != "local" {
                                            edge_region_set.insert(r.clone());
                                        }
                                    }
                                }
                                "data-gateway" => {
                                    dg_node_ids.insert(node_id_str.clone());
                                    if let Some(ref r) = norm_reg {
                                        if r != "local" {
                                            dg_region_set.insert(r.clone());
                                        }
                                    }
                                }
                                "realtime-gateway" => {
                                    if let Some(ref r) = norm_reg {
                                        if r != "local" {
                                            rt_region_set.insert(r.clone());
                                        }
                                    }
                                }
                                "jit-gateway" => {
                                    jit_node_ids.insert(node_id_str.clone());
                                }
                                _ => {}
                            }
                        }
                        nodes.push(ClusterNodeSummary {
                            node_id: node_id_str,
                            role: role_str,
                            mesh_addr: row.get(2),
                            region: norm_reg,
                            generation: u64::try_from(gen_i64.max(0)).unwrap_or(0),
                            updated_at_ms: upd_ms,
                            age_ms,
                            healthy,
                        });
                    }
                }
            }

            if client
                .query_one(
                    "SELECT to_regclass('public.project_tasks') IS NOT NULL",
                    &[],
                )
                .await
                .map(|r| r.get::<_, bool>(0))
                .unwrap_or(false)
            {
                let has_affinity_cols = client
                    .query_one(
                        "SELECT EXISTS (
                            SELECT 1 FROM information_schema.columns
                            WHERE table_schema = 'public'
                              AND table_name = 'project_tasks'
                              AND column_name = 'preferred_region'
                        ) AND EXISTS (
                            SELECT 1 FROM information_schema.columns
                            WHERE table_schema = 'public'
                              AND table_name = 'project_tasks'
                              AND column_name = 'claimed_region'
                        )",
                        &[],
                    )
                    .await
                    .map(|r| r.get::<_, bool>(0))
                    .unwrap_or(false);
                if has_affinity_cols {
                    if let Ok(row) = client
                        .query_one(
                            "SELECT count(*) FILTER (WHERE status IN ('pending', 'retry_scheduled'))::bigint,
                                    count(*) FILTER (WHERE status IN ('leased', 'running'))::bigint,
                                    count(*) FILTER (
                                      WHERE status = 'succeeded'
                                        AND completed_at >= NOW() - INTERVAL '24 hours'
                                        AND preferred_region IS NOT NULL
                                        AND claimed_region = preferred_region
                                    )::bigint,
                                    count(*) FILTER (
                                      WHERE status = 'succeeded'
                                        AND completed_at >= NOW() - INTERVAL '24 hours'
                                        AND preferred_region IS NOT NULL
                                        AND claimed_region IS NOT NULL
                                        AND claimed_region <> preferred_region
                                    )::bigint
                             FROM public.project_tasks",
                            &[],
                        )
                        .await
                    {
                        task_affinity.pending_tasks =
                            u64::try_from(row.get::<_, i64>(0).max(0)).unwrap_or(0);
                        task_affinity.running_tasks =
                            u64::try_from(row.get::<_, i64>(1).max(0)).unwrap_or(0);
                        task_affinity.completed_same_region_24h =
                            u64::try_from(row.get::<_, i64>(2).max(0)).unwrap_or(0);
                        task_affinity.completed_cross_region_24h =
                            u64::try_from(row.get::<_, i64>(3).max(0)).unwrap_or(0);
                    }
                    if let Ok(reg_rows) = client
                        .query(
                            "SELECT LOWER(BTRIM(preferred_region)), count(*)::bigint
                             FROM public.project_tasks
                             WHERE status IN ('pending', 'retry_scheduled')
                               AND preferred_region IS NOT NULL
                               AND BTRIM(preferred_region) <> ''
                             GROUP BY 1",
                            &[],
                        )
                        .await
                    {
                        for r in reg_rows {
                            let reg_raw: String = r.get(0);
                            let cnt: i64 = r.get(1);
                            if let Some(norm) =
                                supacloud_runtime_core::cluster_mesh::normalize_region_tag(&reg_raw)
                                    .filter(|x| x != "local")
                            {
                                task_affinity.regional_pending_by_region.insert(
                                    norm,
                                    u64::try_from(cnt.max(0)).unwrap_or(0),
                                );
                            }
                        }
                    }
                } else if let Ok(row) = client
                    .query_one(
                        "SELECT count(*) FILTER (WHERE status IN ('pending', 'retry_scheduled'))::bigint,
                                count(*) FILTER (WHERE status IN ('leased', 'running'))::bigint
                         FROM public.project_tasks",
                        &[],
                    )
                    .await
                {
                    task_affinity.pending_tasks =
                        u64::try_from(row.get::<_, i64>(0).max(0)).unwrap_or(0);
                    task_affinity.running_tasks =
                        u64::try_from(row.get::<_, i64>(1).max(0)).unwrap_or(0);
                }
            }

            if client
                .query_one("SELECT to_regclass('public.projects') IS NOT NULL", &[])
                .await
                .map(|r| r.get::<_, bool>(0))
                .unwrap_or(false)
            {
                if let Ok(strict_rows) = client
                    .query(
                        "SELECT DISTINCT LOWER(BTRIM(region))
                         FROM public.projects
                         WHERE region IS NOT NULL
                           AND BTRIM(region) <> ''
                           AND LOWER(BTRIM(COALESCE(config->'background_tasks'->>'region_pinning', 'soft'))) = 'strict'",
                        &[],
                    )
                    .await
                {
                    for r in strict_rows {
                        let raw: String = r.get(0);
                        if let Some(norm) =
                            supacloud_runtime_core::cluster_mesh::normalize_region_tag(&raw)
                                .filter(|x| x != "local")
                        {
                            if !worker_region_set.contains(&norm) {
                                task_affinity.unserved_strict_regions.push(norm);
                            }
                        }
                    }
                    task_affinity.unserved_strict_regions.sort();
                }
            }

            if client
                .query_one(
                    "SELECT to_regclass('public.supacloud_realtime_slot_leases') IS NOT NULL",
                    &[],
                )
                .await
                .map(|r| r.get::<_, bool>(0))
                .unwrap_or(false)
            {
                if let Ok(rows) = client
                    .query(
                        "SELECT tenant_id, holder_node_id, epoch, lease_until_ms
                         FROM public.supacloud_realtime_slot_leases
                         ORDER BY tenant_id ASC
                         LIMIT 500",
                        &[],
                    )
                    .await
                {
                    for row in rows {
                        let ep_i64: i64 = row.get(2);
                        let until_i64: i64 = row.get(3);
                        let until_ms = u64::try_from(until_i64.max(0)).unwrap_or(0);
                        let expired = until_ms <= now_ms;
                        let remaining_ms = if expired { 0 } else { until_ms - now_ms };
                        slot_leases.push(RealtimeSlotLeaseSummary {
                            tenant_id: row.get(0),
                            holder_node_id: row.get(1),
                            epoch: u64::try_from(ep_i64.max(0)).unwrap_or(0),
                            lease_until_ms: until_ms,
                            remaining_ms,
                            expired,
                        });
                    }
                }
            }

            if client
                .query_one(
                    "SELECT to_regclass('public.supacloud_cluster_artifacts') IS NOT NULL
                        AND to_regclass('public.supacloud_cluster_pointers') IS NOT NULL",
                    &[],
                )
                .await
                .map(|r| r.get::<_, bool>(0))
                .unwrap_or(false)
            {
                if let Ok(row) = client
                    .query_one(
                        "SELECT
                            (SELECT count(*)::bigint FROM public.supacloud_cluster_pointers),
                            count(*)::bigint,
                            COALESCE(sum(size_bytes), 0)::bigint,
                            count(*) FILTER (WHERE NOT EXISTS (
                                SELECT 1 FROM public.supacloud_cluster_pointers p
                                WHERE p.artifact_sha256 = supacloud_cluster_artifacts.artifact_sha256
                            ))::bigint,
                            COALESCE(sum(size_bytes) FILTER (WHERE NOT EXISTS (
                                SELECT 1 FROM public.supacloud_cluster_pointers p
                                WHERE p.artifact_sha256 = supacloud_cluster_artifacts.artifact_sha256
                            )), 0)::bigint,
                            (SELECT count(*)::bigint FROM public.supacloud_cluster_pointers WHERE pointer_key LIKE 'edge/tls/%'),
                            (SELECT count(*)::bigint FROM public.supacloud_cluster_pointers WHERE pointer_key LIKE 'edge/frontend/%'),
                            (SELECT count(*)::bigint FROM public.supacloud_cluster_pointers
                             WHERE pointer_key LIKE 'app/release/%'
                               AND COALESCE((metadata->>'retired')::boolean, false) = false)
                         FROM public.supacloud_cluster_artifacts",
                        &[],
                    )
                    .await
                {
                    cas.pointer_count = u64::try_from(row.get::<_, i64>(0).max(0)).unwrap_or(0);
                    cas.artifact_count = u64::try_from(row.get::<_, i64>(1).max(0)).unwrap_or(0);
                    cas.total_bytes = u64::try_from(row.get::<_, i64>(2).max(0)).unwrap_or(0);
                    cas.unreferenced_artifacts =
                        u64::try_from(row.get::<_, i64>(3).max(0)).unwrap_or(0);
                    cas.unreferenced_bytes =
                        u64::try_from(row.get::<_, i64>(4).max(0)).unwrap_or(0);
                    edge_mesh.synced_tls_bundles =
                        u64::try_from(row.get::<_, i64>(5).max(0)).unwrap_or(0);
                    edge_mesh.synced_frontend_bundles =
                        u64::try_from(row.get::<_, i64>(6).max(0)).unwrap_or(0);
                    edge_mesh.synced_application_bundles =
                        u64::try_from(row.get::<_, i64>(7).max(0)).unwrap_or(0);
                }
                if cas.latest_snapshot_generation.is_none() {
                    if let Ok(Some(r)) = client
                        .query_opt(
                            "SELECT generation FROM public.supacloud_cluster_pointers WHERE pointer_key = $1",
                            &[&SNAPSHOT_POINTER_KEY],
                        )
                        .await
                    {
                        let g: i64 = r.get(0);
                        cas.latest_snapshot_generation = Some(u64::try_from(g.max(0)).unwrap_or(0));
                    }
                }
            }

            if singleton_entries.is_empty()
                && client
                    .query_one(
                        "SELECT to_regclass('public.supacloud_cluster_singleton_leases') IS NOT NULL",
                        &[],
                    )
                    .await
                    .map(|r| r.get::<_, bool>(0))
                    .unwrap_or(false)
            {
                if let Ok(rows) = client
                    .query(
                        "SELECT lease_key, holder_node_id, holder_role, holder_region,
                                fencing_epoch, expires_at_ms
                         FROM public.supacloud_cluster_singleton_leases
                         ORDER BY lease_key ASC
                         LIMIT 200",
                        &[],
                    )
                    .await
                {
                    for row in rows {
                        let raw_reg: Option<String> = row.get(3);
                        let ep_i64: i64 = row.get(4);
                        let exp_i64: i64 = row.get(5);
                        let exp_ms = u64::try_from(exp_i64.max(0)).unwrap_or(0);
                        let expired = exp_ms <= now_ms;
                        let remaining_ms = if expired { 0 } else { exp_ms - now_ms };
                        singleton_entries.push(SingletonLeaseEntrySummary {
                            lease_key: row.get(0),
                            holder_node_id: row.get(1),
                            holder_role: row.get(2),
                            holder_region: raw_reg.as_deref().and_then(
                                supacloud_runtime_core::cluster_mesh::normalize_region_tag,
                            ),
                            fencing_epoch: u64::try_from(ep_i64.max(1)).unwrap_or(1),
                            expires_at_ms: exp_ms,
                            remaining_ms,
                            expired,
                        });
                    }
                }
            }
        }
    }

    let mut read_replica = ReadReplicaSummary {
        configured: false,
        reachable: false,
        primary_lsn: primary_lsn.clone(),
        replay_lsn: None,
        lag_bytes: None,
    };
    if let Some(rep_dsn) = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URL")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        read_replica.configured = true;
        if let Ok(rep_pool) = supacloud_runtime_core::pg_pool::build_pg_pool(&rep_dsn, 1) {
            if let Ok(Ok(rep_client)) =
                tokio::time::timeout(Duration::from_secs(2), rep_pool.get()).await
            {
                if let Ok(row) = rep_client
                    .query_one(
                        "SELECT CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text
                                     ELSE pg_current_wal_lsn()::text END",
                        &[],
                    )
                    .await
                {
                    read_replica.reachable = true;
                    let rep_lsn: Option<String> = row.get(0);
                    if let (Some(ref p), Some(ref r)) = (&primary_lsn, &rep_lsn) {
                        read_replica.lag_bytes = lsn_lag_bytes(p, r);
                    }
                    read_replica.replay_lsn = rep_lsn;
                }
            }
        }
    }

    let mut regional_replicas: Vec<RegionalReadReplicaSummary> = Vec::new();
    if let Some(raw_reg_urls) = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URLS")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        for (idx, entry) in
            supacloud_runtime_core::cluster_lsn::parse_regional_endpoints(&raw_reg_urls)
                .into_iter()
                .enumerate()
        {
            let reg_name = entry
                .region
                .unwrap_or_else(|| format!("replica-{}", idx + 1));
            let mut item = RegionalReadReplicaSummary {
                region: reg_name,
                reachable: false,
                primary_lsn: primary_lsn.clone(),
                replay_lsn: None,
                lag_bytes: None,
            };
            if let Ok(rep_pool) = supacloud_runtime_core::pg_pool::build_pg_pool(&entry.endpoint, 1)
            {
                if let Ok(Ok(rep_client)) =
                    tokio::time::timeout(Duration::from_secs(2), rep_pool.get()).await
                {
                    if let Ok(row) = rep_client
                        .query_one(
                            "SELECT CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text
                                         ELSE pg_current_wal_lsn()::text END",
                            &[],
                        )
                        .await
                    {
                        item.reachable = true;
                        let rep_lsn: Option<String> = row.get(0);
                        if let (Some(ref p), Some(ref r)) = (&primary_lsn, &rep_lsn) {
                            item.lag_bytes = lsn_lag_bytes(p, r);
                        }
                        item.replay_lsn = rep_lsn;
                    }
                }
            }
            regional_replicas.push(item);
        }
        if !read_replica.configured && !regional_replicas.is_empty() {
            let local_reg = local_node.as_ref().and_then(|n| n.region.as_deref());
            let chosen = local_reg
                .and_then(|lr| regional_replicas.iter().find(|r| r.region == lr))
                .unwrap_or(&regional_replicas[0]);
            read_replica.configured = true;
            read_replica.reachable = chosen.reachable;
            read_replica.replay_lsn = chosen.replay_lsn.clone();
            read_replica.lag_bytes = chosen.lag_bytes;
        }
    }

    task_affinity.worker_regions = worker_region_set.into_iter().collect();
    edge_mesh.active_edge_nodes = edge_node_ids.len() as u64;
    edge_mesh.edge_regions = edge_region_set.iter().cloned().collect();
    edge_mesh.data_gateway_regions = dg_region_set.iter().cloned().collect();
    edge_mesh.uncovered_gateway_regions = if edge_node_ids.is_empty() {
        Vec::new()
    } else {
        dg_region_set
            .difference(&edge_region_set)
            .cloned()
            .collect()
    };
    edge_mesh.realtime_gateway_regions = rt_region_set.iter().cloned().collect();
    edge_mesh.uncovered_realtime_regions = if edge_node_ids.is_empty() {
        Vec::new()
    } else {
        rt_region_set
            .difference(&edge_region_set)
            .cloned()
            .collect()
    };

    let is_distributed = local_node.is_some()
        || state.cluster_cas.is_some()
        || state.cluster_leases.is_some()
        || !nodes.is_empty()
        || read_replica.configured
        || !regional_replicas.is_empty();
    edge_mesh.edge_security_sync_enabled =
        is_distributed && is_edge_security_sync_env_enabled() && !edge_node_ids.is_empty();
    let ai_gateway_cluster = AiGatewayClusterSummary {
        synced_data_gateways: dg_node_ids.len() as u64,
        gossip_channel_enabled: is_distributed
            && is_ai_gossip_env_enabled()
            && !dg_node_ids.is_empty(),
    };
    let singleton_leases = summarize_singleton_leases(singleton_entries);
    let jit_wake_cluster = JitWakeClusterSummary {
        active_jit_gateways: jit_node_ids.len() as u64,
        singleflight_channel_enabled: is_distributed && !jit_node_ids.is_empty(),
    };
    let resp = PlatformClusterTopologyResponse {
        schema: "supacloud.platform-cluster-topology.v1",
        generated_at: now_utc_iso(),
        mode: if is_distributed {
            "distributed"
        } else {
            "standalone"
        },
        mesh_secret_fingerprint: resolve_mesh_secret_fingerprint(),
        clock_skew_ms,
        local_node,
        read_replica,
        regional_replicas,
        nodes,
        slot_leases,
        cas,
        task_affinity,
        edge_mesh,
        ai_gateway_cluster,
        singleton_leases,
        jit_wake_cluster,
    };
    (StatusCode::OK, Json(resp)).into_response()
}

pub async fn post_platform_cluster_gc(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Option<Json<TriggerClusterGcInput>>,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let input = body.map(|Json(v)| v).unwrap_or_default();
    let policy = CasGcPolicy {
        min_age_ms: input
            .min_age_secs
            .map(|s| s.saturating_mul(1_000))
            .unwrap_or(DEFAULT_CAS_GC_MIN_AGE_MS),
        stale_node_ttl_ms: input
            .stale_node_ttl_secs
            .map(|s| s.saturating_mul(1_000))
            .unwrap_or(DEFAULT_STALE_NODE_GC_TTL_MS),
    };
    let now_ms = system_time_to_ms(std::time::SystemTime::now());

    let gc_result = if let Some(ref materializer) = state.cluster_cas {
        materializer
            .store()
            .gc_unreferenced_artifacts(policy, now_ms)
            .await
            .map_err(|e| e.to_string())
    } else if let Some(pool) = resolve_cluster_primary_pool(&state) {
        let store = PostgresClusterCasStore::new(pool, None);
        store
            .gc_unreferenced_artifacts(policy, now_ms)
            .await
            .map_err(|e| e.to_string())
    } else {
        Ok(CasGcReport::default())
    };

    match gc_result {
        Ok(report) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "schema": "supacloud.platform-cluster-gc-receipt.v1",
                "executedAt": now_utc_iso(),
                "deletedArtifacts": report.deleted_artifacts,
                "reclaimedBytes": report.reclaimed_bytes,
                "deletedStaleNodes": report.deleted_stale_nodes,
                "deletedExpiredSlotLeases": report.deleted_expired_slot_leases,
            })),
        )
            .into_response(),
        Err(err) => json_error(StatusCode::SERVICE_UNAVAILABLE, "CLUSTER_GC_FAILED", err),
    }
}

pub async fn post_platform_cluster_drain(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Option<Json<TriggerClusterDrainInput>>,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let input = body.map(|Json(v)| v).unwrap_or_default();
    let target_node = input
        .node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| state.cluster_mesh.as_ref().map(|m| m.node_id().to_owned()));
    let target_tenant = input
        .tenant_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let target_lease_key = input
        .lease_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    if target_node.is_none() && target_tenant.is_none() && target_lease_key.is_none() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "MISSING_DRAIN_TARGET",
            "Specify nodeId, tenantId, or leaseKey to drain cluster leases",
        );
    }

    let mut released_tenants: Vec<String> = Vec::new();
    let mut released_singleton_leases: BTreeSet<String> = BTreeSet::new();

    if let Some(ref lease_store) = state.cluster_leases {
        if let Some(ref lkey) = target_lease_key {
            if let Ok(all) = lease_store.list_leases(Some(lkey.as_str())).await {
                for rec in all {
                    if rec.lease_key == *lkey
                        && target_node
                            .as_deref()
                            .is_none_or(|nid| rec.holder_node_id == nid)
                        && lease_store
                            .release_if_holder(
                                &rec.lease_key,
                                &rec.holder_node_id,
                                rec.fencing_epoch,
                            )
                            .await
                            .unwrap_or(false)
                    {
                        released_singleton_leases.insert(rec.lease_key);
                    }
                }
            }
        } else if target_tenant.is_none() {
            if let Some(ref nid) = target_node {
                if let Ok(keys) = lease_store.release_all_for_holder(nid).await {
                    released_singleton_leases.extend(keys);
                }
            }
        }
    }

    if let Some(pool) = resolve_cluster_primary_pool(&state) {
        if let Ok(Ok(client)) = tokio::time::timeout(Duration::from_secs(3), pool.get()).await {
            if target_lease_key.is_none() {
                let leases_exist = client
                    .query_one(
                        "SELECT to_regclass('public.supacloud_realtime_slot_leases') IS NOT NULL",
                        &[],
                    )
                    .await
                    .map(|r| r.get::<_, bool>(0))
                    .unwrap_or(false);
                if leases_exist {
                    let rows_res = match (&target_node, &target_tenant) {
                        (Some(nid), Some(tid)) => {
                            client
                                .query(
                                    "DELETE FROM public.supacloud_realtime_slot_leases
                                     WHERE holder_node_id = $1 AND tenant_id = $2
                                     RETURNING tenant_id",
                                    &[nid, tid],
                                )
                                .await
                        }
                        (Some(nid), None) => {
                            client
                                .query(
                                    "DELETE FROM public.supacloud_realtime_slot_leases
                                     WHERE holder_node_id = $1
                                     RETURNING tenant_id",
                                    &[nid],
                                )
                                .await
                        }
                        (None, Some(tid)) => {
                            client
                                .query(
                                    "DELETE FROM public.supacloud_realtime_slot_leases
                                     WHERE tenant_id = $1
                                     RETURNING tenant_id",
                                    &[tid],
                                )
                                .await
                        }
                        (None, None) => Ok(Vec::new()),
                    };
                    if let Ok(rows) = rows_res {
                        for row in rows {
                            released_tenants.push(row.get(0));
                        }
                    }
                }
            }

            if target_tenant.is_none()
                && client
                    .query_one(
                        "SELECT to_regclass('public.supacloud_cluster_singleton_leases') IS NOT NULL",
                        &[],
                    )
                    .await
                    .map(|r| r.get::<_, bool>(0))
                    .unwrap_or(false)
            {
                let sing_rows = match (&target_node, &target_lease_key) {
                    (Some(nid), Some(lkey)) => {
                        client
                            .query(
                                "DELETE FROM public.supacloud_cluster_singleton_leases
                                 WHERE holder_node_id = $1 AND lease_key = $2
                                 RETURNING lease_key",
                                &[nid, lkey],
                            )
                            .await
                    }
                    (None, Some(lkey)) => {
                        client
                            .query(
                                "DELETE FROM public.supacloud_cluster_singleton_leases
                                 WHERE lease_key = $1
                                 RETURNING lease_key",
                                &[lkey],
                            )
                            .await
                    }
                    (Some(nid), None) => {
                        client
                            .query(
                                "DELETE FROM public.supacloud_cluster_singleton_leases
                                 WHERE holder_node_id = $1
                                 RETURNING lease_key",
                                &[nid],
                            )
                            .await
                    }
                    (None, None) => Ok(Vec::new()),
                };
                if let Ok(rows) = sing_rows {
                    for row in rows {
                        released_singleton_leases.insert(row.get(0));
                    }
                }
            }
        }
    }

    if released_tenants.is_empty() {
        if let Some(ref tid) = target_tenant {
            released_tenants.push(tid.clone());
        }
    }

    let released_singleton_vec: Vec<String> = released_singleton_leases.into_iter().collect();
    let mut notified_peers = 0usize;
    if let Some(ref mesh) = state.cluster_mesh {
        for tid in &released_tenants {
            notified_peers = notified_peers.max(mesh.broadcast(
                MeshChannel::RealtimeSlotHandoff,
                Some(tid.as_str()),
                "slot:handoff",
                Bytes::from_static(b"admin-drain"),
            ));
        }
        if !released_singleton_vec.is_empty() {
            let hint_bytes = Bytes::from(
                serde_json::to_vec(&serde_json::json!({
                    "origin_node_id": target_node,
                    "released_keys": released_singleton_vec,
                }))
                .unwrap_or_default(),
            );
            notified_peers = notified_peers.max(mesh.broadcast(
                MeshChannel::LeaseHandoff,
                None,
                "singleton:handoff",
                hint_bytes,
            ));
        }
    }

    (
        StatusCode::OK,
        Json(serde_json::json!({
            "schema": "supacloud.platform-cluster-drain-receipt.v1",
            "executedAt": now_utc_iso(),
            "nodeId": target_node,
            "releasedTenants": released_tenants,
            "releasedSingletonLeases": released_singleton_vec,
            "notifiedPeers": notified_peers,
        })),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::build_control_bff_router;
    use axum::http::HeaderValue;
    use serde_json::{json, Value};
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };
    use supacloud_runtime_core::cluster_bundle::{
        application_release_pointer_key, edge_tls_pointer_key, frontend_pointer_key,
    };
    use supacloud_runtime_core::cluster_cas::{
        CasArtifactKind, InMemoryClusterCasStore, LocalCasMaterializer,
    };
    use supacloud_runtime_core::cluster_lease::{
        acme_order_lease_key, ClusterSingletonLeaseStore, InMemorySingletonLeaseStore,
    };
    use supacloud_runtime_core::cluster_mesh::PeerMeshNode;

    fn test_bff_state() -> ControlBffState {
        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "secret-pw",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-cluster-tok".into()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::default()),
            "0123456789abcdef0123456789abcdef",
            "supacloud-edge-supervisor",
            format!("{}://127.0.0.1:8080", "http"),
            format!("{}://127.0.0.1:8081", "http"),
        )
        .with_master_token(Some("master-cluster-tok".into()))
    }

    #[tokio::test]
    async fn platform_cluster_topology_gc_and_drain_work_in_standalone_and_distributed_modes() {
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer master-cluster-tok"),
        );

        let standalone_state = Arc::new(test_bff_state());
        let _standalone_router = build_control_bff_router(Arc::clone(&standalone_state));
        let topo_uri: Uri = "/v1/platform/cluster/topology".parse().unwrap();
        let resp = get_platform_cluster_topology(
            State(standalone_state),
            Method::GET,
            topo_uri.clone(),
            headers.clone(),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value = serde_json::from_slice(
            &axum::body::to_bytes(resp.into_body(), 16 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(body["schema"], "supacloud.platform-cluster-topology.v1");
        assert_eq!(body["mode"], "standalone");
        assert_eq!(body["edgeMesh"]["activeEdgeNodes"], 0);
        assert_eq!(body["edgeMesh"]["edgeSecuritySyncEnabled"], false);
        assert_eq!(body["aiGatewayCluster"]["gossipChannelEnabled"], false);
        assert_eq!(body["singletonLeases"]["activeLeases"], 0);
        assert_eq!(body["jitWakeCluster"]["singleflightChannelEnabled"], false);

        let secret = b"bff-cluster-topology-secret-32b!";
        let bff_mesh = PeerMeshNode::new_with_region(
            "ctrl-1",
            "control-bff",
            "10.0.0.1:9440",
            Some("ap-northeast-1"),
            secret,
        );
        let rt_mesh = PeerMeshNode::new_with_region(
            "rt-2",
            "realtime-gateway",
            "10.0.0.2:9442",
            Some("ap-northeast-1"),
            secret,
        );
        let edge_mesh_peer = PeerMeshNode::new_with_region(
            "edge-1",
            "pingap-edge",
            "10.0.0.3:9445",
            Some("ap-northeast-1"),
            secret,
        );
        let dg_tokyo = PeerMeshNode::new_with_region(
            "dg-1",
            "data-gateway",
            "10.0.0.4:9441",
            Some("ap-northeast-1"),
            secret,
        );
        let dg_sg = PeerMeshNode::new_with_region(
            "dg-2",
            "data-gateway",
            "10.0.1.4:9441",
            Some("ap-southeast-1"),
            secret,
        );
        let jit_peer = PeerMeshNode::new_with_region(
            "jit-1",
            "jit-gateway",
            "10.0.0.5:9446",
            Some("ap-northeast-1"),
            secret,
        );
        PeerMeshNode::connect_duplex_pair(&bff_mesh, &rt_mesh);
        PeerMeshNode::connect_duplex_pair(&bff_mesh, &edge_mesh_peer);
        PeerMeshNode::connect_duplex_pair(&bff_mesh, &dg_tokyo);
        PeerMeshNode::connect_duplex_pair(&bff_mesh, &dg_sg);
        PeerMeshNode::connect_duplex_pair(&bff_mesh, &jit_peer);
        let mut rt_rx = rt_mesh.subscribe();

        let cas_store = Arc::new(InMemoryClusterCasStore::new());
        let orphan_sha = cas_store
            .put_artifact(
                CasArtifactKind::FunctionBundle,
                Some("proj_1"),
                Bytes::from_static(b"orphan-scba-archive"),
            )
            .await
            .unwrap();
        cas_store.backdate_artifact_for_test(&orphan_sha, 1_000);
        let cas_store_dyn: Arc<dyn ClusterCasStore> = cas_store.clone();
        let cas_mat = LocalCasMaterializer::new(cas_store_dyn);
        cas_mat
            .publish_and_broadcast(
                CasArtifactKind::EdgeTlsBundle,
                Some("proj_1"),
                &edge_tls_pointer_key("proj_1", "custom_api"),
                1,
                Bytes::from_static(b"{\"sealed_key\":\"enc:v2:test\"}"),
                json!({}),
                None,
            )
            .await
            .unwrap();
        cas_mat
            .publish_and_broadcast(
                CasArtifactKind::FrontendBundle,
                Some("proj_1"),
                &frontend_pointer_key("proj_1", "dep_1"),
                1,
                Bytes::from_static(b"SCBA-mock-frontend"),
                json!({}),
                None,
            )
            .await
            .unwrap();
        cas_mat
            .publish_and_broadcast(
                CasArtifactKind::ApplicationBundle,
                Some("proj_1"),
                &application_release_pointer_key("proj_1", "web", "prod"),
                1,
                Bytes::from_static(b"mock-ssr-tar-zst"),
                json!({"retired": false}),
                None,
            )
            .await
            .unwrap();

        let lease_store: Arc<dyn ClusterSingletonLeaseStore> =
            Arc::new(InMemorySingletonLeaseStore::new());
        let now_test_ms = system_time_to_ms(std::time::SystemTime::now());
        lease_store
            .try_acquire_or_renew(
                LEASE_PLATFORM_MAINTENANCE,
                "opsd-1",
                "opsd",
                Some("ap-northeast-1"),
                60_000,
                now_test_ms,
                json!({}),
            )
            .await
            .unwrap();
        lease_store
            .try_acquire_or_renew(
                &acme_order_lease_key("api.example.com"),
                "edge-1",
                "pingap-edge",
                Some("ap-northeast-1"),
                60_000,
                now_test_ms,
                json!({}),
            )
            .await
            .unwrap();

        let dist_state = Arc::new(
            test_bff_state()
                .with_cluster_mesh(Some(bff_mesh))
                .with_cluster_cas(Some(cas_mat))
                .with_cluster_leases(Some(lease_store)),
        );
        let _dist_router = build_control_bff_router(Arc::clone(&dist_state));

        let topo_resp = get_platform_cluster_topology(
            State(Arc::clone(&dist_state)),
            Method::GET,
            topo_uri,
            headers.clone(),
        )
        .await;
        assert_eq!(topo_resp.status(), StatusCode::OK);
        let topo_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(topo_resp.into_body(), 16 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(topo_json["mode"], "distributed");
        assert_eq!(topo_json["localNode"]["activePeers"], 5);
        assert_eq!(topo_json["localNode"]["sameRegionPeers"], 4);
        assert_eq!(topo_json["localNode"]["region"], "ap-northeast-1");
        assert!(topo_json["regionalReplicas"].is_array());
        assert!(topo_json["taskAffinity"]["workerRegions"].is_array());
        assert_eq!(topo_json["taskAffinity"]["pendingTasks"], 0);
        assert_eq!(topo_json["edgeMesh"]["activeEdgeNodes"], 1);
        assert_eq!(
            topo_json["edgeMesh"]["edgeRegions"],
            json!(["ap-northeast-1"])
        );
        assert_eq!(
            topo_json["edgeMesh"]["uncoveredGatewayRegions"],
            json!(["ap-southeast-1"])
        );
        assert_eq!(
            topo_json["edgeMesh"]["realtimeGatewayRegions"],
            json!(["ap-northeast-1"])
        );
        assert_eq!(topo_json["edgeMesh"]["uncoveredRealtimeRegions"], json!([]));
        assert_eq!(topo_json["edgeMesh"]["syncedTlsBundles"], 1);
        assert_eq!(topo_json["edgeMesh"]["syncedFrontendBundles"], 1);
        assert_eq!(topo_json["edgeMesh"]["syncedApplicationBundles"], 1);
        assert_eq!(topo_json["edgeMesh"]["edgeSecuritySyncEnabled"], true);
        assert_eq!(topo_json["aiGatewayCluster"]["syncedDataGateways"], 2);
        assert_eq!(topo_json["aiGatewayCluster"]["gossipChannelEnabled"], true);
        assert_eq!(topo_json["singletonLeases"]["activeLeases"], 2);
        assert_eq!(
            topo_json["singletonLeases"]["maintenanceLeaderNodeId"],
            "opsd-1"
        );
        assert_eq!(topo_json["singletonLeases"]["activeAcmeOrderLeases"], 1);
        assert_eq!(topo_json["jitWakeCluster"]["activeJitGateways"], 1);
        assert_eq!(
            topo_json["jitWakeCluster"]["singleflightChannelEnabled"],
            true
        );

        let gc_resp = post_platform_cluster_gc(
            State(Arc::clone(&dist_state)),
            Method::POST,
            "/v1/platform/cluster/gc".parse().unwrap(),
            headers.clone(),
            Some(Json(TriggerClusterGcInput {
                min_age_secs: Some(60),
                stale_node_ttl_secs: None,
            })),
        )
        .await;
        assert_eq!(gc_resp.status(), StatusCode::OK);
        let gc_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(gc_resp.into_body(), 16 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(gc_json["deletedArtifacts"], 1);
        assert_eq!(gc_json["reclaimedBytes"], 19);

        let drain_resp = post_platform_cluster_drain(
            State(Arc::clone(&dist_state)),
            Method::POST,
            "/v1/platform/cluster/drain".parse().unwrap(),
            headers.clone(),
            Some(Json(TriggerClusterDrainInput {
                node_id: Some("rt-1".into()),
                tenant_id: Some("proj_1".into()),
                lease_key: None,
            })),
        )
        .await;
        assert_eq!(drain_resp.status(), StatusCode::OK);
        let drain_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(drain_resp.into_body(), 16 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(drain_json["notifiedPeers"], 5);
        let handoff_env = tokio::time::timeout(Duration::from_secs(1), rt_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(handoff_env.channel, MeshChannel::RealtimeSlotHandoff);
        assert_eq!(handoff_env.tenant_id.as_deref(), Some("proj_1"));

        let sing_drain_resp = post_platform_cluster_drain(
            State(dist_state),
            Method::POST,
            "/v1/platform/cluster/drain".parse().unwrap(),
            headers,
            Some(Json(TriggerClusterDrainInput {
                node_id: Some("opsd-1".into()),
                tenant_id: None,
                lease_key: None,
            })),
        )
        .await;
        assert_eq!(sing_drain_resp.status(), StatusCode::OK);
        let sing_drain_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(sing_drain_resp.into_body(), 16 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            sing_drain_json["releasedSingletonLeases"],
            json!([LEASE_PLATFORM_MAINTENANCE])
        );
        let sing_env = tokio::time::timeout(Duration::from_secs(1), rt_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(sing_env.channel, MeshChannel::LeaseHandoff);
    }
}
