//! Distributed Cluster Doctor Health Checks (`supacloud-platformd doctor --cluster`).
//!
//! Verifies zero-middleware multi-node cluster invariants without exposing secret material:
//! 1. `SUPACLOUD_CLUSTER_MESH_SECRET` strength, independence from `MASTER_TOKEN` / `JWT_SECRET`,
//!    and short SHA-256 fingerprint (`sha256:<12hex>`) for cross-node operator comparison.
//! 2. Host-vs-PostgreSQL clock skew (`< 500ms` OK, `500..30_000ms` WARN, `>= 30_000ms` ERROR
//!    before hitting the 60s `PeerMeshNode` HMAC replay window).
//! 3. PG19 Primary vs Read-Replica WAL LSN byte lag (`pg_current_wal_lsn()` vs
//!    `pg_last_wal_replay_lsn()`).
//! 4. Live `supacloud_cluster_nodes`, `supacloud_realtime_slot_leases` vs `pg_replication_slots`,
//!    and `supacloud_cluster_artifacts` GC candidate footprint.

use crate::doctor_health::HealthReport;
use std::time::Duration;
use supacloud_opsd::tokio_postgres::{self, NoTls};
use supacloud_runtime_core::cluster_cas::compute_sha256_hex;
use supacloud_runtime_core::cluster_lsn::lsn_lag_bytes;
use supacloud_runtime_core::security::system_time_to_ms;

pub const CLOCK_SKEW_WARN_MS: i64 = 500;
pub const CLOCK_SKEW_ERROR_MS: i64 = 30_000;
pub const REPLICA_LAG_WARN_BYTES: u64 = 16 * 1024 * 1024;

pub fn secret_short_fingerprint(secret: &str) -> String {
    let full = compute_sha256_hex(secret.as_bytes());
    format!("sha256:{}", &full[..12])
}

pub fn evaluate_mesh_secret_policy(
    mesh_addr: Option<&str>,
    mesh_secret: Option<&str>,
    master_token: Option<&str>,
    jwt_secret: Option<&str>,
) -> HealthReport {
    let Some(addr) = mesh_addr.map(str::trim).filter(|s| !s.is_empty()) else {
        return HealthReport {
            component: "Cluster Peer Mesh".to_owned(),
            status: "OK".to_owned(),
            message: "Standalone Mode (Zero-Mesh Overhead; PeerMesh disabled)".to_owned(),
            recommendation: None,
        };
    };

    let Some(secret) = mesh_secret.map(str::trim).filter(|s| !s.is_empty()) else {
        return HealthReport {
            component: "Cluster Peer Mesh".to_owned(),
            status: "ERROR".to_owned(),
            message: format!(
                "Mesh bind '{addr}' is configured without SUPACLOUD_CLUSTER_MESH_SECRET"
            ),
            recommendation: Some(
                "Run 'supacloud-platformd init-env --distributed-cluster' to provision an independent 32+ byte mesh secret across all nodes."
                    .to_owned(),
            ),
        };
    };

    if secret.len() < 32 {
        return HealthReport {
            component: "Cluster Peer Mesh".to_owned(),
            status: "WARN".to_owned(),
            message: format!(
                "Mesh bind '{addr}' active ({}) with short secret ({} < 32 chars)",
                secret_short_fingerprint(secret),
                secret.len()
            ),
            recommendation: Some(
                "Rotate SUPACLOUD_CLUSTER_MESH_SECRET to at least 32 high-entropy characters."
                    .to_owned(),
            ),
        };
    }

    let collides = master_token
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|m| m == secret)
        || jwt_secret
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some_and(|j| j == secret);
    if collides {
        return HealthReport {
            component: "Cluster Peer Mesh".to_owned(),
            status: "ERROR".to_owned(),
            message: "SUPACLOUD_CLUSTER_MESH_SECRET reuses MASTER_TOKEN or JWT_SECRET".to_owned(),
            recommendation: Some(
                "Provision an independent SUPACLOUD_CLUSTER_MESH_SECRET separate from API/JWT tokens."
                    .to_owned(),
            ),
        };
    }

    HealthReport {
        component: "Cluster Peer Mesh".to_owned(),
        status: "OK".to_owned(),
        message: format!(
            "Configured on {addr} (key fingerprint {})",
            secret_short_fingerprint(secret)
        ),
        recommendation: None,
    }
}

