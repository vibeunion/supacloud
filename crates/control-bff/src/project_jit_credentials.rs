//! Temporary database access (JIT) policy, ephemeral PostgreSQL login role
//! provisioning, `supacloud-jit-gateway` CIDR port binding, revocation, and audit trail.

use crate::project_migrations::resolve_tenant_client;
use crate::sql_studio::expected_project_database_name;
use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::future::BoxFuture;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use supacloud_jit_gateway::{
    AllowedNetworksInput, CompiledPolicy, CreateBindingRequest, CreateBindingResult,
    DeleteBindingResult, GatewayManager,
};
use supacloud_meta_db::{AuditEventRecord, AuthPrincipal};
use supacloud_runtime_core::security::{format_iso8601_utc_ms, system_time_to_ms};
use uuid::Uuid;

const DEFAULT_CREDENTIAL_LEASE_MS: u64 = 3_600_000;
const MIN_CREDENTIAL_LEASE_MS: u64 = 60_000;
const FORBIDDEN_TARGET_ROLES: &[&str] = &[
    "supabase_admin",
    "supabase_auth_admin",
    "supabase_storage_admin",
    "supabase_replication_admin",
    "replication",
    "authenticator",
    "pgbouncer",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IssuedJitCredentialRecord {
    pub id: String,
    pub project_ref: String,
    pub user_id: String,
    pub login_role: String,
    pub target_role: String,
    pub bound_port: u16,
    pub expires_at: u64,
    pub provisioned_in_pg: bool,
    pub created_at: String,
}

pub trait JitBindingBackend: Send + Sync {
    fn bind_ephemeral<'a>(
        &'a self,
        req: CreateBindingRequest,
    ) -> BoxFuture<'a, Result<u16, String>>;

    fn release_ephemeral<'a>(
        &'a self,
        credential_id: &'a str,
    ) -> BoxFuture<'a, Result<bool, String>>;
}

pub struct LiveJitGatewayBackend {
    manager: Arc<GatewayManager>,
    control_url: Option<String>,
    control_token: Option<String>,
    http: reqwest::Client,
}

impl LiveJitGatewayBackend {
    pub fn new(
        manager: Arc<GatewayManager>,
        control_url: Option<String>,
        control_token: Option<String>,
        http: reqwest::Client,
    ) -> Self {
        Self {
            manager,
            control_url: control_url
                .map(|u| u.trim().trim_end_matches('/').to_owned())
                .filter(|u| !u.is_empty()),
            control_token: control_token
                .map(|t| t.trim().to_owned())
                .filter(|t| !t.is_empty()),
            http,
        }
    }
}

impl JitBindingBackend for LiveJitGatewayBackend {
    fn bind_ephemeral<'a>(
        &'a self,
        req: CreateBindingRequest,
    ) -> BoxFuture<'a, Result<u16, String>> {
        Box::pin(async move {
            if let Some(base_url) = self.control_url.as_deref() {
                let mut builder = self.http.post(format!("{base_url}/v1/bindings")).json(&req);
                if let Some(token) = self.control_token.as_deref() {
                    builder = builder.bearer_auth(token);
                }
                let resp = builder
                    .send()
                    .await
                    .map_err(|e| format!("JIT gateway control request failed: {e}"))?;
                let parsed: CreateBindingResult = resp
                    .json()
                    .await
                    .map_err(|e| format!("Invalid JIT gateway binding response: {e}"))?;
                return match parsed {
                    CreateBindingResult::Ok { bound_port, .. } => Ok(bound_port),
                    CreateBindingResult::Error { message } => Err(message),
                };
            }
            self.manager.bind(req).await
        })
    }

    fn release_ephemeral<'a>(
        &'a self,
        credential_id: &'a str,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            if let Some(base_url) = self.control_url.as_deref() {
                let mut builder = self
                    .http
                    .delete(format!("{base_url}/v1/bindings/{credential_id}"));
                if let Some(token) = self.control_token.as_deref() {
                    builder = builder.bearer_auth(token);
                }
                let resp = builder
                    .send()
                    .await
                    .map_err(|e| format!("JIT gateway release request failed: {e}"))?;
                let parsed: DeleteBindingResult = resp
                    .json()
                    .await
                    .map_err(|e| format!("Invalid JIT gateway release response: {e}"))?;
                return Ok(parsed.released);
            }
            Ok(self.manager.release(credential_id))
        })
    }
}

