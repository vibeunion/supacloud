//! Pure-Rust IoT MQTT 5.0 (compatible with `rmqtt` + `supacloud-mqtt-ingress`) Broker,
//! Idempotent `RMQTT -> PGMQ` Queue Ingress, `rmqtt-auth-http` Hooks, and Downlink Publish API.
//!
//! Aligns byte-for-byte with `crates/data-gateway/src/mqtt_ingress/main.rs`:
//! - Uplink topics: `tenants/{project_ref}/{jobs|queues}/{queue}[/{subtopic}]` (QoS 1, retain=false)
//! - Required MQTT 5.0 `User-Property`: unique `job_key` matching `^[A-Za-z0-9_.:@-]{1,195}$`
//! - Durable JSON envelope: `{"source":"rmqtt","topic":topic,"subtopic":subtopic,"qos":1,"retain":false,"user_properties":props,"data":data}`
//! - Idempotent enqueue via `pgmq_public.send_idempotent(queue, body, 'mqtt:' || job_key, 0)`
//! - Publishes receipt to `tenants/{project_ref}/receipts/{queue}/{job_key}` (or `/receipts/rejected`)
//!   BEFORE sending `PUBACK` back to the device.

use crate::project_state::{resolve_standalone_credential, ProjectSecrets};
use axum::body::Bytes as AxumBytes;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use bytes::{Bytes, BytesMut};
use dashmap::DashMap;
use deadpool_postgres::Pool;
use rumqttc::v5::mqttbytes::v5::{
    ConnAck, ConnectReturnCode, Packet, PingResp, PubAck, PubAckReason, Publish, PublishProperties,
    SubAck, SubscribeReasonCode, UnsubAck, UnsubAckReason,
};
use rumqttc::v5::mqttbytes::QoS;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use uuid::Uuid;

const MAX_MQTT_PACKET_BYTES: u32 = 1024 * 1024;

#[derive(Clone)]
struct ConnectedClient {
    tx: mpsc::Sender<Vec<u8>>,
    subscriptions: Arc<parking_lot::RwLock<Vec<String>>>,
    next_pkid: Arc<AtomicU16>,
}

pub struct MqttPlaneState {
    pub pool: Pool,
    pub secrets: ProjectSecrets,
    pub bound_port: Option<u16>,
    pub external_broker_url: Option<String>,
    pub rmqtt_http_api_url: Option<String>,
    pub http: reqwest::Client,
    clients: DashMap<String, ConnectedClient>,
}

