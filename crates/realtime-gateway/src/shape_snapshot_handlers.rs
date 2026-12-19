//! HTTP & WebSocket handlers and WAL LSN <-> Shape `offset` alignment for
//! PostgreSQL 18+ consistent Shape table snapshots, multi-chunk streaming,
//! and subscriber JWT Row-Level Security isolation.

use crate::server::AppState;
use crate::shape_snapshot::{
    RawTableSnapshot, ShapeSnapshotPayload, ShapeSnapshotProvider, SnapshotPageRequest,
    SnapshotPreference, SnapshotRlsContext,
};
use crate::shape_store::canonical_shape_key;
use crate::shape_stream::{
    ShapeChangeEvent, ShapePullResponse, ShapeSlot, ShapeSlotState, ShapeStreamHub,
};
use axum::{
    extract::{
        ws::{Message, WebSocket},
        Path, Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tracing::debug;

pub(crate) const SUBSCRIBER_JWT_HEADER: &str = "x-subscriber-jwt";

pub(crate) fn align_raw_snapshot_with_slot(
    slot: &Arc<ShapeSlot>,
    pre_snapshot_offset: u64,
    raw: RawTableSnapshot,
    mode: &str,
    chunk_index: usize,
) -> (ShapeSnapshotPayload, Vec<ShapeChangeEvent>, u64, u64) {
    let mut state = slot.inner.write();
    let is_post = |ev: &ShapeChangeEvent, lsns: &BTreeMap<u64, u64>| -> bool {
        match (raw.lsn_u64, lsns.get(&ev.offset).copied()) {
            (Some(snap_lsn), Some(ev_lsn)) => ev_lsn > snap_lsn,
            _ => ev.offset > pre_snapshot_offset,
        }
    };

    let post_events: Vec<ShapeChangeEvent> = state
        .buffer
        .iter()
        .filter(|ev| is_post(ev, &state.offset_lsns))
        .cloned()
        .collect();

    for snap_row in &raw.rows {
        if !snap_row.key.is_empty() {
            state.known_keys.insert(snap_row.key.clone());
        }
    }
    for ev in &post_events {
        ShapeSlotState::apply_key_membership(&mut state.known_keys, &ev.op, &ev.key);
    }

    let snapshot_offset = match post_events.first() {
        Some(first_post) => first_post.offset.saturating_sub(1),
        None => state.next_offset,
    };
    let min_retained_offset = state
        .buffer
        .front()
        .map(|e| e.offset)
        .unwrap_or(state.next_offset);
    let next_offset = state.next_offset;

    let payload = ShapeSnapshotPayload {
        mode: mode.to_owned(),
        offset: snapshot_offset,
        lsn: raw.lsn,
        row_count: raw.rows.len(),
        truncated: raw.truncated,
        chunk_index,
        has_more: raw.has_more,
        next_cursor: raw.next_cursor,
        snapshot_id: raw.snapshot_id,
        rls_role: raw.rls_role,
        rows: raw.rows,
    };
    (payload, post_events, next_offset, min_retained_offset)
}

/// Filters a batch of incremental `ShapeChangeEvent`s against a subscriber's
/// `SnapshotRlsContext` using `ShapeSnapshotProvider::filter_visible_keys`:
/// - `Ok(None)` (RLS disabled on table or `rls.bypasses_rls()`): zero-overhead pass-through.
/// - `Ok(Some(allowed_keys))`:
///   - Upserts (`insert` / `update` / `upsert`): delivered if `key` is in `allowed_keys`
///     (recording `key` in `visible_keys`); if `key` is NOT in `allowed_keys` AND was
///     previously in `visible_keys`, emits a synthetic `op = "delete"` eviction (`record: {}`)
///     so ownership/ACL revocation purges the subscriber's stale local cache immediately!
///   - Deletes (`delete`): when `seeded_from_snapshot` is true, delivered (with `record: {}`)
///     strictly if `visible_keys` contained `key`; otherwise delivered stripped to `record: {}`.
async fn filter_deltas_for_subscriber_rls(
    provider: Option<&Arc<dyn ShapeSnapshotProvider>>,
    tenant_id: &str,
    definition: &crate::shape_stream::ShapeDefinition,
    events: Vec<ShapeChangeEvent>,
    rls: Option<&SnapshotRlsContext>,
    mut visible_keys: Option<&mut HashSet<String>>,
    seeded_from_snapshot: bool,
) -> Result<Vec<ShapeChangeEvent>, String> {
    if events.is_empty() {
        return Ok(events);
    }
    let (Some(provider), Some(rls_ctx)) = (provider, rls) else {
        return Ok(events);
    };
    if rls_ctx.bypasses_rls() {
        return Ok(events);
    }

    let mut candidate_keys: Vec<String> = Vec::new();
    for ev in &events {
        if !ev.op.eq_ignore_ascii_case("delete")
            && !ev.key.is_empty()
            && !candidate_keys.contains(&ev.key)
        {
            candidate_keys.push(ev.key.clone());
        }
    }

    // Probe table RLS status + visible candidate keys in one batched read-only query.
    let allowed_opt = provider
        .filter_visible_keys(tenant_id, definition, &candidate_keys, rls_ctx)
        .await?;
    let Some(allowed_keys) = allowed_opt else {
        // Table does not have RLS enabled (`relrowsecurity = false`).
        return Ok(events);
    };

    let mut filtered = Vec::with_capacity(events.len());
    for mut ev in events {
        if ev.op.eq_ignore_ascii_case("delete") {
            let should_emit = match visible_keys.as_deref_mut() {
                Some(vset) if seeded_from_snapshot => vset.remove(&ev.key),
                Some(vset) => {
                    vset.remove(&ev.key);
                    true
                }
                None => true,
            };
            if should_emit {
                // Strip non-PK columns on RLS-enabled DELETEs so `REPLICA IDENTITY FULL`
                // payloads never leak confidential columns across subscribers.
                ev.record = json!({});
                filtered.push(ev);
            }
        } else if allowed_keys.contains(&ev.key) {
            if let Some(vset) = visible_keys.as_deref_mut() {
                vset.insert(ev.key.clone());
            }
            filtered.push(ev);
        } else {
            let was_tracked = visible_keys
                .as_deref_mut()
                .is_some_and(|vset| vset.remove(&ev.key));
            let may_be_cached_offline =
                !seeded_from_snapshot && !ev.op.eq_ignore_ascii_case("insert");
            if was_tracked || may_be_cached_offline {
                // Row previously belonged to this subscriber (or may reside in a resumed
                // persistent client cache) and an UPDATE moved it outside their RLS policy
                // -> emit synthetic delete eviction!
                filtered.push(ShapeChangeEvent {
                    offset: ev.offset,
                    op: "delete".to_owned(),
                    key: ev.key,
                    record: json!({}),
                    ts_ms: ev.ts_ms,
                });
            }
        }
    }
    Ok(filtered)
}

fn seed_slot_known_keys(slot: &Arc<ShapeSlot>, raw: &RawTableSnapshot) {
    let mut state = slot.inner.write();
    for snap_row in &raw.rows {
        if !snap_row.key.is_empty() {
            state.known_keys.insert(snap_row.key.clone());
        }
    }
}

/// Resolves an optional subscriber JWT forwarded on control-plane HTTP snapshot/pull
/// routes (`X-Subscriber-Jwt` header or `?subscriber_jwt=<token>`).
///
/// Fails closed (`Err(StatusCode::UNAUTHORIZED)`) if a subscriber token is provided
/// and cannot be verified against the tenant's JWT secret / JWKS.
pub(crate) fn resolve_optional_subscriber_rls(
    state: &AppState,
    tenant_id: &str,
    headers: &HeaderMap,
    query_jwt: Option<&str>,
) -> Result<Option<SnapshotRlsContext>, StatusCode> {
    let header_tok = headers
        .get(SUBSCRIBER_JWT_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.strip_prefix("Bearer ").unwrap_or(s).trim())
        .filter(|s| !s.is_empty());
    let candidate = query_jwt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(header_tok);
    let Some(token) = candidate else {
        return Ok(None);
    };
    let Some(tenant) = state.registry.resolve_tenant(tenant_id) else {
        return Err(StatusCode::UNAUTHORIZED);
    };
    let Some(claims) = state.registry.verify_jwt_payload_for_tenant(token, &tenant) else {
        return Err(StatusCode::UNAUTHORIZED);
    };
    Ok(Some(SnapshotRlsContext::from_verified_claims(claims)))
}

impl ShapeStreamHub {
    pub fn set_snapshot_provider(&self, provider: Arc<dyn ShapeSnapshotProvider>) {
        *self.snapshot_provider.write() = Some(provider);
    }

    pub fn has_snapshot_provider(&self) -> bool {
        self.snapshot_provider.read().is_some()
    }

    pub fn snapshots_total(&self) -> u64 {
        self.snapshots_total.load(Ordering::Relaxed)
    }

    pub(crate) fn snapshot_provider(&self) -> Option<Arc<dyn ShapeSnapshotProvider>> {
        self.snapshot_provider.read().clone()
    }

    pub(crate) fn record_snapshot_served(&self) {
        self.snapshots_total.fetch_add(1, Ordering::Relaxed);
        metrics::counter!("supacloud_realtime_shape_snapshots_total").increment(1);
    }

    pub(crate) async fn find_existing_slot(
        self: &Arc<Self>,
        tenant_id: &str,
        shape_key: &str,
    ) -> Option<Arc<ShapeSlot>> {
        let skey = canonical_shape_key(shape_key);
        if self
            .shapes
            .contains_key(&(tenant_id.to_owned(), skey.clone()))
        {
            let slot = self.ensure_hydrated(tenant_id, &skey).await;
            let exists = {
                let st = slot.inner.read();
                st.has_data || st.definition_explicit || st.next_offset > 0
            };
            if exists {
                return Some(slot);
            }
        }
        if let Some(store) = self.store() {
            if let Ok(Some(_)) = store.load_stream(tenant_id, &skey).await {
                return Some(self.ensure_hydrated(tenant_id, &skey).await);
            }
        }
        None
    }
}

#[derive(Debug, Deserialize)]
pub struct SnapshotShapeQuery {
    pub limit: Option<usize>,
    pub cursor: Option<String>,
    pub snapshot_id: Option<String>,
    pub subscriber_jwt: Option<String>,
    #[serde(default)]
    pub chunk_index: usize,
}

/// Dedicated `GET /api/tenants/{id}/shapes/{shape}/snapshot` endpoint supporting:
/// - LSN-aligned consistent initial snapshot (`cursor = None`, `snapshot_id = None`)
/// - Multi-page keyset continuation over the same exported `REPEATABLE READ` MVCC
///   snapshot (`?cursor=<token>&snapshot_id=<lease_id>&limit=<page_size>`)
/// - Optional subscriber JWT RLS isolation (`X-Subscriber-Jwt` or `?subscriber_jwt=`).
pub async fn api_snapshot_shape(
    State(state): State<AppState>,
    Path((tenant_id, shape_key)): Path<(String, String)>,
    Query(query): Query<SnapshotShapeQuery>,
    headers: HeaderMap,
) -> Response {
    let rls = match resolve_optional_subscriber_rls(
        &state,
        &tenant_id,
        &headers,
        query.subscriber_jwt.as_deref(),
    ) {
        Ok(ctx) => ctx,
        Err(code) => {
            return (
                code,
                Json(json!({ "error": "Invalid subscriber JWT for RLS snapshot" })),
            )
                .into_response();
        }
    };

    let Some(provider) = state.shape_hub.snapshot_provider() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "Shape snapshot provider is not configured" })),
        )
            .into_response();
    };

    state.pg_manager.sync_if_ready(&tenant_id).await;
    let Some(slot) = state
        .shape_hub
        .find_existing_slot(&tenant_id, &shape_key)
        .await
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Shape stream not found" })),
        )
            .into_response();
    };

    let (definition, pre_offset) = {
        let st = slot.inner.read();
        (st.definition.clone(), st.next_offset)
    };
    let max_rows = query
        .limit
        .unwrap_or_else(|| state.shape_hub.max_snapshot_rows());

    let raw = match provider
        .query_table_snapshot_page(
            &tenant_id,
            &definition,
            SnapshotPageRequest {
                max_rows,
                cursor: query.cursor.clone(),
                snapshot_id: query.snapshot_id.clone(),
                rls: rls.clone(),
                export_lease_if_truncated: true,
            },
        )
        .await
    {
        Ok(raw) => raw,
        Err(err) => {
            let status = if err.contains("cursor") || err.contains("snapshot lease") {
                StatusCode::BAD_REQUEST
            } else if err.contains("RLS") || err.contains("role") {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::BAD_GATEWAY
            };
            return (status, Json(json!({ "error": err }))).into_response();
        }
    };

    state.pg_manager.sync_if_ready(&tenant_id).await;

    let rls_for_post = rls.clone();
    let (snapshot, mut post_changes, next_offset, min_retained_offset) =
        align_raw_snapshot_with_slot(&slot, pre_offset, raw, "initial", query.chunk_index);
    let is_single_page = query.cursor.is_none() && query.snapshot_id.is_none();
    if !snapshot.has_more && rls_for_post.is_some() {
        let mut seeded: HashSet<String> = snapshot.rows.iter().map(|r| r.key.clone()).collect();
        post_changes = filter_deltas_for_subscriber_rls(
            Some(&provider),
            &tenant_id,
            &definition,
            post_changes,
            rls_for_post.as_ref(),
            Some(&mut seeded),
            is_single_page,
        )
        .await
        .unwrap_or_default();
    }
    state.shape_hub.record_snapshot_served();
    if slot.active_subscribers.load(Ordering::Acquire) == 0 {
        state
            .shape_hub
            .schedule_idle_eviction(&tenant_id, &definition.shape_key, &slot);
    }

    Json(json!({
        "shape_key": definition.shape_key,
        "next_offset": next_offset,
        "min_retained_offset": min_retained_offset,
        "up_to_date": !snapshot.has_more,
        "snapshot": snapshot,
        "changes": if snapshot.has_more { Vec::new() } else { post_changes },
    }))
    .into_response()
}

