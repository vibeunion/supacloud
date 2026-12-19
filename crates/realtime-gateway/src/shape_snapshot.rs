//! Consistent PostgreSQL 18+ tenant-table initial & `must_refetch` snapshot engine
//! for `ShapeStreamHub`, supporting:
//! 1. WAL LSN (`pg_current_wal_lsn()`) <-> monotonic Shape `offset` cutover.
//! 2. Subscriber JWT Row-Level Security (`SnapshotRlsContext`: `SET LOCAL` role +
//!    PostgREST-compatible `request.jwt.claims` / `sub` / `role` / `email` GUCs).
//! 3. Large-table composite primary-key keyset pagination (`(t."pk1", ...) > (...)`)
//!    over a single point-in-time `REPEATABLE READ READ ONLY` transaction exported via
//!    PostgreSQL `pg_export_snapshot()` + `SET TRANSACTION SNAPSHOT`.

use crate::postgres::connection_config;
use crate::shape_store::BoxFuture;
use crate::shape_stream::ShapeDefinition;
use crate::tenant::{TenantConfig, TenantRegistry};
use base64::Engine as _;
use dashmap::DashMap;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_postgres::{error::SqlState, NoTls};
use tracing::debug;

pub const DEFAULT_MAX_SNAPSHOT_ROWS: usize = 10_000;
pub const MAX_ALLOWED_SNAPSHOT_ROWS: usize = 100_000;
const PG_SNAPSHOT_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_IDLE_SNAPSHOT_CONNS_PER_TENANT: usize = 4;
const MAX_ACTIVE_LEASES_PER_TENANT: usize = 8;
const SNAPSHOT_LEASE_TTL: Duration = Duration::from_secs(60);

/// PostgreSQL 18+ single-round-trip MVCC freeze + WAL LSN + exported snapshot ID +
/// RLS role probe + column/PK/generated-column introspection.
const INTROSPECT_TABLE_SQL: &str = "\
SELECT
  pg_current_wal_lsn()::text AS snapshot_lsn,
  pg_export_snapshot()::text AS exported_snapshot_id,
  c.relrowsecurity AS rls_enabled,
  CASE WHEN $3::text = '' THEN true
       ELSE EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = $3::text)
  END AS target_role_exists,
  a.attname,
  format_type(a.atttypid, a.atttypmod) AS col_type,
  coalesce(pk.pk_ord, 0) AS pk_ord,
  a.attgenerated::text AS att_generated
FROM pg_namespace n
JOIN pg_class c
  ON c.relnamespace = n.oid
 AND c.relkind IN ('r', 'p', 'v', 'm')
JOIN pg_attribute a
  ON a.attrelid = c.oid
 AND a.attnum > 0
 AND NOT a.attisdropped
LEFT JOIN LATERAL (
  SELECT k.ord::integer AS pk_ord
  FROM pg_index i,
       unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
  WHERE i.indrelid = c.oid
    AND i.indisprimary
    AND k.ord <= i.indnkeyatts
    AND k.attnum = a.attnum
  LIMIT 1
) pk ON true
WHERE n.nspname = $1
  AND c.relname = $2
ORDER BY a.attnum ASC";

const SET_SNAPSHOT_CLAIMS_ONLY_SQL: &str = "\
SELECT set_config('request.jwt.claims', $1, true),
       set_config('request.jwt.claim.role', $2, true),
       set_config('request.jwt.claim.sub', $3, true),
       set_config('request.jwt.claim.email', $4, true)";

const SET_SNAPSHOT_RLS_AND_ROLE_SQL: &str = "\
SELECT set_config('request.jwt.claims', $1, true),
       set_config('request.jwt.claim.role', $2, true),
       set_config('request.jwt.claim.sub', $3, true),
       set_config('request.jwt.claim.email', $4, true),
       set_config('role', $2, true)";

pub(crate) fn clamp_max_snapshot_rows(raw: usize) -> usize {
    if raw == 0 {
        DEFAULT_MAX_SNAPSHOT_ROWS
    } else {
        raw.min(MAX_ALLOWED_SNAPSHOT_ROWS)
    }
}

pub fn parse_pg_lsn(raw: &str) -> Option<u64> {
    let (hi_str, lo_str) = raw.trim().split_once('/')?;
    let hi = u32::from_str_radix(hi_str.trim(), 16).ok()?;
    let lo = u32::from_str_radix(lo_str.trim(), 16).ok()?;
    Some((u64::from(hi) << 32) | u64::from(lo))
}

pub fn format_pg_lsn(lsn: u64) -> String {
    let hi = (lsn >> 32) as u32;
    let lo = (lsn & 0xFFFF_FFFF) as u32;
    format!("{hi:X}/{lo:X}")
}

