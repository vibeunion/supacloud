//! Causal LSN-Fenced & Multi-Region Geo-Nearest Read-Replica Cold-Start Snapshot
//! Offload for `ShapeStreamHub`.
//!
//! Offloads heavy initial / `must_refetch` table scans (`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`)
//! onto the nearest PostgreSQL 19 streaming read replica when configured, while preserving 100%
//! strict Read-Your-Writes consistency and multi-page `pg_export_snapshot()` compatibility:
//! - Orders configured read replicas by topology affinity:
//!   1. Same-region replicas matching the local `realtime-gateway` node's `region`.
//!   2. Unlabelled default read replicas.
//!   3. Cross-region read replicas (automatic failover when the local replica lags behind `min_lsn`
//!      or is temporarily unreachable).
//! - If every replica lags behind `min_lsn`, if the table exceeds one page and requires an
//!   exported MVCC snapshot lease (`has_more && req.export_lease_if_truncated`, since PostgreSQL
//!   standbys cannot call `pg_export_snapshot()`), or if replicas are unreachable, the request
//!   transparently falls back to Primary in the same call.

use crate::shape_snapshot::{
    PostgresShapeSnapshotProvider, RawTableSnapshot, ShapeSnapshotProvider, SnapshotPageRequest,
    SnapshotRlsContext,
};
use crate::shape_store::BoxFuture;
use crate::shape_stream::ShapeDefinition;
use crate::tenant::TenantRegistry;
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use supacloud_runtime_core::cluster_lsn::parse_regional_endpoints;
use supacloud_runtime_core::cluster_mesh::{normalize_region_tag, resolve_local_region_from_env};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegionalShapeReplicaEndpoint {
    pub region: Option<String>,
    pub host: String,
    pub port: u16,
}

/// Parses a single `(host, port)` override for read-replica Shape snapshots from
/// `SUPACLOUD_SHAPE_READ_REPLICA_HOST` / `SUPACLOUD_SHAPE_READ_REPLICA_PORT` or
/// `SUPACLOUD_CLUSTER_READ_REPLICA_URL`.
pub fn resolve_shape_read_replica_endpoint_from_env() -> Option<(String, u16)> {
    if let Ok(host) = std::env::var("SUPACLOUD_SHAPE_READ_REPLICA_HOST") {
        let trimmed = host.trim();
        if !trimmed.is_empty() {
            let port = std::env::var("SUPACLOUD_SHAPE_READ_REPLICA_PORT")
                .ok()
                .and_then(|p| p.trim().parse::<u16>().ok())
                .filter(|&p| p > 0)
                .unwrap_or(5432);
            return Some((trimmed.to_owned(), port));
        }
    }
    let raw_url = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URL").ok()?;
    parse_pg_url_host_port(&raw_url)
}

/// Parses multi-region Shape snapshot replica endpoints from `SUPACLOUD_SHAPE_READ_REPLICAS`
/// or `SUPACLOUD_CLUSTER_READ_REPLICA_URLS` (`<region>=postgres://...,<region2>=host:port`),
/// falling back to [`resolve_shape_read_replica_endpoint_from_env`] when unset.
pub fn resolve_regional_shape_replica_endpoints_from_env() -> Vec<RegionalShapeReplicaEndpoint> {
    for key in [
        "SUPACLOUD_SHAPE_READ_REPLICAS",
        "SUPACLOUD_CLUSTER_READ_REPLICA_URLS",
    ] {
        if let Ok(raw) = std::env::var(key) {
            let parsed = parse_regional_shape_replica_list(&raw);
            if !parsed.is_empty() {
                return parsed;
            }
        }
    }
    resolve_shape_read_replica_endpoint_from_env()
        .into_iter()
        .map(|(host, port)| RegionalShapeReplicaEndpoint {
            region: None,
            host,
            port,
        })
        .collect()
}

pub fn parse_regional_shape_replica_list(raw: &str) -> Vec<RegionalShapeReplicaEndpoint> {
    let mut out = Vec::new();
    for entry in parse_regional_endpoints(raw) {
        let (host, port) = if entry.endpoint.contains("://") {
            let Some(hp) = parse_pg_url_host_port(&entry.endpoint) else {
                continue;
            };
            hp
        } else if let Some((h, p)) = entry.endpoint.rsplit_once(':') {
            let h_trim = h.trim().trim_start_matches('[').trim_end_matches(']');
            let Ok(port) = p.trim().parse::<u16>() else {
                continue;
            };
            if h_trim.is_empty() || port == 0 {
                continue;
            }
            (h_trim.to_owned(), port)
        } else {
            continue;
        };
        out.push(RegionalShapeReplicaEndpoint {
            region: entry.region,
            host,
            port,
        });
    }
    out
}