impl MqttPlaneState {
    pub fn new(pool: Pool, secrets: ProjectSecrets, http: reqwest::Client) -> Self {
        let rmqtt_http_api_url = std::env::var("RMQTT_HTTP_API_URL")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty());
        Self {
            pool,
            secrets: secrets.with_derived_opaque_keys(),
            bound_port: None,
            external_broker_url: None,
            rmqtt_http_api_url,
            http,
            clients: DashMap::new(),
        }
    }

    pub fn mode_label(&self) -> &'static str {
        if self.bound_port.is_some() {
            "builtin-rust-mqtt5"
        } else if self.external_broker_url.is_some() {
            "external-rmqtt-ingress"
        } else {
            "disabled"
        }
    }

    pub async fn start_builtin_broker(
        self: &Arc<Self>,
        host: &str,
        port: u16,
    ) -> Result<u16, String> {
        let addr: SocketAddr = format!("{host}:{port}")
            .parse()
            .map_err(|e| format!("invalid MQTT bind address {host}:{port}: {e}"))?;
        let listener = TcpListener::bind(addr)
            .await
            .map_err(|e| format!("failed to bind MQTT broker on {addr}: {e}"))?;
        let bound = listener.local_addr().map_err(|e| e.to_string())?.port();
        let state = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                let Ok((stream, _peer)) = listener.accept().await else {
                    break;
                };
                let conn_state = Arc::clone(&state);
                tokio::spawn(async move {
                    let _ = handle_mqtt_connection(conn_state, stream).await;
                });
            }
        });
        Ok(bound)
    }

    pub fn start_external_rmqtt_ingress(self: &Arc<Self>, broker_url: &str) -> Result<(), String> {
        let parsed = url::Url::parse(broker_url)
            .map_err(|e| format!("invalid MQTT broker URL '{broker_url}': {e}"))?;
        let host = parsed.host_str().unwrap_or("127.0.0.1").to_owned();
        let port = parsed.port().unwrap_or(1883);
        let state = Arc::clone(self);
        tokio::spawn(async move {
            let mut opts = rumqttc::v5::MqttOptions::new(
                format!("sc-ingress-{}", &Uuid::new_v4().simple().to_string()[..8]),
                host,
                port,
            );
            opts.set_credentials(
                format!("proj:{}", state.secrets.project_ref),
                state.secrets.secret_key.clone(),
            );
            let (client, mut eventloop) = rumqttc::v5::AsyncClient::new(opts, 64);
            let project_ref = state.secrets.project_ref.clone();
            let _ = client
                .subscribe(format!("tenants/{project_ref}/jobs/#"), QoS::AtLeastOnce)
                .await;
            let _ = client
                .subscribe(format!("tenants/{project_ref}/queues/#"), QoS::AtLeastOnce)
                .await;
            loop {
                match eventloop.poll().await {
                    Ok(rumqttc::v5::Event::Incoming(rumqttc::v5::Incoming::Publish(pkt))) => {
                        let (receipt_topic, receipt_json) =
                            ingest_mqtt_publish_to_pgmq(&state.pool, &project_ref, &pkt).await;
                        let _ = client
                            .publish(
                                receipt_topic,
                                QoS::AtLeastOnce,
                                false,
                                receipt_json.to_string(),
                            )
                            .await;
                    }
                    Ok(_) => {}
                    Err(_) => {
                        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    }
                }
            }
        });
        Ok(())
    }

    pub fn fanout_publish(
        &self,
        topic: &str,
        payload: &[u8],
        qos: QoS,
        user_properties: Vec<(String, String)>,
    ) -> usize {
        let mut delivered = 0usize;
        for entry in self.clients.iter() {
            let matched = entry
                .value()
                .subscriptions
                .read()
                .iter()
                .any(|f| mqtt_topic_matches(f, topic));
            if !matched {
                continue;
            }
            let props = (!user_properties.is_empty()).then(|| PublishProperties {
                user_properties: user_properties.clone(),
                ..Default::default()
            });
            let mut pkt = Publish::new(topic, qos, Bytes::copy_from_slice(payload), props);
            if qos != QoS::AtMostOnce {
                let raw = entry.value().next_pkid.fetch_add(1, Ordering::Relaxed);
                pkt.pkid = if raw == 0 { 1 } else { raw };
            }
            let mut out = BytesMut::new();
            if Packet::Publish(pkt)
                .write(&mut out, Some(MAX_MQTT_PACKET_BYTES))
                .is_ok()
                && entry.value().tx.try_send(out.to_vec()).is_ok()
            {
                delivered += 1;
            }
        }
        delivered
    }
}

pub fn mqtt_topic_matches(filter: &str, topic: &str) -> bool {
    let f_parts: Vec<&str> = filter.split('/').collect();
    let t_parts: Vec<&str> = topic.split('/').collect();
    let mut i = 0usize;
    while i < f_parts.len() {
        let f = f_parts[i];
        if f == "#" {
            return true;
        }
        if i >= t_parts.len() {
            return false;
        }
        if f != "+" && f != t_parts[i] {
            return false;
        }
        i += 1;
    }
    i == t_parts.len()
}

fn is_valid_mqtt_job_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 195
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:@-".contains(&b))
}

fn is_valid_mqtt_queue_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

fn verify_mqtt_credentials(secrets: &ProjectSecrets, username: &str, password: &str) -> bool {
    if let Ok(env_pw) = std::env::var("SUPACLOUD_MQTT_PASSWORD") {
        if !env_pw.is_empty() && password == env_pw {
            return true;
        }
    }
    let expected_user = format!("proj:{}", secrets.project_ref);
    let user_ok = username.is_empty()
        || username == expected_user
        || username == "proj:local"
        || username == "proj:default"
        || username.starts_with(&format!("proj:{}:", secrets.project_ref));
    if !user_ok {
        return false;
    }
    if password == secrets.secret_key || password == secrets.publishable_key {
        return true;
    }
    resolve_standalone_credential(Some(password), secrets).is_ok()
}