/// Evaluates cluster-wide Zero-Fork FerrisKey IAM key consistency (FERRISKEY_MASTER_KEY,
/// SUPACLOUD_FERRISKEY_WEBHOOK_SECRET, and isolated supacloud_iam PostgreSQL database).
pub fn evaluate_ferriskey_cluster_iam_policy(
    auth_engine: Option<&str>,
    master_key: Option<&str>,
    webhook_secret: Option<&str>,
    iam_db_present: bool,
) -> HealthReport {
    let engine = auth_engine
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("ferriskey");
    if !engine.eq_ignore_ascii_case("ferriskey") {
        return HealthReport {
            component: "Cluster IAM Plane (FerrisKey)".to_owned(),
            status: "WARN".to_owned(),
            message: format!("Legacy auth engine '{engine}' active; FerrisKey multi-realm disabled"),
            recommendation: Some(
                "Set SUPACLOUD_AUTH_ENGINE=ferriskey across all cluster nodes to converge on Zero-Fork OIDC 2.1."
                    .to_owned(),
            ),
        };
    }

    if !iam_db_present {
        return HealthReport {
            component: "Cluster IAM Plane (FerrisKey)".to_owned(),
            status: "ERROR".to_owned(),
            message: "Isolated 'supacloud_iam' PostgreSQL database is missing on cluster primary"
                .to_owned(),
            recommendation: Some(
                "Bootstrap supacloud_iam with 'REVOKE CONNECT ON DATABASE supacloud_iam FROM PUBLIC' before starting FerrisKey nodes."
                    .to_owned(),
            ),
        };
    }

    let Some(mk) = master_key.map(str::trim).filter(|s| !s.is_empty()) else {
        return HealthReport {
            component: "Cluster IAM Plane (FerrisKey)".to_owned(),
            status: "ERROR".to_owned(),
            message: "FERRISKEY_MASTER_KEY is missing on this cluster node".to_owned(),
            recommendation: Some(
                "Distribute an identical 64-hex FERRISKEY_MASTER_KEY across all nodes running supacloud-ferriskey."
                    .to_owned(),
            ),
        };
    };

    if mk.len() < 32 {
        return HealthReport {
            component: "Cluster IAM Plane (FerrisKey)".to_owned(),
            status: "WARN".to_owned(),
            message: format!(
                "FERRISKEY_MASTER_KEY ({}) is shorter than 32 chars ({} chars)",
                secret_short_fingerprint(mk),
                mk.len()
            ),
            recommendation: Some(
                "Use a 64-character hex FERRISKEY_MASTER_KEY across all cluster nodes.".to_owned(),
            ),
        };
    }

    let webhook_collides = webhook_secret
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|wh| wh == mk);
    if webhook_collides {
        return HealthReport {
            component: "Cluster IAM Plane (FerrisKey)".to_owned(),
            status: "ERROR".to_owned(),
            message: "SUPACLOUD_FERRISKEY_WEBHOOK_SECRET reuses FERRISKEY_MASTER_KEY".to_owned(),
            recommendation: Some(
                "Provision an independent SUPACLOUD_FERRISKEY_WEBHOOK_SECRET separate from FERRISKEY_MASTER_KEY."
                    .to_owned(),
            ),
        };
    }

    let wh_fp = webhook_secret
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(secret_short_fingerprint)
        .unwrap_or_else(|| "derived-per-project".to_owned());

    HealthReport {
        component: "Cluster IAM Plane (FerrisKey)".to_owned(),
        status: "OK".to_owned(),
        message: format!(
            "supacloud_iam isolated | master_key={} | webhook_secret={wh_fp}",
            secret_short_fingerprint(mk)
        ),
        recommendation: None,
    }
}

pub fn evaluate_clock_skew_report(skew_ms: i64) -> HealthReport {
    let abs_ms = skew_ms.unsigned_abs();
    if abs_ms >= CLOCK_SKEW_ERROR_MS as u64 {
        HealthReport {
            component: "Cluster Clock Skew".to_owned(),
            status: "ERROR".to_owned(),
            message: format!(
                "Host-to-PostgreSQL clock skew is {skew_ms}ms (>= {CLOCK_SKEW_ERROR_MS}ms HMAC replay guard risk)"
            ),
            recommendation: Some(
                "Enable chronyd / systemd-timesyncd on all cluster nodes and database hosts immediately."
                    .to_owned(),
            ),
        }
    } else if abs_ms >= CLOCK_SKEW_WARN_MS as u64 {
        HealthReport {
            component: "Cluster Clock Skew".to_owned(),
            status: "WARN".to_owned(),
            message: format!(
                "Host-to-PostgreSQL clock skew is {skew_ms}ms (>= {CLOCK_SKEW_WARN_MS}ms threshold)"
            ),
            recommendation: Some(
                "Check NTP synchronization across cluster nodes to keep WAL lease handoff accurate."
                    .to_owned(),
            ),
        }
    } else {
        HealthReport {
            component: "Cluster Clock Skew".to_owned(),
            status: "OK".to_owned(),
            message: format!("Synchronized (skew {skew_ms}ms < {CLOCK_SKEW_WARN_MS}ms)"),
            recommendation: None,
        }
    }
}

pub fn evaluate_replica_lag_report(primary_lsn: &str, replay_lsn: &str) -> HealthReport {
    evaluate_regional_replica_lag_report(None, primary_lsn, replay_lsn)
}

pub fn evaluate_regional_replica_lag_report(
    region: Option<&str>,
    primary_lsn: &str,
    replay_lsn: &str,
) -> HealthReport {
    let component = match region.map(str::trim).filter(|s| !s.is_empty()) {
        Some(reg) => format!("Cluster Read Replica ({reg})"),
        None => "Cluster Read Replica".to_owned(),
    };
    let Some(lag_bytes) = lsn_lag_bytes(primary_lsn, replay_lsn) else {
        return HealthReport {
            component,
            status: "WARN".to_owned(),
            message: format!(
                "Connected, unable to compare LSNs (primary={primary_lsn}, replica={replay_lsn})"
            ),
            recommendation: None,
        };
    };
    let is_high = lag_bytes >= REPLICA_LAG_WARN_BYTES;
    let mib = lag_bytes as f64 / (1024.0 * 1024.0);
    HealthReport {
        component,
        status: if is_high { "WARN" } else { "OK" }.to_owned(),
        message: format!(
            "Replay LSN {replay_lsn} vs Primary {primary_lsn} (lag {lag_bytes} B / {mib:.2} MiB)"
        ),
        recommendation: is_high.then(|| {
            "Read replica WAL replay lags >= 16 MiB; causal LSN reads will fail over to caught-up peer regions or Primary until replay catches up."
                .to_owned()
        }),
    }
}