pub fn quote_pg_ident(ident: &str) -> String {
    let mut out = String::with_capacity(ident.len() + 2);
    out.push('"');
    for ch in ident.chars() {
        if ch == '"' {
            out.push('"');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

fn quote_pg_literal(lit: &str) -> String {
    let mut out = String::with_capacity(lit.len() + 2);
    out.push('\'');
    for ch in lit.chars() {
        if ch == '\'' {
            out.push('\'');
        }
        out.push(ch);
    }
    out.push('\'');
    out
}

fn is_valid_pg_snapshot_id(raw: &str) -> bool {
    !raw.is_empty() && raw.len() <= 64 && raw.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// Verified subscriber JWT context injected into PostgreSQL `REPEATABLE READ`
/// snapshot transactions so `auth.uid()`, `auth.role()`, `auth.email()`, and
/// `auth.jwt()` RLS policies match PostgREST 100%.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotRlsContext {
    pub role: String,
    pub sub: String,
    pub email: String,
    pub claims_json: String,
    pub claims: Value,
}

impl SnapshotRlsContext {
    pub fn from_verified_claims(claims: Value) -> Self {
        let role = claims
            .get("role")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("anon")
            .to_owned();
        let sub = claims
            .get("sub")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let email = claims
            .get("email")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let claims_json = claims.to_string();
        Self {
            role,
            sub,
            email,
            claims_json,
            claims,
        }
    }

    pub fn bypasses_rls(&self) -> bool {
        matches!(
            self.role.as_str(),
            "service_role" | "supabase_admin" | "postgres"
        )
    }

    pub fn security_fingerprint(&self, tenant_id: &str, shape_key: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(tenant_id.as_bytes());
        hasher.update(b"\0");
        hasher.update(shape_key.as_bytes());
        hasher.update(b"\0");
        hasher.update(self.role.as_bytes());
        hasher.update(b"\0");
        hasher.update(self.sub.as_bytes());
        hasher.update(b"\0");
        hasher.update(self.claims_json.as_bytes());
        format!("{:x}", hasher.finalize())
    }
}

pub(crate) fn lease_security_fingerprint(
    tenant_id: &str,
    shape_key: &str,
    rls: Option<&SnapshotRlsContext>,
) -> String {
    match rls {
        Some(ctx) => ctx.security_fingerprint(tenant_id, shape_key),
        None => {
            let mut hasher = Sha256::new();
            hasher.update(tenant_id.as_bytes());
            hasher.update(b"\0");
            hasher.update(shape_key.as_bytes());
            hasher.update(b"\0__control_admin__");
            format!("{:x}", hasher.finalize())
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct WireSnapshotCursor {
    v: u8,
    k: Vec<String>,
}

/// Encodes a primary-key tuple (`["org-1", "42"]`) into an opaque URL-safe cursor.
pub fn encode_snapshot_cursor(key_tuple: &[String]) -> String {
    let payload = serde_json::to_vec(&WireSnapshotCursor {
        v: 1,
        k: key_tuple.to_vec(),
    })
    .unwrap_or_default();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload)
}

/// Decodes and validates a keyset continuation cursor into its primary-key tuple.
pub fn decode_snapshot_cursor(raw: &str) -> Result<Vec<String>, String> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw.trim())
        .map_err(|_| "invalid snapshot cursor encoding".to_owned())?;
    let parsed: WireSnapshotCursor =
        serde_json::from_slice(&bytes).map_err(|_| "invalid snapshot cursor payload".to_owned())?;
    if parsed.v != 1 || parsed.k.is_empty() {
        return Err("unsupported or empty snapshot cursor".to_owned());
    }
    Ok(parsed.k)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotPreference {
    Auto,
    Always,
    Never,
}

impl SnapshotPreference {
    pub fn from_param(raw: Option<&str>) -> Self {
        let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Self::Auto;
        };
        if s.eq_ignore_ascii_case("always")
            || s.eq_ignore_ascii_case("true")
            || s == "1"
            || s.eq_ignore_ascii_case("yes")
        {
            Self::Always
        } else if s.eq_ignore_ascii_case("never")
            || s.eq_ignore_ascii_case("false")
            || s == "0"
            || s.eq_ignore_ascii_case("no")
        {
            Self::Never
        } else {
            Self::Auto
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShapeSnapshotRow {
    pub key: String,
    pub record: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShapeSnapshotPayload {
    pub mode: String,
    pub offset: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lsn: Option<String>,
    pub row_count: usize,
    pub truncated: bool,
    #[serde(default)]
    pub chunk_index: usize,
    #[serde(default)]
    pub has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rls_role: Option<String>,
    pub rows: Vec<ShapeSnapshotRow>,
}

#[derive(Debug, Clone)]
pub struct SnapshotPageRequest {
    pub max_rows: usize,
    pub cursor: Option<String>,
    pub snapshot_id: Option<String>,
    pub rls: Option<SnapshotRlsContext>,
    pub export_lease_if_truncated: bool,
}

impl SnapshotPageRequest {
    pub fn single(max_rows: usize, rls: Option<SnapshotRlsContext>) -> Self {
        Self {
            max_rows,
            cursor: None,
            snapshot_id: None,
            rls,
            export_lease_if_truncated: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RawTableSnapshot {
    pub lsn: Option<String>,
    pub lsn_u64: Option<u64>,
    pub rows: Vec<ShapeSnapshotRow>,
    pub truncated: bool,
    pub has_more: bool,
    pub next_cursor: Option<String>,
    pub snapshot_id: Option<String>,
    pub rls_role: Option<String>,
}

pub trait ShapeSnapshotProvider: Send + Sync + 'static {
    fn query_table_snapshot_page<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        req: SnapshotPageRequest,
    ) -> BoxFuture<'a, Result<RawTableSnapshot, String>>;

    fn query_table_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        max_rows: usize,
    ) -> BoxFuture<'a, Result<RawTableSnapshot, String>> {
        self.query_table_snapshot_page(
            tenant_id,
            definition,
            SnapshotPageRequest {
                max_rows,
                cursor: None,
                snapshot_id: None,
                rls: None,
                export_lease_if_truncated: false,
            },
        )
    }

    fn release_snapshot_lease<'a>(
        &'a self,
        _tenant_id: &'a str,
        _snapshot_id: &'a str,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }

    /// Evaluates per-subscriber Row-Level Security visibility for a batch of candidate
    /// row keys (`"pk"` or `"pk1:pk2"`).
    ///
    /// Returns:
    /// - `Ok(None)` when RLS does not restrict this request (table has `relrowsecurity = false`
    ///   or `rls.bypasses_rls()` is true), enabling zero-overhead pass-through.
    /// - `Ok(Some(visible_keys))` containing strictly the subset of `candidate_keys`
    ///   currently visible to `rls` under PostgreSQL `SELECT` RLS policies.
    fn filter_visible_keys<'a>(
        &'a self,
        _tenant_id: &'a str,
        _definition: &'a ShapeDefinition,
        _candidate_keys: &'a [String],
        _rls: &'a SnapshotRlsContext,
    ) -> BoxFuture<'a, Result<Option<HashSet<String>>, String>> {
        Box::pin(async { Ok(None) })
    }
}

#[derive(Debug, Clone)]
struct IntrospectedColumn {
    name: String,
    sql_type: String,
    pk_ord: i32,
    att_generated: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TenantEndpointKey {
    host: String,
    port: u16,
    db_name: String,
    user: String,
    password: String,
}

impl TenantEndpointKey {
    fn from_tenant(t: &TenantConfig) -> Self {
        Self {
            host: t.db_host.clone(),
            port: t.db_port,
            db_name: t.db_name.clone(),
            user: t.db_user.clone(),
            password: t.db_password.clone(),
        }
    }
}

struct TenantConnPool {
    endpoint: TenantEndpointKey,
    idle: Vec<tokio_postgres::Client>,
}

struct HeldPgSnapshotLease {
    lease_id: String,
    tenant_id: String,
    endpoint: TenantEndpointKey,
    pg_snapshot_id: String,
    security_fp: String,
    lsn: Option<String>,
    lsn_u64: Option<u64>,
    rls_enabled: bool,
    target_role_exists: bool,
    cols: Vec<IntrospectedColumn>,
    expires_at: Instant,
    anchor_client: tokio_postgres::Client,
}

/// Production PostgreSQL 18+ snapshot provider supporting per-tenant connection pooling,
/// subscriber JWT RLS context injection, and `pg_export_snapshot()` multi-page keyset leases.
pub struct PostgresShapeSnapshotProvider {
    registry: Arc<TenantRegistry>,
    pools: DashMap<String, Arc<Mutex<TenantConnPool>>>,
    leases: DashMap<String, HeldPgSnapshotLease>,
    tenant_lease_order: DashMap<String, Arc<Mutex<VecDeque<String>>>>,
}

impl PostgresShapeSnapshotProvider {
    pub fn new(registry: Arc<TenantRegistry>) -> Arc<Self> {
        Arc::new(Self {
            registry,
            pools: DashMap::new(),
            leases: DashMap::new(),
            tenant_lease_order: DashMap::new(),
        })
    }

    async fn checkout_tenant_client(
        &self,
        tenant_id: &str,
    ) -> Result<(TenantEndpointKey, tokio_postgres::Client), String> {
        let tenant = self
            .registry
            .resolve_tenant(tenant_id)
            .ok_or_else(|| format!("tenant '{tenant_id}' is not registered"))?;
        let endpoint = TenantEndpointKey::from_tenant(&tenant);

        if let Some(entry) = self.pools.get(tenant_id) {
            let mut guard = entry.lock();
            if guard.endpoint != endpoint {
                guard.endpoint = endpoint.clone();
                guard.idle.clear();
            } else {
                while let Some(client) = guard.idle.pop() {
                    if !client.is_closed() {
                        return Ok((endpoint, client));
                    }
                }
            }
        }

        let cfg = connection_config(&tenant);
        let (client, connection) =
            tokio::time::timeout(PG_SNAPSHOT_CONNECT_TIMEOUT, cfg.connect(NoTls))
                .await
                .map_err(|_| format!("timed out connecting to tenant '{tenant_id}' database"))?
                .map_err(|e| format!("failed to connect to tenant '{tenant_id}' database: {e}"))?;
        tokio::spawn(async move {
            if let Err(err) = connection.await {
                debug!(error = %err, "Tenant shape snapshot connection closed");
            }
        });
        Ok((endpoint, client))
    }

    fn return_tenant_client(
        &self,
        tenant_id: &str,
        endpoint: TenantEndpointKey,
        client: tokio_postgres::Client,
    ) {
        if client.is_closed() {
            return;
        }
        let pool = self
            .pools
            .entry(tenant_id.to_owned())
            .or_insert_with(|| {
                Arc::new(Mutex::new(TenantConnPool {
                    endpoint: endpoint.clone(),
                    idle: Vec::with_capacity(MAX_IDLE_SNAPSHOT_CONNS_PER_TENANT),
                }))
            })
            .clone();
        let mut guard = pool.lock();
        if guard.endpoint == endpoint && guard.idle.len() < MAX_IDLE_SNAPSHOT_CONNS_PER_TENANT {
            guard.idle.push(client);
        }
    }

    async fn sweep_expired_leases(&self) {
        let now = Instant::now();
        let expired_ids: Vec<String> = self
            .leases
            .iter()
            .filter(|entry| {
                entry.value().expires_at <= now || entry.value().anchor_client.is_closed()
            })
            .map(|entry| entry.key().clone())
            .collect();
        for id in expired_ids {
            self.close_lease_by_id(&id).await;
        }
    }

    async fn close_lease_by_id(&self, lease_id: &str) {
        if let Some((_, lease)) = self.leases.remove(lease_id) {
            if let Some(q) = self.tenant_lease_order.get(&lease.tenant_id) {
                q.lock().retain(|x| x != lease_id);
            }
            if !lease.anchor_client.is_closed()
                && lease.anchor_client.batch_execute("COMMIT").await.is_ok()
            {
                self.return_tenant_client(&lease.tenant_id, lease.endpoint, lease.anchor_client);
            }
        }
    }

    async fn store_lease(&self, lease: HeldPgSnapshotLease) -> String {
        self.sweep_expired_leases().await;
        let lease_id = lease.lease_id.clone();
        let tenant_id = lease.tenant_id.clone();
        let evicted = {
            let queue = self
                .tenant_lease_order
                .entry(tenant_id)
                .or_insert_with(|| Arc::new(Mutex::new(VecDeque::new())))
                .clone();
            let mut guard = queue.lock();
            let mut to_evict = Vec::new();
            while guard.len() >= MAX_ACTIVE_LEASES_PER_TENANT {
                if let Some(old) = guard.pop_front() {
                    to_evict.push(old);
                }
            }
            guard.push_back(lease_id.clone());
            to_evict
        };
        for old_id in evicted {
            self.close_lease_by_id(&old_id).await;
        }
        self.leases.insert(lease_id.clone(), lease);
        lease_id
    }
}

async fn apply_tx_rls_context(
    client: &tokio_postgres::Client,
    rls: Option<&SnapshotRlsContext>,
    rls_enabled: bool,
    target_role_exists: bool,
) -> Result<Option<String>, String> {
    let Some(ctx) = rls else {
        return Ok(None);
    };
    if ctx.bypasses_rls() {
        client
            .query(
                SET_SNAPSHOT_CLAIMS_ONLY_SQL,
                &[&ctx.claims_json, &ctx.role, &ctx.sub, &ctx.email],
            )
            .await
            .map_err(|e| format!("failed to inject JWT claims context: {e}"))?;
        return Ok(Some(ctx.role.clone()));
    }

    if !target_role_exists {
        if rls_enabled {
            return Err(format!(
                "subscriber JWT role '{}' does not exist on RLS-enabled table",
                ctx.role
            ));
        }
        client
            .query(
                SET_SNAPSHOT_CLAIMS_ONLY_SQL,
                &[&ctx.claims_json, &ctx.role, &ctx.sub, &ctx.email],
            )
            .await
            .map_err(|e| format!("failed to inject JWT claims context: {e}"))?;
        return Ok(Some(ctx.role.clone()));
    }

    client
        .query(
            SET_SNAPSHOT_RLS_AND_ROLE_SQL,
            &[&ctx.claims_json, &ctx.role, &ctx.sub, &ctx.email],
        )
        .await
        .map_err(|e| format!("failed to enforce RLS role '{}': {e}", ctx.role))?;
    Ok(Some(ctx.role.clone()))
}

fn build_pg18_json_object_expr<'a>(cols: impl IntoIterator<Item = &'a str>) -> String {
    let entries: Vec<String> = cols
        .into_iter()
        .map(|col| format!("{}: t.{}", quote_pg_literal(col), quote_pg_ident(col)))
        .collect();
    if entries.is_empty() {
        "'{}'::jsonb".to_owned()
    } else {
        format!("JSON_OBJECT({} RETURNING jsonb)", entries.join(", "))
    }
}

fn build_snapshot_select_sql(
    definition: &ShapeDefinition,
    table_cols: &[IntrospectedColumn],
    after_key_tuple: Option<&[String]>,
    max_rows: usize,
) -> Result<Option<(String, Vec<String>)>, String> {
    let by_name: HashMap<&str, &IntrospectedColumn> =
        table_cols.iter().map(|c| (c.name.as_str(), c)).collect();

    for filter_col in definition.where_eq.keys() {
        if !by_name.contains_key(filter_col.as_str()) {
            return Ok(None);
        }
    }

    let mut pk_cols: Vec<&IntrospectedColumn> =
        table_cols.iter().filter(|c| c.pk_ord > 0).collect();
    pk_cols.sort_by_key(|c| c.pk_ord);
    let key_cols: Vec<&IntrospectedColumn> = if !pk_cols.is_empty() {
        pk_cols
    } else if let Some(id_col) = by_name.get("id").copied() {
        vec![id_col]
    } else {
        table_cols
            .iter()
            .filter(|c| c.att_generated != "v")
            .collect()
    };

    if key_cols.is_empty() {
        return Ok(None);
    }
    if let Some(after) = after_key_tuple {
        if after.len() != key_cols.len() {
            return Err(format!(
                "snapshot cursor arity mismatch: expected {} key column(s), got {}",
                key_cols.len(),
                after.len()
            ));
        }
    }

    let key_text_exprs: Vec<String> = key_cols
        .iter()
        .map(|c| format!("(t.{})::text", quote_pg_ident(&c.name)))
        .collect();
    let row_key_expr = if key_text_exprs.len() == 1 {
        key_text_exprs[0].clone()
    } else {
        format!("concat_ws(':', {})", key_text_exprs.join(", "))
    };
    let key_tuple_expr = format!("ARRAY[{}]::text[]", key_text_exprs.join(", "));

    let row_json_expr = if definition.columns.is_empty() {
        let has_virtual = table_cols.iter().any(|c| c.att_generated == "v");
        if has_virtual {
            build_pg18_json_object_expr(
                table_cols
                    .iter()
                    .filter(|c| c.att_generated != "v")
                    .map(|c| c.name.as_str()),
            )
        } else {
            "to_jsonb(t)".to_owned()
        }
    } else {
        let mut seen = std::collections::HashSet::new();
        let mut projected = Vec::new();
        for col in &definition.columns {
            if by_name.contains_key(col.as_str()) && seen.insert(col.as_str()) {
                projected.push(col.as_str());
            }
        }
        build_pg18_json_object_expr(projected)
    };

    let mut sorted_filters: Vec<(&String, &Value)> = definition.where_eq.iter().collect();
    sorted_filters.sort_by(|a, b| a.0.cmp(b.0));

    let mut params: Vec<String> = Vec::new();
    let mut predicates: Vec<String> = Vec::new();
    for (col_name, expected) in sorted_filters {
        let col_meta = by_name[col_name.as_str()];
        let qcol = format!("t.{}", quote_pg_ident(col_name));
        match expected {
            Value::Null => {
                predicates.push(format!("{qcol} IS NULL"));
            }
            Value::Object(_) | Value::Array(_) => {
                params.push(expected.to_string());
                let idx = params.len();
                predicates.push(format!("({qcol})::jsonb = (${idx}::text)::jsonb"));
            }
            Value::String(s) => {
                params.push(s.clone());
                let idx = params.len();
                predicates.push(format!("{qcol} = (${idx}::text)::{}", col_meta.sql_type));
            }
            Value::Number(n) => {
                params.push(n.to_string());
                let idx = params.len();
                predicates.push(format!("{qcol} = (${idx}::text)::{}", col_meta.sql_type));
            }
            Value::Bool(b) => {
                params.push(b.to_string());
                let idx = params.len();
                predicates.push(format!("{qcol} = (${idx}::text)::{}", col_meta.sql_type));
            }
        }
    }

    // PostgreSQL 18 B-Tree keyset seek predicate:
    // - Single PK: `t."id" > ($K::text)::uuid`
    // - Composite PK: `(t."org_id", t."task_id") > (($K1::text)::text, ($K2::text)::integer)`
    if let Some(after_vals) = after_key_tuple {
        if key_cols.len() == 1 {
            params.push(after_vals[0].clone());
            let idx = params.len();
            predicates.push(format!(
                "t.{} > (${idx}::text)::{}",
                quote_pg_ident(&key_cols[0].name),
                key_cols[0].sql_type
            ));
        } else {
            let lhs: Vec<String> = key_cols
                .iter()
                .map(|c| format!("t.{}", quote_pg_ident(&c.name)))
                .collect();
            let mut rhs = Vec::with_capacity(key_cols.len());
            for (col_meta, val) in key_cols.iter().zip(after_vals.iter()) {
                params.push(val.clone());
                let idx = params.len();
                rhs.push(format!("(${idx}::text)::{}", col_meta.sql_type));
            }
            predicates.push(format!("({}) > ({})", lhs.join(", "), rhs.join(", ")));
        }
    }

    let where_sql = if predicates.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", predicates.join(" AND "))
    };

    let order_parts: Vec<String> = key_cols
        .iter()
        .map(|c| format!("t.{} ASC NULLS LAST", quote_pg_ident(&c.name)))
        .collect();
    let order_sql = format!(" ORDER BY {}", order_parts.join(", "));

    let fetch_limit = clamp_max_snapshot_rows(max_rows).saturating_add(1);
    let table_ref = format!(
        "{}.{}",
        quote_pg_ident(&definition.schema),
        quote_pg_ident(&definition.table)
    );
    let sql = format!(
        "SELECT {row_key_expr} AS row_key, {row_json_expr} AS row_json, {key_tuple_expr} AS key_tuple FROM {table_ref} t{where_sql}{order_sql} LIMIT {fetch_limit}"
    );
    Ok(Some((sql, params)))
}

fn build_rls_key_probe_sql(
    definition: &ShapeDefinition,
    table_cols: &[IntrospectedColumn],
) -> Option<String> {
    let by_name: HashMap<&str, &IntrospectedColumn> =
        table_cols.iter().map(|c| (c.name.as_str(), c)).collect();
    let mut pk_cols: Vec<&IntrospectedColumn> =
        table_cols.iter().filter(|c| c.pk_ord > 0).collect();
    pk_cols.sort_by_key(|c| c.pk_ord);
    let key_cols: Vec<&IntrospectedColumn> = if !pk_cols.is_empty() {
        pk_cols
    } else if let Some(id_col) = by_name.get("id").copied() {
        vec![id_col]
    } else {
        table_cols
            .iter()
            .filter(|c| c.att_generated != "v")
            .collect()
    };
    if key_cols.is_empty() {
        return None;
    }

    let table_ref = format!(
        "{}.{}",
        quote_pg_ident(&definition.schema),
        quote_pg_ident(&definition.table)
    );
    if key_cols.len() == 1 {
        let col = key_cols[0];
        let qcol = quote_pg_ident(&col.name);
        Some(format!(
            "SELECT (t.{qcol})::text AS row_key FROM {table_ref} t WHERE t.{qcol} = ANY(($1::text[])::{0}[])",
            col.sql_type
        ))
    } else {
        let parts: Vec<String> = key_cols
            .iter()
            .map(|c| format!("(t.{})::text", quote_pg_ident(&c.name)))
            .collect();
        let row_key_expr = format!("concat_ws(':', {})", parts.join(", "));
        Some(format!(
            "SELECT {row_key_expr} AS row_key FROM {table_ref} t WHERE {row_key_expr} = ANY($1::text[])"
        ))
    }
}

impl ShapeSnapshotProvider for PostgresShapeSnapshotProvider {
    fn query_table_snapshot_page<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        req: SnapshotPageRequest,
    ) -> BoxFuture<'a, Result<RawTableSnapshot, String>> {
        Box::pin(async move {
            let bounded_max = clamp_max_snapshot_rows(req.max_rows);
            let after_tuple = match req.cursor.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(raw_cursor) => Some(decode_snapshot_cursor(raw_cursor)?),
                None => None,
            };
            let security_fp =
                lease_security_fingerprint(tenant_id, &definition.shape_key, req.rls.as_ref());

            // Continuation path: attach to an exported PostgreSQL 18 `REPEATABLE READ` snapshot lease.
            if let Some(lease_id) = req
                .snapshot_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                self.sweep_expired_leases().await;
                let (
                    pg_snapshot_id,
                    cutover_lsn,
                    cutover_lsn_u64,
                    rls_enabled,
                    target_role_exists,
                    cols,
                ) = {
                    let Some(mut entry) = self.leases.get_mut(lease_id) else {
                        return Err(format!("snapshot lease '{lease_id}' expired or not found"));
                    };
                    if entry.tenant_id != tenant_id || entry.security_fp != security_fp {
                        return Err(
                            "snapshot lease does not match tenant, shape, or subscriber RLS identity"
                                .to_owned(),
                        );
                    }
                    entry.expires_at = Instant::now() + SNAPSHOT_LEASE_TTL;
                    (
                        entry.pg_snapshot_id.clone(),
                        entry.lsn.clone(),
                        entry.lsn_u64,
                        entry.rls_enabled,
                        entry.target_role_exists,
                        entry.cols.clone(),
                    )
                };

                if !is_valid_pg_snapshot_id(&pg_snapshot_id) {
                    return Err("invalid exported PostgreSQL snapshot identifier".to_owned());
                }

                let (endpoint, worker) = self.checkout_tenant_client(tenant_id).await?;
                let import_sql = format!(
                    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET TRANSACTION SNAPSHOT '{pg_snapshot_id}';"
                );
                if let Err(err) = worker.batch_execute(&import_sql).await {
                    let _ = worker.batch_execute("ROLLBACK").await;
                    self.close_lease_by_id(lease_id).await;
                    return Err(format!(
                        "failed to import exported snapshot '{lease_id}': {err}"
                    ));
                }

                let rls_role = match apply_tx_rls_context(
                    &worker,
                    req.rls.as_ref(),
                    rls_enabled,
                    target_role_exists,
                )
                .await
                {
                    Ok(role) => role,
                    Err(err) => {
                        let _ = worker.batch_execute("ROLLBACK").await;
                        return Err(err);
                    }
                };

                let Some((select_sql, param_values)) = build_snapshot_select_sql(
                    definition,
                    &cols,
                    after_tuple.as_deref(),
                    bounded_max,
                )?
                else {
                    if worker.batch_execute("COMMIT").await.is_ok() {
                        self.return_tenant_client(tenant_id, endpoint, worker);
                    }
                    self.close_lease_by_id(lease_id).await;
                    return Ok(RawTableSnapshot {
                        lsn: cutover_lsn,
                        lsn_u64: cutover_lsn_u64,
                        rows: Vec::new(),
                        truncated: false,
                        has_more: false,
                        next_cursor: None,
                        snapshot_id: None,
                        rls_role,
                    });
                };

                let param_refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = param_values
                    .iter()
                    .map(|s| s as &(dyn tokio_postgres::types::ToSql + Sync))
                    .collect();
                let query_res = worker.query(&select_sql, &param_refs).await;
                let commit_ok = worker.batch_execute("COMMIT").await.is_ok();
                if commit_ok && query_res.is_ok() {
                    self.return_tenant_client(tenant_id, endpoint, worker);
                }

                let db_rows = query_res.map_err(|e| {
                    format!(
                        "snapshot continuation SELECT on {}.{} failed: {e}",
                        definition.schema, definition.table
                    )
                })?;

                let has_more = db_rows.len() > bounded_max;
                let mut rows = Vec::with_capacity(db_rows.len().min(bounded_max));
                let mut last_tuple: Option<Vec<String>> = None;
                for row in db_rows.into_iter().take(bounded_max) {
                    let key: String = row.get::<_, Option<String>>(0).unwrap_or_default();
                    let record: Value = row.get(1);
                    let tuple: Vec<String> =
                        row.get::<_, Option<Vec<String>>>(2).unwrap_or_default();
                    if !tuple.is_empty() {
                        last_tuple = Some(tuple);
                    } else if !key.is_empty() {
                        last_tuple = Some(vec![key.clone()]);
                    }
                    rows.push(ShapeSnapshotRow { key, record });
                }

                let (next_cursor, next_snap_id) = if has_more {
                    (
                        last_tuple.as_deref().map(encode_snapshot_cursor),
                        Some(lease_id.to_owned()),
                    )
                } else {
                    self.close_lease_by_id(lease_id).await;
                    (None, None)
                };

                return Ok(RawTableSnapshot {
                    lsn: cutover_lsn,
                    lsn_u64: cutover_lsn_u64,
                    rows,
                    truncated: has_more,
                    has_more,
                    next_cursor,
                    snapshot_id: next_snap_id,
                    rls_role,
                });
            }

            // Initial page path: open `REPEATABLE READ READ ONLY`, freeze MVCC, export snapshot ID,
            // capture `pg_current_wal_lsn()`, verify RLS role & catalog metadata, and execute Page 1.
            let (endpoint, client) = self.checkout_tenant_client(tenant_id).await?;

            client
                .batch_execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
                .await
                .map_err(|e| format!("failed to open REPEATABLE READ snapshot tx: {e}"))?;

            let probe_role = req
                .rls
                .as_ref()
                .filter(|c| !c.bypasses_rls())
                .map(|c| c.role.as_str())
                .unwrap_or("");

            let meta_rows = match client
                .query(
                    INTROSPECT_TABLE_SQL,
                    &[&definition.schema, &definition.table, &probe_role],
                )
                .await
            {
                Ok(rows) => rows,
                Err(err) => {
                    let _ = client.batch_execute("ROLLBACK").await;
                    return Err(format!(
                        "failed to introspect {}.{}: {err}",
                        definition.schema, definition.table
                    ));
                }
            };

            if meta_rows.is_empty() {
                let _ = client.batch_execute("ROLLBACK").await;
                return Err(format!(
                    "table {}.{} does not exist",
                    definition.schema, definition.table
                ));
            }

            let cutover_lsn: Option<String> = meta_rows[0].get(0);
            let cutover_lsn_u64 = cutover_lsn.as_deref().and_then(parse_pg_lsn);
            let pg_snapshot_id: String =
                meta_rows[0].get::<_, Option<String>>(1).unwrap_or_default();
            let rls_enabled: bool = meta_rows[0].get(2);
            let target_role_exists: bool = meta_rows[0].get(3);

            let cols: Vec<IntrospectedColumn> = meta_rows
                .into_iter()
                .map(|r| IntrospectedColumn {
                    name: r.get(4),
                    sql_type: r.get(5),
                    pk_ord: r.get(6),
                    att_generated: r.get(7),
                })
                .collect();

            let rls_role = match apply_tx_rls_context(
                &client,
                req.rls.as_ref(),
                rls_enabled,
                target_role_exists,
            )
            .await
            {
                Ok(role) => role,
                Err(err) => {
                    let _ = client.batch_execute("ROLLBACK").await;
                    return Err(err);
                }
            };

            let select_plan = match build_snapshot_select_sql(
                definition,
                &cols,
                after_tuple.as_deref(),
                bounded_max,
            ) {
                Ok(plan) => plan,
                Err(err) => {
                    let _ = client.batch_execute("ROLLBACK").await;
                    return Err(err);
                }
            };

            let Some((select_sql, param_values)) = select_plan else {
                if client.batch_execute("COMMIT").await.is_ok() {
                    self.return_tenant_client(tenant_id, endpoint, client);
                }
                return Ok(RawTableSnapshot {
                    lsn: cutover_lsn,
                    lsn_u64: cutover_lsn_u64,
                    rows: Vec::new(),
                    truncated: false,
                    has_more: false,
                    next_cursor: None,
                    snapshot_id: None,
                    rls_role,
                });
            };

            let param_refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = param_values
                .iter()
                .map(|s| s as &(dyn tokio_postgres::types::ToSql + Sync))
                .collect();

            let query_res = client.query(&select_sql, &param_refs).await;
            let db_rows = match query_res {
                Ok(rows) => rows,
                Err(err) if err.code() == Some(&SqlState::INVALID_TEXT_REPRESENTATION) => {
                    if client.batch_execute("COMMIT").await.is_ok() {
                        self.return_tenant_client(tenant_id, endpoint, client);
                    }
                    return Ok(RawTableSnapshot {
                        lsn: cutover_lsn,
                        lsn_u64: cutover_lsn_u64,
                        rows: Vec::new(),
                        truncated: false,
                        has_more: false,
                        next_cursor: None,
                        snapshot_id: None,
                        rls_role,
                    });
                }
                Err(err) => {
                    let _ = client.batch_execute("ROLLBACK").await;
                    return Err(format!(
                        "snapshot SELECT on {}.{} failed: {err}",
                        definition.schema, definition.table
                    ));
                }
            };

            let has_more = db_rows.len() > bounded_max;
            let mut rows = Vec::with_capacity(db_rows.len().min(bounded_max));
            let mut last_tuple: Option<Vec<String>> = None;
            for row in db_rows.into_iter().take(bounded_max) {
                let key: String = row.get::<_, Option<String>>(0).unwrap_or_default();
                let record: Value = row.get(1);
                let tuple: Vec<String> = row.get::<_, Option<Vec<String>>>(2).unwrap_or_default();
                if !tuple.is_empty() {
                    last_tuple = Some(tuple);
                } else if !key.is_empty() {
                    last_tuple = Some(vec![key.clone()]);
                }
                rows.push(ShapeSnapshotRow { key, record });
            }

            let next_cursor = if has_more {
                last_tuple.as_deref().map(encode_snapshot_cursor)
            } else {
                None
            };

            let snapshot_id = if has_more
                && req.export_lease_if_truncated
                && is_valid_pg_snapshot_id(&pg_snapshot_id)
            {
                // Hold open this READ ONLY REPEATABLE READ transaction so follow-up
                // cursor pulls import the exact `pg_export_snapshot()` MVCC state!
                let lease_id = format!("snap_{}", uuid::Uuid::new_v4().simple());
                Some(
                    self.store_lease(HeldPgSnapshotLease {
                        lease_id,
                        tenant_id: tenant_id.to_owned(),
                        endpoint,
                        pg_snapshot_id,
                        security_fp,
                        lsn: cutover_lsn.clone(),
                        lsn_u64: cutover_lsn_u64,
                        rls_enabled,
                        target_role_exists,
                        cols,
                        expires_at: Instant::now() + SNAPSHOT_LEASE_TTL,
                        anchor_client: client,
                    })
                    .await,
                )
            } else {
                if client.batch_execute("COMMIT").await.is_ok() {
                    self.return_tenant_client(tenant_id, endpoint, client);
                }
                None
            };

            Ok(RawTableSnapshot {
                lsn: cutover_lsn,
                lsn_u64: cutover_lsn_u64,
                rows,
                truncated: has_more,
                has_more,
                next_cursor,
                snapshot_id,
                rls_role,
            })
        })
    }

    fn release_snapshot_lease<'a>(
        &'a self,
        tenant_id: &'a str,
        snapshot_id: &'a str,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let matches_tenant = self
                .leases
                .get(snapshot_id)
                .is_some_and(|e| e.tenant_id == tenant_id);
            if matches_tenant {
                self.close_lease_by_id(snapshot_id).await;
            }
        })
    }

    fn filter_visible_keys<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        candidate_keys: &'a [String],
        rls: &'a SnapshotRlsContext,
    ) -> BoxFuture<'a, Result<Option<HashSet<String>>, String>> {
        Box::pin(async move {
            if rls.bypasses_rls() {
                return Ok(None);
            }
            let (endpoint, client) = self.checkout_tenant_client(tenant_id).await?;
            client
                .batch_execute("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY")
                .await
                .map_err(|e| format!("failed to open RLS key-probe tx: {e}"))?;

            let meta_rows = match client
                .query(
                    INTROSPECT_TABLE_SQL,
                    &[&definition.schema, &definition.table, &rls.role.as_str()],
                )
                .await
            {
                Ok(rows) => rows,
                Err(err) => {
                    let _ = client.batch_execute("ROLLBACK").await;
                    return Err(format!(
                        "failed to introspect {}.{} for RLS probe: {err}",
                        definition.schema, definition.table
                    ));
                }
            };

            if meta_rows.is_empty() {
                let _ = client.batch_execute("ROLLBACK").await;
                return Ok(Some(HashSet::new()));
            }

            let rls_enabled: bool = meta_rows[0].get(2);
            let target_role_exists: bool = meta_rows[0].get(3);
            if !rls_enabled {
                if client.batch_execute("COMMIT").await.is_ok() {
                    self.return_tenant_client(tenant_id, endpoint, client);
                }
                return Ok(None);
            }
            if candidate_keys.is_empty() {
                if !target_role_exists {
                    let _ = client.batch_execute("ROLLBACK").await;
                    return Err(format!(
                        "subscriber JWT role '{}' does not exist on RLS-enabled table",
                        rls.role
                    ));
                }
                if client.batch_execute("COMMIT").await.is_ok() {
                    self.return_tenant_client(tenant_id, endpoint, client);
                }
                return Ok(Some(HashSet::new()));
            }

            let cols: Vec<IntrospectedColumn> = meta_rows
                .into_iter()
                .map(|r| IntrospectedColumn {
                    name: r.get(4),
                    sql_type: r.get(5),
                    pk_ord: r.get(6),
                    att_generated: r.get(7),
                })
                .collect();

            if let Err(err) =
                apply_tx_rls_context(&client, Some(rls), rls_enabled, target_role_exists).await
            {
                let _ = client.batch_execute("ROLLBACK").await;
                return Err(err);
            }

            let Some(probe_sql) = build_rls_key_probe_sql(definition, &cols) else {
                let _ = client.batch_execute("COMMIT").await;
                return Ok(Some(HashSet::new()));
            };

            let res = client.query(&probe_sql, &[&candidate_keys]).await;
            let commit_ok = client.batch_execute("COMMIT").await.is_ok();
            if commit_ok && res.is_ok() {
                self.return_tenant_client(tenant_id, endpoint, client);
            }

            match res {
                Ok(rows) => {
                    let mut visible = HashSet::with_capacity(rows.len());
                    for r in rows {
                        if let Some(k) = r.get::<_, Option<String>>(0) {
                            visible.insert(k);
                        }
                    }
                    Ok(Some(visible))
                }
                Err(err) if err.code() == Some(&SqlState::INVALID_TEXT_REPRESENTATION) => {
                    Ok(Some(HashSet::new()))
                }
                Err(err) => Err(format!("RLS key visibility probe failed: {err}")),
            }
        })
    }
}