fn is_topic_allowed_for_project(project_ref: &str, topic: &str, is_publish: bool) -> bool {
    let prefix = format!("tenants/{project_ref}/");
    let local_ok = topic.starts_with(&prefix)
        || topic.starts_with("tenants/local/")
        || topic.starts_with("tenants/default/");
    if !local_ok {
        return false;
    }
    if is_publish && topic.split('/').nth(2) == Some("receipts") {
        return false;
    }
    true
}

fn decode_uplink_job(
    project_ref: &str,
    packet: &Publish,
) -> Result<(String, String, Value), &'static str> {
    if packet.qos != QoS::AtLeastOnce || packet.retain {
        return Err("qos1_non_retain_required");
    }
    let topic = std::str::from_utf8(&packet.topic).map_err(|_| "invalid_topic_utf8")?;
    let mut parts = topic.splitn(5, '/');
    if parts.next() != Some("tenants") {
        return Err("invalid_topic_prefix");
    }
    let topic_ref = parts.next().unwrap_or("");
    if topic_ref != project_ref && topic_ref != "local" && topic_ref != "default" {
        return Err("unauthorized_tenant_topic");
    }
    if !matches!(parts.next(), Some("jobs" | "queues")) {
        return Err("invalid_topic_lane");
    }
    let queue = parts.next().unwrap_or("").to_owned();
    if !is_valid_mqtt_queue_name(&queue) {
        return Err("invalid_queue_name");
    }
    let subtopic = parts.next().map(ToOwned::to_owned);

    let props = packet
        .properties
        .as_ref()
        .ok_or("missing_user_properties")?;
    let mut properties = BTreeMap::new();
    for (name, value) in &props.user_properties {
        if properties.insert(name.as_str(), value.as_str()).is_some() {
            return Err("duplicate_user_property");
        }
    }
    let job_key = (*properties.get("job_key").ok_or("missing_job_key")?).to_owned();
    if !is_valid_mqtt_job_key(&job_key) {
        return Err("invalid_job_key");
    }

    let raw = std::str::from_utf8(&packet.payload).map_err(|_| "invalid_payload_utf8")?;
    let data = serde_json::from_str::<Value>(raw).unwrap_or_else(|_| Value::String(raw.to_owned()));
    let body = json!({
        "source": "rmqtt",
        "topic": topic,
        "subtopic": subtopic,
        "qos": 1,
        "retain": false,
        "user_properties": properties,
        "data": data,
    });
    Ok((queue, job_key, body))
}

async fn ingest_mqtt_publish_to_pgmq(
    pool: &Pool,
    project_ref: &str,
    packet: &Publish,
) -> (String, Value) {
    let (queue, job_key, body) = match decode_uplink_job(project_ref, packet) {
        Ok(v) => v,
        Err(reason) => {
            return (
                format!("tenants/{project_ref}/receipts/rejected"),
                json!({ "queued": false, "error": reason }),
            );
        }
    };
    let receipt_topic = format!("tenants/{project_ref}/receipts/{queue}/{job_key}");
    let Ok(client) = pool.get().await else {
        return (
            receipt_topic,
            json!({ "queued": false, "job_key": job_key, "error": "db_unavailable" }),
        );
    };
    let _ = client
        .execute("SELECT pgmq.create($1::text)", &[&queue])
        .await;
    let mqtt_key = format!("mqtt:{job_key}");
    match client
        .query_one(
            "SELECT r.msg_id FROM pgmq_public.send_idempotent($1::text, $2::jsonb, $3::text, 0) AS r",
            &[&queue, &body, &mqtt_key],
        )
        .await
    {
        Ok(row) => {
            let msg_id: String = row.get(0);
            (
                receipt_topic,
                json!({ "queued": true, "job_key": job_key, "cell": "local", "msg_id": msg_id }),
            )
        }
        Err(_) => (
            receipt_topic,
            json!({ "queued": false, "job_key": job_key, "error": "invalid_message_or_key_conflict" }),
        ),
    }
}

fn encode_packet(pkt: &Packet) -> Option<Vec<u8>> {
    let mut out = BytesMut::new();
    pkt.write(&mut out, Some(MAX_MQTT_PACKET_BYTES)).ok()?;
    Some(out.to_vec())
}

