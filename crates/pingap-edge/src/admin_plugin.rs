//! Loopback-authenticated Pingap Admin REST API plugin (`"pingap:admin"`),
//! handling live health/status probes, autonomous truth-source reconciliation
//! barriers (`/api/v1/reconcile`), frontend release & application activation
//! read-back verifiers, manual/Lego certificate deployment, and DAG config APIs.

use crate::compiler::{
    read_frontend_static_root, verify_application_activation, verify_application_activation_absent,
};
use crate::control_plane::handle_control_plane_request;
use crate::providers::{
    certificate_provider, compute_toml_sha256, reload_from_manager, validate_and_apply_config,
};
use crate::state_store::store_manual_certificate;
use crate::truth_source::{
    EdgeReconcileCoordinator, ReconcileRequest, parse_application_active_json,
};
use crate::world::{ApplicationActivationSpec, normalize_host};
use async_trait::async_trait;
use bytes::Bytes;
use http::{HeaderValue, Method, StatusCode, header};
use parking_lot::RwLock;
use pingap_config::{
    Category, CertificateConf, ConfigManager, LocationConf, MissingReference, PingapTomlConfig,
    PluginConf, ServerConf, UpstreamConf,
};
use pingap_core::{Ctx, HttpResponse, Plugin, PluginStep, RequestPluginResult};
use pingora::proxy::Session;
use serde::Deserialize;
use serde_json::{Value, json};
use std::borrow::Cow;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Deserialize)]
struct DeployCertificateRequest {
    project_ref: String,
    cert: String,
    key: String,
    domains: Vec<String>,
    existing_certificate_id: Option<String>,
}

pub struct SupacloudAdminPlugin {
    config_manager: Arc<ConfigManager>,
    reconciler: Arc<EdgeReconcileCoordinator>,
    bearer_token: Option<String>,
    start_time_sec: u64,
    last_hash: RwLock<String>,
}

impl SupacloudAdminPlugin {
    pub fn new(
        config_manager: Arc<ConfigManager>,
        reconciler: Arc<EdgeReconcileCoordinator>,
        bearer_token: Option<String>,
        initial_hash: String,
    ) -> Self {
        let start_time_sec = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Self {
            config_manager,
            reconciler,
            bearer_token: bearer_token
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            start_time_sec,
            last_hash: RwLock::new(initial_hash),
        }
    }

    pub fn set_active_hash(&self, hash: String) {
        *self.last_hash.write() = hash;
    }

    fn is_authorized(&self, session: &Session, path: &str) -> bool {
        if path == "/health" || path == "/ping" {
            return true;
        }
        let Some(ref expected) = self.bearer_token else {
            return true;
        };
        let Some(raw) = session
            .req_header()
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
        else {
            return false;
        };
        let provided = raw
            .strip_prefix("Bearer ")
            .or_else(|| raw.strip_prefix("bearer "))
            .map(str::trim)
            .unwrap_or("");
        constant_time_eq(provided.as_bytes(), expected.as_bytes())
    }

