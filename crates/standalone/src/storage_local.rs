//! Capability-confined (`cap-std`) local object storage plane backed by `storage.buckets`
//! and `storage.objects` with PostgreSQL RLS enforcement.

use crate::project_state::verify_project_jwt;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use deadpool_postgres::Pool;
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::path::{Component, Path as StdPath, PathBuf};
use std::sync::Arc;
use supacloud_fs_authority::open_confined_root;

pub struct LocalStorageState {
    pub pool: Pool,
    pub jwt_secret: String,
    pub storage_root: PathBuf,
}

#[derive(Debug, Deserialize)]
struct CreateBucketBody {
    pub id: Option<String>,
    pub name: Option<String>,
    #[serde(default)]
    pub public: bool,
    pub file_size_limit: Option<i64>,
    pub allowed_mime_types: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct ListObjectsBody {
    #[serde(default)]
    pub prefix: String,
    #[serde(default = "default_list_limit")]
    pub limit: i64,
    #[serde(default)]
    pub offset: i64,
}

fn default_list_limit() -> i64 {
    100
}

fn sanitize_object_rel(bucket: &str, raw_key: &str) -> Result<PathBuf, String> {
    if bucket.is_empty()
        || bucket.starts_with('.')
        || !bucket
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err("invalid bucket identifier".to_owned());
    }
    let trimmed = raw_key.trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\\') {
        return Err("invalid object path".to_owned());
    }
    let mut clean = PathBuf::from(bucket);
    for comp in StdPath::new(trimmed).components() {
        match comp {
            Component::Normal(seg) if !seg.is_empty() => clean.push(seg),
            _ => return Err("unsafe traversal in object path".to_owned()),
        }
    }
    Ok(clean)
}

fn verify_storage_role(
    headers: &HeaderMap,
    jwt_secret: &str,
) -> Result<(String, String), Response> {
    let raw = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .map(str::trim)
        .or_else(|| {
            headers
                .get("apikey")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
        })
        .filter(|s| !s.is_empty());

    let Some(token) = raw else {
        return Ok(("anon".to_owned(), "{\"role\":\"anon\"}".to_owned()));
    };
    let claims = verify_project_jwt(token, jwt_secret).map_err(|msg| {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "statusCode": "401", "error": "Unauthorized", "message": msg })),
        )
            .into_response()
    })?;
    let role = claims
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("anon")
        .to_owned();
    if !matches!(role.as_str(), "anon" | "authenticated" | "service_role") {
        return Err((StatusCode::FORBIDDEN, Json(json!({ "error": "Forbidden" }))).into_response());
    }
    let claims_json = serde_json::to_string(&claims).unwrap_or_else(|_| "{}".to_owned());
    Ok((role, claims_json))
}

async fn storage_status() -> impl IntoResponse {
    Json(json!({
        "status": "ok",
        "version": "standalone-rust-v1",
        "engine": "cap-std-local",
    }))
}

async fn list_buckets(State(state): State<Arc<LocalStorageState>>, headers: HeaderMap) -> Response {
    let (role, claims_json) = match verify_storage_role(&headers, &state.jwt_secret) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Ok(mut conn) = state.pool.get().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let Ok(tx) = conn.transaction().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let _ = tx
        .batch_execute(&format!("SET LOCAL ROLE \"{role}\""))
        .await;
    let _ = tx
        .query(
            "SELECT set_config('request.jwt.claims', $1, true)",
            &[&claims_json],
        )
        .await;
    let rows = tx
        .query(
            "SELECT id, name, public, file_size_limit, created_at::text, updated_at::text
             FROM storage.buckets ORDER BY name",
            &[],
        )
        .await
        .unwrap_or_default();
    let _ = tx.commit().await;
    let items: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.get::<_, String>(0),
                "name": r.get::<_, String>(1),
                "public": r.get::<_, bool>(2),
                "file_size_limit": r.get::<_, Option<i64>>(3),
                "created_at": r.get::<_, String>(4),
                "updated_at": r.get::<_, String>(5),
            })
        })
        .collect();
    Json(items).into_response()
}