/// Evaluates whether projects configured with strict regional background-task residency
/// (`background_tasks.region_pinning = 'strict'`) have at least one live `worker-supervisor`
/// node registered in `active_worker_regions`.
pub fn evaluate_strict_regional_worker_coverage(
    strict_regions_pending: &[(String, i64)],
    active_worker_regions: &[String],
) -> HealthReport {
    use std::collections::{BTreeMap, BTreeSet};
    use supacloud_runtime_core::cluster_mesh::normalize_region_tag;

    let live_set: BTreeSet<String> = active_worker_regions
        .iter()
        .filter_map(|r| normalize_region_tag(r))
        .filter(|r| r != "local")
        .collect();
    let mut unserved: BTreeMap<String, i64> = BTreeMap::new();
    for (raw_reg, pending) in strict_regions_pending {
        let Some(reg) = normalize_region_tag(raw_reg).filter(|r| r != "local") else {
            continue;
        };
        if !live_set.contains(&reg) {
            *unserved.entry(reg).or_insert(0) += (*pending).max(0);
        }
    }

    if unserved.is_empty() {
        let regions_label = if live_set.is_empty() {
            "unlabeled/local".to_owned()
        } else {
            live_set.into_iter().collect::<Vec<_>>().join(", ")
        };
        return HealthReport {
            component: "Regional Worker Affinity".to_owned(),
            status: "OK".to_owned(),
            message: format!(
                "All strict regional pinning targets covered (active worker regions: {regions_label})"
            ),
            recommendation: None,
        };
    }

    let stranded_total: i64 = unserved.values().copied().sum();
    let summary = unserved
        .iter()
        .map(|(reg, cnt)| format!("{reg} ({cnt} pending)"))
        .collect::<Vec<_>>()
        .join(", ");
    HealthReport {
        component: "Regional Worker Affinity".to_owned(),
        status: if stranded_total > 0 { "ERROR" } else { "WARN" }.to_owned(),
        message: if stranded_total > 0 {
            format!(
                "Strict regional background tasks stranded with zero live worker-supervisor nodes: {summary}"
            )
        } else {
            format!(
                "Strict regional pinning configured without active worker-supervisor coverage: {summary}"
            )
        },
        recommendation: Some(
            "Deploy at least one supacloud-worker-supervisor node with SUPACLOUD_CLUSTER_REGION matching each strict residency region, or switch background_tasks.region_pinning to 'soft'."
                .to_owned(),
        ),
    }
}

/// Evaluates `pingap-edge` regional coverage relative to active `data-gateway` regions
/// and verifies `edge/tls/*` + `edge/frontend/*` CAS pointer reference integrity.
pub fn evaluate_edge_mesh_coverage(
    active_edge_nodes: usize,
    edge_regions: &[String],
    data_gateway_regions: &[String],
    synced_tls_bundles: u64,
    synced_frontend_bundles: u64,
    dangling_edge_pointers: u64,
) -> HealthReport {
    use std::collections::BTreeSet;
    use supacloud_runtime_core::cluster_mesh::normalize_region_tag;

    if dangling_edge_pointers > 0 {
        return HealthReport {
            component: "Edge Mesh & TLS/Frontend CAS".to_owned(),
            status: "ERROR".to_owned(),
            message: format!(
                "{dangling_edge_pointers} edge/tls/* or edge/frontend/* CAS pointer(s) reference missing artifact blobs (TLS={synced_tls_bundles}, Frontend={synced_frontend_bundles})"
            ),
            recommendation: Some(
                "Re-publish affected custom-domain TLS certificates or frontend releases so CAS artifacts and pointers converge."
                    .to_owned(),
            ),
        };
    }

    let edge_set: BTreeSet<String> = edge_regions
        .iter()
        .filter_map(|r| normalize_region_tag(r))
        .filter(|r| r != "local")
        .collect();
    let dg_set: BTreeSet<String> = data_gateway_regions
        .iter()
        .filter_map(|r| normalize_region_tag(r))
        .filter(|r| r != "local")
        .collect();

    let uncovered_dg: Vec<String> = if active_edge_nodes > 0 && !edge_set.is_empty() {
        dg_set.difference(&edge_set).cloned().collect()
    } else {
        Vec::new()
    };
    let cross_region_only_edge: Vec<String> = if active_edge_nodes > 0 && !dg_set.is_empty() {
        edge_set.difference(&dg_set).cloned().collect()
    } else {
        Vec::new()
    };

    if !uncovered_dg.is_empty() || !cross_region_only_edge.is_empty() {
        let mut details = Vec::new();
        if !uncovered_dg.is_empty() {
            details.push(format!(
                "data-gateway regions without local pingap-edge: {}",
                uncovered_dg.join(", ")
            ));
        }
        if !cross_region_only_edge.is_empty() {
            details.push(format!(
                "pingap-edge regions using cross-region data-gateway failover: {}",
                cross_region_only_edge.join(", ")
            ));
        }
        return HealthReport {
            component: "Edge Mesh & TLS/Frontend CAS".to_owned(),
            status: "WARN".to_owned(),
            message: format!(
                "Edge nodes: {active_edge_nodes} | Sealed TLS: {synced_tls_bundles} | Frontend bundles: {synced_frontend_bundles} | {}",
                details.join("; ")
            ),
            recommendation: Some(
                "Co-locate supacloud-pingap-edge and supacloud-data-gateway pairs in each active region to keep ingress-to-gateway hops in-region."
                    .to_owned(),
            ),
        };
    }

    let edge_reg_label = if edge_set.is_empty() {
        "unlabeled/local".to_owned()
    } else {
        edge_set.into_iter().collect::<Vec<_>>().join(", ")
    };
    HealthReport {
        component: "Edge Mesh & TLS/Frontend CAS".to_owned(),
        status: "OK".to_owned(),
        message: format!(
            "Edge nodes: {active_edge_nodes} (regions: {edge_reg_label}) | Sealed TLS bundles: {synced_tls_bundles} | Frontend bundles: {synced_frontend_bundles}"
        ),
        recommendation: None,
    }
}