    async fn read_body_bytes(
        session: &mut Session,
        max_bytes: usize,
    ) -> Result<Vec<u8>, HttpResponse> {
        let mut out = Vec::new();
        loop {
            match session.read_request_body().await {
                Ok(Some(chunk)) => {
                    if out.len() + chunk.len() > max_bytes {
                        return Err(json_response(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            &json!({ "error": "request body exceeds maximum allowed size" }),
                        ));
                    }
                    out.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(err) => {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": format!("failed to read request body: {err}") }),
                    ));
                }
            }
        }
        Ok(out)
    }

    async fn handle_get_basic(&self) -> HttpResponse {
        let current = self.config_manager.get_current_config();
        let hash = self.last_hash.read().clone();
        json_response(
            StatusCode::OK,
            &json!({
                "status": "healthy",
                "version": env!("CARGO_PKG_VERSION"),
                "tls_backend": pingap_certificate::TLS_BACKEND,
                "config_hash": hash,
                "start_time": self.start_time_sec,
                "counts": {
                    "servers": current.servers.len(),
                    "locations": current.locations.len(),
                    "upstreams": current.upstreams.len(),
                    "plugins": current.plugins.len(),
                    "certificates": current.certificates.len(),
                }
            }),
        )
    }

    async fn handle_reconcile(&self, session: &mut Session) -> HttpResponse {
        let body = match Self::read_body_bytes(session, 16 * 1024 * 1024).await {
            Ok(b) => b,
            Err(resp) => return resp,
        };
        let req: ReconcileRequest = if body.iter().all(u8::is_ascii_whitespace) {
            ReconcileRequest::default()
        } else {
            match serde_json::from_slice(&body) {
                Ok(r) => r,
                Err(err) => {
                    return json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({
                            "ok": false,
                            "error_code": "INVALID_RECONCILE_PAYLOAD",
                            "error": format!("invalid reconcile JSON: {err}"),
                        }),
                    );
                }
            }
        };

        match self.reconciler.reconcile(req).await {
            Ok(receipt) => {
                self.set_active_hash(receipt.config_hash.clone());
                let val = serde_json::to_value(&receipt).unwrap_or_else(|_| json!({ "ok": true }));
                json_response(StatusCode::OK, &val)
            }
            Err(err) => {
                let status =
                    StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                json_response(
                    status,
                    &json!({
                        "ok": false,
                        "error_code": err.code,
                        "error": err.message,
                    }),
                )
            }
        }
    }

    fn handle_read_frontend(&self, project_ref: &str, deployment_id: &str) -> HttpResponse {
        let current = self.config_manager.get_current_config();
        match read_frontend_static_root(&current, project_ref, deployment_id) {
            Ok(static_root) => json_response(
                StatusCode::OK,
                &json!({
                    "ok": true,
                    "project_ref": project_ref,
                    "deployment_id": deployment_id,
                    "static_root": static_root,
                }),
            ),
            Err(err) => json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                &json!({
                    "ok": false,
                    "error_code": "FRONTEND_ROUTE_AMBIGUOUS",
                    "error": err,
                }),
            ),
        }
    }

    async fn handle_verify_application(&self, session: &mut Session, absent: bool) -> HttpResponse {
        let body = match Self::read_body_bytes(session, 4 * 1024 * 1024).await {
            Ok(b) => b,
            Err(resp) => return resp,
        };
        let Ok(val) = serde_json::from_slice::<Value>(&body) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "error": "invalid application verification JSON" }),
            );
        };
        let spec: ApplicationActivationSpec = if let Some(parsed) =
            parse_application_active_json(&val)
        {
            parsed
        } else {
            match serde_json::from_value::<ApplicationActivationSpec>(val) {
                Ok(s) => s,
                Err(err) => {
                    return json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "ok": false, "error": format!("invalid application payload: {err}") }),
                    );
                }
            }
        };

        let live = self.config_manager.get_current_config();
        let live_check = if absent {
            verify_application_activation_absent(&live, &spec)
        } else {
            verify_application_activation(&live, &spec)
        };
        if let Err(err) = live_check {
            return json_response(
                StatusCode::CONFLICT,
                &json!({
                    "ok": false,
                    "surface": "live",
                    "error": err,
                }),
            );
        }

        let durable = match self.reconciler.load_durable_running_config() {
            Ok(cfg) => cfg,
            Err(err) => {
                return json_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &json!({
                        "ok": false,
                        "surface": "durable",
                        "error": err,
                    }),
                );
            }
        };
        let durable_check = if absent {
            verify_application_activation_absent(&durable, &spec)
        } else {
            verify_application_activation(&durable, &spec)
        };
        if let Err(err) = durable_check {
            return json_response(
                StatusCode::CONFLICT,
                &json!({
                    "ok": false,
                    "surface": "durable",
                    "error": err,
                }),
            );
        }

        json_response(StatusCode::OK, &json!({ "ok": true }))
    }

    async fn handle_deploy_certificate(&self, session: &mut Session) -> HttpResponse {
        let body = match Self::read_body_bytes(session, 4 * 1024 * 1024).await {
            Ok(b) => b,
            Err(resp) => return resp,
        };
        let payload: DeployCertificateRequest = match serde_json::from_slice(&body) {
            Ok(p) => p,
            Err(err) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "ok": false, "error": format!("invalid certificate payload: {err}") }),
                );
            }
        };
        let domains: Vec<String> = payload
            .domains
            .iter()
            .map(|d| normalize_host(d))
            .filter(|d| !d.is_empty())
            .collect();
        let (cert_id, _, _) = match store_manual_certificate(
            self.reconciler.state_dir(),
            &payload.project_ref,
            &domains,
            &payload.cert,
            &payload.key,
            payload.existing_certificate_id.as_deref(),
        ) {
            Ok(res) => res,
            Err(err) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "ok": false, "error": err }),
                );
            }
        };
        self.reconciler
            .publish_cluster_certificate(
                &payload.project_ref,
                &cert_id,
                &domains,
                &payload.cert,
                &payload.key,
            )
            .await;

        match self
            .reconciler
            .reconcile(ReconcileRequest {
                project_ref: Some(payload.project_ref.clone()),
                ..Default::default()
            })
            .await
        {
            Ok(receipt) => {
                self.reconciler
                    .notify_cluster_reload(Some(&payload.project_ref), "admin_certificate_deploy");
                self.set_active_hash(receipt.config_hash.clone());
                json_response(
                    StatusCode::OK,
                    &json!({
                        "ok": true,
                        "certificate_id": cert_id,
                        "config_hash": receipt.config_hash,
                    }),
                )
            }
            Err(err) => {
                let status =
                    StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                json_response(
                    status,
                    &json!({
                        "ok": false,
                        "error_code": err.code,
                        "error": err.message,
                    }),
                )
            }
        }
    }

    async fn handle_get_configs(&self, accept_toml: bool) -> HttpResponse {
        match self.config_manager.load_all().await {
            Ok(doc) => {
                if accept_toml {
                    let text = doc.to_toml().unwrap_or_default();
                    HttpResponse::builder(StatusCode::OK)
                        .body(Bytes::from(text))
                        .header((
                            header::CONTENT_TYPE,
                            HeaderValue::from_static("application/toml; charset=utf-8"),
                        ))
                        .no_store()
                        .finish()
                } else {
                    let val = serde_json::to_value(&doc).unwrap_or_else(|_| json!({}));
                    let hash = compute_toml_sha256(&doc);
                    json_response(
                        StatusCode::OK,
                        &json!({
                            "config_hash": hash,
                            "config": val,
                        }),
                    )
                }
            }
            Err(err) => json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({ "error": err.to_string() }),
            ),
        }
    }

    async fn handle_get_category(&self, raw_cat: &str) -> HttpResponse {
        let Some(cat) = parse_category(raw_cat) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": format!("unknown config category '{raw_cat}'") }),
            );
        };
        let Ok(doc) = self.config_manager.load_all().await else {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({ "error": "failed to load stored configuration" }),
            );
        };
        let payload = match cat {
            Category::Basic => serde_json::to_value(&doc.basic).unwrap_or_else(|_| json!({})),
            Category::Server => serde_json::to_value(&doc.servers).unwrap_or_else(|_| json!({})),
            Category::Location => {
                serde_json::to_value(&doc.locations).unwrap_or_else(|_| json!({}))
            }
            Category::Upstream => {
                serde_json::to_value(&doc.upstreams).unwrap_or_else(|_| json!({}))
            }
            Category::Plugin => serde_json::to_value(&doc.plugins).unwrap_or_else(|_| json!({})),
            Category::Certificate => {
                serde_json::to_value(&doc.certificates).unwrap_or_else(|_| json!({}))
            }
            Category::Storage => serde_json::to_value(&doc.storages).unwrap_or_else(|_| json!({})),
        };
        json_response(StatusCode::OK, &payload)
    }

    async fn handle_import(&self, session: &mut Session) -> HttpResponse {
        let body = match Self::read_body_bytes(session, 16 * 1024 * 1024).await {
            Ok(b) => b,
            Err(resp) => return resp,
        };
        let Ok(text) = std::str::from_utf8(&body) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "config body must be valid UTF-8" }),
            );
        };
        let content_type = session
            .req_header()
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");

        let toml_doc: PingapTomlConfig =
            if content_type.contains("application/json") || text.trim_start().starts_with('{') {
                match serde_json::from_str::<PingapTomlConfig>(text) {
                    Ok(d) => d,
                    Err(err) => {
                        return json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": format!("invalid Pingap JSON config: {err}") }),
                        );
                    }
                }
            } else {
                match PingapTomlConfig::from_toml(text) {
                    Ok(d) => d,
                    Err(err) => {
                        return json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": format!("invalid Pingap TOML config: {err}") }),
                        );
                    }
                }
            };

        let _guard = self.config_manager.lock_current_config().await;
        let running = match toml_doc.to_running_config(MissingReference::Keep) {
            Ok(cfg) => cfg,
            Err(err) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": format!("invalid running config: {err}") }),
                );
            }
        };

        let previous = self.config_manager.get_current_config();
        let hash = match validate_and_apply_config(&self.config_manager, &running) {
            Ok(h) => h,
            Err(err) => {
                return json_response(StatusCode::BAD_REQUEST, &json!({ "error": err }));
            }
        };

        if let Err(err) = self.config_manager.save_all(&toml_doc).await {
            let _ = validate_and_apply_config(&self.config_manager, &previous);
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({ "error": format!("failed to persist imported config: {err}") }),
            );
        }

        let canonical_hash = compute_toml_sha256(&toml_doc);
        let final_hash = if canonical_hash.is_empty() {
            hash
        } else {
            canonical_hash
        };
        self.set_active_hash(final_hash.clone());
        json_response(
            StatusCode::OK,
            &json!({
                "ok": true,
                "config_hash": final_hash,
            }),
        )
    }

    async fn handle_upsert_item(
        &self,
        raw_cat: &str,
        name: &str,
        session: &mut Session,
    ) -> HttpResponse {
        let Some(cat) = parse_category(raw_cat) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": format!("unknown config category '{raw_cat}'") }),
            );
        };
        let body = match Self::read_body_bytes(session, 4 * 1024 * 1024).await {
            Ok(b) => b,
            Err(resp) => return resp,
        };
        let Ok(text) = std::str::from_utf8(&body) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "body must be valid UTF-8" }),
            );
        };
        let is_json = text.trim_start().starts_with('{');

        let write_result: Result<(), String> = match cat {
            Category::Server => match parse_item::<ServerConf>(text, is_json) {
                Ok(val) => self
                    .config_manager
                    .update(Category::Server, name, &val)
                    .await
                    .map_err(|e| e.to_string()),
                Err(e) => Err(e),
            },
            Category::Location => match parse_item::<LocationConf>(text, is_json) {
                Ok(val) => self
                    .config_manager
                    .update(Category::Location, name, &val)
                    .await
                    .map_err(|e| e.to_string()),
                Err(e) => Err(e),
            },
            Category::Upstream => match parse_item::<UpstreamConf>(text, is_json) {
                Ok(val) => self
                    .config_manager
                    .update(Category::Upstream, name, &val)
                    .await
                    .map_err(|e| e.to_string()),
                Err(e) => Err(e),
            },
            Category::Plugin => match parse_item::<PluginConf>(text, is_json) {
                Ok(val) => self
                    .config_manager
                    .update(Category::Plugin, name, &val)
                    .await
                    .map_err(|e| e.to_string()),
                Err(e) => Err(e),
            },
            Category::Certificate => match parse_item::<CertificateConf>(text, is_json) {
                Ok(val) => self
                    .config_manager
                    .update(Category::Certificate, name, &val)
                    .await
                    .map_err(|e| e.to_string()),
                Err(e) => Err(e),
            },
            Category::Basic | Category::Storage => Err(format!(
                "direct item update unsupported for '{raw_cat}'; use /api/configs/import"
            )),
        };

        if let Err(err) = write_result {
            return json_response(StatusCode::BAD_REQUEST, &json!({ "error": err }));
        }

        match reload_from_manager(&self.config_manager).await {
            Ok(hash) => {
                self.set_active_hash(hash.clone());
                json_response(StatusCode::OK, &json!({ "ok": true, "config_hash": hash }))
            }
            Err(err) => json_response(StatusCode::BAD_REQUEST, &json!({ "error": err })),
        }
    }

    async fn handle_delete_item(&self, raw_cat: &str, name: &str) -> HttpResponse {
        let Some(cat) = parse_category(raw_cat) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": format!("unknown config category '{raw_cat}'") }),
            );
        };
        if let Err(err) = self.config_manager.delete(cat, name).await {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": err.to_string() }),
            );
        }
        match reload_from_manager(&self.config_manager).await {
            Ok(hash) => {
                self.set_active_hash(hash.clone());
                json_response(StatusCode::OK, &json!({ "ok": true, "config_hash": hash }))
            }
            Err(err) => json_response(StatusCode::BAD_REQUEST, &json!({ "error": err })),
        }
    }

    fn handle_get_certificates(&self) -> HttpResponse {
        let certs = certificate_provider().list();
        let mut items = Vec::with_capacity(certs.len());
        for (domain, cert) in certs.iter() {
            items.push(json!({
                "domain": domain,
                "name": cert.name,
                "not_before": cert.info.as_ref().map(|i| i.not_before),
                "not_after": cert.info.as_ref().map(|i| i.not_after),
                "issuer": cert.info.as_ref().map(|i| i.issuer.clone()),
                "acme": cert.info.as_ref().and_then(|i| i.acme.clone()),
            }));
        }
        items.sort_by(|a, b| {
            a.get("domain")
                .and_then(Value::as_str)
                .cmp(&b.get("domain").and_then(Value::as_str))
        });
        json_response(StatusCode::OK, &json!({ "certificates": items }))
    }
}