#[derive(Debug, Clone)]
pub(crate) struct PullAlignedOptions {
    pub since_offset: u64,
    pub limit: usize,
    pub pref: SnapshotPreference,
    pub snapshot_limit: Option<usize>,
    pub snapshot_cursor: Option<String>,
    pub snapshot_id: Option<String>,
    pub rls: Option<SnapshotRlsContext>,
}

/// Executes an HTTP `/pull` with automatic initial (`offset == 0`), expired cursor
/// recovery (`must_refetch == true`), or continuation cursor (`snapshot_cursor` +
/// `snapshot_id`) consistent table snapshot + WAL LSN alignment + optional RLS.
pub(crate) async fn pull_shape_aligned(
    state: &AppState,
    tenant_id: &str,
    shape_key: &str,
    opts: PullAlignedOptions,
) -> Result<ShapePullResponse, (StatusCode, String)> {
    state.pg_manager.sync_if_ready(tenant_id).await;
    let base = state
        .shape_hub
        .pull_persisted(tenant_id, shape_key, opts.since_offset, opts.limit)
        .await;

    let Some(provider) = state.shape_hub.snapshot_provider() else {
        return Ok(base);
    };
    let filter_base_if_rls = |mut resp: ShapePullResponse,
                              prov: Arc<dyn ShapeSnapshotProvider>,
                              rls_opt: Option<SnapshotRlsContext>,
                              t_id: String,
                              s_key: String,
                              hub: Arc<ShapeStreamHub>| async move {
        if let Some(rls_ctx) = rls_opt {
            if let Some(slot) = hub.find_existing_slot(&t_id, &s_key).await {
                let def = slot.inner.read().definition.clone();
                match filter_deltas_for_subscriber_rls(
                    Some(&prov),
                    &t_id,
                    &def,
                    resp.changes,
                    Some(&rls_ctx),
                    None,
                    false,
                )
                .await
                {
                    Ok(filtered) => resp.changes = filtered,
                    Err(err) => return Err((StatusCode::FORBIDDEN, err)),
                }
            }
        }
        Ok(resp)
    };
    if opts.pref == SnapshotPreference::Never {
        return filter_base_if_rls(
            base,
            provider,
            opts.rls,
            tenant_id.to_owned(),
            shape_key.to_owned(),
            state.shape_hub.clone(),
        )
        .await;
    }

    let has_continuation = opts
        .snapshot_cursor
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
        || opts
            .snapshot_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());

    let want_snapshot = has_continuation
        || match opts.pref {
            SnapshotPreference::Always => true,
            SnapshotPreference::Auto => opts.since_offset == 0 || base.must_refetch,
            SnapshotPreference::Never => false,
        };
    if !want_snapshot {
        return filter_base_if_rls(
            base,
            provider,
            opts.rls,
            tenant_id.to_owned(),
            shape_key.to_owned(),
            state.shape_hub.clone(),
        )
        .await;
    }

    let Some(slot) = state
        .shape_hub
        .find_existing_slot(tenant_id, shape_key)
        .await
    else {
        return Ok(base);
    };

    let (definition, pre_offset) = {
        let st = slot.inner.read();
        (st.definition.clone(), st.next_offset)
    };
    let max_rows = opts
        .snapshot_limit
        .unwrap_or_else(|| state.shape_hub.max_snapshot_rows());
    let mode = if base.must_refetch {
        "refetch"
    } else {
        "initial"
    };

    let has_explicit_rls = opts.rls.is_some();
    let raw = match provider
        .query_table_snapshot_page(
            tenant_id,
            &definition,
            SnapshotPageRequest {
                max_rows,
                cursor: opts.snapshot_cursor,
                snapshot_id: opts.snapshot_id,
                rls: opts.rls.clone(),
                export_lease_if_truncated: true,
            },
        )
        .await
    {
        Ok(raw) => raw,
        Err(err) => {
            if has_continuation {
                return Err((StatusCode::BAD_REQUEST, err));
            }
            if has_explicit_rls && (err.contains("RLS") || err.contains("role")) {
                return Err((StatusCode::FORBIDDEN, err));
            }
            debug!(
                tenant = %tenant_id,
                shape = %shape_key,
                error = %err,
                "Consistent shape snapshot query skipped; falling back to ring buffer pull"
            );
            return Ok(base);
        }
    };

    state.pg_manager.sync_if_ready(tenant_id).await;
    let chunk_index = usize::from(has_continuation);
    let (snapshot, mut post_changes, next_offset, min_retained_offset) =
        align_raw_snapshot_with_slot(&slot, pre_offset, raw, mode, chunk_index);
    state.shape_hub.record_snapshot_served();

    if snapshot.has_more {
        // Hold off incremental deltas until the client finishes draining all snapshot pages.
        post_changes.clear();
    } else {
        if let Some(rls_ctx) = opts.rls.as_ref() {
            let mut seeded: HashSet<String> = snapshot.rows.iter().map(|r| r.key.clone()).collect();
            post_changes = filter_deltas_for_subscriber_rls(
                Some(&provider),
                tenant_id,
                &definition,
                post_changes,
                Some(rls_ctx),
                Some(&mut seeded),
                !has_continuation,
            )
            .await
            .map_err(|err| (StatusCode::FORBIDDEN, err))?;
        }
        let bounded_limit = opts.limit.clamp(1, 2000);
        if post_changes.len() > bounded_limit {
            post_changes.truncate(bounded_limit);
        }
    }

    let last_delivered = post_changes
        .last()
        .map(|c| c.offset)
        .unwrap_or(snapshot.offset);
    let up_to_date = !snapshot.has_more && last_delivered >= next_offset;

    if slot.active_subscribers.load(Ordering::Acquire) == 0 {
        state
            .shape_hub
            .schedule_idle_eviction(tenant_id, &definition.shape_key, &slot);
    }

    Ok(ShapePullResponse {
        shape_key: definition.shape_key,
        next_offset,
        min_retained_offset,
        must_refetch: base.must_refetch,
        up_to_date,
        changes: post_changes,
        snapshot: Some(snapshot),
    })
}