/// Evaluates Wave 17 PG19 fenced singleton leases (`supacloud_cluster_singleton_leases`),
/// `pingap-edge` regional coverage of `realtime-gateway` peers, and `app/release/*` SSR CAS pointers.
pub fn evaluate_singleton_leases_and_app_bundles(
    active_singleton_leases: usize,
    stale_expired_singleton_leases: usize,
    edge_regions: &[String],
    realtime_gateway_regions: &[String],
    synced_application_bundles: u64,
    dangling_app_pointers: u64,
) -> HealthReport {
    use std::collections::BTreeSet;
    use supacloud_runtime_core::cluster_mesh::normalize_region_tag;

    if dangling_app_pointers > 0 {
        return HealthReport {
            component: "Singleton Leases, Realtime & SSR CAS".to_owned(),
            status: "ERROR".to_owned(),
            message: format!(
                "{dangling_app_pointers} app/release/* CAS pointer(s) reference missing artifact blobs (SSR bundles={synced_application_bundles})"
            ),
            recommendation: Some(
                "Re-confirm affected SSR application activations so app/release/* CAS artifacts and pointers converge."
                    .to_owned(),
            ),
        };
    }

    let edge_set: BTreeSet<String> = edge_regions
        .iter()
        .filter_map(|r| normalize_region_tag(r))
        .filter(|r| r != "local")
        .collect();
    let rt_set: BTreeSet<String> = realtime_gateway_regions
        .iter()
        .filter_map(|r| normalize_region_tag(r))
        .filter(|r| r != "local")
        .collect();
    let uncovered_rt: Vec<String> = if !edge_set.is_empty() && !rt_set.is_empty() {
        rt_set.difference(&edge_set).cloned().collect()
    } else {
        Vec::new()
    };
    let cross_region_edge_rt: Vec<String> = if !edge_set.is_empty() && !rt_set.is_empty() {
        edge_set.difference(&rt_set).cloned().collect()
    } else {
        Vec::new()
    };

    if stale_expired_singleton_leases > 0
        || !uncovered_rt.is_empty()
        || !cross_region_edge_rt.is_empty()
    {
        let mut warnings = Vec::new();
        if stale_expired_singleton_leases > 0 {
            warnings.push(format!(
                "{stale_expired_singleton_leases} expired singleton lease(s) awaiting takeover/GC"
            ));
        }
        if !uncovered_rt.is_empty() {
            warnings.push(format!(
                "realtime-gateway regions without local pingap-edge: {}",
                uncovered_rt.join(", ")
            ));
        }
        if !cross_region_edge_rt.is_empty() {
            warnings.push(format!(
                "pingap-edge regions routing /realtime/v1/* cross-region: {}",
                cross_region_edge_rt.join(", ")
            ));
        }
        return HealthReport {
            component: "Singleton Leases, Realtime & SSR CAS".to_owned(),
            status: "WARN".to_owned(),
            message: format!(
                "Singleton leases: {active_singleton_leases} active | SSR bundles: {synced_application_bundles} | {}",
                warnings.join("; ")
            ),
            recommendation: Some(
                "Verify standby opsd/edge nodes can acquire expired singleton leases and co-locate realtime-gateway in each edge region."
                    .to_owned(),
            ),
        };
    }

    let rt_reg_label = if rt_set.is_empty() {
        "unlabeled/local".to_owned()
    } else {
        rt_set.into_iter().collect::<Vec<_>>().join(", ")
    };
    HealthReport {
        component: "Singleton Leases, Realtime & SSR CAS".to_owned(),
        status: "OK".to_owned(),
        message: format!(
            "Singleton leases: {active_singleton_leases} active | Realtime regions: {rt_reg_label} | SSR application bundles: {synced_application_bundles}"
        ),
        recommendation: None,
    }
}