async fn handle_mqtt_connection(state: Arc<MqttPlaneState>, stream: TcpStream) -> Result<(), ()> {
    let (mut reader, mut writer) = stream.into_split();
    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(128);
    let writer_task = tokio::spawn(async move {
        while let Some(buf) = out_rx.recv().await {
            if writer.write_all(&buf).await.is_err() {
                break;
            }
        }
    });

    let mut read_buf = BytesMut::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let mut client_id: Option<String> = None;
    let subs = Arc::new(parking_lot::RwLock::new(Vec::<String>::new()));

    loop {
        let n = reader.read(&mut tmp).await.map_err(|_| ())?;
        if n == 0 {
            break;
        }
        read_buf.extend_from_slice(&tmp[..n]);
        loop {
            let pkt = match Packet::read(&mut read_buf, Some(MAX_MQTT_PACKET_BYTES)) {
                Ok(p) => p,
                Err(rumqttc::v5::mqttbytes::Error::InsufficientBytes(_)) => break,
                Err(_) => {
                    if let Some(cid) = client_id.take() {
                        state.clients.remove(&cid);
                    }
                    writer_task.abort();
                    return Err(());
                }
            };
            match pkt {
                Packet::Connect(conn, _will, login) => {
                    let (u, p) = login
                        .as_ref()
                        .map(|l| (l.username.as_str(), l.password.as_str()))
                        .unwrap_or(("", ""));
                    if !verify_mqtt_credentials(&state.secrets, u, p) {
                        let ack = Packet::ConnAck(ConnAck {
                            session_present: false,
                            code: ConnectReturnCode::NotAuthorized,
                            properties: None,
                        });
                        if let Some(bytes) = encode_packet(&ack) {
                            let _ = out_tx.send(bytes).await;
                        }
                        break;
                    }
                    let cid = if conn.client_id.is_empty() {
                        format!("mqtt-{}", &Uuid::new_v4().simple().to_string()[..12])
                    } else {
                        conn.client_id.clone()
                    };
                    state.clients.insert(
                        cid.clone(),
                        ConnectedClient {
                            tx: out_tx.clone(),
                            subscriptions: Arc::clone(&subs),
                            next_pkid: Arc::new(AtomicU16::new(1)),
                        },
                    );
                    client_id = Some(cid);
                    let ack = Packet::ConnAck(ConnAck {
                        session_present: false,
                        code: ConnectReturnCode::Success,
                        properties: None,
                    });
                    if let Some(bytes) = encode_packet(&ack) {
                        let _ = out_tx.send(bytes).await;
                    }
                }
                Packet::Subscribe(sub) => {
                    if client_id.is_none() {
                        break;
                    }
                    let mut codes = Vec::with_capacity(sub.filters.len());
                    {
                        let mut sub_guard = subs.write();
                        for f in &sub.filters {
                            if f.path.starts_with("tenants/")
                                && !is_topic_allowed_for_project(
                                    &state.secrets.project_ref,
                                    &f.path,
                                    false,
                                )
                            {
                                codes.push(SubscribeReasonCode::NotAuthorized);
                                continue;
                            }
                            if !sub_guard.contains(&f.path) {
                                sub_guard.push(f.path.clone());
                            }
                            codes.push(SubscribeReasonCode::Success(f.qos));
                        }
                    }
                    let ack = Packet::SubAck(SubAck {
                        pkid: sub.pkid,
                        return_codes: codes,
                        properties: None,
                    });
                    if let Some(bytes) = encode_packet(&ack) {
                        let _ = out_tx.send(bytes).await;
                    }
                }
                Packet::Unsubscribe(unsub) => {
                    let mut reasons = Vec::with_capacity(unsub.filters.len());
                    {
                        let mut sub_guard = subs.write();
                        for t in &unsub.filters {
                            sub_guard.retain(|s| s != t);
                            reasons.push(UnsubAckReason::Success);
                        }
                    }
                    let ack = Packet::UnsubAck(UnsubAck {
                        pkid: unsub.pkid,
                        reasons,
                        properties: None,
                    });
                    if let Some(bytes) = encode_packet(&ack) {
                        let _ = out_tx.send(bytes).await;
                    }
                }
                Packet::Publish(pub_pkt) => {
                    if client_id.is_none() {
                        break;
                    }
                    let topic = std::str::from_utf8(&pub_pkt.topic).unwrap_or("");
                    if !is_topic_allowed_for_project(&state.secrets.project_ref, topic, true) {
                        if pub_pkt.qos == QoS::AtLeastOnce {
                            let mut ack = PubAck::new(pub_pkt.pkid, None);
                            ack.reason = PubAckReason::NotAuthorized;
                            if let Some(bytes) = encode_packet(&Packet::PubAck(ack)) {
                                let _ = out_tx.send(bytes).await;
                            }
                        }
                        continue;
                    }
                    let is_queue_lane = topic
                        .split('/')
                        .nth(2)
                        .is_some_and(|l| l == "jobs" || l == "queues");
                    if is_queue_lane {
                        let (receipt_topic, receipt_val) = ingest_mqtt_publish_to_pgmq(
                            &state.pool,
                            &state.secrets.project_ref,
                            &pub_pkt,
                        )
                        .await;
                        state.fanout_publish(
                            &receipt_topic,
                            receipt_val.to_string().as_bytes(),
                            QoS::AtLeastOnce,
                            Vec::new(),
                        );
                    } else {
                        let user_props = pub_pkt
                            .properties
                            .as_ref()
                            .map(|p| p.user_properties.clone())
                            .unwrap_or_default();
                        state.fanout_publish(topic, &pub_pkt.payload, pub_pkt.qos, user_props);
                    }
                    if pub_pkt.qos == QoS::AtLeastOnce {
                        let ack = PubAck::new(pub_pkt.pkid, None);
                        if let Some(bytes) = encode_packet(&Packet::PubAck(ack)) {
                            let _ = out_tx.send(bytes).await;
                        }
                    }
                }
                Packet::PingReq(_) => {
                    if let Some(bytes) = encode_packet(&Packet::PingResp(PingResp)) {
                        let _ = out_tx.send(bytes).await;
                    }
                }
                Packet::Disconnect(_) => {
                    if let Some(cid) = client_id.take() {
                        state.clients.remove(&cid);
                    }
                    writer_task.abort();
                    return Ok(());
                }
                _ => {}
            }
        }
    }

    if let Some(cid) = client_id.take() {
        state.clients.remove(&cid);
    }
    writer_task.abort();
    Ok(())
}