pub(crate) fn parse_pg_url_host_port(raw_url: &str) -> Option<(String, u16)> {
    let trimmed = raw_url.trim();
    let (scheme, after_scheme) = trimmed.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("postgres") && !scheme.eq_ignore_ascii_case("postgresql") {
        return None;
    }
    let authority_end = after_scheme.find(['/', '?']).unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, hp)| hp)
        .unwrap_or(authority)
        .trim();
    if host_port.is_empty() {
        return None;
    }
    if let Some(rest) = host_port.strip_prefix('[') {
        let (ipv6, after_bracket) = rest.split_once(']')?;
        let host = ipv6.trim();
        if host.is_empty() {
            return None;
        }
        let port = if let Some(port_str) = after_bracket.strip_prefix(':') {
            port_str.parse::<u16>().ok().filter(|&p| p > 0)?
        } else {
            5432
        };
        return Some((host.to_owned(), port));
    }
    let (host, port) = match host_port.rsplit_once(':') {
        Some((h, p)) => (h.trim(), p.parse::<u16>().ok().filter(|&v| v > 0)?),
        None => (host_port, 5432),
    };
    if host.is_empty() {
        return None;
    }
    Some((host.to_owned(), port))
}

struct RegionalSnapshotReplica {
    region: Option<String>,
    provider: Arc<dyn ShapeSnapshotProvider>,
}

pub struct CausalReplicaShapeSnapshotProvider {
    primary: Arc<dyn ShapeSnapshotProvider>,
    local_region: Option<String>,
    replicas: Vec<RegionalSnapshotReplica>,
    replica_hits: AtomicU64,
    local_region_hits: AtomicU64,
    cross_region_hits: AtomicU64,
    primary_fallbacks: AtomicU64,
}

impl CausalReplicaShapeSnapshotProvider {
    pub fn new(
        primary: Arc<dyn ShapeSnapshotProvider>,
        replica: Arc<dyn ShapeSnapshotProvider>,
    ) -> Arc<Self> {
        Self::with_regional_replicas(primary, None, vec![(None, replica)])
    }

    pub fn with_regional_replicas(
        primary: Arc<dyn ShapeSnapshotProvider>,
        local_region: Option<&str>,
        replicas: Vec<(Option<&str>, Arc<dyn ShapeSnapshotProvider>)>,
    ) -> Arc<Self> {
        let norm_local = local_region.and_then(normalize_region_tag);
        let mapped = replicas
            .into_iter()
            .map(|(reg, provider)| RegionalSnapshotReplica {
                region: reg.and_then(normalize_region_tag),
                provider,
            })
            .collect();
        Arc::new(Self {
            primary,
            local_region: norm_local,
            replicas: mapped,
            replica_hits: AtomicU64::new(0),
            local_region_hits: AtomicU64::new(0),
            cross_region_hits: AtomicU64::new(0),
            primary_fallbacks: AtomicU64::new(0),
        })
    }

    pub fn from_registry_and_env(registry: Arc<TenantRegistry>) -> Arc<dyn ShapeSnapshotProvider> {
        let primary = PostgresShapeSnapshotProvider::new(Arc::clone(&registry));
        let endpoints = resolve_regional_shape_replica_endpoints_from_env();
        if endpoints.is_empty() {
            return primary;
        }
        let local_region = resolve_local_region_from_env();
        let mut owned_pairs: Vec<(Option<String>, Arc<dyn ShapeSnapshotProvider>)> =
            Vec::with_capacity(endpoints.len());
        for ep in endpoints {
            let rep = PostgresShapeSnapshotProvider::with_endpoint_override(
                Arc::clone(&registry),
                ep.host,
                ep.port,
            );
            owned_pairs.push((ep.region, rep));
        }
        let borrowed: Vec<(Option<&str>, Arc<dyn ShapeSnapshotProvider>)> = owned_pairs
            .iter()
            .map(|(r, p)| (r.as_deref(), Arc::clone(p)))
            .collect();
        Self::with_regional_replicas(primary, local_region.as_deref(), borrowed)
    }

    pub fn routing_stats(&self) -> (u64, u64) {
        (
            self.replica_hits.load(Ordering::Relaxed),
            self.primary_fallbacks.load(Ordering::Relaxed),
        )
    }

    pub fn regional_hit_breakdown(&self) -> (u64, u64, u64) {
        (
            self.local_region_hits.load(Ordering::Relaxed),
            self.cross_region_hits.load(Ordering::Relaxed),
            self.primary_fallbacks.load(Ordering::Relaxed),
        )
    }