fn principal_actor(principal: &AuthPrincipal) -> (String, String) {
    match principal {
        AuthPrincipal::Master => ("master".to_owned(), "master_token".to_owned()),
        AuthPrincipal::Admin { principal_id, .. } => {
            (principal_id.clone(), "studio_admin".to_owned())
        }
        AuthPrincipal::Project { project_ref, .. } => (
            format!("project:{project_ref}"),
            "project_service".to_owned(),
        ),
    }
}

struct JitAuditContext<'a> {
    state: &'a ControlBffState,
    principal: &'a AuthPrincipal,
    project_ref: &'a str,
    method: &'a Method,
    uri: &'a Uri,
    headers: &'a HeaderMap,
}

async fn emit_jit_audit(
    context: &JitAuditContext<'_>,
    action: &str,
    status: StatusCode,
    metadata: Value,
) {
    let state = context.state;
    let principal = context.principal;
    let project_ref = context.project_ref;
    let method = context.method;
    let uri = context.uri;
    let headers = context.headers;
    let (actor, actor_type) = principal_actor(principal);
    let ip_address = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let user_agent = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let request_id = headers
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    state
        .audit
        .record_event(AuditEventRecord {
            project_ref: Some(project_ref.to_owned()),
            actor,
            actor_type,
            action: action.to_owned(),
            method: method.as_str().to_owned(),
            path: uri.path().to_owned(),
            status: status.as_u16(),
            ip_address,
            user_agent,
            request_id,
            metadata,
        })
        .await;
}

fn quote_pg_role_ident(role: &str) -> Result<String, Response> {
    let trimmed = role.trim();
    if trimmed.is_empty()
        || trimmed.len() > 63
        || trimmed.contains('\0')
        || trimmed.chars().any(char::is_control)
    {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_JIT_ROLE",
            format!("Invalid PostgreSQL role identifier '{trimmed}'"),
        ));
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("pg_")
        || lower.starts_with("sc_jit_")
        || FORBIDDEN_TARGET_ROLES.contains(&lower.as_str())
    {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "JIT_ROLE_FORBIDDEN",
            format!("Role '{trimmed}' cannot be granted via temporary JIT access"),
        ));
    }
    Ok(sqlparser::ast::Ident::with_quote('"', trimmed).to_string())
}

fn quote_pg_literal(raw: &str) -> String {
    format!("'{}'", raw.replace('\'', "''"))
}

fn parse_allowed_networks(rule: &Value) -> Result<AllowedNetworksInput, String> {
    let mut ipv4 = Vec::new();
    let mut ipv6 = Vec::new();
    if let Some(nets) = rule.get("allowed_networks").and_then(Value::as_object) {
        if let Some(v4_list) = nets.get("allowed_cidrs").and_then(Value::as_array) {
            for item in v4_list {
                let cidr = item
                    .get("cidr")
                    .and_then(Value::as_str)
                    .or_else(|| item.as_str())
                    .unwrap_or("")
                    .trim();
                if !cidr.is_empty() {
                    ipv4.push(cidr.to_owned());
                }
            }
        }
        if let Some(v6_list) = nets.get("allowed_cidrs_v6").and_then(Value::as_array) {
            for item in v6_list {
                let cidr = item
                    .get("cidr")
                    .and_then(Value::as_str)
                    .or_else(|| item.as_str())
                    .unwrap_or("")
                    .trim();
                if !cidr.is_empty() {
                    ipv6.push(cidr.to_owned());
                }
            }
        }
    }
    let explicit = AllowedNetworksInput {
        ipv4: ipv4.clone(),
        ipv6: ipv6.clone(),
    };
    let _ = CompiledPolicy::from_input(&explicit)?;
    if ipv4.is_empty() && ipv6.is_empty() {
        return Ok(AllowedNetworksInput {
            ipv4: vec!["0.0.0.0/0".to_owned()],
            ipv6: vec!["::/0".to_owned()],
        });
    }
    Ok(explicit)
}

fn generate_ephemeral_password() -> Result<String, Response> {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 24];
    rng.fill(&mut bytes).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "CSPRNG_FAILURE",
            "Failed to generate ephemeral database password",
        )
    })?;
    Ok(hex::encode(bytes))
}