// ---------------------------------------------------------------------------
// HTTP `rmqtt-auth-http` Hooks & `@Job` Downlink MQTT 5.0 Publish API
// ---------------------------------------------------------------------------

fn rmqtt_plain_reply(body: &'static str, cache_forever: bool) -> Response {
    let mut resp = (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        body,
    )
        .into_response();
    if cache_forever {
        resp.headers_mut()
            .insert("x-cache", HeaderValue::from_static("-1"));
    }
    resp
}

fn parse_rmqtt_params(uri: &Uri, headers: &HeaderMap, body: &AxumBytes) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(q) = uri.query() {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            map.insert(k.into_owned(), v.into_owned());
        }
    }
    if body.is_empty() {
        return map;
    }
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ct.contains("application/json") || body.first() == Some(&b'{') {
        if let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(body) {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    map.insert(k, s.to_owned());
                } else if !v.is_null() {
                    map.insert(k, v.to_string());
                }
            }
            return map;
        }
    }
    for (k, v) in url::form_urlencoded::parse(body.as_ref()) {
        map.insert(k.into_owned(), v.into_owned());
    }
    map
}

async fn rmqtt_auth_hook(
    State(state): State<Arc<MqttPlaneState>>,
    uri: Uri,
    headers: HeaderMap,
    body: AxumBytes,
) -> Response {
    let params = parse_rmqtt_params(&uri, &headers, &body);
    let username = params.get("username").map(String::as_str).unwrap_or("");
    let password = params.get("password").map(String::as_str).unwrap_or("");
    if verify_mqtt_credentials(&state.secrets, username, password) {
        rmqtt_plain_reply("allow", true)
    } else {
        rmqtt_plain_reply("deny", false)
    }
}