async fn create_bucket(
    State(state): State<Arc<LocalStorageState>>,
    headers: HeaderMap,
    Json(body): Json<CreateBucketBody>,
) -> Response {
    let (role, claims_json) = match verify_storage_role(&headers, &state.jwt_secret) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let name = body
        .name
        .or(body.id.clone())
        .unwrap_or_default()
        .trim()
        .to_owned();
    let id = body.id.unwrap_or_else(|| name.clone());
    if id.is_empty() || sanitize_object_rel(&id, "probe").is_err() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "message": "Invalid bucket name" })),
        )
            .into_response();
    }
    let Ok(mut conn) = state.pool.get().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let Ok(tx) = conn.transaction().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let _ = tx
        .batch_execute(&format!("SET LOCAL ROLE \"{role}\""))
        .await;
    let _ = tx
        .query(
            "SELECT set_config('request.jwt.claims', $1, true)",
            &[&claims_json],
        )
        .await;
    if let Err(e) = tx
        .execute(
            "INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
             VALUES ($1, $2, $3, $4, $5)",
            &[
                &id,
                &name,
                &body.public,
                &body.file_size_limit,
                &body.allowed_mime_types,
            ],
        )
        .await
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "message": e.to_string() })),
        )
            .into_response();
    }
    if tx.commit().await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let _ = fs::create_dir_all(state.storage_root.join(&id));
    Json(json!({ "name": name })).into_response()
}

async fn get_or_delete_bucket(
    State(state): State<Arc<LocalStorageState>>,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let (role, claims_json) = match verify_storage_role(&headers, &state.jwt_secret) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Ok(mut conn) = state.pool.get().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let Ok(tx) = conn.transaction().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let _ = tx
        .batch_execute(&format!("SET LOCAL ROLE \"{role}\""))
        .await;
    let _ = tx
        .query(
            "SELECT set_config('request.jwt.claims', $1, true)",
            &[&claims_json],
        )
        .await;

    if method == Method::DELETE {
        let _ = tx
            .execute("DELETE FROM storage.buckets WHERE id = $1", &[&id])
            .await;
        let _ = tx.commit().await;
        return Json(json!({ "message": "Successfully deleted" })).into_response();
    }

    let Ok(Some(r)) = tx
        .query_opt(
            "SELECT id, name, public, file_size_limit, created_at::text, updated_at::text
             FROM storage.buckets WHERE id = $1",
            &[&id],
        )
        .await
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": "Bucket not found" })),
        )
            .into_response();
    };
    let _ = tx.commit().await;
    Json(json!({
        "id": r.get::<_, String>(0),
        "name": r.get::<_, String>(1),
        "public": r.get::<_, bool>(2),
        "file_size_limit": r.get::<_, Option<i64>>(3),
        "created_at": r.get::<_, String>(4),
        "updated_at": r.get::<_, String>(5),
    }))
    .into_response()
}

async fn list_objects(
    State(state): State<Arc<LocalStorageState>>,
    Path(bucket): Path<String>,
    headers: HeaderMap,
    Json(body): Json<ListObjectsBody>,
) -> Response {
    let (role, claims_json) = match verify_storage_role(&headers, &state.jwt_secret) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Ok(mut conn) = state.pool.get().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let Ok(tx) = conn.transaction().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let _ = tx
        .batch_execute(&format!("SET LOCAL ROLE \"{role}\""))
        .await;
    let _ = tx
        .query(
            "SELECT set_config('request.jwt.claims', $1, true)",
            &[&claims_json],
        )
        .await;
    let pattern = format!("{}%", body.prefix.trim_start_matches('/'));
    let rows = tx
        .query(
            "SELECT id::text, name, metadata, created_at::text, updated_at::text
             FROM storage.objects
             WHERE bucket_id = $1 AND name LIKE $2
             ORDER BY name ASC
             LIMIT $3 OFFSET $4",
            &[
                &bucket,
                &pattern,
                &body.limit.clamp(1, 1000),
                &body.offset.max(0),
            ],
        )
        .await
        .unwrap_or_default();
    let _ = tx.commit().await;
    let out: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.get::<_, String>(0),
                "name": r.get::<_, String>(1),
                "metadata": r.get::<_, Value>(2),
                "created_at": r.get::<_, String>(3),
                "updated_at": r.get::<_, String>(4),
            })
        })
        .collect();
    Json(out).into_response()
}