async fn drop_ephemeral_pg_role(state: &ControlBffState, project_ref: &str, login_role: &str) {
    if state.meta_pool.is_none() || state.database_url.is_none() {
        return;
    }
    if let Ok(client) = resolve_tenant_client(state, project_ref).await {
        let quoted_login = sqlparser::ast::Ident::with_quote('"', login_role).to_string();
        let revoke_sql = format!(
            "ALTER ROLE {quoted_login} NOLOGIN;
             DROP OWNED BY {quoted_login};
             DROP ROLE IF EXISTS {quoted_login};"
        );
        let _ = client.batch_execute(&revoke_sql).await;
    }
}

async fn revoke_all_project_jit_credentials(state: &ControlBffState, project_ref: &str) -> usize {
    let records = {
        state
            .mem
            .lock()
            .jit_issued_credentials
            .remove(project_ref)
            .unwrap_or_default()
    };
    let count = records.len();
    for rec in records {
        let _ = state.jit_backend.release_ephemeral(&rec.id).await;
        if rec.provisioned_in_pg {
            drop_ephemeral_pg_role(state, project_ref, &rec.login_role).await;
        }
    }
    count
}

pub async fn database_jit_access_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (principal, _) =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok(res) => res,
            Err(resp) => return resp,
        };
    let key = format!("{project_ref}:jit_access");
    if matches!(method, Method::PUT | Method::POST | Method::PATCH) {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
        let next_state = parsed
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if next_state != "enabled" && next_state != "disabled" {
            return json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_JIT_ACCESS_STATE",
                "JIT access state must be 'enabled' or 'disabled'",
            );
        }
        let val = json!({ "state": next_state });
        state.mem.lock().egress_policies.insert(key, val.clone());

        let revoked_count = if next_state == "disabled" {
            revoke_all_project_jit_credentials(&state, &project_ref).await
        } else {
            0
        };
        let audit = JitAuditContext {
            state: state.as_ref(),
            principal: &principal,
            project_ref: &project_ref,
            method: &method,
            uri: &uri,
            headers: &headers,
        };
        emit_jit_audit(
            &audit,
            "database.jit_access.updated",
            StatusCode::OK,
            json!({ "state": next_state, "revoked_credentials": revoked_count }),
        )
        .await;

        return Json(json!({
            "state": next_state,
            "revoked_credentials": revoked_count,
        }))
        .into_response();
    }
    let val = state
        .mem
        .lock()
        .egress_policies
        .get(&key)
        .cloned()
        .unwrap_or_else(|| json!({ "state": "disabled" }));
    Json(val).into_response()
}

pub async fn database_jit_rules_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (principal, _) =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok(res) => res,
            Err(resp) => return resp,
        };
    let key = format!("{project_ref}:jit_rules");
    if matches!(method, Method::PUT | Method::POST | Method::PATCH) {
        let parsed: Value = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_JIT_RULES_JSON",
                    "Invalid JSON payload for JIT rules",
                )
            }
        };
        let scoped_user_id = parsed
            .get("user_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let incoming = parsed
            .get("user_roles")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let mut normalized_incoming = Vec::with_capacity(incoming.len());
        for mut item in incoming {
            let Some(obj) = item.as_object_mut() else {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_JIT_RULE_ENTRY",
                    "Each JIT rule must be a JSON object",
                );
            };
            if !obj.contains_key("user_id") {
                if let Some(uid) = scoped_user_id {
                    obj.insert("user_id".to_owned(), Value::String(uid.to_owned()));
                }
            }
            let uid = obj
                .get("user_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let role = obj
                .get("role")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if uid.is_empty() {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "MISSING_JIT_USER_ID",
                    "JIT rule requires non-empty user_id",
                );
            }
            if let Err(resp) = quote_pg_role_ident(role) {
                return resp;
            }
            if let Err(cidr_err) = parse_allowed_networks(&Value::Object(obj.clone())) {
                return json_error(StatusCode::BAD_REQUEST, "INVALID_JIT_CIDR", cidr_err);
            }
            normalized_incoming.push(Value::Object(obj.clone()));
        }

        let merged_roles = {
            let mut mem = state.mem.lock();
            let mut combined: BTreeMap<(String, String), Value> = BTreeMap::new();
            if let Some(existing_doc) = mem.egress_policies.get(&key) {
                if let Some(existing_arr) = existing_doc.get("user_roles").and_then(Value::as_array)
                {
                    for entry in existing_arr {
                        let e_uid = entry
                            .get("user_id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim();
                        let e_role = entry
                            .get("role")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim();
                        if !e_uid.is_empty()
                            && !e_role.is_empty()
                            && scoped_user_id.is_none_or(|target_uid| e_uid != target_uid)
                        {
                            combined.insert((e_uid.to_owned(), e_role.to_owned()), entry.clone());
                        }
                    }
                }
            }
            for entry in normalized_incoming {
                let e_uid = entry
                    .get("user_id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                let e_role = entry
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                combined.insert((e_uid, e_role), entry);
            }
            let list: Vec<Value> = combined.into_values().collect();
            let val = json!({ "user_roles": list });
            mem.egress_policies.insert(key, val.clone());
            val
        };

        let rule_count = merged_roles
            .get("user_roles")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        let audit = JitAuditContext {
            state: state.as_ref(),
            principal: &principal,
            project_ref: &project_ref,
            method: &method,
            uri: &uri,
            headers: &headers,
        };
        emit_jit_audit(
            &audit,
            "database.jit_rules.updated",
            StatusCode::OK,
            json!({ "rule_count": rule_count, "scoped_user_id": scoped_user_id }),
        )
        .await;

        return Json(merged_roles).into_response();
    }

    let val = state
        .mem
        .lock()
        .egress_policies
        .get(&key)
        .cloned()
        .unwrap_or_else(|| json!({ "user_roles": [] }));
    Json(val).into_response()
}