fn resolve_primary_cluster_dsn() -> String {
    std::env::var("SUPACLOUD_CLUSTER_DATABASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("DATABASE_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or_else(|| {
            let user = std::env::var("PG_USER").unwrap_or_else(|_| "postgres".to_owned());
            let pass = std::env::var("PG_PASSWORD").unwrap_or_default();
            let host = std::env::var("PG_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
            let port = std::env::var("PG_PORT").unwrap_or_else(|_| "5432".to_owned());
            let db = std::env::var("PG_DATABASE").unwrap_or_else(|_| "supacloud".to_owned());
            if pass.is_empty() {
                format!("postgresql://{user}@{host}:{port}/{db}")
            } else {
                format!("postgresql://{user}:{pass}@{host}:{port}/{db}")
            }
        })
}

pub async fn run_cluster_doctor_checks() -> Vec<HealthReport> {
    let mut out = Vec::with_capacity(6);
    let mesh_addr = std::env::var("SUPACLOUD_CLUSTER_MESH_ADDR")
        .or_else(|_| std::env::var("CLUSTER_MESH_BIND_ADDR"))
        .ok();
    let mesh_secret = std::env::var("SUPACLOUD_CLUSTER_MESH_SECRET").ok();
    let master_tok = std::env::var("MASTER_TOKEN").ok();
    let jwt_sec = std::env::var("JWT_SECRET").ok();

    out.push(evaluate_mesh_secret_policy(
        mesh_addr.as_deref(),
        mesh_secret.as_deref(),
        master_tok.as_deref(),
        jwt_sec.as_deref(),
    ));

    let primary_dsn = resolve_primary_cluster_dsn();
    let Ok(Ok((primary, conn))) = tokio::time::timeout(
        Duration::from_secs(3),
        tokio_postgres::connect(&primary_dsn, NoTls),
    )
    .await
    else {
        out.push(HealthReport {
            component: "Cluster Coordination DB".to_owned(),
            status: "ERROR".to_owned(),
            message: "Unable to connect to Primary PostgreSQL for cluster topology scan".to_owned(),
            recommendation: Some(
                "Verify SUPACLOUD_CLUSTER_DATABASE_URL or DATABASE_URL connectivity.".to_owned(),
            ),
        });
        return out;
    };
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let local_now_ms = system_time_to_ms(std::time::SystemTime::now());
    let mut primary_lsn_str = String::new();
    if let Ok(row) = primary
        .query_one(
            "SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint,
                    CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text
                         ELSE pg_current_wal_lsn()::text END",
            &[],
        )
        .await
    {
        let db_ms: i64 = row.get(0);
        primary_lsn_str = row.get::<_, Option<String>>(1).unwrap_or_default();
        let skew_ms = i64::try_from(local_now_ms).unwrap_or(db_ms) - db_ms;
        out.push(evaluate_clock_skew_report(skew_ms));
    }

    // Active nodes, WAL slot leases vs pg_replication_slots, and CAS footprint
    let now_i64 = i64::try_from(local_now_ms).unwrap_or(i64::MAX);
    let active_cutoff = now_i64.saturating_sub(30_000);
    let has_nodes_table = primary
        .query_one(
            "SELECT to_regclass('public.supacloud_cluster_nodes') IS NOT NULL",
            &[],
        )
        .await
        .map(|r| r.get::<_, bool>(0))
        .unwrap_or(false);
    let nodes_summary = if has_nodes_table {
        primary
            .query_one(
                "SELECT count(*) FILTER (WHERE updated_at_ms >= $1)::bigint,
                        count(*) FILTER (WHERE updated_at_ms < $1)::bigint
                 FROM public.supacloud_cluster_nodes",
                &[&active_cutoff],
            )
            .await
            .ok()
            .map(|r| (r.get::<_, i64>(0), r.get::<_, i64>(1)))
    } else {
        None
    };

    let leases_summary = if primary
        .query_one(
            "SELECT to_regclass('public.supacloud_realtime_slot_leases') IS NOT NULL",
            &[],
        )
        .await
        .map(|r| r.get::<_, bool>(0))
        .unwrap_or(false)
    {
        primary
            .query_one(
                "SELECT count(*) FILTER (WHERE lease_until_ms > $1)::bigint,
                        (SELECT count(*)::bigint FROM pg_replication_slots WHERE plugin = 'pgoutput' AND active)
                 FROM public.supacloud_realtime_slot_leases",
                &[&now_i64],
            )
            .await
            .ok()
            .map(|r| (r.get::<_, i64>(0), r.get::<_, i64>(1)))
    } else {
        None
    };

    let has_cas_tables = primary
        .query_one(
            "SELECT to_regclass('public.supacloud_cluster_artifacts') IS NOT NULL
                AND to_regclass('public.supacloud_cluster_pointers') IS NOT NULL",
            &[],
        )
        .await
        .map(|r| r.get::<_, bool>(0))
        .unwrap_or(false);
    let cas_summary = if has_cas_tables {
        primary
            .query_one(
                "SELECT count(*)::bigint,
                        COALESCE(sum(size_bytes), 0)::bigint,
                        count(*) FILTER (WHERE NOT EXISTS (
                            SELECT 1 FROM public.supacloud_cluster_pointers p
                            WHERE p.artifact_sha256 = supacloud_cluster_artifacts.artifact_sha256
                        ))::bigint
                 FROM public.supacloud_cluster_artifacts",
                &[],
            )
            .await
            .ok()
            .map(|r| (r.get::<_, i64>(0), r.get::<_, i64>(1), r.get::<_, i64>(2)))
    } else {
        None
    };

    let fk_engine = std::env::var("SUPACLOUD_AUTH_ENGINE").ok();
    let fk_master_key = std::env::var("FERRISKEY_MASTER_KEY").ok();
    let fk_webhook_secret = std::env::var("SUPACLOUD_FERRISKEY_WEBHOOK_SECRET").ok();
    if fk_engine
        .as_deref()
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("ferriskey"))
        || fk_master_key.is_some()
        || std::env::var("SUPACLOUD_IAM_DATABASE_URL").is_ok()
    {
        let iam_db_present = primary
            .query_one(
                "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'supacloud_iam')",
                &[],
            )
            .await
            .map(|r| r.get::<_, bool>(0))
            .unwrap_or(false);
        out.push(evaluate_ferriskey_cluster_iam_policy(
            fk_engine.as_deref(),
            fk_master_key.as_deref(),
            fk_webhook_secret.as_deref(),
            iam_db_present,
        ));
    }

    let (live_nodes, stale_nodes) = nodes_summary.unwrap_or((0, 0));
    let (live_leases, active_pg_slots) = leases_summary.unwrap_or((0, 0));
    let (cas_blobs, cas_bytes, orphan_blobs) = cas_summary.unwrap_or((0, 0, 0));
    out.push(HealthReport {
        component: "Cluster Topology & CAS".to_owned(),
        status: if stale_nodes > 0 { "WARN" } else { "OK" }.to_owned(),
        message: format!(
            "Nodes: {live_nodes} live / {stale_nodes} stale | WAL leases: {live_leases} (PG active slots: {active_pg_slots}) | CAS: {cas_blobs} blobs ({cas_bytes} B, {orphan_blobs} unreferenced)"
        ),
        recommendation: (orphan_blobs > 10 || stale_nodes > 0).then(|| {
            "Trigger POST /v1/platform/cluster/gc or wait for opsd automatic CAS maintenance sweep."
                .to_owned()
        }),
    });

    if let Some(replica_dsn) = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URL")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        match tokio::time::timeout(
            Duration::from_secs(3),
            tokio_postgres::connect(&replica_dsn, NoTls),
        )
        .await
        {
            Ok(Ok((replica, rep_conn))) => {
                tokio::spawn(async move {
                    let _ = rep_conn.await;
                });
                if let Ok(row) = replica
                    .query_one(
                        "SELECT CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text
                                     ELSE pg_current_wal_lsn()::text END",
                        &[],
                    )
                    .await
                {
                    let replay_lsn = row.get::<_, Option<String>>(0).unwrap_or_default();
                    out.push(evaluate_replica_lag_report(&primary_lsn_str, &replay_lsn));
                }
            }
            _ => {
                out.push(HealthReport {
                    component: "Cluster Read Replica".to_owned(),
                    status: "ERROR".to_owned(),
                    message: "SUPACLOUD_CLUSTER_READ_REPLICA_URL is configured but unreachable"
                        .to_owned(),
                    recommendation: Some(
                        "Check streaming replica network connectivity and pg_hba.conf rules."
                            .to_owned(),
                    ),
                });
            }
        }
    }

    if let Some(raw_regional_urls) = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URLS")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        for entry in
            supacloud_runtime_core::cluster_lsn::parse_regional_endpoints(&raw_regional_urls)
        {
            let reg_label = entry.region.as_deref();
            match tokio::time::timeout(
                Duration::from_secs(3),
                tokio_postgres::connect(&entry.endpoint, NoTls),
            )
            .await
            {
                Ok(Ok((replica, rep_conn))) => {
                    tokio::spawn(async move {
                        let _ = rep_conn.await;
                    });
                    if let Ok(row) = replica
                        .query_one(
                            "SELECT CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text
                                         ELSE pg_current_wal_lsn()::text END",
                            &[],
                        )
                        .await
                    {
                        let replay_lsn = row.get::<_, Option<String>>(0).unwrap_or_default();
                        out.push(evaluate_regional_replica_lag_report(
                            reg_label,
                            &primary_lsn_str,
                            &replay_lsn,
                        ));
                    }
                }
                _ => {
                    let comp = match reg_label {
                        Some(r) => format!("Cluster Read Replica ({r})"),
                        None => "Cluster Read Replica".to_owned(),
                    };
                    out.push(HealthReport {
                        component: comp,
                        status: "ERROR".to_owned(),
                        message: "Regional read replica DSN is configured but unreachable".to_owned(),
                        recommendation: Some(
                            "Verify regional streaming replica connectivity and firewall/pg_hba rules."
                                .to_owned(),
                        ),
                    });
                }
            }
        }
    }

    let has_nodes_region_col = has_nodes_table
        && primary
            .query_one(
                "SELECT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'supacloud_cluster_nodes' AND column_name = 'region'
                 )",
                &[],
            )
            .await
            .map(|r| r.get::<_, bool>(0))
            .unwrap_or(false);

    // Wave 16: Verify pingap-edge regional alignment & edge/tls/* + edge/frontend/* CAS pointer integrity
    let mut active_edge_nodes = 0usize;
    let mut edge_regions: Vec<String> = Vec::new();
    let mut dg_regions: Vec<String> = Vec::new();
    if has_nodes_table {
        if let Ok(row) = primary
            .query_one(
                "SELECT count(*)::bigint FROM public.supacloud_cluster_nodes
                 WHERE role = 'pingap-edge' AND updated_at_ms >= $1",
                &[&active_cutoff],
            )
            .await
        {
            active_edge_nodes = usize::try_from(row.get::<_, i64>(0).max(0)).unwrap_or(0);
        }
        if has_nodes_region_col {
            edge_regions = primary
                .query(
                    "SELECT DISTINCT LOWER(BTRIM(region))
                     FROM public.supacloud_cluster_nodes
                     WHERE role = 'pingap-edge'
                       AND updated_at_ms >= $1
                       AND region IS NOT NULL
                       AND BTRIM(region) <> ''",
                    &[&active_cutoff],
                )
                .await
                .unwrap_or_default()
                .into_iter()
                .map(|r| r.get::<_, String>(0))
                .collect();
            dg_regions = primary
                .query(
                    "SELECT DISTINCT LOWER(BTRIM(region))
                     FROM public.supacloud_cluster_nodes
                     WHERE role = 'data-gateway'
                       AND updated_at_ms >= $1
                       AND region IS NOT NULL
                       AND BTRIM(region) <> ''",
                    &[&active_cutoff],
                )
                .await
                .unwrap_or_default()
                .into_iter()
                .map(|r| r.get::<_, String>(0))
                .collect();
        }
    }
    let (synced_tls, synced_frontend, dangling_edge_ptrs) = if has_cas_tables {
        primary
            .query_one(
                "SELECT count(*) FILTER (WHERE p.pointer_key LIKE 'edge/tls/%')::bigint,
                        count(*) FILTER (WHERE p.pointer_key LIKE 'edge/frontend/%')::bigint,
                        count(*) FILTER (
                            WHERE (p.pointer_key LIKE 'edge/tls/%' OR p.pointer_key LIKE 'edge/frontend/%')
                              AND NOT EXISTS (
                                  SELECT 1 FROM public.supacloud_cluster_artifacts a
                                  WHERE a.artifact_sha256 = p.artifact_sha256
                              )
                        )::bigint
                 FROM public.supacloud_cluster_pointers p",
                &[],
            )
            .await
            .ok()
            .map(|r| {
                (
                    u64::try_from(r.get::<_, i64>(0).max(0)).unwrap_or(0),
                    u64::try_from(r.get::<_, i64>(1).max(0)).unwrap_or(0),
                    u64::try_from(r.get::<_, i64>(2).max(0)).unwrap_or(0),
                )
            })
            .unwrap_or((0, 0, 0))
    } else {
        (0, 0, 0)
    };
    if active_edge_nodes > 0 || synced_tls > 0 || synced_frontend > 0 || dangling_edge_ptrs > 0 {
        out.push(evaluate_edge_mesh_coverage(
            active_edge_nodes,
            &edge_regions,
            &dg_regions,
            synced_tls,
            synced_frontend,
            dangling_edge_ptrs,
        ));
    }

    // Wave 17: Verify PG19 singleton leases, realtime-gateway regional alignment, and app/release/* SSR CAS integrity
    let rt_regions: Vec<String> = if has_nodes_region_col {
        primary
            .query(
                "SELECT DISTINCT LOWER(BTRIM(region))
                 FROM public.supacloud_cluster_nodes
                 WHERE role = 'realtime-gateway'
                   AND updated_at_ms >= $1
                   AND region IS NOT NULL
                   AND BTRIM(region) <> ''",
                &[&active_cutoff],
            )
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|r| r.get::<_, String>(0))
            .collect()
    } else {
        Vec::new()
    };
    let (active_singleton, stale_singleton) = if primary
        .query_one(
            "SELECT to_regclass('public.supacloud_cluster_singleton_leases') IS NOT NULL",
            &[],
        )
        .await
        .map(|r| r.get::<_, bool>(0))
        .unwrap_or(false)
    {
        let stale_cutoff = now_i64.saturating_sub(60_000);
        primary
            .query_one(
                "SELECT count(*) FILTER (WHERE expires_at_ms > $1)::bigint,
                        count(*) FILTER (WHERE expires_at_ms <= $2)::bigint
                 FROM public.supacloud_cluster_singleton_leases",
                &[&now_i64, &stale_cutoff],
            )
            .await
            .ok()
            .map(|r| {
                (
                    usize::try_from(r.get::<_, i64>(0).max(0)).unwrap_or(0),
                    usize::try_from(r.get::<_, i64>(1).max(0)).unwrap_or(0),
                )
            })
            .unwrap_or((0, 0))
    } else {
        (0, 0)
    };
    let (synced_apps, dangling_app_ptrs) = if has_cas_tables {
        primary
            .query_one(
                "SELECT count(*) FILTER (
                            WHERE p.pointer_key LIKE 'app/release/%'
                              AND COALESCE((p.metadata->>'retired')::boolean, false) = false
                        )::bigint,
                        count(*) FILTER (
                            WHERE p.pointer_key LIKE 'app/release/%'
                              AND NOT EXISTS (
                                  SELECT 1 FROM public.supacloud_cluster_artifacts a
                                  WHERE a.artifact_sha256 = p.artifact_sha256
                              )
                        )::bigint
                 FROM public.supacloud_cluster_pointers p",
                &[],
            )
            .await
            .ok()
            .map(|r| {
                (
                    u64::try_from(r.get::<_, i64>(0).max(0)).unwrap_or(0),
                    u64::try_from(r.get::<_, i64>(1).max(0)).unwrap_or(0),
                )
            })
            .unwrap_or((0, 0))
    } else {
        (0, 0)
    };
    if active_singleton > 0
        || stale_singleton > 0
        || !rt_regions.is_empty()
        || synced_apps > 0
        || dangling_app_ptrs > 0
    {
        out.push(evaluate_singleton_leases_and_app_bundles(
            active_singleton,
            stale_singleton,
            &edge_regions,
            &rt_regions,
            synced_apps,
            dangling_app_ptrs,
        ));
    }

    // Wave 15: Verify strict regional background-task residency coverage across live worker-supervisor nodes
    let has_projects = primary
        .query_one("SELECT to_regclass('public.projects') IS NOT NULL", &[])
        .await
        .map(|r| r.get::<_, bool>(0))
        .unwrap_or(false);
    if has_nodes_region_col && has_projects {
        let worker_regions: Vec<String> = primary
            .query(
                "SELECT DISTINCT LOWER(BTRIM(region))
                 FROM public.supacloud_cluster_nodes
                 WHERE role = 'worker-supervisor'
                   AND updated_at_ms >= $1
                   AND region IS NOT NULL
                   AND BTRIM(region) <> ''",
                &[&active_cutoff],
            )
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|r| r.get::<_, String>(0))
            .collect();

        let has_tasks_pref_region = primary
            .query_one(
                "SELECT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'project_tasks' AND column_name = 'preferred_region'
                 )",
                &[],
            )
            .await
            .map(|r| r.get::<_, bool>(0))
            .unwrap_or(false);
        let strict_sql = if has_tasks_pref_region {
            "SELECT LOWER(BTRIM(p.region)) AS strict_reg,
                    COALESCE((
                      SELECT count(*)::bigint FROM public.project_tasks t
                      WHERE t.project_ref = p.ref
                        AND t.status IN ('pending', 'retry_scheduled')
                    ), 0)::bigint
             FROM public.projects p
             WHERE p.region IS NOT NULL
               AND BTRIM(p.region) <> ''
               AND LOWER(BTRIM(COALESCE(p.config->'background_tasks'->>'region_pinning', 'soft'))) = 'strict'"
        } else {
            "SELECT LOWER(BTRIM(p.region)) AS strict_reg, 0::bigint
             FROM public.projects p
             WHERE p.region IS NOT NULL
               AND BTRIM(p.region) <> ''
               AND LOWER(BTRIM(COALESCE(p.config->'background_tasks'->>'region_pinning', 'soft'))) = 'strict'"
        };
        let strict_rows = primary.query(strict_sql, &[]).await.unwrap_or_default();
        let strict_pending: Vec<(String, i64)> = strict_rows
            .into_iter()
            .map(|r| (r.get::<_, String>(0), r.get::<_, i64>(1)))
            .collect();
        if !strict_pending.is_empty() || !worker_regions.is_empty() {
            out.push(evaluate_strict_regional_worker_coverage(
                &strict_pending,
                &worker_regions,
            ));
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cluster_doctor_validates_secret_fingerprint_clock_skew_and_lsn_lag_thresholds() {
        let standalone = evaluate_mesh_secret_policy(None, None, None, None);
        assert_eq!(standalone.status, "OK");
        assert!(standalone.message.contains("Standalone Mode"));

        let missing_sec = evaluate_mesh_secret_policy(Some("0.0.0.0:9440"), None, None, None);
        assert_eq!(missing_sec.status, "ERROR");

        let colliding = evaluate_mesh_secret_policy(
            Some("0.0.0.0:9440"),
            Some("0123456789abcdef0123456789abcdef"),
            Some("0123456789abcdef0123456789abcdef"),
            None,
        );
        assert_eq!(colliding.status, "ERROR");

        let healthy_mesh = evaluate_mesh_secret_policy(
            Some("0.0.0.0:9440"),
            Some("independent-cluster-mesh-secret-36chars!"),
            Some("different-master-token-36chars-long!!"),
            None,
        );
        assert_eq!(healthy_mesh.status, "OK");
        assert!(healthy_mesh.message.contains("sha256:"));

        assert_eq!(evaluate_clock_skew_report(45).status, "OK");
        assert_eq!(evaluate_clock_skew_report(-850).status, "WARN");
        assert_eq!(evaluate_clock_skew_report(35_000).status, "ERROR");

        let low_lag = evaluate_replica_lag_report("0/16B4000", "0/16B3F00");
        assert_eq!(low_lag.status, "OK");
        let high_lag = evaluate_replica_lag_report("0/3000000", "0/1000000");
        assert_eq!(high_lag.status, "WARN");
        let regional_ok =
            evaluate_regional_replica_lag_report(Some("ap-northeast-1"), "0/16B4000", "0/16B3F00");
        assert_eq!(
            regional_ok.component,
            "Cluster Read Replica (ap-northeast-1)"
        );
        assert_eq!(regional_ok.status, "OK");

        let covered = evaluate_strict_regional_worker_coverage(
            &[("ap-southeast-1".to_owned(), 4)],
            &["AP-Southeast-1".to_owned(), "eu-central-1".to_owned()],
        );
        assert_eq!(covered.status, "OK");

        let unserved_idle = evaluate_strict_regional_worker_coverage(
            &[("eu-central-1".to_owned(), 0)],
            &["ap-southeast-1".to_owned()],
        );
        assert_eq!(unserved_idle.status, "WARN");

        let stranded = evaluate_strict_regional_worker_coverage(
            &[("eu-central-1".to_owned(), 3)],
            &["ap-southeast-1".to_owned()],
        );
        assert_eq!(stranded.status, "ERROR");
        assert!(stranded.message.contains("eu-central-1 (3 pending)"));

        let edge_ok = evaluate_edge_mesh_coverage(
            2,
            &["ap-northeast-1".to_owned(), "ap-southeast-1".to_owned()],
            &["AP-Northeast-1".to_owned(), "ap-southeast-1".to_owned()],
            3,
            5,
            0,
        );
        assert_eq!(edge_ok.status, "OK");
        assert!(edge_ok.message.contains("Sealed TLS bundles: 3"));

        let edge_gap = evaluate_edge_mesh_coverage(
            1,
            &["ap-northeast-1".to_owned()],
            &["ap-northeast-1".to_owned(), "eu-central-1".to_owned()],
            2,
            1,
            0,
        );
        assert_eq!(edge_gap.status, "WARN");
        assert!(edge_gap.message.contains("eu-central-1"));

        let edge_dangling = evaluate_edge_mesh_coverage(
            2,
            &["ap-northeast-1".to_owned()],
            &["ap-northeast-1".to_owned()],
            2,
            1,
            1,
        );
        assert_eq!(edge_dangling.status, "ERROR");

        let w17_ok = evaluate_singleton_leases_and_app_bundles(
            2,
            0,
            &["ap-northeast-1".to_owned()],
            &["AP-Northeast-1".to_owned()],
            4,
            0,
        );
        assert_eq!(w17_ok.status, "OK");
        assert!(w17_ok.message.contains("SSR application bundles: 4"));

        let w17_warn = evaluate_singleton_leases_and_app_bundles(
            1,
            1,
            &["ap-northeast-1".to_owned()],
            &["ap-northeast-1".to_owned(), "eu-central-1".to_owned()],
            2,
            0,
        );
        assert_eq!(w17_warn.status, "WARN");
        assert!(w17_warn.message.contains("expired singleton lease"));
        assert!(w17_warn.message.contains("eu-central-1"));

        let w17_err = evaluate_singleton_leases_and_app_bundles(
            2,
            0,
            &["ap-northeast-1".to_owned()],
            &["ap-northeast-1".to_owned()],
            2,
            1,
        );
        assert_eq!(w17_err.status, "ERROR");

        let fk_missing_db = evaluate_ferriskey_cluster_iam_policy(
            Some("ferriskey"),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
            Some("fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"),
            false,
        );
        assert_eq!(fk_missing_db.status, "ERROR");

        let fk_colliding = evaluate_ferriskey_cluster_iam_policy(
            Some("ferriskey"),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
            true,
        );
        assert_eq!(fk_colliding.status, "ERROR");

        let fk_ok = evaluate_ferriskey_cluster_iam_policy(
            Some("ferriskey"),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
            Some("fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"),
            true,
        );
        assert_eq!(fk_ok.status, "OK");
        assert!(fk_ok.message.contains("supacloud_iam isolated"));
        assert!(fk_ok.message.contains("master_key=sha256:"));
    }
}