async fn rmqtt_acl_hook(
    State(state): State<Arc<MqttPlaneState>>,
    uri: Uri,
    headers: HeaderMap,
    body: AxumBytes,
) -> Response {
    let params = parse_rmqtt_params(&uri, &headers, &body);
    let topic = params.get("topic").map(String::as_str).unwrap_or("");
    let access = params.get("access").map(String::as_str).unwrap_or("");
    let is_write = matches!(
        access.trim().to_ascii_lowercase().as_str(),
        "2" | "publish" | "write" | "pubsub"
    );
    if is_topic_allowed_for_project(&state.secrets.project_ref, topic, is_write) {
        rmqtt_plain_reply("allow", false)
    } else {
        rmqtt_plain_reply("deny", false)
    }
}

async fn downlink_publish_impl(
    state: Arc<MqttPlaneState>,
    headers: HeaderMap,
    body: Value,
) -> Response {
    let raw_tok = crate::project_state::extract_raw_token_from_headers_or_query(&headers, None);
    let authed = supacloud_runtime_core::security::verify_required_bearer_token(
        &headers,
        Some(&state.secrets.control_token),
    ) || resolve_standalone_credential(raw_tok.as_deref(), &state.secrets)
        .is_ok_and(|c| c.is_service_role);
    if !authed {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized", "message": "service_role or control token required" })),
        )
            .into_response();
    }
    let Some(raw_topic) = body.get("topic").and_then(Value::as_str).map(str::trim) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "code": "MQTT_TOPIC_REQUIRED", "message": "Missing topic" })),
        )
            .into_response();
    };
    let normalized_topic = if raw_topic.starts_with("tenants/") {
        raw_topic.to_owned()
    } else {
        format!(
            "tenants/{}/{}",
            state.secrets.project_ref,
            raw_topic.trim_start_matches('/')
        )
    };
    if !is_topic_allowed_for_project(&state.secrets.project_ref, &normalized_topic, true) {
        return (
            StatusCode::FORBIDDEN,
            Json(
                json!({ "code": "MQTT_TOPIC_FORBIDDEN", "message": "Topic violates project ACL" }),
            ),
        )
            .into_response();
    }
    let payload_bytes = match body.get("payload") {
        Some(Value::String(s)) => s.as_bytes().to_vec(),
        Some(other) => other.to_string().into_bytes(),
        None => b"{}".to_vec(),
    };
    let mut user_props = Vec::new();
    if let Some(obj) = body.get("user_properties").and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                user_props.push((k.clone(), s.to_owned()));
            } else {
                user_props.push((k.clone(), v.to_string()));
            }
        }
    }
    let qos = match body.get("qos").and_then(Value::as_u64).unwrap_or(1) {
        0 => QoS::AtMostOnce,
        _ => QoS::AtLeastOnce,
    };

    if let Some(ref api_url) = state.rmqtt_http_api_url {
        let mut req_body = json!({
            "topic": normalized_topic,
            "payload": String::from_utf8_lossy(&payload_bytes),
            "qos": if qos == QoS::AtMostOnce { 0 } else { 1 },
            "retain": false,
        });
        if !user_props.is_empty() {
            req_body["properties"] = json!({ "user_properties": user_props });
        }
        let _ = state
            .http
            .post(format!("{api_url}/api/v1/mqtt/publish"))
            .json(&req_body)
            .send()
            .await;
    }

    let delivered = state.fanout_publish(&normalized_topic, &payload_bytes, qos, user_props);
    Json(json!({
        "ok": true,
        "topic": normalized_topic,
        "delivered_subscribers": delivered,
        "mode": state.mode_label(),
    }))
    .into_response()
}

async fn handle_project_mqtt_publish(
    State(state): State<Arc<MqttPlaneState>>,
    Path(_pref): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    downlink_publish_impl(state, headers, body).await
}

async fn handle_mqtt_publish(
    State(state): State<Arc<MqttPlaneState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    downlink_publish_impl(state, headers, body).await
}

pub fn build_mqtt_plane_router(state: Arc<MqttPlaneState>) -> Router {
    Router::new()
        .route("/internal/v1/rmqtt/auth", post(rmqtt_auth_hook))
        .route("/internal/v1/rmqtt/acl", post(rmqtt_acl_hook))
        .route(
            "/v1/projects/{project_ref}/mqtt/publish",
            post(handle_project_mqtt_publish),
        )
        .route("/mqtt/v1/publish", post(handle_mqtt_publish))
        .with_state(state)
}