    fn ordered_replica_indices(&self) -> Vec<usize> {
        let mut same_reg = Vec::new();
        let mut unlabelled = Vec::new();
        let mut remote_reg = Vec::new();
        for (idx, rep) in self.replicas.iter().enumerate() {
            match (&self.local_region, &rep.region) {
                (Some(local), Some(reg)) if local == reg => same_reg.push(idx),
                (_, None) => unlabelled.push(idx),
                _ => remote_reg.push(idx),
            }
        }
        same_reg.extend(unlabelled);
        same_reg.extend(remote_reg);
        same_reg
    }
}

impl ShapeSnapshotProvider for CausalReplicaShapeSnapshotProvider {
    fn query_table_snapshot_page<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        req: SnapshotPageRequest,
    ) -> BoxFuture<'a, Result<RawTableSnapshot, String>> {
        self.query_table_snapshot_page_fenced(tenant_id, definition, req, None)
    }

    fn query_table_snapshot_page_fenced<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        req: SnapshotPageRequest,
        min_lsn: Option<u64>,
    ) -> BoxFuture<'a, Result<RawTableSnapshot, String>> {
        Box::pin(async move {
            let has_continuation = req
                .snapshot_id
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                || req.cursor.as_deref().is_some_and(|s| !s.trim().is_empty());

            if !has_continuation {
                for idx in self.ordered_replica_indices() {
                    let candidate = &self.replicas[idx];
                    let mut replica_req = req.clone();
                    replica_req.export_lease_if_truncated = false;
                    if let Ok(rep_snap) = candidate
                        .provider
                        .query_table_snapshot_page(tenant_id, definition, replica_req)
                        .await
                    {
                        let lsn_ok = match min_lsn.filter(|&m| m > 0) {
                            Some(required) => rep_snap.lsn_u64.is_some_and(|obs| obs >= required),
                            None => true,
                        };
                        let needs_primary_export =
                            rep_snap.has_more && req.export_lease_if_truncated;
                        if lsn_ok && !needs_primary_export {
                            self.replica_hits.fetch_add(1, Ordering::Relaxed);
                            if self.local_region.is_some() && candidate.region == self.local_region
                            {
                                self.local_region_hits.fetch_add(1, Ordering::Relaxed);
                            } else if candidate.region.is_some() {
                                self.cross_region_hits.fetch_add(1, Ordering::Relaxed);
                            }
                            return Ok(rep_snap);
                        }
                    }
                }
            }

            self.primary_fallbacks.fetch_add(1, Ordering::Relaxed);
            self.primary
                .query_table_snapshot_page(tenant_id, definition, req)
                .await
        })
    }

    fn release_snapshot_lease<'a>(
        &'a self,
        tenant_id: &'a str,
        snapshot_id: &'a str,
    ) -> BoxFuture<'a, ()> {
        self.primary.release_snapshot_lease(tenant_id, snapshot_id)
    }

    fn filter_visible_keys<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        candidate_keys: &'a [String],
        rls: &'a SnapshotRlsContext,
    ) -> BoxFuture<'a, Result<Option<HashSet<String>>, String>> {
        self.primary
            .filter_visible_keys(tenant_id, definition, candidate_keys, rls)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shape_snapshot::{parse_pg_lsn, MemoryShapeSnapshotProvider};
    use serde_json::json;
    use std::collections::HashMap;

    #[tokio::test]
    async fn causal_replica_shape_snapshot_offloads_when_caught_up_and_falls_back_to_primary_on_lsn_lag(
    ) {
        let primary = MemoryShapeSnapshotProvider::new();
        let replica = MemoryShapeSnapshotProvider::new();

        primary.set_current_lsn(Some("0/2000"));
        primary.upsert_row(
            "proj_lsn",
            "public",
            "orders",
            "1",
            json!({"id": "1", "status": "paid_v2"}),
        );

        // Replica lags at 0/1500 with stale v1 row
        replica.set_current_lsn(Some("0/1500"));
        replica.upsert_row(
            "proj_lsn",
            "public",
            "orders",
            "1",
            json!({"id": "1", "status": "pending_v1"}),
        );

        let provider = CausalReplicaShapeSnapshotProvider::new(primary.clone(), replica.clone());
        let def = ShapeDefinition {
            tenant_id: "proj_lsn".into(),
            shape_key: "orders".into(),
            schema: "public".into(),
            table: "orders".into(),
            where_eq: HashMap::new(),
            columns: vec!["id".into(), "status".into()],
            max_buffer: 100,
        };

        // 1. With min_lsn = 0/2000 ahead of replica (0/1500), provider fences to Primary!
        let min_lsn = parse_pg_lsn("0/2000");
        let fenced_snap = provider
            .query_table_snapshot_page_fenced(
                "proj_lsn",
                &def,
                SnapshotPageRequest::single(100, None),
                min_lsn,
            )
            .await
            .unwrap();
        assert_eq!(fenced_snap.rows[0].record["status"], "paid_v2");
        assert_eq!(provider.routing_stats(), (0, 1));

        // 2. Replica replays WAL to 0/2000 -> cold-start snapshot immediately offloads to Replica!
        replica.set_current_lsn(Some("0/2000"));
        replica.upsert_row(
            "proj_lsn",
            "public",
            "orders",
            "1",
            json!({"id": "1", "status": "paid_v2"}),
        );
        let offloaded_snap = provider
            .query_table_snapshot_page_fenced(
                "proj_lsn",
                &def,
                SnapshotPageRequest::single(100, None),
                min_lsn,
            )
            .await
            .unwrap();
        assert_eq!(offloaded_snap.rows[0].record["status"], "paid_v2");
        assert_eq!(provider.routing_stats(), (1, 1));
    }

    #[tokio::test]
    async fn multi_region_shape_snapshot_prefers_local_region_and_fails_over_to_caught_up_remote_replica(
    ) {
        let parsed = parse_regional_shape_replica_list(
            "AP-Northeast-1=postgres://u:p@10.1.0.2:5432/db, ap-southeast-1=10.2.0.2:5433",
        );
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].region.as_deref(), Some("ap-northeast-1"));
        assert_eq!(parsed[0].host, "10.1.0.2");
        assert_eq!(parsed[0].port, 5432);
        assert_eq!(parsed[1].region.as_deref(), Some("ap-southeast-1"));
        assert_eq!(parsed[1].port, 5433);

        let primary = MemoryShapeSnapshotProvider::new();
        let tokyo_rep = MemoryShapeSnapshotProvider::new();
        let sg_rep = MemoryShapeSnapshotProvider::new();

        primary.set_current_lsn(Some("0/5000"));
        primary.upsert_row(
            "proj_geo",
            "public",
            "items",
            "1",
            json!({"id": "1", "origin": "primary"}),
        );

        tokyo_rep.set_current_lsn(Some("0/4000"));
        tokyo_rep.upsert_row(
            "proj_geo",
            "public",
            "items",
            "1",
            json!({"id": "1", "origin": "tokyo"}),
        );

        sg_rep.set_current_lsn(Some("0/5000"));
        sg_rep.upsert_row(
            "proj_geo",
            "public",
            "items",
            "1",
            json!({"id": "1", "origin": "singapore"}),
        );

        let provider = CausalReplicaShapeSnapshotProvider::with_regional_replicas(
            primary,
            Some("ap-northeast-1"),
            vec![
                (Some("ap-southeast-1"), sg_rep),
                (Some("ap-northeast-1"), tokyo_rep.clone()),
            ],
        );
        let def = ShapeDefinition {
            tenant_id: "proj_geo".into(),
            shape_key: "items".into(),
            schema: "public".into(),
            table: "items".into(),
            where_eq: HashMap::new(),
            columns: vec!["id".into(), "origin".into()],
            max_buffer: 50,
        };

        // 1. Unfenced cold-start prefers local ap-northeast-1 replica even though sg_rep was listed first!
        let local_snap = provider
            .query_table_snapshot_page_fenced(
                "proj_geo",
                &def,
                SnapshotPageRequest::single(50, None),
                None,
            )
            .await
            .unwrap();
        assert_eq!(local_snap.rows[0].record["origin"], "tokyo");
        assert_eq!(provider.regional_hit_breakdown(), (1, 0, 0));

        // 2. min_lsn = 0/5000 exceeds Tokyo (0/4000) -> fails over to caught-up Singapore replica (0/5000) without hitting Primary!
        let cross_snap = provider
            .query_table_snapshot_page_fenced(
                "proj_geo",
                &def,
                SnapshotPageRequest::single(50, None),
                parse_pg_lsn("0/5000"),
            )
            .await
            .unwrap();
        assert_eq!(cross_snap.rows[0].record["origin"], "singapore");
        assert_eq!(provider.regional_hit_breakdown(), (1, 1, 0));

        // 3. min_lsn = 0/6000 exceeds both replicas -> fences to Primary!
        let prim_snap = provider
            .query_table_snapshot_page_fenced(
                "proj_geo",
                &def,
                SnapshotPageRequest::single(50, None),
                parse_pg_lsn("0/6000"),
            )
            .await
            .unwrap();
        assert_eq!(prim_snap.rows[0].record["origin"], "primary");
        assert_eq!(provider.regional_hit_breakdown(), (1, 1, 1));
    }
}