fn parse_rule_expires_at_ms(rule: &Value) -> Option<u64> {
    if let Some(num) = rule.get("expires_at").and_then(Value::as_u64) {
        return Some(num);
    }
    if let Some(num_f) = rule.get("expires_at").and_then(Value::as_f64) {
        if num_f.is_finite() && num_f > 0.0 {
            return Some(num_f as u64);
        }
    }
    if let Some(s) = rule.get("expires_at").and_then(Value::as_str) {
        if let Ok(parsed) = s.trim().parse::<u64>() {
            return Some(parsed);
        }
        if let Ok(ts) = s.trim().parse::<jiff::Timestamp>() {
            let ms = ts.as_millisecond();
            if ms > 0 {
                return Some(ms as u64);
            }
        }
    }
    None
}

pub async fn database_jit_credentials_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (principal, _) =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok(res) => res,
            Err(resp) => return resp,
        };

    let access_key = format!("{project_ref}:jit_access");
    let is_enabled = state
        .mem
        .lock()
        .egress_policies
        .get(&access_key)
        .and_then(|v| v.get("state"))
        .and_then(Value::as_str)
        == Some("enabled");
    if !is_enabled {
        return json_error(
            StatusCode::CONFLICT,
            "JIT_ACCESS_DISABLED",
            format!("Temporary JIT database access is disabled for project '{project_ref}'"),
        );
    }

    let user_id = body
        .get("user_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let target_role = body
        .get("role")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if user_id.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "MISSING_JIT_USER_ID",
            "user_id is required to issue a temporary JIT database credential",
        );
    }
    let quoted_target_role = match quote_pg_role_ident(target_role) {
        Ok(q) => q,
        Err(resp) => return resp,
    };

    let rules_key = format!("{project_ref}:jit_rules");
    let matched_rule = {
        let mem = state.mem.lock();
        mem.egress_policies
            .get(&rules_key)
            .and_then(|doc| doc.get("user_roles"))
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .find(|item| {
                        item.get("user_id").and_then(Value::as_str).map(str::trim) == Some(user_id)
                            && item.get("role").and_then(Value::as_str).map(str::trim)
                                == Some(target_role)
                    })
                    .cloned()
            })
    };
    let Some(rule) = matched_rule else {
        return json_error(
            StatusCode::FORBIDDEN,
            "JIT_RULE_NOT_FOUND",
            format!(
                "No active JIT temporary access rule authorizes user '{user_id}' for role '{target_role}'"
            ),
        );
    };

    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let Some(rule_expires_ms) = parse_rule_expires_at_ms(&rule) else {
        return json_error(
            StatusCode::FORBIDDEN,
            "JIT_RULE_EXPIRED",
            "Configured JIT rule does not have a valid future expiration timestamp",
        );
    };
    if rule_expires_ms <= now_ms {
        return json_error(
            StatusCode::FORBIDDEN,
            "JIT_RULE_EXPIRED",
            format!("JIT rule for user '{user_id}' and role '{target_role}' has expired"),
        );
    }

    let requested_lease_ms = body
        .get("ttl_seconds")
        .and_then(Value::as_u64)
        .map(|secs| secs.saturating_mul(1_000))
        .unwrap_or(DEFAULT_CREDENTIAL_LEASE_MS)
        .clamp(MIN_CREDENTIAL_LEASE_MS, DEFAULT_CREDENTIAL_LEASE_MS);
    let expires_at_ms = rule_expires_ms.min(now_ms.saturating_add(requested_lease_ms));

    let allowed_networks = match parse_allowed_networks(&rule) {
        Ok(nets) => nets,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "INVALID_JIT_CIDR", err),
    };

    let credential_id = Uuid::new_v4().to_string();
    let short_hex = credential_id.replace('-', "");
    let login_role = format!("sc_jit_{}", &short_hex[..16]);
    let password = match generate_ephemeral_password() {
        Ok(pw) => pw,
        Err(resp) => return resp,
    };

    let valid_until_iso = format_iso8601_utc_ms(expires_at_ms);
    let mut provisioned_in_pg = false;
    if state.meta_pool.is_some() && state.database_url.is_some() {
        let client = match resolve_tenant_client(&state, &project_ref).await {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let quoted_login = sqlparser::ast::Ident::with_quote('"', &login_role).to_string();
        let ddl = format!(
            "CREATE ROLE {quoted_login} WITH LOGIN PASSWORD {} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT VALID UNTIL {};
             GRANT {quoted_target_role} TO {quoted_login};",
            quote_pg_literal(&password),
            quote_pg_literal(&valid_until_iso),
        );
        if let Err(err) = client.batch_execute(&ddl).await {
            return json_error(
                StatusCode::BAD_GATEWAY,
                "JIT_ROLE_PROVISION_FAILED",
                format!("Failed to provision ephemeral PostgreSQL role '{login_role}': {err}"),
            );
        }
        provisioned_in_pg = true;
    }

    let bound_port = match state
        .jit_backend
        .bind_ephemeral(CreateBindingRequest {
            credential_id: credential_id.clone(),
            port: 0,
            expires_at_ms,
            allowed_networks,
        })
        .await
    {
        Ok(port) => port,
        Err(err) => {
            if provisioned_in_pg {
                drop_ephemeral_pg_role(&state, &project_ref, &login_role).await;
            }
            return json_error(
                StatusCode::BAD_GATEWAY,
                "JIT_GATEWAY_BIND_FAILED",
                format!("Failed to bind JIT database gateway listener: {err}"),
            );
        }
    };

    let db_name = expected_project_database_name(&project_ref);
    let pg_scheme = "postgresql";
    let connection_string = format!(
        "{pg_scheme}://{login_role}:{password}@{}:{bound_port}/{db_name}?sslmode=prefer",
        state.jit_public_host
    );

    let record = IssuedJitCredentialRecord {
        id: credential_id.clone(),
        project_ref: project_ref.clone(),
        user_id: user_id.to_owned(),
        login_role: login_role.clone(),
        target_role: target_role.to_owned(),
        bound_port,
        expires_at: expires_at_ms,
        provisioned_in_pg,
        created_at: crate::state::now_utc_iso(),
    };
    state
        .mem
        .lock()
        .jit_issued_credentials
        .entry(project_ref.clone())
        .or_default()
        .push(record);

    let audit = JitAuditContext {
        state: state.as_ref(),
        principal: &principal,
        project_ref: &project_ref,
        method: &method,
        uri: &uri,
        headers: &headers,
    };
    emit_jit_audit(
        &audit,
        "database.jit_credential.issued",
        StatusCode::CREATED,
        json!({
            "credential_id": credential_id,
            "user_id": user_id,
            "login_role": login_role,
            "target_role": target_role,
            "bound_port": bound_port,
            "expires_at": expires_at_ms,
            "provisioned_in_pg": provisioned_in_pg,
        }),
    )
    .await;

    (
        StatusCode::CREATED,
        Json(json!({
            "id": credential_id,
            "login_role": login_role,
            "role": target_role,
            "password": password,
            "expires_at": expires_at_ms,
            "bound_port": bound_port,
            "connection_string": connection_string,
        })),
    )
        .into_response()
}