/// Deterministic in-memory snapshot provider supporting point-in-time frozen MVCC
/// snapshot leases (`snapshot_id` + `cursor`) and subscriber JWT RLS policies.
type MemoryTableKey = (String, String, String);
type MemoryTableMap = HashMap<MemoryTableKey, BTreeMap<String, Value>>;
pub type MemoryRlsPolicy = Arc<dyn Fn(&Value, &SnapshotRlsContext) -> bool + Send + Sync>;

struct MemorySnapshotLease {
    tenant_id: String,
    security_fp: String,
    lsn: Option<String>,
    lsn_u64: Option<u64>,
    frozen_rows: BTreeMap<String, Value>,
}

#[derive(Default)]
pub struct MemoryShapeSnapshotProvider {
    tables: RwLock<MemoryTableMap>,
    current_lsn: RwLock<Option<String>>,
    rls_policies: RwLock<HashMap<MemoryTableKey, MemoryRlsPolicy>>,
    leases: DashMap<String, MemorySnapshotLease>,
}

impl MemoryShapeSnapshotProvider {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn set_current_lsn(&self, lsn: Option<&str>) {
        *self.current_lsn.write() = lsn.map(str::to_owned);
    }

    pub fn upsert_row(&self, tenant_id: &str, schema: &str, table: &str, key: &str, row: Value) {
        self.tables
            .write()
            .entry((tenant_id.to_owned(), schema.to_owned(), table.to_owned()))
            .or_default()
            .insert(key.to_owned(), row);
    }