fn parse_item<T: serde::de::DeserializeOwned>(text: &str, is_json: bool) -> Result<T, String> {
    if is_json {
        serde_json::from_str::<T>(text).map_err(|e| format!("invalid JSON payload: {e}"))
    } else {
        toml::from_str::<T>(text).map_err(|e| format!("invalid TOML payload: {e}"))
    }
}

fn parse_category(raw: &str) -> Option<Category> {
    match raw {
        "basic" => Some(Category::Basic),
        "server" | "servers" => Some(Category::Server),
        "location" | "locations" => Some(Category::Location),
        "upstream" | "upstreams" => Some(Category::Upstream),
        "plugin" | "plugins" => Some(Category::Plugin),
        "certificate" | "certificates" => Some(Category::Certificate),
        "storage" | "storages" => Some(Category::Storage),
        _ => None,
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    use subtle::ConstantTimeEq as _;
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

fn json_response(status: StatusCode, body: &Value) -> HttpResponse {
    let encoded = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    HttpResponse::builder(status)
        .body(Bytes::from(encoded))
        .header((
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        ))
        .no_store()
        .finish()
}

#[async_trait]
impl Plugin for SupacloudAdminPlugin {
    fn config_key(&self) -> Cow<'_, str> {
        Cow::Borrowed("supacloud:admin:v1")
    }

    async fn handle_request(
        &self,
        step: PluginStep,
        session: &mut Session,
        _ctx: &mut Ctx,
    ) -> pingora::Result<RequestPluginResult> {
        if step != PluginStep::Request {
            return Ok(RequestPluginResult::Skipped);
        }
        let path = session.req_header().uri.path().to_owned();
        if !self.is_authorized(session, &path) {
            return Ok(RequestPluginResult::Respond(json_response(
                StatusCode::UNAUTHORIZED,
                &json!({ "error": "unauthorized" }),
            )));
        }
        let method = session.req_header().method.clone();
        let accept_toml = session
            .req_header()
            .headers
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.contains("application/toml"));

        if path.starts_with("/api/v1/projects/")
            || (path.starts_with("/api/v1/gateway/") && path != "/api/v1/gateway/reconcile")
            || path == "/api/v1/applications/validate-route"
        {
            let body = match Self::read_body_bytes(session, 4 * 1024 * 1024).await {
                Ok(b) => b,
                Err(err_resp) => return Ok(RequestPluginResult::Respond(err_resp)),
            };
            if let Some((cp_resp, maybe_hash)) =
                handle_control_plane_request(&self.reconciler, &method, &path, &body).await
            {
                if let Some(h) = maybe_hash {
                    self.set_active_hash(h);
                }
                return Ok(RequestPluginResult::Respond(cp_resp));
            }
        }

        let resp = match (method, path.as_str()) {
            (Method::GET, "/health") | (Method::GET, "/api/basic") => self.handle_get_basic().await,
            (Method::GET, "/ping") => HttpResponse::text("pong"),
            (Method::POST, "/api/v1/reconcile") | (Method::POST, "/api/v1/gateway/reconcile") => {
                self.handle_reconcile(session).await
            }
            (Method::POST, "/api/v1/applications/verify") => {
                self.handle_verify_application(session, false).await
            }
            (Method::POST, "/api/v1/applications/verify-absent") => {
                self.handle_verify_application(session, true).await
            }
            (Method::POST, "/api/v1/certificates/deploy") => {
                self.handle_deploy_certificate(session).await
            }
            (Method::POST, "/api/v1/telemetry/compat-drain") => {
                let deltas = supacloud_contracts::drain_deprecated_contract_signal_deltas();
                json_response(
                    StatusCode::OK,
                    &json!({ "plane": "edge-gateway", "deltas": deltas }),
                )
            }
            (Method::GET, p) if p.starts_with("/api/v1/frontends/") => {
                let tail = p
                    .trim_start_matches("/api/v1/frontends/")
                    .trim_end_matches('/');
                if let Some((proj, dep)) = tail.split_once('/')
                    && !proj.is_empty()
                    && !dep.is_empty()
                    && !dep.contains('/')
                {
                    self.handle_read_frontend(proj, dep)
                } else {
                    json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "expected /api/v1/frontends/{project_ref}/{deployment_id}" }),
                    )
                }
            }
            (Method::GET, "/api/configs") | (Method::GET, "/api/configs/") => {
                self.handle_get_configs(accept_toml).await
            }
            (Method::POST, "/api/configs/import") | (Method::PUT, "/api/configs/import") => {
                self.handle_import(session).await
            }
            (Method::GET, "/api/certificates") => self.handle_get_certificates(),
            (m, p) if p.starts_with("/api/configs/") => {
                let tail = p.trim_start_matches("/api/configs/").trim_end_matches('/');
                if let Some((cat, name)) = tail.split_once('/') {
                    match m {
                        Method::POST | Method::PUT => {
                            self.handle_upsert_item(cat, name, session).await
                        }
                        Method::DELETE => self.handle_delete_item(cat, name).await,
                        _ => json_response(
                            StatusCode::METHOD_NOT_ALLOWED,
                            &json!({ "error": "method not allowed" }),
                        ),
                    }
                } else if m == Method::GET && !tail.is_empty() {
                    self.handle_get_category(tail).await
                } else {
                    json_response(
                        StatusCode::NOT_FOUND,
                        &json!({ "error": "admin endpoint not found" }),
                    )
                }
            }
            _ => json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "admin endpoint not found" }),
            ),
        };

        Ok(RequestPluginResult::Respond(resp))
    }
}