async fn handle_public_object(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    method: Method,
) -> Response {
    if !matches!(method, Method::GET | Method::HEAD) {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let Ok(rel) = sanitize_object_rel(&bucket, &key) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Ok(client) = state.pool.get().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let clean_key = key.trim_start_matches('/');
    let Ok(Some(row)) = client
        .query_opt(
            "SELECT b.public, COALESCE(o.metadata->>'mimetype', 'application/octet-stream')
             FROM storage.buckets b
             JOIN storage.objects o ON o.bucket_id = b.id AND o.name = $2
             WHERE b.id = $1",
            &[&bucket, &clean_key],
        )
        .await
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !row.get::<_, bool>(0) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mime: String = row.get(1);
    let Ok(root) = open_confined_root(&state.storage_root) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(bytes) = root.read(&rel) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut resp = if method == Method::HEAD {
        StatusCode::OK.into_response()
    } else {
        (StatusCode::OK, bytes).into_response()
    };
    if let Ok(hv) = HeaderValue::from_str(&mime) {
        resp.headers_mut().insert("content-type", hv);
    }
    resp
}

async fn handle_object(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (role, claims_json) = match verify_storage_role(&headers, &state.jwt_secret) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Ok(rel) = sanitize_object_rel(&bucket, &key) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "message": "Invalid object path" })),
        )
            .into_response();
    };
    let clean_key = key.trim_start_matches('/');

    let Ok(mut conn) = state.pool.get().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let Ok(tx) = conn.transaction().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let _ = tx
        .batch_execute(&format!("SET LOCAL ROLE \"{role}\""))
        .await;
    let _ = tx
        .query(
            "SELECT set_config('request.jwt.claims', $1, true)",
            &[&claims_json],
        )
        .await;

    let _ = fs::create_dir_all(&state.storage_root);
    let Ok(root) = open_confined_root(&state.storage_root) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };

    match method {
        Method::POST | Method::PUT => {
            let upsert = method == Method::PUT
                || headers
                    .get("x-upsert")
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.eq_ignore_ascii_case("true"));
            let mime = headers
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream");
            let meta = json!({
                "size": body.len(),
                "mimetype": mime,
            });
            let sql = if upsert {
                "INSERT INTO storage.objects (bucket_id, name, metadata)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (bucket_id, name) DO UPDATE
                   SET metadata = EXCLUDED.metadata, updated_at = now()
                 RETURNING id::text"
            } else {
                "INSERT INTO storage.objects (bucket_id, name, metadata)
                 VALUES ($1, $2, $3)
                 RETURNING id::text"
            };
            let row = match tx.query_one(sql, &[&bucket, &clean_key, &meta]).await {
                Ok(r) => r,
                Err(e) => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "message": e.to_string() })),
                    )
                        .into_response();
                }
            };
            if let Some(parent) = rel.parent() {
                if root.create_dir_all(parent).is_err() {
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            }
            if root.write(&rel, &body).is_err() || tx.commit().await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            let obj_id: String = row.get(0);
            Json(json!({ "Id": obj_id, "Key": format!("{bucket}/{clean_key}") })).into_response()
        }
        Method::GET | Method::HEAD => {
            let Ok(Some(row)) = tx
                .query_opt(
                    "SELECT COALESCE(metadata->>'mimetype', 'application/octet-stream')
                     FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                    &[&bucket, &clean_key],
                )
                .await
            else {
                return StatusCode::NOT_FOUND.into_response();
            };
            let mime: String = row.get(0);
            let _ = tx.commit().await;
            let Ok(bytes) = root.read(&rel) else {
                return StatusCode::NOT_FOUND.into_response();
            };
            let mut resp = if method == Method::HEAD {
                StatusCode::OK.into_response()
            } else {
                (StatusCode::OK, bytes).into_response()
            };
            if let Ok(hv) = HeaderValue::from_str(&mime) {
                resp.headers_mut().insert("content-type", hv);
            }
            resp
        }
        Method::DELETE => {
            let deleted = tx
                .execute(
                    "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                    &[&bucket, &clean_key],
                )
                .await
                .unwrap_or(0);
            if tx.commit().await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            let _ = root.remove_file(&rel);
            Json(json!({ "deleted": deleted })).into_response()
        }
        _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
}

pub fn build_local_storage_router(state: Arc<LocalStorageState>) -> Router {
    Router::new()
        .route("/storage/v1/status", get(storage_status))
        .route("/storage/v1/bucket", get(list_buckets).post(create_bucket))
        .route("/storage/v1/bucket/{id}", any(get_or_delete_bucket))
        .route("/storage/v1/object/list/{bucket}", post(list_objects))
        .route(
            "/storage/v1/object/public/{bucket}/{*key}",
            any(handle_public_object),
        )
        .route("/storage/v1/object/{bucket}/{*key}", any(handle_object))
        .with_state(state)
}
