//! Causal LSN-Fenced Read-Replica Cold-Start Snapshot Offload for `ShapeStreamHub`.
//!
//! Offloads heavy initial / `must_refetch` table scans (`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`)
//! onto a PostgreSQL 19 streaming read replica when configured, while preserving 100%
//! strict Read-Your-Writes consistency and multi-page `pg_export_snapshot()` compatibility:
//! - Single-page initial snapshots (`req.snapshot_id.is_none()`) execute on the read replica
//!   first and check `replica_snapshot.lsn_u64 >= min_lsn`.
//! - If the replica's replayed WAL LSN lags behind `min_lsn`, if the table exceeds one page
//!   and requires an exported MVCC snapshot lease (`has_more && req.export_lease_if_truncated`,
//!   since PostgreSQL standbys cannot call `pg_export_snapshot()`), or if the replica is
//!   temporarily unreachable, the request transparently falls back to Primary in the same call.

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

/// Parses a `(host, port)` override for read-replica Shape snapshots from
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

pub struct CausalReplicaShapeSnapshotProvider {
    primary: Arc<dyn ShapeSnapshotProvider>,
    replica: Arc<dyn ShapeSnapshotProvider>,
    replica_hits: AtomicU64,
    primary_fallbacks: AtomicU64,
}

impl CausalReplicaShapeSnapshotProvider {
    pub fn new(
        primary: Arc<dyn ShapeSnapshotProvider>,
        replica: Arc<dyn ShapeSnapshotProvider>,
    ) -> Arc<Self> {
        Arc::new(Self {
            primary,
            replica,
            replica_hits: AtomicU64::new(0),
            primary_fallbacks: AtomicU64::new(0),
        })
    }

    pub fn from_registry_and_env(registry: Arc<TenantRegistry>) -> Arc<dyn ShapeSnapshotProvider> {
        let primary = PostgresShapeSnapshotProvider::new(Arc::clone(&registry));
        let Some((rep_host, rep_port)) = resolve_shape_read_replica_endpoint_from_env() else {
            return primary;
        };
        let replica =
            PostgresShapeSnapshotProvider::with_endpoint_override(registry, rep_host, rep_port);
        Self::new(primary, replica)
    }

    pub fn routing_stats(&self) -> (u64, u64) {
        (
            self.replica_hits.load(Ordering::Relaxed),
            self.primary_fallbacks.load(Ordering::Relaxed),
        )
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
                let mut replica_req = req.clone();
                replica_req.export_lease_if_truncated = false;
                if let Ok(rep_snap) = self
                    .replica
                    .query_table_snapshot_page(tenant_id, definition, replica_req)
                    .await
                {
                    let lsn_ok = match min_lsn.filter(|&m| m > 0) {
                        Some(required) => rep_snap.lsn_u64.is_some_and(|obs| obs >= required),
                        None => true,
                    };
                    let needs_primary_export = rep_snap.has_more && req.export_lease_if_truncated;
                    if lsn_ok && !needs_primary_export {
                        self.replica_hits.fetch_add(1, Ordering::Relaxed);
                        return Ok(rep_snap);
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
}