pub(crate) struct ShapeWsAlignedParams {
    pub tenant_id: String,
    pub shape_key: String,
    pub since_offset: u64,
    pub pref: SnapshotPreference,
    pub snapshot_limit: Option<usize>,
    pub chunk_size: Option<usize>,
    pub rls: SnapshotRlsContext,
}

fn format_ws_snapshot_frame(
    shape_key: &str,
    snap: &ShapeSnapshotPayload,
    must_refetch: bool,
    requested_offset: u64,
) -> String {
    let mut frame_obj = json!({
        "event": "shape_snapshot",
        "shape_key": shape_key,
        "mode": snap.mode,
        "offset": snap.offset,
        "row_count": snap.row_count,
        "truncated": snap.truncated,
        "chunk_index": snap.chunk_index,
        "has_more": snap.has_more,
        "rows": snap.rows,
        "must_refetch": must_refetch,
    });
    if let Some(lsn) = &snap.lsn {
        frame_obj["lsn"] = Value::String(lsn.clone());
    }
    if let Some(cursor) = &snap.next_cursor {
        frame_obj["next_cursor"] = Value::String(cursor.clone());
    }
    if let Some(snap_id) = &snap.snapshot_id {
        frame_obj["snapshot_id"] = Value::String(snap_id.clone());
    }
    if let Some(role) = &snap.rls_role {
        frame_obj["rls_role"] = Value::String(role.clone());
    }
    if must_refetch {
        frame_obj["requested_offset"] = json!(requested_offset);
    }
    frame_obj.to_string()
}