pub async fn list_database_jit_credentials_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let items: Vec<IssuedJitCredentialRecord> = state
        .mem
        .lock()
        .jit_issued_credentials
        .get(&project_ref)
        .map(|list| {
            list.iter()
                .filter(|item| item.expires_at > now_ms)
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    Json(json!({
        "project_ref": project_ref,
        "credentials": items,
    }))
    .into_response()
}

pub async fn revoke_database_jit_credential_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, credential_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let (principal, _) =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok(res) => res,
            Err(resp) => return resp,
        };

    let removed = {
        let mut mem = state.mem.lock();
        mem.jit_issued_credentials
            .get_mut(&project_ref)
            .and_then(|list| {
                let pos = list.iter().position(|item| item.id == credential_id)?;
                Some(list.remove(pos))
            })
    };
    let Some(record) = removed else {
        return json_error(
            StatusCode::NOT_FOUND,
            "JIT_CREDENTIAL_NOT_FOUND",
            format!("JIT credential '{credential_id}' not found on project '{project_ref}'"),
        );
    };

    let gateway_released = state
        .jit_backend
        .release_ephemeral(&credential_id)
        .await
        .unwrap_or(false);
    if record.provisioned_in_pg {
        drop_ephemeral_pg_role(&state, &project_ref, &record.login_role).await;
    }

    let audit = JitAuditContext {
        state: state.as_ref(),
        principal: &principal,
        project_ref: &project_ref,
        method: &method,
        uri: &uri,
        headers: &headers,
    };
    emit_jit_audit(
        &audit,
        "database.jit_credential.revoked",
        StatusCode::OK,
        json!({
            "credential_id": credential_id,
            "login_role": record.login_role,
            "target_role": record.target_role,
            "gateway_released": gateway_released,
        }),
    )
    .await;

    Json(json!({
        "status": "ok",
        "revoked": true,
        "credential_id": credential_id,
        "gateway_released": gateway_released,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use parking_lot::Mutex;
    use std::sync::atomic::{AtomicU16, Ordering};
    use supacloud_meta_db::{
        CliSessionRecord, CliSessionScope, CollaboratorRole, ControlPlaneAuthResolver,
        InMemoryProjectCatalogStore, InMemoryStudioSessionStore, MemoryAuditSink,
        StudioSessionManager,
    };

    #[derive(Default)]
    struct MockJitBindingBackend {
        next_port: AtomicU16,
        active: Mutex<BTreeMap<String, CreateBindingRequest>>,
    }

    impl MockJitBindingBackend {
        fn new() -> Self {
            Self {
                next_port: AtomicU16::new(25432),
                active: Mutex::new(BTreeMap::new()),
            }
        }
    }

    impl JitBindingBackend for MockJitBindingBackend {
        fn bind_ephemeral<'a>(
            &'a self,
            req: CreateBindingRequest,
        ) -> BoxFuture<'a, Result<u16, String>> {
            Box::pin(async move {
                let policy = CompiledPolicy::from_input(&req.allowed_networks)?;
                if policy.networks.is_empty() {
                    return Err("empty networks".into());
                }
                let port = self.next_port.fetch_add(1, Ordering::SeqCst);
                self.active.lock().insert(req.credential_id.clone(), req);
                Ok(port)
            })
        }

        fn release_ephemeral<'a>(
            &'a self,
            credential_id: &'a str,
        ) -> BoxFuture<'a, Result<bool, String>> {
            Box::pin(async move { Ok(self.active.lock().remove(credential_id).is_some()) })
        }
    }

    fn bearer_headers(tok: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {tok}")).unwrap(),
        );
        h
    }

    #[tokio::test]
    async fn issues_audits_and_revokes_jit_credentials_behind_rbac_and_cidr_rules() {
        let sessions_store = Arc::new(InMemoryStudioSessionStore::new());
        let admin_tok = "sc_cli_root_jit_test_token_123456789";
        let viewer_tok = "sc_cli_viewer_jit_test_tok_123456789";
        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        sessions_store.insert_cli_session_for_test(
            admin_tok,
            CliSessionRecord {
                id: "s1".into(),
                username: "admin".into(),
                scope: CliSessionScope::Admin,
                project_ref: None,
                label: "root".into(),
                expires_at_ms: now_ms + 600_000,
            },
        );
        sessions_store.insert_cli_session_for_test(
            viewer_tok,
            CliSessionRecord {
                id: "s2".into(),
                username: "viewer-user".into(),
                scope: CliSessionScope::Admin,
                project_ref: None,
                label: "viewer".into(),
                expires_at_ms: now_ms + 600_000,
            },
        );

        let audit = Arc::new(MemoryAuditSink::new());
        let backend = Arc::new(MockJitBindingBackend::new());
        let auth = ControlPlaneAuthResolver::new(
            Some("master-tok".into()),
            StudioSessionManager::new(sessions_store, "admin", "pw"),
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let state = Arc::new(
            ControlBffState::new(
                auth,
                None,
                audit.clone(),
                "0123456789abcdef0123456789abcdef",
                "supacloud-edge-supervisor",
                format!("{}://127.0.0.1:8080", "http"),
                format!("{}://127.0.0.1:8081", "http"),
            )
            .with_jit_binding_backend(backend.clone()),
        );
        state.mem.lock().project_collaborators.insert(
            ("proj-demo".into(), "viewer-user".into()),
            (CollaboratorRole::Viewer, true, None),
        );

        // Ensure router builds cleanly with JIT routes registered.
        let _router = crate::build_control_bff_router(state.clone());

        let cred_uri: Uri = "/v1/projects/proj-demo/database/jit/credentials"
            .parse()
            .unwrap();
        let access_uri: Uri = "/v1/projects/proj-demo/database/jit-access"
            .parse()
            .unwrap();
        let rules_uri: Uri = "/v1/projects/proj-demo/database/jit".parse().unwrap();

        let denied_viewer = database_jit_credentials_handler(
            State(state.clone()),
            Path("proj-demo".into()),
            Method::POST,
            cred_uri.clone(),
            bearer_headers(viewer_tok),
            Json(json!({ "user_id": "user-1", "role": "app_reader" })),
        )
        .await;
        assert_eq!(denied_viewer.status(), StatusCode::FORBIDDEN);

        let disabled_resp = database_jit_credentials_handler(
            State(state.clone()),
            Path("proj-demo".into()),
            Method::POST,
            cred_uri.clone(),
            bearer_headers(admin_tok),
            Json(json!({ "user_id": "user-1", "role": "app_reader" })),
        )
        .await;
        assert_eq!(disabled_resp.status(), StatusCode::CONFLICT);

        let enable_resp = database_jit_access_handler(
            State(state.clone()),
            Path("proj-demo".into()),
            Method::PUT,
            access_uri.clone(),
            bearer_headers(admin_tok),
            Bytes::from(json!({ "state": "enabled" }).to_string()),
        )
        .await;
        assert_eq!(enable_resp.status(), StatusCode::OK);

        let forbidden_role = database_jit_rules_handler(
            State(state.clone()),
            Path("proj-demo".into()),
            Method::PUT,
            rules_uri.clone(),
            bearer_headers(admin_tok),
            Bytes::from(
                json!({
                    "user_id": "user-1",
                    "user_roles": [{ "role": "supabase_admin", "expires_at": now_ms + 86_400_000 }]
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(forbidden_role.status(), StatusCode::FORBIDDEN);

        let bad_cidr = database_jit_rules_handler(
            State(state.clone()),
            Path("proj-demo".into()),
            Method::PUT,
            rules_uri.clone(),
            bearer_headers(admin_tok),
            Bytes::from(
                json!({
                    "user_id": "user-1",
                    "user_roles": [{
                        "role": "app_reader",
                        "expires_at": now_ms + 86_400_000,
                        "allowed_networks": {
                            "allowed_cidrs": [{ "cidr": "not-a-cidr" }]
                        }
                    }]
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(bad_cidr.status(), StatusCode::BAD_REQUEST);

        let rule_resp = database_jit_rules_handler(
            State(state.clone()),
            Path("proj-demo".into()),
            Method::PUT,
            rules_uri.clone(),
            bearer_headers(admin_tok),
            Bytes::from(
                json!({
                    "user_id": "user-1",
                    "user_roles": [{
                        "role": "app_reader",
                        "expires_at": now_ms + 86_400_000,
                        "allowed_networks": {
                            "allowed_cidrs": [{ "cidr": "203.0.113.0/24" }],
                            "allowed_cidrs_v6": []
                        }
                    }]
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(rule_resp.status(), StatusCode::OK);

        // Issue two credentials: revoke the first explicitly, then let jit-access disable sweep the second.
        let issue_one = database_jit_credentials_handler(
            State(state.clone()),
            Path("proj-demo".into()),
            Method::POST,
            cred_uri.clone(),
            bearer_headers(admin_tok),
            Json(json!({ "user_id": "user-1", "role": "app_reader" })),
        )
        .await;
        assert_eq!(issue_one.status(), StatusCode::CREATED);
        let one_bytes = axum::body::to_bytes(issue_one.into_body(), 64 * 1024)
            .await
            .unwrap();
        let issued_one: Value = serde_json::from_slice(&one_bytes).unwrap();
        let cred_one_id = issued_one["id"].as_str().unwrap().to_owned();
        assert!(issued_one["login_role"]
            .as_str()
            .unwrap()
            .starts_with("sc_jit_"));
        assert_eq!(issued_one["role"], "app_reader");
        assert_eq!(issued_one["bound_port"], 25432);
        assert!(issued_one["connection_string"]
            .as_str()
            .unwrap()
            .contains(":25432/supa_proj-demo"));

        let issue_two = database_jit_credentials_handler(
            State(state.clone()),
            Path("proj-demo".into()),
            Method::POST,
            cred_uri.clone(),
            bearer_headers(admin_tok),
            Json(json!({ "user_id": "user-1", "role": "app_reader" })),
        )
        .await;
        assert_eq!(issue_two.status(), StatusCode::CREATED);
        let two_bytes = axum::body::to_bytes(issue_two.into_body(), 64 * 1024)
            .await
            .unwrap();
        let issued_two: Value = serde_json::from_slice(&two_bytes).unwrap();
        let cred_two_id = issued_two["id"].as_str().unwrap().to_owned();
        assert_eq!(backend.active.lock().len(), 2);

        // Viewer can list active issued credential metadata (no password field).
        let list_resp = list_database_jit_credentials_handler(
            State(state.clone()),
            Path("proj-demo".into()),
            Method::GET,
            cred_uri.clone(),
            bearer_headers(viewer_tok),
        )
        .await;
        assert_eq!(list_resp.status(), StatusCode::OK);
        let list_bytes = axum::body::to_bytes(list_resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        let listed: Value = serde_json::from_slice(&list_bytes).unwrap();
        assert_eq!(listed["credentials"].as_array().unwrap().len(), 2);

        // Explicit revocation releases cred_one_id immediately.
        let revoke_uri: Uri =
            format!("/v1/projects/proj-demo/database/jit/credentials/{cred_one_id}")
                .parse()
                .unwrap();
        let revoke_resp = revoke_database_jit_credential_handler(
            State(state.clone()),
            Path(("proj-demo".into(), cred_one_id.clone())),
            Method::DELETE,
            revoke_uri,
            bearer_headers(admin_tok),
        )
        .await;
        assert_eq!(revoke_resp.status(), StatusCode::OK);
        assert!(!backend.active.lock().contains_key(&cred_one_id));
        assert!(backend.active.lock().contains_key(&cred_two_id));

        // Disabling JIT access revokes remaining active credentials.
        let disable_resp = database_jit_access_handler(
            State(state.clone()),
            Path("proj-demo".into()),
            Method::PUT,
            access_uri,
            bearer_headers(admin_tok),
            Bytes::from(json!({ "state": "disabled" }).to_string()),
        )
        .await;
        assert_eq!(disable_resp.status(), StatusCode::OK);
        assert!(
            !backend.active.lock().contains_key(&cred_two_id),
            "disabling JIT access must release remaining active gateway bindings"
        );

        let events = audit.snapshot();
        assert!(events
            .iter()
            .any(|e| e.action == "database.jit_credential.issued"));
        assert!(events
            .iter()
            .any(|e| e.action == "database.jit_credential.revoked"));
        assert!(events
            .iter()
            .any(|e| e.action == "database.jit_access.updated"
                && e.metadata["revoked_credentials"] == 1));
    }
}