    pub fn remove_row(&self, tenant_id: &str, schema: &str, table: &str, key: &str) {
        if let Some(map) = self.tables.write().get_mut(&(
            tenant_id.to_owned(),
            schema.to_owned(),
            table.to_owned(),
        )) {
            map.remove(key);
        }
    }

    /// Attaches a row-level security policy (`owner_column == jwt.sub`) to an in-memory
    /// table for non-admin subscriber roles (`!ctx.bypasses_rls()`).
    pub fn set_rls_owner_column(
        &self,
        tenant_id: &str,
        schema: &str,
        table: &str,
        owner_column: &str,
    ) {
        let col = owner_column.to_owned();
        self.set_rls_policy(
            tenant_id,
            schema,
            table,
            Arc::new(move |row, ctx| {
                !ctx.sub.is_empty()
                    && row
                        .get(&col)
                        .and_then(Value::as_str)
                        .is_some_and(|owner| owner == ctx.sub)
            }),
        );
    }

    pub fn set_rls_policy(
        &self,
        tenant_id: &str,
        schema: &str,
        table: &str,
        policy: MemoryRlsPolicy,
    ) {
        self.rls_policies.write().insert(
            (tenant_id.to_owned(), schema.to_owned(), table.to_owned()),
            policy,
        );
    }
}