/// Handles `/realtime/v1/shapes/{tenant}/{shape}` WebSocket streaming with:
/// - Subscriber JWT Row-Level Security (`SnapshotRlsContext`)
/// - Automatic multi-chunk streaming (`?chunk_size=<N>`) over a single exported
///   PostgreSQL 18 `REPEATABLE READ` snapshot without truncating large tables
/// - Exact WAL LSN <-> monotonic `offset` cutover before live streaming begins.
pub(crate) async fn serve_shape_websocket_aligned(
    socket: WebSocket,
    state: AppState,
    params: ShapeWsAlignedParams,
) {
    let ShapeWsAlignedParams {
        tenant_id,
        shape_key,
        since_offset,
        pref,
        snapshot_limit,
        chunk_size,
        rls,
    } = params;

    state.pg_manager.sync_if_ready(&tenant_id).await;
    let (mut next_offset, mut backlog, must_refetch, mut rx, _lease) = state
        .shape_hub
        .subscribe_persisted(&tenant_id, &shape_key, since_offset)
        .await;

    let (mut ws_sender, mut ws_receiver) = socket.split();
    let mut snapshot_emitted = false;
    let mut recovered_via_snapshot = false;
    let mut seeded_from_snapshot = false;
    let mut subscriber_visible_keys: HashSet<String> = HashSet::new();

    if pref != SnapshotPreference::Never {
        if let Some(provider) = state.shape_hub.snapshot_provider() {
            let want_snapshot = match pref {
                SnapshotPreference::Always => true,
                SnapshotPreference::Auto => since_offset == 0 || must_refetch,
                SnapshotPreference::Never => false,
            };
            if want_snapshot {
                if let Some(slot) = state
                    .shape_hub
                    .find_existing_slot(&tenant_id, &shape_key)
                    .await
                {
                    let (definition, pre_offset) = {
                        let st = slot.inner.read();
                        (st.definition.clone(), st.next_offset)
                    };
                    let stream_all_chunks = chunk_size.is_some();
                    let page_rows = chunk_size
                        .or(snapshot_limit)
                        .unwrap_or_else(|| state.shape_hub.max_snapshot_rows())
                        .max(1);
                    let total_cap = if stream_all_chunks {
                        snapshot_limit.unwrap_or(usize::MAX)
                    } else {
                        page_rows
                    };
                    let mode = if must_refetch { "refetch" } else { "initial" };

                    match provider
                        .query_table_snapshot_page(
                            &tenant_id,
                            &definition,
                            SnapshotPageRequest {
                                max_rows: page_rows.min(total_cap),
                                cursor: None,
                                snapshot_id: None,
                                rls: Some(rls.clone()),
                                export_lease_if_truncated: stream_all_chunks,
                            },
                        )
                        .await
                    {
                        Ok(mut first_raw) => {
                            let mut delivered_rows = first_raw.rows.len();
                            let mut active_lease_id = first_raw.snapshot_id.clone();

                            // If `snapshot_limit` capped total rows on chunk 0, close lease now.
                            if delivered_rows >= total_cap && first_raw.has_more {
                                if let Some(lid) = active_lease_id.take() {
                                    provider.release_snapshot_lease(&tenant_id, &lid).await;
                                }
                                first_raw.has_more = false;
                                first_raw.next_cursor = None;
                                first_raw.snapshot_id = None;
                                first_raw.truncated = true;
                            } else if stream_all_chunks {
                                // When streaming all chunks across frames, `truncated` is false!
                                first_raw.truncated = false;
                            }

                            state.pg_manager.sync_if_ready(&tenant_id).await;
                            let (first_payload, mut post_events, mut aligned_next) = {
                                let (snap, post, aligned_next, _) = align_raw_snapshot_with_slot(
                                    &slot, pre_offset, first_raw, mode, 0,
                                );
                                rx = slot.tx.subscribe();
                                (snap, post, aligned_next)
                            };
                            state.shape_hub.record_snapshot_served();
                            recovered_via_snapshot = must_refetch;
                            seeded_from_snapshot = true;
                            for r in &first_payload.rows {
                                if !r.key.is_empty() {
                                    subscriber_visible_keys.insert(r.key.clone());
                                }
                            }

                            let should_send_frames = must_refetch
                                || pref == SnapshotPreference::Always
                                || !first_payload.rows.is_empty();

                            if should_send_frames {
                                snapshot_emitted = true;
                                let frame = format_ws_snapshot_frame(
                                    &shape_key,
                                    &first_payload,
                                    must_refetch,
                                    since_offset,
                                );
                                if ws_sender.send(Message::Text(frame.into())).await.is_err() {
                                    if let Some(lid) = active_lease_id.take() {
                                        provider.release_snapshot_lease(&tenant_id, &lid).await;
                                    }
                                    return;
                                }

                                // Stream remaining chunks 1..N from the SAME exported MVCC snapshot!
                                let mut next_cursor = first_payload.next_cursor.clone();
                                let mut chunk_idx = 1_usize;
                                while stream_all_chunks
                                    && active_lease_id.is_some()
                                    && next_cursor.is_some()
                                    && delivered_rows < total_cap
                                {
                                    let remaining = total_cap - delivered_rows;
                                    let chunk_req = SnapshotPageRequest {
                                        max_rows: page_rows.min(remaining),
                                        cursor: next_cursor.take(),
                                        snapshot_id: active_lease_id.clone(),
                                        rls: Some(rls.clone()),
                                        export_lease_if_truncated: true,
                                    };
                                    match provider
                                        .query_table_snapshot_page(
                                            &tenant_id,
                                            &definition,
                                            chunk_req,
                                        )
                                        .await
                                    {
                                        Ok(mut chunk_raw) => {
                                            seed_slot_known_keys(&slot, &chunk_raw);
                                            for r in &chunk_raw.rows {
                                                if !r.key.is_empty() {
                                                    subscriber_visible_keys.insert(r.key.clone());
                                                }
                                            }
                                            delivered_rows += chunk_raw.rows.len();
                                            let hit_cap =
                                                delivered_rows >= total_cap && chunk_raw.has_more;
                                            if hit_cap {
                                                if let Some(lid) = active_lease_id.take() {
                                                    provider
                                                        .release_snapshot_lease(&tenant_id, &lid)
                                                        .await;
                                                }
                                                chunk_raw.has_more = false;
                                                chunk_raw.next_cursor = None;
                                                chunk_raw.snapshot_id = None;
                                                chunk_raw.truncated = true;
                                            } else {
                                                active_lease_id = chunk_raw.snapshot_id.clone();
                                                chunk_raw.truncated = false;
                                            }
                                            next_cursor = chunk_raw.next_cursor.clone();
                                            state.shape_hub.record_snapshot_served();

                                            let chunk_payload = ShapeSnapshotPayload {
                                                mode: mode.to_owned(),
                                                offset: first_payload.offset,
                                                lsn: first_payload.lsn.clone(),
                                                row_count: chunk_raw.rows.len(),
                                                truncated: chunk_raw.truncated,
                                                chunk_index: chunk_idx,
                                                has_more: chunk_raw.has_more,
                                                next_cursor: chunk_raw.next_cursor,
                                                snapshot_id: chunk_raw.snapshot_id,
                                                rls_role: chunk_raw.rls_role,
                                                rows: chunk_raw.rows,
                                            };
                                            let cframe = format_ws_snapshot_frame(
                                                &shape_key,
                                                &chunk_payload,
                                                must_refetch,
                                                since_offset,
                                            );
                                            if ws_sender
                                                .send(Message::Text(cframe.into()))
                                                .await
                                                .is_err()
                                            {
                                                if let Some(lid) = active_lease_id.take() {
                                                    provider
                                                        .release_snapshot_lease(&tenant_id, &lid)
                                                        .await;
                                                }
                                                return;
                                            }
                                            chunk_idx += 1;
                                        }
                                        Err(err) => {
                                            debug!(
                                                tenant = %tenant_id,
                                                shape = %shape_key,
                                                error = %err,
                                                "Multi-chunk WS snapshot continuation stopped"
                                            );
                                            if let Some(lid) = active_lease_id.take() {
                                                provider
                                                    .release_snapshot_lease(&tenant_id, &lid)
                                                    .await;
                                            }
                                            break;
                                        }
                                    }
                                }

                                // Drain any WAL committed while streaming chunks 1..N so `backlog`
                                // covers every post-snapshot mutation up to `shape_up_to_date`!
                                if chunk_idx > 1 {
                                    state.pg_manager.sync_if_ready(&tenant_id).await;
                                    let st = slot.inner.read();
                                    post_events = st
                                        .buffer
                                        .iter()
                                        .filter(|ev| ev.offset > first_payload.offset)
                                        .cloned()
                                        .collect();
                                    aligned_next = st.next_offset;
                                    rx = slot.tx.subscribe();
                                }
                            } else if let Some(lid) = active_lease_id.take() {
                                provider.release_snapshot_lease(&tenant_id, &lid).await;
                            }

                            next_offset = aligned_next;
                            backlog = post_events;
                        }
                        Err(err) => {
                            debug!(
                                tenant = %tenant_id,
                                shape = %shape_key,
                                error = %err,
                                "WebSocket shape snapshot query skipped; using ring buffer backlog"
                            );
                        }
                    }
                }
            }
        }
    }

    if !snapshot_emitted && must_refetch {
        let gap_frame = json!({
            "event": "shape_offset_expired",
            "shape_key": shape_key,
            "requested_offset": since_offset,
            "next_offset": next_offset,
        })
        .to_string();
        if ws_sender
            .send(Message::Text(gap_frame.into()))
            .await
            .is_err()
        {
            return;
        }
    }

    let ws_provider = state.shape_hub.snapshot_provider();
    let ws_definition = state
        .shape_hub
        .find_existing_slot(&tenant_id, &shape_key)
        .await
        .map(|s| s.inner.read().definition.clone())
        .unwrap_or_else(|| crate::shape_stream::ShapeDefinition {
            tenant_id: tenant_id.clone(),
            shape_key: canonical_shape_key(&shape_key),
            schema: "public".to_owned(),
            table: canonical_shape_key(&shape_key),
            where_eq: Default::default(),
            columns: Vec::new(),
            max_buffer: 1024,
        });

    let rls_backlog = filter_deltas_for_subscriber_rls(
        ws_provider.as_ref(),
        &tenant_id,
        &ws_definition,
        backlog,
        Some(&rls),
        Some(&mut subscriber_visible_keys),
        seeded_from_snapshot,
    )
    .await
    .unwrap_or_default();

    for ev in rls_backlog {
        let frame = json!({
            "event": "shape_change",
            "change": ev,
        })
        .to_string();
        if ws_sender.send(Message::Text(frame.into())).await.is_err() {
            return;
        }
    }

    let effective_must_refetch = if recovered_via_snapshot {
        false
    } else {
        must_refetch
    };
    let mut up_to_date_obj = json!({
        "event": "shape_up_to_date",
        "shape_key": shape_key,
        "offset": next_offset,
        "must_refetch": effective_must_refetch,
    });
    if recovered_via_snapshot {
        up_to_date_obj["recovered_via_snapshot"] = Value::Bool(true);
    }
    if ws_sender
        .send(Message::Text(up_to_date_obj.to_string().into()))
        .await
        .is_err()
    {
        return;
    }

    let live_tenant = tenant_id.clone();
    let send_task = tokio::spawn(async move {
        while let Ok(ev) = rx.recv().await {
            if ev.offset <= next_offset {
                continue;
            }
            let authorized = filter_deltas_for_subscriber_rls(
                ws_provider.as_ref(),
                &live_tenant,
                &ws_definition,
                vec![ev],
                Some(&rls),
                Some(&mut subscriber_visible_keys),
                seeded_from_snapshot,
            )
            .await
            .unwrap_or_default();
            let mut disconnected = false;
            for out_ev in authorized {
                let text = json!({
                    "event": "shape_change",
                    "change": out_ev,
                })
                .to_string();
                if ws_sender.send(Message::Text(text.into())).await.is_err() {
                    disconnected = true;
                    break;
                }
            }
            if disconnected {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = ws_receiver.next().await {
        if matches!(msg, Message::Close(_)) {
            break;
        }
    }

    send_task.abort();
    debug!(tenant = %tenant_id, shape = %shape_key, "Shape stream WebSocket closed");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shape_snapshot::MemoryShapeSnapshotProvider;
    use crate::shape_store::MemoryShapeStreamStore;
    use crate::shape_stream::{ShapeDefinition, ShapePersistenceConfig};
    use std::collections::HashMap;

    #[tokio::test]
    async fn lsn_alignment_separates_pre_snapshot_and_post_snapshot_wal_events_and_seeds_known_keys(
    ) {
        let store = MemoryShapeStreamStore::new();
        let hub = ShapeStreamHub::with_store(store, ShapePersistenceConfig::default());
        let snap = MemoryShapeSnapshotProvider::new();
        hub.set_snapshot_provider(snap.clone());

        let mut where_eq = HashMap::new();
        where_eq.insert("org_id".into(), json!("org-1"));
        hub.register_shape_persisted(ShapeDefinition {
            tenant_id: "t-align".into(),
            shape_key: "org1-tasks".into(),
            schema: "public".into(),
            table: "tasks".into(),
            where_eq,
            columns: vec!["id".into(), "title".into(), "org_id".into()],
            max_buffer: 64,
        })
        .await;

        snap.upsert_row(
            "t-align",
            "public",
            "tasks",
            "10",
            json!({"id": 10, "title": "Pre-existing", "org_id": "org-1", "secret": "strip"}),
        );
        snap.upsert_row(
            "t-align",
            "public",
            "tasks",
            "20",
            json!({"id": 20, "title": "Other Org", "org_id": "org-2"}),
        );
        snap.set_current_lsn(Some("0/1000"));

        let slot = hub
            .find_existing_slot("t-align", "org1-tasks")
            .await
            .unwrap();
        let def = slot.inner.read().definition.clone();
        let pre_offset = slot.inner.read().next_offset;

        let raw = snap
            .query_table_snapshot("t-align", &def, 100)
            .await
            .unwrap();

        hub.ingest_wal_change(
            "t-align",
            &json!({
                "_lsn": "0/0FF0",
                "action": "I",
                "schema": "public",
                "table": "tasks",
                "columns": [
                    {"name": "id", "type": "integer", "value": 10},
                    {"name": "title", "type": "text", "value": "Pre-existing"},
                    {"name": "org_id", "type": "text", "value": "org-1"}
                ],
                "pk": [{"name": "id", "type": "integer"}]
            }),
        )
        .await
        .unwrap();
        hub.ingest_wal_change(
            "t-align",
            &json!({
                "_lsn": "0/1050",
                "action": "I",
                "schema": "public",
                "table": "tasks",
                "columns": [
                    {"name": "id", "type": "integer", "value": 11},
                    {"name": "title", "type": "text", "value": "Concurrent Post-Snapshot"},
                    {"name": "org_id", "type": "text", "value": "org-1"}
                ],
                "pk": [{"name": "id", "type": "integer"}]
            }),
        )
        .await
        .unwrap();

        let (payload, post_changes, next_offset, _) =
            align_raw_snapshot_with_slot(&slot, pre_offset, raw, "initial", 0);

        assert_eq!(payload.offset, 1);
        assert_eq!(payload.lsn.as_deref(), Some("0/1000"));
        assert_eq!(payload.row_count, 1);
        assert_eq!(payload.rows[0].key, "10");
        assert!(payload.rows[0].record.get("secret").is_none());

        assert_eq!(post_changes.len(), 1);
        assert_eq!(post_changes[0].offset, 2);
        assert_eq!(post_changes[0].key, "11");
        assert_eq!(next_offset, 2);

        let del_preexisting = hub
            .ingest_wal_change(
                "t-align",
                &json!({
                    "_lsn": "0/1100",
                    "action": "D",
                    "schema": "public",
                    "table": "tasks",
                    "identity": [{"name": "id", "type": "integer", "value": 10}],
                    "pk": [{"name": "id", "type": "integer"}]
                }),
            )
            .await
            .unwrap();
        assert_eq!(del_preexisting, 1);
        let (_, deltas, _) = hub.pull("t-align", "org1-tasks", 2, 10);
        assert_eq!(deltas.len(), 1);
        assert_eq!(deltas[0].op, "delete");
        assert_eq!(deltas[0].key, "10");
    }
}