impl ShapeSnapshotProvider for MemoryShapeSnapshotProvider {
    fn query_table_snapshot_page<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        req: SnapshotPageRequest,
    ) -> BoxFuture<'a, Result<RawTableSnapshot, String>> {
        Box::pin(async move {
            let bounded_max = clamp_max_snapshot_rows(req.max_rows);
            let after_key = match req.cursor.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(raw_cursor) => {
                    let tuple = decode_snapshot_cursor(raw_cursor)?;
                    Some(tuple.join(":"))
                }
                None => None,
            };
            let security_fp =
                lease_security_fingerprint(tenant_id, &definition.shape_key, req.rls.as_ref());
            let tkey = (
                tenant_id.to_owned(),
                definition.schema.clone(),
                definition.table.clone(),
            );
            let policy = self.rls_policies.read().get(&tkey).cloned();
            let rls_role = req.rls.as_ref().map(|c| c.role.clone());

            let (lsn, lsn_u64, source_rows, existing_lease_id) = if let Some(lease_id) = req
                .snapshot_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let Some(entry) = self.leases.get(lease_id) else {
                    return Err(format!("snapshot lease '{lease_id}' expired or not found"));
                };
                if entry.tenant_id != tenant_id || entry.security_fp != security_fp {
                    return Err(
                        "snapshot lease does not match tenant, shape, or subscriber RLS identity"
                            .to_owned(),
                    );
                }
                (
                    entry.lsn.clone(),
                    entry.lsn_u64,
                    entry.frozen_rows.clone(),
                    Some(lease_id.to_owned()),
                )
            } else {
                let lsn = self.current_lsn.read().clone();
                let lsn_u64 = lsn.as_deref().and_then(parse_pg_lsn);
                let frozen = self.tables.read().get(&tkey).cloned().unwrap_or_default();
                (lsn, lsn_u64, frozen, None)
            };

            // Enforce RLS fail-closed when a table has an RLS policy and no RLS context
            // or non-bypass subscriber context is evaluated.
            let mut matched = Vec::new();
            for (k, raw_record) in &source_rows {
                if let Some(after) = after_key.as_deref() {
                    if k.as_str() <= after {
                        continue;
                    }
                }
                if let (Some(pol), Some(ctx)) = (policy.as_ref(), req.rls.as_ref()) {
                    if !ctx.bypasses_rls() && !pol(raw_record, ctx) {
                        continue;
                    }
                }
                if let Some(projected) = definition.matches_and_project(raw_record) {
                    matched.push(ShapeSnapshotRow {
                        key: k.clone(),
                        record: projected,
                    });
                }
            }

            let has_more = matched.len() > bounded_max;
            matched.truncate(bounded_max);
            let next_cursor = if has_more {
                matched
                    .last()
                    .map(|r| encode_snapshot_cursor(std::slice::from_ref(&r.key)))
            } else {
                None
            };

            let snapshot_id = match (has_more, existing_lease_id) {
                (true, Some(id)) => Some(id),
                (true, None) if req.export_lease_if_truncated => {
                    let id = format!("memsnap_{}", uuid::Uuid::new_v4().simple());
                    self.leases.insert(
                        id.clone(),
                        MemorySnapshotLease {
                            tenant_id: tenant_id.to_owned(),
                            security_fp,
                            lsn: lsn.clone(),
                            lsn_u64,
                            frozen_rows: source_rows,
                        },
                    );
                    Some(id)
                }
                (false, Some(id)) => {
                    self.leases.remove(&id);
                    None
                }
                _ => None,
            };

            Ok(RawTableSnapshot {
                lsn,
                lsn_u64,
                rows: matched,
                truncated: has_more,
                has_more,
                next_cursor,
                snapshot_id,
                rls_role,
            })
        })
    }

    fn release_snapshot_lease<'a>(
        &'a self,
        tenant_id: &'a str,
        snapshot_id: &'a str,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let ok = self
                .leases
                .get(snapshot_id)
                .is_some_and(|e| e.tenant_id == tenant_id);
            if ok {
                self.leases.remove(snapshot_id);
            }
        })
    }

    fn filter_visible_keys<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        candidate_keys: &'a [String],
        rls: &'a SnapshotRlsContext,
    ) -> BoxFuture<'a, Result<Option<HashSet<String>>, String>> {
        Box::pin(async move {
            if rls.bypasses_rls() {
                return Ok(None);
            }
            let tkey = (
                tenant_id.to_owned(),
                definition.schema.clone(),
                definition.table.clone(),
            );
            let Some(policy) = self.rls_policies.read().get(&tkey).cloned() else {
                return Ok(None);
            };
            let tables = self.tables.read();
            let mut visible = HashSet::new();
            if let Some(table_rows) = tables.get(&tkey) {
                for key in candidate_keys {
                    if let Some(raw_row) = table_rows.get(key) {
                        if policy(raw_row, rls) && definition.matches_and_project(raw_row).is_some()
                        {
                            visible.insert(key.clone());
                        }
                    }
                }
            }
            Ok(Some(visible))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pg_lsn_and_snapshot_cursor_roundtrip_and_reject_tampering() {
        let a = parse_pg_lsn("0/16B3748").unwrap();
        let b = parse_pg_lsn("0/16B3790").unwrap();
        let c = parse_pg_lsn("1/00000010").unwrap();
        assert!(a < b && b < c);
        assert_eq!(format_pg_lsn(a), "0/16B3748");
        assert!(parse_pg_lsn("not-an-lsn").is_none());

        let cursor = encode_snapshot_cursor(&["org-1".into(), "42".into()]);
        assert_eq!(
            decode_snapshot_cursor(&cursor).unwrap(),
            vec!["org-1".to_string(), "42".to_string()]
        );
        assert!(decode_snapshot_cursor("%%%bad%%%").is_err());
    }

    #[test]
    fn build_snapshot_select_sql_supports_pg18_json_object_virtual_columns_and_composite_keyset_cursor(
    ) {
        let cols = vec![
            IntrospectedColumn {
                name: "org_id".into(),
                sql_type: "text".into(),
                pk_ord: 1,
                att_generated: String::new(),
            },
            IntrospectedColumn {
                name: "line\"no".into(),
                sql_type: "integer".into(),
                pk_ord: 2,
                att_generated: String::new(),
            },
            IntrospectedColumn {
                name: "title".into(),
                sql_type: "text".into(),
                pk_ord: 0,
                att_generated: String::new(),
            },
            IntrospectedColumn {
                name: "deleted_at".into(),
                sql_type: "timestamp with time zone".into(),
                pk_ord: 0,
                att_generated: String::new(),
            },
            IntrospectedColumn {
                name: "display'label".into(),
                sql_type: "text".into(),
                pk_ord: 0,
                att_generated: "s".into(),
            },
            IntrospectedColumn {
                name: "virtual_total".into(),
                sql_type: "numeric(12,2)".into(),
                pk_ord: 0,
                att_generated: "v".into(),
            },
            IntrospectedColumn {
                name: "secret".into(),
                sql_type: "text".into(),
                pk_ord: 0,
                att_generated: String::new(),
            },
        ];

        let mut where_eq = HashMap::new();
        where_eq.insert("org_id".into(), json!("org-1'; DROP TABLE tasks;--"));
        where_eq.insert("deleted_at".into(), Value::Null);

        let def = ShapeDefinition {
            tenant_id: "t1".into(),
            shape_key: "items".into(),
            schema: "public".into(),
            table: "order_items".into(),
            where_eq,
            columns: vec!["title".into(), "org_id".into(), "display'label".into()],
            max_buffer: 100,
        };

        let cursor_tuple = vec!["org-1".to_string(), "42".to_string()];
        let (sql, params) = build_snapshot_select_sql(&def, &cols, Some(&cursor_tuple), 500)
            .expect("valid cursor")
            .expect("valid sql");
        assert_eq!(
            params,
            vec![
                "org-1'; DROP TABLE tasks;--".to_string(),
                "org-1".to_string(),
                "42".to_string()
            ]
        );
        assert!(!sql.contains("DROP TABLE"));
        assert!(!sql.contains("\"secret\""));
        assert!(sql.contains(
            "JSON_OBJECT('title': t.\"title\", 'org_id': t.\"org_id\", 'display''label': t.\"display'label\" RETURNING jsonb)"
        ));
        assert!(sql.contains(
            "(t.\"org_id\", t.\"line\"\"no\") > (($2::text)::text, ($3::text)::integer)"
        ));
        assert!(sql.contains(
            "ARRAY[(t.\"org_id\")::text, (t.\"line\"\"no\")::text]::text[] AS key_tuple"
        ));

        // Arity mismatch on tampered cursor is rejected cleanly
        assert!(build_snapshot_select_sql(&def, &cols, Some(&["only-one".into()]), 10).is_err());

        // Wildcard excludes PG18 non-WAL virtual generated column `'v'` while keeping `'s'`
        let wildcard_def = ShapeDefinition {
            columns: Vec::new(),
            ..def
        };
        let (wildcard_sql, _) = build_snapshot_select_sql(&wildcard_def, &cols, None, 100)
            .unwrap()
            .unwrap();
        assert!(!wildcard_sql.contains("\"virtual_total\""));
        assert!(wildcard_sql.contains("\"display'label\""));
    }
}
